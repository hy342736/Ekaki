use crate::context::CoreContext;
pub mod agent_tools;
pub mod api;
mod canvas_prompt;
pub mod composition;
pub mod error_dict;
pub mod inpaint_tools;
pub mod installer;
pub mod manager;
pub mod output;
pub mod recipe_sync;
pub mod recovery;
pub mod refinement;
pub mod topology;
pub mod workflow;
pub mod workflow_doctor;
pub mod ws;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;

#[cfg(windows)]
struct WindowsJobGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for WindowsJobGuard {}

#[cfg(windows)]
impl WindowsJobGuard {
    fn create_kill_on_close() -> Option<Self> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self(job))
        }
    }

    fn assign(&self, child: &Child) {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe {
            let _ = AssignProcessToJobObject(
                self.0,
                child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            );
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJobGuard {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

pub struct ComfyState {
    pub endpoint: String,
    output_probe_endpoint: Option<String>,
    managed_launch: Option<(String, PathBuf)>,
    pub managed_child: Option<Child>,
    pub(crate) jobs: HashMap<String, ws::ComfyJob>,
    #[cfg(windows)]
    job_guard: Option<WindowsJobGuard>,
}

impl Default for ComfyState {
    fn default() -> Self {
        Self {
            endpoint: "http://127.0.0.1:8188".to_string(),
            output_probe_endpoint: None,
            managed_launch: None,
            managed_child: None,
            jobs: HashMap::new(),
            #[cfg(windows)]
            job_guard: None,
        }
    }
}

impl ComfyState {
    pub fn terminate_managed(&mut self) {
        if let Some(mut child) = self.managed_child.take() {
            let _ = child.kill();
            match child.wait() {
                Ok(status) => {
                    crate::logging::record("INFO", &format!("托管 ComfyUI 已退出（{status}）"))
                }
                Err(_) => crate::logging::record("WARN", "无法读取托管 ComfyUI 的退出状态"),
            }
        }
        #[cfg(windows)]
        {
            self.job_guard = None;
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ComfyHealth {
    pub connected: bool,
    pub endpoint: String,
    pub managed_by_ekaki: bool,
    pub comfy_version: Option<String>,
    pub error: Option<String>,
    pub gpu_name: Option<String>,
    pub vram_total_mb: Option<u64>,
    pub vram_used_mb: Option<u64>,
    pub remote_os: Option<String>,
}

pub fn normalize_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        "http://127.0.0.1:8188".to_string()
    } else if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    }
}

#[derive(Deserialize)]
pub(super) struct SystemInfo {
    comfyui_version: Option<String>,
    #[serde(default)]
    os: Option<String>,
    #[serde(default)]
    argv: Vec<String>,
}

#[derive(Deserialize)]
pub(super) struct SystemDevice {
    #[serde(default)]
    name: String,
    #[serde(default)]
    vram_total: u64,
    #[serde(default)]
    vram_free: u64,
}

pub(super) struct RemoteStats {
    system: SystemInfo,
    gpu_name: Option<String>,
    vram_total_mb: Option<u64>,
    vram_used_mb: Option<u64>,
}

fn clean_gpu_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_prefix = if let Some((prefix, rest)) = trimmed.split_once(' ') {
        if prefix.starts_with("cuda:") || prefix.starts_with("mps:") {
            rest
        } else {
            trimmed
        }
    } else {
        trimmed
    };
    let clean = without_prefix
        .split(" : ")
        .next()
        .unwrap_or(without_prefix)
        .trim();
    (!clean.is_empty()).then(|| clean.to_owned())
}

pub(crate) fn request_gate() -> &'static tokio::sync::Semaphore {
    static GATE: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Semaphore::new(4))
}

async fn read_system_stats(endpoint: &str, timeout_secs: u64) -> Result<RemoteStats, String> {
    #[derive(Deserialize)]
    struct SystemStats {
        system: SystemInfo,
        #[serde(default)]
        devices: Vec<SystemDevice>,
    }
    let client = crate::network::HttpClientFactory::local_shared()?;
    let url = format!("{}/system_stats", normalize_endpoint(endpoint));
    let resp = client
        .get(url)
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }

    let stats: SystemStats = resp.json().await.map_err(|e| e.to_string())?;
    let device = stats.devices.first();
    let gpu_name = device.and_then(|d| clean_gpu_name(&d.name));
    let (vram_total_mb, vram_used_mb) = match device {
        Some(d) if d.vram_total > 0 => (
            Some(d.vram_total / (1024 * 1024)),
            Some(d.vram_total.saturating_sub(d.vram_free) / (1024 * 1024)),
        ),
        _ => (None, None),
    };
    Ok(RemoteStats {
        system: stats.system,
        gpu_name,
        vram_total_mb,
        vram_used_mb,
    })
}

pub(crate) async fn probe_system_stats(
    endpoint: &str,
    timeout_secs: u64,
) -> Result<Option<String>, String> {
    Ok(read_system_stats(endpoint, timeout_secs)
        .await?
        .system
        .comfyui_version)
}

pub async fn check_comfy_health(
    app: CoreContext,
    endpoint: String,
    state: &Mutex<ComfyState>,
) -> Result<ComfyHealth, String> {
    let normalized = normalize_endpoint(&endpoint);
    let managed_by_ekaki = {
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        guard.endpoint = normalized.clone();
        if let Some(child) = guard.managed_child.as_mut() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    crate::logging::record("INFO", &format!("托管 ComfyUI 已退出（{status}）"));
                    guard.managed_child = None;
                    guard.managed_launch = None;
                    false
                }
                Ok(None) => true,
                Err(_) => false,
            }
        } else {
            false
        }
    };

    let health = read_system_stats(&normalized, 5).await;
    let detection = {
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        let target = health.is_ok().then_some(&normalized);
        let changed = guard.output_probe_endpoint.as_ref() != target;
        guard.output_probe_endpoint = target.cloned();
        (changed && target.is_some()).then(|| guard.managed_launch.clone())
    };
    if let (Some(launch), Ok(stats)) = (detection, &health) {
        let work_dir = launch
            .as_ref()
            .filter(|(endpoint, _)| endpoint == &normalized)
            .map(|(_, work_dir)| work_dir.as_path());
        if let Err(error) =
            output::remember_running_root(&app, &normalized, &stats.system.argv, work_dir).await
        {
            crate::logging::record("WARN", &format!("读取 ComfyUI 输出目录失败：{error}"));
        }
    }
    match health {
        Ok(stats) => Ok(ComfyHealth {
            connected: true,
            endpoint: normalized,
            managed_by_ekaki,
            comfy_version: stats.system.comfyui_version,
            error: None,
            gpu_name: stats.gpu_name,
            vram_total_mb: stats.vram_total_mb,
            vram_used_mb: stats.vram_used_mb,
            remote_os: stats.system.os,
        }),
        Err(err) => Ok(ComfyHealth {
            connected: false,
            endpoint: normalized,
            managed_by_ekaki,
            comfy_version: None,
            error: Some(err),
            gpu_name: None,
            vram_total_mb: None,
            vram_used_mb: None,
            remote_os: None,
        }),
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedComfyPath {
    pub resolved_path: Option<String>,
    pub kind_label: Option<String>,
    pub unextracted_archive: Option<String>,
    pub warning: Option<String>,
}

fn should_skip_scan_dir(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "windows"
            | "program files"
            | "program files (x86)"
            | "programdata"
            | "perflogs"
            | "recovery"
            | "$recycle.bin"
            | "system volume information"
            | "node_modules"
            | ".git"
            | ".venv"
            | "venv"
            | "python_embeded"
            | "models"
            | "output"
            | "input"
            | "temp"
            | "site-packages"
            | "custom_nodes"
            | "appdata"
            | "users"
            | "windowsapps"
            | "steamlibrary"
            | "wpsystem"
            | "wxwork"
            | "qq"
            | "wechat"
    )
}

fn should_descend_deeper(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    ["comfy", "ekaki", "tools", "ai", "sd", "app", "soft", "program"]
        .iter()
        .any(|kw| lower.contains(kw))
}

fn comfy_kind_label(path: &Path) -> &'static str {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.contains("绘世") {
        "绘世整合包"
    } else if lower.ends_with("comfyui.exe") {
        "桌面版"
    } else if lower.ends_with("run_cpu.bat") {
        "便携版（CPU）"
    } else {
        "官方便携版"
    }
}

fn record_comfy_in_dir(dir: &Path, found: &mut Vec<String>) -> bool {
    let mut push = |p: PathBuf| {
        if p.is_file() || p.is_dir() {
            let s = p.to_string_lossy().to_string();
            if !found.contains(&s) {
                found.push(s);
            }
        }
    };
    let nv = dir.join("run_nvidia_gpu.bat");
    if nv.is_file() {
        push(nv);
        return true;
    }
    let dir_name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let aki = dir.join("A绘世启动器.exe");
    if aki.is_file() && (dir_name.contains("comfy") || dir_name.contains("aki")) {
        push(aki);
        return true;
    }
    let exe = dir.join("ComfyUI.exe");
    if exe.is_file() && dir_name.contains("comfy") {
        push(exe);
        return true;
    }
    if dir.join("python_embeded/python.exe").is_file() && dir.join("ComfyUI/main.py").is_file() {
        push(dir.to_path_buf());
        return true;
    }
    let cpu = dir.join("run_cpu.bat");
    if cpu.is_file() {
        push(cpu);
        return true;
    }
    false
}

fn find_unextracted_comfy_archive(dir: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if lower.contains("comfyui") && (lower.ends_with(".7z") || lower.ends_with(".zip")) {
            return Some(path);
        }
    }
    None
}

pub fn resolve_comfy_install_path(input: &str) -> ResolvedComfyPath {
    let trimmed = input.trim().trim_matches('"');
    if trimmed.is_empty() {
        return ResolvedComfyPath {
            resolved_path: None,
            kind_label: None,
            unextracted_archive: None,
            warning: Some("请先选择或拖入 ComfyUI 目录或启动脚本".into()),
        };
    }
    let target = PathBuf::from(trimmed);
    if target.is_file() {
        let lower = target
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if lower.contains("comfyui") && (lower.ends_with(".7z") || lower.ends_with(".zip")) {
            return ResolvedComfyPath {
                resolved_path: None,
                kind_label: None,
                unextracted_archive: Some(target.to_string_lossy().into_owned()),
                warning: Some("这是一个未解压的 ComfyUI 安装包，请先解压后再选择里面的目录或 run_nvidia_gpu.bat。".into()),
            };
        }
        return ResolvedComfyPath {
            resolved_path: Some(target.to_string_lossy().into_owned()),
            kind_label: Some(comfy_kind_label(&target).into()),
            unextracted_archive: None,
            warning: None,
        };
    }
    if !target.is_dir() {
        return ResolvedComfyPath {
            resolved_path: None,
            kind_label: None,
            unextracted_archive: None,
            warning: Some(format!("找不到路径：{trimmed}")),
        };
    }

    let mut found = Vec::new();
    if record_comfy_in_dir(&target, &mut found) {
        let p = PathBuf::from(&found[0]);
        return ResolvedComfyPath {
            resolved_path: Some(found.remove(0)),
            kind_label: Some(comfy_kind_label(&p).into()),
            unextracted_archive: None,
            warning: None,
        };
    }

    // Search up to 2 nested levels (handles E:\tools\Ekaki\comfyui\ComfyUI_windows_portable).
    let mut queue = std::collections::VecDeque::from([(target.clone(), 0usize)]);
    while let Some((dir, depth)) = queue.pop_front() {
        if depth >= 2 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() || ft.is_symlink() {
                continue;
            }
            let name_lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name_lower.starts_with('.') || should_skip_scan_dir(&name_lower) {
                continue;
            }
            let sub = entry.path();
            if record_comfy_in_dir(&sub, &mut found) {
                let p = PathBuf::from(&found[0]);
                return ResolvedComfyPath {
                    resolved_path: Some(found.remove(0)),
                    kind_label: Some(comfy_kind_label(&p).into()),
                    unextracted_archive: None,
                    warning: None,
                };
            }
            queue.push_back((sub, depth + 1));
        }
    }

    if let Some(archive) = find_unextracted_comfy_archive(&target) {
        let name = archive
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| archive.to_string_lossy().into_owned());
        return ResolvedComfyPath {
            resolved_path: None,
            kind_label: None,
            unextracted_archive: Some(archive.to_string_lossy().into_owned()),
            warning: Some(format!(
                "检测到未解压的安装包「{name}」，请先解压到当前目录后重新选择。"
            )),
        };
    }

    ResolvedComfyPath {
        resolved_path: Some(target.to_string_lossy().into_owned()),
        kind_label: None,
        unextracted_archive: None,
        warning: Some("该目录中暂未发现 run_nvidia_gpu.bat 或 ComfyUI/main.py，请确认是否选对了文件夹。".into()),
    }
}

#[cfg(windows)]
fn discover_running_comfy_paths() -> Vec<String> {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    let script = r#"Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'ComfyUI[/\]main\.py|ComfyUI\.exe' } | ForEach-Object { if ($_.ExecutablePath) { $_.ExecutablePath }; if ($_.CommandLine) { $_.CommandLine } }"#;
    let Ok(output) = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut found = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim().trim_matches('"');
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.ends_with("comfyui.exe") {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                let s = p.to_string_lossy().to_string();
                if !found.contains(&s) {
                    found.push(s);
                }
            }
        } else if lower.contains("python_embeded") && lower.contains("python.exe") {
            if let Some(pos) = lower.find("python_embeded") {
                let prefix = trimmed[..pos].trim_start_matches('"').trim_end_matches(['\\', '/']);
                let dir = PathBuf::from(prefix);
                if dir.is_dir() {
                    record_comfy_in_dir(&dir, &mut found);
                }
            }
        }
    }
    found
}

#[cfg(not(windows))]
fn discover_running_comfy_paths() -> Vec<String> {
    Vec::new()
}

pub(crate) fn discover_comfy_in_roots(roots: &[PathBuf]) -> Vec<String> {
    use std::collections::{HashSet, VecDeque};
    use std::time::{Duration, Instant};

    const MAX_DIRS: usize = 5000;
    let deadline = Instant::now() + Duration::from_millis(2500);
    let mut found = Vec::new();
    let mut visited = HashSet::new();
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();

    for root in roots {
        if root.is_dir() {
            queue.push_back((root.clone(), 0));
        }
    }

    let mut scanned = 0usize;
    while let Some((dir, depth)) = queue.pop_front() {
        if scanned >= MAX_DIRS || Instant::now() >= deadline {
            break;
        }
        let key = dir.to_string_lossy().to_ascii_lowercase();
        if !visited.insert(key) {
            continue;
        }
        scanned += 1;
        if record_comfy_in_dir(&dir, &mut found) {
            continue;
        }
        let max_depth = if should_descend_deeper(&dir) { 4 } else { 3 };
        if depth >= max_depth {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() || ft.is_symlink() {
                continue;
            }
            let name_lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name_lower.starts_with('.') || should_skip_scan_dir(&name_lower) {
                continue;
            }
            queue.push_back((entry.path(), depth + 1));
        }
    }
    found
}

pub fn discover_comfy_installations() -> Vec<String> {
    let mut found = Vec::new();

    // 1. Running ComfyUI processes (highest confidence).
    for path in discover_running_comfy_paths() {
        if !found.contains(&path) {
            found.push(path);
        }
    }

    // 2. ComfyUI Desktop standard locations.
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(&local_app);
        for rel in [
            "Programs/@comfyorgcomfyui-electron/ComfyUI.exe",
            "Programs/ComfyUI/ComfyUI.exe",
            "Programs/ComfyUI Desktop/ComfyUI.exe",
        ] {
            let p = base.join(rel);
            if p.is_file() {
                let s = p.to_string_lossy().to_string();
                if !found.contains(&s) {
                    found.push(s);
                }
            }
        }
    }

    // 3. Common nested folders + bounded BFS across all logical drives C:..Z:.
    let mut roots = Vec::new();
    for letter in 'C'..='Z' {
        let root = PathBuf::from(format!("{letter}:\\"));
        if !root.is_dir() {
            continue;
        }
        for folder in [
            "tools\\Ekaki\\comfyui\\ComfyUI_windows_portable",
            "tools\\Ekaki\\comfyui",
            "Ekaki\\comfyui\\ComfyUI_windows_portable",
            "Ekaki\\comfyui",
            "tools\\ComfyUI",
            "tools\\ComfyUI_windows_portable",
            "ComfyUI_windows_portable",
            "ComfyUI",
            "AI\\ComfyUI",
            "AI\\ComfyUI_windows_portable",
            "SD\\ComfyUI_windows_portable",
            "Apps\\ComfyUI",
        ] {
            let dir = root.join(folder);
            if dir.is_dir() {
                record_comfy_in_dir(&dir, &mut found);
            }
        }
        roots.push(root);
    }

    if let Ok(profile) = std::env::var("USERPROFILE") {
        let base = PathBuf::from(profile);
        for rel in ["Desktop", "Downloads", "Documents"] {
            let dir = base.join(rel);
            if dir.is_dir() {
                roots.push(dir);
            }
        }
    }

    for path in discover_comfy_in_roots(&roots) {
        if !found.contains(&path) {
            found.push(path);
        }
    }
    found
}

pub fn scan_local_comfy_paths() -> Vec<String> {
    discover_comfy_installations()
}

fn comfy_launch_command<'a>(
    target: &'a Path,
    endpoint: &str,
) -> Result<(Command, &'a Path), String> {
    let launcher;
    let (file, work_dir) = if target.is_dir() {
        let python = target.join("python_embeded/python.exe");
        if python.is_file() && target.join("ComfyUI/main.py").is_file() {
            let url = url::Url::parse(endpoint).map_err(|_| "无效的 ComfyUI 地址")?;
            if url.scheme() != "http" || !crate::network::is_loopback(&url) {
                return Err("启动本机便携版 ComfyUI 需要本机 HTTP 地址".into());
            }
            let host = url.host_str().ok_or("无效的 ComfyUI 主机地址")?;
            let listen = if host == "localhost" {
                "127.0.0.1"
            } else {
                host.trim_matches(['[', ']'])
            };
            let port = url.port().unwrap_or(80).to_string();
            let mut command = Command::new(python);
            command
                .args([
                    "-s",
                    "ComfyUI/main.py",
                    "--windows-standalone-build",
                    "--listen",
                    listen,
                    "--port",
                    &port,
                ])
                .current_dir(target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
                command.creation_flags(CREATE_NO_WINDOW);
            }
            return Ok((command, target));
        }
        launcher = target.join("run_nvidia_gpu.bat");
        (launcher.as_path(), target)
    } else {
        let work_dir = target.parent().ok_or("无效的 ComfyUI 启动路径")?;
        (target, work_dir)
    };
    if !file.is_file() {
        return Err(format!("找不到指定的 ComfyUI 启动文件：{}", file.display()));
    }
    let is_batch = file
        .extension()
        .and_then(|e| e.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd"))
        .unwrap_or(false);

    let mut cmd = if is_batch {
        let mut c = Command::new("cmd");
        c.args(["/C", &file.to_string_lossy()]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
            c.creation_flags(CREATE_NO_WINDOW);
        }
        c
    } else {
        Command::new(file)
    };

    cmd.current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok((cmd, work_dir))
}

pub async fn launch_comfy(
    launch_path: Option<String>,
    endpoint: String,
    state: &Mutex<ComfyState>,
) -> Result<String, String> {
    let normalized = normalize_endpoint(&endpoint);

    // ADR-01: attach first if already healthy
    if probe_system_stats(&normalized, 5).await.is_ok() {
        crate::logging::record("INFO", "已连接到运行中的 ComfyUI");
        return Ok(format!(
            "检测到本地 ComfyUI 已在运行，已直接连接 {normalized}"
        ));
    }

    let chosen_path = match launch_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        Some(p) => PathBuf::from(p),
        None => {
            let scanned = discover_comfy_installations();
            let first = scanned.into_iter().next().ok_or_else(|| {
                crate::logging::command_error("launch_comfy");
                "未在本机扫描到 ComfyUI 安装（请在设置中手动填写 run_nvidia_gpu.bat 或 ComfyUI.exe 路径）".to_string()
            })?;
            PathBuf::from(first)
        }
    };

    let (mut command, work_dir) = comfy_launch_command(&chosen_path, &normalized)
        .inspect_err(|_| crate::logging::command_error("launch_comfy"))?;
    let child = command
        .spawn()
        .map_err(|e| format!("拉起 ComfyUI 失败（{}）: {e}", chosen_path.display()))
        .inspect_err(|_| crate::logging::command_error("launch_comfy"))?;
    let pid = child.id();
    {
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        guard.endpoint = normalized.clone();
        #[cfg(windows)]
        {
            if guard.job_guard.is_none() {
                guard.job_guard = WindowsJobGuard::create_kill_on_close();
            }
            if let Some(job) = guard.job_guard.as_ref() {
                job.assign(&child);
            }
        }
        guard.managed_child = Some(child);
        guard.managed_launch = Some((normalized.clone(), work_dir.to_path_buf()));
    }
    crate::logging::record("INFO", &format!("已拉起托管 ComfyUI（PID {pid}）"));

    Ok(format!(
        "已拉起 ComfyUI（{}），正在等待端口 {normalized} 就绪…",
        chosen_path.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn portable_directory_uses_the_configured_port_and_custom_script_is_preserved() {
        use std::{ffi::OsStr, fs};

        let root =
            std::env::temp_dir().join(format!("ekaki-comfy-launch-{}", uuid::Uuid::new_v4()));
        let python = root.join("python_embeded/python.exe");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::create_dir_all(root.join("ComfyUI")).unwrap();
        fs::write(&python, []).unwrap();
        fs::write(root.join("ComfyUI/main.py"), []).unwrap();
        let script = root.join("custom.bat");
        fs::write(&script, []).unwrap();
        let result = comfy_launch_command(&root, "http://127.0.0.1:8190");
        let custom = comfy_launch_command(&script, "http://127.0.0.1:8190");
        fs::remove_dir_all(&root).unwrap();

        let (command, work_dir) = result.unwrap();
        assert_eq!(command.get_program(), python.as_os_str());
        assert_eq!(work_dir, root);
        assert_eq!(command.get_current_dir(), Some(root.as_path()));
        let args: Vec<_> = command.get_args().collect();
        assert!(args.windows(2).any(|pair| pair == ["--port", "8190"]));

        let (command, work_dir) = custom.unwrap();
        assert_eq!(work_dir, root);
        assert_eq!(command.get_program(), "cmd");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [OsStr::new("/C"), script.as_os_str()]
        );
    }

    #[test]
    fn discovers_nested_and_portable_comfy_installs_and_resolves_archives() {
        let tmp = tempfile::tempdir().unwrap();
        let nested = tmp.path().join("tools").join("Ekaki").join("comfyui");
        let double_nested = nested.join("ComfyUI_windows_portable");
        std::fs::create_dir_all(&double_nested).unwrap();
        let nested_bat = double_nested.join("run_nvidia_gpu.bat");
        std::fs::write(&nested_bat, "").unwrap();

        let portable = tmp.path().join("ai").join("my_portable");
        std::fs::create_dir_all(portable.join("python_embeded")).unwrap();
        std::fs::create_dir_all(portable.join("ComfyUI")).unwrap();
        std::fs::write(portable.join("python_embeded/python.exe"), "").unwrap();
        std::fs::write(portable.join("ComfyUI/main.py"), "").unwrap();

        let ignored = tmp.path().join("models").join("fake_comfy");
        std::fs::create_dir_all(&ignored).unwrap();
        std::fs::write(ignored.join("run_nvidia_gpu.bat"), "").unwrap();

        let found = discover_comfy_in_roots(&[tmp.path().to_path_buf()]);
        assert!(found.contains(&nested_bat.to_string_lossy().to_string()), "{found:?}");
        assert!(found.contains(&portable.to_string_lossy().to_string()), "{found:?}");
        assert!(!found.iter().any(|p| p.contains("fake_comfy")), "{found:?}");

        let resolved = resolve_comfy_install_path(&nested.to_string_lossy());
        assert_eq!(resolved.resolved_path.as_deref(), Some(nested_bat.to_string_lossy().as_ref()));
        assert_eq!(resolved.kind_label.as_deref(), Some("官方便携版"));
        assert!(resolved.unextracted_archive.is_none());

        let archive_dir = tmp.path().join("only_archive");
        std::fs::create_dir_all(&archive_dir).unwrap();
        let zip_path = archive_dir.join("ComfyUI_windows_portable_nvidia.7z");
        std::fs::write(&zip_path, b"7z").unwrap();
        let unresolved = resolve_comfy_install_path(&archive_dir.to_string_lossy());
        assert!(unresolved.resolved_path.is_none());
        assert!(unresolved.unextracted_archive.is_some());
    }

    #[test]
    fn normalizes_comfy_endpoint() {
        assert_eq!(normalize_endpoint(""), "http://127.0.0.1:8188");
        assert_eq!(
            normalize_endpoint("127.0.0.1:8188/"),
            "http://127.0.0.1:8188"
        );
        assert_eq!(
            normalize_endpoint("http://localhost:8188///"),
            "http://localhost:8188"
        );
    }
}
pub mod custom_workflows;
