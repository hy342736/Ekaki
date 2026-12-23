use crate::context::CoreContext;
use crate::{
    comfy::{self, api::ComfyEnvironment, error_dict::translate_comfy_error},
    hardware, llm, logging,
    network::{self, NetworkTarget},
    settings::{Settings, SetupState},
};
use serde::Serialize;
use std::time::{Duration, Instant};
use tokio::time::{error::Elapsed, timeout};

const CHECK_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
struct Check(&'static str, &'static str, &'static str);
const GPU: Check = Check("gpu", "hardware", "NVIDIA 显卡");
const PROXY: Check = Check("proxy", "network", "网络代理");
const CONNECTION: Check = Check("comfy_connection", "comfy", "ComfyUI 连接");
const MODELS: Check = Check("comfy_models", "comfy", "本地模型");
const NODES: Check = Check("comfy_nodes", "comfy", "可选节点");
const LLM: Check = Check("llm_configured", "llm", "对话供应商");
const FIRST_IMAGE: Check = Check("first_image_ready", "first_image", "首图准备");

#[derive(Serialize)]
pub struct SetupCheckItem {
    id: &'static str,
    group: &'static str,
    title: &'static str,
    status: &'static str,
    detail: String,
    fix_hint: Option<String>,
    fix_action: Option<&'static str>,
}

impl Check {
    fn result(
        self,
        status: &'static str,
        detail: impl Into<String>,
        fix: Option<(&str, &'static str)>,
    ) -> SetupCheckItem {
        SetupCheckItem {
            id: self.0,
            group: self.1,
            title: self.2,
            status,
            detail: detail.into(),
            fix_hint: fix.map(|(hint, _)| hint.into()),
            fix_action: fix.map(|(_, action)| action),
        }
    }

    fn timed_out(self) -> SetupCheckItem {
        self.result("warn", "检测超时", Some(("请稍后重新检测。", "retry")))
    }
}

async fn check_proxy(app: &CoreContext) -> SetupCheckItem {
    match Settings::read(app) {
        Ok(settings) if !settings.network.proxy_enabled => {
            PROXY.result("skipped", "代理未启用", None)
        }
        Ok(_) => {
            let result = network::probe(app, NetworkTarget::Huggingface).await;
            if result.ok {
                PROXY.result(
                    "ok",
                    format!("可连接 Hugging Face（{}）", result.message),
                    None,
                )
            } else {
                PROXY.result(
                    "warn",
                    result.message,
                    Some(("请检查代理地址和代理服务。", "open_settings_network")),
                )
            }
        }
        Err(error) => PROXY.result(
            "warn",
            error,
            Some(("请重新打开网络设置。", "open_settings_network")),
        ),
    }
}

fn comfy_checks(
    health: Result<Result<Option<String>, String>, Elapsed>,
    environment: Result<Result<ComfyEnvironment, String>, Elapsed>,
) -> [SetupCheckItem; 4] {
    let connection = match health {
        Ok(Ok(version)) => {
            let detail = version.map_or_else(
                || "ComfyUI 已连接".into(),
                |version| format!("ComfyUI 已连接（{version}）"),
            );
            CONNECTION.result("ok", detail, None)
        }
        Ok(Err(_)) => {
            let error = translate_comfy_error("error sending request");
            return [
                CONNECTION.result(
                    "fail",
                    error.title,
                    Some((&error.suggestion, "launch_comfy")),
                ),
                MODELS.result("skipped", "等待 ComfyUI 连接", None),
                NODES.result("skipped", "等待 ComfyUI 连接", None),
                FIRST_IMAGE.result("skipped", "等待 ComfyUI 连接", None),
            ];
        }
        Err(_) => {
            return [
                CONNECTION.timed_out(),
                MODELS.result("skipped", "等待 ComfyUI 连接", None),
                NODES.result("skipped", "等待 ComfyUI 连接", None),
                FIRST_IMAGE.result("skipped", "等待 ComfyUI 连接", None),
            ];
        }
    };

    let environment = match environment {
        Ok(Ok(environment)) => environment,
        Ok(Err(_)) => {
            let fix = Some(("请检查 ComfyUI 的节点接口后重试。", "retry"));
            return [
                connection,
                MODELS.result("warn", "无法读取本地模型", fix),
                NODES.result("warn", "无法读取可用节点", fix),
                FIRST_IMAGE.result("warn", "暂时无法确认首图条件", fix),
            ];
        }
        Err(_) => {
            return [
                connection,
                MODELS.timed_out(),
                NODES.timed_out(),
                FIRST_IMAGE.timed_out(),
            ]
        }
    };
    let bases = environment.checkpoints.len() + environment.diffusion_models.len();
    let loras = environment.loras.len();
    let models = if bases == 0 {
        let error = translate_comfy_error("checkpoint not found");
        MODELS.result(
            "fail",
            "ComfyUI 未发现底模",
            Some((&error.suggestion, "open_settings_comfy")),
        )
    } else if loras == 0 {
        MODELS.result(
            "warn",
            format!("发现 {bases} 个底模，未发现 LoRA"),
            Some((
                "如需叠加 LoRA，请检查本机 ComfyUI 的模型路径。",
                "open_settings_comfy",
            )),
        )
    } else {
        MODELS.result("ok", format!("发现 {bases} 个底模和 {loras} 个 LoRA"), None)
    };
    let nodes = match (environment.has_ipadapter, environment.has_facedetailer) {
        (true, true) => NODES.result("ok", "已发现 IPAdapter 和 FaceDetailer", None),
        (false, true) => optional_nodes_missing("IPAdapter"),
        (true, false) => optional_nodes_missing("FaceDetailer"),
        (false, false) => optional_nodes_missing("IPAdapter 和 FaceDetailer"),
    };
    let split_ready = !environment.diffusion_models.is_empty()
        && !environment.text_encoders.is_empty()
        && !environment.vaes.is_empty();
    let first_image = if !environment.checkpoints.is_empty() || split_ready {
        FIRST_IMAGE.result("ok", "ComfyUI 已连接且发现底模", None)
    } else if bases > 0 {
        FIRST_IMAGE.result(
            "warn",
            "分体底模缺少文本编码器或 VAE",
            Some((
                "请在 ComfyUI 中检查底模配套的文本编码器和 VAE。",
                "open_settings_comfy",
            )),
        )
    } else {
        FIRST_IMAGE.result(
            "fail",
            "ComfyUI 未发现可用于首图的底模",
            Some(("请在 ComfyUI 中确认现有底模的位置。", "open_settings_comfy")),
        )
    };
    [connection, models, nodes, first_image]
}

fn optional_nodes_missing(nodes: &str) -> SetupCheckItem {
    NODES.result(
        "warn",
        format!("未发现可选节点 {nodes}"),
        Some((
            "需要对应功能时，请在 ComfyUI 中选择与现有节点兼容的工作流。",
            "open_settings_comfy",
        )),
    )
}

pub async fn run_setup_checks(
    app: CoreContext,
    endpoint: String,
) -> Result<Vec<SetupCheckItem>, String> {
    let (gpu, proxy, health, environment, llm) = tokio::join!(
        timeout(CHECK_TIMEOUT, hardware::get_gpu_stats()),
        timeout(CHECK_TIMEOUT, check_proxy(&app)),
        timeout(CHECK_TIMEOUT, comfy::probe_system_stats(&endpoint, 10)),
        timeout(
            CHECK_TIMEOUT,
            comfy::api::inspect_environment(&endpoint, 10)
        ),
        timeout(CHECK_TIMEOUT, llm::check_setup_configuration(&app)),
    );
    let gpu = match gpu {
        Ok(stats) if stats.available => GPU.result(
            "ok",
            format!(
                "已检测到 {}",
                stats.name.as_deref().unwrap_or("NVIDIA 显卡")
            ),
            None,
        ),
        Ok(_) => GPU.result(
            "warn",
            "未检测到可用的 NVIDIA 显卡",
            Some(("请检查 NVIDIA 驱动，或确认 ComfyUI 的运行设备。", "retry")),
        ),
        Err(_) => GPU.timed_out(),
    };
    let llm = match llm {
        Ok(Ok(())) => LLM.result("ok", "对话供应商已配置", None),
        Ok(Err(error)) => LLM.result(
            "warn",
            error,
            Some(("请在设置中选择对话供应商并检查凭据。", "open_settings_llm")),
        ),
        Err(_) => LLM.timed_out(),
    };
    let [connection, models, nodes, first_image] = comfy_checks(health, environment);
    Ok(vec![
        gpu,
        proxy.unwrap_or_else(|_| PROXY.timed_out()),
        connection,
        models,
        nodes,
        llm,
        first_image,
    ])
}

#[derive(Serialize)]
pub struct ToolCallingTestResult {
    ok: bool,
    supports_tools: bool,
    latency_ms: Option<u64>,
    message: String,
}

pub async fn test_llm_tool_calling(
    app: CoreContext,
    role: llm::LlmRole,
) -> Result<ToolCallingTestResult, String> {
    let start = Instant::now();
    let result = match timeout(Duration::from_secs(20), llm::probe_tool_calling(&app, role)).await {
        Ok(result) => result,
        Err(_) => Err("工具调用测试超时，请检查网络或稍后重试".into()),
    };
    let (ok, supports_tools, latency_ms, message) = match result {
        Ok(true) => (
            true,
            true,
            Some(start.elapsed().as_millis() as u64),
            "模型已调用 ping 工具".into(),
        ),
        Ok(false) => (
            true,
            false,
            Some(start.elapsed().as_millis() as u64),
            "模型已响应，但未调用 ping 工具".into(),
        ),
        Err(error) => {
            logging::command_error("test_llm_tool_calling");
            (false, false, None, error)
        }
    };
    Ok(ToolCallingTestResult {
        ok,
        supports_tools,
        latency_ms,
        message,
    })
}

pub fn get_setup_state(app: CoreContext) -> Result<SetupState, String> {
    Settings::read(&app)
        .map(|settings| settings.setup)
        .inspect_err(|_| logging::command_error("get_setup_state"))
}

pub fn set_setup_state(app: CoreContext, state: SetupState) -> Result<(), String> {
    Settings::update(&app, |settings| settings.setup = state)
        .map(drop)
        .inspect_err(|_| logging::command_error("set_setup_state"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_comfy_skips_dependent_checks() {
        let checks = comfy_checks(Ok(Err("连接失败".into())), Ok(Err("连接失败".into())));
        assert_eq!(
            checks.map(|check| (check.id, check.status)),
            [
                ("comfy_connection", "fail"),
                ("comfy_models", "skipped"),
                ("comfy_nodes", "skipped"),
                ("first_image_ready", "skipped"),
            ]
        );
    }

    #[test]
    fn missing_ipadapter_warns_while_anima_is_ready() {
        let environment = ComfyEnvironment {
            checkpoints: vec![],
            diffusion_models: vec!["anima.safetensors".into()],
            text_encoders: vec!["clip.safetensors".into()],
            vaes: vec!["vae.safetensors".into()],
            loras: vec![],
            upscale_models: vec![],
            samplers: vec![],
            schedulers: vec![],
            has_ipadapter: false,
            has_facedetailer: true,
            has_lanpaint: false,
            has_controlnet: false,
            inpaint_adapters: vec![],
        };
        let [_, models, nodes, first_image] = comfy_checks(Ok(Ok(None)), Ok(Ok(environment)));
        assert_eq!(models.status, "warn");
        assert_eq!(nodes.status, "warn");
        assert!(nodes.detail.contains("IPAdapter"));
        assert!(nodes.fix_hint.is_some());
        assert_eq!(first_image.status, "ok");
    }

    #[tokio::test]
    async fn slow_inventory_marks_dependent_checks_as_timed_out() {
        let environment = timeout(Duration::ZERO, std::future::pending()).await;
        let [_, models, nodes, first_image] = comfy_checks(Ok(Ok(None)), environment);
        for check in [models, nodes, first_image] {
            assert_eq!(check.status, "warn");
            assert_eq!(check.detail, "检测超时");
            assert_eq!(check.fix_action, Some("retry"));
        }
    }

    #[tokio::test]
    async fn stalled_health_request_warns_and_offers_retry() {
        // The listener accepts connections at the socket level without answering HTTP.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let health = timeout(
            Duration::from_millis(50),
            comfy::probe_system_stats(&endpoint, 10),
        )
        .await;
        let [connection, models, nodes, first_image] =
            comfy_checks(health, Ok(Err("连接失败".into())));
        assert_eq!(connection.status, "warn");
        assert_eq!(connection.detail, "检测超时");
        assert_eq!(connection.fix_action, Some("retry"));
        assert!([models, nodes, first_image]
            .iter()
            .all(|check| check.status == "skipped"));
    }
}
