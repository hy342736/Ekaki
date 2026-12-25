use crate::comfy::workflow::LoraCategory as Category;
use crate::context::CoreContext;
use crate::models::civitai::{
    self, infer_lora_category, read_civitai_token, resolve_lora_subdir, resolve_model_root,
    ResourceKind,
};
use crate::models::download_manager::{
    sanitize_filename, DownloadPostAction, DownloadSource, DownloadTask, EnqueueDownloadSpec,
};
use crate::network::{hf_base_url, HttpClientFactory};
use crate::settings::Settings;
use reqwest::header::{AUTHORIZATION, USER_AGENT};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;
use url::Url;

const HF_TOKEN_SERVICE: &str = "Ekaki HuggingFace";
const HF_TOKEN_ACCOUNT: &str = "api_token";
const USER_AGENT_VALUE: &str = "Ekaki/0.1.2";

#[cfg(windows)]
fn hf_token_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(HF_TOKEN_SERVICE, HF_TOKEN_ACCOUNT)
        .map_err(|e| format!("无法访问 Windows 凭据管理器：{e}"))
}

pub(crate) fn read_hf_token() -> Result<Option<String>, String> {
    #[cfg(windows)]
    return match hf_token_entry()?.get_password() {
        Ok(token) => {
            let trimmed = token.trim().to_owned();
            Ok((!trimmed.is_empty()).then_some(trimmed))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("无法读取 Hugging Face Token：{e}")),
    };
    #[cfg(not(windows))]
    Ok(None)
}

pub(crate) fn get_hf_token_status() -> Result<bool, String> {
    Ok(read_hf_token()?.is_some())
}

pub(crate) fn save_hf_token(token: Option<String>) -> Result<bool, String> {
    let trimmed = token.as_deref().map(str::trim).filter(|s| !s.is_empty());
    #[cfg(windows)]
    {
        let entry = hf_token_entry()?;
        match trimmed {
            Some(value) => {
                entry
                    .set_password(value)
                    .map_err(|e| format!("无法保存 Hugging Face Token：{e}"))?;
                Ok(true)
            }
            None => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(false),
                Err(e) => Err(format!("无法清除 Hugging Face Token：{e}")),
            },
        }
    }
    #[cfg(not(windows))]
    {
        let _ = trimmed;
        Err("当前平台暂未接入系统凭据存储".into())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelFolderKind {
    Checkpoint,
    DiffusionModel,
    Vae,
    TextEncoder,
    Upscaler,
    Controlnet,
    Lora,
    Embedding,
}

impl ModelFolderKind {
    pub fn folders(self) -> &'static [&'static str] {
        match self {
            Self::Checkpoint => &["checkpoints"],
            Self::DiffusionModel => &["diffusion_models", "unet"],
            Self::Vae => &["vae"],
            Self::TextEncoder => &["text_encoders", "clip"],
            Self::Upscaler => &["upscale_models"],
            Self::Controlnet => &["controlnet"],
            Self::Lora => &["loras"],
            Self::Embedding => &["embeddings"],
        }
    }

    pub fn primary_folder(self) -> &'static str {
        self.folders()[0]
    }
}

pub fn infer_model_folder(path_or_name: &str, hint: Option<ModelFolderKind>) -> ModelFolderKind {
    if let Some(kind) = hint {
        return kind;
    }
    let lower = path_or_name.to_ascii_lowercase();
    let file = lower.rsplit(['/', '\\']).next().unwrap_or(&lower);
    if lower.contains("/vae/") || lower.starts_with("vae/") || file.contains("_vae") || file.contains("-vae") || file == "ae.safetensors" {
        ModelFolderKind::Vae
    } else if lower.contains("/text_encoders/")
        || lower.contains("/clip/")
        || file.contains("t5xxl")
        || file.contains("clip_l")
        || file.contains("clip_g")
        || file.contains("qwen_3_")
        || file.contains("qwen3vl")
        || file.contains("qwen2.5-vl")
        || file.contains("text_encoder")
    {
        ModelFolderKind::TextEncoder
    } else if lower.contains("/upscale")
        || file.contains("ultrasharp")
        || file.contains("esrgan")
        || file.contains("animesharp")
        || file.contains("remacri")
        || file.contains("4x-")
        || file.contains("2x-")
    {
        ModelFolderKind::Upscaler
    } else if lower.contains("/controlnet/") || file.contains("controlnet") || file.contains("control_net") || file.contains("lllite") {
        ModelFolderKind::Controlnet
    } else if lower.contains("/loras/") || file.contains("lora") {
        ModelFolderKind::Lora
    } else if lower.contains("/embeddings/") || file.contains("embedding") || file.contains("textual") {
        ModelFolderKind::Embedding
    } else if lower.contains("/diffusion_models/")
        || lower.contains("/unet/")
        || file.contains("anima-")
        || file.contains("krea2")
        || file.contains("flux1-")
    {
        ModelFolderKind::DiffusionModel
    } else {
        ModelFolderKind::Checkpoint
    }
}

fn is_model_weight_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".safetensors", ".pth", ".pt", ".bin", ".gguf", ".ckpt"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HfRepoSummary {
    pub id: String,
    pub author: String,
    pub downloads: u64,
    pub likes: u64,
    pub pipeline_tag: Option<String>,
    pub tags: Vec<String>,
    pub gated: bool,
    pub last_modified: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HfRepoFile {
    pub path: String,
    pub file_name: String,
    pub size_bytes: Option<u64>,
    pub sha256: Option<String>,
    pub inferred_kind: ModelFolderKind,
    pub target_folder: String,
    pub download_url: String,
}

async fn hf_get_json(app: &CoreContext, url: &Url) -> Result<Value, String> {
    let client = HttpClientFactory::from_settings(app, url)?;
    let mut req = client
        .get(url.clone())
        .header(USER_AGENT, USER_AGENT_VALUE)
        .timeout(Duration::from_secs(20));
    if let Ok(Some(token)) = read_hf_token() {
        req = req.header(AUTHORIZATION, format!("Bearer {token}"));
    }
    let resp = req
        .send()
        .await
        .map_err(|_| "连接 Hugging Face 失败，请检查代理或开启 HF-Mirror 镜像".to_owned())?;
    if !resp.status().is_success() {
        return Err(format!("Hugging Face 接口返回异常（HTTP {}）", resp.status().as_u16()));
    }
    resp.json::<Value>()
        .await
        .map_err(|_| "Hugging Face 返回无效 JSON".to_owned())
}

pub async fn search_hf_models(
    app: CoreContext,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<HfRepoSummary>, String> {
    let settings = Settings::read(&app)?;
    let base = hf_base_url(&settings.network);
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut url = Url::parse(&format!("{base}/api/models")).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("search", trimmed)
        .append_pair("sort", "downloads")
        .append_pair("direction", "-1")
        .append_pair("limit", &limit.unwrap_or(16).clamp(1, 30).to_string());
    let json = hf_get_json(&app, &url).await?;
    let items = json
        .as_array()
        .ok_or("Hugging Face 未返回模型列表")?
        .iter()
        .filter_map(|item| {
            let id = item["id"].as_str()?.to_owned();
            let author = item["author"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| id.split('/').next().map(str::to_owned))
                .unwrap_or_default();
            let gated = match &item["gated"] {
                Value::Bool(b) => *b,
                Value::String(s) => !s.is_empty() && s != "false",
                _ => false,
            };
            let tags = item["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .take(8)
                .map(str::to_owned)
                .collect();
            Some(HfRepoSummary {
                id,
                author,
                downloads: item["downloads"].as_u64().unwrap_or(0),
                likes: item["likes"].as_u64().unwrap_or(0),
                pipeline_tag: item["pipeline_tag"].as_str().map(str::to_owned),
                tags,
                gated,
                last_modified: item["lastModified"].as_str().map(str::to_owned),
            })
        })
        .collect();
    Ok(items)
}

fn validate_repo_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_matches('/');
    let mut parts = trimmed.split('/');
    let (Some(org), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err("Hugging Face 仓库格式应为 用户名/仓库名".into());
    };
    let valid_part = |s: &str| {
        !s.is_empty()
            && !s.contains("..")
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    if !valid_part(org) || !valid_part(repo) {
        return Err("无效的 Hugging Face 仓库名".into());
    }
    Ok(format!("{org}/{repo}"))
}

pub async fn list_hf_repo_files(
    app: CoreContext,
    repo_id: String,
    revision: Option<String>,
) -> Result<Vec<HfRepoFile>, String> {
    let repo_id = validate_repo_id(&repo_id)?;
    let rev = revision
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("main");
    let settings = Settings::read(&app)?;
    let base = hf_base_url(&settings.network);
    let url = Url::parse(&format!("{base}/api/models/{repo_id}/tree/{rev}?recursive=true"))
        .map_err(|e| e.to_string())?;
    let json = hf_get_json(&app, &url).await?;
    let mut files: Vec<HfRepoFile> = json
        .as_array()
        .ok_or("未读取到仓库文件清单")?
        .iter()
        .filter(|entry| entry["type"] == "file")
        .filter_map(|entry| {
            let path = entry["path"].as_str()?;
            if !is_model_weight_file(path) {
                return None;
            }
            let file_name = path.rsplit('/').next().unwrap_or(path).to_owned();
            let size_bytes = entry["lfs"]["size"]
                .as_u64()
                .or_else(|| entry["size"].as_u64());
            let sha256 = entry["lfs"]["oid"]
                .as_str()
                .filter(|s| s.len() == 64)
                .map(str::to_owned);
            let inferred_kind = infer_model_folder(path, None);
            let download_url = format!("{base}/{repo_id}/resolve/{rev}/{path}");
            Some(HfRepoFile {
                path: path.to_owned(),
                file_name,
                size_bytes,
                sha256,
                inferred_kind,
                target_folder: inferred_kind.primary_folder().to_owned(),
                download_url,
            })
        })
        .collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedModelUrl {
    pub source: DownloadSource,
    pub title: String,
    pub file_name: String,
    pub download_url: String,
    pub repo_id: Option<String>,
    pub inferred_kind: ModelFolderKind,
    pub target_folder: String,
    pub size_bytes: Option<u64>,
    pub sha256: Option<String>,
    pub needs_repo_browse: bool,
}

pub fn parse_direct_model_url(raw_url: &str, hf_base: &str) -> Result<ParsedModelUrl, String> {
    let url = Url::parse(raw_url.trim()).map_err(|_| "请输入合法的 HTTPS 模型链接".to_owned())?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err("模型链接必须使用 HTTPS 且不包含账号密码".into());
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let segments: Vec<&str> = url
        .path_segments()
        .map(|s| s.filter(|p| !p.is_empty()).collect())
        .unwrap_or_default();

    if host == "huggingface.co" || host == "hf-mirror.com" || host.ends_with(".huggingface.co") {
        if segments.len() >= 5 && (segments[2] == "resolve" || segments[2] == "blob") {
            let repo_id = format!("{}/{}", segments[0], segments[1]);
            let rev = segments[3];
            let file_path = segments[4..].join("/");
            let file_name = sanitize_filename(&file_path, "model.safetensors");
            let kind = infer_model_folder(&file_path, None);
            let download_url = format!("{hf_base}/{repo_id}/resolve/{rev}/{file_path}");
            return Ok(ParsedModelUrl {
                source: DownloadSource::Huggingface,
                title: file_name.clone(),
                file_name,
                download_url,
                repo_id: Some(repo_id),
                inferred_kind: kind,
                target_folder: kind.primary_folder().into(),
                size_bytes: None,
                sha256: None,
                needs_repo_browse: false,
            });
        }
        if segments.len() >= 2 {
            let repo_id = format!("{}/{}", segments[0], segments[1]);
            return Ok(ParsedModelUrl {
                source: DownloadSource::Huggingface,
                title: repo_id.clone(),
                file_name: String::new(),
                download_url: String::new(),
                repo_id: Some(repo_id),
                inferred_kind: ModelFolderKind::Checkpoint,
                target_folder: "checkpoints".into(),
                size_bytes: None,
                sha256: None,
                needs_repo_browse: true,
            });
        }
    }

    if host == "civitai.com" {
        if segments.len() >= 4 && segments[0] == "api" && segments[1] == "download" && segments[2] == "models" {
            let version_id = segments[3];
            return Ok(ParsedModelUrl {
                source: DownloadSource::Civitai,
                title: format!("Civitai 模型版本 #{version_id}"),
                file_name: format!("civitai_{version_id}.safetensors"),
                download_url: url.as_str().to_owned(),
                repo_id: None,
                inferred_kind: ModelFolderKind::Checkpoint,
                target_folder: "checkpoints".into(),
                size_bytes: None,
                sha256: None,
                needs_repo_browse: false,
            });
        }
        return Err("请复制 Civitai 的直接下载链接，或在下方 Civitai 搜索栏按模型名查找。".into());
    }

    if host == "modelscope.cn" || host.ends_with(".modelscope.cn") {
        let source = DownloadSource::Modelscope;
        if let Some(last) = segments.last().filter(|s| is_model_weight_file(s)) {
            let file_name = sanitize_filename(last, "model.safetensors");
            let kind = infer_model_folder(url.path(), None);
            return Ok(ParsedModelUrl {
                source,
                title: file_name.clone(),
                file_name,
                download_url: url.as_str().to_owned(),
                repo_id: None,
                inferred_kind: kind,
                target_folder: kind.primary_folder().into(),
                size_bytes: None,
                sha256: None,
                needs_repo_browse: false,
            });
        }
        return Err("请粘贴 ModelScope 的具体模型文件直链（含 .safetensors / .pth 等后缀）。".into());
    }

    if let Some(last) = segments.last().filter(|s| is_model_weight_file(s)) {
        let file_name = sanitize_filename(last, "model.safetensors");
        let kind = infer_model_folder(url.path(), None);
        return Ok(ParsedModelUrl {
            source: DownloadSource::Direct,
            title: file_name.clone(),
            file_name,
            download_url: url.as_str().to_owned(),
            repo_id: None,
            inferred_kind: kind,
            target_folder: kind.primary_folder().into(),
            size_bytes: None,
            sha256: None,
            needs_repo_browse: false,
        });
    }

    Err("未能识别出可直接下载的模型文件，请粘贴 Hugging Face 仓库/文件链接或模型文件直链。".into())
}

pub fn parse_model_url(app: CoreContext, raw_url: String) -> Result<ParsedModelUrl, String> {
    let settings = Settings::read(&app)?;
    parse_direct_model_url(&raw_url, hf_base_url(&settings.network))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StarterKitFile {
    pub id: String,
    pub label: String,
    pub repo_id: String,
    pub repo_path: String,
    pub file_name: String,
    pub kind: ModelFolderKind,
    pub target_folder: String,
    pub approx_size_mb: u64,
    pub download_url: String,
    pub installed: bool,
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StarterKit {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub min_vram_gb: u64,
    pub recommended: bool,
    pub profile_id: String,
    pub total_approx_gb: f64,
    pub all_installed: bool,
    pub files: Vec<StarterKitFile>,
}

struct KitFileSpec {
    id: &'static str,
    label: &'static str,
    repo_id: &'static str,
    repo_path: &'static str,
    file_name: &'static str,
    kind: ModelFolderKind,
    approx_size_mb: u64,
    note: Option<&'static str>,
}

struct KitSpec {
    id: &'static str,
    name: &'static str,
    summary: &'static str,
    min_vram_gb: u64,
    profile_id: &'static str,
    files: &'static [KitFileSpec],
}

const ANIMA_KIT_FILES: &[KitFileSpec] = &[
    KitFileSpec {
        id: "anima_base",
        label: "Anima 底模",
        repo_id: "circlestone-labs/Anima",
        repo_path: "split_files/diffusion_models/anima-base-v1.0.safetensors",
        file_name: "anima-base-v1.0.safetensors",
        kind: ModelFolderKind::DiffusionModel,
        approx_size_mb: 4200,
        note: Some("CircleStone Labs × Comfy-Org 官方二次元分体底模"),
    },
    KitFileSpec {
        id: "anima_te",
        label: "Qwen-3 0.6B 文本编码器",
        repo_id: "circlestone-labs/Anima",
        repo_path: "split_files/text_encoders/qwen_3_06b_base.safetensors",
        file_name: "qwen_3_06b_base.safetensors",
        kind: ModelFolderKind::TextEncoder,
        approx_size_mb: 1200,
        note: Some("支持自然语言与 Danbooru 标签混写"),
    },
    KitFileSpec {
        id: "qwen_vae",
        label: "Qwen Image VAE",
        repo_id: "circlestone-labs/Anima",
        repo_path: "split_files/vae/qwen_image_vae.safetensors",
        file_name: "qwen_image_vae.safetensors",
        kind: ModelFolderKind::Vae,
        approx_size_mb: 254,
        note: Some("Anima 与 Krea 2 通用 VAE"),
    },
    KitFileSpec {
        id: "ultrasharp",
        label: "4x-UltraSharp 放大模型",
        repo_id: "Kim2091/UltraSharp",
        repo_path: "4x-UltraSharp.safetensors",
        file_name: "4x-UltraSharp.safetensors",
        kind: ModelFolderKind::Upscaler,
        approx_size_mb: 67,
        note: Some("二采放大常用超分模型"),
    },
];

const NOOBAI_KIT_FILES: &[KitFileSpec] = &[
    KitFileSpec {
        id: "noobai_ckpt",
        label: "NoobAI-XL v1.1 单文件底模",
        repo_id: "Laxhar/noobai-XL-1.1",
        repo_path: "NoobAI-XL-v1.1.safetensors",
        file_name: "NoobAI-XL-v1.1.safetensors",
        kind: ModelFolderKind::Checkpoint,
        approx_size_mb: 6940,
        note: Some("自带 CLIP + VAE，新手开箱即用，Danbooru 标签理解极强"),
    },
    KitFileSpec {
        id: "ultrasharp_noob",
        label: "4x-UltraSharp 放大模型",
        repo_id: "Kim2091/UltraSharp",
        repo_path: "4x-UltraSharp.safetensors",
        file_name: "4x-UltraSharp.safetensors",
        kind: ModelFolderKind::Upscaler,
        approx_size_mb: 67,
        note: Some("二采放大常用超分模型"),
    },
];

const KREA2_KIT_FILES: &[KitFileSpec] = &[
    KitFileSpec {
        id: "krea2_turbo_fp8",
        label: "Krea 2 Turbo FP8 底模",
        repo_id: "AlperKTS/Krea2_FP8",
        repo_path: "krea2_turbo_fp8.safetensors",
        file_name: "krea2_turbo_fp8.safetensors",
        kind: ModelFolderKind::DiffusionModel,
        approx_size_mb: 12300,
        note: Some("8 步 Turbo 蒸馏版，电影级光影与 2.5D 质感优秀"),
    },
    KitFileSpec {
        id: "qwen3vl_4b_fp8",
        label: "Qwen3-VL 4B FP8 文本编码器",
        repo_id: "Comfy-Org/Qwen3-VL",
        repo_path: "text_encoders/qwen3vl_4b_fp8_scaled.safetensors",
        file_name: "qwen3vl_4b_fp8_scaled.safetensors",
        kind: ModelFolderKind::TextEncoder,
        approx_size_mb: 5240,
        note: Some("自然语言长提示词理解强"),
    },
    KitFileSpec {
        id: "krea2_vae",
        label: "Qwen Image VAE",
        repo_id: "Comfy-Org/Qwen-Image_ComfyUI",
        repo_path: "split_files/vae/qwen_image_vae.safetensors",
        file_name: "qwen_image_vae.safetensors",
        kind: ModelFolderKind::Vae,
        approx_size_mb: 254,
        note: Some("与 Anima 套装共用，已下载无需重复"),
    },
    KitFileSpec {
        id: "ultrasharp_krea",
        label: "4x-UltraSharp 放大模型",
        repo_id: "Kim2091/UltraSharp",
        repo_path: "4x-UltraSharp.safetensors",
        file_name: "4x-UltraSharp.safetensors",
        kind: ModelFolderKind::Upscaler,
        approx_size_mb: 67,
        note: Some("二采放大常用超分模型"),
    },
];

const STARTER_KITS: &[KitSpec] = &[
    KitSpec {
        id: "anima_starter",
        name: "Anima 二次元全能套装",
        summary: "官方推荐轻量 2B 分体套装，兼顾自然语言与标签语法，6 GB 显存即可顺畅跑图，4 GB 也可借由 ComfyUI 低显存卸载运行。",
        min_vram_gb: 4,
        profile_id: "anima",
        files: ANIMA_KIT_FILES,
    },
    KitSpec {
        id: "noobai_starter",
        name: "NoobAI-XL 单文件省心套装",
        summary: "集成 CLIP 和 VAE 的经典单文件底模，无需配组件，最适合纯小白与 Danbooru 标签用户。",
        min_vram_gb: 8,
        profile_id: "noobai_xl",
        files: NOOBAI_KIT_FILES,
    },
    KitSpec {
        id: "krea2_turbo_fp8",
        name: "Krea 2 Turbo FP8 电影级套装",
        summary: "8 步极速高质感自然语言套装，8 GB 显存可借由 ComfyUI 自动卸载运行（建议内存 ≥ 16–32 GB，16 GB+ 显存更流畅）。",
        min_vram_gb: 8,
        profile_id: "krea2",
        files: KREA2_KIT_FILES,
    },
];

fn local_models_roots(install_path: &str) -> Vec<PathBuf> {
    let trimmed = install_path.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let install = Path::new(trimmed);
    let root = if install.is_dir() {
        install
    } else {
        install.parent().unwrap_or(install)
    };
    [root.join("ComfyUI").join("models"), root.join("models")]
        .into_iter()
        .filter(|p| p.is_dir())
        .collect()
}

fn is_installed_on_disk(roots: &[PathBuf], kind: ModelFolderKind, file_name: &str) -> bool {
    roots.iter().any(|models_dir| {
        kind.folders()
            .iter()
            .any(|folder| models_dir.join(folder).join(file_name).is_file())
    })
}

pub fn get_starter_kits(
    app: CoreContext,
    install_path: String,
    vram_total_mb: Option<u64>,
) -> Result<Vec<StarterKit>, String> {
    let settings = Settings::read(&app)?;
    let hf_base = hf_base_url(&settings.network);
    let roots = local_models_roots(&install_path);
    let vram_gb = vram_total_mb.map(|mb| (mb + 512) / 1024).unwrap_or(8);

    Ok(STARTER_KITS
        .iter()
        .map(|kit| {
            let files: Vec<StarterKitFile> = kit
                .files
                .iter()
                .map(|f| StarterKitFile {
                    id: f.id.into(),
                    label: f.label.into(),
                    repo_id: f.repo_id.into(),
                    repo_path: f.repo_path.into(),
                    file_name: f.file_name.into(),
                    kind: f.kind,
                    target_folder: f.kind.primary_folder().into(),
                    approx_size_mb: f.approx_size_mb,
                    download_url: format!("{hf_base}/{}/resolve/main/{}", f.repo_id, f.repo_path),
                    installed: is_installed_on_disk(&roots, f.kind, f.file_name),
                    note: f.note.map(str::to_owned),
                })
                .collect();
            let total_mb: u64 = files.iter().map(|f| f.approx_size_mb).sum();
            let all_installed = files.iter().all(|f| f.installed);
            let recommended = if vram_gb >= 15 {
                kit.id == "anima_starter" || kit.id == "krea2_turbo_fp8"
            } else {
                kit.id == "anima_starter"
            };
            StarterKit {
                id: kit.id.into(),
                name: kit.name.into(),
                summary: kit.summary.into(),
                min_vram_gb: kit.min_vram_gb,
                recommended,
                profile_id: kit.profile_id.into(),
                total_approx_gb: (total_mb as f64 / 1024.0 * 10.0).round() / 10.0,
                all_installed,
                files,
            }
        })
        .collect())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownModelMatch {
    pub file_name: String,
    pub repo_id: String,
    pub repo_path: String,
    pub kind: ModelFolderKind,
    pub target_folder: String,
    pub download_url: String,
    pub note: String,
}

pub fn resolve_known_missing_model(
    app: CoreContext,
    file_name: String,
) -> Result<Option<KnownModelMatch>, String> {
    let settings = Settings::read(&app)?;
    let hf_base = hf_base_url(&settings.network);
    let target = file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&file_name)
        .trim()
        .to_ascii_lowercase();

    let catalog: &[(&str, &str, &str, ModelFolderKind, &str)] = &[
        ("anima-base-v1.0.safetensors", "circlestone-labs/Anima", "split_files/diffusion_models/anima-base-v1.0.safetensors", ModelFolderKind::DiffusionModel, "Anima 官方底模"),
        ("qwen_3_06b_base.safetensors", "circlestone-labs/Anima", "split_files/text_encoders/qwen_3_06b_base.safetensors", ModelFolderKind::TextEncoder, "Anima 配套文本编码器"),
        ("qwen_image_vae.safetensors", "Comfy-Org/Qwen-Image_ComfyUI", "split_files/vae/qwen_image_vae.safetensors", ModelFolderKind::Vae, "Anima / Krea 2 / Qwen-Image 通用 VAE"),
        ("qwen3vl_4b_fp8_scaled.safetensors", "Comfy-Org/Qwen3-VL", "text_encoders/qwen3vl_4b_fp8_scaled.safetensors", ModelFolderKind::TextEncoder, "Krea 2 配套 Qwen3-VL FP8 编码器"),
        ("krea2_turbo_fp8.safetensors", "AlperKTS/Krea2_FP8", "krea2_turbo_fp8.safetensors", ModelFolderKind::DiffusionModel, "Krea 2 Turbo FP8 底模"),
        ("noobai-xl-v1.1.safetensors", "Laxhar/noobai-XL-1.1", "NoobAI-XL-v1.1.safetensors", ModelFolderKind::Checkpoint, "NoobAI-XL v1.1 官方底模"),
        ("noobai-xl-v1.0.safetensors", "Laxhar/noobai-XL-1.0", "NoobAI-XL-v1.0.safetensors", ModelFolderKind::Checkpoint, "NoobAI-XL v1.0 官方底模"),
        ("illustrious-xl-v0.1.safetensors", "OnomaAIResearch/Illustrious-xl-early-release-v0", "Illustrious-XL-v0.1.safetensors", ModelFolderKind::Checkpoint, "Illustrious-XL v0.1 官方底模"),
        ("4x-ultrasharp.safetensors", "Kim2091/UltraSharp", "4x-UltraSharp.safetensors", ModelFolderKind::Upscaler, "4x-UltraSharp 超分放大模型"),
        ("4x-ultrasharp.pth", "Kim2091/UltraSharp", "4x-UltraSharp.pth", ModelFolderKind::Upscaler, "4x-UltraSharp 超分放大模型（pth）"),
        ("t5xxl_fp8_e4m3fn.safetensors", "comfyanonymous/flux_text_encoders", "t5xxl_fp8_e4m3fn.safetensors", ModelFolderKind::TextEncoder, "FLUX T5-XXL FP8 文本编码器"),
        ("clip_l.safetensors", "comfyanonymous/flux_text_encoders", "clip_l.safetensors", ModelFolderKind::TextEncoder, "CLIP-L 文本编码器"),
    ];

    Ok(catalog
        .iter()
        .find(|(name, ..)| *name == target)
        .map(|(_, repo_id, repo_path, kind, note)| {
            let fname = repo_path.rsplit('/').next().unwrap_or(repo_path).to_owned();
            KnownModelMatch {
                file_name: fname,
                repo_id: (*repo_id).into(),
                repo_path: (*repo_path).into(),
                kind: *kind,
                target_folder: kind.primary_folder().into(),
                download_url: format!("{hf_base}/{repo_id}/resolve/main/{repo_path}"),
                note: (*note).into(),
            }
        }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueModelFileRequest {
    pub endpoint: String,
    pub install_path: String,
    pub source: DownloadSource,
    pub title: String,
    pub url: String,
    pub file_name: String,
    pub kind: ModelFolderKind,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub base_model: Option<String>,
    #[serde(default)]
    pub lora_category: Option<Category>,
    #[serde(default)]
    pub civitai_meta: Option<CivitaiLoraMeta>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CivitaiLoraMeta {
    pub model_id: u64,
    pub version_id: u64,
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
}

pub async fn enqueue_model_download(
    app: CoreContext,
    request: EnqueueModelFileRequest,
) -> Result<DownloadTask, String> {
    let model_root = resolve_model_root(&request.endpoint, &request.install_path, request.kind.folders()).await?;
    let (dest_dir, post_action) = if request.kind == ModelFolderKind::Lora {
        let base_model = request.base_model.as_deref().unwrap_or("");
        let cat = request.lora_category.unwrap_or_else(|| {
            if let Some(meta) = &request.civitai_meta {
                infer_lora_category(&meta.tags, &meta.model_name, &meta.description)
            } else {
                Category::Other
            }
        });
        let subdir = resolve_lora_subdir(&model_root, base_model, cat);
        let action = request.civitai_meta.map(|meta| DownloadPostAction::SaveCivitaiLoraProfile {
            endpoint: request.endpoint.clone(),
            model_root: model_root.to_string_lossy().into_owned(),
            base_model: base_model.to_owned(),
            category: cat,
            trigger_words: meta.trigger_words,
            description: meta.description,
            version_description: meta.version_description,
            version_name: meta.version_name,
            model_id: meta.model_id,
            version_id: meta.version_id,
        });
        (subdir, action)
    } else {
        (model_root.clone(), None)
    };

    let safe_name = sanitize_filename(&request.file_name, "model.safetensors");
    let validate_safetensors = safe_name.to_ascii_lowercase().ends_with(".safetensors");

    app.downloads.enqueue(
        &app,
        EnqueueDownloadSpec {
            title: request.title,
            source: request.source,
            url: request.url,
            dest_dir: dest_dir.to_string_lossy().into_owned(),
            file_name: safe_name,
            target_folder: request.kind.primary_folder().into(),
            expected_sha256: request.expected_sha256,
            total_bytes: request.total_bytes,
            validate_safetensors,
            post_action,
        },
    )
}

#[allow(dead_code)]
pub fn kind_to_civitai(kind: ModelFolderKind) -> Option<ResourceKind> {
    match kind {
        ModelFolderKind::Lora => Some(ResourceKind::Lora),
        ModelFolderKind::Checkpoint | ModelFolderKind::DiffusionModel => Some(ResourceKind::Checkpoint),
        ModelFolderKind::Vae => Some(ResourceKind::Vae),
        ModelFolderKind::Upscaler => Some(ResourceKind::Upscaler),
        ModelFolderKind::Controlnet => Some(ResourceKind::ControlNet),
        ModelFolderKind::Embedding => Some(ResourceKind::Embedding),
        ModelFolderKind::TextEncoder => None,
    }
}

#[allow(dead_code)]
pub fn civitai_token_present() -> Result<bool, String> {
    Ok(read_civitai_token()?.is_some())
}

#[allow(dead_code)]
pub fn _touch_civitai() {
    let _ = civitai::get_civitai_token_status;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infers_correct_comfy_folder_kinds() {
        assert_eq!(infer_model_folder("split_files/vae/qwen_image_vae.safetensors", None), ModelFolderKind::Vae);
        assert_eq!(infer_model_folder("text_encoders/qwen3vl_4b_fp8_scaled.safetensors", None), ModelFolderKind::TextEncoder);
        assert_eq!(infer_model_folder("4x-UltraSharp.safetensors", None), ModelFolderKind::Upscaler);
        assert_eq!(infer_model_folder("split_files/diffusion_models/anima-base-v1.0.safetensors", None), ModelFolderKind::DiffusionModel);
        assert_eq!(infer_model_folder("controlnet_canny.safetensors", None), ModelFolderKind::Controlnet);
        assert_eq!(infer_model_folder("NoobAI-XL-v1.1.safetensors", None), ModelFolderKind::Checkpoint);
    }

    #[test]
    fn parses_hf_blob_resolve_and_repo_urls_with_mirror() {
        let file = parse_direct_model_url(
            "https://huggingface.co/Comfy-Org/Qwen-Image_ComfyUI/blob/main/split_files/vae/qwen_image_vae.safetensors",
            "https://hf-mirror.com",
        )
        .unwrap();
        assert_eq!(file.source, DownloadSource::Huggingface);
        assert_eq!(file.inferred_kind, ModelFolderKind::Vae);
        assert!(!file.needs_repo_browse);
        assert_eq!(
            file.download_url,
            "https://hf-mirror.com/Comfy-Org/Qwen-Image_ComfyUI/resolve/main/split_files/vae/qwen_image_vae.safetensors"
        );

        let repo = parse_direct_model_url("https://huggingface.co/circlestone-labs/Anima", "https://huggingface.co").unwrap();
        assert!(repo.needs_repo_browse);
        assert_eq!(repo.repo_id.as_deref(), Some("circlestone-labs/Anima"));
    }

    #[test]
    fn starter_kits_switch_to_mirror_and_detect_installed_files() {
        let tmp = tempfile::tempdir().unwrap();
        let vae_dir = tmp.path().join("ComfyUI/models/vae");
        std::fs::create_dir_all(&vae_dir).unwrap();
        std::fs::write(vae_dir.join("qwen_image_vae.safetensors"), b"x").unwrap();

        let ctx = CoreContext::new(tmp.path().join("data"), tmp.path().join("config"), tmp.path().join("logs"));
        Settings::update(&ctx, |s| s.network.hf_mirror_enabled = true).unwrap();

        let kits = get_starter_kits(ctx.clone(), tmp.path().to_string_lossy().into_owned(), Some(16384)).unwrap();
        let anima = kits.iter().find(|k| k.id == "anima_starter").unwrap();
        let vae = anima.files.iter().find(|f| f.file_name == "qwen_image_vae.safetensors").unwrap();
        assert!(vae.installed);
        assert!(vae.download_url.starts_with("https://hf-mirror.com/"));

        let match_info = resolve_known_missing_model(ctx, "models/text_encoders/qwen3vl_4b_fp8_scaled.safetensors".into())
            .unwrap()
            .unwrap();
        assert_eq!(match_info.target_folder, "text_encoders");
        assert!(match_info.download_url.starts_with("https://hf-mirror.com/"));
    }
}
