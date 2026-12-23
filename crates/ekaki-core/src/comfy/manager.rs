use crate::comfy::normalize_endpoint;
use crate::context::CoreContext;
use crate::network::{is_loopback, HttpClientFactory};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    time::Duration,
};
use url::Url;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ManagerApiVersion {
    Classic,
    V2,
}

impl ManagerApiVersion {
    fn queue_paths(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::V2 => (
                "/v2/manager/queue/status",
                "/v2/manager/queue/task",
                "/v2/manager/queue/start",
            ),
            Self::Classic => (
                "/manager/queue/status",
                "/manager/queue/install",
                "/manager/queue/start",
            ),
        }
    }

    fn install_payload(self, package_id: &str, ui_id: &str) -> Value {
        match self {
            Self::V2 => json!({
                "kind": "install", "client_id": "ekaki", "ui_id": ui_id,
                "params": { "id": package_id, "version": "latest", "selected_version": "latest", "mode": "local", "channel": "default" }
            }),
            Self::Classic => json!({
                "id": package_id, "ui_id": ui_id, "version": "latest", "selected_version": "latest", "channel": "default", "mode": "local"
            }),
        }
    }

    fn is_queue_busy(self, status: &ManagerQueueStatus) -> bool {
        let pending = match self {
            Self::V2 => status.total_count > 0,
            Self::Classic => status.total_count > status.done_count,
        };
        status.is_processing || status.in_progress_count > 0 || pending
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagerPackageCandidate {
    pub raw_key: String,
    pub package_id: Option<String>,
    pub title: String,
    pub source_kind: &'static str,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MissingNodeResolution {
    pub class_type: String,
    pub status: &'static str,
    pub package_id: Option<String>,
    pub title: Option<String>,
    pub source_kind: &'static str,
    pub candidates: Vec<ManagerPackageCandidate>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagerInstallablePackage {
    pub package_id: String,
    pub title: String,
    pub source_kind: &'static str,
    pub node_types: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagerLookupReport {
    pub available: bool,
    pub api_version: Option<ManagerApiVersion>,
    pub can_install: bool,
    pub install_disabled_reason: Option<String>,
    pub error: Option<String>,
    pub installable_packages: Vec<ManagerInstallablePackage>,
    pub resolutions: Vec<MissingNodeResolution>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagerQueueStatus {
    pub available: bool,
    pub api_version: Option<ManagerApiVersion>,
    pub total_count: u64,
    pub done_count: u64,
    pub in_progress_count: u64,
    pub is_processing: bool,
    pub tasks: HashMap<String, InstallTaskResult>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct InstallTaskResult {
    pub success: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagerPackageInstallOutcome {
    pub package_id: String,
    pub task_id: Option<String>,
    pub title: String,
    pub queued: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagerInstallResult {
    pub status: &'static str,
    pub api_version: ManagerApiVersion,
    pub queue_started: bool,
    pub outcomes: Vec<ManagerPackageInstallOutcome>,
    pub message: String,
    pub restart_required: bool,
    pub next_steps: Vec<String>,
}

trait ManagerHttp: Sync {
    fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> impl Future<Output = Result<(StatusCode, String), String>> + Send;
}

impl ManagerHttp for (&reqwest::Client, &Url) {
    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(StatusCode, String), String> {
        let url = Url::parse(&format!("{}{path}", self.1.as_str().trim_end_matches('/')))
            .map_err(|_| "无法构造 ComfyUI-Manager 接口地址".to_string())?;
        let timeout = Duration::from_secs(if method == Method::GET { 6 } else { 10 });
        let mut req = self.0.request(method, url);
        if let Some(payload) = body {
            req = req.json(payload);
        }
        tokio::time::timeout(timeout, async {
            let resp = req
                .send()
                .await
                .map_err(|e| format!("请求 ComfyUI-Manager 失败：{}", e.without_url()))?;
            let status = resp.status();
            let text = resp
                .text()
                .await
                .map_err(|e| format!("读取 ComfyUI-Manager 响应失败：{}", e.without_url()))?;
            Ok::<_, String>((status, text))
        })
        .await
        .map_err(|_| "连接 ComfyUI-Manager 超时".to_string())?
    }
}

pub fn is_pure_registry_package_id(raw: &str) -> bool {
    let b = raw.as_bytes();
    !b.is_empty()
        && b[0].is_ascii_alphanumeric()
        && !raw.contains("..")
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

fn classify_source_kind(raw: &str) -> &'static str {
    if is_pure_registry_package_id(raw) {
        return "registry";
    }
    let lower = raw.to_ascii_lowercase();
    if raw.contains(['/', '\\'])
        || ["git@", "http:", "https:", "ssh:", "git:", "www."]
            .iter()
            .any(|p| lower.starts_with(p))
    {
        "url"
    } else {
        "unknown"
    }
}

fn clean_base_url(endpoint: &str) -> Result<Url, String> {
    let t = endpoint.trim();
    let candidate = if t.contains("://") {
        t.trim_end_matches('/').to_string()
    } else {
        normalize_endpoint(t)
    };
    let mut url = Url::parse(&candidate).map_err(|_| "无效的 ComfyUI 地址".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err("ComfyUI 地址必须使用 HTTP 或 HTTPS 协议".into());
    }
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn validate_loopback_endpoint(endpoint: &str) -> Result<Url, String> {
    let url = clean_base_url(endpoint)?;
    if !is_loopback(&url) {
        return Err(
            "仅允许向本机回环地址（127.0.0.1 / localhost / ::1）的 ComfyUI-Manager 提交安装".into(),
        );
    }
    Ok(url)
}

fn connect(app: &CoreContext, endpoint: &str) -> Result<(reqwest::Client, Url), String> {
    let base = clean_base_url(endpoint)?;
    Ok((HttpClientFactory::from_settings(app, &base)?, base))
}

fn dedup_non_empty(items: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    items
        .iter()
        .filter(|s| !s.is_empty() && seen.insert(s.as_str()))
        .cloned()
        .collect()
}

async fn get_with_fallback(
    http: &impl ManagerHttp,
    v2: &str,
    classic: &str,
    label: &str,
) -> Result<(ManagerApiVersion, String), String> {
    let (status, body) = http.send(Method::GET, v2, None).await?;
    if status.is_success() {
        return Ok((ManagerApiVersion::V2, body));
    }
    if !matches!(
        status,
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
    ) {
        return Err(format!(
            "ComfyUI-Manager {label}接口返回 HTTP {}",
            status.as_u16()
        ));
    }
    let (status, body) = http.send(Method::GET, classic, None).await?;
    if status.is_success() {
        return Ok((ManagerApiVersion::Classic, body));
    }
    if matches!(
        status,
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
    ) {
        return Err(format!("未检测到 ComfyUI-Manager {label}接口（404/405）"));
    }
    Err(format!(
        "ComfyUI-Manager {label}接口返回 HTTP {}",
        status.as_u16()
    ))
}

async fn post_accepted(
    http: &impl ManagerHttp,
    path: &str,
    payload: &Value,
    action: &str,
) -> Result<(), String> {
    let (status, body) = http.send(Method::POST, path, Some(payload)).await?;
    if matches!(status.as_u16(), 200 | 201) {
        return Ok(());
    }
    let redacted = crate::logging::redact(body.trim());
    let mut chars = redacted.chars();
    let snippet: String = chars.by_ref().take(200).collect();
    let suffix = if chars.next().is_some() { "…" } else { "" };
    if snippet.is_empty() {
        Err(format!("{action}（HTTP {}）", status.as_u16()))
    } else {
        Err(format!(
            "{action}（HTTP {}）：{snippet}{suffix}",
            status.as_u16()
        ))
    }
}

async fn fetch_mappings(
    http: &impl ManagerHttp,
) -> Result<(ManagerApiVersion, Map<String, Value>), String> {
    let (ver, body) = get_with_fallback(
        http,
        "/v2/customnode/getmappings?mode=local",
        "/customnode/getmappings?mode=local",
        "节点映射",
    )
    .await?;
    let parsed: Value =
        serde_json::from_str(&body).map_err(|_| "ComfyUI-Manager 节点映射返回无效 JSON")?;
    Ok((
        ver,
        parsed
            .as_object()
            .cloned()
            .ok_or("ComfyUI-Manager 节点映射格式异常（期望 JSON 对象）")?,
    ))
}

fn parse_queue_status(
    version: ManagerApiVersion,
    body: &str,
) -> Result<ManagerQueueStatus, String> {
    #[derive(Deserialize)]
    struct Raw {
        total_count: u64,
        done_count: u64,
        #[serde(default)]
        in_progress_count: Option<u64>,
        is_processing: bool,
    }
    let r: Raw =
        serde_json::from_str(body).map_err(|_| "ComfyUI-Manager 队列状态返回无法解析的 JSON")?;
    Ok(ManagerQueueStatus {
        available: true,
        api_version: Some(version),
        total_count: r.total_count,
        done_count: r.done_count,
        in_progress_count: r.in_progress_count.unwrap_or(0),
        is_processing: r.is_processing,
        tasks: HashMap::new(),
        error: None,
    })
}

async fn read_install_history(
    http: &impl ManagerHttp,
    task_ids: &[String],
) -> Result<HashMap<String, InstallTaskResult>, String> {
    let (status, body) = http
        .send(
            Method::GET,
            "/v2/manager/queue/history?client_id=ekaki",
            None,
        )
        .await?;
    if !status.is_success() {
        return Err(format!("无法查询安装结果（HTTP {}）", status.as_u16()));
    }
    #[derive(Deserialize)]
    struct History {
        history: HashMap<String, Task>,
    }
    #[derive(Deserialize)]
    struct Task {
        status: Option<TaskStatus>,
        result: String,
    }
    #[derive(Deserialize)]
    struct TaskStatus {
        completed: bool,
        status_str: String,
    }
    let data: History = serde_json::from_str(&body).map_err(|_| "Manager 安装记录格式异常")?;
    let mut results = HashMap::new();
    for id in task_ids {
        let Some(task) = data.history.get(id) else {
            continue;
        };
        let Some(status) = task.status.as_ref().filter(|s| s.completed) else {
            continue;
        };
        results.insert(
            id.clone(),
            InstallTaskResult {
                success: status.status_str == "success",
                message: crate::logging::redact(&task.result)
                    .chars()
                    .take(240)
                    .collect(),
            },
        );
    }
    Ok(results)
}

async fn probe_queue_status_with(http: &impl ManagerHttp) -> ManagerQueueStatus {
    match get_with_fallback(
        http,
        "/v2/manager/queue/status",
        "/manager/queue/status",
        "队列状态",
    )
    .await
    {
        Ok((ver, body)) => parse_queue_status(ver, &body).unwrap_or_else(|e| ManagerQueueStatus {
            error: Some(e),
            ..Default::default()
        }),
        Err(e) => ManagerQueueStatus {
            error: Some(e),
            ..Default::default()
        },
    }
}

fn resolve_missing_nodes(
    mappings: &Map<String, Value>,
    missing: &[String],
) -> (Vec<ManagerInstallablePackage>, Vec<MissingNodeResolution>) {
    let requested = dedup_non_empty(missing);
    if requested.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let wanted: HashSet<&str> = requested.iter().map(String::as_str).collect();
    let mut matches: HashMap<&str, Vec<ManagerPackageCandidate>> = HashMap::new();
    for (raw_key, entry) in mappings {
        let Some(arr) = entry.as_array() else {
            continue;
        };
        let Some(nodes) = arr.first().and_then(Value::as_array) else {
            continue;
        };
        let mut hit = Vec::new();
        for node in nodes.iter().filter_map(Value::as_str) {
            if let Some(&req) = wanted.get(node) {
                if !hit.contains(&req) {
                    hit.push(req);
                }
            }
        }
        if hit.is_empty() {
            continue;
        }
        let title = arr
            .get(1)
            .and_then(|m| m.get("title_aux"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(raw_key.as_str())
            .to_string();
        let source_kind = classify_source_kind(raw_key);
        let cand = ManagerPackageCandidate {
            raw_key: raw_key.clone(),
            package_id: (source_kind == "registry").then(|| raw_key.clone()),
            title,
            source_kind,
        };
        for ct in hit {
            matches.entry(ct).or_default().push(cand.clone());
        }
    }
    let (mut installable, mut resolutions, mut pkg_pos) = (
        Vec::new(),
        Vec::with_capacity(requested.len()),
        HashMap::new(),
    );
    for ct in &requested {
        let mut candidates = matches.remove(ct.as_str()).unwrap_or_default();
        candidates.sort_by(|a, b| a.raw_key.cmp(&b.raw_key));
        let (status, package_id, title, source_kind, reason) = match candidates.as_slice() {
            [] => (
                "unknown",
                None,
                None,
                "unknown",
                Some("本地映射表未找到该节点，请手动查找插件。".into()),
            ),
            [c] if c.source_kind == "registry" => {
                let pos = *pkg_pos.entry(c.raw_key.clone()).or_insert_with(|| {
                    installable.push(ManagerInstallablePackage {
                        package_id: c.raw_key.clone(),
                        title: c.title.clone(),
                        source_kind: "registry",
                        node_types: Vec::new(),
                    });
                    installable.len() - 1
                });
                installable[pos].node_types.push(ct.clone());
                (
                    "installable",
                    Some(c.raw_key.clone()),
                    Some(c.title.clone()),
                    "registry",
                    None,
                )
            }
            [c] if c.source_kind == "url" => (
                "manual_url",
                None,
                Some(c.title.clone()),
                "url",
                Some("仓库 URL 来源不支持自动安装，请手动安装。".into()),
            ),
            [c] => (
                "unknown",
                None,
                Some(c.title.clone()),
                "unknown",
                Some("映射键不是合法的纯 CNR 注册包 ID，请手动处理。".into()),
            ),
            many => {
                let kind = if many.iter().all(|c| c.source_kind == "registry") {
                    "registry"
                } else if many.iter().all(|c| c.source_kind == "url") {
                    "url"
                } else {
                    "unknown"
                };
                (
                    "ambiguous",
                    None,
                    None,
                    kind,
                    Some(format!(
                        "匹配到 {} 个候选插件包，请手动确认安装。",
                        many.len()
                    )),
                )
            }
        };
        resolutions.push(MissingNodeResolution {
            class_type: ct.clone(),
            status,
            package_id,
            title,
            source_kind,
            candidates,
            reason,
        });
    }
    (installable, resolutions)
}

async fn lookup_missing_nodes_with(
    http: &impl ManagerHttp,
    is_local: bool,
    missing: &[String],
) -> ManagerLookupReport {
    match fetch_mappings(http).await {
        Ok((ver, mappings)) => {
            let (installable_packages, resolutions) = resolve_missing_nodes(&mappings, missing);
            ManagerLookupReport {
                available: true, api_version: Some(ver), can_install: is_local, error: None,
                install_disabled_reason: (!is_local).then(|| "仅允许向本机回环地址（127.0.0.1 / localhost / ::1）的 ComfyUI-Manager 安装插件。".into()),
                installable_packages, resolutions,
            }
        }
        Err(e) => ManagerLookupReport {
            install_disabled_reason: Some(if is_local {
                format!("本地 ComfyUI-Manager 不可用：{e}")
            } else {
                format!("非本机回环地址且无法连接 ComfyUI-Manager：{e}")
            }),
            error: Some(e),
            ..Default::default()
        },
    }
}

pub async fn lookup_missing_nodes(
    app: &CoreContext,
    endpoint: &str,
    missing_class_types: &[String],
) -> ManagerLookupReport {
    match connect(app, endpoint) {
        Ok((client, base)) => {
            lookup_missing_nodes_with(&(&client, &base), is_loopback(&base), missing_class_types)
                .await
        }
        Err(e) => ManagerLookupReport {
            install_disabled_reason: Some(e.clone()),
            error: Some(e),
            ..Default::default()
        },
    }
}

async fn install_packages_with(
    http: &impl ManagerHttp,
    node_types: &[String],
    package_ids: &[String],
) -> Result<ManagerInstallResult, String> {
    let (requested_nodes, requested_packages) =
        (dedup_non_empty(node_types), dedup_non_empty(package_ids));
    if requested_nodes.is_empty() {
        return Err("缺少待校验的缺失节点列表，已拒绝安装".into());
    }
    if requested_packages.is_empty() {
        return Err("请至少选择一个已校验的 CNR 插件包".into());
    }
    if let Some(bad) = requested_packages
        .iter()
        .find(|id| !is_pure_registry_package_id(id))
    {
        return Err(format!(
            "拒绝非法插件包标识「{bad}」：仅允许纯 CNR 注册包 ID"
        ));
    }

    let (api_version, mappings) = fetch_mappings(http)
        .await
        .map_err(|e| format!("重新校验本地插件映射失败：{e}"))?;
    let (installable, _) = resolve_missing_nodes(&mappings, &requested_nodes);
    let verified: HashMap<&str, &str> = installable
        .iter()
        .map(|p| (p.package_id.as_str(), p.title.as_str()))
        .collect();
    let targets: Vec<(String, String)> = requested_packages
        .iter()
        .map(|id| {
            verified
                .get(id.as_str())
                .map(|t| (id.clone(), (*t).to_string()))
                .ok_or_else(|| format!("安全校验未通过：插件包「{id}」未唯一匹配本次缺失节点"))
        })
        .collect::<Result<_, _>>()?;

    let (status_path, install_path, start_path) = api_version.queue_paths();
    let (st_code, st_body) = http
        .send(Method::GET, status_path, None)
        .await
        .map_err(|e| format!("无法确认队列状态，已中止安装：{e}"))?;
    if !st_code.is_success() {
        return Err(format!(
            "确认队列状态失败（HTTP {}），已中止安装",
            st_code.as_u16()
        ));
    }
    let qs = parse_queue_status(api_version, &st_body)
        .map_err(|e| format!("无法解析队列状态，已中止安装：{e}"))?;
    if api_version.is_queue_busy(&qs) {
        return Err(format!("本地 ComfyUI-Manager 队列非空闲（total={}, done={}, in_progress={}, processing={}），已中止提交", qs.total_count, qs.done_count, qs.in_progress_count, qs.is_processing));
    }

    let (mut outcomes, mut queued) = (Vec::with_capacity(targets.len()), 0usize);
    for (package_id, title) in targets {
        let task_id = (api_version == ManagerApiVersion::V2)
            .then(|| format!("ekaki-install-{}", uuid::Uuid::new_v4()));
        let payload =
            api_version.install_payload(&package_id, task_id.as_deref().unwrap_or(&package_id));
        match post_accepted(http, install_path, &payload, "ComfyUI-Manager 拒绝入队").await {
            Ok(()) => {
                queued += 1;
                outcomes.push(ManagerPackageInstallOutcome {
                    package_id,
                    task_id,
                    title,
                    queued: true,
                    error: None,
                });
            }
            Err(err) => outcomes.push(ManagerPackageInstallOutcome {
                package_id,
                task_id: None,
                title,
                queued: false,
                error: Some(err),
            }),
        }
    }
    let failed = outcomes.len() - queued;
    let (status, queue_started, restart_required, message, next_steps) = if queued == 0 {
        (
            "failed",
            false,
            false,
            "未能将任何插件包加入 ComfyUI-Manager 队列，未启动队列。".into(),
            vec!["确认本地 ComfyUI 与 ComfyUI-Manager 正常后重试或手动安装。".into()],
        )
    } else {
        let (st, started, msg, step) =
            match post_accepted(http, start_path, &json!({}), "启动安装队列失败").await {
                Ok(()) if failed == 0 => (
                    "queued",
                    true,
                    format!(
                        "已将 {queued} 个插件包加入 ComfyUI-Manager 队列并启动（后台安装中）。"
                    ),
                    "在 ComfyUI 终端或 Manager 界面确认安装完成且无报错。",
                ),
                Ok(()) => (
                    "partial_failure",
                    true,
                    format!("已入队并启动 {queued} 个插件包，另有 {failed} 个入队失败。"),
                    "在 ComfyUI 终端或 Manager 界面检查失败项并确认已入队插件安装完成。",
                ),
                Err(e) => (
                    "partial_failure",
                    false,
                    format!("已将 {queued} 个插件包写入队列，但启动队列失败（{e}）。"),
                    "打开本地 ComfyUI-Manager 核查队列并查看终端日志。",
                ),
            };
        (
            st,
            started,
            true,
            msg,
            vec![
                step.into(),
                "安装完成后手动重启 ComfyUI，再点击「重新体检」。".into(),
            ],
        )
    };
    Ok(ManagerInstallResult {
        status,
        api_version,
        queue_started,
        outcomes,
        message,
        restart_required,
        next_steps,
    })
}

pub async fn install_comfy_manager_packages(
    app: CoreContext,
    endpoint: String,
    node_types: Vec<String>,
    package_ids: Vec<String>,
) -> Result<ManagerInstallResult, String> {
    async {
        let base = validate_loopback_endpoint(&endpoint)?;
        let client = HttpClientFactory::from_settings(&app, &base)?;
        install_packages_with(&(&client, &base), &node_types, &package_ids).await
    }
    .await
    .inspect_err(|_| crate::logging::command_error("install_comfy_manager_packages"))
}

pub async fn get_comfy_manager_queue_status(
    app: CoreContext,
    endpoint: String,
    task_ids: Vec<String>,
) -> Result<ManagerQueueStatus, String> {
    match connect(&app, &endpoint) {
        Ok((client, base)) => {
            let http = (&client, &base);
            let mut queue = probe_queue_status_with(&http).await;
            if queue.api_version == Some(ManagerApiVersion::V2) && !task_ids.is_empty() {
                match read_install_history(&http, &task_ids).await {
                    Ok(results) => queue.tasks = results,
                    Err(error) => queue.error = Some(error),
                }
            }
            Ok(queue)
        }
        Err(e) => Ok(ManagerQueueStatus {
            error: Some(e),
            ..Default::default()
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeHttp<F> {
        requests: Mutex<Vec<(Method, String, Option<Value>)>>,
        handler: F,
    }
    impl<F: Fn(&str, &str, Option<&Value>) -> Result<(StatusCode, String), String> + Sync> FakeHttp<F> {
        fn new(handler: F) -> Self {
            Self {
                requests: Mutex::new(Vec::new()),
                handler,
            }
        }
        fn requests(&self) -> Vec<(Method, String, Option<Value>)> {
            self.requests.lock().unwrap().clone()
        }
    }
    impl<F: Fn(&str, &str, Option<&Value>) -> Result<(StatusCode, String), String> + Sync>
        ManagerHttp for FakeHttp<F>
    {
        fn send(
            &self,
            method: Method,
            path: &str,
            body: Option<&Value>,
        ) -> impl Future<Output = Result<(StatusCode, String), String>> + Send {
            let m = method.as_str().to_string();
            self.requests
                .lock()
                .unwrap()
                .push((method, path.to_string(), body.cloned()));
            std::future::ready((self.handler)(&m, path, body))
        }
    }
    fn resp(code: u16, body: Value) -> Result<(StatusCode, String), String> {
        Ok((StatusCode::from_u16(code).unwrap(), body.to_string()))
    }
    fn text(code: u16, body: &str) -> Result<(StatusCode, String), String> {
        Ok((StatusCode::from_u16(code).unwrap(), body.to_string()))
    }
    fn idle() -> Value {
        json!({"total_count": 0, "done_count": 0, "is_processing": false})
    }
    fn v2_http<F: Fn(Option<&Value>) -> Result<(StatusCode, String), String> + Sync>(
        mappings: Value,
        status: Value,
        on_task: F,
        start: Result<(StatusCode, String), String>,
    ) -> FakeHttp<impl Fn(&str, &str, Option<&Value>) -> Result<(StatusCode, String), String> + Sync>
    {
        FakeHttp::new(move |m, p, body| match (m, p) {
            ("GET", "/v2/customnode/getmappings?mode=local") => resp(200, mappings.clone()),
            ("GET", "/v2/manager/queue/status") => resp(200, status.clone()),
            ("POST", "/v2/manager/queue/task") => on_task(body),
            ("POST", "/v2/manager/queue/start") => start.clone(),
            _ => text(404, "unexpected"),
        })
    }

    #[test]
    fn resolves_sources_ambiguity_url_unique_package_and_endpoints() {
        for (raw, ok, kind) in [
            ("comfyui-impact-pack", true, "registry"),
            ("was.node.suite", true, "registry"),
            ("https://github.com/a/b", false, "url"),
            ("git@github.com:a/b.git", false, "url"),
            ("local\\pkg", false, "url"),
            ("", false, "unknown"),
            ("-dash", false, "unknown"),
            ("foo..bar", false, "unknown"),
            ("pkg@1.0", false, "unknown"),
            ("中文插件", false, "unknown"),
        ] {
            assert_eq!(
                (is_pure_registry_package_id(raw), classify_source_kind(raw)),
                (ok, kind),
                "{raw}"
            );
        }
        for ok in [
            "http://127.0.0.1:8188",
            "http://localhost:8188",
            "http://[::1]:8188",
            "127.0.0.1:8188/",
            "",
        ] {
            assert!(validate_loopback_endpoint(ok).is_ok());
        }
        for err in [
            "http://192.168.1.50:8188",
            "https://example.com",
            "ftp://127.0.0.1:8188",
            "file:///etc/passwd",
            "ws://127.0.0.1:8188",
        ] {
            assert!(validate_loopback_endpoint(err).is_err());
        }
        let mappings = json!({
            "comfyui-impact-pack": [["FaceDetailer", "SAMLoader", "FaceDetailer"], { "title_aux": "Impact Pack" }],
            "https://github.com/example/url-pack": [["OnlyUrlNode", "SharedNode"], { "title_aux": "URL Pack" }],
            "registry-shared-pack": [["SharedNode"], { "title_aux": "Shared Pack" }],
            "unrelated-pack": [["UnusedA", "UnusedB"], { "title_aux": "Unused" }]
        }).as_object().unwrap().clone();
        let (installable, res) = resolve_missing_nodes(
            &mappings,
            &[
                "FaceDetailer",
                "SAMLoader",
                "OnlyUrlNode",
                "SharedNode",
                "UnknownNode",
            ]
            .map(String::from),
        );
        assert_eq!(
            (
                installable.len(),
                installable[0].package_id.as_str(),
                installable[0].node_types.as_slice()
            ),
            (
                1,
                "comfyui-impact-pack",
                &["FaceDetailer".into(), "SAMLoader".into()][..]
            )
        );
        assert_eq!(
            (
                res[0].status,
                res[1].status,
                res[2].status,
                res[3].status,
                res[4].status
            ),
            (
                "installable",
                "installable",
                "manual_url",
                "ambiguous",
                "unknown"
            )
        );
        assert_eq!(
            (res[2].package_id.as_deref(), res[3].candidates.len()),
            (None, 2)
        );
    }

    #[tokio::test]
    async fn v2_first_and_classic_fallback_only_on_404_405() {
        let v2 = v2_http(
            json!({"rgthree-comfy": [["PowerLora"], {"title_aux": "rgthree"}]}),
            json!({"total_count": 0, "done_count": 5, "in_progress_count": 0, "is_processing": false}),
            |_| resp(200, json!({"ok": true})),
            resp(201, json!({"started": true})),
        );
        let remote = lookup_missing_nodes_with(&v2, false, &["PowerLora".into()]).await;
        assert_eq!((remote.available, remote.can_install), (true, false));
        let r = install_packages_with(&v2, &["PowerLora".into()], &["rgthree-comfy".into()])
            .await
            .unwrap();
        assert_eq!(
            (r.status, r.api_version, r.queue_started),
            ("queued", ManagerApiVersion::V2, true)
        );
        let reqs = v2.requests();
        assert!(reqs.iter().all(|(_, p, _)| p.starts_with("/v2/")));
        let task = reqs
            .iter()
            .find(|(_, p, _)| p == "/v2/manager/queue/task")
            .unwrap()
            .2
            .as_ref()
            .unwrap();
        assert_eq!(
            (task["kind"].as_str(), task["client_id"].as_str()),
            (Some("install"), Some("ekaki"))
        );
        assert!(task["ui_id"]
            .as_str()
            .is_some_and(|s| s.starts_with("ekaki-install-")));
        assert_eq!(r.outcomes[0].task_id.as_deref(), task["ui_id"].as_str());
        assert_eq!(
            task["params"],
            json!({"id":"rgthree-comfy","version":"latest","selected_version":"latest","mode":"local","channel":"default"})
        );
        assert_eq!(
            reqs.iter()
                .find(|(_, p, _)| p == "/v2/manager/queue/start")
                .unwrap()
                .2,
            Some(json!({}))
        );

        let classic = FakeHttp::new(|m, p, _| match (m, p) {
            ("GET", "/v2/customnode/getmappings?mode=local") => text(404, "missing"),
            ("GET", "/customnode/getmappings?mode=local") => resp(
                200,
                json!({"comfyui-impact-pack": [["FaceDetailer"], {"title_aux": "Impact"}]}),
            ),
            ("GET", "/v2/manager/queue/status") => text(405, "no v2"),
            ("GET", "/manager/queue/status") => resp(
                200,
                json!({"total_count": 2, "done_count": 2, "is_processing": false}),
            ),
            ("POST", "/manager/queue/install") => resp(201, json!({"ok": true})),
            ("POST", "/manager/queue/start") => resp(200, json!({"ok": true})),
            _ => text(404, "unexpected"),
        });
        assert_eq!(
            probe_queue_status_with(&classic).await.api_version,
            Some(ManagerApiVersion::Classic)
        );
        let cr = install_packages_with(
            &classic,
            &["FaceDetailer".into()],
            &["comfyui-impact-pack".into()],
        )
        .await
        .unwrap();
        assert_eq!(
            (cr.status, cr.api_version, cr.queue_started),
            ("queued", ManagerApiVersion::Classic, true)
        );
        assert_eq!(cr.outcomes[0].task_id, None);
        let creqs = classic.requests();
        assert_eq!(
            creqs
                .iter()
                .find(|(_, p, _)| p == "/manager/queue/install")
                .unwrap()
                .2,
            Some(
                json!({"id":"comfyui-impact-pack","ui_id":"comfyui-impact-pack","version":"latest","selected_version":"latest","channel":"default","mode":"local"})
            )
        );
        assert_eq!(
            creqs
                .iter()
                .find(|(_, p, _)| p == "/manager/queue/start")
                .unwrap()
                .2,
            Some(json!({}))
        );

        let err_500 = FakeHttp::new(|_, p, _| {
            if p.starts_with("/v2/") {
                text(500, "boom")
            } else {
                text(200, "{}")
            }
        });
        assert!(
            !lookup_missing_nodes_with(&err_500, true, &["FaceDetailer".into()])
                .await
                .available
        );
        assert_eq!(err_500.requests().len(), 1);
    }

    #[tokio::test]
    async fn history_only_matches_completed_tasks_from_this_import() {
        let http = FakeHttp::new(|m, path, _| {
            assert_eq!(
                (m, path),
                ("GET", "/v2/manager/queue/history?client_id=ekaki")
            );
            resp(
                200,
                json!({"history": {
                    "older": {"status":{"completed":true,"status_str":"success"},"result":"success"},
                    "waiting":{"status":null,"result":""},
                    "done":{"status":{"completed":true,"status_str":"success"},"result":"success"},
                    "failed":{"status":{"completed":true,"status_str":"error"},"result":"Cannot resolve install target"}
                }}),
            )
        });
        let ids = ["waiting", "done", "failed", "unknown"].map(String::from);
        let result = read_install_history(&http, &ids).await.unwrap();
        assert_eq!(result.len(), 2);
        assert!(result["done"].success);
        assert!(!result["failed"].success);
        assert_eq!(result["failed"].message, "Cannot resolve install target");
    }

    #[tokio::test]
    async fn queue_guard_handles_v2_history_gt_pending_and_classic_diff() {
        for status in [
            json!({"total_count": 1, "done_count": 5, "in_progress_count": 0, "is_processing": false}),
            json!({"total_count": 0, "done_count": 5, "in_progress_count": 0, "is_processing": true}),
            json!({"total_count": 0, "done_count": 5, "in_progress_count": 1, "is_processing": false}),
            json!({}),
        ] {
            let http = v2_http(
                json!({"pkg-a": [["NodeA"], {}]}),
                status,
                |_| text(500, "no"),
                text(500, "no"),
            );
            assert!(
                install_packages_with(&http, &["NodeA".into()], &["pkg-a".into()])
                    .await
                    .is_err()
            );
            assert!(http
                .requests()
                .iter()
                .all(|(_, p, _)| !p.ends_with("/task") && !p.ends_with("/start")));
        }
        let classic_busy = FakeHttp::new(|m, p, _| match (m, p) {
            ("GET", "/v2/customnode/getmappings?mode=local") => text(404, "no v2"),
            ("GET", "/customnode/getmappings?mode=local") => {
                resp(200, json!({"pkg-a": [["NodeA"], {}]}))
            }
            ("GET", "/manager/queue/status") => resp(
                200,
                json!({"total_count": 3, "done_count": 1, "is_processing": false}),
            ),
            _ => text(500, "no"),
        });
        assert!(
            install_packages_with(&classic_busy, &["NodeA".into()], &["pkg-a".into()])
                .await
                .is_err()
        );
        assert!(classic_busy
            .requests()
            .iter()
            .all(|(_, p, _)| !p.ends_with("/install") && !p.ends_with("/start")));
    }

    #[tokio::test]
    async fn rejects_forged_ids_and_reports_partial_full_and_start_failures() {
        let verify = v2_http(
            json!({"pkg-ok": [["NodeOk"], {}], "pkg-other": [["Other"], {}], "ambig-a": [["Ambig"], {}], "ambig-b": [["Ambig"], {}], "https://github.com/x/y": [["UrlNode"], {}]}),
            idle(),
            |_| text(500, "no"),
            text(500, "no"),
        );
        for (node, pkg) in [
            ("UrlNode", "https://github.com/x/y"),
            ("NodeOk", "forged-id"),
            ("NodeOk", "pkg-other"),
            ("Ambig", "ambig-a"),
        ] {
            assert!(
                install_packages_with(&verify, &[node.into()], &[pkg.into()])
                    .await
                    .is_err()
            );
        }
        assert!(verify
            .requests()
            .iter()
            .all(|(_, p, _)| !p.contains("/queue/")));

        let partial_http = v2_http(
            json!({"pkg-ok": [["NodeOk"], {}], "pkg-fail": [["NodeFail"], {}]}),
            idle(),
            |b| {
                if b.and_then(|v| v.pointer("/params/id"))
                    .and_then(Value::as_str)
                    == Some("pkg-fail")
                {
                    text(500, "dep conflict")
                } else {
                    resp(200, json!({}))
                }
            },
            resp(200, json!({})),
        );
        let partial = install_packages_with(
            &partial_http,
            &["NodeOk".into(), "NodeFail".into()],
            &["pkg-ok".into(), "pkg-fail".into()],
        )
        .await
        .unwrap();
        assert_eq!(
            (
                partial.status,
                partial.queue_started,
                partial.restart_required
            ),
            ("partial_failure", true, true)
        );
        assert!(
            partial.outcomes[0].queued
                && !partial.outcomes[1].queued
                && partial.outcomes[1]
                    .error
                    .as_deref()
                    .is_some_and(|e| e.contains("dep conflict"))
        );

        let all_fail = v2_http(
            json!({"pkg-fail": [["NodeFail"], {}]}),
            idle(),
            |_| text(500, "enqueue err"),
            text(500, "no"),
        );
        let failed = install_packages_with(&all_fail, &["NodeFail".into()], &["pkg-fail".into()])
            .await
            .unwrap();
        assert_eq!(
            (failed.status, failed.queue_started, failed.restart_required),
            ("failed", false, false)
        );
        assert!(all_fail
            .requests()
            .iter()
            .all(|(_, p, _)| !p.ends_with("/start")));

        let start_fail = v2_http(
            json!({"pkg-ok": [["NodeOk"], {}]}),
            idle(),
            |_| resp(200, json!({})),
            text(500, "worker down"),
        );
        let sf = install_packages_with(&start_fail, &["NodeOk".into()], &["pkg-ok".into()])
            .await
            .unwrap();
        assert_eq!(
            (sf.status, sf.queue_started, sf.restart_required),
            ("partial_failure", false, true)
        );
        assert!(sf.message.contains("worker down"));
    }
}
