use crate::context::CoreContext;
use crate::network::HttpClientFactory;
use crate::settings::{Settings, UpdateSettings};
use chrono::{SecondsFormat, Utc};
use futures_util::StreamExt;
use reqwest::header::{ACCEPT, LOCATION, USER_AGENT};
use reqwest::StatusCode;
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use url::Url;

pub const RELEASES_LATEST_API: &str =
    "https://api.github.com/repos/hy342736/Ekaki/releases/latest";
pub const RELEASES_PAGE_URL: &str = "https://github.com/hy342736/Ekaki/releases";

const MAX_REDIRECTS: usize = 5;
const MAX_INSTALLER_BYTES: u64 = 1024 * 1024 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

static ACTIVE_DOWNLOAD: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

struct DownloadGuard(Arc<AtomicBool>);

impl DownloadGuard {
    fn acquire() -> Result<Self, String> {
        let mut slot = ACTIVE_DOWNLOAD
            .lock()
            .map_err(|_| "无法获取更新下载锁")?;
        if slot.is_some() {
            return Err("已有更新正在下载中，请稍候或先取消当前下载".into());
        }
        let flag = Arc::new(AtomicBool::new(false));
        *slot = Some(flag.clone());
        Ok(Self(flag))
    }

    fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

impl Drop for DownloadGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = ACTIVE_DOWNLOAD.lock() {
            if slot
                .as_ref()
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.0))
            {
                *slot = None;
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct UpdateReleaseInfo {
    pub version: String,
    pub tag: String,
    pub name: String,
    pub notes: String,
    pub published_at: Option<String>,
    pub release_url: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<u64>,
    pub sha256: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateCheckStatus {
    UpdateAvailable,
    UpToDate,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub status: UpdateCheckStatus,
    pub update_available: bool,
    pub dismissed: bool,
    pub checked_at: String,
    pub release: Option<UpdateReleaseInfo>,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct UpdateDownloadProgressEvent {
    pub version: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct UpdateDownloadResult {
    pub version: String,
    pub file_path: String,
    pub file_size: u64,
    pub sha256: String,
    pub verified: bool,
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn emit_progress(ctx: &CoreContext, event: &UpdateDownloadProgressEvent) {
    let _ = ctx
        .events
        .send(json!({ "event": "updater:progress", "payload": event }).to_string());
}

pub fn normalize_version(raw: &str) -> Option<Version> {
    let trimmed = raw.trim();
    let without_prefix = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    Version::parse(without_prefix).ok()
}

fn normalize_sha256(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(value) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let hex = value
        .strip_prefix("sha256:")
        .or_else(|| value.strip_prefix("SHA256:"))
        .unwrap_or(value)
        .trim();
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("安装包 SHA-256 校验值格式无效".into());
    }
    Ok(Some(hex.to_ascii_lowercase()))
}

pub fn is_trusted_release_host(url: &Url) -> bool {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    host == "github.com" || host == "api.github.com" || host.ends_with(".githubusercontent.com")
}

fn is_allowed_download_url(url: &Url) -> bool {
    if is_trusted_release_host(url) {
        return true;
    }
    #[cfg(test)]
    {
        if url.scheme() == "http" && url.username().is_empty() && url.password().is_none() {
            return crate::network::is_loopback(url);
        }
    }
    false
}

fn extract_asset_sha256(asset: &Value) -> Option<String> {
    let digest = asset.get("digest")?.as_str()?.trim();
    let hex = digest
        .strip_prefix("sha256:")
        .or_else(|| digest.strip_prefix("SHA256:"))?;
    if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(hex.to_ascii_lowercase())
    } else {
        None
    }
}

pub fn select_windows_installer_asset(
    assets: &[Value],
) -> Option<(String, String, Option<u64>, Option<String>)> {
    let mut fallback: Option<(String, String, Option<u64>, Option<String>)> = None;

    for asset in assets {
        let Some(name) = asset.get("name").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".exe") {
            continue;
        }
        let Some(url) = asset
            .get("browser_download_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let size = asset.get("size").and_then(Value::as_u64);
        let sha256 = extract_asset_sha256(asset);
        let candidate = (name.to_owned(), url.to_owned(), size, sha256);
        if lower.contains("setup") {
            return Some(candidate);
        }
        if fallback.is_none() {
            fallback = Some(candidate);
        }
    }

    fallback
}

fn format_sha256_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

async fn sha256_file(path: &Path) -> Result<(String, u64), String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("读取已下载安装包失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取已下载安装包失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }
    Ok((format_sha256_hex(&hasher.finalize()), total))
}

fn updates_dir() -> PathBuf {
    std::env::temp_dir().join("ekaki-updates")
}

pub fn get_update_settings(ctx: CoreContext) -> Result<UpdateSettings, String> {
    Settings::read(&ctx).map(|s| s.updates)
}

pub fn save_update_settings(
    ctx: CoreContext,
    mut next: UpdateSettings,
) -> Result<UpdateSettings, String> {
    next.dismissed_version = next
        .dismissed_version
        .as_deref()
        .and_then(normalize_version)
        .map(|v| v.to_string());
    Settings::update(&ctx, |doc| {
        doc.updates = next;
    })
    .map(|doc| doc.updates)
}

pub fn dismiss_update_version(
    ctx: CoreContext,
    version: Option<String>,
) -> Result<UpdateSettings, String> {
    let normalized = version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| {
            normalize_version(raw)
                .map(|v| v.to_string())
                .ok_or_else(|| format!("无效的版本号：{raw}"))
        })
        .transpose()?;
    Settings::update(&ctx, |doc| {
        doc.updates.dismissed_version = normalized;
    })
    .map(|doc| doc.updates)
}

pub fn cancel_update_download() -> bool {
    let Ok(slot) = ACTIVE_DOWNLOAD.lock() else {
        return false;
    };
    if let Some(flag) = slot.as_ref() {
        flag.store(true, Ordering::Relaxed);
        true
    } else {
        false
    }
}

pub async fn check_for_updates(
    ctx: CoreContext,
    current_version: String,
) -> Result<UpdateCheckResult, String> {
    let api_url = Url::parse(RELEASES_LATEST_API).expect("fixed GitHub releases API URL");
    check_for_updates_from(&ctx, &current_version, api_url).await
}

pub(crate) async fn check_for_updates_from(
    ctx: &CoreContext,
    current_version: &str,
    api_url: Url,
) -> Result<UpdateCheckResult, String> {
    let checked_at = now_rfc3339();
    let Some(current) = normalize_version(current_version) else {
        return Ok(UpdateCheckResult {
            current_version: current_version.trim().to_owned(),
            status: UpdateCheckStatus::Error,
            update_available: false,
            dismissed: false,
            checked_at,
            release: None,
            message: format!("无法解析当前版本号：{current_version}"),
        });
    };
    let current_text = current.to_string();

    let error_result = |message: String| UpdateCheckResult {
        current_version: current_text.clone(),
        status: UpdateCheckStatus::Error,
        update_available: false,
        dismissed: false,
        checked_at: checked_at.clone(),
        release: None,
        message,
    };

    let client = match HttpClientFactory::from_settings(ctx, &api_url) {
        Ok(client) => client,
        Err(err) => return Ok(error_result(err)),
    };

    let request = client
        .get(api_url)
        .header(USER_AGENT, format!("Ekaki/{current_text}"))
        .header(ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send();

    let response = match tokio::time::timeout(Duration::from_secs(15), request).await {
        Ok(Ok(resp)) => resp,
        Ok(Err(_)) => {
            return Ok(error_result(
                "无法连接 GitHub 检查更新，请检查网络或设置中的代理配置".into(),
            ));
        }
        Err(_) => {
            return Ok(error_result("检查更新超时，请稍后重试或检查代理设置".into()));
        }
    };

    let status = response.status();
    if status == StatusCode::NOT_FOUND {
        return Ok(error_result(
            "暂未检测到公开版本发布（仓库尚未公开或尚未发布正式 Release）".into(),
        ));
    }
    if status == StatusCode::FORBIDDEN || status == StatusCode::TOO_MANY_REQUESTS {
        return check_for_update_via_redirect(ctx, &current, &current_text, &checked_at).await;
    }
    if !status.is_success() {
        return Ok(error_result(format!(
            "检查更新失败（GitHub 返回 HTTP {}）",
            status.as_u16()
        )));
    }

    let payload: Value = match response.json().await {
        Ok(val) => val,
        Err(_) => return Ok(error_result("GitHub 返回的版本信息格式无效".into())),
    };

    let settings = Settings::update(ctx, |doc| {
        doc.updates.last_checked_at = Some(checked_at.clone());
    })?
    .updates;

    if payload.get("draft").and_then(Value::as_bool).unwrap_or(false)
        || payload
            .get("prerelease")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        return Ok(UpdateCheckResult {
            current_version: current_text,
            status: UpdateCheckStatus::UpToDate,
            update_available: false,
            dismissed: false,
            checked_at,
            release: None,
            message: "当前没有可用的正式版本更新".into(),
        });
    }

    let tag = payload
        .get("tag_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let Some(latest) = normalize_version(tag) else {
        return Ok(error_result("最新发布版本标签格式无效".into()));
    };

    let latest_text = latest.to_string();
    let assets = payload
        .get("assets")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let (asset_name, asset_url, asset_size, sha256) =
        match select_windows_installer_asset(assets) {
            Some((n, u, s, h)) => (Some(n), Some(u), s, h),
            None => (None, None, None, None),
        };
    let release_url = payload
        .get("html_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(RELEASES_PAGE_URL)
        .to_owned();
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Ekaki v{latest_text}"));
    let notes = payload
        .get("body")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    let published_at = payload
        .get("published_at")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let release = UpdateReleaseInfo {
        version: latest_text.clone(),
        tag: tag.to_owned(),
        name,
        notes,
        published_at,
        release_url,
        asset_name,
        asset_url,
        asset_size,
        sha256,
    };

    let update_available = latest > current;
    let dismissed = settings.dismissed_version.as_deref() == Some(latest_text.as_str());
    let message = if update_available {
        format!("发现新版本 v{latest_text}（当前 v{current_text}）")
    } else {
        format!("当前已是最新版本（v{current_text}）")
    };

    Ok(UpdateCheckResult {
        current_version: current_text,
        status: if update_available {
            UpdateCheckStatus::UpdateAvailable
        } else {
            UpdateCheckStatus::UpToDate
        },
        update_available,
        dismissed,
        checked_at,
        release: Some(release),
        message,
    })
}

fn extract_tag_from_location(location: &str) -> Option<String> {
    let tag = location
        .trim()
        .trim_end_matches('/')
        .rsplit('/')
        .next()?;
    if tag.is_empty() || tag == "latest" {
        return None;
    }
    Some(tag.to_owned())
}

struct ParsedLatestYml {
    version: String,
    file_name: Option<String>,
    size: Option<u64>,
}

fn parse_latest_yml(raw: &str) -> Option<ParsedLatestYml> {
    let mut version: Option<String> = None;
    let mut path: Option<String> = None;
    let mut file_url: Option<String> = None;
    let mut size: Option<u64> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        let unquote = |v: &str| v.trim().trim_matches(['\'', '"']).to_owned();
        if let Some(rest) = trimmed.strip_prefix("version:") {
            let val = unquote(rest);
            if !val.is_empty() {
                version = Some(val);
            }
        } else if let Some(rest) = trimmed.strip_prefix("path:") {
            let val = unquote(rest);
            if !val.is_empty() {
                path = Some(val);
            }
        } else if let Some(rest) = trimmed.strip_prefix("- url:") {
            let val = unquote(rest);
            if !val.is_empty() {
                file_url = Some(val);
            }
        } else if let Some(rest) = trimmed.strip_prefix("size:") {
            if size.is_none() {
                size = rest.trim().parse::<u64>().ok();
            }
        }
    }
    Some(ParsedLatestYml {
        version: version?,
        file_name: path.or(file_url),
        size,
    })
}

async fn get_following_trusted_redirects(
    ctx: &CoreContext,
    initial: Url,
    user_agent: &str,
) -> Result<reqwest::Response, String> {
    let mut current = initial;
    for hop in 0..=MAX_REDIRECTS {
        if !is_trusted_release_host(&current) {
            return Err("拒绝跳转到非官方更新地址".into());
        }
        let client = HttpClientFactory::from_settings(ctx, &current)?;
        let resp = tokio::time::timeout(
            Duration::from_secs(15),
            client.get(current.clone()).header(USER_AGENT, user_agent).send(),
        )
        .await
        .map_err(|_| "检查更新超时，请稍后重试或检查代理设置".to_owned())?
        .map_err(|_| "无法连接 GitHub Releases，请检查网络或代理设置".to_owned())?;
        let status = resp.status();
        if status.is_redirection() {
            if hop == MAX_REDIRECTS {
                return Err("检查更新跳转次数过多".into());
            }
            let loc = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("更新跳转缺少目标地址")?;
            current = current.join(loc).map_err(|_| "更新跳转地址无效".to_owned())?;
            continue;
        }
        return Ok(resp);
    }
    Err("检查更新跳转次数过多".into())
}

async fn check_for_update_via_redirect(
    ctx: &CoreContext,
    current: &Version,
    current_text: &str,
    checked_at: &str,
) -> Result<UpdateCheckResult, String> {
    let error_result = |message: String| UpdateCheckResult {
        current_version: current_text.to_owned(),
        status: UpdateCheckStatus::Error,
        update_available: false,
        dismissed: false,
        checked_at: checked_at.to_owned(),
        release: None,
        message,
    };
    let latest_page = match Url::parse(&format!("{RELEASES_PAGE_URL}/latest")) {
        Ok(url) => url,
        Err(_) => return Ok(error_result("更新地址配置无效".into())),
    };
    let client = match HttpClientFactory::from_settings(ctx, &latest_page) {
        Ok(c) => c,
        Err(err) => return Ok(error_result(err)),
    };
    let ua = format!("Ekaki/{current_text}");
    let head = tokio::time::timeout(
        Duration::from_secs(15),
        client.get(latest_page).header(USER_AGENT, &ua).send(),
    )
    .await;
    let resp = match head {
        Ok(Ok(r)) => r,
        _ => {
            return Ok(error_result(
                "GitHub API 限流且无法访问 Releases 页面，请稍后再试或切换代理节点".into(),
            ));
        }
    };
    let Some(tag) = resp
        .headers()
        .get(LOCATION)
        .and_then(|v| v.to_str().ok())
        .and_then(extract_tag_from_location)
    else {
        return Ok(error_result(
            "GitHub API 请求受限且未能从 Releases 解析最新版本，请稍后再试".into(),
        ));
    };
    let Some(latest) = normalize_version(&tag) else {
        return Ok(error_result("最新发布版本标签格式无效".into()));
    };
    let latest_text = latest.to_string();

    let mut asset_name = Some(format!("Ekaki-Setup-{latest_text}.exe"));
    let mut asset_url = Some(format!(
        "{RELEASES_PAGE_URL}/download/{tag}/Ekaki-Setup-{latest_text}.exe"
    ));
    let mut asset_size = None;
    let yml_url_raw = format!("{RELEASES_PAGE_URL}/download/{tag}/latest.yml");
    if let Ok(yml_url) = Url::parse(&yml_url_raw) {
        if let Ok(yml_resp) = get_following_trusted_redirects(ctx, yml_url, &ua).await {
            if yml_resp.status().is_success() {
                if let Ok(text) = yml_resp.text().await {
                    if let Some(parsed) = parse_latest_yml(&text) {
                        if normalize_version(&parsed.version).as_ref() == Some(&latest) {
                            if let Some(file) = parsed.file_name {
                                if file.ends_with(".exe") {
                                    asset_name = Some(file.clone());
                                    asset_url = Some(format!(
                                        "{RELEASES_PAGE_URL}/download/{tag}/{file}"
                                    ));
                                }
                            }
                            asset_size = parsed.size;
                        }
                    }
                }
            }
        }
    }

    let settings = Settings::update(ctx, |doc| {
        doc.updates.last_checked_at = Some(checked_at.to_owned());
    })?
    .updates;

    let update_available = &latest > current;
    let dismissed = settings.dismissed_version.as_deref() == Some(latest_text.as_str());
    let message = if update_available {
        format!("发现新版本 v{latest_text}（当前 v{current_text}）")
    } else {
        format!("当前已是最新版本（v{current_text}）")
    };
    let release = UpdateReleaseInfo {
        version: latest_text.clone(),
        tag: tag.clone(),
        name: format!("Ekaki v{latest_text}"),
        notes: "已自动绕过 GitHub API 限流，可直接下载官方安装包；完整更新说明请点击「GitHub Releases」查看。".into(),
        published_at: None,
        release_url: format!("{RELEASES_PAGE_URL}/tag/{tag}"),
        asset_name,
        asset_url,
        asset_size,
        sha256: None,
    };
    Ok(UpdateCheckResult {
        current_version: current_text.to_owned(),
        status: if update_available {
            UpdateCheckStatus::UpdateAvailable
        } else {
            UpdateCheckStatus::UpToDate
        },
        update_available,
        dismissed,
        checked_at: checked_at.to_owned(),
        release: Some(release),
        message,
    })
}

pub async fn download_update(
    ctx: CoreContext,
    version: String,
    asset_url: String,
    _asset_name: Option<String>,
    expected_sha256: Option<String>,
) -> Result<UpdateDownloadResult, String> {
    download_update_from(
        &ctx,
        &version,
        &asset_url,
        expected_sha256.as_deref(),
        &updates_dir(),
    )
    .await
}

pub(crate) async fn download_update_from(
    ctx: &CoreContext,
    version: &str,
    asset_url: &str,
    expected_sha256: Option<&str>,
    target_dir: &Path,
) -> Result<UpdateDownloadResult, String> {
    let parsed_version =
        normalize_version(version).ok_or_else(|| format!("无效的目标版本号：{version}"))?;
    let normalized_version = parsed_version.to_string();
    let expected = normalize_sha256(expected_sha256)?;
    let mut current_url =
        Url::parse(asset_url.trim()).map_err(|_| "无效的安装包下载地址".to_owned())?;
    if !is_allowed_download_url(&current_url) {
        return Err("拒绝从不受信任的来源下载安装包".into());
    }

    let guard = DownloadGuard::acquire()?;

    tokio::fs::create_dir_all(target_dir)
        .await
        .map_err(|e| format!("创建更新临时目录失败：{e}"))?;

    let dest_path = target_dir.join(format!("Ekaki-Setup-{normalized_version}.exe"));
    let part_path = target_dir.join(format!("Ekaki-Setup-{normalized_version}.exe.part"));

    if let Some(expected_hash) = expected.as_deref() {
        if dest_path.is_file() {
            if let Ok((existing_hash, file_size)) = sha256_file(&dest_path).await {
                if existing_hash.eq_ignore_ascii_case(expected_hash) {
                    emit_progress(
                        ctx,
                        &UpdateDownloadProgressEvent {
                            version: normalized_version.clone(),
                            downloaded_bytes: file_size,
                            total_bytes: Some(file_size),
                            percent: Some(100),
                        },
                    );
                    return Ok(UpdateDownloadResult {
                        version: normalized_version,
                        file_path: dest_path.to_string_lossy().into_owned(),
                        file_size,
                        sha256: existing_hash,
                        verified: true,
                    });
                }
            }
        }
    }

    if guard.is_cancelled() {
        return Err("已取消更新下载".into());
    }

    let response = {
        let mut hops = 0usize;
        loop {
            if guard.is_cancelled() {
                return Err("已取消更新下载".into());
            }
            let client = HttpClientFactory::from_settings(ctx, &current_url)?;
            let resp = client
                .get(current_url.clone())
                .header(USER_AGENT, format!("Ekaki/{normalized_version}"))
                .header(ACCEPT, "application/octet-stream")
                .send()
                .await
                .map_err(|_| "下载更新失败，请检查网络或设置中的代理配置".to_owned())?;

            let status = resp.status();
            if matches!(
                status,
                StatusCode::MOVED_PERMANENTLY
                    | StatusCode::FOUND
                    | StatusCode::SEE_OTHER
                    | StatusCode::TEMPORARY_REDIRECT
                    | StatusCode::PERMANENT_REDIRECT
            ) {
                if hops >= MAX_REDIRECTS {
                    return Err("安装包下载跳转次数过多".into());
                }
                let loc = resp
                    .headers()
                    .get(LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| "安装包下载跳转缺少目标地址".to_owned())?;
                let next_url = current_url
                    .join(loc)
                    .map_err(|_| "安装包下载跳转地址无效".to_owned())?;
                if !is_allowed_download_url(&next_url) {
                    return Err("拒绝跳转到不受信任的下载地址".into());
                }
                current_url = next_url;
                hops += 1;
                continue;
            }

            if !status.is_success() {
                return Err(format!("下载安装包失败（HTTP {}）", status.as_u16()));
            }
            break resp;
        }
    };

    let total_bytes = response.content_length();
    if total_bytes.is_some_and(|n| n > MAX_INSTALLER_BYTES) {
        return Err("安装包体积超出安全限制".into());
    }

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("无法创建临时下载文件：{e}"))?;

    let mut stream = response.bytes_stream();
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();
    let mut last_percent: Option<u8> = None;

    let download_result: Result<(), String> = async {
        while let Some(item) = stream.next().await {
            if guard.is_cancelled() {
                return Err("已取消更新下载".into());
            }
            let chunk =
                item.map_err(|_| "下载连接中断，请检查网络后重试".to_owned())?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > MAX_INSTALLER_BYTES {
                return Err("安装包体积超出安全限制".into());
            }
            hasher.update(&chunk);
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("写入更新文件失败：{e}"))?;

            let percent = total_bytes
                .filter(|&total| total > 0)
                .map(|total| ((downloaded.saturating_mul(100)) / total).min(100) as u8);
            let jumped = percent.is_some_and(|p| last_percent.is_none_or(|prev| p > prev));
            if jumped || last_emit.elapsed() >= PROGRESS_INTERVAL {
                emit_progress(
                    ctx,
                    &UpdateDownloadProgressEvent {
                        version: normalized_version.clone(),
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
            .map_err(|e| format!("刷新更新文件失败：{e}"))?;
        Ok(())
    }
    .await;

    drop(file);
    if let Err(err) = download_result {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(err);
    }

    let actual_sha256 = format_sha256_hex(&hasher.finalize());
    if let Some(expected_hash) = expected.as_deref() {
        if !expected_hash.eq_ignore_ascii_case(&actual_sha256) {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err("安装包 SHA-256 校验失败，已终止更新以保护系统安全".into());
        }
    }

    if dest_path.exists() {
        tokio::fs::remove_file(&dest_path)
            .await
            .map_err(|e| format!("无法替换旧安装包缓存：{e}"))?;
    }
    tokio::fs::rename(&part_path, &dest_path)
        .await
        .map_err(|e| format!("无法完成安装包落盘：{e}"))?;

    emit_progress(
        ctx,
        &UpdateDownloadProgressEvent {
            version: normalized_version.clone(),
            downloaded_bytes: downloaded,
            total_bytes: total_bytes.or(Some(downloaded)),
            percent: Some(100),
        },
    );

    Ok(UpdateDownloadResult {
        version: normalized_version,
        file_path: dest_path.to_string_lossy().into_owned(),
        file_size: downloaded,
        sha256: actual_sha256,
        verified: expected.is_some(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn test_ctx() -> (CoreContext, tempfile::TempDir) {
        let root = tempfile::tempdir().unwrap();
        let ctx = CoreContext::new(
            root.path().join("data"),
            root.path().join("config"),
            root.path().join("logs"),
        );
        (ctx, root)
    }

    async fn spawn_http_once(responses: Vec<(String, Vec<u8>)>) -> (Url, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            for (head, body) in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let header = format!(
                    "{head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(header.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
            }
        });
        (Url::parse(&format!("http://{addr}")).unwrap(), handle)
    }

    #[test]
    fn normalizes_and_compares_semver_versions() {
        let v010 = normalize_version("0.1.0").unwrap();
        let v010_prefix = normalize_version("v0.1.0").unwrap();
        let v011 = normalize_version("V0.1.1").unwrap();
        let v020 = normalize_version(" 0.2.0 ").unwrap();
        assert_eq!(v010, v010_prefix);
        assert!(v010 < v011);
        assert!(v011 < v020);
        assert!(normalize_version("not-a-version").is_none());
    }

    #[test]
    fn selects_windows_setup_installer_and_extracts_sha256() {
        let digest = "a".repeat(64);
        let assets = vec![
            json!({
                "name": "latest.yml",
                "browser_download_url": "https://github.com/hy342736/Ekaki/releases/download/v0.2.0/latest.yml"
            }),
            json!({
                "name": "Ekaki-Setup-0.2.0.exe.blockmap",
                "browser_download_url": "https://github.com/hy342736/Ekaki/releases/download/v0.2.0/Ekaki-Setup-0.2.0.exe.blockmap"
            }),
            json!({
                "name": "Ekaki-Helper.exe",
                "browser_download_url": "https://github.com/hy342736/Ekaki/releases/download/v0.2.0/Ekaki-Helper.exe"
            }),
            json!({
                "name": "Ekaki-Setup-0.2.0.exe",
                "browser_download_url": "https://github.com/hy342736/Ekaki/releases/download/v0.2.0/Ekaki-Setup-0.2.0.exe",
                "size": 123456,
                "digest": format!("sha256:{digest}")
            }),
        ];
        let picked = select_windows_installer_asset(&assets).unwrap();
        assert_eq!(picked.0, "Ekaki-Setup-0.2.0.exe");
        assert_eq!(picked.2, Some(123456));
        assert_eq!(picked.3.as_deref(), Some(digest.as_str()));

        let dotted = vec![json!({
            "name": "Ekaki.Setup.0.1.0.exe",
            "browser_download_url": "https://github.com/hy342736/Ekaki/releases/download/v0.1.0/Ekaki.Setup.0.1.0.exe",
            "size": 42
        })];
        assert_eq!(
            select_windows_installer_asset(&dotted).unwrap().0,
            "Ekaki.Setup.0.1.0.exe"
        );
    }

    #[test]
    fn validates_trusted_github_release_hosts() {
        for ok in [
            "https://github.com/hy342736/Ekaki/releases/latest",
            "https://api.github.com/repos/hy342736/Ekaki/releases/latest",
            "https://objects.githubusercontent.com/some/path.exe",
            "https://release-assets.githubusercontent.com/asset.exe",
        ] {
            assert!(is_trusted_release_host(&Url::parse(ok).unwrap()), "{ok}");
        }
        for bad in [
            "http://github.com/hy342736/Ekaki",
            "https://user:pass@github.com/hy342736/Ekaki",
            "https://evilgithubusercontent.com/asset.exe",
            "https://example.com/Ekaki-Setup.exe",
        ] {
            assert!(!is_trusted_release_host(&Url::parse(bad).unwrap()), "{bad}");
        }
    }

    #[tokio::test]
    async fn check_for_updates_handles_available_dismissed_uptodate_and_404() {
        let (ctx, _root) = test_ctx();
        let release_json = serde_json::to_vec(&json!({
            "tag_name": "v0.2.0",
            "name": "Ekaki v0.2.0",
            "body": "## 更新内容\n- 新增自动更新",
            "published_at": "2026-12-24T10:00:00Z",
            "html_url": "https://github.com/hy342736/Ekaki/releases/tag/v0.2.0",
            "draft": false,
            "prerelease": false,
            "assets": [{
                "name": "Ekaki-Setup-0.2.0.exe",
                "browser_download_url": "https://github.com/hy342736/Ekaki/releases/download/v0.2.0/Ekaki-Setup-0.2.0.exe",
                "size": 1024
            }]
        }))
        .unwrap();

        let (base, handle) = spawn_http_once(vec![
            ("HTTP/1.1 200 OK\r\nContent-Type: application/json".into(), release_json.clone()),
            ("HTTP/1.1 200 OK\r\nContent-Type: application/json".into(), release_json.clone()),
            ("HTTP/1.1 200 OK\r\nContent-Type: application/json".into(), release_json),
            ("HTTP/1.1 404 Not Found\r\nContent-Type: application/json".into(), b"{}".to_vec()),
        ])
        .await;

        let avail = check_for_updates_from(&ctx, "0.1.0", base.clone()).await.unwrap();
        assert_eq!(avail.status, UpdateCheckStatus::UpdateAvailable);
        assert!(avail.update_available);
        assert!(!avail.dismissed);
        assert_eq!(avail.release.as_ref().unwrap().version, "0.2.0");

        let dismissed_settings = dismiss_update_version(ctx.clone(), Some("v0.2.0".into())).unwrap();
        assert_eq!(dismissed_settings.dismissed_version.as_deref(), Some("0.2.0"));

        let suppressed = check_for_updates_from(&ctx, "0.1.0", base.clone()).await.unwrap();
        assert!(suppressed.update_available);
        assert!(suppressed.dismissed);

        let up_to_date = check_for_updates_from(&ctx, "0.2.0", base.clone()).await.unwrap();
        assert_eq!(up_to_date.status, UpdateCheckStatus::UpToDate);
        assert!(!up_to_date.update_available);

        let missing = check_for_updates_from(&ctx, "0.1.0", base).await.unwrap();
        assert_eq!(missing.status, UpdateCheckStatus::Error);
        assert!(missing.message.contains("公开版本"));

        handle.await.unwrap();
    }

    #[tokio::test]
    async fn download_update_follows_redirect_verifies_sha256_reuses_cache_and_rejects_mismatch() {
        let (ctx, root) = test_ctx();
        let target_dir = root.path().join("updates");
        let payload = b"fake-nsis-installer-payload-bytes".to_vec();
        let good_sha = format_sha256_hex(&Sha256::digest(&payload));
        let bad_sha = "0".repeat(64);

        let (base, handle) = spawn_http_once(vec![
            (
                "HTTP/1.1 302 Found\r\nLocation: /assets/Ekaki-Setup-0.2.0.exe".into(),
                Vec::new(),
            ),
            (
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream".into(),
                payload.clone(),
            ),
            (
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream".into(),
                payload.clone(),
            ),
        ])
        .await;

        let url = format!("{base}download/Ekaki-Setup-0.2.0.exe");
        let first = download_update_from(&ctx, "0.2.0", &url, Some(&good_sha), &target_dir)
            .await
            .unwrap();
        assert!(first.verified);
        assert_eq!(first.sha256, good_sha);
        assert_eq!(first.file_size, payload.len() as u64);
        assert!(Path::new(&first.file_path).is_file());

        // Second call with matching SHA-256 reuses verified file without hitting HTTP server.
        let cached = download_update_from(&ctx, "0.2.0", &url, Some(&good_sha), &target_dir)
            .await
            .unwrap();
        assert_eq!(cached.file_path, first.file_path);
        assert!(cached.verified);

        // Mismatched SHA-256 hits HTTP, rejects file, and cleans up .part.
        let err = download_update_from(&ctx, "0.3.0", &url, Some(&bad_sha), &target_dir)
            .await
            .unwrap_err();
        assert!(err.contains("SHA-256"));
        assert!(!target_dir.join("Ekaki-Setup-0.3.0.exe.part").exists());
        assert!(!target_dir.join("Ekaki-Setup-0.3.0.exe").exists());

        handle.await.unwrap();
    }

    #[test]
    fn parses_latest_yml_and_extracts_redirect_tag() {
        assert_eq!(
            extract_tag_from_location("https://github.com/hy342736/Ekaki/releases/tag/v0.1.3"),
            Some("v0.1.3".into())
        );
        assert_eq!(
            extract_tag_from_location("https://github.com/hy342736/Ekaki/releases/latest"),
            None
        );
        let yml = "version: 0.1.3\nfiles:\n  - url: Ekaki-Setup-0.1.3.exe\n    sha512: abc\n    size: 135938124\npath: Ekaki-Setup-0.1.3.exe\n";
        let parsed = parse_latest_yml(yml).unwrap();
        assert_eq!(parsed.version, "0.1.3");
        assert_eq!(parsed.file_name.as_deref(), Some("Ekaki-Setup-0.1.3.exe"));
        assert_eq!(parsed.size, Some(135938124));
    }
}
