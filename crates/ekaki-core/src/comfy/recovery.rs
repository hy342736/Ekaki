use super::{
    api::build_output_image_url,
    error_dict::{execution_error, interrupted_error, FriendlyComfyError},
    normalize_endpoint,
    ws::{ComfyCompletedEvent, ComfyErrorEvent},
    ComfyState,
};
use crate::network::HttpClientFactory;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashMap, sync::Mutex};

#[derive(Deserialize)]
pub struct SavedComfyJob {
    shot_id: String,
    prompt_id: uuid::Uuid,
}

#[derive(Serialize)]
#[serde(tag = "status", content = "event", rename_all = "snake_case")]
pub enum ComfyJobUpdate {
    Completed(ComfyCompletedEvent),
    Failed(ComfyErrorEvent),
}

#[derive(Deserialize)]
pub(crate) struct ComfyQueue {
    queue_pending: Vec<Vec<Value>>,
    queue_running: Vec<Vec<Value>>,
}

impl ComfyQueue {
    pub(crate) async fn read(client: &reqwest::Client, endpoint: &str) -> Result<Self, String> {
        client
            .get(format!("{endpoint}/queue"))
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|error| format!("读取 ComfyUI 队列失败：{error}"))?
            .json()
            .await
            .map_err(|error| format!("无法读取 ComfyUI 队列：{error}"))
    }

    pub(crate) fn pending(&self, prompt_id: &str) -> bool {
        self.queue_pending
            .iter()
            .any(|item| item.get(1).and_then(Value::as_str) == Some(prompt_id))
    }

    pub(crate) fn running(&self, prompt_id: &str) -> bool {
        self.queue_running
            .iter()
            .any(|item| item.get(1).and_then(Value::as_str) == Some(prompt_id))
    }
}

pub async fn recover_comfy_jobs(
    state: &Mutex<ComfyState>,
    endpoint: String,
    jobs: Vec<SavedComfyJob>,
) -> Result<Vec<ComfyJobUpdate>, String> {
    let jobs: Vec<_> = {
        let state = state.lock().map_err(|error| error.to_string())?;
        jobs.into_iter()
            .filter(|job| !state.jobs.contains_key(&job.prompt_id.to_string()))
            .collect()
    };
    if jobs.is_empty() {
        return Ok(Vec::new());
    }
    let endpoint = normalize_endpoint(&endpoint);
    let client = HttpClientFactory::local_shared()?;
    let queue = ComfyQueue::read(&client, &endpoint).await?;
    let mut updates = Vec::new();
    for job in jobs {
        let prompt_id = job.prompt_id.to_string();
        // Read the queue before history so a job completing in between remains discoverable.
        if queue.pending(&prompt_id) || queue.running(&prompt_id) {
            continue;
        }
        let history: HashMap<String, Value> = client
            .get(format!("{endpoint}/history/{prompt_id}"))
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|error| format!("读取 ComfyUI 生成历史失败：{error}"))?
            .json()
            .await
            .map_err(|error| format!("无法读取 ComfyUI 生成历史：{error}"))?;
        updates.push(history_update(
            &endpoint,
            job.shot_id,
            prompt_id.clone(),
            history.get(&prompt_id),
        ));
    }
    Ok(updates)
}

fn history_update(
    endpoint: &str,
    shot_id: String,
    prompt_id: String,
    entry: Option<&Value>,
) -> ComfyJobUpdate {
    let error = if let Some(entry) = entry {
        let messages = entry.pointer("/status/messages").and_then(Value::as_array);
        let terminal = messages
            .into_iter()
            .flatten()
            .find_map(|event| match event[0].as_str() {
                Some("execution_interrupted") => Some(interrupted_error()),
                Some("execution_error") => Some(execution_error(&event[1])),
                _ => None,
            });
        if let Some(error) = terminal {
            error
        } else {
            if let Some((filename, subfolder)) = entry["outputs"]
                .as_object()
                .into_iter()
                .flat_map(|nodes| nodes.values())
                .filter_map(|node| node["images"].as_array())
                .flatten()
                .find_map(|image| {
                    let filename = image["filename"].as_str()?;
                    (image["type"].as_str() == Some("output"))
                        .then_some((filename, image["subfolder"].as_str().unwrap_or("")))
                })
            {
                let timestamp = |kind| {
                    messages.into_iter().flatten().find_map(|event| {
                        (event[0].as_str() == Some(kind))
                            .then(|| event[1]["timestamp"].as_u64())
                            .flatten()
                    })
                };
                let duration_sec = timestamp("execution_start")
                    .zip(timestamp("execution_success"))
                    .map_or(0.0, |(start, end)| {
                        end.saturating_sub(start) as f64 / 1000.0
                    });
                return ComfyJobUpdate::Completed(ComfyCompletedEvent {
                    shot_id,
                    prompt_id,
                    image_url: build_output_image_url(filename, subfolder, Some(endpoint)),
                    filename: filename.into(),
                    subfolder: subfolder.into(),
                    folder_type: "output".into(),
                    duration_sec,
                });
            }
            FriendlyComfyError {
                code: "NO_OUTPUT_IMAGE".into(),
                title: "未找到成图输出文件".into(),
                detail: "工作流已结束，但没有有效的 SaveImage 成图记录。".into(),
                suggestion: "请查看 ComfyUI 生成记录和 SaveImage 节点。".into(),
                raw: String::new(),
            }
        }
    } else {
        FriendlyComfyError {
            code: "JOB_MISSING".into(),
            title: "找不到这次生成任务".into(),
            detail: "原 ComfyUI 的队列和历史记录中都没有这次任务。".into(),
            suggestion: "若 ComfyUI 已重启或清空历史，请按原配方重新生成。".into(),
            raw: String::new(),
        }
    };
    ComfyJobUpdate::Failed(ComfyErrorEvent {
        shot_id,
        prompt_id: Some(prompt_id),
        error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recovery_selects_saved_output_and_keeps_its_endpoint() {
        let entry = json!({
            "status": {"messages": [
                ["execution_start", {"timestamp": 10_000}],
                ["execution_success", {"timestamp": 12_100}]
            ]},
            "outputs": {
                "1": {"images": [{"filename":"temp.png", "type":"temp"}]},
                "2": {"images": [{"filename":"shot.png", "type":"output", "subfolder":"ekaki/project"}]}
            }
        });
        let result = history_update(
            "http://127.0.0.1:8189",
            "shot".into(),
            "prompt".into(),
            Some(&entry),
        );
        let ComfyJobUpdate::Completed(event) = result else {
            panic!("Expected a saved output")
        };
        assert_eq!(event.filename, "shot.png");
        assert_eq!(event.subfolder, "ekaki/project");
        assert_eq!(event.duration_sec, 2.1);
        assert!(event
            .image_url
            .contains("endpoint=http%3A%2F%2F127.0.0.1%3A8189"));
    }

    #[test]
    fn recovery_distinguishes_cancelled_failed_and_missing_jobs() {
        for (entry, expected) in [
            (
                Some(json!({"status": {"messages": [["execution_interrupted", {}]]}})),
                "INTERRUPTED",
            ),
            (
                Some(
                    json!({"status": {"messages": [["execution_error", {"exception_message": "CUDA out of memory"}]]}}),
                ),
                "CUDA_OOM",
            ),
            (
                Some(
                    json!({"outputs": {"1": {"images":[{"filename":"preview.png","type":"temp"}]}}}),
                ),
                "NO_OUTPUT_IMAGE",
            ),
            (None, "JOB_MISSING"),
        ] {
            let result = history_update(
                "http://127.0.0.1:8188",
                "shot".into(),
                "prompt".into(),
                entry.as_ref(),
            );
            let ComfyJobUpdate::Failed(event) = result else {
                panic!("Expected a failed job")
            };
            assert_eq!(event.error.code, expected);
        }
    }
}
