use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FriendlyComfyError {
    pub code: String,
    pub title: String,
    pub detail: String,
    pub suggestion: String,
    pub raw: String,
}

pub(crate) fn execution_error(data: &serde_json::Value) -> FriendlyComfyError {
    let kind = data["exception_type"].as_str().unwrap_or("ExecutionError");
    let message = data["exception_message"].as_str().unwrap_or("");
    let node = data["node_type"].as_str().unwrap_or("UnknownNode");
    translate_comfy_error(&format!("[{node}] {kind}: {message}"))
}

pub(crate) fn interrupted_error() -> FriendlyComfyError {
    FriendlyComfyError {
        code: "INTERRUPTED".into(),
        title: "已中断生成".into(),
        detail: "这次 ComfyUI 生成已取消。".into(),
        suggestion: "你可以修改提示词或参数后重新发起生成。".into(),
        raw: String::new(),
    }
}

fn truncate_raw(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let prefix: String = trimmed.chars().take(max_chars).collect();
        format!("{prefix}…")
    }
}

/// Translate raw ComfyUI / reqwest execution errors into clear Chinese diagnostics.
pub fn translate_comfy_error(raw: &str) -> FriendlyComfyError {
    let lower = raw.to_lowercase();
    let snippet = truncate_raw(raw, 400);

    if lower.contains("cuda out of memory")
        || lower.contains("out of memory")
        || lower.contains("allocation on device")
        || lower.contains("cublas_status_alloc_failed")
    {
        return FriendlyComfyError {
            code: "CUDA_OOM".to_string(),
            title: "显存不足（CUDA Out of Memory）".to_string(),
            detail: "当前任务在推理或解码阶段超出了本机显卡可用显存（8GB 档位常见于高分辨率或叠加多节点）。".to_string(),
            suggestion: "建议将尺寸降回 832×1216 或以下、点击释放显存（/free）卸载缓存模型，或在 ComfyUI 启动参数中添加 --lowvram。".to_string(),
            raw: snippet,
        };
    }

    if ((lower.contains("ckpt_name") || lower.contains("unet_name"))
        && (lower.contains("not in") || lower.contains("value_not_in_list")))
        || (lower.contains("checkpoint")
            && (lower.contains("not found") || lower.contains("cannot find")))
    {
        let directory = if lower.contains("unet_name") {
            "models/diffusion_models"
        } else {
            "models/checkpoints"
        };
        return FriendlyComfyError {
            code: "MISSING_CHECKPOINT".to_string(),
            title: "找不到指定的底模".to_string(),
            detail: format!("ComfyUI 的 {directory} 目录中未找到该配方指定的底模文件。"),
            suggestion: format!("请选择已扫描到的本地底模，或确认模型已放入 ComfyUI/{directory}。"),
            raw: snippet,
        };
    }

    if (lower.contains("lora_name")
        && (lower.contains("not in") || lower.contains("value_not_in_list")))
        || (lower.contains("lora")
            && (lower.contains("not found") || lower.contains("cannot find")))
    {
        return FriendlyComfyError {
            code: "MISSING_LORA".to_string(),
            title: "找不到指定的 LoRA 模型".to_string(),
            detail: "工作流引用的 LoRA 文件在 ComfyUI 的 models/loras 目录中不存在。".to_string(),
            suggestion: "请在 ComfyUI 中换用已有的 LoRA，或从工作流移除缺失的 LoRA 节点后重试。"
                .to_string(),
            raw: snippet,
        };
    }

    if lower.contains("missing_node_type")
        || lower.contains("cannot execute because a node")
        || lower.contains("missing node")
        || lower.contains("unknown node")
        || (lower.contains("class_type")
            && (lower.contains("not found")
                || lower.contains("missing")
                || lower.contains("invalid")))
    {
        let detail = serde_json::from_str::<serde_json::Value>(raw)
            .ok()
            .and_then(|body| {
                body.pointer("/error/extra_info/class_type")
                    .and_then(serde_json::Value::as_str)
                    .map(|node| format!("当前 ComfyUI 缺少工作流需要的节点：{node}。"))
            })
            .unwrap_or_else(|| "当前 ComfyUI 缺少工作流需要的节点。".into());
        return FriendlyComfyError {
            code: "MISSING_NODE".to_string(),
            title: "缺少 ComfyUI 节点".to_string(),
            detail,
            suggestion: "请换用本机已有的节点，或选择可在当前 ComfyUI 上运行的工作流。".to_string(),
            raw: snippet,
        };
    }

    if lower.contains("nan")
        || lower.contains("invalid value encountered")
        || (lower.contains("vae") && lower.contains("overflow"))
    {
        return FriendlyComfyError {
            code: "VAE_NAN".to_string(),
            title: "VAE 解码数值溢出（黑图 / NaN）".to_string(),
            detail: "半精度（fp16）VAE 解码时出现数值溢出，导致结果异常或黑图。".to_string(),
            suggestion: "建议在 ComfyUI 启动参数加入 --no-half-vae，或更换带 fp16-fix 的 SDXL/Illustrious VAE。".to_string(),
            raw: snippet,
        };
    }

    if lower.contains("connection refused")
        || lower.contains("tcp connect error")
        || lower.contains("timed out")
        || lower.contains("error sending request")
    {
        return FriendlyComfyError {
            code: "CONNECTION_FAILED".to_string(),
            title: "无法连接到本地 ComfyUI 服务".to_string(),
            detail: "本地 ComfyUI HTTP/WS 接口未响应或进程尚未就绪。".to_string(),
            suggestion: "请先运行 /comfy start 启动本地 ComfyUI，并在设置中确认端口地址（默认 http://127.0.0.1:8188）是否正确。".to_string(),
            raw: snippet,
        };
    }

    FriendlyComfyError {
        code: "COMFY_EXECUTION_ERROR".to_string(),
        title: "ComfyUI 工作流执行失败".to_string(),
        detail: "ComfyUI 返回了执行异常或参数校验错误。".to_string(),
        suggestion:
            "可展开右侧「ComfyUI 画布 ]」查看节点控制台，或根据下方原始报错调整参数后重试。"
                .to_string(),
        raw: snippet,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_a_missing_diffusion_model() {
        let raw = r#"{"node_errors":{"1":{"errors":[{"type":"value_not_in_list","details":"unet_name: 'missing.safetensors' not in ['anima-base-v1.0.safetensors']"}],"class_type":"UNETLoader"}}}"#;
        let error = translate_comfy_error(raw);

        assert_eq!(error.code, "MISSING_CHECKPOINT");
        assert!(error.detail.contains("models/diffusion_models"));
    }

    #[test]
    fn translates_all_error_categories() {
        assert_eq!(
            translate_comfy_error(
                "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 1.20 GiB"
            )
            .code,
            "CUDA_OOM"
        );
        assert_eq!(
            translate_comfy_error(
                "Prompt outputs failed validation: ckpt_name: Value not in list: 'foo.safetensors'"
            )
            .code,
            "MISSING_CHECKPOINT"
        );
        assert_eq!(
            translate_comfy_error("LoraLoader failed: lora_name not in ['a.safetensors']").code,
            "MISSING_LORA"
        );
        assert_eq!(
            translate_comfy_error(
                "Cannot execute because a node is missing the class_type property: FaceDetailer"
            )
            .code,
            "MISSING_NODE"
        );
        let missing_node = translate_comfy_error(
            r#"{"error":{"type":"missing_node_type","message":"Node 'Detailer' not found.","extra_info":{"node_id":"4","class_type":"FaceDetailer"}},"node_errors":{}}"#,
        );
        assert_eq!(missing_node.code, "MISSING_NODE");
        assert!(missing_node.detail.contains("FaceDetailer"));
        assert_eq!(
            translate_comfy_error(
                "RuntimeWarning: invalid value encountered in cast; NaNs produced in VAE"
            )
            .code,
            "VAE_NAN"
        );
        assert_eq!(
            translate_comfy_error("error sending request for url (http://127.0.0.1:8188/prompt): tcp connect error: connection refused").code,
            "CONNECTION_FAILED"
        );
        assert_eq!(
            translate_comfy_error("Unexpected internal node panic xyz").code,
            "COMFY_EXECUTION_ERROR"
        );
    }
}
