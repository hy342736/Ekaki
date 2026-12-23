use serde::Serialize;
use serde_json::{Map, Value};
use std::{future::Future, path::PathBuf, pin::Pin};
use url::Url;

#[derive(Debug, Serialize)]
pub struct ProviderCapabilities {
    pub id: String,
    pub name: String,
    pub supports: ProviderFeatures,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mutually_exclusive: Vec<[String; 2]>,
    pub param_schema: Map<String, Value>,
}

#[derive(Debug, Serialize)]
pub struct ProviderFeatures {
    pub txt2img: bool,
    pub img2img: bool,
    pub inpaint: bool,
    pub reference_image: bool,
    pub lora: bool,
    pub negative_prompt: bool,
    pub seed: bool,
}

pub struct UnifiedGenRequest {
    pub prompt: String,
    pub negative_prompt: Option<String>,
    pub width: u32,
    pub height: u32,
    pub seed: Option<u64>,
    pub source_image: Option<PathBuf>,
    pub mask_image: Option<PathBuf>,
    pub reference_images: Vec<PathBuf>,
    pub params: Map<String, Value>,
}

pub enum GeneratedImage {
    Url(Url),
    Bytes(Vec<u8>),
}

pub enum GenTaskHandle {
    Completed(Vec<GeneratedImage>),
    Queued(String),
}

pub enum GenTaskStatus {
    Queued,
    Running,
    Completed(Vec<GeneratedImage>),
    Failed(ProviderError),
}

pub struct KeyValidation {
    pub ok: bool,
    pub balance: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug)]
pub struct ProviderError {
    pub kind: ProviderErrorKind,
    pub message: String,
}

#[derive(Debug)]
pub enum ProviderErrorKind {
    Authentication,
    InsufficientBalance,
    ContentPolicy,
    InvalidDimensions,
    Timeout,
    Network,
    Service,
}

pub type ProviderFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, ProviderError>> + Send + 'a>>;

pub trait ImageProvider: Send + Sync {
    fn capabilities(&self) -> ProviderCapabilities;
    fn validate_key<'a>(&'a self, api_key: &'a str) -> ProviderFuture<'a, KeyValidation>;
    fn generate(&self, request: UnifiedGenRequest) -> ProviderFuture<'_, GenTaskHandle>;
    fn poll<'a>(&'a self, task_id: &'a str) -> ProviderFuture<'a, GenTaskStatus>;
}
