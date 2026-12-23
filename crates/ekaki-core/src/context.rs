use crate::comfy::ComfyState;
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
    pub events: broadcast::Sender<String>,
    pub shutdown: Arc<Notify>,
}

impl CoreContext {
    pub fn new(data_dir: PathBuf, config_dir: PathBuf, log_dir: PathBuf) -> Self {
        Self {
            data_dir,
            config_dir,
            log_dir,
            comfy_state: Default::default(),
            events: broadcast::channel(64).0,
            shutdown: Default::default(),
        }
    }
    pub fn terminate_managed(&self) {
        self.comfy_state.lock().unwrap().terminate_managed();
    }
}
