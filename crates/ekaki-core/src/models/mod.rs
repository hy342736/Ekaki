use safetensors::tensor::Metadata;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

pub(crate) mod civitai;
pub(crate) mod download_manager;
pub(crate) mod hub;
pub(crate) mod lora_library;

const TAGS: &str = include_str!("../../../../profiles/_base_tags.json");
const NATURAL: &str = include_str!("../../../../profiles/_base_natural.json");
const MAX_HEADER_BYTES: u64 = 100_000_000;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum PromptStyle {
    TagBased,
    NaturalLanguage,
}

#[derive(Deserialize, Serialize)]
pub struct RecommendedParams {
    pub sampler: String,
    pub scheduler: String,
    pub steps: u32,
    pub cfg: f64,
    pub resolutions: Vec<[u32; 2]>,
}

#[derive(Deserialize, Serialize)]
pub struct ModelProfile {
    id: String,
    display_name: String,
    prompt_style: PromptStyle,
    #[serde(default)]
    quality_prefix: String,
    default_negative: String,
    recommended_params: RecommendedParams,
    compiler_rules: String,
    #[serde(default = "default_supports_negative")]
    supports_negative: bool,
    turbo_steps: Option<u32>,
}

fn default_supports_negative() -> bool {
    true
}

pub fn load_profile(id: &str) -> Result<ModelProfile, String> {
    let source = match id {
        "_base_tags" => TAGS,
        "_base_natural" => NATURAL,
        "illustrious_xl" => include_str!("../../../../profiles/illustrious_xl.json"),
        "noobai_xl" => include_str!("../../../../profiles/noobai_xl.json"),
        "sdxl_base" => include_str!("../../../../profiles/sdxl_base.json"),
        "flux_dev" => include_str!("../../../../profiles/flux_dev.json"),
        "anima" => include_str!("../../../../profiles/anima.json"),
        "krea2" => include_str!("../../../../profiles/krea2.json"),
        _ => return Err(format!("未知底模方言档案：{id}")),
    };
    let mut profile: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(source).map_err(|e| e.to_string())?;
    if let Some(parent_id) = profile.remove("extends") {
        let parent_id = parent_id
            .as_str()
            .ok_or_else(|| format!("无效的基础档案引用：{id}"))?;
        let parent_source = match parent_id {
            "_base_tags" => TAGS,
            "_base_natural" => NATURAL,
            _ => return Err(format!("未知基础方言档案：{parent_id}")),
        };
        let mut parent: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(parent_source).map_err(|e| e.to_string())?;
        if let Some(child_params) = profile.remove("recommended_params") {
            let child_params = child_params
                .as_object()
                .ok_or_else(|| format!("无效的推荐参数：{id}"))?;
            parent["recommended_params"]
                .as_object_mut()
                .ok_or_else(|| format!("基础档案缺少推荐参数：{parent_id}"))?
                .extend(child_params.clone());
        }
        if let Some(rules) = profile.remove("compiler_rules") {
            let base = parent["compiler_rules"]
                .as_str()
                .ok_or_else(|| format!("基础档案缺少编译规则：{parent_id}"))?;
            let rules = rules
                .as_str()
                .ok_or_else(|| format!("无效的编译规则：{id}"))?;
            parent.insert("compiler_rules".into(), format!("{base} {rules}").into());
        }
        parent.append(&mut profile);
        profile = parent;
    }
    serde_json::from_value(profile.into()).map_err(|e| format!("读取底模档案 {id} 失败：{e}"))
}

#[derive(Serialize)]
pub struct CompiledPrompt {
    positive: String,
    negative: String,
}

pub fn compile_prompt(profile: &ModelProfile, positive: &str, negative: &str) -> CompiledPrompt {
    let tags = |parts: [&str; 2]| {
        let mut seen = std::collections::HashSet::new();
        parts
            .into_iter()
            .flat_map(|part| part.split([',', '，', '\n']))
            .map(str::trim)
            .filter(|tag| !tag.is_empty() && seen.insert(tag.to_lowercase()))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let negative = if profile.supports_negative {
        if negative.trim().is_empty() {
            profile.default_negative.as_str()
        } else {
            negative.trim()
        }
    } else {
        ""
    };
    match profile.prompt_style {
        PromptStyle::TagBased => CompiledPrompt {
            positive: tags([&profile.quality_prefix, positive]),
            negative: tags(["", negative]),
        },
        PromptStyle::NaturalLanguage => CompiledPrompt {
            positive: positive.trim().to_owned(),
            negative: negative.to_owned(),
        },
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ModelKind {
    Checkpoint,
    Unet,
}

#[derive(Deserialize)]
pub struct CompileModelRequest {
    model: String,
    model_kind: ModelKind,
    install_path: String,
    profile_override: Option<String>,
    positive: String,
    negative: String,
}

#[derive(Serialize)]
pub struct CompiledModelRecipe {
    profile: ModelProfile,
    prompt: CompiledPrompt,
    detected_profile_id: &'static str,
}

fn read_safetensors_metadata(path: &Path) -> Result<Metadata, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let file_size = file.metadata().map_err(|e| e.to_string())?.len();
    let mut header_size = [0; 8];
    file.read_exact(&mut header_size)
        .map_err(|e| e.to_string())?;
    let header_size = u64::from_le_bytes(header_size);
    if header_size > MAX_HEADER_BYTES || header_size > file_size - 8 {
        return Err("无效的 safetensors 文件头长度".into());
    }
    let mut bytes = vec![0; header_size as usize];
    file.read_exact(&mut bytes).map_err(|e| e.to_string())?;
    let metadata: Metadata = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if metadata.data_len() as u64 != file_size - 8 - header_size {
        return Err("safetensors 张量数据长度与文件头不一致".into());
    }
    Ok(metadata)
}

fn profile_hint(text: &str) -> Option<&'static str> {
    let text = text.to_ascii_lowercase();
    if text.contains("illustrious") {
        Some("illustrious_xl")
    } else if text.contains("noobai") || text.contains("noob_ai") {
        Some("noobai_xl")
    } else if text.contains("animagine") {
        Some("sdxl_base")
    } else if text.contains("anima") {
        Some("anima")
    } else if text.contains("krea2") || text.contains("krea 2") {
        Some("krea2")
    } else if text.contains("flux") {
        Some("flux_dev")
    } else if text.contains("sdxl") || text.contains("stable-diffusion-xl") {
        Some("sdxl_base")
    } else {
        None
    }
}

fn detect_profile(path: Option<&Path>, model: &str) -> Result<&'static str, String> {
    let filename_hint = profile_hint(model.rsplit(['/', '\\']).next().unwrap());
    let Some(path) = path else {
        return Ok(filename_hint.unwrap_or("_base_tags"));
    };
    let header = read_safetensors_metadata(path)
        .map_err(|error| format!("读取模型 {model} 的 safetensors 文件头失败：{error}"))?;
    if header
        .tensors()
        .keys()
        .any(|name| name.ends_with("txtfusion.projector.weight"))
    {
        return Ok("krea2");
    }
    if let Some(hint) = header.metadata().as_ref().and_then(|meta| {
        [
            "modelspec.title",
            "modelspec.architecture",
            "architecture",
            "model_type",
        ]
        .into_iter()
        .filter_map(|key| meta.get(key))
        .filter_map(|value| profile_hint(value))
        .find(|hint| *hint != "sdxl_base")
    }) {
        return Ok(hint);
    }

    let mut sdxl = header.metadata().as_ref().is_some_and(|meta| {
        ["modelspec.architecture", "architecture", "model_type"]
            .into_iter()
            .any(|key| meta.get(key).and_then(|value| profile_hint(value)) == Some("sdxl_base"))
    });
    for name in header.tensors().keys() {
        if name.ends_with("llm_adapter.blocks.0.cross_attn.q_proj.weight") {
            return Ok("anima");
        }
        if name.contains("double_blocks.0.img_attn.norm.key_norm.") {
            return Ok("flux_dev");
        }
        sdxl |= name.ends_with("conditioner.embedders.1.model.text_projection");
    }
    if sdxl {
        Ok(match filename_hint {
            Some(hint @ ("illustrious_xl" | "noobai_xl")) => hint,
            _ => "sdxl_base",
        })
    } else {
        Ok(filename_hint.unwrap_or("_base_tags"))
    }
}

pub(crate) fn find_local_safetensors(
    install_path: &str,
    folders: &[&str],
    model: &str,
) -> Option<PathBuf> {
    let relative = safetensors_relative_path(model)?;

    let installation = Path::new(install_path.trim());
    let root = if installation.is_dir() {
        installation
    } else {
        installation
            .parent()
            .filter(|parent| parent.is_absolute())?
    };
    [root.join("ComfyUI/models"), root.join("models")]
        .into_iter()
        .flat_map(|models| {
            folders
                .iter()
                .map(move |folder| models.join(folder).join(relative))
        })
        .find(|path| path.is_file())
}

fn safetensors_relative_path(model: &str) -> Option<&Path> {
    let relative = Path::new(model);
    (relative
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("safetensors"))
        && relative
            .components()
            .all(|part| matches!(part, Component::Normal(_))))
    .then_some(relative)
}

pub async fn compile_model_recipe(
    request: CompileModelRequest,
) -> Result<CompiledModelRecipe, String> {
    tokio::task::spawn_blocking(move || {
        let folders: &[&str] = match request.model_kind {
            ModelKind::Checkpoint => &["checkpoints"],
            ModelKind::Unet => &["diffusion_models", "unet"],
        };
        let path = find_local_safetensors(&request.install_path, folders, &request.model);
        let detected_profile_id = detect_profile(path.as_deref(), &request.model)?;
        let id = request
            .profile_override
            .as_deref()
            .unwrap_or(detected_profile_id);
        let mut profile = load_profile(id)?;
        if id == "anima" {
            let filename = request
                .model
                .rsplit(['/', '\\'])
                .next()
                .unwrap()
                .to_ascii_lowercase();
            if filename.contains("turbo") {
                if let Some(steps) = profile.turbo_steps {
                    profile.recommended_params.steps = steps;
                    profile.recommended_params.cfg = 1.0;
                }
            } else if filename.contains("aesthetic") {
                profile.default_negative = profile
                    .default_negative
                    .split(',')
                    .map(str::trim)
                    .filter(|tag| !tag.starts_with("score_"))
                    .collect::<Vec<_>>()
                    .join(", ");
                profile
                    .compiler_rules
                    .push_str(" Aesthetic 版正负面均不主动加入 score_ 标签。");
            }
        }
        let prompt = compile_prompt(&profile, &request.positive, &request.negative);
        Ok(CompiledModelRecipe {
            profile,
            prompt,
            detected_profile_id,
        })
    })
    .await
    .map_err(|e| format!("底模方言编译任务失败：{e}"))?
}

#[cfg(test)]
mod tests;
