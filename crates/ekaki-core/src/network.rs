use crate::context::CoreContext;
use crate::{llm, logging, settings::Settings};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use url::Url;

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct NetworkSettings {
    pub proxy_enabled: bool,
    pub proxy_url: Option<String>,
    pub hf_mirror_enabled: bool,
}

pub fn hf_base_url(settings: &NetworkSettings) -> &'static str {
    if settings.hf_mirror_enabled {
        "https://hf-mirror.com"
    } else {
        "https://huggingface.co"
    }
}

pub struct HttpClientFactory;

impl HttpClientFactory {
    fn builder() -> reqwest::ClientBuilder {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
    }

    pub fn local_shared() -> Result<reqwest::Client, String> {
        static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        if let Some(client) = CLIENT.get() {
            return Ok(client.clone());
        }
        let client = Self::builder()
            .connect_timeout(Duration::from_secs(5))
            .pool_max_idle_per_host(4)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(30))
            .build()
            .map_err(|_| "无法创建 ComfyUI 网络客户端".to_string())?;
        Ok(CLIENT.get_or_init(|| client).clone())
    }

    pub fn from_settings(app: &CoreContext, endpoint: &Url) -> Result<reqwest::Client, String> {
        let settings = if is_loopback(endpoint) {
            NetworkSettings::default()
        } else {
            Settings::read(app)?.network
        };
        Self::for_endpoint(endpoint, &settings)
    }

    pub fn for_endpoint(
        endpoint: &Url,
        settings: &NetworkSettings,
    ) -> Result<reqwest::Client, String> {
        let mut client = Self::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(120))
            .tcp_keepalive(Duration::from_secs(30))
            .pool_idle_timeout(Duration::from_secs(30));

        if settings.proxy_enabled && !is_loopback(endpoint) {
            let address = settings
                .proxy_url
                .as_deref()
                .ok_or("请填写已启用的代理地址")?;
            let proxy = proxy_url(address)?;
            client = client.proxy(reqwest::Proxy::all(proxy).map_err(|_| "无法配置网络代理")?);
        }
        client.build().map_err(|_| "无法创建网络客户端".into())
    }
}

fn proxy_url(value: &str) -> Result<Url, String> {
    let proxy = Url::parse(value.trim()).map_err(|_| "无效的代理地址")?;
    if !matches!(proxy.scheme(), "http" | "https" | "socks5" | "socks5h") || proxy.host().is_none()
    {
        return Err("代理地址必须使用 HTTP、HTTPS、SOCKS5 或 SOCKS5H".into());
    }
    if !proxy.username().is_empty() || proxy.password().is_some() {
        return Err("代理地址不能包含账号或密码".into());
    }
    Ok(proxy)
}

pub fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkTarget {
    Llm,
    Civitai,
    Huggingface,
}

#[derive(Serialize)]
pub struct NetworkTestResult {
    pub target: NetworkTarget,
    pub ok: bool,
    pub latency_ms: Option<u64>,
    pub message: String,
}

pub async fn probe(app: &CoreContext, target: NetworkTarget) -> NetworkTestResult {
    let start = Instant::now();
    let probe = async {
        let endpoint = match target {
            NetworkTarget::Llm => llm::active_endpoint(app, llm::LlmRole::Planner)
                .await?
                .ok_or("请先配置对话供应商的 Base URL")?,
            NetworkTarget::Civitai => {
                Url::parse("https://civitai.com/api/v1/models?limit=1").expect("fixed Civitai URL")
            }
            NetworkTarget::Huggingface => {
                let net = Settings::read(app)?.network;
                let base = hf_base_url(&net);
                Url::parse(&format!("{base}/api/models?limit=1"))
                    .expect("fixed Hugging Face URL")
            }
        };
        let response = HttpClientFactory::from_settings(app, &endpoint)?
            .get(endpoint)
            .send()
            .await
            .map_err(|_| "无法连接目标，请检查网络或代理")?;
        Ok::<_, String>(response.status())
    };
    let (ok, latency_ms, message) = match tokio::time::timeout(Duration::from_secs(8), probe).await
    {
        Ok(Ok(status)) => {
            // A provider base URL may require authentication or have no GET route.
            let reachable = status.is_success()
                || (matches!(target, NetworkTarget::Llm)
                    && matches!(status.as_u16(), 401 | 403 | 404 | 405));
            let message = if reachable {
                "目标可达"
            } else {
                "目标请求失败"
            };
            (
                reachable,
                Some(start.elapsed().as_millis() as u64),
                format!("{message}（HTTP {status}）"),
            )
        }
        Ok(Err(error)) => (false, None, error),
        Err(_) => (false, None, "网络检测超时".into()),
    };
    NetworkTestResult {
        target,
        ok,
        latency_ms,
        message,
    }
}

pub fn get_network_settings(app: CoreContext) -> Result<NetworkSettings, String> {
    Settings::read(&app)
        .map(|settings| settings.network)
        .inspect_err(|_| logging::command_error("get_network_settings"))
}

pub fn save_network_settings(
    app: CoreContext,
    mut settings: NetworkSettings,
) -> Result<NetworkSettings, String> {
    if let Some(address) = &mut settings.proxy_url {
        proxy_url(address)?;
        *address = address.trim().to_owned();
    } else if settings.proxy_enabled {
        return Err("请填写已启用的代理地址".into());
    }
    let use_mirror = settings.hf_mirror_enabled;
    let saved = Settings::update(&app, |document| document.network = settings)
        .map(|document| document.network)
        .inspect_err(|_| logging::command_error("save_network_settings"))?;
    let _ = app.downloads.rewrite_hf_mirror(&app, use_mirror);
    Ok(saved)
}

pub async fn test_network(
    app: CoreContext,
    target: NetworkTarget,
) -> Result<NetworkTestResult, String> {
    let result = probe(&app, target).await;
    if !result.ok {
        logging::command_error("test_network");
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_supported_proxies_without_credentials() {
        for scheme in ["http", "https", "socks5", "socks5h"] {
            let address = format!("{scheme}://localhost:8080");
            assert!(proxy_url(&address).is_ok());
        }
        for address in [
            "ftp://localhost:8080",
            "http://user:pass@localhost:8080",
            "socks5://user@localhost:8080",
        ] {
            assert!(proxy_url(address).is_err());
        }
    }

    #[test]
    fn loopback_ignores_enabled_proxy() {
        let settings = NetworkSettings {
            proxy_enabled: true,
            proxy_url: Some("invalid proxy".into()),
            hf_mirror_enabled: false,
        };
        for endpoint in [
            "http://localhost:8188",
            "http://127.0.0.1:8188",
            "http://[::1]:8188",
        ] {
            assert!(
                HttpClientFactory::for_endpoint(&Url::parse(endpoint).unwrap(), &settings).is_ok()
            );
        }
        let external = Url::parse("https://example.com").unwrap();
        assert!(HttpClientFactory::for_endpoint(&external, &settings).is_err());
    }
}
