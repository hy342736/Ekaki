use crate::comfy::api::build_output_image_url;
use crate::comfy::error_dict::{
    execution_error, interrupted_error, translate_comfy_error, FriendlyComfyError,
};
use crate::comfy::normalize_endpoint;
use crate::comfy::workflow::{build_txt2img_workflow, output_dimensions, Txt2ImgRequest};
use crate::context::CoreContext;
use crate::network::HttpClientFactory;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::json;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone, Serialize)]
pub struct ComfyProgressEvent {
    pub shot_id: String,
    pub prompt_id: String,
    pub value: u32,
    pub max: u32,
    pub node: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ComfyPreviewEvent {
    pub shot_id: String,
    pub prompt_id: String,
    pub data_url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ComfyCompletedEvent {
    pub shot_id: String,
    pub prompt_id: String,
    pub image_url: String,
    pub filename: String,
    pub subfolder: String,
    pub folder_type: String,
    pub duration_sec: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ComfyErrorEvent {
    pub shot_id: String,
    pub prompt_id: Option<String>,
    pub error: FriendlyComfyError,
}

#[derive(Debug, Clone, Serialize)]
pub struct QueueResult {
    pub prompt_id: String,
    pub client_id: String,
    pub shot_id: String,
    pub workflow_json: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_workflow: Option<super::custom_workflows::WorkflowSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) refinement: Option<super::refinement::RefinementResult>,
}

pub(crate) struct ComfyJob {
    pub endpoint: String,
    pub stop_monitor: oneshot::Sender<()>,
}

pub fn http_to_ws_url(endpoint: &str, client_id: &str) -> Result<String, String> {
    let normalized = normalize_endpoint(endpoint);
    let mut parsed = url::Url::parse(&normalized)
        .map_err(|e| format!("无效的 ComfyUI 地址（{normalized}）: {e}"))?;

    match parsed.scheme() {
        "http" => {
            parsed
                .set_scheme("ws")
                .map_err(|_| "无法转换为 ws:// 协议".to_string())?;
        }
        "https" => {
            parsed
                .set_scheme("wss")
                .map_err(|_| "无法转换为 wss:// 协议".to_string())?;
        }
        other => return Err(format!("不支持的 ComfyUI 协议: {other}")),
    }

    parsed.set_path("/ws");
    parsed.set_query(None);
    parsed.query_pairs_mut().append_pair("clientId", client_id);
    Ok(parsed.to_string())
}

/// Decode ComfyUI binary WS frame: [u32 event_type=1][u32 format (1=JPEG, 2=PNG)][image bytes].
pub fn parse_preview_frame(bytes: &[u8]) -> Option<String> {
    if bytes.len() <= 8 {
        return None;
    }
    let event_type = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    if event_type != 1 {
        return None;
    }
    let image_format = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let mime = match image_format {
        1 => "image/jpeg",
        2 => "image/png",
        _ => return None,
    };
    let encoded = BASE64_STANDARD.encode(&bytes[8..]);
    Some(format!("data:{mime};base64,{encoded}"))
}

fn emit_ui<S: Serialize>(app: &CoreContext, event: &str, payload: S) {
    let _ = app
        .events
        .send(json!({"event":event,"payload":payload}).to_string());
}

fn emit_comfy_error(app: &CoreContext, payload: ComfyErrorEvent) {
    crate::logging::record("WARN", &format!("ComfyUI：{}", payload.error.code));
    emit_ui(app, "comfy:error", payload);
}

pub async fn queue_txt2img(
    app: CoreContext,
    state: &Mutex<super::ComfyState>,
    request: Txt2ImgRequest,
) -> Result<QueueResult, String> {
    if request.final_size
        && [request.width, request.height]
            .iter()
            .any(|side| !(1..=16384).contains(side))
    {
        return Err("成图宽高须在 1 到 16384 像素之间。".into());
    }
    let endpoint = normalize_endpoint(&request.endpoint);
    let client = HttpClientFactory::local_shared()?;
    let (mut workflow_json, custom_workflow) = if let Some(snapshot) = &request.custom_workflow {
        let (graph, snapshot) = super::custom_workflows::build_snapshot(&request, snapshot)?;
        (graph, Some(snapshot))
    } else {
        (build_txt2img_workflow(&request)?, None)
    };
    let composed_output = request
        .composition
        .as_ref()
        .map(|plan| super::composition::append(&mut workflow_json, &request, plan))
        .transpose()?;
    super::workflow::finish_size(&mut workflow_json, &request)?;
    if let Some(id) = composed_output
        .as_deref()
        .or_else(|| custom_workflow.as_ref().map(|s| s.output_id.as_str()))
    {
        super::custom_workflows::preflight(&client, &endpoint, &workflow_json, id).await?;
    }
    let output_id = if request.single_image {
        Some(super::custom_workflows::prepare_single_image(
            &mut workflow_json,
            custom_workflow
                .as_ref()
                .map(|snapshot| snapshot.output_id.as_str()),
        )?)
    } else {
        custom_workflow
            .as_ref()
            .map(|snapshot| snapshot.output_id.clone())
    };
    let second = request
        .composition
        .as_ref()
        .and_then(|plan| plan.second.as_ref());
    let primary = request.loras.as_ref().filter(|_| custom_workflow.is_none());
    let primary_id = format!(
        "{}::{}",
        request.model_kind.as_deref().unwrap_or("checkpoint"),
        request.checkpoint
    );
    for (model, loras) in [
        (primary_id.as_str(), primary),
        (
            second
                .and_then(|pass| pass.model.as_deref())
                .unwrap_or(&primary_id),
            second.and_then(|pass| pass.loras.as_ref()),
        ),
    ] {
        let Some(loras) = loras else { continue };
        if loras.iter().any(|lora| !(0.0..=2.0).contains(&lora.weight)) {
            return Err("LoRA 权重须在 0 到 2 之间".into());
        }
        let enabled: Vec<_> = loras.iter().filter(|lora| lora.enabled).collect();
        if !enabled.is_empty() {
            let inventory = crate::models::lora_library::inspect_loras(
                &endpoint,
                request.install_path.clone(),
                model.to_owned(),
            )
            .await?;
            let mut seen = std::collections::HashSet::new();
            for lora in enabled {
                if !seen.insert(&lora.filename) {
                    return Err(format!(
                        "LoRA「{}」被重复启用，请只保留一项。",
                        lora.filename
                    ));
                }
                if inventory.category(&lora.filename) != Some(lora.category) {
                    return Err(format!("LoRA「{}」不在当前底模的兼容分类中。请关闭该项，或在 LoRA 清单中重新选择。", lora.filename));
                }
            }
        }
    }
    let dimensions = if request.final_size
        || workflow_json.get("ekaki-hires-scale").is_some()
        || custom_workflow.is_none()
        || request
            .composition
            .as_ref()
            .is_some_and(|plan| plan.upscale.is_some())
    {
        output_dimensions(&workflow_json)
    } else {
        None
    };
    submit_graph(
        app,
        state,
        client,
        endpoint,
        request.shot_id,
        workflow_json,
        output_id,
        custom_workflow,
        dimensions,
    )
    .await
}

pub(super) async fn submit_graph(
    app: CoreContext,
    state: &Mutex<super::ComfyState>,
    client: reqwest::Client,
    endpoint: String,
    shot_id: String,
    workflow_json: serde_json::Value,
    output_id: Option<String>,
    custom_workflow: Option<super::custom_workflows::WorkflowSnapshot>,
    dimensions: Option<(u32, u32)>,
) -> Result<QueueResult, String> {
    let client_id = uuid::Uuid::new_v4().to_string();
    let ws_url = http_to_ws_url(&endpoint, &client_id)?;

    // Connect WebSocket BEFORE POST /prompt so fast execution events are never missed.
    let (mut ws_stream, _) = match tokio_tungstenite::connect_async(&ws_url).await {
        Ok(conn) => conn,
        Err(err) => {
            let friendly = translate_comfy_error(&err.to_string());
            emit_comfy_error(
                &app,
                ComfyErrorEvent {
                    shot_id: shot_id.clone(),
                    prompt_id: None,
                    error: friendly.clone(),
                },
            );
            return Err(format!("{}：{}", friendly.title, friendly.detail));
        }
    };

    let mut body = json!({
        "prompt": workflow_json,
        "client_id": client_id,
        "extra_data": { "preview_method": "auto" },
    });
    if let Some(id) = &output_id {
        // ComfyUI checks node classes before applying partial execution targets.
        // Limit only the queued copy, retaining the full workflow for editing and replay.
        let prompt = body["prompt"].as_object_mut().unwrap();
        let active: std::collections::HashSet<_> =
            super::custom_workflows::upstream(prompt, (id, 0), false)
                .into_iter()
                .map(|(node, _)| node.to_owned())
                .collect();
        prompt.retain(|node, _| active.contains(node));
        body["partial_execution_targets"] = json!([id]);
    }
    let resp = match client
        .post(format!("{endpoint}/prompt"))
        .json(&body)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let friendly = translate_comfy_error(&err.to_string());
            emit_comfy_error(
                &app,
                ComfyErrorEvent {
                    shot_id: shot_id.clone(),
                    prompt_id: None,
                    error: friendly.clone(),
                },
            );
            return Err(format!("{}：{}", friendly.title, friendly.detail));
        }
    };

    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    let parsed_body: serde_json::Value =
        serde_json::from_str(&body_text).unwrap_or_else(|_| json!({ "raw": body_text }));

    let top_error_present = parsed_body
        .get("error")
        .map(|v| !v.is_null())
        .unwrap_or(false);

    // ComfyUI may queue valid outputs and report rejected outputs in node_errors.
    if !status.is_success() || top_error_present {
        let friendly = translate_comfy_error(&body_text);
        emit_comfy_error(
            &app,
            ComfyErrorEvent {
                shot_id: shot_id.clone(),
                prompt_id: None,
                error: friendly.clone(),
            },
        );
        return Err(format!("{}：{}", friendly.title, friendly.detail));
    }

    let prompt_id = parsed_body
        .get("prompt_id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "ComfyUI /prompt 未返回有效的 prompt_id".to_string())?
        .to_string();

    let result_shot_id = shot_id.clone();
    let prompt_id_task = prompt_id.clone();
    let endpoint_task = endpoint.clone();
    let app_handle = app.clone();

    let (stop_monitor, mut stopped) = oneshot::channel();
    state
        .lock()
        .map_err(|error| error.to_string())?
        .jobs
        .insert(
            prompt_id.clone(),
            ComfyJob {
                endpoint,
                stop_monitor,
            },
        );
    tokio::spawn(async move {
        let started = Instant::now();

        loop {
            let next_msg = tokio::select! {
                result = tokio::time::timeout(Duration::from_secs(600), ws_stream.next()) => result,
                _ = &mut stopped => {
                    emit_interrupted(&app_handle, &shot_id, &prompt_id_task);
                    break;
                }
            };
            // WebSocket loss leaves the accepted job available to queue/history recovery.
            let Ok(Some(Ok(msg))) = next_msg else {
                break;
            };

            match msg {
                Message::Binary(data) => {
                    if let Some(data_url) = parse_preview_frame(&data) {
                        emit_ui(
                            &app_handle,
                            "comfy:preview",
                            ComfyPreviewEvent {
                                shot_id: shot_id.clone(),
                                prompt_id: prompt_id_task.clone(),
                                data_url,
                            },
                        );
                    }
                }
                Message::Text(text) => {
                    let Ok(ev) = serde_json::from_str::<serde_json::Value>(&text) else {
                        continue;
                    };
                    let Some(ev_type) = ev.get("type").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let data = ev.get("data").unwrap_or(&serde_json::Value::Null);
                    let msg_prompt_id = data.get("prompt_id").and_then(|v| v.as_str());

                    match ev_type {
                        "progress" => {
                            if let Some(pid) = msg_prompt_id {
                                if pid != prompt_id_task {
                                    continue;
                                }
                            }
                            let value =
                                data.get("value").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                            let max = data.get("max").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                            let node = data
                                .get("node")
                                .and_then(|v| v.as_str())
                                .map(str::to_string);

                            emit_ui(
                                &app_handle,
                                "comfy:progress",
                                ComfyProgressEvent {
                                    shot_id: shot_id.clone(),
                                    prompt_id: prompt_id_task.clone(),
                                    value,
                                    max,
                                    node,
                                },
                            );
                        }
                        "executed" => {
                            if msg_prompt_id != Some(prompt_id_task.as_str()) {
                                continue;
                            }
                            if output_id
                                .as_deref()
                                .is_some_and(|id| data["node"].as_str() != Some(id))
                            {
                                continue;
                            }
                            if let Some(first) =
                                data.pointer("/output/images/0").and_then(|v| v.as_object())
                            {
                                if let Some(filename) =
                                    first.get("filename").and_then(|v| v.as_str())
                                {
                                    let subfolder = first
                                        .get("subfolder")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    let folder_type = first
                                        .get("type")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("output");
                                    if folder_type != "output" {
                                        continue;
                                    }
                                    let image_url = build_output_image_url(
                                        filename,
                                        subfolder,
                                        Some(&endpoint_task),
                                    );
                                    emit_ui(
                                        &app_handle,
                                        "comfy:completed",
                                        ComfyCompletedEvent {
                                            shot_id: shot_id.clone(),
                                            prompt_id: prompt_id_task.clone(),
                                            image_url,
                                            filename: filename.to_string(),
                                            subfolder: subfolder.to_string(),
                                            folder_type: folder_type.to_string(),
                                            duration_sec: started.elapsed().as_secs_f64(),
                                        },
                                    );
                                    break;
                                }
                            }
                        }
                        "executing" => {
                            if msg_prompt_id == Some(prompt_id_task.as_str())
                                && data.get("node").map(|v| v.is_null()).unwrap_or(false)
                            {
                                break;
                            }
                        }
                        "execution_error" => {
                            if msg_prompt_id != Some(prompt_id_task.as_str()) {
                                continue;
                            }
                            emit_comfy_error(
                                &app_handle,
                                ComfyErrorEvent {
                                    shot_id: shot_id.clone(),
                                    prompt_id: Some(prompt_id_task.clone()),
                                    error: execution_error(data),
                                },
                            );
                            break;
                        }
                        "execution_interrupted" => {
                            if let Some(pid) = msg_prompt_id {
                                if pid != prompt_id_task {
                                    continue;
                                }
                            }
                            emit_interrupted(&app_handle, &shot_id, &prompt_id_task);
                            break;
                        }
                        _ => {}
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        if let Ok(mut state) = app_handle.comfy_state.lock() {
            state.jobs.remove(&prompt_id_task);
        }
    });

    Ok(QueueResult {
        prompt_id,
        workflow_json: workflow_json.to_string(),
        custom_workflow,
        output_width: dimensions.map(|(width, _)| width),
        output_height: dimensions.map(|(_, height)| height),
        client_id,
        shot_id: result_shot_id,
        refinement: None,
    })
}

pub(crate) fn emit_interrupted(app: &CoreContext, shot_id: &str, prompt_id: &str) {
    emit_comfy_error(
        app,
        ComfyErrorEvent {
            shot_id: shot_id.into(),
            prompt_id: Some(prompt_id.into()),
            error: interrupted_error(),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_http_endpoint_to_ws_url() {
        assert_eq!(
            http_to_ws_url("http://127.0.0.1:8188/", "abc-123").unwrap(),
            "ws://127.0.0.1:8188/ws?clientId=abc-123"
        );
        assert_eq!(
            http_to_ws_url("https://comfy.local", "xyz").unwrap(),
            "wss://comfy.local/ws?clientId=xyz"
        );
    }

    #[test]
    fn parses_binary_preview_frames() {
        // Short buffer
        assert!(parse_preview_frame(&[0, 0, 0, 1]).is_none());

        // Wrong event type
        let wrong_ev = [0, 0, 0, 2, 0, 0, 0, 1, 0xFF, 0xD8];
        assert!(parse_preview_frame(&wrong_ev).is_none());

        // Valid JPEG preview frame
        let jpeg_frame = [0, 0, 0, 1, 0, 0, 0, 1, 0x01, 0x02, 0x03];
        assert_eq!(
            parse_preview_frame(&jpeg_frame).as_deref(),
            Some("data:image/jpeg;base64,AQID")
        );

        // Valid PNG preview frame
        let png_frame = [0, 0, 0, 1, 0, 0, 0, 2, 0x01, 0x02, 0x03];
        assert_eq!(
            parse_preview_frame(&png_frame).as_deref(),
            Some("data:image/png;base64,AQID")
        );
    }
}
