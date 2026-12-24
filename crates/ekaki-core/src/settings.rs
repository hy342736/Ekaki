use crate::context::CoreContext;
use crate::{logging, network::NetworkSettings};
use serde::{Deserialize, Serialize};
use std::{fs, path::Path, sync::Mutex};

static SETTINGS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct SetupState {
    pub completed: bool,
    pub skipped: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub struct UpdateSettings {
    pub auto_check: bool,
    pub dismissed_version: Option<String>,
    pub last_checked_at: Option<String>,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            auto_check: true,
            dismissed_version: None,
            last_checked_at: None,
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Settings {
    pub network: NetworkSettings,
    pub setup: SetupState,
    pub updates: UpdateSettings,
    pub comfy_output_roots: std::collections::BTreeMap<String, crate::comfy::output::RootBinding>,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub lora_profiles: std::collections::BTreeMap<
        String,
        std::collections::BTreeMap<String, crate::models::lora_library::LoraProfile>,
    >,
}

impl Settings {
    fn load(path: &Path) -> Result<Self, String> {
        match fs::read(path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_else(|_| {
                logging::record("WARN", "settings.json 格式无效，使用默认设置");
                Self::default()
            })),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(format!("读取本地设置失败：{error}")),
        }
    }

    pub fn read(app: &CoreContext) -> Result<Self, String> {
        let directory = app.config_dir.clone();
        let _lock = SETTINGS_LOCK.lock().map_err(|_| "无法锁定本地设置")?;
        Self::load(&directory.join("settings.json"))
    }

    pub fn update(app: &CoreContext, edit: impl FnOnce(&mut Self)) -> Result<Self, String> {
        let directory = app.config_dir.clone();
        let path = directory.join("settings.json");
        let _lock = SETTINGS_LOCK.lock().map_err(|_| "无法锁定本地设置")?;
        let mut settings = Self::load(&path)?;
        edit(&mut settings);
        fs::create_dir_all(&directory).map_err(|error| format!("创建配置目录失败：{error}"))?;
        let temporary = directory.join(format!("settings-{}.tmp", uuid::Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(&settings).map_err(|_| "无法序列化本地设置")?;
        let result = fs::write(&temporary, bytes).and_then(|_| fs::rename(&temporary, path));
        if let Err(error) = result {
            let _ = fs::remove_file(temporary);
            return Err(format!("保存本地设置失败：{error}"));
        }
        Ok(settings)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_and_corrupt_settings_use_defaults() {
        let path =
            std::env::temp_dir().join(format!("ekaki-settings-{}.json", uuid::Uuid::new_v4()));
        let missing = Settings::load(&path).unwrap();
        assert!(!missing.network.proxy_enabled);
        assert!(missing.network.proxy_url.is_none());
        assert!(!missing.setup.completed && !missing.setup.skipped);
        fs::write(&path, b"{ invalid JSON").unwrap();
        let corrupt = Settings::load(&path).unwrap();
        fs::remove_file(path).unwrap();
        assert!(!corrupt.network.proxy_enabled);
        assert!(corrupt.network.proxy_url.is_none());
        assert!(!corrupt.setup.completed && !corrupt.setup.skipped);
        assert!(corrupt.updates.auto_check);
        assert!(corrupt.updates.dismissed_version.is_none());
        assert!(corrupt.updates.last_checked_at.is_none());
    }

    #[test]
    fn legacy_settings_without_updates_use_defaults() {
        let path =
            std::env::temp_dir().join(format!("ekaki-settings-legacy-{}.json", uuid::Uuid::new_v4()));
        fs::write(
            &path,
            br#"{"network":{"proxy_enabled":true,"proxy_url":"http://127.0.0.1:7890"},"setup":{"completed":true,"skipped":false}}"#,
        )
        .unwrap();
        let loaded = Settings::load(&path).unwrap();
        fs::remove_file(path).unwrap();
        assert!(loaded.network.proxy_enabled);
        assert!(loaded.setup.completed);
        assert!(loaded.updates.auto_check);
        assert!(loaded.updates.dismissed_version.is_none());
        assert!(loaded.updates.last_checked_at.is_none());
    }
}
