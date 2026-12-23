use crate::context::CoreContext;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    panic::{self, PanicHookInfo},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
static LOG_FILE: OnceLock<PathBuf> = OnceLock::new();
static LOG_WRITE: Mutex<()> = Mutex::new(());

pub fn init(directory: &Path) -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all(directory)?;
    let path = directory.join("ekaki.log");
    write_record(&path, "INFO", "Ekaki 启动")?;
    let _ = LOG_FILE.set(path);
    Ok(())
}

pub fn install_panic_hook() {
    panic::set_hook(Box::new(|info| {
        let summary = panic_summary(info);
        record("ERROR", &summary);
    }));
}

fn panic_summary(info: &PanicHookInfo<'_>) -> String {
    let location = info
        .location()
        .map_or_else(|| "未知位置".to_owned(), |location| location.to_string());
    let message = info.payload().downcast_ref::<&str>().copied();
    // Formatted panic payloads can contain request data, so record only literal messages.
    format!(
        "panic at {location}: {}",
        message.map_or_else(|| "动态错误信息已隐藏".into(), redact)
    )
}

pub fn redact(message: &str) -> String {
    if mentions_credential(message) {
        return "[敏感信息已隐藏]".into();
    }
    message.replace(['\r', '\n'], " ")
}

pub fn mentions_credential(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "bearer ",
        "api_key",
        "api-key",
        "apikey",
        "api key",
        "authorization",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
        || message
            .split(|character: char| {
                !character.is_ascii_alphanumeric() && !matches!(character, '-' | '_')
            })
            .any(|word| {
                word.strip_prefix("sk-").is_some_and(|key| key.len() >= 8)
                    || (word.starts_with("AIza") && word.len() >= 35)
            })
}

fn write_record(path: &Path, level: &str, message: &str) -> std::io::Result<()> {
    let _write = LOG_WRITE.lock().unwrap_or_else(|error| error.into_inner());
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    if file.metadata()?.len() >= MAX_LOG_BYTES {
        file = OpenOptions::new().write(true).truncate(true).open(path)?;
    }
    writeln!(
        file,
        "{} {level} {message}",
        chrono::Utc::now().to_rfc3339()
    )
}

pub fn record(level: &str, summary: &str) {
    if let Some(path) = LOG_FILE.get() {
        if write_record(path, level, summary).is_ok() {
            return;
        }
    }
    eprintln!("{level} {summary}");
}

pub fn command_error(command: &str) {
    // IPC errors can include provider content. Log the command name without its payload.
    record("ERROR", &format!("命令失败：{command}"));
}

pub fn get_log_dir(app: CoreContext) -> Result<String, String> {
    Ok(app.log_dir.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_api_keys_from_diagnostics() {
        assert_eq!(
            redact("HTTP 401: invalid key sk-test-123"),
            "[敏感信息已隐藏]"
        );
        assert_eq!(redact("Authorization: Bearer fixture"), "[敏感信息已隐藏]");
        assert_eq!(redact("连接超时"), "连接超时");
        assert_eq!(redact("desk-lamp.safetensors"), "desk-lamp.safetensors");
    }

    #[test]
    fn panic_hook_records_source_location_and_truncates_full_log() {
        let path = std::env::temp_dir().join(format!("ekaki-log-{}.log", uuid::Uuid::new_v4()));
        fs::File::create(&path)
            .unwrap()
            .set_len(MAX_LOG_BYTES)
            .unwrap();
        let log = path.clone();
        let previous = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            write_record(&log, "ERROR", &panic_summary(info)).unwrap();
        }));
        let line = line!() + 1;
        let result = panic::catch_unwind(|| panic!("panic test"));
        panic::set_hook(previous);
        let content = fs::read_to_string(&path).unwrap();
        fs::remove_file(path).unwrap();
        assert!(result.is_err());
        assert!(content.contains(&format!("logging.rs:{line}:")));
        assert!(content.contains("panic test"));
        assert!(content.len() < 512);
    }
}
