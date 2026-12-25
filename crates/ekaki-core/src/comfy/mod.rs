use crate::context::CoreContext;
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
    argv: Vec<String>,
}

async fn read_system_stats(endpoint: &str, timeout_secs: u64) -> Result<SystemInfo, String> {
    #[derive(Deserialize)]
    struct SystemStats {
        system: SystemInfo,
    }
    let client = crate::network::HttpClientFactory::local(timeout_secs)?;
    let url = format!("{}/system_stats", normalize_endpoint(endpoint));
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }

    let stats: SystemStats = resp.json().await.map_err(|e| e.to_string())?;
    Ok(stats.system)
}

pub(crate) async fn probe_system_stats(
    endpoint: &str,
    timeout_secs: u64,
) -> Result<Option<String>, String> {
    Ok(read_system_stats(endpoint, timeout_secs)
        .await?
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

    let health = read_system_stats(&normalized, 2).await;
    let detection = {
        let mut guard = state.lock().map_err(|e| e.to_string())?;
        let target = health.is_ok().then_some(&normalized);
        let changed = guard.output_probe_endpoint.as_ref() != target;
        guard.output_probe_endpoint = target.cloned();
        (changed && target.is_some()).then(|| guard.managed_launch.clone())
    };
    if let (Some(launch), Ok(system)) = (detection, &health) {
        let work_dir = launch
            .as_ref()
            .filter(|(endpoint, _)| endpoint == &normalized)
            .map(|(_, work_dir)| work_dir.as_path());
        if let Err(error) =
            output::remember_running_root(&app, &normalized, &system.argv, work_dir).await
        {
            crate::logging::record("WARN", &format!("读取 ComfyUI 输出目录失败：{error}"));
        }
    }
    match health {
        Ok(system) => Ok(ComfyHealth {
            connected: true,
            endpoint: normalized,
            managed_by_ekaki,
            comfy_version: system.comfyui_version,
            error: None,
        }),
        Err(err) => Ok(ComfyHealth {
            connected: false,
            endpoint: normalized,
            managed_by_ekaki,
            comfy_version: None,
            error: Some(err),
        }),
    }
}

pub fn discover_comfy_installations() -> Vec<String> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(&local_app);
        candidates.push(base.join("Programs/@comfyorgcomfyui-electron/ComfyUI.exe"));
        candidates.push(base.join("Programs/ComfyUI/ComfyUI.exe"));
    }

    for drive in ["C:", "D:", "E:", "F:"] {
        let root = PathBuf::from(format!("{drive}\\"));
        for folder in [
            "ComfyUI_windows_portable",
            "ComfyUI",
            "AI\\ComfyUI_windows_portable",
            "SD\\ComfyUI_windows_portable",
        ] {
            let dir = root.join(folder);
            candidates.push(dir.join("run_nvidia_gpu.bat"));
            candidates.push(dir.join("run_cpu.bat"));
        }

        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_lower = name.to_string_lossy().to_lowercase();
                if name_lower.starts_with("comfyui-aki") || name_lower.contains("comfy") {
                    let p = entry.path();
                    candidates.push(p.join("A绘世启动器.exe"));
                    candidates.push(p.join("run_nvidia_gpu.bat"));
                }
            }
        }
    }

    let mut found = Vec::new();
    for path in candidates {
        if path.is_file() {
            let s = path.to_string_lossy().to_string();
            if !found.contains(&s) {
                found.push(s);
            }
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
    if probe_system_stats(&normalized, 2).await.is_ok() {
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
