use crate::comfy::workflow::LoraCategory as Category;
use crate::context::CoreContext;
use crate::network::{is_loopback, HttpClientFactory};
use chrono::{SecondsFormat, Utc};
use futures_util::StreamExt;
use reqwest::header::{AUTHORIZATION, CONTENT_RANGE, CONTENT_TYPE, LOCATION, RANGE, USER_AGENT};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;
use url::Url;

const MAX_REDIRECTS: usize = 8;
const MAX_DOWNLOAD_BYTES: u64 = 40 * 1024 * 1024 * 1024;
const MIN_FREE_SPACE_BUFFER: u64 = 64 * 1024 * 1024;
const COMFY_RECOMMENDED_FREE_BYTES: u64 = 25 * 1024 * 1024 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);
const USER_AGENT_VALUE: &str = "Ekaki/0.1.2";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadSource {
    Civitai,
    Huggingface,
    Modelscope,
    Github,
    Direct,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DownloadStatus {
    Queued,
    Downloading,
    Paused,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DownloadPostAction {
    SaveCivitaiLoraProfile {
        endpoint: String,
        model_root: String,
        base_model: String,
        category: Category,
        #[serde(default)]
        trigger_words: Vec<String>,
        #[serde(default)]
        description: String,
        #[serde(default)]
        version_description: String,
        #[serde(default)]
        version_name: String,
        model_id: u64,
        version_id: u64,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DownloadTask {
    pub id: String,
    pub title: String,
    pub source: DownloadSource,
    pub url: String,
    pub dest_dir: String,
    pub file_name: String,
    pub part_path: String,
    pub saved_path: Option<String>,
    pub target_folder: String,
    pub expected_sha256: Option<String>,
    pub total_bytes: Option<u64>,
    pub downloaded_bytes: u64,
    pub speed_bps: Option<u64>,
    pub percent: Option<u8>,
    pub status: DownloadStatus,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub validate_safetensors: bool,
    #[serde(default)]
    pub post_action: Option<DownloadPostAction>,
    #[serde(default)]
    pub profile_saved: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EnqueueDownloadSpec {
    pub title: String,
    pub source: DownloadSource,
    pub url: String,
    pub dest_dir: String,
    pub file_name: String,
    pub target_folder: String,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    pub validate_safetensors: bool,
    #[serde(default)]
    pub post_action: Option<DownloadPostAction>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DiskSpaceInfo {
    pub path: String,
    pub available_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub sufficient_for_comfy: bool,
    pub warnings: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CancelMode {
    Pause,
    Cancel { delete_part: bool },
}

struct TaskControl {
    flag: Arc<AtomicBool>,
    mode: Mutex<CancelMode>,
}

impl TaskControl {
    fn new() -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            mode: Mutex::new(CancelMode::Pause),
        }
    }

    fn request(&self, mode: CancelMode) {
        if let Ok(mut guard) = self.mode.lock() {
            *guard = mode;
        }
        self.flag.store(true, Ordering::Relaxed);
    }

    fn requested_mode(&self) -> Option<CancelMode> {
        if !self.flag.load(Ordering::Relaxed) {
            return None;
        }
        self.mode.lock().ok().map(|guard| *guard)
    }
}

pub struct DownloadManager {
    store_path: PathBuf,
    tasks: Mutex<Vec<DownloadTask>>,
    controls: Mutex<HashMap<String, Arc<TaskControl>>>,
    worker_started: AtomicBool,
    notify: Notify,
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn downloads_file(data_dir: &Path) -> PathBuf {
    data_dir.join("downloads.json")
}

fn persist_tasks(path: &Path, tasks: &[DownloadTask]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建下载记录目录：{e}"))?;
    }
    let tmp = path.with_file_name(format!("downloads-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(tasks).map_err(|e| format!("序列化下载记录失败：{e}"))?;
    let result = std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(&tmp, path));
    if let Err(err) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("保存下载记录失败：{err}"));
    }
    Ok(())
}

pub fn sanitize_filename(raw: &str, fallback: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(fallback)
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim_matches([' ', '.']);
    if trimmed.is_empty() || trimmed == ".." || trimmed == "." {
        fallback.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn host_matches(host: &str, domain: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == domain || host.ends_with(&format!(".{domain}"))
}

pub fn is_allowed_download_url(source: DownloadSource, url: &Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    #[cfg(test)]
    if url.scheme() == "http" && is_loopback(url) {
        return true;
    }
    if url.scheme() != "https" || is_loopback(url) {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    match source {
        DownloadSource::Civitai => {
            host_matches(host, "civitai.com")
                || host_matches(host, "cloudflarestorage.com")
                || host_matches(host, "b2cdn.net")
                || host_matches(host, "backblazeb2.com")
                || host_matches(host, "amazonaws.com")
                || host_matches(host, "cloudfront.net")
        }
        DownloadSource::Huggingface => {
            host_matches(host, "huggingface.co")
                || host_matches(host, "hf-mirror.com")
                || host_matches(host, "hf.co")
                || host_matches(host, "cloudflarestorage.com")
                || host_matches(host, "amazonaws.com")
                || host_matches(host, "cloudfront.net")
                || host_matches(host, "cas-bridge.xethub.hf.co")
                || host_matches(host, "xethub.hf.co")
        }
        DownloadSource::Modelscope => {
            host_matches(host, "modelscope.cn")
                || host_matches(host, "aliyuncs.com")
                || host_matches(host, "modelscope.ai")
        }
        DownloadSource::Github => {
            host_matches(host, "github.com")
                || host_matches(host, "githubusercontent.com")
                || host_matches(host, "githubassets.com")
        }
        DownloadSource::Direct => true,
    }
}

fn should_send_token(source: DownloadSource, initial: &Url, current: &Url, hop: usize) -> bool {
    if !current.username().is_empty() || current.password().is_some() {
        return false;
    }
    #[cfg(test)]
    if hop == 0 && is_loopback(current) && initial.host_str() == current.host_str() {
        return true;
    }
    let _ = hop;
    if current.scheme() != "https" {
        return false;
    }
    let (Some(init_host), Some(cur_host)) = (initial.host_str(), current.host_str()) else {
        return false;
    };
    if !init_host.eq_ignore_ascii_case(cur_host) {
        return false;
    }
    match source {
        DownloadSource::Civitai => host_matches(cur_host, "civitai.com"),
        DownloadSource::Huggingface => {
            cur_host.eq_ignore_ascii_case("huggingface.co")
                || cur_host.eq_ignore_ascii_case("hf-mirror.com")
        }
        _ => false,
    }
}

fn source_auth_token(source: DownloadSource) -> Option<String> {
    match source {
        DownloadSource::Civitai => super::civitai::read_civitai_token().ok().flatten(),
        DownloadSource::Huggingface => super::hub::read_hf_token().ok().flatten(),
        _ => None,
    }
}

fn parse_content_range(header: &str) -> Option<(Option<u64>, Option<u64>)> {
    let trimmed = header.trim();
    let rest = trimmed.strip_prefix("bytes ")?;
    let (range_part, total_part) = rest.split_once('/')?;
    let total = if total_part == "*" {
        None
    } else {
        Some(total_part.parse::<u64>().ok()?)
    };
    if range_part == "*" {
        return Some((None, total));
    }
    let (start_str, _end_str) = range_part.split_once('-')?;
    let start = start_str.parse::<u64>().ok()?;
    Some((Some(start), total))
}

fn path_warnings(path: &Path) -> Vec<String> {
    let text = path.to_string_lossy();
    let mut warnings = Vec::new();
    if !text.is_ascii() {
        warnings.push("目录路径包含中文或非 ASCII 字符，部分 ComfyUI 插件可能异常，建议改为纯英文路径（如 D:\\ComfyUI）。".into());
    }
    if text.contains(' ') {
        warnings.push("目录路径包含空格，建议改为无空格路径（如 D:\\ComfyUI）。".into());
    }
    #[cfg(windows)]
    {
        let upper = text.to_ascii_uppercase();
        if upper.starts_with("C:\\") {
            warnings.push("当前位于系统盘 C:\\，模型文件通常较大，建议优先选择空间充裕的数据盘（如 D:\\）。".into());
        }
    }
    warnings
}

fn existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut cur = path.to_path_buf();
    loop {
        if cur.exists() {
            return Some(cur);
        }
        if !cur.pop() {
            return None;
        }
    }
}

pub fn check_disk_space(raw_path: &str) -> DiskSpaceInfo {
    let trimmed = raw_path.trim();
    let path = if trimmed.is_empty() {
        PathBuf::from("D:\\")
    } else {
        PathBuf::from(trimmed)
    };
    let mut warnings = path_warnings(&path);
    let (available_bytes, total_bytes) = query_disk_bytes(&path);
    let sufficient_for_comfy = available_bytes
        .map(|avail| avail >= COMFY_RECOMMENDED_FREE_BYTES)
        .unwrap_or(true);
    if !sufficient_for_comfy {
        if let Some(avail) = available_bytes {
            let gb = avail as f64 / (1024.0 * 1024.0 * 1024.0);
            warnings.push(format!(
                "磁盘剩余空间约 {gb:.1} GB，建议预留至少 25 GB 用于 ComfyUI 与基础模型。"
            ));
        }
    }
    DiskSpaceInfo {
        path: path.to_string_lossy().into_owned(),
        available_bytes,
        total_bytes,
        sufficient_for_comfy,
        warnings,
    }
}

#[cfg(windows)]
fn query_disk_bytes(path: &Path) -> (Option<u64>, Option<u64>) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let Some(anchor) = existing_ancestor(path) else {
        return (None, None);
    };
    let wide: Vec<u16> = anchor.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free_available = 0u64;
    let mut total = 0u64;
    let mut total_free = 0u64;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_available,
            &mut total,
            &mut total_free,
        )
    };
    if ok == 0 {
        (None, None)
    } else {
        (Some(free_available), Some(total))
    }
}

#[cfg(not(windows))]
fn query_disk_bytes(_path: &Path) -> (Option<u64>, Option<u64>) {
    (None, None)
}

fn calc_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    total
        .filter(|&t| t > 0)
        .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8)
}

fn emit_task_event(app: &CoreContext, task: &DownloadTask) {
    let _ = app
        .events
        .send(json!({ "event": "download:progress", "payload": task }).to_string());
}

async fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("无法校验下载文件：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取下载文件进行校验失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

impl DownloadManager {
    pub fn load(data_dir: &Path) -> Self {
        let store_path = downloads_file(data_dir);
        let mut loaded: Vec<DownloadTask> = std::fs::read(&store_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        // Do not silently resume interrupted downloads immediately on startup.
        for task in &mut loaded {
            if matches!(task.status, DownloadStatus::Downloading | DownloadStatus::Queued) {
                task.status = DownloadStatus::Paused;
                task.speed_bps = None;
                task.updated_at = now_rfc3339();
            }
        }
        Self {
            store_path,
            tasks: Mutex::new(loaded),
            controls: Mutex::new(HashMap::new()),
            worker_started: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }

    pub fn list(&self) -> Vec<DownloadTask> {
        self.tasks
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub fn get(&self, id: &str) -> Option<DownloadTask> {
        self.tasks
            .lock()
            .ok()
            .and_then(|guard| guard.iter().find(|t| t.id == id).cloned())
    }

    fn save_locked(&self, tasks: &[DownloadTask]) {
        if let Err(err) = persist_tasks(&self.store_path, tasks) {
            crate::logging::record("WARN", &err);
        }
    }

    fn ensure_worker(self: &Arc<Self>, app: &CoreContext) {
        if self
            .worker_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            let manager = Arc::clone(self);
            let ctx = app.clone();
            tokio::spawn(async move {
                manager.worker_loop(ctx).await;
            });
        }
    }

    pub fn enqueue(
        self: &Arc<Self>,
        app: &CoreContext,
        spec: EnqueueDownloadSpec,
    ) -> Result<DownloadTask, String> {
        let parsed = Url::parse(spec.url.trim()).map_err(|_| "无效的下载地址".to_owned())?;
        if !is_allowed_download_url(spec.source, &parsed) {
            return Err("拒绝从不受信任的下载地址获取文件".into());
        }
        let dest_dir = PathBuf::from(spec.dest_dir.trim());
        if spec.dest_dir.trim().is_empty() {
            return Err("目标保存目录不能为空".into());
        }
        let safe_name = sanitize_filename(&spec.file_name, "model.safetensors");
        let dest_path = dest_dir.join(&safe_name);
        let part_path = dest_dir.join(format!("{safe_name}.part"));

        let existing_bytes = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
        let now = now_rfc3339();

        let task = {
            let mut guard = self.tasks.lock().map_err(|_| "无法锁定下载队列")?;
            if let Some(existing) = guard.iter_mut().find(|t| {
                t.saved_path.as_deref() == Some(dest_path.to_string_lossy().as_ref())
                    && t.status == DownloadStatus::Completed
                    && dest_path.is_file()
            }) {
                return Ok(existing.clone());
            }
            if let Some(existing) = guard.iter_mut().find(|t| {
                t.dest_dir == dest_dir.to_string_lossy()
                    && t.file_name == safe_name
                    && matches!(
                        t.status,
                        DownloadStatus::Queued
                            | DownloadStatus::Downloading
                            | DownloadStatus::Paused
                            | DownloadStatus::Failed
                    )
            }) {
                if matches!(existing.status, DownloadStatus::Paused | DownloadStatus::Failed) {
                    existing.url = spec.url.trim().to_owned();
                    existing.status = DownloadStatus::Queued;
                    existing.error = None;
                    existing.updated_at = now;
                    let snapshot = existing.clone();
                    self.save_locked(&guard);
                    emit_task_event(app, &snapshot);
                    drop(guard);
                    self.ensure_worker(app);
                    self.notify.notify_one();
                    return Ok(snapshot);
                }
                return Ok(existing.clone());
            }

            let id = format!("dl_{}", uuid::Uuid::new_v4().simple());
            let task = DownloadTask {
                id,
                title: if spec.title.trim().is_empty() {
                    safe_name.clone()
                } else {
                    spec.title.trim().to_owned()
                },
                source: spec.source,
                url: spec.url.trim().to_owned(),
                dest_dir: dest_dir.to_string_lossy().into_owned(),
                file_name: safe_name,
                part_path: part_path.to_string_lossy().into_owned(),
                saved_path: None,
                target_folder: spec.target_folder,
                expected_sha256: spec
                    .expected_sha256
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| s.len() == 64),
                total_bytes: spec.total_bytes,
                downloaded_bytes: existing_bytes,
                speed_bps: None,
                percent: calc_percent(existing_bytes, spec.total_bytes),
                status: DownloadStatus::Queued,
                error: None,
                created_at: now.clone(),
                updated_at: now,
                validate_safetensors: spec.validate_safetensors,
                post_action: spec.post_action,
                profile_saved: false,
            };
            guard.insert(0, task.clone());
            self.save_locked(&guard);
            task
        };

        emit_task_event(app, &task);
        self.ensure_worker(app);
        self.notify.notify_one();
        Ok(task)
    }

    pub fn pause(&self, app: &CoreContext, id: &str) -> Result<DownloadTask, String> {
        let ctrl = self
            .controls
            .lock()
            .ok()
            .and_then(|map| map.get(id).cloned());
        if let Some(control) = ctrl {
            control.request(CancelMode::Pause);
        }
        let mut guard = self.tasks.lock().map_err(|_| "无法锁定下载队列")?;
        let task = guard
            .iter_mut()
            .find(|t| t.id == id)
            .ok_or("未找到该下载任务")?;
        if matches!(task.status, DownloadStatus::Queued | DownloadStatus::Downloading) {
            task.status = DownloadStatus::Paused;
            task.speed_bps = None;
            task.updated_at = now_rfc3339();
        }
        let snapshot = task.clone();
        self.save_locked(&guard);
        emit_task_event(app, &snapshot);
        Ok(snapshot)
    }

    pub fn resume(self: &Arc<Self>, app: &CoreContext, id: &str) -> Result<DownloadTask, String> {
        let snapshot = {
            let mut guard = self.tasks.lock().map_err(|_| "无法锁定下载队列")?;
            let task = guard
                .iter_mut()
                .find(|t| t.id == id)
                .ok_or("未找到该下载任务")?;
            if matches!(
                task.status,
                DownloadStatus::Paused | DownloadStatus::Failed | DownloadStatus::Cancelled
            ) {
                task.status = DownloadStatus::Queued;
                task.error = None;
                task.speed_bps = None;
                task.downloaded_bytes = std::fs::metadata(&task.part_path)
                    .map(|m| m.len())
                    .unwrap_or(0);
                task.percent = calc_percent(task.downloaded_bytes, task.total_bytes);
                task.updated_at = now_rfc3339();
            }
            let snapshot = task.clone();
            self.save_locked(&guard);
            snapshot
        };
        emit_task_event(app, &snapshot);
        self.ensure_worker(app);
        self.notify.notify_one();
        Ok(snapshot)
    }

    pub fn cancel(
        &self,
        app: &CoreContext,
        id: &str,
        delete_part: bool,
    ) -> Result<DownloadTask, String> {
        let ctrl = self
            .controls
            .lock()
            .ok()
            .and_then(|map| map.get(id).cloned());
        if let Some(control) = ctrl {
            control.request(CancelMode::Cancel { delete_part });
        }
        let part_to_delete;
        let snapshot = {
            let mut guard = self.tasks.lock().map_err(|_| "无法锁定下载队列")?;
            let task = guard
                .iter_mut()
                .find(|t| t.id == id)
                .ok_or("未找到该下载任务")?;
            part_to_delete = (delete_part && ctrl_is_none(&task.status)).then(|| task.part_path.clone());
            if !matches!(task.status, DownloadStatus::Completed) {
                task.status = DownloadStatus::Cancelled;
                task.speed_bps = None;
                task.error = Some("已取消".into());
                task.updated_at = now_rfc3339();
                if delete_part {
                    task.downloaded_bytes = 0;
                    task.percent = Some(0);
                }
            }
            let snapshot = task.clone();
            self.save_locked(&guard);
            snapshot
        };
        if let Some(path) = part_to_delete {
            let _ = std::fs::remove_file(path);
        }
        emit_task_event(app, &snapshot);
        Ok(snapshot)
    }

    pub fn remove(&self, id: &str, delete_part: bool) -> Result<(), String> {
        let part_to_delete = {
            let mut guard = self.tasks.lock().map_err(|_| "无法锁定下载队列")?;
            let Some(pos) = guard.iter().position(|t| t.id == id) else {
                return Ok(());
            };
            if guard[pos].status == DownloadStatus::Downloading {
                return Err("正在下载中的任务请先暂停或取消".into());
            }
            let removed = guard.remove(pos);
            self.save_locked(&guard);
            delete_part.then_some(removed.part_path)
        };
        if let Some(path) = part_to_delete {
            let _ = std::fs::remove_file(path);
        }
        Ok(())
    }

    pub fn clear_finished(&self) -> Result<usize, String> {
        let mut guard = self.tasks.lock().map_err(|_| "无法锁定下载队列")?;
        let before = guard.len();
        guard.retain(|t| {
            !matches!(
                t.status,
                DownloadStatus::Completed | DownloadStatus::Cancelled
            )
        });
        let removed = before - guard.len();
        self.save_locked(&guard);
        Ok(removed)
    }

    pub fn rewrite_hf_mirror(&self, app: &CoreContext, use_mirror: bool) -> Result<usize, String> {
        let (from_host, to_host) = if use_mirror {
            ("https://huggingface.co/", "https://hf-mirror.com/")
        } else {
            ("https://hf-mirror.com/", "https://huggingface.co/")
        };
        let mut changed = Vec::new();
        {
            let mut guard = self.tasks.lock().map_err(|_| "无法锁定下载队列")?;
            for task in guard.iter_mut() {
                if task.source == DownloadSource::Huggingface
                    && matches!(
                        task.status,
                        DownloadStatus::Queued | DownloadStatus::Paused | DownloadStatus::Failed
                    )
                    && task.url.starts_with(from_host)
                {
                    task.url = format!("{to_host}{}", &task.url[from_host.len()..]);
                    task.updated_at = now_rfc3339();
                    changed.push(task.clone());
                }
            }
            if !changed.is_empty() {
                self.save_locked(&guard);
            }
        }
        for snapshot in &changed {
            emit_task_event(app, snapshot);
        }
        Ok(changed.len())
    }

    pub fn queue_position(&self, id: &str) -> Option<usize> {
        let guard = self.tasks.lock().ok()?;
        let mut pos = 0usize;
        // Worker pops from the back (FIFO relative to insert(0, ...)).
        for task in guard.iter().rev() {
            if matches!(task.status, DownloadStatus::Downloading | DownloadStatus::Queued) {
                pos += 1;
                if task.id == id {
                    return Some(pos);
                }
            }
        }
        None
    }

    fn update_task(
        &self,
        app: &CoreContext,
        id: &str,
        persist: bool,
        mutate: impl FnOnce(&mut DownloadTask),
    ) -> Option<DownloadTask> {
        let snapshot = {
            let mut guard = self.tasks.lock().ok()?;
            let task = guard.iter_mut().find(|t| t.id == id)?;
            mutate(task);
            task.updated_at = now_rfc3339();
            let snapshot = task.clone();
            if persist {
                self.save_locked(&guard);
            }
            snapshot
        };
        emit_task_event(app, &snapshot);
        Some(snapshot)
    }

    fn next_queued(&self) -> Option<DownloadTask> {
        let mut guard = self.tasks.lock().ok()?;
        let pos = guard
            .iter()
            .rposition(|t| t.status == DownloadStatus::Queued)?;
        guard[pos].status = DownloadStatus::Downloading;
        guard[pos].error = None;
        guard[pos].speed_bps = None;
        guard[pos].updated_at = now_rfc3339();
        let snapshot = guard[pos].clone();
        self.save_locked(&guard);
        Some(snapshot)
    }

    async fn worker_loop(self: Arc<Self>, app: CoreContext) {
        loop {
            while let Some(task) = self.next_queued() {
                emit_task_event(&app, &task);
                let control = Arc::new(TaskControl::new());
                if let Ok(mut map) = self.controls.lock() {
                    map.insert(task.id.clone(), control.clone());
                }
                let result = self.run_single_task(&app, &task, &control).await;
                if let Ok(mut map) = self.controls.lock() {
                    map.remove(&task.id);
                }
                match result {
                    Ok((saved_path, total, profile_saved)) => {
                        self.update_task(&app, &task.id, true, |t| {
                            t.status = DownloadStatus::Completed;
                            t.saved_path = Some(saved_path);
                            t.downloaded_bytes = total;
                            t.total_bytes = Some(total);
                            t.percent = Some(100);
                            t.speed_bps = None;
                            t.error = None;
                            t.profile_saved = profile_saved;
                        });
                    }
                    Err(err) => match control.requested_mode() {
                        Some(CancelMode::Pause) => {
                            self.update_task(&app, &task.id, true, |t| {
                                t.status = DownloadStatus::Paused;
                                t.speed_bps = None;
                                t.error = None;
                            });
                        }
                        Some(CancelMode::Cancel { delete_part }) => {
                            if delete_part {
                                let _ = tokio::fs::remove_file(&task.part_path).await;
                            }
                            self.update_task(&app, &task.id, true, |t| {
                                t.status = DownloadStatus::Cancelled;
                                t.speed_bps = None;
                                t.error = Some("已取消".into());
                                if delete_part {
                                    t.downloaded_bytes = 0;
                                    t.percent = Some(0);
                                }
                            });
                        }
                        None => {
                            self.update_task(&app, &task.id, true, |t| {
                                t.status = DownloadStatus::Failed;
                                t.speed_bps = None;
                                t.error = Some(err);
                            });
                        }
                    },
                }
            }
            self.notify.notified().await;
        }
    }

    async fn run_single_task(
        &self,
        app: &CoreContext,
        task: &DownloadTask,
        control: &TaskControl,
    ) -> Result<(String, u64, bool), String> {
        let dest_dir = PathBuf::from(&task.dest_dir);
        tokio::fs::create_dir_all(&dest_dir)
            .await
            .map_err(|e| format!("创建目标目录失败：{e}"))?;
        let dest_path = dest_dir.join(&task.file_name);
        let part_path = PathBuf::from(&task.part_path);
        let initial_url = Url::parse(&task.url).map_err(|_| "无效的下载地址".to_owned())?;
        if !is_allowed_download_url(task.source, &initial_url) {
            return Err("拒绝从不受信任的下载地址获取文件".into());
        }
        let token = source_auth_token(task.source);

        let mut offset = tokio::fs::metadata(&part_path)
            .await
            .map(|m| m.len())
            .unwrap_or(0);
        if let Some(expected_total) = task.total_bytes {
            let remaining = expected_total.saturating_sub(offset);
            let (avail, _) = query_disk_bytes(&dest_dir);
            if let Some(free) = avail {
                if free < remaining.saturating_add(MIN_FREE_SPACE_BUFFER) {
                    return Err(format!(
                        "磁盘空间不足（剩余 {:.1} GB，需要约 {:.1} GB）",
                        free as f64 / 1_073_741_824.0,
                        remaining as f64 / 1_073_741_824.0
                    ));
                }
            }
        }

        let mut restarted_from_416 = false;
        let (downloaded, final_total) = loop {
            if control.requested_mode().is_some() {
                return Err("已暂停或取消".into());
            }
            let (resp, current_url) =
                open_download_stream(app, task.source, &initial_url, token.as_deref(), offset, control).await?;
            let status = resp.status();

            if status == StatusCode::RANGE_NOT_SATISFIABLE {
                let total_opt = resp
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_range)
                    .and_then(|(_, total)| total);
                if total_opt == Some(offset) && offset > 0 {
                    break (offset, offset);
                }
                if !restarted_from_416 {
                    restarted_from_416 = true;
                    offset = 0;
                    let _ = tokio::fs::remove_file(&part_path).await;
                    continue;
                }
                return Err("断点续传位置无效（HTTP 416），请删除临时文件后重试".into());
            }

            if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
                return Err(match task.source {
                    DownloadSource::Civitai => {
                        "该资源需要 Civitai API Token 授权下载，请在上方「Civitai Token」填写后重试。".into()
                    }
                    DownloadSource::Huggingface => {
                        "该 Hugging Face 资源需要登录授权（Gated/私有），请配置 Hugging Face Token 后重试。".into()
                    }
                    _ => format!("下载被拒绝（HTTP {}）", status.as_u16()),
                });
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
            if content_type.contains("text/html") && !task.file_name.ends_with(".html") {
                return Err("服务器返回了网页而非模型文件，可能需要登录 Token 或切换镜像源。".into());
            }

            let mut append_mode = false;
            let mut total_bytes = task.total_bytes;
            if status == StatusCode::PARTIAL_CONTENT {
                if let Some((start_opt, range_total)) = resp
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_range)
                {
                    if start_opt == Some(offset) && offset > 0 {
                        append_mode = true;
                        total_bytes = range_total.or(total_bytes);
                    }
                }
            }
            if !append_mode {
                offset = 0;
                total_bytes = resp.content_length().or(total_bytes);
            }
            if total_bytes.is_some_and(|n| n > MAX_DOWNLOAD_BYTES) {
                return Err("文件体积超出安全限制".into());
            }
            let _ = current_url;

            self.update_task(app, &task.id, false, |t| {
                t.downloaded_bytes = offset;
                t.total_bytes = total_bytes;
                t.percent = calc_percent(offset, total_bytes);
            });

            let mut file = if append_mode {
                tokio::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&part_path)
                    .await
                    .map_err(|e| format!("打开续传临时文件失败：{e}"))?
            } else {
                tokio::fs::File::create(&part_path)
                    .await
                    .map_err(|e| format!("创建临时下载文件失败：{e}"))?
            };

            let mut stream = resp.bytes_stream();
            let mut written = offset;
            let mut window_bytes = 0u64;
            let mut window_start = Instant::now();
            let mut last_emit = Instant::now();
            let mut last_percent = calc_percent(written, total_bytes);

            while let Some(item) = stream.next().await {
                if control.requested_mode().is_some() {
                    let _ = file.flush().await;
                    drop(file);
                    self.update_task(app, &task.id, true, |t| {
                        t.downloaded_bytes = written;
                        t.total_bytes = total_bytes;
                        t.percent = calc_percent(written, total_bytes);
                    });
                    return Err("已暂停或取消".into());
                }
                let chunk = item.map_err(|err| describe_reqwest_error(&err, "stream"))?;
                written = written.saturating_add(chunk.len() as u64);
                window_bytes = window_bytes.saturating_add(chunk.len() as u64);
                if written > MAX_DOWNLOAD_BYTES {
                    return Err("文件体积超出安全限制".into());
                }
                file.write_all(&chunk)
                    .await
                    .map_err(|e| format!("写入文件失败：{e}"))?;

                let percent = calc_percent(written, total_bytes);
                let jumped = percent.is_some_and(|p| last_percent.is_none_or(|prev| p > prev));
                if jumped || last_emit.elapsed() >= PROGRESS_INTERVAL {
                    let elapsed = window_start.elapsed().as_secs_f64();
                    let speed = (elapsed > 0.05).then(|| (window_bytes as f64 / elapsed) as u64);
                    if elapsed >= 0.8 {
                        window_bytes = 0;
                        window_start = Instant::now();
                    }
                    self.update_task(app, &task.id, false, |t| {
                        t.downloaded_bytes = written;
                        t.total_bytes = total_bytes;
                        t.percent = percent;
                        t.speed_bps = speed;
                    });
                    last_emit = Instant::now();
                    last_percent = percent;
                }
            }
            file.flush()
                .await
                .map_err(|e| format!("刷新临时文件失败：{e}"))?;
            drop(file);

            if let Some(expected) = total_bytes {
                if written != expected {
                    return Err(format!(
                        "文件下载不完整（已收到 {written} / {expected} 字节），可点击继续续传"
                    ));
                }
            }
            break (written, total_bytes.unwrap_or(written));
        };

        if let Some(expected_sha) = &task.expected_sha256 {
            let actual = sha256_file(&part_path).await?;
            if !actual.eq_ignore_ascii_case(expected_sha) {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(format!(
                    "SHA256 校验失败（期望 {expected_sha}，实际 {actual}），已清除损坏文件"
                ));
            }
        }

        let mut safetensors_hints = None;
        if task.validate_safetensors
            && dest_path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("safetensors"))
        {
            match super::lora_library::extract_safetensors_hints(&part_path) {
                Ok(hints) => safetensors_hints = Some(hints),
                Err(err) => {
                    let _ = tokio::fs::remove_file(&part_path).await;
                    return Err(format!("下载的文件不是有效的 SafeTensors 模型：{err}"));
                }
            }
        }

        if dest_path.exists() {
            tokio::fs::remove_file(&dest_path)
                .await
                .map_err(|e| format!("覆盖已有文件失败：{e}"))?;
        }
        tokio::fs::rename(&part_path, &dest_path)
            .await
            .map_err(|e| format!("移动完成文件到目标目录失败：{e}"))?;

        let mut profile_saved = false;
        if let Some(DownloadPostAction::SaveCivitaiLoraProfile {
            endpoint,
            model_root,
            base_model,
            category: _,
            trigger_words,
            description,
            version_description,
            version_name,
            model_id,
            version_id,
        }) = &task.post_action
        {
            let root = PathBuf::from(model_root);
            let rel = dest_path
                .strip_prefix(&root)
                .unwrap_or(&dest_path)
                .to_string_lossy()
                .replace('\\', "/");
            let (file_trigger, file_effect) = safetensors_hints.unwrap_or_default();
            let triggers = if !trigger_words.is_empty() {
                trigger_words.join(", ")
            } else {
                file_trigger
            };
            let clean_effect = {
                let d = super::civitai::strip_html_to_text(description);
                let v = super::civitai::strip_html_to_text(version_description);
                if !d.is_empty() {
                    d
                } else if !v.is_empty() {
                    v
                } else {
                    file_effect
                }
            };
            let model_notes = if version_name.trim().is_empty() {
                base_model.trim().to_owned()
            } else {
                format!("{} · {}", base_model.trim(), version_name.trim())
            };
            let source_url = super::civitai::version_page(*model_id, *version_id);
            profile_saved = super::lora_library::upsert_civitai_lora_profile(
                app,
                endpoint,
                &rel,
                &triggers,
                &clean_effect,
                &model_notes,
                &source_url,
            )
            .is_ok();
        }

        let _ = downloaded;
        Ok((dest_path.to_string_lossy().into_owned(), final_total, profile_saved))
    }
}

fn ctrl_is_none(status: &DownloadStatus) -> bool {
    !matches!(status, DownloadStatus::Downloading)
}

async fn open_download_stream(
    app: &CoreContext,
    source: DownloadSource,
    initial_url: &Url,
    token: Option<&str>,
    offset: u64,
    control: &TaskControl,
) -> Result<(reqwest::Response, Url), String> {
    let mut current = initial_url.clone();
    for hop in 0..=MAX_REDIRECTS {
        if control.requested_mode().is_some() {
            return Err("已暂停或取消".into());
        }
        let client = HttpClientFactory::from_settings(app, &current)?;
        let mut req = client.get(current.clone()).header(USER_AGENT, USER_AGENT_VALUE);
        if offset > 0 {
            req = req.header(RANGE, format!("bytes={offset}-"));
        }
        if should_send_token(source, initial_url, &current, hop) {
            if let Some(tok) = token {
                req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
            }
        }
        let resp = req
            .send()
            .await
            .map_err(|err| describe_reqwest_error(&err, "connect"))?;
        let status = resp.status();
        if matches!(
            status,
            StatusCode::MOVED_PERMANENTLY
                | StatusCode::FOUND
                | StatusCode::SEE_OTHER
                | StatusCode::TEMPORARY_REDIRECT
                | StatusCode::PERMANENT_REDIRECT
        ) {
            if hop == MAX_REDIRECTS {
                return Err("下载跳转次数过多".into());
            }
            let loc = resp
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("下载跳转缺少目标地址")?;
            let lower = loc.to_ascii_lowercase();
            if lower.contains("/login") || lower.contains("/sign-in") {
                return Err("该资源需要登录授权 Token 才能下载。".into());
            }
            let next = current
                .join(loc)
                .map_err(|_| "下载跳转地址无效".to_owned())?;
            if !is_allowed_download_url(source, &next) {
                return Err("拒绝跳转到不受信任的下载地址".into());
            }
            current = next;
            continue;
        }
        return Ok((resp, current));
    }
    Err("下载跳转次数过多".into())
}

fn describe_reqwest_error(err: &reqwest::Error, phase: &str) -> String {
    let raw = err.to_string().to_ascii_lowercase();
    if err.is_timeout() {
        return if phase == "stream" {
            "读取下载数据超时（代理节点丢包或限速过慢），可切换节点后继续断点续传".into()
        } else {
            "连接或等待响应超时，请检查代理节点是否可用，或填入镜像加速前缀".into()
        };
    }
    if raw.contains("certificate") || raw.contains("tls") || raw.contains("ssl") || raw.contains("invalid peer") {
        return "HTTPS/TLS 证书校验失败（可能是杀毒软件、校园网或抓包工具拦截了证书），可尝试关闭 HTTPS 扫描或用浏览器下载".into();
    }
    if raw.contains("proxy") {
        return "本地代理连接失败，请检查「设置 → 网络」里的代理端口是否与代理软件一致并已保存".into();
    }
    if err.is_connect() {
        if raw.contains("dns") || raw.contains("lookup") || raw.contains("name or service") {
            return "域名解析失败，请检查本机 DNS 或在「设置 → 网络」开启代理后保存".into();
        }
        return "无法建立网络连接（目标拒连、代理未启动或节点未覆盖该域名），请检查「设置 → 网络」代理配置".into();
    }
    if phase == "stream" {
        "下载连接中断（网络抖动或服务器断开），可点击继续断点续传".into()
    } else {
        "下载连接失败，请检查网络、代理端口或镜像加速设置".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    fn minimal_safetensors_bytes() -> Vec<u8> {
        let header = json!({
            "__metadata__": { "modelspec.trigger_phrase": "hi" },
            "w": { "dtype": "F16", "shape": [1], "data_offsets": [0, 2] }
        })
        .to_string();
        let hb = header.as_bytes();
        let mut out = Vec::with_capacity(8 + hb.len() + 2);
        out.extend_from_slice(&(hb.len() as u64).to_le_bytes());
        out.extend_from_slice(hb);
        out.extend_from_slice(&[0u8, 0u8]);
        out
    }

    fn test_ctx(dir: &Path) -> CoreContext {
        CoreContext::new(
            dir.join("data"),
            dir.join("config"),
            dir.join("logs"),
        )
    }

    #[test]
    fn sanitizes_paths_and_parses_content_range() {
        assert_eq!(sanitize_filename("../evil/a:b?.safetensors", "f.safetensors"), "a_b_.safetensors");
        assert_eq!(sanitize_filename("..", "fallback.safetensors"), "fallback.safetensors");
        assert_eq!(parse_content_range("bytes 10-99/100"), Some((Some(10), Some(100))));
        assert_eq!(parse_content_range("bytes */100"), Some((None, Some(100))));
        assert_eq!(parse_content_range("bytes 0-5/*"), Some((Some(0), None)));
    }

    #[test]
    fn token_is_never_sent_after_cross_host_redirect() {
        let init = Url::parse("https://huggingface.co/org/repo/resolve/main/a.safetensors").unwrap();
        let same = Url::parse("https://huggingface.co/other").unwrap();
        let cdn = Url::parse("https://cas-bridge.xethub.hf.co/blob/123").unwrap();
        let evil = Url::parse("https://huggingface.co.evil.example/a").unwrap();
        assert!(should_send_token(DownloadSource::Huggingface, &init, &same, 0));
        assert!(!should_send_token(DownloadSource::Huggingface, &init, &cdn, 1));
        assert!(!is_allowed_download_url(DownloadSource::Huggingface, &evil));
    }

    #[test]
    fn reload_converts_interrupted_downloads_to_paused() {
        let tmp = tempfile::tempdir().unwrap();
        let file = downloads_file(tmp.path());
        let task = DownloadTask {
            id: "dl_1".into(),
            title: "t".into(),
            source: DownloadSource::Huggingface,
            url: "https://huggingface.co/a/b/resolve/main/m.safetensors".into(),
            dest_dir: tmp.path().to_string_lossy().into_owned(),
            file_name: "m.safetensors".into(),
            part_path: tmp.path().join("m.safetensors.part").to_string_lossy().into_owned(),
            saved_path: None,
            target_folder: "vae".into(),
            expected_sha256: None,
            total_bytes: Some(100),
            downloaded_bytes: 50,
            speed_bps: Some(10),
            percent: Some(50),
            status: DownloadStatus::Downloading,
            error: None,
            created_at: now_rfc3339(),
            updated_at: now_rfc3339(),
            validate_safetensors: true,
            post_action: None,
            profile_saved: false,
        };
        persist_tasks(&file, &[task]).unwrap();
        let mgr = DownloadManager::load(tmp.path());
        let list = mgr.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, DownloadStatus::Paused);
        assert_eq!(list[0].speed_bps, None);
    }

    #[tokio::test]
    async fn resumes_partial_download_with_range_206_and_validates_sha256() {
        let payload = minimal_safetensors_bytes();
        let expected_sha = {
            let mut h = Sha256::new();
            h.update(&payload);
            h.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        let split = payload.len() / 2;
        let payload_srv = payload.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen_range = Arc::new(Mutex::new(None::<String>));
        let seen_range_srv = seen_range.clone();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 2048];
            let n = socket.read(&mut req_buf).await.unwrap();
            let text = String::from_utf8_lossy(&req_buf[..n]).to_ascii_lowercase();
            let range_line = text
                .lines()
                .find(|l| l.starts_with("range:"))
                .map(|s| s.to_owned());
            *seen_range_srv.lock().unwrap() = range_line;
            let body = &payload_srv[split..];
            let header = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
                split,
                payload_srv.len() - 1,
                payload_srv.len(),
                body.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            socket.write_all(body).await.unwrap();
        });

        let tmp = tempfile::tempdir().unwrap();
        let ctx = test_ctx(tmp.path());
        let dest = tmp.path().join("models/vae");
        std::fs::create_dir_all(&dest).unwrap();
        let part = dest.join("test.safetensors.part");
        std::fs::write(&part, &payload[..split]).unwrap();

        let task = ctx
            .downloads
            .enqueue(
                &ctx,
                EnqueueDownloadSpec {
                    title: "test".into(),
                    source: DownloadSource::Huggingface,
                    url: format!("http://{addr}/test.safetensors"),
                    dest_dir: dest.to_string_lossy().into_owned(),
                    file_name: "test.safetensors".into(),
                    target_folder: "vae".into(),
                    expected_sha256: Some(expected_sha),
                    total_bytes: Some(payload.len() as u64),
                    validate_safetensors: true,
                    post_action: None,
                },
            )
            .unwrap();

        for _ in 0..80 {
            if let Some(cur) = ctx.downloads.get(&task.id) {
                if cur.status == DownloadStatus::Completed {
                    assert_eq!(std::fs::read(dest.join("test.safetensors")).unwrap(), payload);
                    assert!(!part.exists());
                    assert_eq!(
                        seen_range.lock().unwrap().as_deref(),
                        Some(format!("range: bytes={split}-").as_str())
                    );
                    return;
                }
                if cur.status == DownloadStatus::Failed {
                    panic!("download failed: {:?}", cur.error);
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("download did not complete in time");
    }

    #[tokio::test]
    async fn server_ignoring_range_with_200_restarts_cleanly() {
        let payload = minimal_safetensors_bytes();
        let payload_srv = payload.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 2048];
            let _ = socket.read(&mut req_buf).await.unwrap();
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
                payload_srv.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            socket.write_all(&payload_srv).await.unwrap();
        });

        let tmp = tempfile::tempdir().unwrap();
        let ctx = test_ctx(tmp.path());
        let dest = tmp.path().join("models/vae");
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::write(dest.join("full.safetensors.part"), b"stale-partial-garbage").unwrap();

        let task = ctx
            .downloads
            .enqueue(
                &ctx,
                EnqueueDownloadSpec {
                    title: "full".into(),
                    source: DownloadSource::Huggingface,
                    url: format!("http://{addr}/full.safetensors"),
                    dest_dir: dest.to_string_lossy().into_owned(),
                    file_name: "full.safetensors".into(),
                    target_folder: "vae".into(),
                    expected_sha256: None,
                    total_bytes: None,
                    validate_safetensors: true,
                    post_action: None,
                },
            )
            .unwrap();

        for _ in 0..80 {
            if let Some(cur) = ctx.downloads.get(&task.id) {
                if cur.status == DownloadStatus::Completed {
                    assert_eq!(std::fs::read(dest.join("full.safetensors")).unwrap(), payload);
                    return;
                }
                if cur.status == DownloadStatus::Failed {
                    panic!("download failed: {:?}", cur.error);
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("download did not complete in time");
    }

    #[test]
    fn disk_space_returns_valid_info() {
        let tmp = tempfile::tempdir().unwrap();
        let info = check_disk_space(&tmp.path().to_string_lossy());
        #[cfg(windows)]
        assert!(info.available_bytes.is_some_and(|n| n > 0));
        assert!(!info.path.is_empty());
    }

    #[test]
    fn rewrites_hf_mirror_for_unfinished_tasks_only() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = CoreContext::new(
            tmp.path().join("data"),
            tmp.path().join("config"),
            tmp.path().join("logs"),
        );
        let dest = tmp.path().join("models");
        let make = |id: &str, url: &str, status: DownloadStatus| DownloadTask {
            id: id.into(),
            title: id.into(),
            source: DownloadSource::Huggingface,
            url: url.into(),
            dest_dir: dest.to_string_lossy().into_owned(),
            file_name: format!("{id}.safetensors"),
            part_path: dest.join(format!("{id}.part")).to_string_lossy().into_owned(),
            saved_path: None,
            target_folder: "vae".into(),
            expected_sha256: None,
            total_bytes: None,
            downloaded_bytes: 123,
            speed_bps: None,
            percent: None,
            status,
            error: None,
            created_at: now_rfc3339(),
            updated_at: now_rfc3339(),
            validate_safetensors: false,
            post_action: None,
            profile_saved: false,
        };
        {
            let mut guard = ctx.downloads.tasks.lock().unwrap();
            guard.push(make("paused", "https://huggingface.co/a/b/resolve/main/x.safetensors", DownloadStatus::Paused));
            guard.push(make("done", "https://huggingface.co/a/b/resolve/main/y.safetensors", DownloadStatus::Completed));
        }
        assert_eq!(ctx.downloads.rewrite_hf_mirror(&ctx, true).unwrap(), 1);
        let list = ctx.downloads.list();
        assert_eq!(list[0].url, "https://hf-mirror.com/a/b/resolve/main/x.safetensors");
        assert_eq!(list[0].downloaded_bytes, 123);
        assert_eq!(list[1].url, "https://huggingface.co/a/b/resolve/main/y.safetensors");
        assert_eq!(ctx.downloads.rewrite_hf_mirror(&ctx, false).unwrap(), 1);
        assert_eq!(ctx.downloads.list()[0].url, "https://huggingface.co/a/b/resolve/main/x.safetensors");
    }
}
