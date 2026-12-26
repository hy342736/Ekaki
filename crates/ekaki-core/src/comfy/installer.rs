use crate::context::CoreContext;
use crate::hardware;
use crate::models::download_manager::{
    check_disk_space, sanitize_filename, DiskSpaceInfo, DownloadSource, DownloadStatus,
    EnqueueDownloadSpec,
};
use crate::network::HttpClientFactory;
use reqwest::header::{ACCEPT, LOCATION, USER_AGENT};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use url::Url;

const COMFY_RELEASES_API: &str = "https://api.github.com/repos/Comfy-Org/ComfyUI/releases/latest";
const COMFY_MANAGER_ZIP_URL: &str =
    "https://github.com/Comfy-Org/ComfyUI-Manager/archive/refs/heads/main.zip";
const USER_AGENT_VALUE: &str = concat!("Ekaki/", env!("CARGO_PKG_VERSION"));

static INSTALL_CANCEL: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComfyPortableAsset {
    pub name: String,
    pub url: String,
    pub size_bytes: Option<u64>,
    pub label: String,
    pub recommended: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComfyExtractorInfo {
    pub available: bool,
    pub kind: String,
    pub path: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComfyInstallPreflight {
    pub gpu_available: bool,
    pub gpu_name: Option<String>,
    pub vram_total_mb: Option<u64>,
    pub recommended_tier: String,
    pub extractor: ComfyExtractorInfo,
    pub disk: DiskSpaceInfo,
    pub release_tag: Option<String>,
    pub release_error: Option<String>,
    pub assets: Vec<ComfyPortableAsset>,
    pub default_target_dir: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallComfyRequest {
    pub target_dir: String,
    pub asset_url: String,
    pub asset_name: String,
    #[serde(default)]
    pub asset_size: Option<u64>,
    #[serde(default)]
    pub release_tag: Option<String>,
    #[serde(default = "default_true")]
    pub install_manager: bool,
    #[serde(default)]
    pub mirror_prefix: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComfyInstallProgressEvent {
    pub stage: String,
    pub message: String,
    pub percent: Option<u8>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed_bps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_position: Option<usize>,
    pub install_path: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComfyInstallResult {
    pub install_path: String,
    pub launcher_path: String,
    pub manager_installed: bool,
    pub release_tag: Option<String>,
}

fn emit_install_progress(app: &CoreContext, event: &ComfyInstallProgressEvent) {
    let _ = app
        .events
        .send(json!({ "event": "comfy_install:progress", "payload": event }).to_string());
}

fn detect_extractor() -> ComfyExtractorInfo {
    let candidates = [
        ("7zip", r"C:\Program Files\7-Zip\7z.exe"),
        ("7zip", r"C:\Program Files (x86)\7-Zip\7z.exe"),
    ];
    for (kind, path) in candidates {
        if Path::new(path).is_file() {
            return ComfyExtractorInfo {
                available: true,
                kind: kind.into(),
                path: Some(path.into()),
                message: "已检测到 7-Zip，可高速解压官方便携包。".into(),
            };
        }
    }
    if let Ok(output) = cmd_no_window("where.exe").arg("7z").output() {
        if output.status.success() {
            if let Some(first) = String::from_utf8_lossy(&output.stdout).lines().next() {
                let p = first.trim();
                if !p.is_empty() {
                    return ComfyExtractorInfo {
                        available: true,
                        kind: "7zip".into(),
                        path: Some(p.into()),
                        message: "已检测到系统 7-Zip，可高速解压官方便携包。".into(),
                    };
                }
            }
        }
    }
    let bsdtar = Path::new(r"C:\Windows\System32\tar.exe");
    if bsdtar.is_file() {
        if let Ok(output) = cmd_no_window(bsdtar).arg("--version").output() {
            let ver = String::from_utf8_lossy(&output.stdout);
            if ver.to_ascii_lowercase().contains("libarchive") {
                let short = ver
                    .lines()
                    .next()
                    .unwrap_or("bsdtar")
                    .split(" - ")
                    .next()
                    .unwrap_or("bsdtar")
                    .trim();
                return ComfyExtractorInfo {
                    available: true,
                    kind: "bsdtar".into(),
                    path: Some(bsdtar.to_string_lossy().into_owned()),
                    message: format!("将使用系统内置解压器（{short}，支持 .7z）。"),
                };
            }
        }
    }
    ComfyExtractorInfo {
        available: false,
        kind: "none".into(),
        path: None,
        message: "未检测到支持 .7z 的解压器，请先安装免费开源的 7-Zip（https://7-zip.org）后重试。".into(),
    }
}

fn cmd_no_window<S: AsRef<std::ffi::OsStr>>(program: S) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn gpu_recommends_cu128(gpu_name: Option<&str>) -> bool {
    let Some(name) = gpu_name else { return false };
    let lower = name.to_ascii_lowercase();
    lower.contains("rtx 50") || lower.contains("blackwell")
}

fn vram_tier_label(vram_mb: Option<u64>) -> String {
    match vram_mb.unwrap_or(0) {
        0 => "未检测到 NVIDIA 显存，推荐先安装便携包后按需选配轻量底模".into(),
        n if n < 6_500 => format!("{:.1} GB 显存 · 首推 Anima 轻量套装（可开启低显存卸载）", n as f64 / 1024.0),
        n if n < 10_000 => format!("{:.1} GB 显存 · 推荐 Anima、NoobAI-XL；Krea 2 Turbo FP8 可自动卸载运行", n as f64 / 1024.0),
        n if n < 15_000 => format!("{:.1} GB 显存 · 推荐 Anima、NoobAI-XL 与 Krea 2 Turbo FP8（自动卸载）", n as f64 / 1024.0),
        n => format!("{:.1} GB 显存 · 全部套装均可流畅运行（含 Krea 2 Turbo FP8）", n as f64 / 1024.0),
    }
}

fn parse_comfy_release_assets(release: &Value, gpu_name: Option<&str>) -> (Option<String>, Vec<ComfyPortableAsset>) {
    let tag = release["tag_name"].as_str().map(str::to_owned);
    let prefer_cu128 = gpu_recommends_cu128(gpu_name);
    let mut assets: Vec<ComfyPortableAsset> = release["assets"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|asset| {
            let name = asset["name"].as_str()?;
            let lower = name.to_ascii_lowercase();
            if !lower.starts_with("comfyui_windows_portable_nvidia") || !lower.ends_with(".7z") {
                return None;
            }
            let url = asset["browser_download_url"].as_str()?;
            let parsed = Url::parse(url).ok()?;
            if parsed.scheme() != "https" || parsed.host_str() != Some("github.com") {
                return None;
            }
            let size_bytes = asset["size"].as_u64();
            let label = if lower.contains("cu128") {
                "NVIDIA 官方便携包（CUDA 12.8 · 适合 RTX 50 系新显卡）".into()
            } else if lower.contains("cu126") {
                "NVIDIA 官方便携包（CUDA 12.6 · 兼容 RTX 20/30/40 系）".into()
            } else if lower.contains("cu130") {
                "NVIDIA 官方便携包（CUDA 13.0 · 最新驱动适用）".into()
            } else if lower.contains("cu124") || lower.contains("cu121") {
                "NVIDIA 官方便携包（通用 CUDA 12.x）".into()
            } else {
                "NVIDIA 官方便携包（标准版 · 自动自带 Python + PyTorch）".into()
            };
            Some(ComfyPortableAsset {
                name: name.to_owned(),
                url: url.to_owned(),
                size_bytes,
                label,
                recommended: false,
            })
        })
        .collect();

    if !assets.is_empty() {
        let rec_idx = if prefer_cu128 {
            assets
                .iter()
                .position(|a| {
                    let l = a.name.to_ascii_lowercase();
                    l.contains("cu128") || l.contains("cu130")
                })
                .or_else(|| assets.iter().position(|a| a.name.eq_ignore_ascii_case("ComfyUI_windows_portable_nvidia.7z")))
                .unwrap_or(0)
        } else {
            assets
                .iter()
                .position(|a| a.name.eq_ignore_ascii_case("ComfyUI_windows_portable_nvidia.7z"))
                .or_else(|| assets.iter().position(|a| a.name.to_ascii_lowercase().contains("cu126")))
                .unwrap_or(0)
        };
        assets[rec_idx].recommended = true;
        assets.sort_by_key(|a| (!a.recommended, a.name.clone()));
    }
    (tag, assets)
}

pub async fn inspect_comfy_install_environment(
    app: CoreContext,
    target_dir: Option<String>,
) -> Result<ComfyInstallPreflight, String> {
    let default_target_dir = target_dir
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if Path::new("D:\\").is_dir() {
                r"D:\ComfyUI_windows_portable".into()
            } else {
                r"C:\ComfyUI_windows_portable".into()
            }
        });
    let gpu = hardware::get_gpu_stats().await;
    let extractor = tokio::task::spawn_blocking(detect_extractor)
        .await
        .map_err(|_| "检查解压器失败".to_owned())?;
    let disk = check_disk_space(&default_target_dir);

    let (release_tag, assets, release_error) = match fetch_latest_comfy_release(&app, gpu.name.as_deref()).await {
        Ok((tag, list)) => {
            let err = list
                .is_empty()
                .then(|| "最新版 ComfyUI Release 中未找到 NVIDIA 便携包文件，请稍后重试或访问 GitHub Releases。".into());
            (tag, list, err)
        }
        Err(err) => (None, Vec::new(), Some(err)),
    };

    Ok(ComfyInstallPreflight {
        gpu_available: gpu.available,
        gpu_name: gpu.name,
        vram_total_mb: gpu.vram_total_mb,
        recommended_tier: vram_tier_label(gpu.vram_total_mb),
        extractor,
        disk,
        release_tag,
        release_error,
        assets,
        default_target_dir,
    })
}

async fn fetch_latest_comfy_release(
    app: &CoreContext,
    gpu_name: Option<&str>,
) -> Result<(Option<String>, Vec<ComfyPortableAsset>), String> {
    let url = Url::parse(COMFY_RELEASES_API).expect("static GitHub API URL");
    let client = HttpClientFactory::from_settings(app, &url)?;
    let resp = client
        .get(url)
        .header(ACCEPT, "application/vnd.github+json")
        .header(USER_AGENT, USER_AGENT_VALUE)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| "无法连接 GitHub Releases。若国内直连超时，请在「设置 → 网络」开启代理后重试。".to_owned())?;
    if matches!(resp.status(), StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS) {
        return fetch_latest_comfy_release_via_redirect(app, gpu_name).await;
    }
    if !resp.status().is_success() {
        return Err(format!("查询 ComfyUI 官方版本失败（HTTP {}）", resp.status().as_u16()));
    }
    let json: Value = resp
        .json()
        .await
        .map_err(|_| "ComfyUI 官方版本响应无效".to_owned())?;
    Ok(parse_comfy_release_assets(&json, gpu_name))
}

async fn fetch_latest_comfy_release_via_redirect(
    app: &CoreContext,
    gpu_name: Option<&str>,
) -> Result<(Option<String>, Vec<ComfyPortableAsset>), String> {
    let url = Url::parse("https://github.com/Comfy-Org/ComfyUI/releases/latest")
        .expect("static GitHub releases URL");
    let client = HttpClientFactory::from_settings(app, &url)?;
    let resp = client
        .get(url)
        .header(USER_AGENT, USER_AGENT_VALUE)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| "GitHub API 限流且无法访问 Releases 页面，请稍后重试或开启代理。".to_owned())?;
    let tag = resp
        .headers()
        .get(LOCATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|loc| loc.rsplit('/').next())
        .filter(|t| !t.is_empty() && *t != "latest")
        .map(str::to_owned)
        .ok_or_else(|| "GitHub API 触发匿名限流（HTTP 403），暂时无法自动解析最新版本。".to_owned())?;

    let mut candidates = vec![json!({
        "name": "ComfyUI_windows_portable_nvidia.7z",
        "browser_download_url": format!("https://github.com/Comfy-Org/ComfyUI/releases/download/{tag}/ComfyUI_windows_portable_nvidia.7z"),
        "size": null
    })];
    let cu128_url = format!("https://github.com/Comfy-Org/ComfyUI/releases/download/{tag}/ComfyUI_windows_portable_nvidia_cu128.7z");
    if let Ok(parsed) = Url::parse(&cu128_url) {
        if let Ok(c) = HttpClientFactory::from_settings(app, &parsed) {
            if let Ok(head) = c.head(parsed).header(USER_AGENT, USER_AGENT_VALUE).timeout(Duration::from_secs(8)).send().await {
                if head.status().is_success() || head.status().is_redirection() {
                    candidates.push(json!({
                        "name": "ComfyUI_windows_portable_nvidia_cu128.7z",
                        "browser_download_url": cu128_url,
                        "size": null
                    }));
                }
            }
        }
    }
    let synthetic = json!({ "tag_name": tag, "assets": candidates });
    Ok(parse_comfy_release_assets(&synthetic, gpu_name))
}

fn validate_mirror_prefix(prefix: Option<&str>) -> Result<Option<Url>, String> {
    let Some(raw) = prefix.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let normalized = if raw.ends_with('/') { raw.to_owned() } else { format!("{raw}/") };
    let url = Url::parse(&normalized).map_err(|_| "GitHub 加速前缀 URL 无效".to_owned())?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err("GitHub 加速前缀必须为合法的 HTTPS 地址且不含凭据".into());
    }
    Ok(Some(url))
}

fn apply_github_mirror(raw_url: &str, mirror: Option<&Url>) -> String {
    match mirror {
        Some(prefix) => format!("{}{}", prefix.as_str(), raw_url),
        None => raw_url.to_owned(),
    }
}

pub fn cancel_comfy_install() -> bool {
    if let Ok(slot) = INSTALL_CANCEL.lock() {
        if let Some(flag) = slot.as_ref() {
            flag.store(true, Ordering::Relaxed);
            return true;
        }
    }
    false
}

fn extract_archive(extractor: &ComfyExtractorInfo, archive: &Path, dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest).map_err(|e| format!("创建安装目录失败：{e}"))?;
    let exe = extractor.path.as_deref().ok_or("未找到可用的解压器")?;
    let status = match extractor.kind.as_str() {
        "7zip" => cmd_no_window(exe)
            .arg("x")
            .arg("-y")
            .arg(format!("-o{}", dest.display()))
            .arg(archive)
            .status()
            .map_err(|e| format!("调用 7-Zip 解压失败：{e}"))?,
        "bsdtar" => cmd_no_window(exe)
            .arg("-xf")
            .arg(archive)
            .arg("-C")
            .arg(dest)
            .status()
            .map_err(|e| format!("调用系统 tar 解压失败：{e}"))?,
        _ => return Err("不支持的解压器类型".into()),
    };
    if !status.success() {
        return Err(format!("解压安装包失败（退出码 {:?}），请检查磁盘空间或安装包完整性。", status.code()));
    }
    Ok(())
}

fn flatten_single_root_folder(target: &Path, expected_subdir: &str) -> Result<PathBuf, String> {
    if target.join(expected_subdir).is_dir() {
        return Ok(target.to_path_buf());
    }
    let nested = target.join("ComfyUI_windows_portable");
    if nested.join(expected_subdir).is_dir() {
        return Ok(nested);
    }
    if let Ok(entries) = std::fs::read_dir(target) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && p.join(expected_subdir).is_dir() {
                return Ok(p);
            }
        }
    }
    Err(format!("解压完成但未在目录中找到 {expected_subdir}，请确认压缩包是否完整。"))
}

fn extract_zip_into_custom_nodes(
    extractor: &ComfyExtractorInfo,
    zip_path: &Path,
    custom_nodes_dir: &Path,
    target_name: &str,
) -> Result<(), String> {
    let temp_dir = custom_nodes_dir.join(format!(".ekaki_tmp_{}", uuid::Uuid::new_v4().simple()));
    extract_archive(extractor, zip_path, &temp_dir)?;
    let source_root = std::fs::read_dir(&temp_dir)
        .ok()
        .and_then(|mut it| it.find_map(|e| e.ok().map(|v| v.path()).filter(|p| p.is_dir())))
        .unwrap_or_else(|| temp_dir.clone());
    let dest = custom_nodes_dir.join(target_name);
    if dest.exists() {
        let _ = std::fs::remove_dir_all(&dest);
    }
    let moved = std::fs::rename(&source_root, &dest);
    let _ = std::fs::remove_dir_all(&temp_dir);
    moved.map_err(|e| format!("安装 {target_name} 到 custom_nodes 失败：{e}"))
}

async fn download_small_archive(
    app: &CoreContext,
    url_str: &str,
    dest: &Path,
) -> Result<(), String> {
    let mut current = Url::parse(url_str).map_err(|_| "无效的下载链接".to_owned())?;
    for _ in 0..=8 {
        let client = HttpClientFactory::from_settings(app, &current)?;
        let resp = client
            .get(current.clone())
            .header(USER_AGENT, USER_AGENT_VALUE)
            .timeout(Duration::from_secs(120))
            .send()
            .await
            .map_err(|_| "下载 ComfyUI-Manager 失败，请检查网络或代理".to_owned())?;
        let status = resp.status();
        if matches!(
            status,
            StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::SEE_OTHER
                | StatusCode::TEMPORARY_REDIRECT
                | StatusCode::PERMANENT_REDIRECT
        ) {
            let loc = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("跳转缺少目标地址")?;
            current = current.join(loc).map_err(|_| "跳转地址无效")?;
            continue;
        }
        if !status.is_success() {
            return Err(format!("下载 ComfyUI-Manager 失败（HTTP {}）", status.as_u16()));
        }
        let bytes = resp.bytes().await.map_err(|_| "读取 ComfyUI-Manager 压缩包失败")?;
        if bytes.len() > 200 * 1024 * 1024 {
            return Err("ComfyUI-Manager 压缩包体积异常".into());
        }
        tokio::fs::write(dest, bytes)
            .await
            .map_err(|e| format!("写入临时文件失败：{e}"))?;
        return Ok(());
    }
    Err("下载 ComfyUI-Manager 跳转次数过多".into())
}

pub async fn install_comfy_portable(
    app: CoreContext,
    request: InstallComfyRequest,
) -> Result<ComfyInstallResult, String> {
    let asset_url = Url::parse(request.asset_url.trim()).map_err(|_| "无效的便携包下载地址".to_owned())?;
    if asset_url.scheme() != "https" || asset_url.host_str() != Some("github.com") {
        return Err("只允许从官方 GitHub Releases（github.com）下载 ComfyUI 便携包".into());
    }
    let mirror = validate_mirror_prefix(request.mirror_prefix.as_deref())?;
    let target_dir = PathBuf::from(request.target_dir.trim());
    if request.target_dir.trim().is_empty() {
        return Err("请先选择安装目录".into());
    }
    let disk = check_disk_space(&request.target_dir);
    if !disk.sufficient_for_comfy && disk.available_bytes.is_some_and(|n| n < 10 * 1024 * 1024 * 1024) {
        return Err("目标磁盘剩余空间不足 10 GB，无法安装 ComfyUI 便携包。".into());
    }
    let extractor = tokio::task::spawn_blocking(detect_extractor)
        .await
        .map_err(|_| "检测解压器失败".to_owned())?;
    if !extractor.available {
        return Err(extractor.message);
    }

    let cancel_flag = Arc::new(AtomicBool::new(false));
    {
        let mut slot = INSTALL_CANCEL.lock().map_err(|_| "无法获取安装锁")?;
        if slot.is_some() {
            return Err("已有 ComfyUI 安装任务正在进行中。".into());
        }
        *slot = Some(cancel_flag.clone());
    }
    struct Guard(Arc<AtomicBool>);
    impl Drop for Guard {
        fn drop(&mut self) {
            if let Ok(mut slot) = INSTALL_CANCEL.lock() {
                if slot.as_ref().is_some_and(|f| Arc::ptr_eq(f, &self.0)) {
                    *slot = None;
                }
            }
        }
    }
    let _guard = Guard(cancel_flag.clone());

    let downloads_dir = target_dir.join(".ekaki_installer");
    tokio::fs::create_dir_all(&downloads_dir)
        .await
        .map_err(|e| format!("无法创建安装目录：{e}"))?;
    let safe_name = sanitize_filename(&request.asset_name, "ComfyUI_windows_portable_nvidia.7z");
    let final_dl_url = apply_github_mirror(asset_url.as_str(), mirror.as_ref());
    let dl_source = if mirror.is_some() {
        DownloadSource::Direct
    } else {
        DownloadSource::Github
    };

    emit_install_progress(
        &app,
        &ComfyInstallProgressEvent {
            stage: "downloading".into(),
            message: format!("正在连接 GitHub 节点准备下载 {safe_name}…"),
            percent: Some(0),
            downloaded_bytes: 0,
            total_bytes: request.asset_size,
            speed_bps: None,
            queue_position: None,
            install_path: None,
            error: None,
        },
    );

    let task = app.downloads.enqueue(
        &app,
        EnqueueDownloadSpec {
            title: format!("ComfyUI 官方便携包 ({safe_name})"),
            source: dl_source,
            url: final_dl_url,
            dest_dir: downloads_dir.to_string_lossy().into_owned(),
            file_name: safe_name.clone(),
            target_folder: "comfy_portable".into(),
            expected_sha256: None,
            total_bytes: request.asset_size,
            validate_safetensors: false,
            post_action: None,
        },
    )?;

    let archive_path = loop {
        if cancel_flag.load(Ordering::Relaxed) {
            let _ = app.downloads.cancel(&app, &task.id, false);
            return Err("已取消安装 ComfyUI".into());
        }
        if let Some(cur) = app.downloads.get(&task.id) {
            match cur.status {
                DownloadStatus::Completed => {
                    break PathBuf::from(cur.saved_path.unwrap_or_else(|| {
                        downloads_dir.join(&safe_name).to_string_lossy().into_owned()
                    }));
                }
                DownloadStatus::Failed => {
                    let msg = cur.error.unwrap_or_else(|| "下载 ComfyUI 便携包失败".into());
                    emit_install_progress(
                        &app,
                        &ComfyInstallProgressEvent {
                            stage: "failed".into(),
                            message: msg.clone(),
                            percent: cur.percent,
                            downloaded_bytes: cur.downloaded_bytes,
                            total_bytes: cur.total_bytes,
                            speed_bps: None,
                            queue_position: None,
                            install_path: None,
                            error: Some(msg.clone()),
                        },
                    );
                    return Err(msg);
                }
                DownloadStatus::Cancelled => return Err("已取消安装 ComfyUI".into()),
                DownloadStatus::Queued => {
                    let pos = app.downloads.queue_position(&task.id);
                    let message = match pos {
                        Some(p) if p > 1 => format!("队列前有 {} 个任务，正在排队等待…", p - 1),
                        _ => "已加入下载队列，等待开始…".into(),
                    };
                    emit_install_progress(
                        &app,
                        &ComfyInstallProgressEvent {
                            stage: "queued".into(),
                            message,
                            percent: cur.percent,
                            downloaded_bytes: cur.downloaded_bytes,
                            total_bytes: cur.total_bytes,
                            speed_bps: None,
                            queue_position: pos,
                            install_path: None,
                            error: None,
                        },
                    );
                }
                _ => {
                    let message = if cur.downloaded_bytes == 0 {
                        "正在连接 GitHub 大文件节点并等待首包响应…".into()
                    } else {
                        format!("正在下载 {safe_name}…（支持断点续传）")
                    };
                    emit_install_progress(
                        &app,
                        &ComfyInstallProgressEvent {
                            stage: "downloading".into(),
                            message,
                            percent: cur.percent,
                            downloaded_bytes: cur.downloaded_bytes,
                            total_bytes: cur.total_bytes,
                            speed_bps: cur.speed_bps,
                            queue_position: None,
                            install_path: None,
                            error: None,
                        },
                    );
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(350)).await;
    };

    emit_install_progress(
        &app,
        &ComfyInstallProgressEvent {
            stage: "extracting".into(),
            message: "下载完成，正在解压官方便携包（通常需 1–3 分钟，请勿关闭 Ekaki）…".into(),
            percent: Some(100),
            downloaded_bytes: request.asset_size.unwrap_or(0),
            total_bytes: request.asset_size,
            speed_bps: None,
            queue_position: None,
            install_path: None,
            error: None,
        },
    );

    let ext_clone = extractor.clone();
    let arch_clone = archive_path.clone();
    let target_clone = target_dir.clone();
    tokio::task::spawn_blocking(move || extract_archive(&ext_clone, &arch_clone, &target_clone))
        .await
        .map_err(|_| "解压线程异常中断".to_owned())??;

    let install_root = flatten_single_root_folder(&target_dir, "python_embeded")?;
    let launcher = if install_root.join("run_nvidia_gpu.bat").is_file() {
        install_root.join("run_nvidia_gpu.bat")
    } else {
        install_root.clone()
    };

    let mut manager_installed = false;
    if request.install_manager {
        let custom_nodes = install_root.join("ComfyUI/custom_nodes");
        if custom_nodes.is_dir() {
            emit_install_progress(
                &app,
                &ComfyInstallProgressEvent {
                    stage: "installing_manager".into(),
                    message: "正在预装 ComfyUI-Manager 插件管理器…".into(),
                    percent: Some(100),
                    downloaded_bytes: request.asset_size.unwrap_or(0),
                    total_bytes: request.asset_size,
                    speed_bps: None,
                    queue_position: None,
                    install_path: Some(install_root.to_string_lossy().into_owned()),
                    error: None,
                },
            );
            let mgr_zip = downloads_dir.join("ComfyUI-Manager-main.zip");
            let mgr_url = apply_github_mirror(COMFY_MANAGER_ZIP_URL, mirror.as_ref());
            if download_small_archive(&app, &mgr_url, &mgr_zip).await.is_ok() {
                let ext_clone = extractor.clone();
                let mgr_zip_clone = mgr_zip.clone();
                let cn_clone = custom_nodes.clone();
                match tokio::task::spawn_blocking(move || {
                    extract_zip_into_custom_nodes(&ext_clone, &mgr_zip_clone, &cn_clone, "ComfyUI-Manager")
                })
                .await
                {
                    Ok(Ok(())) => manager_installed = true,
                    Ok(Err(e)) => crate::logging::record("WARN", &format!("预装 ComfyUI-Manager 失败：{e}")),
                    Err(_) => {}
                }
            }
        }
    }

    let _ = tokio::fs::remove_dir_all(&downloads_dir).await;
    let result = ComfyInstallResult {
        install_path: install_root.to_string_lossy().into_owned(),
        launcher_path: launcher.to_string_lossy().into_owned(),
        manager_installed,
        release_tag: request.release_tag,
    };

    emit_install_progress(
        &app,
        &ComfyInstallProgressEvent {
            stage: "completed".into(),
            message: if manager_installed {
                "ComfyUI 便携包与 ComfyUI-Manager 安装完成！".into()
            } else {
                "ComfyUI 便携包安装完成！".into()
            },
            percent: Some(100),
            downloaded_bytes: request.asset_size.unwrap_or(0),
            total_bytes: request.asset_size,
            speed_bps: None,
            queue_position: None,
            install_path: Some(result.install_path.clone()),
            error: None,
        },
    );
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_recommended_portable_asset_by_gpu_generation() {
        let release = json!({
            "tag_name": "v0.3.99",
            "assets": [
                { "name": "ComfyUI_windows_portable_amd.7z", "browser_download_url": "https://github.com/Comfy-Org/ComfyUI/releases/download/v0.3.99/ComfyUI_windows_portable_amd.7z", "size": 10 },
                { "name": "ComfyUI_windows_portable_nvidia_cu128.7z", "browser_download_url": "https://github.com/Comfy-Org/ComfyUI/releases/download/v0.3.99/ComfyUI_windows_portable_nvidia_cu128.7z", "size": 20 },
                { "name": "ComfyUI_windows_portable_nvidia.7z", "browser_download_url": "https://github.com/Comfy-Org/ComfyUI/releases/download/v0.3.99/ComfyUI_windows_portable_nvidia.7z", "size": 30 },
                { "name": "evil.7z", "browser_download_url": "https://evil.example/ComfyUI_windows_portable_nvidia.7z", "size": 40 }
            ]
        });
        let (tag, assets_40) = parse_comfy_release_assets(&release, Some("NVIDIA GeForce RTX 4060"));
        assert_eq!(tag.as_deref(), Some("v0.3.99"));
        assert_eq!(assets_40.len(), 2);
        assert_eq!(assets_40[0].name, "ComfyUI_windows_portable_nvidia.7z");
        assert!(assets_40[0].recommended);

        let (_, assets_50) = parse_comfy_release_assets(&release, Some("NVIDIA GeForce RTX 5080"));
        assert_eq!(assets_50[0].name, "ComfyUI_windows_portable_nvidia_cu128.7z");
        assert!(assets_50[0].recommended);
    }

    #[test]
    fn mirror_prefix_requires_https_without_credentials() {
        assert!(validate_mirror_prefix(Some("http://insecure.example/")).is_err());
        assert!(validate_mirror_prefix(Some("https://user:pass@m.example/")).is_err());
        let ok = validate_mirror_prefix(Some("https://gh-proxy.example")).unwrap().unwrap();
        assert_eq!(
            apply_github_mirror("https://github.com/a/b.7z", Some(&ok)),
            "https://gh-proxy.example/https://github.com/a/b.7z"
        );
    }
}
