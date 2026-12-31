use super::{
    civitai::{fetch_json, fetch_samples, trained_words, version_page, CivitaiSample},
    find_local_safetensors, read_safetensors_metadata, safetensors_relative_path,
};
use crate::context::CoreContext;
use crate::{
    comfy,
    comfy::workflow::LoraCategory as Category,
    network::{is_loopback, HttpClientFactory},
};
use safetensors::tensor::Metadata;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct LoraProfile {
    aliases: String,
    effect: String,
    trigger_words: String,
    model_notes: String,
    recommended_weights: BTreeMap<String, f64>,
    source: Option<LoraSource>,
    source_name: String,
    source_detail: String,
    reference_shot_id: Option<String>,
    reference_image_id: Option<String>,
}

#[cfg(test)]
#[test]
fn custom_source_name_round_trips_without_replacing_old_source_details() {
    let mut profile: LoraProfile =
        serde_json::from_str(r#"{"source":"other","source_detail":"https://example.com"}"#)
            .unwrap();
    assert!(profile.source_name.is_empty());
    profile.source_name = "作者主页".into();
    let restored: LoraProfile =
        serde_json::from_value(serde_json::to_value(profile).unwrap()).unwrap();
    assert_eq!(restored.source_name, "作者主页");
    assert_eq!(restored.source_detail, "https://example.com");
}

#[derive(Serialize)]
pub(crate) struct CivitaiLora {
    base_model: String,
    effect: String,
    trigger_words: String,
    prompt_examples: Vec<String>,
    url: String,
    title: String,
    model_effect: String,
    sample: Option<CivitaiSample>,
    samples: Vec<CivitaiSample>,
    notes: Vec<String>,
}

pub(crate) async fn lookup_lora_civitai(
    app: CoreContext,
    install_path: String,
    filename: String,
    research: bool,
    include_sample: bool,
) -> Result<CivitaiLora, String> {
    let hash = tokio::task::spawn_blocking(move || {
        let file = find_local_safetensors(&install_path, &["loras"], &filename)
            .ok_or("找不到 LoRA 文件，请核对 ComfyUI 本机安装目录。")?;
        crate::cards::sha256_file(&file)
    })
    .await
    .map_err(|error| error.to_string())??;
    let url = url::Url::parse(&format!(
        "https://civitai.com/api/v1/model-versions/by-hash/{hash}"
    ))
    .map_err(|error| error.to_string())?;
    let data = fetch_json(&app, url).await?;
    let model = data["modelId"].as_u64().ok_or("Civitai 未返回模型 ID。")?;
    let version = data["id"].as_u64().ok_or("Civitai 未返回版本 ID。")?;
    let mut title = data["model"]["name"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let mut model_effect = String::new();
    let mut notes = Vec::new();
    if research {
        let url = url::Url::parse(&format!("https://civitai.com/api/v1/models/{model}"))
            .expect("static Civitai host and numeric ID");
        match fetch_json(&app, url).await {
            Ok(item) => {
                title = item["name"].as_str().unwrap_or(&title).to_owned();
                model_effect = item["description"].as_str().unwrap_or_default().to_owned();
            }
            Err(error) => notes.push(format!("模型主页简介读取失败：{error}")),
        }
    }
    let (samples, sample_errors) = if include_sample {
        fetch_samples(&app, &data, 3).await
    } else {
        (Vec::new(), Vec::new())
    };
    notes.extend(sample_errors);
    let sample = samples.first().cloned();
    let (trigger_words, prompt_examples) = trained_words(&data);
    Ok(CivitaiLora {
        base_model: data["baseModel"].as_str().unwrap_or_default().to_owned(),
        effect: data["description"].as_str().unwrap_or_default().to_owned(),
        trigger_words: trigger_words.join(", "),
        prompt_examples,
        url: version_page(model, version),
        title,
        model_effect,
        sample,
        samples,
        notes,
    })
}

pub(crate) async fn store_lora_reference(
    app: CoreContext,
    png_bytes: Vec<u8>,
) -> Result<String, String> {
    let directory = app.data_dir.join("lora-references");
    tokio::task::spawn_blocking(move || {
        if png_bytes.len() > 4 * 1024 * 1024 {
            return Err("LoRA 参考图超过 4 MiB。".into());
        }
        png::Decoder::new(std::io::Cursor::new(&png_bytes))
            .read_info()
            .map_err(|error| format!("参考图无法读取：{error}"))?;
        let id = format!("{:x}", Sha256::digest(&png_bytes));
        fs_write_reference(&directory, &id, &png_bytes)?;
        Ok(id)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn fs_write_reference(directory: &std::path::Path, id: &str, bytes: &[u8]) -> Result<(), String> {
    std::fs::create_dir_all(directory)
        .and_then(|_| std::fs::write(directory.join(format!("{id}.png")), bytes))
        .map_err(|error| format!("保存 LoRA 参考图失败：{error}"))
}

pub(crate) async fn read_lora_reference(app: CoreContext, id: String) -> Result<Vec<u8>, String> {
    if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("LoRA 参考图 ID 无效。".into());
    }
    let file = app
        .data_dir
        .join("lora-references")
        .join(format!("{id}.png"));
    tokio::task::spawn_blocking(move || {
        std::fs::read(file).map_err(|error| format!("读取 LoRA 参考图失败：{error}"))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum LoraSource {
    Civitai,
    SelfTrained,
    CloudDrive,
    Other,
}

#[derive(Serialize)]
struct LoraEntry {
    filename: String,
    category: Category,
    needs_category_confirmation: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    detected_effect: String,
    detected_trigger_words: String,
    declared_base_model: String,
    profile: LoraProfile,
}

#[derive(Default, Serialize)]
struct LoraGroups {
    style: Vec<LoraEntry>,
    character: Vec<LoraEntry>,
    lighting: Vec<LoraEntry>,
    other: Vec<LoraEntry>,
}

#[derive(Serialize)]
pub(crate) struct LoraInventory {
    model_id: String,
    groups: LoraGroups,
    pending: Vec<LoraEntry>,
    other_models: Vec<LoraEntry>,
}

impl LoraInventory {
    pub(crate) fn category(&self, filename: &str) -> Option<Category> {
        [
            &self.groups.character,
            &self.groups.style,
            &self.groups.lighting,
            &self.groups.other,
        ]
        .into_iter()
        .flatten()
        .find(|entry| entry.filename == filename)
        .map(|entry| entry.category)
    }
}

pub(super) fn purpose(text: &str) -> Option<Category> {
    let text = text.to_ascii_lowercase();
    if text.contains("光影") || text.contains("lighting") {
        Some(Category::Lighting)
    } else if text.contains("角色") || text.contains("character") {
        Some(Category::Character)
    } else if text.contains("画风") || text.contains("style") {
        Some(Category::Style)
    } else if ["增强", "杂项", "其他", "enhancement", "other"]
        .iter()
        .any(|label| text.contains(label))
    {
        Some(Category::Other)
    } else {
        None
    }
}

#[derive(Clone, Copy)]
enum LoraFamily {
    Anima,
    Krea2,
}

impl LoraFamily {
    fn matches_declaration(self, value: &str) -> bool {
        match self {
            Self::Anima => value.starts_with("anima"),
            Self::Krea2 => {
                let architecture = value.split('/').next().unwrap_or(value);
                matches!(
                    architecture.replace(['-', '_', ' '], "").as_str(),
                    "krea2" | "krea2raw" | "krea2turbo"
                )
            }
        }
    }
}

// ComfyUI's krea2_to_diffusers maps these aliases back to the native model keys.
fn krea2_diffusers_stem(stem: &str) -> Option<String> {
    match stem {
        "first" => return Some("img_in".into()),
        "tmlp.0" => return Some("time_embed.linear_1".into()),
        "tmlp.2" => return Some("time_embed.linear_2".into()),
        "tproj.1" => return Some("time_mod_proj".into()),
        "txtmlp.1" => return Some("txt_in.linear_1".into()),
        "txtmlp.3" => return Some("txt_in.linear_2".into()),
        "txtfusion.projector" => return Some("text_fusion.projector".into()),
        "last.linear" => return Some("final_layer.linear".into()),
        _ => {}
    }
    let (block, rest) = [
        ("blocks.", "transformer_blocks"),
        (
            "txtfusion.layerwise_blocks.",
            "text_fusion.layerwise_blocks",
        ),
        ("txtfusion.refiner_blocks.", "text_fusion.refiner_blocks"),
    ]
    .into_iter()
    .find_map(|(native, diffusers)| stem.strip_prefix(native).map(|rest| (diffusers, rest)))?;
    let (index, layer) = rest.split_once('.')?;
    let alias = match layer {
        "attn.wq" => "attn.to_q",
        "attn.wk" => "attn.to_k",
        "attn.wv" => "attn.to_v",
        "attn.gate" => "attn.to_gate",
        "attn.wo" => "attn.to_out",
        "mlp.gate" => "ff.gate",
        "mlp.up" => "ff.up",
        "mlp.down" => "ff.down",
        _ => return None,
    };
    Some(format!("{block}.{index}.{alias}"))
}

type WeightSlots = HashMap<String, [usize; 2]>;

fn model_slots(base: Metadata) -> Option<(LoraFamily, WeightSlots)> {
    let tensors = base.tensors();
    let family = if tensors
        .keys()
        .any(|name| name.ends_with("txtfusion.projector.weight"))
    {
        LoraFamily::Krea2
    } else if tensors
        .keys()
        .any(|name| name.ends_with("llm_adapter.blocks.0.cross_attn.q_proj.weight"))
    {
        LoraFamily::Anima
    } else {
        return None;
    };
    let mut slots = HashMap::new();
    for (name, info) in tensors {
        let name = name
            .strip_prefix("net.")
            .or_else(|| name.strip_prefix("model.diffusion_model."))
            .or_else(|| name.strip_prefix("diffusion_model."))
            .unwrap_or(&name);
        if let (Some(stem), [output, input]) = (name.strip_suffix(".weight"), info.shape.as_slice())
        {
            let shape = [*output, *input];
            slots.insert(format!("diffusion_model.{stem}"), shape);
            slots.insert(format!("lora_unet_{}", stem.replace('.', "_")), shape);
            if let LoraFamily::Krea2 = family {
                if let Some(alias) = krea2_diffusers_stem(stem) {
                    let projected = format!("{alias}.0");
                    let aliases = if alias.ends_with(".attn.to_out") {
                        [Some(alias.as_str()), Some(projected.as_str())]
                    } else {
                        [Some(alias.as_str()), None]
                    };
                    for alias in aliases.into_iter().flatten() {
                        slots.insert(format!("diffusion_model.{alias}"), shape);
                        slots.insert(format!("transformer.{alias}"), shape);
                        slots.insert(format!("lycoris_{}", alias.replace('.', "_")), shape);
                        slots.insert(alias.into(), shape);
                    }
                }
            }
        }
    }
    Some((family, slots))
}

fn matches_weights(lora: &Metadata, slots: &WeightSlots) -> bool {
    let tensors = lora.tensors();
    let mut matched = false;
    for key in tensors.keys() {
        let Some((stem, suffix)) = key.rsplit_once(".lora_") else {
            if key.ends_with(".alpha") {
                continue;
            }
            return false;
        };
        let (down, up) = match suffix {
            "A.weight" | "B.weight" => ("A.weight", "B.weight"),
            "down.weight" | "up.weight" => ("down.weight", "up.weight"),
            _ => return false,
        };
        let (Some(base), Some(down), Some(up)) = (
            slots.get(stem),
            tensors.get(&format!("{stem}.lora_{down}")),
            tensors.get(&format!("{stem}.lora_{up}")),
        ) else {
            return false;
        };
        match (down.shape.as_slice(), up.shape.as_slice()) {
            ([rank, input], [output, up_rank]) if rank == up_rank && *base == [*output, *input] => {
                matched = true;
            }
            _ => return false,
        }
    }
    matched
}

// AI Toolkit can store the trigger as the only training tag, under the run name.
// A frequency ranking by itself does not establish a trigger.
fn training_trigger(metadata: &HashMap<String, String>) -> Option<&str> {
    let name = metadata.get("ss_output_name")?.trim();
    let groups: serde_json::Value = serde_json::from_str(metadata.get("ss_tag_frequency")?).ok()?;
    let groups = groups.as_object()?;
    let tags = groups.values().next()?.as_object()?;
    (groups.len() == 1 && tags.len() == 1 && tags.get(name)?.as_u64()? > 0).then_some(name)
}

#[cfg(test)]
#[test]
fn training_trigger_requires_an_unambiguous_name_match() {
    let detect = |tags: &str| {
        training_trigger(&HashMap::from([
            ("ss_output_name".into(), "Hsin".into()),
            ("ss_tag_frequency".into(), tags.into()),
        ]))
        .map(str::to_owned)
    };
    assert_eq!(detect(r#"{"1_Hsin":{"Hsin":1}}"#).as_deref(), Some("Hsin"));
    assert_eq!(detect(r#"{"1_Hsin":{"1girl":99,"Hsin":39}}"#), None);
    assert_eq!(detect(r#"{"1_Hsin":{"solo":100}}"#), None);
    assert_eq!(detect("invalid"), None);
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RemoteFamily {
    Krea2,
    Anima,
    Illustrious,
    NoobAi,
    Pony,
    Flux,
    Sdxl,
    Sd15,
}

impl RemoteFamily {
    fn label(self) -> &'static str {
        match self {
            Self::Krea2 => "Krea 2",
            Self::Anima => "Anima",
            Self::Illustrious => "Illustrious",
            Self::NoobAi => "NoobAI",
            Self::Pony => "Pony",
            Self::Flux => "Flux",
            Self::Sdxl => "SDXL",
            Self::Sd15 => "SD 1.5",
        }
    }
}

fn infer_family_from_text(text: &str) -> Option<RemoteFamily> {
    let lower = text.to_ascii_lowercase();
    let compact = lower.replace(['-', '_', ' ', '.'], "");
    if compact.contains("krea2")
        || lower.contains("k2_")
        || lower.contains("_k2")
        || lower.contains("-k2")
    {
        return Some(RemoteFamily::Krea2);
    }
    if lower.contains("anima") && !lower.contains("animagine") {
        return Some(RemoteFamily::Anima);
    }
    if lower.contains("illustrious")
        || lower.contains("ilxl")
        || lower.contains("wai_nsfw")
        || lower.contains("wai-nsfw")
    {
        return Some(RemoteFamily::Illustrious);
    }
    if lower.contains("noobai") || lower.contains("noob_xl") || lower.contains("noob-xl") {
        return Some(RemoteFamily::NoobAi);
    }
    if lower.contains("pony") {
        return Some(RemoteFamily::Pony);
    }
    if lower.contains("flux") {
        return Some(RemoteFamily::Flux);
    }
    if lower.contains("sdxl") || lower.contains("animagine") {
        return Some(RemoteFamily::Sdxl);
    }
    if lower.contains("sd15") || lower.contains("sd1.5") || lower.contains("sd_1_5") {
        return Some(RemoteFamily::Sd15);
    }
    None
}

fn is_native_path(path: &std::path::Path) -> bool {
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

fn is_native_local_dir(path: &std::path::Path) -> bool {
    is_native_path(path) && path.is_dir()
}

pub(super) fn scan_local_loras(
    model_id: String,
    install_path: Option<&str>,
    directories: Option<&HashMap<String, Vec<PathBuf>>>,
    files: Vec<String>,
) -> LoraInventory {
    let has_local_lora_dir = if let Some(dirs) = directories {
        dirs.get("loras")
            .is_some_and(|paths| paths.iter().any(|path| is_native_local_dir(path)))
    } else {
        install_path
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .is_some_and(|path| is_native_local_dir(std::path::Path::new(path)))
    };
    let remote_fs = !has_local_lora_dir;
    let remote_target_family = model_id
        .split_once("::")
        .map(|(_, name)| name)
        .unwrap_or(&model_id);
    let remote_target_family = infer_family_from_text(remote_target_family);

    let header_for = |folders: &[&str], name: &str| {
        let path = if let Some(directories) = directories {
            let name = safetensors_relative_path(name)?;
            folders
                .iter()
                .find_map(|key| directories.get(*key))?
                .iter()
                .filter(|directory| is_native_local_dir(directory))
                .map(|directory| directory.join(name))
                .find(|path| path.is_file())
        } else {
            install_path.and_then(|path| find_local_safetensors(path, folders, name))
        };
        path.and_then(|path| read_safetensors_metadata(&path).ok())
    };
    let slots = model_id
        .strip_prefix("unet::")
        .and_then(|name| header_for(&["diffusion_models", "unet"], name))
        .and_then(model_slots);
    let mut inventory = LoraInventory {
        model_id,
        groups: LoraGroups::default(),
        pending: Vec::new(),
        other_models: Vec::new(),
    };
    for filename in files {
        let header = header_for(&["loras"], &filename);
        let metadata = header
            .as_ref()
            .and_then(|header| header.metadata().as_ref());
        let text = |key: &str| -> String {
            metadata
                .and_then(|meta| meta.get(key))
                .map_or_else(String::new, |value| {
                    value.trim().chars().take(600).collect()
                })
        };
        let mut path = filename.rsplit(['/', '\\']);
        let basename = path.next().unwrap_or(&filename);
        let category = path
            .find_map(purpose)
            .or_else(|| {
                metadata
                    .and_then(|meta| meta.get("modelspec.title"))
                    .and_then(|title| purpose(title))
            })
            .or_else(|| purpose(basename));
        let mut remote_declared_base = None;
        let reason = if header.is_none() && remote_fs {
            let lora_family = infer_family_from_text(&filename);
            if let Some(fam) = lora_family {
                remote_declared_base = Some(fam.label().to_owned());
            }
            match (remote_target_family, lora_family) {
                (Some(target), Some(lora)) if target == lora => None,
                (Some(_), Some(_)) => Some("other_model"),
                _ => Some("remote_unverified"),
            }
        } else {
            match (&slots, &header) {
                (_, None) => Some("unreadable_header"),
                (None, _) => Some("unverified_model"),
                (Some((family, slots)), Some(header)) => {
                    let matches = matches_weights(header, slots);
                    let declarations: Vec<_> = ["modelspec.architecture", "ss_base_model_version"]
                        .into_iter()
                        .filter_map(|key| metadata.and_then(|meta| meta.get(key)))
                        .map(|value| value.trim().to_ascii_lowercase())
                        .filter(|value| !value.is_empty())
                        .collect();
                    let declared = declarations
                        .iter()
                        .any(|value| family.matches_declaration(value));
                    let foreign = declarations
                        .iter()
                        .any(|value| !family.matches_declaration(value));
                    if foreign && (matches || declared) {
                        Some("conflicting_metadata")
                    } else if foreign {
                        Some("other_model")
                    } else if !matches {
                        Some("unverified_weights")
                    } else {
                        None
                    }
                }
            }
        };
        let base_version = text("ss_base_model_version");
        let mut detected_trigger_words = text("modelspec.trigger_phrase");
        if detected_trigger_words.is_empty() {
            if let Some(trigger) = metadata.and_then(training_trigger) {
                detected_trigger_words = trigger.chars().take(600).collect();
            }
        }
        let declared_base_model = if let Some(remote_base) = remote_declared_base {
            remote_base
        } else if base_version.is_empty() {
            text("modelspec.architecture")
        } else {
            base_version
        };
        let entry = LoraEntry {
            filename,
            category: category.unwrap_or(Category::Other),
            needs_category_confirmation: category.is_none(),
            reason,
            detected_effect: text("modelspec.description"),
            detected_trigger_words,
            declared_base_model,
            profile: LoraProfile::default(),
        };
        if reason == Some("other_model") {
            inventory.other_models.push(entry);
        } else if reason.is_some() {
            inventory.pending.push(entry);
        } else {
            match entry.category {
                Category::Style => inventory.groups.style.push(entry),
                Category::Character => inventory.groups.character.push(entry),
                Category::Lighting => inventory.groups.lighting.push(entry),
                Category::Other => inventory.groups.other.push(entry),
            }
        }
    }
    inventory
}

fn has_profile_data(profile: &LoraProfile) -> bool {
    !profile.effect.trim().is_empty()
        || !profile.trigger_words.trim().is_empty()
        || !profile.aliases.trim().is_empty()
        || !profile.recommended_weights.is_empty()
}

fn find_profile<'a>(
    all_profiles: &'a BTreeMap<String, BTreeMap<String, LoraProfile>>,
    endpoint: &str,
    filename: &str,
) -> Option<&'a LoraProfile> {
    let normalized = filename.replace('\\', "/");
    if let Some(profile) = all_profiles
        .get(endpoint)
        .and_then(|profiles| profiles.get(&normalized))
    {
        return Some(profile);
    }
    let mut exact_fallback: Option<&'a LoraProfile> = None;
    for (other_ep, profiles) in all_profiles {
        if other_ep == endpoint {
            continue;
        }
        if let Some(profile) = profiles.get(&normalized) {
            if has_profile_data(profile) {
                return Some(profile);
            }
            exact_fallback.get_or_insert(profile);
        }
    }
    if exact_fallback.is_some() {
        return exact_fallback;
    }
    let basename = normalized
        .rsplit('/')
        .next()
        .unwrap_or(&normalized)
        .to_ascii_lowercase();
    let mut base_fallback: Option<&'a LoraProfile> = None;
    for (other_ep, profiles) in all_profiles {
        if other_ep == endpoint {
            continue;
        }
        for (key, profile) in profiles {
            let key_base = key.rsplit(['/', '\\']).next().unwrap_or(key);
            if key_base.eq_ignore_ascii_case(&basename) {
                if has_profile_data(profile) {
                    return Some(profile);
                }
                base_fallback.get_or_insert(profile);
            }
        }
    }
    base_fallback
}

pub(crate) async fn list_comfy_loras(
    app: CoreContext,
    endpoint: String,
    install_path: String,
    model_id: String,
) -> Result<LoraInventory, String> {
    let endpoint = comfy::normalize_endpoint(&endpoint);
    let mut inventory = inspect_loras(&endpoint, install_path, model_id).await?;
    let settings = crate::settings::Settings::read(&app)?;
    for entry in inventory
        .groups
        .character
        .iter_mut()
        .chain(&mut inventory.groups.style)
        .chain(&mut inventory.groups.lighting)
        .chain(&mut inventory.groups.other)
        .chain(&mut inventory.pending)
        .chain(&mut inventory.other_models)
    {
        if let Some(profile) = find_profile(&settings.lora_profiles, &endpoint, &entry.filename) {
            entry.profile = profile.clone();
        }
    }
    let target_model = inventory.model_id.clone();
    let mut still_pending = Vec::with_capacity(inventory.pending.len());
    for mut entry in inventory.pending.drain(..) {
        if entry.reason == Some("remote_unverified")
            && entry.profile.recommended_weights.contains_key(&target_model)
        {
            entry.reason = None;
            match entry.category {
                Category::Style => inventory.groups.style.push(entry),
                Category::Character => inventory.groups.character.push(entry),
                Category::Lighting => inventory.groups.lighting.push(entry),
                Category::Other => inventory.groups.other.push(entry),
            }
        } else {
            still_pending.push(entry);
        }
    }
    inventory.pending = still_pending;
    Ok(inventory)
}

pub(super) fn extract_safetensors_hints(path: &std::path::Path) -> Result<(String, String), String> {
    let header = read_safetensors_metadata(path)?;
    let metadata = header.metadata().as_ref();
    let text = |key: &str| -> String {
        metadata
            .and_then(|meta| meta.get(key))
            .map_or_else(String::new, |value| {
                value.trim().chars().take(600).collect()
            })
    };
    let mut trigger = text("modelspec.trigger_phrase");
    if trigger.is_empty() {
        if let Some(found) = metadata.and_then(training_trigger) {
            trigger = found.chars().take(600).collect();
        }
    }
    Ok((trigger, text("modelspec.description")))
}

pub(super) fn upsert_civitai_lora_profile(
    app: &CoreContext,
    endpoint: &str,
    relative_filename: &str,
    trigger_words: &str,
    effect: &str,
    model_notes: &str,
    source_url: &str,
) -> Result<LoraProfile, String> {
    let endpoint = comfy::normalize_endpoint(endpoint);
    let key = relative_filename.replace('\\', "/");
    let mut saved = LoraProfile::default();
    crate::settings::Settings::update(app, |settings| {
        let entry = settings
            .lora_profiles
            .entry(endpoint)
            .or_default()
            .entry(key)
            .or_default();
        if entry.trigger_words.trim().is_empty() && !trigger_words.trim().is_empty() {
            entry.trigger_words = trigger_words.trim().to_owned();
        }
        if entry.effect.trim().is_empty() && !effect.trim().is_empty() {
            entry.effect = effect.trim().to_owned();
        }
        if entry.model_notes.trim().is_empty() && !model_notes.trim().is_empty() {
            entry.model_notes = model_notes.trim().to_owned();
        }
        if entry.source.is_none() {
            entry.source = Some(LoraSource::Civitai);
        }
        if entry.source_detail.trim().is_empty() && !source_url.trim().is_empty() {
            entry.source_detail = source_url.trim().to_owned();
        }
        saved = entry.clone();
    })?;
    Ok(saved)
}

pub(crate) fn save_lora_profile(
    app: CoreContext,
    endpoint: String,
    filename: String,
    profile: LoraProfile,
) -> Result<(), String> {
    if filename.trim().is_empty() {
        return Err("缺少 LoRA 文件名".into());
    }
    if profile
        .recommended_weights
        .values()
        .any(|weight| !(0.0..=2.0).contains(weight))
    {
        return Err("推荐权重须在 0 到 2 之间".into());
    }
    let endpoint = comfy::normalize_endpoint(&endpoint);
    crate::settings::Settings::update(&app, |settings| {
        settings
            .lora_profiles
            .entry(endpoint)
            .or_default()
            .insert(filename.replace('\\', "/"), profile);
    })?;
    Ok(())
}

#[cfg(test)]
mod native_path_tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn scan_local_loras_treats_posix_folder_paths_as_remote_on_windows() {
        let mut dirs = HashMap::new();
        dirs.insert(
            "loras".to_owned(),
            vec![PathBuf::from("/data/krea/ComfyUI/models/loras")],
        );
        let inventory = scan_local_loras(
            "unet::krea2_turbo_fp8_scaled.safetensors".into(),
            None,
            Some(&dirs),
            vec!["krea2/style_krea2.safetensors".into()],
        );
        assert_eq!(inventory.pending.len(), 0, "POSIX path should keep remote_fs=true");
        assert!(
            inventory.groups.style.iter().chain(inventory.groups.other.iter()).any(|e| e.filename == "krea2/style_krea2.safetensors")
                || inventory.other_models.is_empty(),
            "remote krea2 lora should be evaluated in remote_fs mode"
        );
    }
}

pub(crate) async fn inspect_loras(
    endpoint: &str,
    install_path: String,
    model_id: String,
) -> Result<LoraInventory, String> {
    let endpoint = comfy::normalize_endpoint(endpoint);
    let url = url::Url::parse(&endpoint).map_err(|_| "无效的 ComfyUI 地址")?;
    let env = comfy::api::inspect_environment(&endpoint, 5).await?;
    let available = match model_id.split_once("::") {
        Some(("unet", name)) => env.diffusion_models.iter().any(|model| model == name),
        Some(("checkpoint", name)) => env.checkpoints.iter().any(|model| model == name),
        _ => false,
    };
    if !available {
        return Err(format!("当前 ComfyUI 未列出所选底模：{model_id}"));
    }
    let local = is_loopback(&url);
    let mut directories = None;
    if local {
        // ComfyUI keeps its resolved search order here, including custom model directories.
        let response = HttpClientFactory::local_shared()?
            .get(format!("{endpoint}/internal/folder_paths"))
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
            .map_err(|error| format!("读取 ComfyUI 模型目录失败：{error}"))?;
        if response.status() != reqwest::StatusCode::NOT_FOUND {
            directories = Some(
                response
                    .error_for_status()
                    .map_err(|error| format!("读取 ComfyUI 模型目录失败：{error}"))?
                    .json()
                    .await
                    .map_err(|error| format!("ComfyUI 模型目录格式无效：{error}"))?,
            );
        }
    }
    tokio::task::spawn_blocking(move || {
        scan_local_loras(
            model_id,
            local.then_some(install_path.as_str()),
            directories.as_ref(),
            env.loras,
        )
    })
    .await
    .map_err(|error| format!("读取本机 LoRA 失败：{error}"))
}
