use crate::context::CoreContext;
use crate::logging;
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};

const SCHEMA_VERSION: i64 = 2;
const AVOID_FIELDS: &str = "id, project_id, text, source, shot_id, created_at";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct OutputRef {
    filename: String,
    subfolder: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<OutputSource>,
}

#[derive(Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum OutputSource {
    ImageApi,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct GalleryEntry {
    id: String,
    session_id: String,
    output: OutputRef,
    #[serde(flatten)]
    metadata: serde_json::Map<String, Value>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioLibrary {
    projects: Vec<Value>,
    sessions: Vec<Value>,
    active_session_id: String,
    preferences: Value,
    recipes: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    recipe_presets: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    messages: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending_comfy: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    gallery: Vec<GalleryEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    auto_creation_runs: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    taste_memories: Vec<Value>,
}

fn open_database(path: PathBuf) -> Result<Connection, String> {
    fs::create_dir_all(path.parent().expect("studio database has a parent"))
        .map_err(|error| format!("创建配方库目录失败：{error}"))?;
    let mut connection = Connection::open(path).map_err(database_error)?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(database_error)?;
    migrate(&mut connection)?;
    Ok(connection)
}

fn migrate(connection: &mut Connection) -> Result<(), String> {
    let transaction = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database_error)?;
    transaction
        .execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);")
        .map_err(database_error)?;
    let version: i64 = transaction
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_version",
            [],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if version == 0 {
        transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS studio (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS gallery (
             id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL, data TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS gallery_session ON gallery (session_id, position);
         INSERT INTO schema_version(version) VALUES (1);",
        ).map_err(database_error)?;
    }
    if version < SCHEMA_VERSION {
        transaction
            .execute_batch(
                "CREATE TABLE avoid_rules (
                 id TEXT PRIMARY KEY, project_id TEXT, text TEXT NOT NULL, source TEXT NOT NULL,
                 shot_id TEXT, created_at TEXT NOT NULL
             );
             CREATE UNIQUE INDEX avoid_rule_text ON avoid_rules (IFNULL(project_id, ''), text);
             CREATE TABLE preferences (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);",
            )
            .map_err(database_error)?;
        let legacy: Option<String> = transaction
            .query_row("SELECT data FROM studio WHERE id = 1", [], |row| row.get(0))
            .optional()
            .map_err(database_error)?;
        if let Some(legacy) = legacy {
            let value: Value =
                serde_json::from_str(&legacy).map_err(|_| "旧配方库 JSON 无效，无法迁移")?;
            let preferences = &value["preferences"];
            if let Some(memory) = preferences["negativeMemory"].as_str() {
                for text in memory
                    .split([',', '，', '\n'])
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    insert_rule(
                        &transaction,
                        &NewAvoidRule {
                            project_id: None,
                            text: text.into(),
                            source: AvoidSource::Manual,
                            shot_id: None,
                        },
                    )?;
                }
            }
            if let Some(style) = preferences["preferredStyle"].as_str() {
                write_preferences(
                    &transaction,
                    &UserPreferences {
                        preferred_style: style.into(),
                        ..UserPreferences::default()
                    },
                )?;
            }
        }
        transaction
            .execute(
                "INSERT INTO schema_version (version) VALUES (?1)",
                [SCHEMA_VERSION],
            )
            .map_err(database_error)?;
    }
    transaction.commit().map_err(database_error)
}

fn database_error(error: rusqlite::Error) -> String {
    format!("SQLite 配方库访问失败：{error}")
}

fn read_library(connection: &Connection) -> Result<Option<StudioLibrary>, String> {
    let workspace: Option<String> = connection
        .query_row("SELECT data FROM studio WHERE id = 1", [], |row| row.get(0))
        .optional()
        .map_err(database_error)?;
    let Some(workspace) = workspace else {
        return Ok(None);
    };
    let mut library: StudioLibrary =
        serde_json::from_str(&workspace).map_err(|_| "配方库工作区数据格式无效")?;
    let mut gallery = connection
        .prepare("SELECT data FROM gallery ORDER BY position")
        .map_err(database_error)?;
    let rows = gallery
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(database_error)?;
    for row in rows {
        library.gallery.push(
            serde_json::from_str(&row.map_err(database_error)?)
                .map_err(|_| "配方库图库索引格式无效")?,
        );
    }
    Ok(Some(library))
}

fn save_library(
    connection: &mut Connection,
    mut library: StudioLibrary,
    gallery_unchanged: Option<bool>,
) -> Result<(), String> {
    let gallery = std::mem::take(&mut library.gallery);
    let workspace = serde_json::to_string(&library).map_err(|error| error.to_string())?;
    let transaction = connection.transaction().map_err(database_error)?;
    transaction
        .execute(
            "DELETE FROM avoid_rules WHERE project_id IN (
                 SELECT json_extract(project.value, '$.id')
                 FROM studio, json_each(studio.data, '$.projects') AS project WHERE studio.id = 1
                 EXCEPT
                 SELECT json_extract(value, '$.id') FROM json_each(?1, '$.projects')
             )",
            [&workspace],
        )
        .map_err(database_error)?;
    transaction
        .execute(
            "INSERT INTO studio (id, data) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data WHERE data <> excluded.data",
            [workspace],
        )
        .map_err(database_error)?;
    if !gallery_unchanged.unwrap_or_default() {
        let mut upsert = transaction.prepare(
            "INSERT INTO gallery (id, session_id, position, data) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id, position = excluded.position, data = excluded.data
             WHERE session_id <> excluded.session_id OR position <> excluded.position OR data <> excluded.data",
        ).map_err(database_error)?;
        for (position, entry) in gallery.iter().enumerate() {
            let json = serde_json::to_string(entry).map_err(|error| error.to_string())?;
            upsert
                .execute(params![entry.id, entry.session_id, position as i64, json])
                .map_err(database_error)?;
        }
        let ids = serde_json::to_string(&gallery.iter().map(|entry| &entry.id).collect::<Vec<_>>())
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "DELETE FROM gallery WHERE id NOT IN (SELECT value FROM json_each(?1))",
                [ids],
            )
            .map_err(database_error)?;
    }
    transaction.commit().map_err(database_error)
}

pub async fn load_studio_library(app: CoreContext) -> Result<Option<StudioLibrary>, String> {
    run_library_command(&app, "load_studio_library", |connection| {
        let transaction = connection.transaction().map_err(database_error)?;
        read_library(&transaction)
    })
    .await
}

pub async fn save_studio_library(
    app: CoreContext,
    library: StudioLibrary,
    gallery_unchanged: Option<bool>,
) -> Result<(), String> {
    run_library_command(&app, "save_studio_library", move |connection| {
        save_library(connection, library, gallery_unchanged)
    })
    .await
}

async fn run_library_command<T: Send + 'static>(
    app: &CoreContext,
    command: &'static str,
    work: impl FnOnce(&mut Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let path = app.data_dir.join("studio.sqlite3");
    tokio::task::spawn_blocking(move || work(&mut open_database(path)?))
        .await
        .map_err(|_| "配方库操作未完成".to_owned())
        .and_then(|result| result)
        .inspect_err(|_| logging::command_error(command))
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum AvoidSource {
    RejectedShot,
    Chat,
    Manual,
}

impl AvoidSource {
    fn as_str(&self) -> &'static str {
        match self {
            Self::RejectedShot => "rejected_shot",
            Self::Chat => "chat",
            Self::Manual => "manual",
        }
    }
}

#[derive(Deserialize)]
pub struct NewAvoidRule {
    project_id: Option<String>,
    text: String,
    source: AvoidSource,
    shot_id: Option<String>,
}

#[derive(Serialize)]
pub struct AvoidRule {
    id: String,
    project_id: Option<String>,
    text: String,
    source: String,
    shot_id: Option<String>,
    created_at: String,
}

fn rule_from_row(row: &Row<'_>) -> rusqlite::Result<AvoidRule> {
    Ok(AvoidRule {
        id: row.get(0)?,
        project_id: row.get(1)?,
        text: row.get(2)?,
        source: row.get(3)?,
        shot_id: row.get(4)?,
        created_at: row.get(5)?,
    })
}

fn list_rules(connection: &Connection, project_id: Option<&str>) -> Result<Vec<AvoidRule>, String> {
    let mut statement = connection
        .prepare(&format!(
            "SELECT {AVOID_FIELDS} FROM avoid_rules
         WHERE ?1 IS NULL OR project_id = ?1 OR project_id IS NULL
         ORDER BY created_at DESC, rowid DESC"
        ))
        .map_err(database_error)?;
    let rows = statement
        .query_map([project_id], rule_from_row)
        .map_err(database_error)?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(database_error)
}

fn insert_rule(connection: &Connection, rule: &NewAvoidRule) -> Result<(), String> {
    connection
        .execute(
            "INSERT INTO avoid_rules (id, project_id, text, source, shot_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (IFNULL(project_id, ''), text) DO NOTHING",
            params![
                uuid::Uuid::new_v4().to_string(),
                rule.project_id,
                rule.text,
                rule.source.as_str(),
                rule.shot_id,
                Utc::now().to_rfc3339_opts(SecondsFormat::Nanos, true)
            ],
        )
        .map_err(database_error)?;
    Ok(())
}

fn add_rule(connection: &mut Connection, mut rule: NewAvoidRule) -> Result<AvoidRule, String> {
    rule.text = rule.text.trim().to_owned();
    if rule.text.is_empty() {
        return Err("雷区内容不能为空".into());
    }
    let transaction = connection.transaction().map_err(database_error)?;
    insert_rule(&transaction, &rule)?;
    let saved = transaction.query_row(
        &format!("SELECT {AVOID_FIELDS} FROM avoid_rules WHERE IFNULL(project_id, '') = IFNULL(?1, '') AND text = ?2"),
        params![rule.project_id, rule.text],
        rule_from_row,
    ).map_err(database_error)?;
    transaction.commit().map_err(database_error)?;
    Ok(saved)
}

fn delete_rule(connection: &Connection, id: &str) -> Result<(), String> {
    connection
        .execute("DELETE FROM avoid_rules WHERE id = ?1", [id])
        .map_err(database_error)?;
    Ok(())
}

pub async fn list_avoid_rules(
    app: CoreContext,
    project_id: Option<String>,
) -> Result<Vec<AvoidRule>, String> {
    run_library_command(&app, "list_avoid_rules", move |db| {
        list_rules(db, project_id.as_deref())
    })
    .await
}

pub async fn add_avoid_rule(app: CoreContext, rule: NewAvoidRule) -> Result<AvoidRule, String> {
    run_library_command(&app, "add_avoid_rule", move |db| add_rule(db, rule)).await
}

pub async fn delete_avoid_rule(app: CoreContext, id: String) -> Result<(), String> {
    run_library_command(&app, "delete_avoid_rule", move |db| delete_rule(db, &id)).await
}

#[derive(Deserialize, Serialize)]
pub struct UserPreferences {
    #[serde(default)]
    system_prompt: String,
    #[serde(default)]
    liked_elements: String,
    preferred_style: String,
    default_width: u32,
    default_height: u32,
    batch_size: i64,
    favorite_profile: Option<String>,
    default_backend: String,
}

impl Default for UserPreferences {
    fn default() -> Self {
        Self {
            system_prompt: String::new(),
            liked_elements: String::new(),
            preferred_style: String::new(),
            default_width: 832,
            default_height: 1216,
            batch_size: 1,
            favorite_profile: None,
            default_backend: "comfy".into(),
        }
    }
}

fn read_preferences(connection: &Connection) -> Result<UserPreferences, String> {
    let data: Option<String> = connection
        .query_row("SELECT data FROM preferences WHERE id = 1", [], |row| {
            row.get(0)
        })
        .optional()
        .map_err(database_error)?;
    data.map_or_else(
        || Ok(UserPreferences::default()),
        |data| serde_json::from_str(&data).map_err(|_| "配方库偏好数据格式无效".into()),
    )
}

fn write_preferences(connection: &Connection, preferences: &UserPreferences) -> Result<(), String> {
    if !(1..=8).contains(&preferences.batch_size) {
        return Err("每批张数必须在 1 到 8 之间".into());
    }
    if preferences.default_width == 0 || preferences.default_height == 0 {
        return Err("默认宽度和高度必须大于 0".into());
    }
    let data = serde_json::to_string(preferences).map_err(|_| "无法序列化配方库偏好")?;
    connection
        .execute(
            "INSERT INTO preferences (id, data) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data",
            [data],
        )
        .map_err(database_error)?;
    Ok(())
}

pub async fn get_preferences(app: CoreContext) -> Result<UserPreferences, String> {
    run_library_command(&app, "get_preferences", |db| read_preferences(db)).await
}

pub async fn save_preferences(
    app: CoreContext,
    preferences: UserPreferences,
) -> Result<UserPreferences, String> {
    if preferences.default_backend != "comfy"
        && !crate::llm::image_service_exists(&app, preferences.default_backend.clone()).await?
    {
        return Err("默认生图后端必须是 ComfyUI 或已保存的图片供应商".into());
    }
    run_library_command(&app, "save_preferences", move |db| {
        write_preferences(db, &preferences)?;
        Ok(preferences)
    })
    .await
}

#[derive(Serialize)]
pub struct ExportResult {
    path: String,
    bytes: u64,
}

fn is_sensitive_field(field: &str) -> bool {
    let normalized: String = field
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|character| character.to_ascii_lowercase())
        .collect();
    normalized.contains("apikey")
        || normalized.contains("base64")
        || normalized.ends_with("token")
        || matches!(
            normalized.as_str(),
            "b64json" | "authorization" | "key" | "password" | "secret" | "proxyurl"
        )
}

fn scrub_export(value: &mut Value) {
    match value {
        Value::Object(object) => {
            object.retain(|field, _| {
                !is_sensitive_field(field) && !logging::mentions_credential(field)
            });
            object.values_mut().for_each(scrub_export);
        }
        Value::Array(items) => items.iter_mut().for_each(scrub_export),
        Value::String(text) => {
            if text.trim_start().starts_with(['{', '[']) {
                // Stored workflows and tool output may themselves be JSON strings.
                if let Ok(mut embedded) = serde_json::from_str::<Value>(text) {
                    scrub_export(&mut embedded);
                    *text = embedded.to_string();
                    return;
                }
            }
            let lower = text.to_ascii_lowercase();
            let sensitive = lower.contains("data:image")
                || lower.contains(";base64,")
                || ["iVBORw0KGgo", "/9j/", "R0lGOD", "UklGR"]
                    .iter()
                    .any(|prefix| text.trim_start().starts_with(prefix))
                || logging::mentions_credential(text)
                || url::Url::parse(text).is_ok_and(|url| {
                    !url.username().is_empty()
                        || url.password().is_some()
                        || url.query_pairs().any(|(key, _)| is_sensitive_field(&key))
                });
            if sensitive {
                *text = "[已隐藏]".into();
            }
        }
        _ => {}
    }
}

fn export_document(
    connection: &mut Connection,
    exported_at: chrono::DateTime<Utc>,
) -> Result<Value, String> {
    let transaction = connection.transaction().map_err(database_error)?;
    let mut document = serde_json::json!({
        "schema_version": SCHEMA_VERSION,
        "exported_at": exported_at.to_rfc3339(),
        "library": read_library(&transaction)?,
        "avoid_rules": list_rules(&transaction, None)?,
        "preferences": read_preferences(&transaction)?,
    });
    scrub_export(&mut document);
    Ok(document)
}

fn write_export(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "导出路径已有文件，请另选文件名或稍后重试".into()
            } else {
                format!("无法创建导出文件：{error}")
            }
        })?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(format!("保存配方库导出失败：{error}"));
    }
    Ok(())
}

fn taste_thumbs_dir(app: &CoreContext) -> PathBuf {
    app.data_dir.join("taste_thumbs")
}

fn sanitize_thumb_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("缩略图 ID 无效".into());
    }
    let clean: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() {
        return Err("缩略图 ID 无效".into());
    }
    Ok(clean)
}

fn validate_thumb_filename(filename: &str) -> Result<String, String> {
    let trimmed = filename.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || Path::new(trimmed).file_name().and_then(|n| n.to_str()) != Some(trimmed)
    {
        return Err("缩略图文件名无效".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.ends_with(".webp") || lower.ends_with(".jpg") || lower.ends_with(".png")) {
        return Err("不支持的缩略图格式".into());
    }
    Ok(trimmed.to_owned())
}

fn save_taste_thumb_to(dir: &Path, id: &str, bytes: &[u8], ext: &str) -> Result<String, String> {
    const MAX_THUMB_BYTES: usize = 2 * 1024 * 1024;
    if bytes.is_empty() || bytes.len() > MAX_THUMB_BYTES {
        return Err("缩略图大小超出限制".into());
    }
    let ext = match ext
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase()
        .as_str()
    {
        "webp" => "webp",
        "jpg" | "jpeg" => "jpg",
        "png" => "png",
        _ => return Err("仅支持 webp/jpg/png 缩略图".into()),
    };
    let clean_id = sanitize_thumb_id(id)?;
    fs::create_dir_all(dir).map_err(|e| format!("创建审美缩略图目录失败：{e}"))?;
    let filename = format!("{clean_id}.{ext}");
    let target = dir.join(&filename);
    let tmp = dir.join(format!("{clean_id}.{}.tmp", uuid::Uuid::new_v4()));
    {
        let mut file =
            fs::File::create(&tmp).map_err(|e| format!("写入审美缩略图临时文件失败：{e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("写入审美缩略图失败：{e}"))?;
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&target);
        if let Err(e2) = fs::rename(&tmp, &target) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("保存审美缩略图失败：{e} / {e2}"));
        }
    }
    Ok(filename)
}

fn read_taste_thumb_from(dir: &Path, filename: &str) -> Result<Vec<u8>, String> {
    let valid = validate_thumb_filename(filename)?;
    fs::read(dir.join(valid)).map_err(|e| format!("读取审美缩略图失败：{e}"))
}

fn clear_taste_thumbs_in(dir: &Path, filenames: Vec<String>) -> Result<usize, String> {
    if !dir.is_dir() {
        return Ok(0);
    }
    let mut deleted = 0usize;
    if filenames.is_empty() {
        for entry in fs::read_dir(dir).map_err(|e| format!("读取审美缩略图目录失败：{e}"))? {
            if let Ok(entry) = entry {
                let path = entry.path();
                if path.is_file() && fs::remove_file(&path).is_ok() {
                    deleted += 1;
                }
            }
        }
        return Ok(deleted);
    }
    for name in filenames {
        if let Ok(valid) = validate_thumb_filename(&name) {
            let path = dir.join(valid);
            if path.is_file() && fs::remove_file(&path).is_ok() {
                deleted += 1;
            }
        }
    }
    Ok(deleted)
}

pub async fn save_taste_thumb(
    app: CoreContext,
    id: String,
    bytes: Vec<u8>,
    ext: String,
) -> Result<String, String> {
    let dir = taste_thumbs_dir(&app);
    tokio::task::spawn_blocking(move || save_taste_thumb_to(&dir, &id, &bytes, &ext))
        .await
        .map_err(|e| format!("保存审美缩略图任务失败：{e}"))?
}

pub async fn read_taste_thumb(app: CoreContext, filename: String) -> Result<Vec<u8>, String> {
    let dir = taste_thumbs_dir(&app);
    tokio::task::spawn_blocking(move || read_taste_thumb_from(&dir, &filename))
        .await
        .map_err(|e| format!("读取审美缩略图任务失败：{e}"))?
}

pub async fn clear_taste_thumbs(
    app: CoreContext,
    filenames: Vec<String>,
) -> Result<usize, String> {
    let dir = taste_thumbs_dir(&app);
    tokio::task::spawn_blocking(move || clear_taste_thumbs_in(&dir, filenames))
        .await
        .map_err(|e| format!("清理审美缩略图任务失败：{e}"))?
}

fn session_refs_dir(app: &CoreContext) -> PathBuf {
    app.data_dir.join("session_refs")
}

fn sanitize_ref_segment(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 80
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('\0')
    {
        return Err(format!("{label}无效"));
    }
    let clean: String = trimmed
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() || clean.chars().all(|c| c == '_') {
        return Err(format!("{label}无效"));
    }
    Ok(clean)
}

fn validate_session_ref_rel(rel_path: &str) -> Result<(String, String), String> {
    let normalized = rel_path.trim().replace('\\', "/");
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts.len() != 2 {
        return Err("会话参考图路径无效".into());
    }
    let session_id = sanitize_ref_segment(parts[0], "会话 ID")?;
    let filename = validate_thumb_filename(parts[1])?;
    if session_id != parts[0] {
        return Err("会话 ID 包含非法字符".into());
    }
    Ok((session_id, filename))
}

fn save_session_ref_to(
    root: &Path,
    session_id: &str,
    ref_id: &str,
    bytes: &[u8],
    ext: &str,
) -> Result<String, String> {
    const MAX_REF_BYTES: usize = 8 * 1024 * 1024;
    if bytes.is_empty() || bytes.len() > MAX_REF_BYTES {
        return Err("参考图大小超出限制（最大 8MB）".into());
    }
    let ext = match ext
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase()
        .as_str()
    {
        "webp" => "webp",
        "jpg" | "jpeg" => "jpg",
        "png" => "png",
        _ => return Err("仅支持 webp/jpg/png 参考图".into()),
    };
    let clean_session = sanitize_ref_segment(session_id, "会话 ID")?;
    let clean_ref = sanitize_ref_segment(ref_id, "参考图 ID")?;
    let dir = root.join(&clean_session);
    fs::create_dir_all(&dir).map_err(|e| format!("创建参考图目录失败：{e}"))?;
    let filename = format!("{clean_ref}.{ext}");
    let target = dir.join(&filename);
    let tmp = dir.join(format!("{clean_ref}.{}.tmp", uuid::Uuid::new_v4()));
    {
        let mut file =
            fs::File::create(&tmp).map_err(|e| format!("写入参考图临时文件失败：{e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("写入参考图失败：{e}"))?;
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&target);
        if let Err(e2) = fs::rename(&tmp, &target) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("保存参考图失败：{e} / {e2}"));
        }
    }
    Ok(format!("{clean_session}/{filename}"))
}

fn read_session_ref_from(root: &Path, rel_path: &str) -> Result<Vec<u8>, String> {
    let (session_id, filename) = validate_session_ref_rel(rel_path)?;
    fs::read(root.join(session_id).join(filename)).map_err(|e| format!("读取参考图失败：{e}"))
}

fn delete_session_refs_in(root: &Path, session_id: &str) -> Result<usize, String> {
    let clean_session = sanitize_ref_segment(session_id, "会话 ID")?;
    let dir = root.join(clean_session);
    if !dir.is_dir() {
        return Ok(0);
    }
    let mut deleted = 0usize;
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if entry.path().is_file() {
                deleted += 1;
            }
        }
    }
    fs::remove_dir_all(&dir).map_err(|e| format!("清理会话参考图目录失败：{e}"))?;
    Ok(deleted)
}

pub async fn save_session_ref(
    app: CoreContext,
    session_id: String,
    ref_id: String,
    bytes: Vec<u8>,
    ext: String,
) -> Result<String, String> {
    let root = session_refs_dir(&app);
    tokio::task::spawn_blocking(move || {
        save_session_ref_to(&root, &session_id, &ref_id, &bytes, &ext)
    })
    .await
    .map_err(|e| format!("保存参考图任务失败：{e}"))?
}

pub async fn read_session_ref(app: CoreContext, rel_path: String) -> Result<Vec<u8>, String> {
    let root = session_refs_dir(&app);
    tokio::task::spawn_blocking(move || read_session_ref_from(&root, &rel_path))
        .await
        .map_err(|e| format!("读取参考图任务失败：{e}"))?
}

pub async fn delete_session_refs(app: CoreContext, session_id: String) -> Result<usize, String> {
    let root = session_refs_dir(&app);
    tokio::task::spawn_blocking(move || delete_session_refs_in(&root, &session_id))
        .await
        .map_err(|e| format!("清理会话参考图任务失败：{e}"))?
}

pub async fn serve_session_ref(
    axum::extract::State(ctx): axum::extract::State<CoreContext>,
    axum::extract::Path((session_id, filename)): axum::extract::Path<(String, String)>,
) -> axum::response::Response {
    use axum::{http::StatusCode, response::IntoResponse};
    let rel = format!("{session_id}/{filename}");
    let Ok((clean_session, clean_file)) = validate_session_ref_rel(&rel) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let content_type = if clean_file.to_ascii_lowercase().ends_with(".png") {
        "image/png"
    } else if clean_file.to_ascii_lowercase().ends_with(".webp") {
        "image/webp"
    } else {
        "image/jpeg"
    };
    let path = session_refs_dir(&ctx).join(clean_session).join(clean_file);
    match tokio::fs::read(path).await {
        Ok(bytes) => (
            [
                ("content-type", content_type),
                ("cache-control", "private, max-age=86400"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

pub async fn export_library_json(
    app: CoreContext,
    target_path: Option<String>,
) -> Result<ExportResult, String> {
    let default_directory = app.data_dir.join("exports");
    run_library_command(&app, "export_library_json", move |db| {
        let now = Utc::now();
        let document = export_document(db, now)?;
        let bytes = serde_json::to_vec_pretty(&document).map_err(|_| "无法序列化导出内容")?;
        let path = if let Some(path) = target_path {
            PathBuf::from(path)
        } else {
            fs::create_dir_all(&default_directory)
                .map_err(|error| format!("创建导出目录失败：{error}"))?;
            let name = format!(
                "ekaki-library-{}.json",
                now.with_timezone(&chrono::Local).format("%Y%m%d-%H%M%S")
            );
            default_directory.join(name)
        };
        write_export(&path, &bytes)?;
        Ok(ExportResult {
            path: path.to_string_lossy().into_owned(),
            bytes: bytes.len() as u64,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn workspace_preserves_legacy_recipes_and_saves_conversation_history() {
        let path =
            std::env::temp_dir().join(format!("ekaki-studio-{}.sqlite3", uuid::Uuid::new_v4()));
        let mut connection = open_database(path.clone()).unwrap();
        let legacy = json!({
            "projects": [{"id": "old"}, {"id": "new"}],
            "sessions": [{"id": "session", "projectId": "old"}],
            "activeSessionId": "session",
            "preferences": {},
            "recipes": [{"id": "reply", "sessionId": "session", "recipe": {"positive": "white lilies"}}]
        });
        connection
            .execute(
                "INSERT INTO studio (id, data) VALUES (1, ?1)",
                [legacy.to_string()],
            )
            .unwrap();
        let mut library = read_library(&connection).unwrap().unwrap();
        assert!(library.messages.is_empty());
        assert!(library.recipe_presets.is_empty());
        let preset = json!({
            "id": "lily", "projectId": "old", "name": "白百合",
            "recipe": {"positive": "white lilies", "workflowJson": "{\"1\":{\"class_type\":\"KSampler\"}}"}
        });
        library.recipe_presets.push(preset.clone());
        library.sessions[0]["projectId"] = json!("new");
        library.messages = vec![
            json!({"id": "prompt", "sessionId": "session", "role": "user", "content": "画白百合"}),
            json!({"id": "reply", "sessionId": "session", "role": "assistant", "content": "已生成"}),
        ];
        library.pending_comfy.push(json!({
            "id": "queued", "sessionId": "session", "promptId": "eec791b3-f7a7-4a29-918e-98cf743639d8",
            "comfyEndpoint": "http://127.0.0.1:8188", "messageId": "reply"
        }));
        library.gallery.push(
            serde_json::from_value(json!({
                "id": "shot", "sessionId": "session", "messageId": "reply",
                "output": {"subfolder": "ekaki/old", "filename": "shot.png"}
            }))
            .unwrap(),
        );
        library.gallery.push(
            serde_json::from_value(json!({
                "id": "cloud-shot", "sessionId": "session", "messageId": "reply",
                "output": {"subfolder": "", "filename": "cloud.png", "source": "image-api"},
                "imageRequest": {"serviceId": "cloud"}
            }))
            .unwrap(),
        );
        save_library(&mut connection, library, None).unwrap();

        let transcript = json!([
            {"role": "user", "content": "画白百合", "timestamp": 1},
            {"role": "assistant", "content": [{"type": "text", "text": "已生成"}], "timestamp": 2}
        ]);
        let summary =
            json!({"beforeMessageId": "prompt", "text": "项目采用白百合主题", "timestamp": 3});
        let mut workspace =
            serde_json::to_value(read_library(&connection).unwrap().unwrap()).unwrap();
        workspace
            .as_object_mut()
            .unwrap()
            .remove("gallery")
            .unwrap();
        workspace["messages"][1]["agentRun"] = json!({
            "serviceId": "local", "providerName": "Local", "modelId": "model",
            "transcript": transcript, "contextSummary": summary
        });
        save_library(
            &mut connection,
            serde_json::from_value(workspace).unwrap(),
            Some(true),
        )
        .unwrap();
        drop(connection);

        let saved = read_library(&open_database(path.clone()).unwrap())
            .unwrap()
            .unwrap();
        fs::remove_file(path).unwrap();
        assert_eq!(saved.sessions[0]["projectId"], "new");
        assert_eq!(saved.messages[0]["content"], "画白百合");
        assert_eq!(saved.messages[1]["content"], "已生成");
        assert_eq!(saved.messages[1]["agentRun"]["transcript"], transcript);
        assert_eq!(saved.messages[1]["agentRun"]["contextSummary"], summary);
        assert_eq!(saved.gallery.len(), 2);
        assert_eq!(saved.pending_comfy[0]["id"], "queued");
        assert_eq!(saved.pending_comfy[0]["messageId"], saved.messages[1]["id"]);
        assert_eq!(saved.recipes, legacy["recipes"].as_array().unwrap().clone());
        assert_eq!(saved.recipe_presets, vec![preset]);
        assert_eq!(
            saved.gallery[0].metadata["messageId"],
            saved.messages[1]["id"]
        );
        assert_eq!(saved.gallery[0].output.subfolder, "ekaki/old");
        assert_eq!(saved.gallery[0].output.source, None);
        assert_eq!(saved.gallery[1].output.source, Some(OutputSource::ImageApi));
        assert_eq!(
            saved.gallery[1].metadata["imageRequest"]["serviceId"],
            "cloud"
        );
    }

    #[test]
    fn full_workspace_save_replaces_and_clears_gallery() {
        let mut connection = Connection::open_in_memory().unwrap();
        migrate(&mut connection).unwrap();
        for gallery_unchanged in [None, Some(false)] {
            let mut workspace = json!({
                "projects": [],
                "sessions": [{"id": "session"}],
                "activeSessionId": "session",
                "preferences": {},
                "recipes": [],
                "gallery": [
                    {"id": "stale", "sessionId": "session", "output": {"filename": "stale.png", "subfolder": ""}},
                    {"id": "shot", "sessionId": "session", "rating": 2, "output": {"filename": "old.png", "subfolder": ""}}
                ]
            });
            save_library(
                &mut connection,
                serde_json::from_value(workspace.clone()).unwrap(),
                gallery_unchanged,
            )
            .unwrap();

            let first = read_library(&connection).unwrap().unwrap();
            assert_eq!(
                first
                    .gallery
                    .iter()
                    .find(|g| g.id == "shot")
                    .unwrap()
                    .metadata["rating"],
                2
            );

            workspace["gallery"] = json!([
                {"id": "shot", "sessionId": "session", "rating": 5, "output": {"filename": "updated.png", "subfolder": ""}}
            ]);
            save_library(
                &mut connection,
                serde_json::from_value(workspace.clone()).unwrap(),
                gallery_unchanged,
            )
            .unwrap();
            let saved = read_library(&connection).unwrap().unwrap();
            assert_eq!(saved.gallery.len(), 1);
            assert_eq!(saved.gallery[0].id, "shot");
            assert_eq!(saved.gallery[0].output.filename, "updated.png");
            assert_eq!(saved.gallery[0].metadata["rating"], 5);

            if gallery_unchanged.is_none() {
                workspace.as_object_mut().unwrap().remove("gallery");
            } else {
                workspace["gallery"] = json!([]);
            }
            save_library(
                &mut connection,
                serde_json::from_value(workspace).unwrap(),
                gallery_unchanged,
            )
            .unwrap();
            let saved = read_library(&connection).unwrap().unwrap();
            assert!(saved.gallery.is_empty());
        }
    }

    #[test]
    fn migrates_v1_memory_and_preferences_once() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(
            "CREATE TABLE studio (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
             CREATE TABLE gallery (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL, data TEXT NOT NULL);
             CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version VALUES (1);",
        ).unwrap();
        let legacy = json!({"preferences": {"negativeMemory": " 手指,\n低对比度，手指 ", "preferredStyle": "水彩"}});
        connection
            .execute("INSERT INTO studio VALUES (1, ?1)", [legacy.to_string()])
            .unwrap();
        migrate(&mut connection).unwrap();
        let rules = list_rules(&connection, None).unwrap();
        assert_eq!(rules.len(), 2);
        assert!(rules.iter().any(|rule| rule.text == "手指"));
        assert!(rules.iter().any(|rule| rule.text == "低对比度"));
        assert!(rules
            .iter()
            .all(|rule| rule.source == "manual" && rule.project_id.is_none()));
        assert_eq!(
            read_preferences(&connection).unwrap().preferred_style,
            "水彩"
        );
        delete_rule(&connection, &rules[0].id).unwrap();
        migrate(&mut connection).unwrap();
        assert_eq!(list_rules(&connection, None).unwrap()[0].id, rules[1].id);
        assert_eq!(list_rules(&connection, None).unwrap().len(), 1);
        assert_eq!(
            connection
                .query_row("SELECT MAX(version) FROM schema_version", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            2
        );
    }

    #[test]
    fn archived_projects_keep_rules_until_deleted() {
        let mut connection = Connection::open_in_memory().unwrap();
        migrate(&mut connection).unwrap();
        let library = |projects| {
            serde_json::from_value(json!({
                "projects": projects,
                "sessions": [],
                "activeSessionId": "",
                "preferences": {},
                "recipes": []
            }))
            .unwrap()
        };
        save_library(
            &mut connection,
            library(json!([{"id": "active"}, {"id": "archive", "memory": "保留设定"}])),
            None,
        )
        .unwrap();
        for project in [None, Some("active"), Some("archive")] {
            add_rule(
                &mut connection,
                NewAvoidRule {
                    project_id: project.map(str::to_owned),
                    text: "强光".into(),
                    source: AvoidSource::Manual,
                    shot_id: None,
                },
            )
            .unwrap();
        }
        save_library(
            &mut connection,
            library(json!([{"id": "active"}, {"id": "archive", "archived": true, "memory": "保留设定"}])),
            None,
        )
        .unwrap();
        let archived = read_library(&connection).unwrap().unwrap();
        assert_eq!(archived.projects[1]["archived"], true);
        assert_eq!(archived.projects[1]["memory"], "保留设定");
        assert_eq!(list_rules(&connection, None).unwrap().len(), 3);

        save_library(
            &mut connection,
            library(json!([{"id": "active"}])),
            Some(true),
        )
        .unwrap();
        let remaining = list_rules(&connection, None).unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().any(|rule| rule.project_id.is_none()));
        assert!(remaining
            .iter()
            .any(|rule| rule.project_id.as_deref() == Some("active")));
    }

    #[test]
    fn avoid_rules_trim_deduplicate_filter_and_delete() {
        let mut connection = Connection::open_in_memory().unwrap();
        migrate(&mut connection).unwrap();
        let rule = |project_id: Option<&str>, text: &str| NewAvoidRule {
            project_id: project_id.map(str::to_owned),
            text: text.into(),
            source: AvoidSource::RejectedShot,
            shot_id: Some("shot".into()),
        };
        assert!(add_rule(&mut connection, rule(None, " ")).is_err());
        let global = add_rule(&mut connection, rule(None, "  强光  ")).unwrap();
        let project = add_rule(&mut connection, rule(Some("a"), "强光")).unwrap();
        let duplicate = add_rule(&mut connection, rule(Some("a"), " 强光 ")).unwrap();
        assert_eq!(duplicate.id, project.id);
        assert_ne!(project.id, global.id);
        assert_eq!(project.source, "rejected_shot");
        assert_eq!(project.shot_id.as_deref(), Some("shot"));
        assert!(chrono::DateTime::parse_from_rfc3339(&global.created_at).is_ok());
        add_rule(&mut connection, rule(Some("b"), "噪点")).unwrap();
        let scoped = list_rules(&connection, Some("a")).unwrap();
        assert_eq!(scoped.len(), 2);
        assert_eq!(scoped[0].id, project.id);
        assert_eq!(scoped[1].id, global.id);
        assert_eq!(list_rules(&connection, None).unwrap().len(), 3);
        delete_rule(&connection, &project.id).unwrap();
        assert_eq!(list_rules(&connection, Some("a")).unwrap()[0].id, global.id);
        assert_eq!(list_rules(&connection, Some("a")).unwrap().len(), 1);
    }

    #[test]
    fn preferences_use_defaults_and_reject_out_of_range_batch_size() {
        let mut connection = Connection::open_in_memory().unwrap();
        migrate(&mut connection).unwrap();
        let mut preferences = read_preferences(&connection).unwrap();
        assert_eq!(
            (
                preferences.default_width,
                preferences.default_height,
                preferences.batch_size
            ),
            (832, 1216, 1)
        );
        assert_eq!(preferences.default_backend, "comfy");
        for invalid in [0, 9] {
            preferences.batch_size = invalid;
            assert_eq!(
                write_preferences(&connection, &preferences).unwrap_err(),
                "每批张数必须在 1 到 8 之间"
            );
        }
        preferences.batch_size = 8;
        write_preferences(&connection, &preferences).unwrap();
        assert_eq!(read_preferences(&connection).unwrap().batch_size, 8);
    }

    #[test]
    fn creative_memory_round_trips_with_existing_preferences() {
        let mut connection = Connection::open_in_memory().unwrap();
        migrate(&mut connection).unwrap();
        connection
            .execute(
                "INSERT INTO preferences (id, data) VALUES (1, ?1)",
                [r#"{"preferred_style":"水彩","default_width":832,"default_height":1216,"batch_size":1,"favorite_profile":null,"default_backend":"comfy"}"#],
            )
            .unwrap();
        let mut preferences = read_preferences(&connection).unwrap();
        assert!(preferences.system_prompt.is_empty());
        assert!(preferences.liked_elements.is_empty());
        preferences.system_prompt = "生图时写清取景与光线。".into();
        preferences.liked_elements = "雨夜、白百合".into();
        write_preferences(&connection, &preferences).unwrap();
        let exported = export_document(&mut connection, Utc::now()).unwrap();
        assert_eq!(
            exported["preferences"]["system_prompt"],
            preferences.system_prompt
        );
        assert_eq!(
            exported["preferences"]["liked_elements"],
            preferences.liked_elements
        );
        assert_eq!(exported["preferences"]["preferred_style"], "水彩");
    }

    #[test]
    fn export_preserves_gallery_and_removes_embedded_secrets_and_images() {
        let mut connection = Connection::open_in_memory().unwrap();
        migrate(&mut connection).unwrap();
        let library = serde_json::from_value(json!({
            "projects": [],
            "sessions": [{"id": "session", "api_key": "fixture-one"}],
            "activeSessionId": "session",
            "preferences": {"proxyUrl": "http://user:fixture-two@localhost:7890"},
            "recipes": [{"workflowJson": r#"{"1":{"class_type":"Anima","apiKey":"fixture-three","task-id":"42","model":"desk-lamp.safetensors"}}"#}],
            "messages": [
                {"content": "Bearer sk-fixture-four"},
                {"attachment": "data:image/png;base64,AAAB"},
                {"attachment": "iVBORw0KGgoAAANSUhEUgAAAAA"},
                {"content": "保留这条消息"}
            ],
            "gallery": [{"id": "shot", "sessionId": "session", "output": {"filename": "shot.png", "subfolder": ""}}]
        })).unwrap();
        save_library(&mut connection, library, None).unwrap();
        let rule = NewAvoidRule {
            project_id: None,
            text: "保留这条雷区".into(),
            source: AvoidSource::Manual,
            shot_id: None,
        };
        add_rule(&mut connection, rule).unwrap();
        let exported = export_document(&mut connection, Utc::now()).unwrap();
        let text = exported.to_string();
        for secret in [
            "data:image",
            "api_key",
            "apiKey",
            "sk-fixture-four",
            "fixture-",
            "iVBORw0KGgo",
        ] {
            assert!(!text.contains(secret), "export contained {secret}");
        }
        assert_eq!(exported["schema_version"], 2);
        assert_eq!(
            exported["library"]["gallery"][0]["output"]["filename"],
            "shot.png"
        );
        assert_eq!(
            exported["library"]["messages"][3]["content"],
            "保留这条消息"
        );
        assert_eq!(
            exported["library"]["recipes"][0]["workflowJson"],
            r#"{"1":{"class_type":"Anima","model":"desk-lamp.safetensors","task-id":"42"}}"#
        );
        assert_eq!(exported["avoid_rules"][0]["text"], "保留这条雷区");
        assert_eq!(exported["preferences"]["batch_size"], 1);
    }

    #[test]
    fn export_keeps_existing_file() {
        let path = std::env::temp_dir().join(format!("ekaki-export-{}.json", uuid::Uuid::new_v4()));
        write_export(&path, b"{\"old\":true}").unwrap();
        let collision = write_export(&path, b"{}").unwrap_err();
        let contents = fs::read_to_string(&path).unwrap();
        fs::remove_file(path).unwrap();
        assert!(collision.contains("已有文件"));
        assert_eq!(contents, r#"{"old":true}"#);
    }

    #[test]
    fn taste_memories_round_trip_and_export_without_gallery_rows() {
        let mut connection = Connection::open_in_memory().unwrap();
        migrate(&mut connection).unwrap();
        let library = serde_json::from_value(json!({
            "projects": [],
            "sessions": [{"id": "s1"}],
            "activeSessionId": "s1",
            "preferences": {},
            "recipes": [],
            "tasteMemories": [{
                "id": "shot_deleted_1",
                "recordedAt": "2026-12-27T15:35:00Z",
                "status": "dropped",
                "rating": 1,
                "issues": ["构图"],
                "width": 1920,
                "height": 1080,
                "comfyEndpoint": "http://127.0.0.1:8188",
                "checkpoint": "krea2_turbo_fp8_scaled.safetensors",
                "modelKind": "unet",
                "loras": [{"filename": "krea2/style.safetensors", "weight": 0.65, "category": "style", "enabled": true}]
            }]
        }))
        .unwrap();
        save_library(&mut connection, library, None).unwrap();
        let transaction = connection.transaction().unwrap();
        let loaded = read_library(&transaction).unwrap().unwrap();
        drop(transaction);
        assert!(loaded.gallery.is_empty());
        assert_eq!(loaded.taste_memories.len(), 1);
        assert_eq!(loaded.taste_memories[0]["id"], "shot_deleted_1");
        assert_eq!(loaded.taste_memories[0]["rating"], 1);

        let exported = export_document(&mut connection, Utc::now()).unwrap();
        assert_eq!(exported["library"]["tasteMemories"][0]["issues"][0], "构图");
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("taste_thumbs");
        let name = save_taste_thumb_to(&thumbs, "shot_01/bad", b"RIFFwebp", "webp").unwrap();
        assert_eq!(name, "shot_01_bad.webp");
        let data = read_taste_thumb_from(&thumbs, &name).unwrap();
        assert_eq!(data, b"RIFFwebp");
        assert!(read_taste_thumb_from(&thumbs, "../secret.png").is_err());
        assert!(read_taste_thumb_from(&thumbs, "sub/file.jpg").is_err());
        assert!(save_taste_thumb_to(&thumbs, "x", b"data", "svg").is_err());
        let name2 = save_taste_thumb_to(&thumbs, "shot_02", b"JPEG", "jpeg").unwrap();
        assert_eq!(name2, "shot_02.jpg");
        assert_eq!(clear_taste_thumbs_in(&thumbs, vec![name]).unwrap(), 1);
        assert_eq!(clear_taste_thumbs_in(&thumbs, vec![]).unwrap(), 1);
        let refs = dir.path().join("session_refs");
        let rel = save_session_ref_to(&refs, "sess_01", "ref_01", b"PNGDATA", "png").unwrap();
        assert_eq!(rel, "sess_01/ref_01.png");
        assert_eq!(read_session_ref_from(&refs, &rel).unwrap(), b"PNGDATA");
        assert!(read_session_ref_from(&refs, "../secret.png").is_err());
        assert!(read_session_ref_from(&refs, "sess_01/a/b.png").is_err());
        assert!(save_session_ref_to(&refs, "sess_01", "ref_x", b"x", "svg").is_err());
        assert_eq!(delete_session_refs_in(&refs, "sess_01").unwrap(), 1);
        assert!(read_session_ref_from(&refs, &rel).is_err());
    }
}
