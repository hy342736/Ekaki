use crate::comfy::ComfyState;
use crate::models::download_manager::DownloadManager;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::{broadcast, Notify};

#[derive(Clone)]
pub struct CoreContext {
    pub data_dir: PathBuf,
    pub config_dir: PathBuf,
    pub log_dir: PathBuf,
    pub comfy_state: Arc<Mutex<ComfyState>>,
    pub downloads: Arc<DownloadManager>,
    pub events: broadcast::Sender<String>,
    pub shutdown: Arc<Notify>,
}

impl CoreContext {
    pub fn new(data_dir: PathBuf, config_dir: PathBuf, log_dir: PathBuf) -> Self {
        let downloads = Arc::new(DownloadManager::load(&data_dir));
        Self {
            data_dir,
            config_dir,
            log_dir,
            comfy_state: Default::default(),
            downloads,
            events: broadcast::channel(128).0,
            shutdown: Default::default(),
        }
    }
    pub fn terminate_managed(&self) {
        self.comfy_state.lock().unwrap().terminate_managed();
    }
}
