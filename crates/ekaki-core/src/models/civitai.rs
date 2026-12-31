use crate::comfy;
use crate::comfy::workflow::LoraCategory as Category;
use crate::context::CoreContext;
use crate::network::{is_loopback, HttpClientFactory};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, LOCATION, USER_AGENT};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use url::Url;

pub(super) async fn fetch_json(app: &CoreContext, url: Url) -> Result<Value, String> {
    let response = HttpClientFactory::from_settings(app, &url)?
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("查询 Civitai 失败：{}", error.without_url()))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("Civitai 未找到对应的资源。".into());
    }
    response
        .error_for_status()
        .map_err(|error| format!("查询 Civitai 失败：{}", error.without_url()))?
        .json()
        .await
        .map_err(|error| format!("Civitai 返回无效数据：{error}"))
}

#[derive(Clone, Serialize)]
pub(crate) struct CivitaiSample {
    pub data: String,
    pub mime_type: String,
}

fn public_images(version: &Value, include_pg13: bool) -> impl Iterator<Item = &str> {
    version["images"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(move |image| {
            let level = image["nsfwLevel"].as_u64();
            image["type"] == "image" && (level == Some(1) || (include_pg13 && level == Some(2)))
        })
        .filter_map(|image| image["url"].as_str())
}

fn cdn_url(url: &Url) -> bool {
    url.scheme() == "https"
        && matches!(
            url.host_str(),
            Some("image.civitai.com" | "blobs-b2.civitai.com")
        )
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn resized_image(path: &str, width: u32) -> Option<Url> {
    let mut url = Url::parse(path).ok()?;
    if !cdn_url(&url) || url.host_str() != Some("image.civitai.com") {
        return None;
    }
    let mut segments: Vec<_> = url.path().split('/').collect();
    if segments.len() != 5 {
        return None;
    }
    let transform = format!("width={width}");
    segments[3] = &transform;
    let path = segments.join("/");
    url.set_path(&path);
    Some(url)
}

fn sample_urls(version: &Value, limit: usize) -> Vec<Url> {
    let mut seen = std::collections::HashSet::new();
    let mut urls = Vec::new();
    for path in public_images(version, false) {
        if let Some(url) = resized_image(path, 512) {
            if seen.insert(url.as_str().to_owned()) {
                urls.push(url);
                if urls.len() >= limit {
                    break;
                }
            }
        }
    }
    urls
}

pub(super) async fn fetch_samples(
    app: &CoreContext,
    version: &Value,
    limit: usize,
) -> (Vec<CivitaiSample>, Vec<String>) {
    let urls = sample_urls(version, limit);
    if urls.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let results = futures_util::future::join_all(urls.into_iter().map(|url| fetch_image(app, url))).await;
    let mut samples = Vec::new();
    let mut errors = Vec::new();
    for result in results {
        match result {
            Ok(sample) => samples.push(sample),
            Err(error) => errors.push(error),
        }
    }
    if samples.is_empty() {
        (samples, errors)
    } else {
        (samples, Vec::new())
    }
}

#[allow(dead_code)]
pub(super) async fn fetch_sample(
    app: &CoreContext,
    version: &Value,
) -> Result<Option<CivitaiSample>, String> {
    let (mut samples, mut errors) = fetch_samples(app, version, 1).await;
    if let Some(sample) = samples.drain(..).next() {
        Ok(Some(sample))
    } else if let Some(error) = errors.drain(..).next() {
        Err(error)
    } else {
        Ok(None)
    }
}

async fn fetch_image(app: &CoreContext, url: Url) -> Result<CivitaiSample, String> {
    let client = HttpClientFactory::from_settings(app, &url)?;
    let request = |url| client.get(url).timeout(Duration::from_secs(15)).send();
    let image_error =
        |error: reqwest::Error| format!("读取 Civitai 示例图失败：{}", error.without_url());
    let mut response = request(url.clone()).await.map_err(image_error)?;
    if response.status().is_redirection() {
        let target = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|location| url.join(location.to_str().ok()?).ok())
            .filter(cdn_url)
            .ok_or("Civitai 示例图跳转地址无效。")?;
        response = request(target).await.map_err(image_error)?;
    }
    if !response.status().is_success() {
        return Err(format!(
            "读取 Civitai 示例图失败：HTTP {}",
            response.status().as_u16()
        ));
    }
    let mime_type = match response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    {
        Some("image/jpeg") => "image/jpeg",
        Some("image/png") => "image/png",
        Some("image/webp") => "image/webp",
        _ => return Err("Civitai 示例图格式不受支持。".into()),
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| error.without_url().to_string())?
    {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("Civitai 示例图超过 2 MiB。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(CivitaiSample {
        data: STANDARD.encode(bytes),
        mime_type: mime_type.into(),
    })
}

pub(crate) async fn read_civitai_preview(
    app: CoreContext,
    image_url: String,
    detail: bool,
) -> Result<CivitaiSample, String> {
    let width = if detail { 768 } else { 384 };
    let url = resized_image(&image_url, width).ok_or("Civitai 示例图地址无效。")?;
    fetch_image(&app, url).await
}

#[derive(Clone, Copy, Deserialize)]
pub(crate) enum ResourceKind {
    #[serde(rename = "LORA")]
    Lora,
    #[serde(rename = "Checkpoint")]
    Checkpoint,
    #[serde(rename = "VAE")]
    Vae,
    #[serde(rename = "Upscaler")]
    Upscaler,
    #[serde(rename = "Controlnet")]
    ControlNet,
    #[serde(rename = "TextualInversion")]
    Embedding,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ResourceSort {
    #[default]
    Relevant,
    MostDownloaded,
    HighestRated,
    Newest,
}

#[derive(Serialize)]
struct Resource {
    id: u64,
    name: String,
    creator: Option<String>,
    description: String,
    downloads: Option<u64>,
    likes: Option<u64>,
    tags: Vec<String>,
    versions: Vec<ResourceVersion>,
}

#[derive(Serialize)]
struct ResourceVersion {
    id: u64,
    name: String,
    base_model: String,
    description: String,
    published_at: Option<String>,
    trigger_words: Vec<String>,
    prompt_examples: Vec<String>,
    preview_urls: Vec<String>,
    files: Vec<ResourceFile>,
}

#[derive(Serialize)]
struct ResourceFile {
    id: u64,
    name: String,
    size_kb: Option<f64>,
    format: Option<String>,
    precision: Option<String>,
    primary: bool,
}

#[derive(Serialize)]
pub(crate) struct ResourcePage {
    items: Vec<Resource>,
    next_cursor: Option<String>,
}

pub(crate) async fn search_civitai_resources(
    app: CoreContext,
    query: String,
    kind: ResourceKind,
    base_model: String,
    sort: Option<ResourceSort>,
    cursor: Option<String>,
    limit: u32,
) -> Result<ResourcePage, String> {
    let url = catalog_url(
        &query,
        kind,
        &base_model,
        sort.unwrap_or_default(),
        cursor.as_deref(),
        limit,
    );
    let data = fetch_json(&app, url).await?;
    parse_catalog_page(&data, &base_model)
}

fn catalog_url(
    query: &str,
    kind: ResourceKind,
    base_model: &str,
    sort: ResourceSort,
    cursor: Option<&str>,
    limit: u32,
) -> Url {
    let query = query.trim();
    let mut url = Url::parse("https://civitai.com/api/v1/models").expect("static Civitai URL");
    {
        let mut params = url.query_pairs_mut();
        params
            .append_pair(
                "types",
                match kind {
                    ResourceKind::Lora => "LORA",
                    ResourceKind::Checkpoint => "Checkpoint",
                    ResourceKind::Vae => "VAE",
                    ResourceKind::Upscaler => "Upscaler",
                    ResourceKind::ControlNet => "Controlnet",
                    ResourceKind::Embedding => "TextualInversion",
                },
            )
            .append_pair("limit", &limit.clamp(1, 24).to_string())
            // PG-only search also drops non-adult models whose previews start at PG-13.
            // Search the full index, then filter models and images separately.
            .append_pair("nsfw", if query.is_empty() { "false" } else { "true" });
        if !query.is_empty() {
            params.append_pair("query", query);
        }
        if !base_model.is_empty() {
            params.append_pair("baseModels", base_model);
        }
        let sort = match sort {
            ResourceSort::Relevant => None,
            ResourceSort::MostDownloaded => Some("Most Downloaded"),
            ResourceSort::HighestRated => Some("Highest Rated"),
            ResourceSort::Newest => Some("Newest"),
        };
        if let Some(sort) = sort {
            params.append_pair("sort", sort);
        }
        if let Some(cursor) = cursor {
            params.append_pair("cursor", cursor);
        }
    }
    url
}

fn parse_catalog_page(data: &Value, base_model: &str) -> Result<ResourcePage, String> {
    let items = data["items"]
        .as_array()
        .ok_or("Civitai 未返回资源列表。")?
        .iter()
        .filter(|model| model["nsfw"] == false)
        .filter_map(|model| {
            let versions = model["modelVersions"]
                .as_array()?
                .iter()
                .filter(|version| base_model.is_empty() || version["baseModel"] == base_model)
                .filter_map(parse_version)
                .collect::<Vec<_>>();
            if versions.is_empty() {
                return None;
            }
            Some(Resource {
                id: model["id"].as_u64()?,
                name: model["name"].as_str()?.into(),
                creator: model["creator"]["username"].as_str().map(str::to_owned),
                description: description(&model["description"]),
                downloads: model["stats"]["downloadCount"].as_u64(),
                likes: model["stats"]["thumbsUpCount"].as_u64(),
                tags: string_items(&model["tags"]),
                versions,
            })
        })
        .collect();
    Ok(ResourcePage {
        items,
        next_cursor: data["metadata"]["nextCursor"].as_str().map(str::to_owned),
    })
}

fn description(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(12_000)
        .collect()
}

fn string_items(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

pub(super) fn trained_words(version: &Value) -> (Vec<String>, Vec<String>) {
    // Some authors paste a whole example prompt into a single trainedWords entry.
    string_items(&version["trainedWords"])
        .into_iter()
        .partition(|word| {
            !word.contains(['\n', '\r'])
                && word.split([',', '，']).count() <= 5
                && word.split_whitespace().count() <= 12
                && word.chars().count() <= 80
        })
}

fn parse_version(version: &Value) -> Option<ResourceVersion> {
    let files = version["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|file| matches!(file["type"].as_str(), Some("Model" | "Pruned Model")))
        .filter_map(|file| {
            let metadata = &file["metadata"];
            Some(ResourceFile {
                id: file["id"].as_u64()?,
                name: file["name"].as_str()?.to_owned(),
                size_kb: file["sizeKB"].as_f64(),
                format: metadata["format"].as_str().map(str::to_owned),
                precision: metadata["fp"].as_str().map(str::to_owned),
                primary: file["primary"].as_bool() == Some(true),
            })
        })
        .collect();
    let (trigger_words, prompt_examples) = trained_words(version);
    Some(ResourceVersion {
        id: version["id"].as_u64()?,
        name: version["name"].as_str()?.into(),
        base_model: version["baseModel"].as_str()?.into(),
        description: description(&version["description"]),
        published_at: version["publishedAt"].as_str().map(str::to_owned),
        trigger_words,
        prompt_examples,
        preview_urls: public_images(version, true)
            .take(3)
            .map(str::to_owned)
            .collect(),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn author_prompt_is_not_injected_as_a_trigger() {
        let example = "Hsin， 1girl, solo long flowing silver-blue white hair, fox-like ears, ornate gold hair accessories, red eyes";
        let data = serde_json::json!({"trainedWords": ["soft watercolor", example, "ink, wash"]});
        let (words, examples) = trained_words(&data);
        assert_eq!(words, ["soft watercolor", "ink, wash"]);
        assert_eq!(examples, [example]);
    }

    #[test]
    fn keyword_search_keeps_pg13_models_in_relevance_order_and_filters_previews() {
        let url = catalog_url(
            " 心月狐 ",
            ResourceKind::Lora,
            "",
            ResourceSort::Relevant,
            None,
            15,
        );
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(params["query"], "心月狐");
        assert_eq!(params["nsfw"], "true");
        assert!(!params.contains_key("sort"));
        let model = |id, name, nsfw| {
            serde_json::json!({
                "id": id, "name": name, "nsfw": nsfw, "modelVersions": [{
                    "id": id, "name": "v1", "baseModel": "Anima",
                    "images": [
                        { "type": "image", "nsfwLevel": 4, "url": "restricted" },
                        { "type": "image", "nsfwLevel": 2, "url": "pg13" },
                        { "type": "image", "url": "unrated" }
                    ]
                }]
            })
        };
        let data = serde_json::json!({
            "items": [model(1, "心月狐", true), model(3, "心月狐/hsin", false),
                model(2, "心月狐（鸣潮）", false), model(4, "心华", false)],
            "metadata": { "nextCursor": "5" }
        });
        let page = parse_catalog_page(&data, "Anima").unwrap();
        assert_eq!(
            page.items.iter().map(|m| m.id).collect::<Vec<_>>(),
            [3, 2, 4]
        );
        assert_eq!(page.items[0].versions[0].preview_urls, ["pg13"]);
        assert_eq!(page.next_cursor.as_deref(), Some("5"));
        assert!(parse_catalog_page(&data, "Pony").unwrap().items.is_empty());
    }

    #[test]
    fn browsing_preserves_filters_order_and_cursor() {
        let url = catalog_url(
            "",
            ResourceKind::Checkpoint,
            "SDXL 1.0",
            ResourceSort::MostDownloaded,
            Some("12|34"),
            12,
        );
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert!(!params.contains_key("query"));
        assert_eq!(params["nsfw"], "false");
        assert_eq!(params["types"], "Checkpoint");
        assert_eq!(params["baseModels"], "SDXL 1.0");
        assert_eq!(params["cursor"], "12|34");
        assert_eq!(params["sort"], "Most Downloaded");
    }

    #[test]
    fn accepts_civitai_cdn_and_preserves_the_file_path_when_resizing() {
        let image = "https://image.civitai.com/source/id/original=true/image.jpeg";
        assert_eq!(
            resized_image(image, 384).unwrap().path(),
            "/source/id/width=384/image.jpeg"
        );
        assert!(resized_image(
            "https://image.civitai.com.example.org/source/id/original=true/image.jpeg",
            384
        )
        .is_none());
        assert!(resized_image(
            "http://image.civitai.com/source/id/original=true/image.jpeg",
            384
        )
        .is_none());
    }

    #[test]
    fn catalog_version_keeps_distinct_files_with_identical_formats() {
        let version = serde_json::json!({
            "id": 20, "name": "v2", "baseModel": "Krea 2", "trainedWords": ["look"],
            "images": [
                { "type": "video", "nsfwLevel": 1, "url": "video" },
                { "type": "image", "nsfwLevel": 4, "url": "restricted" },
                { "type": "image", "nsfwLevel": 1, "url": "preview" }
            ],
            "files": [
                { "id": 9, "name": "r64.safetensors", "type": "Model", "sizeKB": 2048, "primary": true, "metadata": { "format": "SafeTensor", "fp": "bf16" } },
                { "id": 10, "name": "r32.safetensors", "type": "Model", "sizeKB": 1024, "metadata": { "format": "SafeTensor", "fp": "bf16" } },
                { "id": 11, "name": "training.zip", "type": "Training Data" }
            ]
        });
        let version = parse_version(&version).unwrap();
        assert_eq!(version.preview_urls, ["preview"]);
        assert_eq!(version.trigger_words, ["look"]);
        assert_eq!(version.files.len(), 2);
        assert!(version.files[0].primary);
        assert_eq!(version.files[1].id, 10);
        assert_eq!(version.files[1].size_kb, Some(1024.0));
        assert_eq!(version.files[1].precision.as_deref(), Some("bf16"));
        assert_eq!(
            resource_link(7, version.id, Some(version.files[1].id)),
            "https://civitai.com/api/download/models/20?fileId=10"
        );
        assert_eq!(
            resource_link(7, version.id, None),
            "https://civitai.com/models/7?modelVersionId=20"
        );
    }
}

pub(super) fn version_page(model_id: u64, version_id: u64) -> String {
    format!("https://civitai.com/models/{model_id}?modelVersionId={version_id}")
}

fn resource_link(model_id: u64, version_id: u64, file_id: Option<u64>) -> String {
    match file_id {
        Some(id) => format!("https://civitai.com/api/download/models/{version_id}?fileId={id}"),
        None => version_page(model_id, version_id),
    }
}

pub(crate) fn open_civitai_resource(
    model_id: u64,
    version_id: u64,
    file_id: Option<u64>,
) -> Result<(), String> {
    let url = resource_link(model_id, version_id, file_id);
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let wide: Vec<_> = url.encode_utf16().chain(Some(0)).collect();
        // The URL is built from numeric IDs and ShellExecute opens it in the registered browser.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                std::ptr::null(),
                wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize <= 32 {
            return Err("无法打开系统默认浏览器。".into());
        }
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(opener)
            .arg(url)
            .spawn()
            .map_err(|error| format!("无法打开系统默认浏览器：{error}"))?;
    }
    Ok(())
}

const CIVITAI_TOKEN_SERVICE: &str = "Ekaki Civitai";
const CIVITAI_TOKEN_ACCOUNT: &str = "api_token";
const MAX_CIVITAI_REDIRECTS: usize = 5;
const MAX_CIVITAI_FILE_BYTES: u64 = 20 * 1024 * 1024 * 1024;
const CIVITAI_PROGRESS_INTERVAL: Duration = Duration::from_millis(120);
const TOKEN_REQUIRED_MSG: &str = "该资源需要 Civitai API Token 授权下载。请点击上方「Civitai Token」填写后重试，或点击「在浏览器下载所选文件」。";

static ACTIVE_CIVITAI_DOWNLOAD: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

struct CivitaiDownloadGuard(Arc<AtomicBool>);

impl CivitaiDownloadGuard {
    fn acquire() -> Result<Self, String> {
        let mut slot = ACTIVE_CIVITAI_DOWNLOAD
            .lock()
            .map_err(|_| "无法获取 Civitai 下载锁")?;
        if slot.is_some() {
            return Err("已有 Civitai 模型正在下载中，请稍候或先取消".into());
        }
        let flag = Arc::new(AtomicBool::new(false));
        *slot = Some(flag.clone());
        Ok(Self(flag))
    }

    fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

impl Drop for CivitaiDownloadGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = ACTIVE_CIVITAI_DOWNLOAD.lock() {
            if slot
                .as_ref()
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.0))
            {
                *slot = None;
            }
        }
    }
}

#[cfg(windows)]
fn civitai_token_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(CIVITAI_TOKEN_SERVICE, CIVITAI_TOKEN_ACCOUNT)
        .map_err(|e| format!("无法访问 Windows 凭据管理器：{e}"))
}

pub(super) fn read_civitai_token() -> Result<Option<String>, String> {
    #[cfg(windows)]
    return match civitai_token_entry()?.get_password() {
        Ok(token) => {
            let trimmed = token.trim().to_owned();
            Ok((!trimmed.is_empty()).then_some(trimmed))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("无法读取 Civitai Token：{e}")),
    };
    #[cfg(not(windows))]
    Ok(None)
}

pub(crate) fn get_civitai_token_status() -> Result<bool, String> {
    Ok(read_civitai_token()?.is_some())
}

pub(crate) fn save_civitai_token(token: Option<String>) -> Result<bool, String> {
    let trimmed = token.as_deref().map(str::trim).filter(|s| !s.is_empty());
    #[cfg(windows)]
    {
        let entry = civitai_token_entry()?;
        match trimmed {
            Some(value) => {
                entry
                    .set_password(value)
                    .map_err(|e| format!("无法保存 Civitai Token：{e}"))?;
                Ok(true)
            }
            None => {
                match entry.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => Ok(false),
                    Err(e) => Err(format!("无法清除 Civitai Token：{e}")),
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = trimmed;
        Err("当前平台暂未接入系统凭据存储".into())
    }
}

pub(crate) fn cancel_civitai_download() -> bool {
    let Ok(slot) = ACTIVE_CIVITAI_DOWNLOAD.lock() else {
        return false;
    };
    if let Some(flag) = slot.as_ref() {
        flag.store(true, Ordering::Relaxed);
        true
    } else {
        false
    }
}

#[derive(Deserialize)]
pub(crate) struct DownloadCivitaiRequest {
    pub endpoint: String,
    pub install_path: String,
    pub kind: ResourceKind,
    pub model_id: u64,
    pub version_id: u64,
    pub file_id: u64,
    pub file_name: String,
    pub base_model: String,
    #[serde(default)]
    pub model_name: String,
    #[serde(default)]
    pub version_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub version_description: String,
    #[serde(default)]
    pub trigger_words: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub category: Option<Category>,
}

#[derive(Clone, Serialize)]
struct CivitaiDownloadProgressEvent {
    file_id: u64,
    file_name: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    percent: Option<u8>,
}

#[derive(Serialize)]
pub(crate) struct DownloadedCivitaiResource {
    pub saved_path: String,
    pub relative_filename: String,
    pub target_dir: String,
    pub category: Option<Category>,
    pub profile_saved: bool,
    pub profile: Option<super::lora_library::LoraProfile>,
}

fn emit_civitai_progress(app: &CoreContext, event: &CivitaiDownloadProgressEvent) {
    let _ = app
        .events
        .send(json!({ "event": "civitai:download-progress", "payload": event }).to_string());
}

fn is_civitai_token_host(url: &Url) -> bool {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    url.host_str()
        .map(str::to_ascii_lowercase)
        .is_some_and(|host| host == "civitai.com" || host.ends_with(".civitai.com"))
}

fn is_allowed_civitai_download_url(url: &Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    #[cfg(test)]
    if url.scheme() == "http" && is_loopback(url) {
        return true;
    }
    url.scheme() == "https" && !is_loopback(url) && url.host().is_some()
}

pub(crate) fn infer_lora_category(tags: &[String], name: &str, description: &str) -> Category {
    let lower_tags: Vec<String> = tags.iter().map(|t| t.trim().to_ascii_lowercase()).collect();
    let has_exact_tag = |words: &[&str]| {
        lower_tags
            .iter()
            .any(|tag| words.iter().any(|word| tag == word))
    };
    if has_exact_tag(&["lighting", "light", "光影", "打光", "逆光"]) {
        return Category::Lighting;
    }
    if has_exact_tag(&["character", "characters", "角色", "人物", "outfit", "costume", "cosplay", "vtuber"]) {
        return Category::Character;
    }
    if has_exact_tag(&["style", "artstyle", "art style", "styles", "画风", "风格"]) {
        return Category::Style;
    }

    let combined = format!(
        "{}\n{}\n{}",
        lower_tags.join(" "),
        name.to_ascii_lowercase(),
        strip_html_to_text(description).to_ascii_lowercase()
    );
    if ["lighting", "backlight", "rim light", "光影", "逆光", "打光"]
        .iter()
        .any(|kw| combined.contains(kw))
    {
        Category::Lighting
    } else if [
        "character",
        "角色",
        "人物",
        "cosplay",
        "vtuber",
        "outfit",
        "costume",
        "皮肤",
    ]
    .iter()
    .any(|kw| combined.contains(kw))
    {
        Category::Character
    } else if [
        "style",
        "artstyle",
        "watercolor",
        "lineart",
        "sketch",
        "2.5d",
        "画风",
        "风格",
        "厚涂",
        "水彩",
    ]
    .iter()
    .any(|kw| combined.contains(kw))
    {
        Category::Style
    } else {
        Category::Other
    }
}

fn normalize_dir_key(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn base_model_folder_name(base_model: &str) -> String {
    let key = normalize_dir_key(base_model);
    let mapped = match key.as_str() {
        "krea2" | "krea2turbo" | "krea2raw" => "krea2",
        "anima" => "anima",
        "illustrious" | "illustriousxl" => "illustrious",
        "noobai" | "noobaixl" => "noobai",
        "sdxl10" | "sdxl" => "sdxl",
        "pony" | "ponyxl" => "pony",
        "flux1d" | "flux1s" | "flux" => "flux",
        _ => "",
    };
    if !mapped.is_empty() {
        return mapped.to_owned();
    }
    let cleaned: String = base_model
        .trim()
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "other".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn default_category_folder(category: Category) -> &'static str {
    match category {
        Category::Character => "角色",
        Category::Style => "画风",
        Category::Lighting => "光影",
        Category::Other => "其他",
    }
}

pub(super) fn resolve_lora_subdir(loras_root: &Path, base_model: &str, category: Category) -> PathBuf {
    let target_key = normalize_dir_key(base_model);
    let existing_base = std::fs::read_dir(loras_root).ok().and_then(|entries| {
        entries.flatten().find_map(|entry| {
            let path = entry.path();
            if !path.is_dir() {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let dir_key = normalize_dir_key(&name);
            (!target_key.is_empty() && (dir_key == target_key || target_key.starts_with(&dir_key) && dir_key.len() >= 4))
                .then_some(path)
        })
    });
    let base_dir = existing_base.unwrap_or_else(|| loras_root.join(base_model_folder_name(base_model)));

    let existing_category = std::fs::read_dir(&base_dir).ok().and_then(|entries| {
        entries.flatten().find_map(|entry| {
            let path = entry.path();
            if !path.is_dir() {
                return None;
            }
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            (super::lora_library::purpose(&name) == Some(category)).then_some(path)
        })
    });
    existing_category.unwrap_or_else(|| base_dir.join(default_category_folder(category)))
}

pub(super) fn sanitize_model_filename(raw: &str, version_id: u64) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        return format!("civitai_{version_id}.safetensors");
    }
    if Path::new(trimmed).extension().is_none() {
        format!("{trimmed}.safetensors")
    } else {
        trimmed.to_owned()
    }
}

pub(super) fn strip_html_to_text(html: &str) -> String {
    let mut text = html.to_owned();
    for tag in ["</p>", "</h1>", "</h2>", "</h3>", "</h4>"] {
        text = text.replace(tag, "\n\n");
        text = text.replace(&tag.to_ascii_uppercase(), "\n\n");
    }
    for tag in ["<br>", "<br/>", "<br />", "</li>", "</div>"] {
        text = text.replace(tag, "\n");
        text = text.replace(&tag.to_ascii_uppercase(), "\n");
    }
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    let decoded = out
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ");
    let mut lines = Vec::new();
    let mut empty_run = 0usize;
    for line in decoded.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            empty_run += 1;
            if empty_run <= 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            empty_run = 0;
            lines.push(trimmed.to_owned());
        }
    }
    lines.join("\n").trim().chars().take(1200).collect()
}

fn is_native_path(path: &Path) -> bool {
    #[cfg(windows)]
    {
        matches!(
            path.components().next(),
            Some(std::path::Component::Prefix(_))
        )
    }
    #[cfg(not(windows))]
    {
        path.is_absolute()
    }
}

fn has_native_existing_ancestor(path: &Path) -> bool {
    if !is_native_path(path) {
        return false;
    }
    let mut cursor = Some(path);
    while let Some(current) = cursor {
        if current.is_dir() {
            return true;
        }
        cursor = current.parent();
    }
    false
}

fn pick_native_model_root(
    dirs: &HashMap<String, Vec<PathBuf>>,
    folders: &[&str],
) -> Option<PathBuf> {
    for key in folders {
        if let Some(paths) = dirs.get(*key) {
            if let Some(found) = paths
                .iter()
                .find(|p| is_native_path(p) && p.is_dir())
                .or_else(|| paths.iter().find(|p| has_native_existing_ancestor(p)))
            {
                return Some(found.clone());
            }
        }
    }
    None
}

pub(super) async fn resolve_model_root(
    endpoint: &str,
    install_path: &str,
    folders: &[&str],
) -> Result<PathBuf, String> {
    let normalized = comfy::normalize_endpoint(endpoint);
    if let Ok(url) = Url::parse(&normalized) {
        if is_loopback(&url) {
            if let Ok(client) = HttpClientFactory::local_shared() {
                if let Ok(resp) = client
                    .get(format!("{normalized}/internal/folder_paths"))
                    .timeout(std::time::Duration::from_secs(4))
                    .send()
                    .await
                {
                    if resp.status().is_success() {
                        if let Ok(dirs) = resp.json::<HashMap<String, Vec<PathBuf>>>().await {
                            if let Some(found) = pick_native_model_root(&dirs, folders) {
                                return Ok(found);
                            }
                        }
                    }
                }
            }
        }
    }

    let trimmed = install_path.trim();
    if !trimmed.is_empty() {
        let install = Path::new(trimmed);
        let root = if install.is_dir() {
            install
        } else {
            install.parent().unwrap_or(install)
        };
        for models_dir in [root.join("ComfyUI").join("models"), root.join("models")] {
            for key in folders {
                let candidate = models_dir.join(key);
                if candidate.is_dir() {
                    return Ok(candidate);
                }
            }
            if models_dir.is_dir() {
                return Ok(models_dir.join(folders[0]));
            }
        }
    }

    Err("未找到本机 ComfyUI 模型目录（云端或远端 ComfyUI 路径无法在本机直接写入）。请先连接本地 ComfyUI 或在「设置 → ComfyUI」中配置本机安装路径。".into())
}

pub(crate) async fn download_civitai_resource(
    app: CoreContext,
    request: DownloadCivitaiRequest,
) -> Result<DownloadedCivitaiResource, String> {
    let folders: &[&str] = match request.kind {
        ResourceKind::Lora => &["loras"],
        ResourceKind::Checkpoint => &["checkpoints", "diffusion_models"],
        ResourceKind::Vae => &["vae"],
        ResourceKind::Upscaler => &["upscale_models"],
        ResourceKind::ControlNet => &["controlnet"],
        ResourceKind::Embedding => &["embeddings"],
    };
    let model_root = resolve_model_root(&request.endpoint, &request.install_path, folders).await?;
    let token = read_civitai_token()?;
    let download_url = Url::parse(&format!(
        "https://civitai.com/api/download/models/{}?type=Model&fileId={}",
        request.version_id, request.file_id
    ))
    .map_err(|e| e.to_string())?;
    download_civitai_resource_from(&app, &request, download_url, &model_root, token.as_deref()).await
}

async fn download_civitai_resource_from(
    app: &CoreContext,
    request: &DownloadCivitaiRequest,
    initial_url: Url,
    model_root: &Path,
    token: Option<&str>,
) -> Result<DownloadedCivitaiResource, String> {
    if !is_allowed_civitai_download_url(&initial_url) {
        return Err("拒绝从不受信任的下载地址获取模型文件".into());
    }
    let guard = CivitaiDownloadGuard::acquire()?;

    let category = match request.kind {
        ResourceKind::Lora => Some(request.category.unwrap_or_else(|| {
            infer_lora_category(&request.tags, &request.model_name, &request.description)
        })),
        _ => None,
    };
    let target_dir = match category {
        Some(cat) => resolve_lora_subdir(model_root, &request.base_model, cat),
        None => model_root.to_path_buf(),
    };
    tokio::fs::create_dir_all(&target_dir)
        .await
        .map_err(|e| format!("创建模型目录失败：{e}"))?;

    let safe_name = sanitize_model_filename(&request.file_name, request.version_id);
    let dest_path = target_dir.join(&safe_name);
    let part_path = target_dir.join(format!("{safe_name}.part"));

    let mut current_url = initial_url;
    let response = {
        let mut hops = 0usize;
        loop {
            if guard.is_cancelled() {
                return Err("已取消下载".into());
            }
            let client = HttpClientFactory::from_settings(app, &current_url)?;
            let mut req = client
                .get(current_url.clone())
                .header(USER_AGENT, "Ekaki/0.1.1");
            let send_auth = is_civitai_token_host(&current_url)
                || (cfg!(test) && hops == 0 && is_loopback(&current_url));
            if send_auth {
                if let Some(tok) = token {
                    req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
                }
            }
            let resp = req
                .send()
                .await
                .map_err(|_| "下载失败，请检查网络或「设置 → 网络」代理配置".to_owned())?;

            let status = resp.status();
            if matches!(
                status,
                StatusCode::MOVED_PERMANENTLY
                    | StatusCode::FOUND
                    | StatusCode::SEE_OTHER
                    | StatusCode::TEMPORARY_REDIRECT
                    | StatusCode::PERMANENT_REDIRECT
            ) {
                if hops >= MAX_CIVITAI_REDIRECTS {
                    return Err("下载跳转次数过多".into());
                }
                let loc = resp
                    .headers()
                    .get(LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| "下载跳转缺少目标地址".to_owned())?;
                let lower_loc = loc.to_ascii_lowercase();
                if lower_loc.contains("/login") || lower_loc.contains("/sign-in") {
                    return Err(TOKEN_REQUIRED_MSG.into());
                }
                let next_url = current_url
                    .join(loc)
                    .map_err(|_| "下载跳转地址无效".to_owned())?;
                if !is_allowed_civitai_download_url(&next_url) {
                    return Err("拒绝跳转到不受信任的下载地址".into());
                }
                current_url = next_url;
                hops += 1;
                continue;
            }
            if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
                return Err(TOKEN_REQUIRED_MSG.into());
            }
            if !status.is_success() {
                return Err(format!("下载失败（HTTP {}）", status.as_u16()));
            }
            let content_type = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            if content_type.contains("text/html") {
                return Err(TOKEN_REQUIRED_MSG.into());
            }
            break resp;
        }
    };

    let total_bytes = response.content_length();
    if total_bytes.is_some_and(|n| n > MAX_CIVITAI_FILE_BYTES) {
        return Err("模型文件体积超出安全限制".into());
    }

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("无法创建临时下载文件：{e}"))?;
    let mut stream = response.bytes_stream();
    let mut downloaded = 0u64;
    let mut last_emit = Instant::now();
    let mut last_percent: Option<u8> = None;

    let download_result: Result<(), String> = async {
        while let Some(item) = stream.next().await {
            if guard.is_cancelled() {
                return Err("已取消下载".into());
            }
            let chunk = item.map_err(|_| "下载连接中断，请检查网络后重试".to_owned())?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > MAX_CIVITAI_FILE_BYTES {
                return Err("模型文件体积超出安全限制".into());
            }
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("写入模型文件失败：{e}"))?;
            let percent = total_bytes
                .filter(|&total| total > 0)
                .map(|total| ((downloaded.saturating_mul(100)) / total).min(100) as u8);
            let jumped = percent.is_some_and(|p| last_percent.is_none_or(|prev| p > prev));
            if jumped || last_emit.elapsed() >= CIVITAI_PROGRESS_INTERVAL {
                emit_civitai_progress(
                    app,
                    &CivitaiDownloadProgressEvent {
                        file_id: request.file_id,
                        file_name: safe_name.clone(),
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent,
                    },
                );
                last_emit = Instant::now();
                last_percent = percent;
            }
        }
        file.flush()
            .await
            .map_err(|e| format!("刷新模型文件失败：{e}"))?;
        Ok(())
    }
    .await;

    drop(file);
    if let Err(err) = download_result {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(err);
    }

    let is_safetensors = dest_path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("safetensors"));
    let (file_trigger, file_effect) = if is_safetensors {
        match super::lora_library::extract_safetensors_hints(&part_path) {
            Ok(hints) => hints,
            Err(err) => {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(format!("下载的文件不是有效的 SafeTensors 模型：{err}"));
            }
        }
    } else {
        (String::new(), String::new())
    };

    if dest_path.exists() {
        tokio::fs::remove_file(&dest_path)
            .await
            .map_err(|e| format!("无法覆盖旧文件：{e}"))?;
    }
    tokio::fs::rename(&part_path, &dest_path)
        .await
        .map_err(|e| format!("无法移动模型文件到目标目录：{e}"))?;

    emit_civitai_progress(
        app,
        &CivitaiDownloadProgressEvent {
            file_id: request.file_id,
            file_name: safe_name.clone(),
            downloaded_bytes: downloaded,
            total_bytes: total_bytes.or(Some(downloaded)),
            percent: Some(100),
        },
    );

    let relative_filename = dest_path
        .strip_prefix(model_root)
        .unwrap_or(&dest_path)
        .to_string_lossy()
        .replace('\\', "/");

    let (profile_saved, profile) = if matches!(request.kind, ResourceKind::Lora) {
        let trigger_words = if !request.trigger_words.is_empty() {
            request.trigger_words.join(", ")
        } else {
            file_trigger
        };
        let clean_effect = {
            let ver = strip_html_to_text(&request.version_description);
            let desc = strip_html_to_text(&request.description);
            if !desc.is_empty() {
                desc
            } else if !ver.is_empty() {
                ver
            } else {
                file_effect
            }
        };
        let model_notes = if request.version_name.trim().is_empty() {
            request.base_model.trim().to_owned()
        } else {
            format!("{} · {}", request.base_model.trim(), request.version_name.trim())
        };
        let source_url = version_page(request.model_id, request.version_id);
        match super::lora_library::upsert_civitai_lora_profile(
            app,
            &request.endpoint,
            &relative_filename,
            &trigger_words,
            &clean_effect,
            &model_notes,
            &source_url,
        ) {
            Ok(saved) => (true, Some(saved)),
            Err(_) => (false, None),
        }
    } else {
        (false, None)
    };

    Ok(DownloadedCivitaiResource {
        saved_path: dest_path.to_string_lossy().into_owned(),
        relative_filename,
        target_dir: target_dir.to_string_lossy().into_owned(),
        category,
        profile_saved,
        profile,
    })
}

#[cfg(test)]
mod download_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn minimal_safetensors_bytes() -> Vec<u8> {
        let header = serde_json::json!({
            "__metadata__": {
                "modelspec.trigger_phrase": "meta_trigger",
                "modelspec.description": "meta desc"
            },
            "w": {
                "dtype": "F16",
                "shape": [1],
                "data_offsets": [0, 2]
            }
        })
        .to_string();
        let header_bytes = header.as_bytes();
        let mut out = Vec::with_capacity(8 + header_bytes.len() + 2);
        out.extend_from_slice(&(header_bytes.len() as u64).to_le_bytes());
        out.extend_from_slice(header_bytes);
        out.extend_from_slice(&[0u8, 0u8]);
        out
    }

    #[test]
    fn infers_lora_category_from_tags_and_title() {
        assert!(matches!(
            infer_lora_category(&["character".into(), "anime".into()], "Aria", "style notes"),
            Category::Character
        ));
        assert!(matches!(
            infer_lora_category(&["style".into()], "Soft Wash", "watercolor"),
            Category::Style
        ));
        assert!(matches!(
            infer_lora_category(&["lighting".into()], "Rim Glow", ""),
            Category::Lighting
        ));
        assert!(matches!(
            infer_lora_category(&[], "Misc Helper", ""),
            Category::Other
        ));
    }

    #[test]
    fn reuses_existing_user_base_and_category_subdirs_or_creates_defaults() {
        let root = tempfile::tempdir().unwrap();
        let krea = root.path().join("krea2");
        let existing_style = krea.join("二次元画风");
        std::fs::create_dir_all(&existing_style).unwrap();

        assert_eq!(
            resolve_lora_subdir(root.path(), "Krea 2", Category::Style),
            existing_style
        );
        assert_eq!(
            resolve_lora_subdir(root.path(), "Krea 2", Category::Character),
            krea.join("角色")
        );
        assert_eq!(
            resolve_lora_subdir(root.path(), "Anima", Category::Lighting),
            root.path().join("anima").join("光影")
        );
    }

    #[test]
    fn strips_html_author_notes_cleanly() {
        let html = "<p>Hello &amp; <b>World</b><br/>Line 2</p><p>Line 3</p>";
        assert_eq!(strip_html_to_text(html), "Hello & World\nLine 2\n\nLine 3");
    }

    #[cfg(windows)]
    #[test]
    fn pick_native_model_root_rejects_posix_paths_on_windows() {
        let mut dirs = HashMap::new();
        dirs.insert(
            "loras".to_owned(),
            vec![PathBuf::from("/data/krea/ComfyUI/models/loras")],
        );
        assert!(pick_native_model_root(&dirs, &["loras"]).is_none());

        let temp = tempfile::tempdir().unwrap();
        let nested = temp.path().join("models").join("loras");
        dirs.insert("loras".to_owned(), vec![nested.clone()]);
        assert_eq!(pick_native_model_root(&dirs, &["loras"]), Some(nested));
    }

    #[tokio::test]
    async fn download_civitai_resource_follows_redirect_without_leaking_token_validates_safetensors_and_autofills_profile() {
        let root = tempfile::tempdir().unwrap();
        let app = CoreContext::new(
            root.path().join("data"),
            root.path().join("config"),
            root.path().join("logs"),
        );
        let loras_root = root.path().join("loras");
        std::fs::create_dir_all(loras_root.join("krea2").join("角色")).unwrap();
        let model_bytes = minimal_safetensors_bytes();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_auth = Arc::new(Mutex::new(Vec::<bool>::new()));
        let seen_auth_task = seen_auth.clone();
        let server_bytes = model_bytes.clone();
        let server = tokio::spawn(async move {
            let responses = vec![
                ("HTTP/1.1 302 Found\r\nLocation: /cdn/angels.safetensors".to_owned(), Vec::new()),
                ("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream".to_owned(), server_bytes),
                ("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8".to_owned(), b"<html>Login</html>".to_vec()),
            ];
            for (head, body) in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                seen_auth_task.lock().unwrap().push(req.contains("authorization: bearer test-secret"));
                let header = format!("{head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                socket.write_all(header.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
            }
        });

        let request = DownloadCivitaiRequest {
            endpoint: "http://127.0.0.1:8188".into(),
            install_path: String::new(),
            kind: ResourceKind::Lora,
            model_id: 123,
            version_id: 456,
            file_id: 789,
            file_name: "Angels.safetensors".into(),
            base_model: "Krea 2".into(),
            model_name: "Angels Trio".into(),
            version_name: "v1".into(),
            description: "<p>Three character pack</p>".into(),
            version_description: String::new(),
            trigger_words: vec!["aria".into(), "sunna".into()],
            tags: vec!["character".into()],
            category: None,
        };
        let url = Url::parse(&format!("http://{addr}/api/download/models/456?fileId=789")).unwrap();
        let done = download_civitai_resource_from(&app, &request, url.clone(), &loras_root, Some("test-secret"))
            .await
            .unwrap();
        assert_eq!(done.relative_filename, "krea2/角色/Angels.safetensors");
        assert!(done.profile_saved);
        let profile = serde_json::to_value(done.profile.unwrap()).unwrap();
        assert_eq!(profile["trigger_words"], "aria, sunna");
        assert_eq!(profile["effect"], "Three character pack");
        assert_eq!(profile["source"], "civitai");
        assert_eq!(profile["source_detail"], "https://civitai.com/models/123?modelVersionId=456");
        assert_eq!(*seen_auth.lock().unwrap(), vec![true, false]);

        let err = download_civitai_resource_from(&app, &request, url, &loras_root, None)
            .await
            .err()
            .unwrap();
        assert!(err.contains("Civitai API Token"));
        assert!(!loras_root.join("krea2").join("角色").join("Angels.safetensors.part").exists());

        server.await.unwrap();
    }

    #[test]
    fn sample_urls_selects_up_to_three_unique_sfw_civitai_images() {
        let version = json!({
            "images": [
                { "type": "image", "nsfwLevel": 2, "url": "https://image.civitai.com/a/b/original/skip-pg13.jpeg" },
                { "type": "video", "nsfwLevel": 1, "url": "https://image.civitai.com/a/b/original/skip-video.mp4" },
                { "type": "image", "nsfwLevel": 1, "url": "https://other.example/a/b/original/skip-host.jpeg" },
                { "type": "image", "nsfwLevel": 1, "url": "https://image.civitai.com/a/b/original/one.jpeg" },
                { "type": "image", "nsfwLevel": 1, "url": "https://image.civitai.com/a/b/original/one.jpeg" },
                { "type": "image", "nsfwLevel": 1, "url": "https://image.civitai.com/a/b/original/two.png" },
                { "type": "image", "nsfwLevel": 1, "url": "https://image.civitai.com/a/b/original/three.webp" },
                { "type": "image", "nsfwLevel": 1, "url": "https://image.civitai.com/a/b/original/four.jpeg" }
            ]
        });
        let urls: Vec<_> = sample_urls(&version, 3).into_iter().map(|u| u.to_string()).collect();
        assert_eq!(
            urls,
            vec![
                "https://image.civitai.com/a/b/width=512/one.jpeg",
                "https://image.civitai.com/a/b/width=512/two.png",
                "https://image.civitai.com/a/b/width=512/three.webp",
            ]
        );
    }
}
