use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    ".next",
    "dist",
    "dist-electron",
];

static ACTIVE_COMMANDS: LazyLock<Mutex<HashMap<String, u32>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn reject_sensitive_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("路径无效或为空".into());
    }
    let normalized = trimmed.replace('/', "\\").to_ascii_lowercase();
    let blocked = [
        "\\.ssh\\id_",
        "\\microsoft\\credentials\\",
        "\\microsoft\\protect\\",
        "\\microsoft\\vault\\",
        "\\appdata\\roaming\\dev.ekaki.studio\\keyring",
        "\\appdata\\local\\dev.ekaki.studio\\keyring",
        "\\dev.ekaki.studio\\api-services.json",
        "\\.aws\\credentials",
        "\\.kube\\config",
        "\\.git-credentials",
        "\\.npmrc",
        "\\.pypirc",
        "\\.netrc",
        "\\chrome\\user data\\",
        "\\edge\\user data\\",
        "\\firefox\\profiles\\",
        "\\etc\\shadow",
    ];
    if blocked.iter().any(|pat| normalized.contains(pat)) {
        return Err("出于安全考虑，禁止访问系统凭据、浏览器配置或密钥环文件".into());
    }
    if let Some(name) = Path::new(trimmed)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase())
    {
        if name == ".env" || name.starts_with(".env.") {
            return Err("出于安全考虑，禁止访问 .env 环境变量密钥文件".into());
        }
    }
    Ok(PathBuf::from(trimmed))
}

fn truncate_middle(bytes: &[u8], head_cap: usize, tail_cap: usize) -> String {
    if bytes.len() <= head_cap + tail_cap {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let head = String::from_utf8_lossy(&bytes[..head_cap]).into_owned();
    let tail = String::from_utf8_lossy(&bytes[bytes.len() - tail_cap..]).into_owned();
    let dropped = bytes.len() - head_cap - tail_cap;
    format!("{head}\n...[已截断 {dropped} 字节]...\n{tail}")
}

fn is_binary_bytes(sample: &[u8]) -> bool {
    sample.iter().take(8192).any(|&b| b == 0)
}

fn glob_matches(pattern: &str, name: &str) -> bool {
    let pat = pattern.trim().to_ascii_lowercase();
    if pat.is_empty() || pat == "*" {
        return true;
    }
    let text = name.to_ascii_lowercase();
    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, ti));
            pi += 1;
        } else if let Some((sp, st)) = star {
            pi = sp + 1;
            let next_st = st + 1;
            ti = next_st;
            star = Some((sp, next_st));
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn should_skip_dir(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| {
            let lower = name.to_ascii_lowercase();
            IGNORED_DIRS.iter().any(|ignored| *ignored == lower)
        })
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let stem = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp = parent.join(format!(".{stem}.{}.tmp", uuid::Uuid::new_v4()));
    {
        let mut file =
            fs::File::create(&tmp).map_err(|e| format!("创建临时文件失败：{e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("写入临时文件失败：{e}"))?;
        file.flush()
            .map_err(|e| format!("刷新临时文件失败：{e}"))?;
    }
    if !path.exists() {
        if let Err(err) = fs::rename(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("写入目标文件失败：{err}"));
        }
        return Ok(());
    }
    let backup = parent.join(format!(".{stem}.{}.bak", uuid::Uuid::new_v4()));
    if let Err(err) = fs::rename(path, &backup) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("备份原文件失败，已保留原文件未改动：{err}"));
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let restore_err = fs::rename(&backup, path).err();
        let _ = fs::remove_file(&tmp);
        return Err(match restore_err {
            None => format!("写入目标文件失败，已自动恢复原文件：{err}"),
            Some(rerr) => format!("写入目标文件失败（{err}），且恢复备份失败（{rerr}），备份保留于 {}", backup.display()),
        });
    }
    let _ = fs::remove_file(&backup);
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub rel_path: String,
    pub kind: &'static str,
    pub size_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirResult {
    pub root: String,
    pub entries: Vec<DirEntryItem>,
    pub truncated: bool,
}

pub async fn coding_list_dir(
    path: String,
    max_depth: Option<usize>,
    max_entries: Option<usize>,
) -> Result<ListDirResult, String> {
    let root = reject_sensitive_path(&path)?;
    tokio::task::spawn_blocking(move || {
        if !root.is_dir() {
            return Err(format!("目录不存在或不可访问：{}", root.display()));
        }
        let max_d = max_depth.unwrap_or(2).clamp(1, 5);
        let max_n = max_entries.unwrap_or(200).clamp(1, 500);
        let mut queue = VecDeque::from([(root.clone(), 0usize)]);
        let mut entries = Vec::new();
        let mut truncated = false;

        while let Some((dir, depth)) = queue.pop_front() {
            let Ok(read) = fs::read_dir(&dir) else {
                continue;
            };
            let mut items: Vec<_> = read.flatten().collect();
            items.sort_by_key(|entry| entry.file_name());
            for item in items {
                let Ok(ft) = item.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                let child = item.path();
                if ft.is_dir() && should_skip_dir(&child) {
                    continue;
                }
                if entries.len() >= max_n {
                    truncated = true;
                    return Ok(ListDirResult {
                        root: root.to_string_lossy().into_owned(),
                        entries,
                        truncated,
                    });
                }
                let rel = child
                    .strip_prefix(&root)
                    .unwrap_or(&child)
                    .to_string_lossy()
                    .replace('\\', "/");
                let size_bytes = if ft.is_file() {
                    item.metadata().map(|m| m.len()).unwrap_or(0)
                } else {
                    0
                };
                entries.push(DirEntryItem {
                    rel_path: rel,
                    kind: if ft.is_dir() { "dir" } else { "file" },
                    size_bytes,
                });
                if ft.is_dir() && depth + 1 < max_d {
                    queue.push_back((child, depth + 1));
                }
            }
        }
        Ok(ListDirResult {
            root: root.to_string_lossy().into_owned(),
            entries,
            truncated,
        })
    })
    .await
    .map_err(|e| format!("列目录任务失败：{e}"))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileResult {
    pub path: String,
    pub total_lines: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub truncated: bool,
    pub content: String,
}

pub async fn coding_read_file(
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    max_bytes: Option<usize>,
) -> Result<ReadFileResult, String> {
    let target = reject_sensitive_path(&path)?;
    tokio::task::spawn_blocking(move || {
        let meta = fs::metadata(&target)
            .map_err(|e| format!("无法读取文件 {}：{e}", target.display()))?;
        if !meta.is_file() {
            return Err(format!("目标不是普通文件：{}", target.display()));
        }
        if meta.len() > 10 * 1024 * 1024 {
            return Err("文件超过 10 MB 上限，拒绝全量读取".into());
        }
        let bytes = fs::read(&target).map_err(|e| format!("读取文件失败：{e}"))?;
        if is_binary_bytes(&bytes) {
            return Err("检测到二进制文件，不支持文本读取".into());
        }
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.lines().collect();
        let total_lines = lines.len();
        let byte_cap = max_bytes.unwrap_or(32 * 1024).clamp(1024, 48 * 1024);
        let start = start_line.unwrap_or(1).max(1);
        if total_lines == 0 {
            return Ok(ReadFileResult {
                path: target.to_string_lossy().into_owned(),
                total_lines: 0,
                start_line: 1,
                end_line: 0,
                truncated: false,
                content: String::new(),
            });
        }
        if start > total_lines {
            return Err(format!("起始行 {start} 超出文件总行数 {total_lines}"));
        }
        let requested_end = end_line
            .unwrap_or_else(|| start.saturating_add(399))
            .min(total_lines)
            .min(start.saturating_add(799));
        let mut out = String::new();
        let mut actual_end = start - 1;
        let mut truncated = requested_end < total_lines;
        for line_no in start..=requested_end {
            let formatted = format!("{line_no}: {}\n", lines[line_no - 1]);
            if out.len() + formatted.len() > byte_cap && line_no > start {
                truncated = true;
                break;
            }
            out.push_str(&formatted);
            actual_end = line_no;
        }
        Ok(ReadFileResult {
            path: target.to_string_lossy().into_owned(),
            total_lines,
            start_line: start,
            end_line: actual_end,
            truncated,
            content: out,
        })
    })
    .await
    .map_err(|e| format!("读取文件任务失败：{e}"))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatchItem {
    pub path: String,
    pub line: usize,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFilesResult {
    pub root: String,
    pub pattern: String,
    pub matches: Vec<SearchMatchItem>,
    pub truncated: bool,
}

pub async fn coding_search_files(
    root: String,
    pattern: String,
    case_sensitive: Option<bool>,
    glob: Option<String>,
    max_results: Option<usize>,
) -> Result<SearchFilesResult, String> {
    let root_path = reject_sensitive_path(&root)?;
    let needle_raw = pattern;
    if needle_raw.is_empty() {
        return Err("搜索关键词不能为空".into());
    }
    tokio::task::spawn_blocking(move || {
        if !root_path.is_dir() {
            return Err(format!("搜索目录不存在：{}", root_path.display()));
        }
        let sensitive = case_sensitive.unwrap_or(false);
        let needle = if sensitive {
            needle_raw.clone()
        } else {
            needle_raw.to_ascii_lowercase()
        };
        let glob_pat = glob.unwrap_or_default();
        let cap = max_results.unwrap_or(80).clamp(1, 200);
        let mut queue = VecDeque::from([root_path.clone()]);
        let mut matches = Vec::new();
        let mut truncated = false;

        while let Some(dir) = queue.pop_front() {
            let Ok(read) = fs::read_dir(&dir) else {
                continue;
            };
            let mut items: Vec<_> = read.flatten().collect();
            items.sort_by_key(|entry| entry.file_name());
            for item in items {
                let Ok(ft) = item.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                let child = item.path();
                if ft.is_dir() {
                    if !should_skip_dir(&child) {
                        queue.push_back(child);
                    }
                    continue;
                }
                if !ft.is_file() {
                    continue;
                }
                let name = item.file_name().to_string_lossy().into_owned();
                if !glob_matches(&glob_pat, &name) {
                    continue;
                }
                if item.metadata().map(|m| m.len()).unwrap_or(u64::MAX) > 2 * 1024 * 1024 {
                    continue;
                }
                let Ok(bytes) = fs::read(&child) else {
                    continue;
                };
                if is_binary_bytes(&bytes) {
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes);
                let rel = child
                    .strip_prefix(&root_path)
                    .unwrap_or(&child)
                    .to_string_lossy()
                    .replace('\\', "/");
                for (idx, line) in text.lines().enumerate() {
                    let hit = if sensitive {
                        line.contains(&needle)
                    } else {
                        line.to_ascii_lowercase().contains(&needle)
                    };
                    if hit {
                        let snippet: String = line.trim().chars().take(240).collect();
                        matches.push(SearchMatchItem {
                            path: rel.clone(),
                            line: idx + 1,
                            text: snippet,
                        });
                        if matches.len() >= cap {
                            truncated = true;
                            return Ok(SearchFilesResult {
                                root: root_path.to_string_lossy().into_owned(),
                                pattern: needle_raw,
                                matches,
                                truncated,
                            });
                        }
                    }
                }
            }
        }
        Ok(SearchFilesResult {
            root: root_path.to_string_lossy().into_owned(),
            pattern: needle_raw,
            matches,
            truncated,
        })
    })
    .await
    .map_err(|e| format!("搜索文件任务失败：{e}"))?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteFileResult {
    pub path: String,
    pub bytes_written: usize,
    pub created: bool,
}

pub async fn coding_write_file(
    path: String,
    content: String,
    create_dirs: Option<bool>,
) -> Result<WriteFileResult, String> {
    let target = reject_sensitive_path(&path)?;
    tokio::task::spawn_blocking(move || {
        let created = !target.exists();
        if !created {
            let existing = fs::read(&target).map_err(|e| format!("读取原文件失败：{e}"))?;
            if is_binary_bytes(&existing) || std::str::from_utf8(&existing).is_err() {
                return Err("目标文件不是 UTF-8 文本文件，拒绝整文件覆盖。".into());
            }
            let existing_text = std::str::from_utf8(&existing).unwrap();
            let line_count = existing_text.lines().count();
            if line_count > 200 {
                return Err(format!(
                    "目标文件已有 {line_count} 行（超过 200 行保护阈值），为防止内容截断覆盖，请改用 edit_local_file 进行精确修改。"
                ));
            }
        }
        if create_dirs.unwrap_or(true) {
            if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
                fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
            }
        }
        let bytes = content.as_bytes();
        write_atomic(&target, bytes)?;
        Ok(WriteFileResult {
            path: target.to_string_lossy().into_owned(),
            bytes_written: bytes.len(),
            created,
        })
    })
    .await
    .map_err(|e| format!("写入文件任务失败：{e}"))?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEdit {
    pub target: String,
    pub replacement: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditFileResult {
    pub path: String,
    pub replacements: usize,
    pub diff_preview: String,
}

fn apply_edits_in_memory(
    original: &str,
    edits: &[FileEdit],
    replace_all: bool,
) -> Result<(String, usize, String), String> {
    if edits.is_empty() {
        return Err("至少需要一条替换规则".into());
    }
    let mut ranges: Vec<(usize, usize, &str, &str)> = Vec::new();
    for (idx, edit) in edits.iter().enumerate() {
        if edit.target.is_empty() {
            return Err(format!("第 {} 条替换的 target 不能为空", idx + 1));
        }
        let found: Vec<_> = original.match_indices(&edit.target).collect();
        if found.is_empty() {
            return Err(format!("第 {} 条替换未找到匹配文本", idx + 1));
        }
        if !replace_all && found.len() > 1 {
            return Err(format!(
                "第 {} 条替换匹配到 {} 处，请补充更多上下文使其唯一（或开启 replaceAll）",
                idx + 1,
                found.len()
            ));
        }
        for (start, matched) in found {
            ranges.push((start, start + matched.len(), &edit.target, &edit.replacement));
        }
    }
    ranges.sort_by_key(|r| (r.0, r.1));
    for pair in ranges.windows(2) {
        if pair[0].1 > pair[1].0 {
            return Err("多条替换的范围存在重叠，已拒绝写入".into());
        }
    }
    let mut result = String::with_capacity(original.len());
    let mut cursor = 0usize;
    let mut diff = String::new();
    for &(start, end, target, replacement) in &ranges {
        result.push_str(&original[cursor..start]);
        result.push_str(replacement);
        cursor = end;
        for line in target.lines() {
            diff.push_str("- ");
            diff.push_str(line);
            diff.push('\n');
        }
        for line in replacement.lines() {
            diff.push_str("+ ");
            diff.push_str(line);
            diff.push('\n');
        }
    }
    result.push_str(&original[cursor..]);
    let preview = truncate_middle(diff.as_bytes(), 3000, 1000);
    Ok((result, ranges.len(), preview))
}

pub async fn coding_edit_file(
    path: String,
    edits: Vec<FileEdit>,
    replace_all: Option<bool>,
) -> Result<EditFileResult, String> {
    let target = reject_sensitive_path(&path)?;
    tokio::task::spawn_blocking(move || {
        let bytes = fs::read(&target).map_err(|e| format!("读取目标文件失败：{e}"))?;
        if is_binary_bytes(&bytes) {
            return Err("检测到二进制文件，不支持文本替换".into());
        }
        let original = std::str::from_utf8(&bytes)
            .map_err(|_| "目标文件不是有效的 UTF-8 文本".to_owned())?;
        let (updated, replacements, diff_preview) =
            apply_edits_in_memory(original, &edits, replace_all.unwrap_or(false))?;
        write_atomic(&target, updated.as_bytes())?;
        Ok(EditFileResult {
            path: target.to_string_lossy().into_owned(),
            replacements,
            diff_preview,
        })
    })
    .await
    .map_err(|e| format!("编辑文件任务失败：{e}"))?
}

fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .status();
    }
}

pub fn coding_kill_command(run_id: String) -> Result<bool, String> {
    let pid = {
        let mut guard = ACTIVE_COMMANDS.lock().map_err(|e| e.to_string())?;
        guard.remove(&run_id)
    };
    if let Some(pid) = pid {
        kill_process_tree(pid);
        Ok(true)
    } else {
        Ok(false)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCommandResult {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub cwd: String,
}

async fn read_pipe_capped(
    mut pipe: impl AsyncReadExt + Unpin,
    hard_cap: usize,
) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    while let Ok(n) = pipe.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        if buf.len() < hard_cap {
            let take = n.min(hard_cap - buf.len());
            buf.extend_from_slice(&chunk[..take]);
        }
    }
    buf
}

pub async fn coding_run_command(
    command: String,
    cwd: Option<String>,
    timeout_sec: Option<u64>,
    run_id: Option<String>,
) -> Result<RunCommandResult, String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("命令不能为空".into());
    }
    let work_dir = match cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let p = reject_sensitive_path(raw)?;
            if !p.is_dir() {
                return Err(format!("工作目录不存在：{}", p.display()));
            }
            p
        }
        None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    };
    let timeout = Duration::from_secs(timeout_sec.unwrap_or(60).clamp(1, 600));
    let started = Instant::now();

    #[cfg(windows)]
    let mut cmd = {
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        let mut c = Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", trimmed]);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", trimmed]);
        c
    };

    cmd.current_dir(&work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动终端命令失败：{e}"))?;
    let pid = child.id();
    if let (Some(id), Some(pid)) = (run_id.clone(), pid) {
        if let Ok(mut guard) = ACTIVE_COMMANDS.lock() {
            guard.insert(id, pid);
        }
    }

    let stdout_pipe = child.stdout.take().ok_or("无法接管 stdout")?;
    let stderr_pipe = child.stderr.take().ok_or("无法接管 stderr")?;
    let stdout_task = tokio::spawn(read_pipe_capped(stdout_pipe, 512 * 1024));
    let stderr_task = tokio::spawn(read_pipe_capped(stderr_pipe, 512 * 1024));

    let mut timed_out = false;
    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(res) => res.ok(),
        Err(_) => {
            timed_out = true;
            if let Some(pid) = pid {
                kill_process_tree(pid);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            None
        }
    };

    let cancelled = if let Some(id) = run_id.as_ref() {
        ACTIVE_COMMANDS
            .lock()
            .ok()
            .map(|mut g| g.remove(id).is_none())
            .unwrap_or(false)
            && !timed_out
    } else {
        false
    };

    let stdout_bytes = tokio::time::timeout(Duration::from_secs(2), stdout_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let stderr_bytes = tokio::time::timeout(Duration::from_secs(2), stderr_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();

    Ok(RunCommandResult {
        exit_code: status.and_then(|s| s.code()),
        timed_out,
        cancelled,
        duration_ms: started.elapsed().as_millis() as u64,
        stdout: truncate_middle(&stdout_bytes, 16 * 1024, 8 * 1024),
        stderr: truncate_middle(&stderr_bytes, 16 * 1024, 8 * 1024),
        cwd: work_dir.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn coding_file_primitives_and_guards_work() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/skip.txt"), "needle").unwrap();
        fs::write(root.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();

        let target = root.join("src/hello.py");
        let w = coding_write_file(
            target.to_string_lossy().into_owned(),
            "alpha = 1\nbeta = 2\ngamma = needle\n".into(),
            Some(true),
        )
        .await
        .unwrap();
        assert!(w.created);

        let listed = coding_list_dir(root.to_string_lossy().into_owned(), Some(3), Some(50))
            .await
            .unwrap();
        assert!(listed.entries.iter().any(|e| e.rel_path == "src/hello.py"));
        assert!(!listed
            .entries
            .iter()
            .any(|e| e.rel_path.contains("node_modules")));

        let read = coding_read_file(target.to_string_lossy().into_owned(), Some(2), Some(3), None)
            .await
            .unwrap();
        assert_eq!(read.total_lines, 3);
        assert!(read.content.contains("2: beta = 2"));
        assert!(!read.content.contains("alpha"));
        assert!(coding_read_file(root.join("bin.dat").to_string_lossy().into_owned(), None, None, None)
            .await
            .is_err());

        let found = coding_search_files(
            root.to_string_lossy().into_owned(),
            "NEEDLE".into(),
            Some(false),
            Some("*.py".into()),
            Some(20),
        )
        .await
        .unwrap();
        assert_eq!(found.matches.len(), 1);
        assert_eq!(found.matches[0].line, 3);

        assert!(coding_edit_file(
            target.to_string_lossy().into_owned(),
            vec![FileEdit {
                target: "missing_text".into(),
                replacement: "x".into()
            }],
            Some(false),
        )
        .await
        .is_err());

        let edited = coding_edit_file(
            target.to_string_lossy().into_owned(),
            vec![FileEdit {
                target: "beta = 2".into(),
                replacement: "beta = 42".into(),
            }],
            Some(false),
        )
        .await
        .unwrap();
        assert_eq!(edited.replacements, 1);
        assert!(edited.diff_preview.contains("- beta = 2"));
        assert!(edited.diff_preview.contains("+ beta = 42"));
        assert!(fs::read_to_string(&target).unwrap().contains("beta = 42"));

        assert!(reject_sensitive_path(r"C:\Users\me\.ssh\id_rsa").is_err());
        assert!(reject_sensitive_path(r"C:\Users\me\.aws\credentials").is_err());
        assert!(reject_sensitive_path(r"D:\project\.env").is_err());
        assert!(reject_sensitive_path(r"D:\project\.env.local").is_err());
        assert!(reject_sensitive_path(r"C:\Users\me\AppData\Roaming\dev.ekaki.studio\api-services.json").is_err());

        // >200-line overwrite guard preserves original bytes while allowing <=200 lines.
        let p200 = root.join("lines_200.txt");
        let content_200 = (1..=200).map(|i| format!("line {i}\n")).collect::<String>();
        fs::write(&p200, &content_200).unwrap();
        assert!(coding_write_file(p200.to_string_lossy().into_owned(), "updated\n".into(), Some(true)).await.is_ok());
        assert_eq!(fs::read_to_string(&p200).unwrap(), "updated\n");

        let p201 = root.join("lines_201.txt");
        let content_201 = (1..=201).map(|i| format!("line {i}\n")).collect::<String>();
        fs::write(&p201, &content_201).unwrap();
        let err_201 = coding_write_file(p201.to_string_lossy().into_owned(), "truncated\n".into(), Some(true)).await.unwrap_err();
        assert!(err_201.contains("201") && err_201.contains("edit_local_file"), "{err_201}");
        assert_eq!(fs::read_to_string(&p201).unwrap(), content_201);
    }

    #[tokio::test]
    async fn coding_run_command_and_timeout_work() {
        let ok = coding_run_command("Write-Output 'ekaki-ok'".into(), None, Some(15), None)
            .await
            .unwrap();
        assert_eq!(ok.exit_code, Some(0));
        assert!(ok.stdout.contains("ekaki-ok"));
        assert!(!ok.timed_out);

        let timeout = coding_run_command(
            "Start-Sleep -Seconds 5".into(),
            None,
            Some(1),
            Some("test-timeout-1".into()),
        )
        .await
        .unwrap();
        assert!(timeout.timed_out);
    }
}
