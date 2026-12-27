use crate::context::CoreContext;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use png::text_metadata::{EncodableTextChunk, TEXtChunk};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

const KEYWORD: &str = "ekaki_card_v1";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardKind {
    Character,
    Style,
}

#[derive(Serialize, Deserialize)]
pub struct CardLora {
    filename: String,
    default_weight: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    autov2: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    civitai_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_family: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct PortableCard {
    schema_version: String,
    #[serde(rename = "type")]
    kind: CardKind,
    id: String,
    name: String,
    trigger_word: String,
    #[serde(default)]
    appearance_tags: Vec<String>,
    #[serde(default)]
    negative_avoid: Vec<String>,
    #[serde(default)]
    loras: Vec<CardLora>,
    #[serde(default)]
    reference_images: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recommended_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recommended_sampler: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recommended_cfg: Option<f64>,
}

impl PortableCard {
    fn validate(&self) -> Result<(), String> {
        if self.schema_version != "1.0" {
            return Err(format!(
                "当前版本无法读取 {} 格式的 Ekaki 卡片",
                self.schema_version
            ));
        }
        if self.id.trim().is_empty()
            || self.name.trim().is_empty()
            || self.trigger_word.trim().is_empty()
        {
            return Err("Ekaki 卡片需要 ID、名称和触发词".into());
        }
        Ok(())
    }
}

fn read_png(bytes: &[u8]) -> Result<png::Reader<Cursor<&[u8]>>, String> {
    let invalid = |error| format!("PNG 无法读取：{error}");
    let mut reader = png::Decoder::new(Cursor::new(bytes))
        .read_info()
        .map_err(invalid)?;
    reader.finish().map_err(invalid)?;
    Ok(reader)
}

fn card_metadata(info: &png::Info<'_>) -> Result<Option<PortableCard>, String> {
    let Some(text) = info
        .uncompressed_latin1_text
        .iter()
        .rev()
        .find(|chunk| chunk.keyword == KEYWORD)
    else {
        return Ok(None);
    };
    let card: PortableCard =
        serde_json::from_str(&text.text).map_err(|e| format!("卡片 JSON 无法读取：{e}"))?;
    card.validate()?;
    Ok(Some(card))
}

fn decode_card(bytes: &[u8]) -> Result<PortableCard, String> {
    card_metadata(read_png(bytes)?.info())?.ok_or("PNG 中没有 Ekaki 角色卡或画风卡".into())
}

fn encode_card(bytes: &[u8], card: &PortableCard) -> Result<Vec<u8>, String> {
    card.validate()?;
    read_png(bytes)?;
    let json = serde_json::to_string(card).map_err(|e| e.to_string())?;
    // PNG tEXt is Latin-1. JSON Unicode escapes preserve names and tags in any language.
    let mut text = String::with_capacity(json.len());
    for character in json.chars() {
        if character.is_ascii() {
            text.push(character);
        } else {
            for unit in character.encode_utf16(&mut [0; 2]) {
                write!(text, "\\u{unit:04x}").expect("writing to String");
            }
        }
    }
    let card_chunk = TEXtChunk::new(KEYWORD, text);
    let mut output = Vec::with_capacity(bytes.len());
    output.extend_from_slice(&bytes[..8]);
    let mut remaining = &bytes[8..];
    loop {
        let data_len = u32::from_be_bytes(remaining[..4].try_into().unwrap()) as usize;
        let (chunk, tail) = remaining.split_at(12 + data_len);
        let kind = &chunk[4..8];
        if kind == b"IEND" {
            output.extend_from_slice(chunk);
            return Ok(output);
        }
        if !matches!(kind, b"tEXt" | b"iTXt" | b"zTXt" | b"eXIf") {
            output.extend_from_slice(chunk);
        }
        if kind == b"IHDR" {
            card_chunk
                .encode(&mut output)
                .map_err(|e| format!("卡片元数据无法写入：{e}"))?;
        }
        remaining = tail;
    }
}

#[derive(Serialize)]
pub struct CardAsset {
    card: PortableCard,
    cover_base64: String,
}

fn card_path(dir: &Path, id: &str) -> PathBuf {
    let hash = Sha256::digest(id.as_bytes());
    dir.join(format!("{hash:x}.png"))
}

fn store_card(dir: &Path, card: PortableCard, png_bytes: &[u8]) -> Result<CardAsset, String> {
    let path = card_path(dir, &card.id);
    fs::create_dir_all(dir).map_err(|e| format!("无法创建卡库：{e}"))?;
    let temporary = dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    if let Err(error) = fs::write(&temporary, png_bytes).and_then(|_| fs::rename(&temporary, &path))
    {
        let _ = fs::remove_file(&temporary);
        return Err(format!("无法保存卡片：{error}"));
    }
    Ok(CardAsset {
        card,
        cover_base64: STANDARD.encode(png_bytes),
    })
}

pub(crate) async fn read_card_cover(app: &CoreContext, id: &str) -> Result<Vec<u8>, String> {
    let path = card_path(&app.data_dir.join("cards"), id);
    tokio::task::spawn_blocking(move || {
        fs::read(path).map_err(|error| format!("读取角色卡封面失败：{error}"))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreationPng {
    card: Option<PortableCard>,
    existing_name: Option<String>,
    workflow_json: Option<String>,
}

fn inspect_creation(dir: &Path, png_bytes: &[u8]) -> Result<CreationPng, String> {
    let reader = read_png(png_bytes)?;
    let card = card_metadata(reader.info())?;
    let mut existing_name = None;
    if let Some(incoming) = &card {
        let path = card_path(dir, &incoming.id);
        if path.try_exists().map_err(|e| e.to_string())? {
            let bytes = fs::read(path).map_err(|e| format!("无法检查已有卡片：{e}"))?;
            existing_name = Some(decode_card(&bytes)?.name);
        }
    }
    Ok(CreationPng {
        card,
        existing_name,
        workflow_json: crate::comfy::topology::png_workflow(reader.info())?,
    })
}

pub async fn inspect_creation_png(
    app: CoreContext,
    png_bytes: Vec<u8>,
) -> Result<CreationPng, String> {
    let dir = app.data_dir.join("cards");
    tokio::task::spawn_blocking(move || inspect_creation(&dir, &png_bytes))
        .await
        .map_err(|e| e.to_string())?
}

fn delete_card(dir: &Path, id: &str) -> Result<(), String> {
    if id.trim().is_empty() {
        return Err("卡片 ID 不能为空。".into());
    }
    fs::remove_file(card_path(dir, id)).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "要删除的卡片已不存在。".into(),
        _ => format!("删除卡片失败：{error}"),
    })
}

pub async fn delete_card_png(app: CoreContext, id: String) -> Result<(), String> {
    let dir = app.data_dir.join("cards");
    tokio::task::spawn_blocking(move || delete_card(&dir, &id))
        .await
        .map_err(|error| error.to_string())?
}

#[derive(Deserialize)]
pub struct SaveCardFromShotRequest {
    pub endpoint: Option<String>,
    pub subfolder: String,
    pub filename: String,
    pub card: PortableCard,
}

fn save_shot_card(dir: &Path, card: PortableCard, shot_png: &[u8]) -> Result<CardAsset, String> {
    let png = encode_card(shot_png, &card)?;
    store_card(dir, card, &png)
}

pub async fn save_card_from_image(
    app: CoreContext,
    card: PortableCard,
    png_bytes: Vec<u8>,
) -> Result<CardAsset, String> {
    let dir = app.data_dir.join("cards");
    tokio::task::spawn_blocking(move || save_shot_card(&dir, card, &png_bytes))
        .await
        .map_err(|error| error.to_string())?
}

pub async fn save_card_from_shot(
    app: CoreContext,
    request: SaveCardFromShotRequest,
) -> Result<CardAsset, String> {
    let dir = app.data_dir.join("cards");
    let png = crate::comfy::output::read_shot_png(
        &app,
        request.endpoint,
        request.subfolder,
        request.filename,
    )
    .await?;
    tokio::task::spawn_blocking(move || save_shot_card(&dir, request.card, &png))
        .await
        .map_err(|error| error.to_string())?
}

pub async fn list_card_pngs(app: CoreContext) -> Result<Vec<CardAsset>, String> {
    let dir = app.data_dir.join("cards");
    tokio::task::spawn_blocking(move || {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("无法读取卡库：{e}")),
        };
        let mut cards = Vec::new();
        for entry in entries {
            let path = entry.map_err(|e| format!("无法读取卡库条目：{e}"))?.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("png") {
                continue;
            }
            let bytes =
                fs::read(&path).map_err(|e| format!("无法读取卡片 {}：{e}", path.display()))?;
            let card = decode_card(&bytes).map_err(|e| format!("卡片 {}：{e}", path.display()))?;
            cards.push(CardAsset {
                card,
                cover_base64: STANDARD.encode(&bytes),
            });
        }
        cards.sort_by(|a, b| a.card.name.cmp(&b.card.name));
        Ok(cards)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn write_card_png(png_bytes: Vec<u8>, card: PortableCard) -> Result<Vec<u8>, String> {
    tokio::task::spawn_blocking(move || encode_card(&png_bytes, &card))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct ResolvedLora {
    filename: String,
    weight: f64,
}

pub(crate) fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file =
        File::open(path).map_err(|e| format!("无法打开 LoRA {}：{e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let len = file
            .read(&mut buffer)
            .map_err(|e| format!("无法读取 LoRA {}：{e}", path.display()))?;
        if len == 0 {
            return Ok(format!("{:x}", hasher.finalize()));
        }
        hasher.update(&buffer[..len]);
    }
}

fn normalize_lora_rel_path(name: &str) -> String {
    name.replace('\\', "/").trim_start_matches('/').to_string()
}

fn lora_basename(name: &str) -> &str {
    name.rsplit(['/', '\\']).next().unwrap_or(name)
}

pub async fn resolve_card_lora(
    install_path: String,
    available: Vec<String>,
    bindings: Vec<CardLora>,
) -> Result<Option<ResolvedLora>, String> {
    tokio::task::spawn_blocking(move || {
        for binding in bindings {
            let binding_norm = normalize_lora_rel_path(&binding.filename);
            let binding_base = lora_basename(&binding.filename);
            let exact_match = available
                .iter()
                .find(|name| normalize_lora_rel_path(name).eq_ignore_ascii_case(&binding_norm));
            let basename_match = available
                .iter()
                .find(|name| lora_basename(name).eq_ignore_ascii_case(binding_base));
            let name_candidate = exact_match.or(basename_match);
            if binding.sha256.is_none() && binding.autov2.is_none() {
                if let Some(filename) = name_candidate {
                    return Ok(Some(ResolvedLora {
                        filename: filename.clone(),
                        weight: binding.default_weight,
                    }));
                }
                continue;
            }
            let paths = name_candidate
                .into_iter()
                .chain(available.iter().filter(|name| Some(*name) != name_candidate));
            let mut candidate_checked_locally = false;
            for filename in paths {
                let Some(path) =
                    crate::models::find_local_safetensors(&install_path, &["loras"], filename)
                else {
                    continue;
                };
                let hash = sha256_file(&path)?;
                if Some(filename) == name_candidate {
                    candidate_checked_locally = true;
                }
                let matched = match &binding.sha256 {
                    Some(expected) => hash.eq_ignore_ascii_case(expected),
                    None => binding
                        .autov2
                        .as_deref()
                        .is_some_and(|expected| hash[..10].eq_ignore_ascii_case(expected)),
                };
                if matched {
                    return Ok(Some(ResolvedLora {
                        filename: filename.clone(),
                        weight: binding.default_weight,
                    }));
                }
            }
            if let Some(filename) = name_candidate.filter(|_| !candidate_checked_locally) {
                return Ok(Some(ResolvedLora {
                    filename: filename.clone(),
                    weight: binding.default_weight,
                }));
            }
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests;
