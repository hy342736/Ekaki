use super::{normalize_endpoint, workflow::sanitize_project_slug};
use crate::context::CoreContext;
use crate::{
    network::{is_loopback, HttpClientFactory},
    settings::Settings,
};
use axum::http;
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};
use url::Url;

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[derive(Default, Deserialize, Serialize)]
pub struct RootBinding {
    detected: Option<PathBuf>,
    manual: Option<PathBuf>,
}

#[derive(Serialize)]
pub struct OutputRoot {
    path: Option<PathBuf>,
    source: RootSource,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum RootSource {
    Manual,
    Detected,
    Unknown,
}

pub(super) fn endpoint_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(&normalize_endpoint(raw)).map_err(|_| "无效的 ComfyUI 地址")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("无效的 ComfyUI 地址".into());
    }
    Ok(url)
}

fn endpoint_key(endpoint: &Url) -> &str {
    endpoint.as_str().trim_end_matches('/')
}

fn selected_root(settings: &Settings, endpoint: &Url) -> OutputRoot {
    if let Some(binding) = settings
        .comfy_output_roots
        .get(endpoint_key(endpoint))
        .filter(|_| is_loopback(endpoint))
    {
        if let Some(path) = &binding.manual {
            return OutputRoot {
                path: Some(path.clone()),
                source: RootSource::Manual,
            };
        }
        if let Some(path) = &binding.detected {
            return OutputRoot {
                path: Some(path.clone()),
                source: RootSource::Detected,
            };
        }
    }
    OutputRoot {
        path: None,
        source: RootSource::Unknown,
    }
}

pub(super) fn directory_arg<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    let (index, arg) = args.iter().enumerate().rev().find(|(_, arg)| {
        arg.as_str() == flag || arg.strip_prefix(flag).is_some_and(|s| s.starts_with('='))
    })?;
    match arg.split_once('=') {
        Some((_, value)) => Some(value),
        None => args.get(index + 1).map(String::as_str),
    }
}

// ComfyUI exposes its original argv in /system_stats. The default folder
// requires knowing where main.py is running. Absolute overrides already
// identify the directory, even when the launcher used a relative script path.
fn running_root(args: &[String], work_dir: Option<&Path>) -> Option<PathBuf> {
    let absolute = |value: &str| {
        let path = Path::new(value);
        if path.is_absolute() {
            Some(path.to_path_buf())
        } else {
            work_dir.map(|dir| dir.join(path))
        }
    };
    let script = args.first()?;
    if Path::new(script).file_name()? != "main.py" {
        return None;
    }
    for flag in ["--output-directory", "--base-directory"] {
        if let Some(value) = directory_arg(args, flag) {
            let path = absolute(value)?;
            return Some(if flag == "--base-directory" {
                path.join("output")
            } else {
                path
            });
        }
    }
    let main = absolute(script)?;
    let base = main.parent()?;
    (main.is_file() && base.join("folder_paths.py").is_file()).then(|| base.join("output"))
}

pub(super) async fn remember_running_root(
    app: &CoreContext,
    endpoint: &str,
    argv: &[String],
    work_dir: Option<&Path>,
) -> Result<(), String> {
    let endpoint = endpoint_url(endpoint)?;
    if !is_loopback(&endpoint) {
        return Ok(());
    }
    let app = app.clone();
    let argv = argv.to_vec();
    let work_dir = work_dir.map(Path::to_path_buf);
    tokio::task::spawn_blocking(move || {
        let detected = running_root(&argv, work_dir.as_deref());
        let settings = Settings::read(&app)?;
        let key = endpoint_key(&endpoint);
        let previous = settings
            .comfy_output_roots
            .get(key)
            .and_then(|binding| binding.detected.as_ref());
        if detected.as_ref() != previous {
            Settings::update(&app, |settings| {
                settings
                    .comfy_output_roots
                    .entry(key.to_owned())
                    .or_default()
                    .detected = detected;
            })?;
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn get_comfy_output_root(
    app: CoreContext,
    endpoint: String,
) -> Result<OutputRoot, String> {
    let endpoint = endpoint_url(&endpoint)?;
    tokio::task::spawn_blocking(move || Ok(selected_root(&Settings::read(&app)?, &endpoint)))
        .await
        .map_err(|error| error.to_string())?
}

pub async fn set_comfy_output_root(
    app: CoreContext,
    endpoint: String,
    path: Option<String>,
) -> Result<OutputRoot, String> {
    let endpoint = endpoint_url(&endpoint)?;
    if !is_loopback(&endpoint) {
        return Err("仅本机 ComfyUI 可设置输出目录".into());
    }
    tokio::task::spawn_blocking(move || {
        let manual = path
            .map(|value| {
                let path = PathBuf::from(value.trim());
                if !path.is_absolute() {
                    return Err("请填写 ComfyUI 输出目录的绝对路径");
                }
                fs::read_dir(&path).map_err(|_| "无法读取指定的 ComfyUI 输出目录")?;
                Ok(path)
            })
            .transpose()?;
        let settings = Settings::update(&app, |settings| {
            settings
                .comfy_output_roots
                .entry(endpoint_key(&endpoint).to_owned())
                .or_default()
                .manual = manual;
        })?;
        Ok(selected_root(&settings, &endpoint))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputProblem {
    Missing,
    Unavailable,
    UnknownRoot,
}

pub(super) struct ImageRef {
    subfolder: String,
    filename: String,
}

impl ImageRef {
    pub(super) fn new(subfolder: String, filename: String) -> Option<Self> {
        let valid = |name: &str| {
            !name.is_empty()
                && !name.ends_with(['.', ' '])
                && !name.contains([':', '\0', '/', '\\'])
        };
        if !valid(&filename) || (!subfolder.is_empty() && !subfolder.split(['/', '\\']).all(valid))
        {
            return None;
        }
        Some(Self {
            subfolder,
            filename,
        })
    }

    fn local_file(&self, root: &Path) -> Result<PathBuf, OutputProblem> {
        let root = root
            .canonicalize()
            .map_err(|_| OutputProblem::Unavailable)?;
        let path = self
            .subfolder
            .split(['/', '\\'])
            .fold(root.clone(), |p, part| p.join(part));
        let file =
            path.join(&self.filename)
                .canonicalize()
                .map_err(|error| match error.kind() {
                    io::ErrorKind::NotFound => OutputProblem::Missing,
                    _ => OutputProblem::Unavailable,
                })?;
        if !file.starts_with(&root) || !file.is_file() {
            return Err(OutputProblem::Unavailable);
        }
        Ok(file)
    }

    pub(super) async fn request(
        &self,
        app: &CoreContext,
        endpoint: &Url,
        timeout: u64,
    ) -> Result<reqwest::Response, String> {
        let client = if is_loopback(endpoint) {
            HttpClientFactory::local_shared()?
        } else {
            HttpClientFactory::from_settings(app, endpoint)?
        };
        client
            .get(format!("{}/view", endpoint_key(endpoint)))
            .query(&[
                ("filename", self.filename.as_str()),
                ("subfolder", self.subfolder.as_str()),
                ("type", "output"),
            ])
            .timeout(Duration::from_secs(timeout))
            .send()
            .await
            .map_err(|_| "无法读取 ComfyUI 成图".into())
    }
}

fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(PNG_SIGNATURE) {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

fn local_shot_endpoint(app: &CoreContext, endpoint: Option<String>) -> Result<Url, String> {
    let endpoint = match endpoint {
        Some(endpoint) => endpoint,
        None => app
            .comfy_state
            .lock()
            .map_err(|_| "无法读取当前 ComfyUI 地址")?
            .endpoint
            .clone(),
    };
    let endpoint = endpoint_url(&endpoint)?;
    if !is_loopback(&endpoint) {
        return Err("仅支持本机 ComfyUI 成图。".into());
    }
    Ok(endpoint)
}

fn local_shot_file(
    settings: &Settings,
    endpoint: &Url,
    image: &ImageRef,
) -> Result<PathBuf, OutputProblem> {
    let root = selected_root(settings, endpoint)
        .path
        .ok_or(OutputProblem::UnknownRoot)?;
    image.local_file(&root)
}

#[derive(Deserialize)]
pub struct DeleteShotFileTarget {
    pub endpoint: Option<String>,
    pub subfolder: String,
    pub filename: String,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct DeleteShotFilesResult {
    pub deleted: usize,
    pub missing: usize,
    pub skipped_remote_or_unknown: usize,
    pub failed: usize,
}

fn is_deletable_image_filename(filename: &str) -> bool {
    let lower = filename.to_ascii_lowercase();
    lower.ends_with(".png")
        || lower.ends_with(".webp")
        || lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
}

fn delete_shot_files_sync(
    settings: &Settings,
    default_endpoint: Option<&str>,
    targets: Vec<DeleteShotFileTarget>,
) -> DeleteShotFilesResult {
    let mut result = DeleteShotFilesResult::default();
    for target in targets {
        if !is_deletable_image_filename(&target.filename) {
            result.failed += 1;
            continue;
        }
        let Some(image) = ImageRef::new(target.subfolder, target.filename) else {
            result.failed += 1;
            continue;
        };
        let raw_endpoint = match target.endpoint.as_deref().or(default_endpoint) {
            Some(ep) if !ep.trim().is_empty() => ep,
            _ => {
                result.skipped_remote_or_unknown += 1;
                continue;
            }
        };
        let Ok(endpoint) = endpoint_url(raw_endpoint) else {
            result.skipped_remote_or_unknown += 1;
            continue;
        };
        if !is_loopback(&endpoint) {
            result.skipped_remote_or_unknown += 1;
            continue;
        }
        let Some(root) = selected_root(settings, &endpoint).path else {
            result.skipped_remote_or_unknown += 1;
            continue;
        };
        match image.local_file(&root) {
            Ok(file) => match fs::remove_file(&file) {
                Ok(()) => result.deleted += 1,
                Err(error) if error.kind() == io::ErrorKind::NotFound => result.missing += 1,
                Err(_) => result.failed += 1,
            },
            Err(OutputProblem::Missing) => result.missing += 1,
            Err(OutputProblem::Unavailable | OutputProblem::UnknownRoot) => {
                result.skipped_remote_or_unknown += 1;
            }
        }
    }
    result
}

pub async fn delete_shot_files(
    app: CoreContext,
    targets: Vec<DeleteShotFileTarget>,
) -> Result<DeleteShotFilesResult, String> {
    if targets.is_empty() {
        return Ok(DeleteShotFilesResult::default());
    }
    let default_endpoint = app
        .comfy_state
        .lock()
        .map_err(|_| "无法读取当前 ComfyUI 地址")?
        .endpoint
        .clone();
    tokio::task::spawn_blocking(move || {
        let settings = Settings::read(&app)?;
        let fallback = (!default_endpoint.trim().is_empty()).then_some(default_endpoint.as_str());
        Ok(delete_shot_files_sync(&settings, fallback, targets))
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) async fn read_shot_png(
    app: &CoreContext,
    endpoint: Option<String>,
    subfolder: String,
    filename: String,
) -> Result<Vec<u8>, String> {
    let image = ImageRef::new(subfolder, filename).ok_or("成图路径无效。")?;
    let endpoint = local_shot_endpoint(app, endpoint)?;
    let (image, local_bytes) = {
        let app = app.clone();
        let endpoint = endpoint.clone();
        tokio::task::spawn_blocking(move || {
            let bytes = local_shot_file(&Settings::read(&app)?, &endpoint, &image)
                .ok()
                .and_then(|file| fs::read(file).ok());
            Ok::<_, String>((image, bytes))
        })
        .await
        .map_err(|error| error.to_string())??
    };
    let bytes = match local_bytes {
        Some(bytes) => bytes,
        None => {
            let _permit = super::request_gate()
                .acquire()
                .await
                .map_err(|_| "ComfyUI 请求队列已关闭".to_string())?;
            image
                .request(app, &endpoint, 15)
                .await?
                .error_for_status()
                .map_err(|error| format!("无法读取 ComfyUI 成图：{error}"))?
                .bytes()
                .await
                .map_err(|error| format!("无法读取 ComfyUI 成图：{error}"))?
                .to_vec()
        }
    };
    if !bytes.starts_with(PNG_SIGNATURE) {
        return Err("成图必须是 PNG。".into());
    }
    Ok(bytes)
}

pub async fn read_shot_reference(
    app: CoreContext,
    endpoint: Option<String>,
    subfolder: String,
    filename: String,
) -> Result<Vec<u8>, String> {
    let png = read_shot_png(&app, endpoint, subfolder, filename).await?;
    Ok(png)
}

fn strip_png_metadata(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let invalid_png = "成图 PNG 数据不完整。";
    let mut remaining = &bytes[PNG_SIGNATURE.len()..];
    let mut output = Vec::with_capacity(bytes.len());
    output.extend_from_slice(PNG_SIGNATURE);
    loop {
        let length = remaining.get(..4).ok_or(invalid_png)?;
        let length = u32::from_be_bytes(length.try_into().unwrap()) as usize;
        // Keep retained chunks byte for byte, including their original CRCs.
        let (chunk, tail) = remaining
            .split_at_checked(length.checked_add(12).ok_or(invalid_png)?)
            .ok_or(invalid_png)?;
        let kind = &chunk[4..8];
        if !matches!(kind, b"tEXt" | b"iTXt" | b"zTXt" | b"eXIf") {
            output.extend_from_slice(chunk);
        }
        if kind == b"IEND" {
            return Ok(output);
        }
        remaining = tail;
    }
}

#[derive(Deserialize)]
pub struct ExportShotRequest {
    pub endpoint: Option<String>,
    pub subfolder: String,
    pub filename: String,
    pub mode: String,
    pub workflow_json: Option<String>,
    pub suggested_name: Option<String>,
}

#[derive(Serialize)]
pub struct ExportShotResult {
    pub image_path: String,
    pub workflow_path: Option<String>,
}

fn write_export_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension("tmp");
    if let Err(error) = fs::write(&temporary, bytes).and_then(|_| fs::rename(&temporary, path)) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("写出导出文件失败：{error}"));
    }
    Ok(())
}

fn export_png(
    directory: &Path,
    name: &str,
    png: Vec<u8>,
    workflow_json: Option<&str>,
) -> Result<ExportShotResult, String> {
    let png = if workflow_json.is_some() {
        png
    } else {
        strip_png_metadata(&png)?
    };
    let stem = Path::new(name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(name);
    let stem = sanitize_project_slug(stem);
    let base_name = format!(
        "{}-{}-{}",
        &stem[..stem.len().min(80)],
        chrono::Utc::now().format("%Y%m%d-%H%M%S"),
        uuid::Uuid::new_v4(),
    );
    fs::create_dir_all(directory).map_err(|error| format!("创建导出目录失败：{error}"))?;
    let image_path = directory.join(format!("{base_name}.png"));
    write_export_file(&image_path, &png)?;
    let workflow_path = if let Some(json) = workflow_json {
        let path = image_path.with_extension("workflow.json");
        if let Err(error) = write_export_file(&path, json.as_bytes()) {
            let _ = fs::remove_file(&image_path);
            return Err(error);
        }
        Some(path.to_string_lossy().into_owned())
    } else {
        None
    };
    Ok(ExportShotResult {
        image_path: image_path.to_string_lossy().into_owned(),
        workflow_path,
    })
}

pub async fn export_shot_image(
    app: CoreContext,
    request: ExportShotRequest,
) -> Result<ExportShotResult, String> {
    let workflow_json = match request.mode.as_str() {
        "image_only" => None,
        "with_workflow" => Some(
            request
                .workflow_json
                .filter(|json| !json.trim().is_empty())
                .ok_or("随图导出需要提供工作流 JSON。")?,
        ),
        _ => return Err("无效的成图导出模式。".into()),
    };
    let directory = app.data_dir.join("exports");
    let name = request
        .suggested_name
        .unwrap_or_else(|| request.filename.clone());
    let png = read_shot_png(&app, request.endpoint, request.subfolder, request.filename).await?;
    tokio::task::spawn_blocking(move || {
        export_png(&directory, &name, png, workflow_json.as_deref())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn reveal_shot_file(
    app: CoreContext,
    endpoint: Option<String>,
    subfolder: String,
    filename: String,
) -> Result<String, String> {
    let image = ImageRef::new(subfolder, filename).ok_or("成图路径无效。")?;
    let endpoint = local_shot_endpoint(&app, endpoint)?;
    tokio::task::spawn_blocking(move || {
        let path =
            local_shot_file(&Settings::read(&app)?, &endpoint, &image).map_err(
                |error| match error {
                    OutputProblem::Missing => "本机成图文件已不存在。",
                    OutputProblem::Unavailable => "无法打开本机成图文件。",
                    OutputProblem::UnknownRoot => "请先配置本机 ComfyUI 输出目录。",
                },
            )?;
        let path = path.to_string_lossy();
        #[cfg(windows)]
        let path = {
            use std::os::windows::process::CommandExt;

            // Explorer expects normal DOS or UNC paths and quotes around the selected file.
            let path = match path.strip_prefix(r"\\?\UNC\") {
                Some(unc) => format!(r"\\{unc}"),
                None => path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned(),
            };
            std::process::Command::new("explorer.exe")
                .raw_arg(format!("/select,\"{path}\""))
                .spawn()
                .map_err(|error| format!("无法打开文件资源管理器：{error}"))?;
            path
        };
        Ok(path.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn diagnose_comfy_output(
    app: CoreContext,
    endpoint: Option<String>,
    subfolder: String,
    filename: String,
) -> Result<OutputProblem, String> {
    let Some(image) = ImageRef::new(subfolder, filename) else {
        return Ok(OutputProblem::Unavailable);
    };
    let Some(endpoint) = endpoint else {
        return Ok(OutputProblem::Unavailable);
    };
    let endpoint = endpoint_url(&endpoint)?;
    let local = is_loopback(&endpoint);
    let (image, problem) = {
        let app = app.clone();
        let endpoint = endpoint.clone();
        tokio::task::spawn_blocking(move || {
            let root = selected_root(&Settings::read(&app)?, &endpoint);
            let problem = match root.path {
                Some(path) => image
                    .local_file(&path)
                    .err()
                    .unwrap_or(OutputProblem::Unavailable),
                None if local => OutputProblem::UnknownRoot,
                None => OutputProblem::Unavailable,
            };
            Ok::<_, String>((image, problem))
        })
        .await
        .map_err(|error| error.to_string())??
    };
    if let OutputProblem::Missing = problem {
        return Ok(problem);
    }
    match image.request(&app, &endpoint, 2).await {
        Ok(response) if response.status() == http::StatusCode::NOT_FOUND => {
            Ok(OutputProblem::Missing)
        }
        Ok(_) => Ok(OutputProblem::Unavailable),
        Err(_) => Ok(problem),
    }
}

#[derive(Deserialize)]
pub struct OutputQuery {
    filename: String,
    #[serde(default)]
    subfolder: String,
    endpoint: Option<String>,
}

pub async fn serve_output_image(
    axum::extract::State(app): axum::extract::State<CoreContext>,
    axum::extract::Query(query): axum::extract::Query<OutputQuery>,
) -> Result<axum::response::Response, http::StatusCode> {
    use http::StatusCode;
    let image = ImageRef::new(query.subfolder, query.filename).ok_or(StatusCode::BAD_REQUEST)?;
    let known_origin = query.endpoint.is_some();
    let endpoint =
        local_shot_endpoint(&app, query.endpoint).map_err(|_| StatusCode::BAD_REQUEST)?;
    let (image, bytes) = if known_origin {
        let app = app.clone();
        let endpoint = endpoint.clone();
        tokio::task::spawn_blocking(move || {
            let bytes = match Settings::read(&app) {
                Ok(settings) => selected_root(&settings, &endpoint)
                    .path
                    .and_then(|root| image.local_file(&root).ok())
                    .and_then(|file| fs::read(file).ok())
                    .filter(|bytes| image_type(bytes).is_some()),
                Err(error) => {
                    crate::logging::record("WARN", &error);
                    None
                }
            };
            (image, bytes)
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    } else {
        (image, None)
    };
    let bytes = match bytes {
        Some(bytes) => bytes,
        None => {
            let _permit = super::request_gate()
                .acquire()
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?;
            let response = image
                .request(&app, &endpoint, 15)
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?;
            if !response.status().is_success() {
                return Err(response.status());
            }
            let mime = response.headers().get(http::header::CONTENT_TYPE);
            if !mime.is_some_and(|mime| {
                matches!(mime.to_str(), Ok("image/png" | "image/jpeg" | "image/webp"))
            }) {
                return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
            }
            response
                .bytes()
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?
                .to_vec()
        }
    };
    let kind = image_type(&bytes).ok_or(StatusCode::UNSUPPORTED_MEDIA_TYPE)?;
    Ok(http::Response::builder()
        .header(http::header::CONTENT_TYPE, kind)
        .header(http::header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(axum::body::Body::from(bytes))
        .expect("fixed image response headers"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn sample_png() -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 2, 2);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .add_text_chunk("prompt".into(), "{}".into())
            .unwrap();
        encoder
            .add_itxt_chunk("workflow".into(), "工作流".into())
            .unwrap();
        encoder
            .add_ztxt_chunk("source".into(), "ComfyUI".into())
            .unwrap();
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&[
                255, 0, 0, 255, 0, 255, 0, 127, 0, 0, 255, 0, 17, 31, 47, 255,
            ])
            .unwrap();
        bytes
    }

    #[test]
    fn strips_all_png_text_chunks_without_changing_pixels() {
        let original = sample_png();
        let stripped = strip_png_metadata(&original).unwrap();
        let mut source = png::Decoder::new(Cursor::new(&original))
            .read_info()
            .unwrap();
        let mut output = png::Decoder::new(Cursor::new(&stripped))
            .read_info()
            .unwrap();
        let mut original_pixels = [0; 16];
        let mut stripped_pixels = [0; 16];
        source.next_frame(&mut original_pixels).unwrap();
        output.next_frame(&mut stripped_pixels).unwrap();
        source.finish().unwrap();
        output.finish().unwrap();
        assert_eq!(source.info().uncompressed_latin1_text[0].keyword, "prompt");
        assert_eq!(source.info().utf8_text[0].keyword, "workflow");
        assert_eq!(source.info().compressed_latin1_text[0].keyword, "source");
        assert_eq!(original_pixels, stripped_pixels);
        assert!(output.info().uncompressed_latin1_text.is_empty());
        assert!(output.info().utf8_text.is_empty());
        assert!(output.info().compressed_latin1_text.is_empty());
        assert!(strip_png_metadata(&original[..original.len() - 1]).is_err());
    }

    #[test]
    fn exports_clean_png_or_original_with_exact_workflow_under_unique_names() {
        let directory =
            std::env::temp_dir().join(format!("ekaki-exports-{}", uuid::Uuid::new_v4()));
        let original = sample_png();
        let clean =
            export_png(&directory, "../elsewhere/Look.png", original.clone(), None).unwrap();
        assert_eq!(clean.workflow_path, None);
        assert_eq!(
            Path::new(&clean.image_path).parent(),
            Some(directory.as_path())
        );
        assert_eq!(
            fs::read(&clean.image_path).unwrap(),
            strip_png_metadata(&original).unwrap()
        );
        let json = " {\n \"9\": { \"class_type\": \"SaveImage\", \"inputs\": {} }\n}\n";
        let full = export_png(&directory, "Look.png", original.clone(), Some(json)).unwrap();
        assert_ne!(clean.image_path, full.image_path);
        assert_eq!(fs::read(&full.image_path).unwrap(), original);
        let workflow_path = full.workflow_path.unwrap();
        assert_eq!(
            Path::new(&workflow_path),
            Path::new(&full.image_path).with_extension("workflow.json")
        );
        assert_eq!(fs::read_to_string(workflow_path).unwrap(), json);
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 3);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn detects_default_and_explicit_roots_for_the_running_script() {
        let portable = std::env::temp_dir().join(format!("ekaki-comfy-{}", uuid::Uuid::new_v4()));
        let project = portable.join("ComfyUI");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("main.py"), []).unwrap();
        fs::write(project.join("folder_paths.py"), []).unwrap();

        let mut argv = vec![project.join("main.py").to_string_lossy().into_owned()];
        assert_eq!(running_root(&argv, None), Some(project.join("output")));
        argv.push(format!("--base-directory={}", portable.display()));
        assert_eq!(running_root(&argv, None), Some(portable.join("output")));
        argv.extend([
            "--output-directory".into(),
            portable.join("自定义 输出").to_string_lossy().into_owned(),
        ]);
        assert_eq!(
            running_root(&argv, None),
            Some(portable.join("自定义 输出"))
        );
        let relative = vec!["ComfyUI/main.py".into()];
        assert_eq!(running_root(&relative, None), None);
        assert_eq!(
            running_root(&relative, Some(&portable)),
            Some(project.join("output"))
        );
        let override_with_relative_script = vec![
            relative[0].clone(),
            format!(
                "--output-directory={}",
                portable.join("new folder").display()
            ),
        ];
        assert_eq!(
            running_root(&override_with_relative_script, None),
            Some(portable.join("new folder"))
        );
        fs::remove_dir_all(portable).unwrap();
    }

    #[test]
    fn reads_original_png_only_within_the_selected_root() {
        let root = std::env::temp_dir().join(format!("ekaki-output-{}", uuid::Uuid::new_v4()));
        let folder = root.join("项目 1").join("ekaki");
        fs::create_dir_all(&folder).unwrap();
        let image = ImageRef::new("项目 1\\ekaki".into(), "首 图.png".into()).unwrap();
        assert_eq!(image.local_file(&root), Err(OutputProblem::Missing));
        assert_eq!(
            image.local_file(&root.join("missing-root")),
            Err(OutputProblem::Unavailable)
        );
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, 1, 1);
        encoder.set_color(png::ColorType::Rgb);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&[255, 0, 0])
            .unwrap();
        fs::write(folder.join("首 图.png"), &png).unwrap();
        let endpoint = endpoint_url("127.0.0.1:8188").unwrap();
        let mut settings = Settings::default();
        settings.comfy_output_roots.insert(
            endpoint_key(&endpoint).to_owned(),
            RootBinding {
                detected: None,
                manual: Some(root.clone()),
            },
        );
        let bytes = fs::read(local_shot_file(&settings, &endpoint, &image).unwrap()).unwrap();
        assert_eq!(bytes, png);
        assert_eq!(image_type(&bytes), Some("image/png"));
        assert_eq!(image_type(b"not a PNG"), None);
        for (folder, name) in [
            ("..", "x.png"),
            ("project/../another", "x.png"),
            ("project\\..\\another", "x.png"),
            ("C:\\", "x.png"),
            ("", "../x.png"),
            ("", "x.png:alternate"),
            ("/root", "x.png"),
        ] {
            assert!(ImageRef::new(folder.into(), name.into()).is_none());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn keeps_manual_and_detected_roots_separate_per_endpoint() {
        let first = endpoint_url("127.0.0.1:18188/").unwrap();
        let second = endpoint_url("http://127.0.0.1:18189").unwrap();
        let mut settings = Settings::default();
        let binding = settings
            .comfy_output_roots
            .entry(endpoint_key(&first).into())
            .or_default();
        binding.detected = Some("first".into());
        binding.manual = Some("custom".into());
        assert_eq!(selected_root(&settings, &first).path, Some("custom".into()));
        assert_eq!(selected_root(&settings, &second).path, None);
        settings
            .comfy_output_roots
            .get_mut(endpoint_key(&first))
            .unwrap()
            .manual = None;
        assert_eq!(selected_root(&settings, &first).path, Some("first".into()));
    }

    #[test]
    fn delete_shot_files_removes_only_safe_local_images() {
        let root = std::env::temp_dir().join(format!("ekaki-delete-{}", uuid::Uuid::new_v4()));
        let out_dir = root.join("output").join("ekaki");
        fs::create_dir_all(&out_dir).unwrap();
        let outside_secret = root.join("secret.png");
        fs::write(&outside_secret, b"keep-me").unwrap();
        let png_path = out_dir.join("a.png");
        let webp_path = out_dir.join("b.webp");
        let json_path = out_dir.join("workflow.json");
        fs::write(&png_path, b"png").unwrap();
        fs::write(&webp_path, b"webp").unwrap();
        fs::write(&json_path, b"{}").unwrap();

        let local_ep = endpoint_url("http://127.0.0.1:8188").unwrap();
        let mut settings = Settings::default();
        settings.comfy_output_roots.insert(
            endpoint_key(&local_ep).to_owned(),
            RootBinding {
                detected: None,
                manual: Some(root.join("output")),
            },
        );

        let result = delete_shot_files_sync(
            &settings,
            Some("http://127.0.0.1:8188"),
            vec![
                DeleteShotFileTarget {
                    endpoint: Some("http://127.0.0.1:8188".into()),
                    subfolder: "ekaki".into(),
                    filename: "a.png".into(),
                },
                DeleteShotFileTarget {
                    endpoint: Some("http://127.0.0.1:8188".into()),
                    subfolder: "ekaki".into(),
                    filename: "b.webp".into(),
                },
                DeleteShotFileTarget {
                    endpoint: Some("http://127.0.0.1:8188".into()),
                    subfolder: "..".into(),
                    filename: "secret.png".into(),
                },
                DeleteShotFileTarget {
                    endpoint: Some("http://127.0.0.1:8188".into()),
                    subfolder: "ekaki".into(),
                    filename: "workflow.json".into(),
                },
                DeleteShotFileTarget {
                    endpoint: Some("http://127.0.0.1:8188".into()),
                    subfolder: "ekaki".into(),
                    filename: "missing.png".into(),
                },
                DeleteShotFileTarget {
                    endpoint: Some("http://127.0.0.1:8189".into()),
                    subfolder: "ekaki".into(),
                    filename: "remote.png".into(),
                },
                DeleteShotFileTarget {
                    endpoint: Some("https://example.invalid".into()),
                    subfolder: "ekaki".into(),
                    filename: "remote2.png".into(),
                },
            ],
        );

        assert_eq!(
            result,
            DeleteShotFilesResult {
                deleted: 2,
                missing: 1,
                skipped_remote_or_unknown: 2,
                failed: 2,
            }
        );
        assert!(!png_path.exists());
        assert!(!webp_path.exists());
        assert!(outside_secret.exists());
        assert!(json_path.exists());
        fs::remove_dir_all(root).unwrap();
    }
}
