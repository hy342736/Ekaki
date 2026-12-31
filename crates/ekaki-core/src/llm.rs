use crate::context::CoreContext;
use crate::network::{is_loopback, HttpClientFactory};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use url::Url;

#[derive(Clone, Deserialize, Serialize)]
pub struct LlmConfig {
    base_url: String,
    model: String,
    #[serde(default)]
    api: LlmApi,
    #[serde(flatten)]
    limits: LlmModelOptions,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct LlmModelOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    context_window: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_output_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    compaction_threshold: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_levels: Option<BTreeMap<ReasoningLevel, String>>,
}

#[derive(Clone, Ord, PartialOrd, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ReasoningLevel {
    Off,
    Low,
    Medium,
    High,
}

#[derive(Deserialize)]
pub struct LlmProviderModelInput {
    id: Option<String>,
    model: String,
    display_name: String,
    #[serde(flatten)]
    limits: LlmModelOptions,
}

#[derive(Clone, Copy, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LlmApi {
    #[default]
    OpenaiCompletions,
    OpenaiResponses,
    AnthropicMessages,
    GoogleGenerativeAi,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LlmRole {
    Planner,
    Compiler,
}

#[derive(Serialize)]
pub struct LlmSettings {
    id: String,
    provider_id: String,
    name: String,
    display_name: Option<String>,
    config: LlmConfig,
    has_api_key: bool,
}

#[derive(Clone, Deserialize, Serialize)]
struct LlmService {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_id: Option<String>,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    config: LlmConfig,
    legacy_role: Option<LlmRole>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ImageService {
    id: String,
    name: String,
    base_url: String,
    model: String,
    #[serde(default)]
    api: Option<ImageApi>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ImageApi {
    OpenaiImages,
}

#[derive(Serialize)]
pub struct ImageServiceSettings {
    #[serde(flatten)]
    service: ImageService,
    has_api_key: bool,
}

#[derive(Default, Deserialize, Serialize)]
struct ApiServices {
    llm: Vec<LlmService>,
    images: Vec<ImageService>,
    planner: Option<String>,
    compiler: Option<String>,
}

#[derive(Serialize)]
pub struct LlmServiceList {
    active_id: Option<String>,
    services: Vec<LlmSettings>,
}

#[derive(Serialize)]
pub struct SavedLlmProvider {
    saved_provider_id: String,
    #[serde(flatten)]
    catalog: LlmServiceList,
}

static API_SETTINGS_WRITE: Mutex<()> = Mutex::new(());

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| "读取 API 配置失败：JSON 格式无效".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取 API 配置失败：{error}")),
    }
}

impl ApiServices {
    fn load(directory: &Path) -> Result<Self, String> {
        if let Some(services) = read_json(&directory.join("api-services.json"))? {
            return Ok(services);
        }
        let mut services = Self::default();
        for (role, id, file) in [
            (LlmRole::Planner, "legacy-planner", "llm.json"),
            (LlmRole::Compiler, "legacy-compiler", "llm-compiler.json"),
        ] {
            if let Some(config) = read_json::<LlmConfig>(&directory.join(file))? {
                services.llm.push(LlmService {
                    id: id.into(),
                    provider_id: None,
                    name: config.model.clone(),
                    display_name: None,
                    config,
                    legacy_role: Some(role),
                });
                *services.assignment_mut(role) = Some(id.into());
            }
        }
        Ok(services)
    }

    fn save(&self, directory: &Path) -> Result<(), String> {
        fs::create_dir_all(directory).map_err(|error| format!("无法创建配置目录：{error}"))?;
        let scratch = directory.join(format!("api-services-{}.tmp", uuid::Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(self).map_err(|error| error.to_string())?;
        fs::write(&scratch, bytes).map_err(|error| format!("无法保存 API 配置：{error}"))?;
        if let Err(error) = fs::rename(&scratch, directory.join("api-services.json")) {
            let _ = fs::remove_file(&scratch);
            return Err(format!("无法更新 API 配置：{error}"));
        }
        Ok(())
    }

    fn assignment(&self, role: LlmRole) -> Option<&str> {
        match role {
            LlmRole::Planner => self.planner.as_deref(),
            LlmRole::Compiler => self.compiler.as_deref(),
        }
    }

    fn assignment_mut(&mut self, role: LlmRole) -> &mut Option<String> {
        match role {
            LlmRole::Planner => &mut self.planner,
            LlmRole::Compiler => &mut self.compiler,
        }
    }

    fn active(&self, role: LlmRole) -> Option<&LlmService> {
        let id = self.assignment(role)?;
        self.llm.iter().find(|service| service.id == id)
    }

    fn list(&self, role: LlmRole) -> Result<LlmServiceList, String> {
        Ok(LlmServiceList {
            active_id: self.assignment(role).map(str::to_owned),
            services: self
                .llm
                .iter()
                .map(LlmService::settings)
                .collect::<Result<_, _>>()?,
        })
    }
}

fn validated_url(value: &str) -> Result<Url, String> {
    let url = Url::parse(value.trim()).map_err(|_| "无效的 API Base URL")?;
    if !(url.scheme() == "https" || (url.scheme() == "http" && is_loopback(&url)))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("API Base URL 应为 HTTPS 或本机 HTTP 地址，且不包含凭据、查询或片段".into());
    }
    Ok(url)
}

#[cfg(windows)]
fn key_entry(service: &str, account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(service, account).map_err(|e| format!("无法访问 Windows 凭据管理器：{e}"))
}

fn read_api_key(service: &str, account: &str) -> Result<Option<String>, String> {
    #[cfg(windows)]
    return match key_entry(service, account)?.get_password() {
        Ok(key) => Ok(Some(key)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("无法读取 Windows 凭据：{e}")),
    };
    #[cfg(not(windows))]
    {
        let _ = (service, account);
        Ok(None)
    }
}

fn save_api_key(service: &str, account: &str, key: Option<&str>) -> Result<bool, String> {
    if let Some(key) = key.map(str::trim).filter(|key| !key.is_empty()) {
        #[cfg(windows)]
        key_entry(service, account)?
            .set_password(key)
            .map_err(|e| format!("无法保存 Windows 凭据：{e}"))?;
        #[cfg(not(windows))]
        {
            let _ = key;
            return Err("此平台尚未接入系统凭据存储".into());
        }
    }
    Ok(read_api_key(service, account)?.is_some())
}

impl LlmService {
    fn provider_id(&self) -> &str {
        self.provider_id.as_deref().unwrap_or(&self.id)
    }

    fn credential(&self) -> (&'static str, String) {
        match self.legacy_role {
            Some(LlmRole::Planner) => ("Ekaki LLM", self.config.base_url.clone()),
            Some(LlmRole::Compiler) => ("Ekaki LLM Compiler", self.config.base_url.clone()),
            None => (
                "Ekaki Conversation API",
                format!("{}:{}", self.provider_id(), self.config.base_url),
            ),
        }
    }

    fn settings(&self) -> Result<LlmSettings, String> {
        let (service, account) = self.credential();
        Ok(LlmSettings {
            id: self.id.clone(),
            provider_id: self.provider_id().into(),
            name: self.name.clone(),
            display_name: self.display_name.clone(),
            config: self.config.clone(),
            has_api_key: read_api_key(service, &account)?.is_some(),
        })
    }
}

async fn read_llm_service(
    app: &CoreContext,
    role: LlmRole,
    service_id: Option<String>,
) -> Result<Option<LlmService>, String> {
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        let catalog = ApiServices::load(&directory)?;
        Ok(match service_id {
            Some(id) => catalog.llm.into_iter().find(|entry| entry.id == id),
            None => catalog.active(role).cloned(),
        })
    })
    .await
    .map_err(|_| "无法读取已保存的对话供应商")?
}

pub(crate) async fn active_endpoint(
    app: &CoreContext,
    role: LlmRole,
) -> Result<Option<Url>, String> {
    read_llm_service(app, role, None)
        .await?
        .map(|entry| validated_url(&entry.config.base_url))
        .transpose()
}

struct LlmConnection {
    endpoint: Url,
    config: LlmConfig,
    key: Option<String>,
}

async fn active_connection(app: &CoreContext, role: LlmRole) -> Result<LlmConnection, String> {
    let entry = read_llm_service(app, role, None)
        .await?
        .ok_or("请先配置此角色的对话供应商")?;
    let endpoint = validated_url(&entry.config.base_url)?;
    let (service, account) = entry.credential();
    let key = tokio::task::spawn_blocking(move || read_api_key(service, &account))
        .await
        .map_err(|_| "无法读取供应商凭据")??;
    Ok(LlmConnection {
        endpoint,
        config: entry.config,
        key,
    })
}

pub(crate) async fn check_setup_configuration(app: &CoreContext) -> Result<(), String> {
    let connection = active_connection(app, LlmRole::Planner).await?;
    if connection.key.is_none() && !is_loopback(&connection.endpoint) {
        return Err("当前对话供应商缺少 API Key".into());
    }
    Ok(())
}

impl LlmApi {
    fn authorize(
        self,
        mut request: reqwest::RequestBuilder,
        endpoint: &Url,
        key: Option<String>,
    ) -> Result<reqwest::RequestBuilder, String> {
        if key.is_none() && !is_loopback(endpoint) {
            return Err("请为此远程地址配置 API Key".into());
        }
        if matches!(self, Self::AnthropicMessages) {
            request = request.header("anthropic-version", "2023-06-01");
        }
        Ok(match (self, key) {
            (Self::OpenaiCompletions | Self::OpenaiResponses, Some(key)) => {
                request.bearer_auth(key)
            }
            (Self::AnthropicMessages, Some(key)) => request.header("x-api-key", key),
            (Self::GoogleGenerativeAi, Some(key)) => request.header("x-goog-api-key", key),
            (_, None) => request,
        })
    }

    fn tool_probe_body(self, model: &str) -> Value {
        let prompt = "Call the ping tool now.";
        let schema = json!({"type": "object", "properties": {}});
        match self {
            Self::OpenaiCompletions => json!({
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "tools": [{"type": "function", "function": {
                    "name": "ping", "description": "Check tool calling", "parameters": schema
                }}],
                "tool_choice": {"type": "function", "function": {"name": "ping"}}
            }),
            Self::OpenaiResponses => json!({
                "model": model,
                "input": prompt,
                "store": false,
                "tools": [{"type": "function", "name": "ping",
                    "description": "Check tool calling",
                    "parameters": { "type": "object", "properties": {}, "additionalProperties": false },
                    "strict": true
                }],
                "tool_choice": {"type": "function", "name": "ping"}
            }),
            Self::AnthropicMessages => json!({
                "model": model,
                "max_tokens": 64,
                "messages": [{"role": "user", "content": prompt}],
                "tools": [{"name": "ping", "description": "Check tool calling", "input_schema": schema}],
                "tool_choice": {"type": "tool", "name": "ping"}
            }),
            Self::GoogleGenerativeAi => json!({
                "contents": [{"role": "user", "parts": [{"text": prompt}]}],
                "tools": [{"functionDeclarations": [{"name": "ping", "description": "Check tool calling"}]}],
                "toolConfig": {"functionCallingConfig": {"mode": "ANY", "allowedFunctionNames": ["ping"]}}
            }),
        }
    }

    fn called_ping(self, response: &Value) -> bool {
        match self {
            Self::OpenaiCompletions => response["choices"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|choice| choice["message"]["tool_calls"].as_array())
                .flatten()
                .any(|call| call["type"] == "function" && call["function"]["name"] == "ping"),
            Self::OpenaiResponses => response["output"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|item| item["type"] == "function_call" && item["name"] == "ping"),
            Self::AnthropicMessages => response["content"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|block| block["type"] == "tool_use" && block["name"] == "ping"),
            Self::GoogleGenerativeAi => response["candidates"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|candidate| candidate["content"]["parts"].as_array())
                .flatten()
                .any(|part| part["functionCall"]["name"] == "ping"),
        }
    }
}

fn anthropic_api_base(endpoint: &Url) -> Url {
    let mut url = endpoint.clone();
    let path = url.path().trim_end_matches('/');
    if let Some(idx) = path.rfind('/') {
        if path[idx + 1..].eq_ignore_ascii_case("v1") {
            let owned = if idx == 0 {
                String::new()
            } else {
                path[..idx].to_owned()
            };
            url.set_path(&owned);
        }
    }
    url
}

pub(crate) async fn probe_tool_calling(app: &CoreContext, role: LlmRole) -> Result<bool, String> {
    let LlmConnection {
        endpoint,
        config,
        key,
    } = active_connection(app, role).await?;
    let mut url = if config.api == LlmApi::AnthropicMessages {
        anthropic_api_base(&endpoint)
    } else {
        endpoint.clone()
    };
    {
        let mut path = url.path_segments_mut().map_err(|_| "无效的 API Base URL")?;
        path.pop_if_empty();
        match config.api {
            LlmApi::OpenaiCompletions => path.extend(["chat", "completions"]),
            LlmApi::OpenaiResponses => path.push("responses"),
            LlmApi::AnthropicMessages => path.extend(["v1", "messages"]),
            LlmApi::GoogleGenerativeAi => {
                path.extend(["models", &format!("{}:generateContent", config.model)])
            }
        };
    }
    let client = HttpClientFactory::from_settings(app, &endpoint)?;
    let request = client
        .post(url)
        .json(&config.api.tool_probe_body(&config.model));
    let response = config
        .api
        .authorize(request, &endpoint, key)?
        .send()
        .await
        .map_err(|_| "工具调用测试无法连接供应商，请检查网络设置")?;
    let status = response.status();
    if !status.is_success() {
        let hint = match status.as_u16() {
            401 | 403 => "，请检查 API Key 和模型权限",
            404 => "，请检查 Base URL 和模型 ID",
            429 => "，请检查额度或稍后重试",
            _ => "",
        };
        return Err(format!("供应商拒绝工具调用测试（HTTP {status}）{hint}"));
    }
    let response: Value = response
        .json()
        .await
        .map_err(|_| "工具调用测试收到无效的 JSON 响应")?;
    Ok(config.api.called_ping(&response))
}

pub async fn get_llm_settings(
    app: CoreContext,
    role: Option<LlmRole>,
) -> Result<Option<LlmSettings>, String> {
    let role = role.unwrap_or(LlmRole::Planner);
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        ApiServices::load(&directory)?
            .active(role)
            .map(LlmService::settings)
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn list_llm_services(app: CoreContext, role: LlmRole) -> Result<LlmServiceList, String> {
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || ApiServices::load(&directory)?.list(role))
        .await
        .map_err(|error| error.to_string())?
}

pub async fn save_llm_provider(
    app: CoreContext,
    provider_id: Option<String>,
    name: String,
    base_url: String,
    api: LlmApi,
    models: Vec<LlmProviderModelInput>,
    api_key: Option<String>,
    role: LlmRole,
) -> Result<SavedLlmProvider, String> {
    let url = validated_url(&base_url)?;
    let base_url = url.as_str().trim_end_matches('/').to_owned();
    let name = name.trim();
    if name.is_empty() || models.is_empty() {
        return Err("请填写供应商名称并添加至少一个模型".into());
    }
    let name = name.to_owned();
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        let _write = API_SETTINGS_WRITE
            .lock()
            .map_err(|error| error.to_string())?;
        let mut catalog = ApiServices::load(&directory)?;
        let previous = provider_id
            .as_deref()
            .map(|id| {
                catalog
                    .llm
                    .iter()
                    .find(|entry| entry.provider_id() == id)
                    .ok_or("对话供应商不存在")
            })
            .transpose()?;
        let legacy_role = previous.and_then(|entry| entry.legacy_role);
        let provider_id = provider_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let mut model_ids = HashSet::new();
        let mut entry_ids = HashSet::new();
        let mut entries = Vec::with_capacity(models.len());
        for model in models {
            let model_id = model.model.trim();
            if model_id.is_empty() || !model_ids.insert(model_id.to_owned()) {
                return Err("模型 ID 必填且在同一供应商内不可重复".into());
            }
            if api == LlmApi::GoogleGenerativeAi
                && !model_id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
            {
                return Err("Gemini 模型 ID 应为模型名，例如 gemini-2.5-flash".into());
            }
            let limits = model.limits;
            if limits.context_window == Some(0)
                || limits.max_output_tokens == Some(0)
                || limits.max_output_tokens.unwrap_or(2048) >= limits.context_window.unwrap_or(8192)
            {
                return Err("上下文窗口须大于最大输出 token 数，且两者均须为正整数".into());
            }
            let input_budget =
                limits.context_window.unwrap_or(8192) - limits.max_output_tokens.unwrap_or(2048);
            if limits
                .compaction_threshold
                .is_some_and(|threshold| threshold == 0 || threshold > input_budget)
            {
                return Err(
                    "自动压缩阈值须为正整数，且不能超过上下文窗口减去最大输出 token 数".into(),
                );
            }
            if limits
                .reasoning_levels
                .as_ref()
                .is_some_and(|levels| levels.values().any(|value| value.trim().is_empty()))
            {
                return Err("请填写推理档位的 API 参数值".into());
            }
            let id = model.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            if !entry_ids.insert(id.clone())
                || catalog
                    .llm
                    .iter()
                    .any(|entry| entry.id == id && entry.provider_id() != provider_id)
            {
                return Err("模型配置 ID 不属于当前供应商或重复".into());
            }
            let display_name = model.display_name.trim();
            entries.push(LlmService {
                id,
                provider_id: Some(provider_id.clone()),
                name: name.clone(),
                display_name: (!display_name.is_empty()).then(|| display_name.to_owned()),
                config: LlmConfig {
                    base_url: base_url.clone(),
                    model: model_id.into(),
                    api,
                    limits,
                },
                legacy_role,
            });
        }
        let (service, account) = entries[0].credential();
        if !save_api_key(service, &account, api_key.as_deref())? && !is_loopback(&url) {
            return Err("请为此远程地址配置 API Key".into());
        }
        let first = entries[0].id.clone();
        for assigned_role in [LlmRole::Planner, LlmRole::Compiler] {
            if catalog.active(assigned_role).is_some_and(|entry| {
                entry.provider_id() == provider_id && !entry_ids.contains(&entry.id)
            }) {
                *catalog.assignment_mut(assigned_role) = Some(first.clone());
            }
        }
        if catalog.assignment(role).is_none() {
            *catalog.assignment_mut(role) = Some(first);
        }
        catalog
            .llm
            .retain(|entry| entry.provider_id() != provider_id);
        catalog.llm.extend(entries);
        catalog.save(&directory)?;
        Ok(SavedLlmProvider {
            saved_provider_id: provider_id,
            catalog: catalog.list(role)?,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn delete_llm_provider(
    app: CoreContext,
    provider_id: String,
    role: LlmRole,
) -> Result<LlmServiceList, String> {
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        let _write = API_SETTINGS_WRITE
            .lock()
            .map_err(|error| error.to_string())?;
        let mut catalog = ApiServices::load(&directory)?;
        for assigned_role in [LlmRole::Planner, LlmRole::Compiler] {
            if catalog
                .active(assigned_role)
                .is_some_and(|entry| entry.provider_id() == provider_id)
            {
                *catalog.assignment_mut(assigned_role) = None;
            }
        }
        catalog
            .llm
            .retain(|entry| entry.provider_id() != provider_id);
        catalog.save(&directory)?;
        catalog.list(role)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn fetch_llm_models(
    app: CoreContext,
    provider_id: Option<String>,
    base_url: String,
    api: LlmApi,
    api_key: Option<String>,
) -> Result<Vec<String>, String> {
    let endpoint = validated_url(&base_url)?;
    let mut key = api_key
        .map(|key| key.trim().to_owned())
        .filter(|key| !key.is_empty());
    if key.is_none() {
        if let Some(id) = provider_id {
            let directory = app.config_dir.clone();
            let base_url = endpoint.as_str().trim_end_matches('/').to_owned();
            key = tokio::task::spawn_blocking(move || {
                let catalog = ApiServices::load(&directory)?;
                let Some(entry) = catalog.llm.iter().find(|entry| {
                    entry.provider_id() == id
                        && entry.config.base_url.trim_end_matches('/') == base_url
                }) else {
                    return Ok::<_, String>(None);
                };
                let (service, account) = entry.credential();
                read_api_key(service, &account)
            })
            .await
            .map_err(|error| error.to_string())??;
        }
    }
    let mut url = if api == LlmApi::AnthropicMessages {
        anthropic_api_base(&endpoint)
    } else {
        endpoint.clone()
    };
    {
        let mut segments = url.path_segments_mut().map_err(|_| "无效的 API Base URL")?;
        segments.pop_if_empty();
        if api == LlmApi::AnthropicMessages {
            segments.push("v1");
        }
        segments.push("models");
    }
    let client = HttpClientFactory::from_settings(&app, &endpoint)?;
    let response = api
        .authorize(client.get(url), &endpoint, key)?
        .send()
        .await
        .map_err(|error| format!("获取模型目录失败：{}", error.without_url()))?;
    if !response.status().is_success() {
        return Err(format!("获取模型目录失败（HTTP {}）", response.status()));
    }
    let response: Value = response
        .json()
        .await
        .map_err(|_| "模型目录响应不是有效 JSON")?;
    let (list, field) = if api == LlmApi::GoogleGenerativeAi {
        ("models", "name")
    } else {
        ("data", "id")
    };
    let models = response[list]
        .as_array()
        .ok_or("供应商未返回兼容的模型目录")?;
    let mut ids = Vec::new();
    for model in models {
        if api == LlmApi::GoogleGenerativeAi
            && !model["supportedGenerationMethods"]
                .as_array()
                .is_some_and(|methods| methods.iter().any(|method| method == "generateContent"))
        {
            continue;
        }
        let id = model[field].as_str().ok_or("供应商返回了无效的模型 ID")?;
        ids.push(
            id.strip_prefix("models/")
                .filter(|_| api == LlmApi::GoogleGenerativeAi)
                .unwrap_or(id)
                .to_owned(),
        );
    }
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

pub async fn select_llm_service(
    app: CoreContext,
    role: LlmRole,
    id: Option<String>,
) -> Result<(), String> {
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        let _write = API_SETTINGS_WRITE
            .lock()
            .map_err(|error| error.to_string())?;
        let mut catalog = ApiServices::load(&directory)?;
        if id
            .as_ref()
            .is_some_and(|id| !catalog.llm.iter().any(|entry| &entry.id == id))
        {
            return Err("对话供应商不存在".into());
        }
        *catalog.assignment_mut(role) = id;
        catalog.save(&directory)
    })
    .await
    .map_err(|e| e.to_string())?
}

impl ImageService {
    fn credential_account(&self) -> String {
        format!("{}:{}", self.id, self.base_url)
    }
}

pub async fn list_image_services(app: CoreContext) -> Result<Vec<ImageServiceSettings>, String> {
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        ApiServices::load(&directory)?
            .images
            .into_iter()
            .map(|service| {
                let has_api_key =
                    read_api_key("Ekaki Image API", &service.credential_account())?.is_some();
                Ok(ImageServiceSettings {
                    service,
                    has_api_key,
                })
            })
            .collect()
    })
    .await
    .map_err(|error| error.to_string())?
}

pub async fn save_image_service(
    app: CoreContext,
    id: Option<String>,
    name: String,
    base_url: String,
    model: String,
    api_key: Option<String>,
    api: Option<ImageApi>,
) -> Result<ImageServiceSettings, String> {
    let url = validated_url(&base_url)?;
    let name = name.trim().to_owned();
    if name.is_empty() {
        return Err("请填写图片供应商名称".into());
    }
    let model = model.trim().to_owned();
    if api.is_some() && model.is_empty() {
        return Err("请填写图片模型 ID".into());
    }
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        let _write = API_SETTINGS_WRITE
            .lock()
            .map_err(|error| error.to_string())?;
        let mut catalog = ApiServices::load(&directory)?;
        let previous = id
            .as_deref()
            .map(|id| {
                catalog
                    .images
                    .iter()
                    .position(|entry| entry.id == id)
                    .ok_or("图片供应商不存在")
            })
            .transpose()?;
        let service = ImageService {
            id: id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            name,
            base_url: url.as_str().trim_end_matches('/').to_owned(),
            model,
            api,
        };
        let has_api_key = save_api_key(
            "Ekaki Image API",
            &service.credential_account(),
            api_key.as_deref(),
        )?;
        if let Some(index) = previous {
            catalog.images[index] = service.clone();
        } else {
            catalog.images.push(service.clone());
        }
        catalog.save(&directory)?;
        Ok(ImageServiceSettings {
            service,
            has_api_key,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) struct ImageConnection {
    pub(crate) endpoint: Url,
    pub(crate) model: String,
    pub(crate) key: Option<String>,
}

pub(crate) async fn image_service_exists(app: &CoreContext, id: String) -> Result<bool, String> {
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        Ok(ApiServices::load(&directory)?
            .images
            .iter()
            .any(|service| service.id == id))
    })
    .await
    .map_err(|_| "无法读取图片供应商配置")?
}

pub(crate) async fn image_connection(
    app: &CoreContext,
    id: String,
    expected_model: String,
) -> Result<ImageConnection, String> {
    let directory = app.config_dir.clone();
    tokio::task::spawn_blocking(move || {
        let catalog = ApiServices::load(&directory)?;
        let service = catalog
            .images
            .into_iter()
            .find(|entry| entry.id == id)
            .ok_or("图片供应商不存在")?;
        match service.api {
            Some(ImageApi::OpenaiImages) => {}
            None => return Err("请在设置中选择此图片供应商的接口类型".into()),
        }
        if service.model != expected_model {
            return Err("此图片供应商的模型已更改，请在输入栏重新选择后提交".into());
        }
        Ok(ImageConnection {
            endpoint: validated_url(&service.base_url)?,
            key: read_api_key("Ekaki Image API", &service.credential_account())?,
            model: service.model,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Deserialize)]
pub struct LlmFetchRequest {
    url: String,
    body: serde_json::Value,
    #[serde(rename = "proxy")]
    _proxy: Option<String>,
    role: Option<LlmRole>,
    service_id: Option<String>,
    session_id: Option<String>,
    relay_session_id: Option<String>,
    #[serde(default)]
    session_affinity: Option<String>,
    thread_id: Option<String>,
    client_request_id: Option<String>,
    turn_state: Option<String>,
}

pub async fn fetch_llm_completion(
    app: CoreContext,
    request: LlmFetchRequest,
) -> Result<axum::response::Response, String> {
    let role = request.role.unwrap_or(LlmRole::Planner);
    let entry = read_llm_service(&app, role, request.service_id)
        .await?
        .ok_or("请先配置 Ekaki 对话模型")?;
    let (service, account) = entry.credential();
    let config = entry.config;
    let endpoint = validated_url(&config.base_url)?;
    let request_endpoint = if config.api == LlmApi::AnthropicMessages {
        anthropic_api_base(&endpoint)
    } else {
        endpoint.clone()
    };
    let base = request_endpoint.as_str().trim_end_matches('/');
    let completion_url = match config.api {
        LlmApi::OpenaiCompletions => format!("{base}/chat/completions"),
        LlmApi::OpenaiResponses => format!("{base}/responses"),
        LlmApi::AnthropicMessages => format!("{base}/v1/messages?beta=true"),
        LlmApi::GoogleGenerativeAi => format!(
            "{base}/models/{}:streamGenerateContent?alt=sse",
            config.model
        ),
    };
    if request.url != completion_url
        || (!matches!(config.api, LlmApi::GoogleGenerativeAi)
            && request
                .body
                .get("model")
                .and_then(serde_json::Value::as_str)
                != Some(config.model.as_str()))
    {
        return Err("LLM 请求与保存的地址或模型配置不一致".into());
    }
    let api_key = tokio::task::spawn_blocking(move || read_api_key(service, &account))
        .await
        .map_err(|e| e.to_string())??;
    let client = HttpClientFactory::from_settings(&app, &endpoint)?;
    let mut last_detail = String::new();
    let mut sent_response = None;
    for attempt in 0..2 {
        let mut outgoing = config.api.authorize(
            client.post(&completion_url).json(&request.body),
            &endpoint,
            api_key.clone(),
        )?;
        if matches!(config.api, LlmApi::OpenaiResponses | LlmApi::OpenaiCompletions) {
            for (name, value) in [
                ("session-id", request.session_id.as_deref()),
                ("x-session-id", request.relay_session_id.as_deref()),
                ("x-session-affinity", request.session_affinity.as_deref()),
                ("thread-id", request.thread_id.as_deref()),
                ("x-client-request-id", request.client_request_id.as_deref()),
            ] {
                if let Some(value) = value {
                    outgoing = outgoing.header(name, value);
                }
            }
        }
        if config.api == LlmApi::OpenaiResponses {
            if let Some(value) = request.turn_state.as_deref() {
                outgoing = outgoing.header("x-codex-turn-state", value);
            }
        }
        match outgoing.send().await {
            Ok(resp) => {
                if attempt == 0 && matches!(resp.status().as_u16(), 502 | 503 | 504) {
                    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                    continue;
                }
                sent_response = Some(resp);
                break;
            }
            Err(e) => {
                let retryable = attempt == 0 && (e.is_connect() || e.is_request() || e.is_timeout());
                last_detail = format_reqwest_error(e);
                if retryable {
                    tokio::time::sleep(std::time::Duration::from_millis(450)).await;
                    continue;
                }
                break;
            }
        }
    }
    let response = match sent_response {
        Some(resp) => resp,
        None => {
            crate::logging::record(
                "ERROR",
                &format!("fetch_llm_completion: {}", crate::logging::redact(&last_detail)),
            );
            return Err(format!("LLM 请求失败：{last_detail}"));
        }
    };
    let mut result =
        axum::http::Response::builder().header("x-upstream-status", response.status().as_str());
    if let Some(content_type) = response.headers().get(reqwest::header::CONTENT_TYPE) {
        result = result.header("x-upstream-content-type", content_type);
    }
    if config.api == LlmApi::OpenaiResponses {
        if let Some(state) = response.headers().get("x-codex-turn-state") {
            result = result.header("x-codex-turn-state", state);
        }
    }
    result
        .body(axum::body::Body::from_stream(response.bytes_stream()))
        .map_err(|e| e.to_string())
}

fn format_reqwest_error(err: reqwest::Error) -> String {
    let class = if err.is_timeout() && err.is_connect() {
        "连接超时"
    } else if err.is_timeout() {
        "读取响应超时"
    } else if err.is_connect() {
        "连接失败"
    } else {
        "发送请求失败"
    };
    let mut sources = Vec::new();
    let mut cur: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(&err);
    let mut depth = 0usize;
    while let Some(source) = cur {
        if depth >= 4 {
            break;
        }
        let text = crate::logging::redact(&source.to_string());
        if !text.is_empty() && !sources.iter().any(|existing| existing == &text) {
            sources.push(text);
        }
        cur = source.source();
        depth += 1;
    }
    let head = crate::logging::redact(&err.without_url().to_string());
    let mut parts = vec![head];
    for s in sources {
        if !parts.iter().any(|existing| existing == &s) {
            parts.push(s);
        }
    }
    format!("{class}（{}）", parts.join(" -> "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn format_reqwest_error_includes_source_and_redacts_secrets() {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_millis(200))
            .build()
            .unwrap();
        let err = client.get("http://127.0.0.1:1/v1/responses").send().await.unwrap_err();
        let msg = format_reqwest_error(err);
        assert!(msg.contains("连接失败") || msg.contains("超时") || msg.contains("发送请求失败"), "{msg}");
        assert!(!msg.contains("127.0.0.1:1/v1/responses"), "{msg}");
        let secret_msg = crate::logging::redact("Bearer sk-test-secret-12345678");
        assert_eq!(secret_msg, "[敏感信息已隐藏]");
    }

    #[test]
    fn existing_service_keeps_its_credential_when_grouped() {
        let mut old: LlmService = serde_json::from_value(json!({
            "id": "saved-model",
            "name": "Relay",
            "config": { "base_url": "https://relay.example/v1", "model": "flash" }
        }))
        .unwrap();
        assert_eq!(old.provider_id(), "saved-model");
        let original_credential = old.credential();
        old.provider_id = Some("saved-model".into());
        old.id = "another-model".into();
        assert_eq!(old.credential(), original_credential);
        assert_eq!(old.config.limits.context_window, None);
        assert_eq!(old.config.limits.compaction_threshold, None);
    }

    #[test]
    fn model_options_round_trip_in_flat_config() {
        let config = json!({
            "base_url": "https://relay.example/v1",
            "model": "flash",
            "api": "openai-completions",
            "context_window": 300000,
            "max_output_tokens": 32000,
            "compaction_threshold": 200000,
            "reasoning_levels": { "low": "low", "high": "max" }
        });
        let parsed: LlmConfig = serde_json::from_value(config.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), config);
    }

    #[test]
    fn fetch_request_accepts_optional_session_affinity() {
        let req: LlmFetchRequest = serde_json::from_value(json!({
            "url": "https://relay.example/v1/chat/completions",
            "body": { "model": "deepseek-flash" },
            "session_id": "sess-1",
            "relay_session_id": "sess-1",
            "session_affinity": "sess-1",
            "thread_id": "sess-1",
            "client_request_id": "sess-1"
        }))
        .unwrap();
        assert_eq!(req.session_affinity.as_deref(), Some("sess-1"));
        assert_eq!(req.relay_session_id.as_deref(), Some("sess-1"));
        let legacy: LlmFetchRequest = serde_json::from_value(json!({
            "url": "https://relay.example/v1/chat/completions",
            "body": { "model": "deepseek-flash" }
        }))
        .unwrap();
        assert!(legacy.session_affinity.is_none());
    }

    #[test]
    fn tool_probe_matches_supported_protocols() {
        let openai = LlmApi::OpenaiCompletions;
        let body = openai.tool_probe_body("model");
        assert_eq!(body["model"], "model");
        assert_eq!(body["tools"][0]["function"]["parameters"]["type"], "object");
        assert_eq!(body["tool_choice"]["function"]["name"], "ping");
        assert!(
            openai.called_ping(&json!({"choices": [{"message": {"tool_calls": [
                {"type": "function", "function": {"name": "ping", "arguments": "{}"}}
            ]}}]}))
        );
        assert!(!openai.called_ping(&json!({"choices": [{"message": {"content": "ping"}}]})));

        let responses = LlmApi::OpenaiResponses;
        let body = responses.tool_probe_body("model");
        assert_eq!(body["input"], "Call the ping tool now.");
        assert_eq!(
            body["tool_choice"],
            json!({"type": "function", "name": "ping"})
        );
        assert_eq!(body["store"], false);
        assert!(responses.called_ping(&json!({"output": [
            {"type": "function_call", "name": "ping", "arguments": "{}"}
        ]})));
        assert!(!responses.called_ping(&json!({"output": [
            {"type": "message", "content": [{"type": "output_text", "text": "ping"}]}
        ]})));

        let anthropic = LlmApi::AnthropicMessages;
        let body = anthropic.tool_probe_body("model");
        assert_eq!(body["model"], "model");
        assert_eq!(body["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(body["tool_choice"], json!({"type": "tool", "name": "ping"}));
        assert!(anthropic.called_ping(&json!({"content": [
            {"type": "tool_use", "name": "ping", "input": {}}
        ]})));
        assert!(!anthropic.called_ping(&json!({"content": [{"type": "text", "text": "ping"}]})));

        let gemini = LlmApi::GoogleGenerativeAi;
        let body = gemini.tool_probe_body("model");
        assert_eq!(body["tools"][0]["functionDeclarations"][0]["name"], "ping");
        assert_eq!(
            body["toolConfig"]["functionCallingConfig"]["allowedFunctionNames"],
            json!(["ping"])
        );
        assert!(
            gemini.called_ping(&json!({"candidates": [{"content": {"parts": [
                {"functionCall": {"name": "ping", "args": {}}}
            ]}}]}))
        );
        assert!(!gemini
            .called_ping(&json!({"candidates": [{"content": {"parts": [{"text": "ping"}]}}]})));
    }

    #[test]
    fn loads_existing_roles_and_keeps_service_categories_separate_after_saving() {
        let directory =
            std::env::temp_dir().join(format!("ekaki-services-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        fs::write(
            directory.join("llm.json"),
            br#"{"base_url":"http://127.0.0.1:11434/v1","model":"original-chat"}"#,
        )
        .unwrap();
        fs::write(
            directory.join("llm-compiler.json"),
            br#"{"base_url":"http://127.0.0.1:1234/v1","model":"original-compiler"}"#,
        )
        .unwrap();
        let mut catalog = ApiServices::load(&directory).unwrap();
        assert_eq!(
            catalog.active(LlmRole::Planner).unwrap().credential().0,
            "Ekaki LLM"
        );
        assert_eq!(
            catalog.active(LlmRole::Compiler).unwrap().config.model,
            "original-compiler"
        );

        let mut second = catalog.llm[0].clone();
        second.id = "another-account".into();
        second.display_name = Some("主力策划".into());
        second.config.model = "second-chat".into();
        second.legacy_role = None;
        catalog.llm.push(second);
        *catalog.assignment_mut(LlmRole::Planner) = Some("another-account".into());
        *catalog.assignment_mut(LlmRole::Compiler) = None;
        for id in ["first-picture", "second-picture"] {
            catalog.images.push(ImageService {
                id: id.into(),
                name: id.into(),
                base_url: "http://127.0.0.1:9000".into(),
                model: String::new(),
                api: None,
            });
        }
        catalog.save(&directory).unwrap();
        catalog.save(&directory).unwrap();
        let reloaded = ApiServices::load(&directory).unwrap();
        fs::remove_dir_all(directory).unwrap();

        assert_eq!(
            reloaded.active(LlmRole::Planner).unwrap().config.model,
            "second-chat"
        );
        assert_eq!(
            reloaded
                .active(LlmRole::Planner)
                .unwrap()
                .display_name
                .as_deref(),
            Some("主力策划")
        );
        assert!(reloaded.llm[0].display_name.is_none());
        assert!(reloaded.active(LlmRole::Compiler).is_none());
        assert_eq!(reloaded.llm.len(), 3);
        assert_eq!(reloaded.images.len(), 2);
        assert_ne!(reloaded.llm[0].credential(), reloaded.llm[2].credential());
        assert_ne!(
            reloaded.images[0].credential_account(),
            reloaded.images[1].credential_account()
        );
    }

    #[test]
    fn anthropic_api_base_strips_single_trailing_v1_segment() {
        for (raw, expected) in [
            ("https://api.anthropic.com", "https://api.anthropic.com"),
            ("https://api.example.com/v1", "https://api.example.com"),
            ("https://api.example.com/v1/", "https://api.example.com"),
            ("https://api.example.com/V1", "https://api.example.com"),
            ("https://relay.example.com/anthropic/v1", "https://relay.example.com/anthropic"),
            ("https://relay.example.com/v1beta", "https://relay.example.com/v1beta"),
        ] {
            let parsed = Url::parse(raw).unwrap();
            let normalized = anthropic_api_base(&parsed);
            assert_eq!(normalized.as_str().trim_end_matches('/'), expected, "raw={raw}");
        }
    }
}
