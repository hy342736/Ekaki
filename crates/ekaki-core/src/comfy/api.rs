use crate::comfy::normalize_endpoint;
use crate::context::CoreContext;
use crate::network::HttpClientFactory;
use reqwest::multipart::{Form, Part};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Mutex;

use super::{recovery::ComfyQueue, workflow::IpAdapterReference, ComfyState};

#[derive(Debug, Clone, Serialize)]
pub struct ComfyEnvironment {
    pub checkpoints: Vec<String>,
    pub diffusion_models: Vec<String>,
    pub text_encoders: Vec<String>,
    pub vaes: Vec<String>,
    pub loras: Vec<String>,
    pub upscale_models: Vec<String>,
    pub samplers: Vec<String>,
    pub schedulers: Vec<String>,
    pub has_ipadapter: bool,
    pub has_facedetailer: bool,
    pub has_lanpaint: bool,
    pub has_controlnet: bool,
    pub inpaint_adapters: Vec<InpaintAdapter>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InpaintAdapter {
    pub id: String,
    pub asset: Option<String>,
    pub missing: Vec<String>,
}

pub(super) const ANIMA_WEIGHT: &str = "anima-lllite-inpainting-v2.safetensors";
pub(super) const KREA_WEIGHT: &str = "krea2_anypaint_rank32.safetensors";

pub(super) fn asset_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap()
}

fn detect_inpaint_adapters(
    anima: Option<&serde_json::Value>,
    controlnet: Option<&serde_json::Value>,
    prepare: Option<&serde_json::Value>,
    encode: Option<&serde_json::Value>,
    patch: Option<&serde_json::Value>,
    lora: Option<&serde_json::Value>,
) -> Vec<InpaintAdapter> {
    let mut results = Vec::new();
    // When the plugin is absent, its weights are still listed by ControlNetLoader.
    let anima_loader = match anima {
        Some(_) => (anima, "lllite_name"),
        None => (controlnet, "control_net_name"),
    };
    for (id, loader, input, file) in [
        ("anima_lllite", anima_loader.0, anima_loader.1, ANIMA_WEIGHT),
        ("krea2_anypaint", lora, "lora_name", KREA_WEIGHT),
    ] {
        let mut missing = Vec::new();
        let mut check =
            |node: Option<&serde_json::Value>, name: &str, fields: &[&str], outputs: &[&str]| {
                let Some(node) = node else {
                    missing.push(name.to_owned());
                    return;
                };
                let ports = &node["input"];
                let required = ports["required"].as_object();
                if fields.iter().any(|key| {
                    ports["required"]
                        .get(key)
                        .or_else(|| ports["optional"].get(key))
                        .is_none()
                }) || required
                    .is_some_and(|ports| ports.keys().any(|key| !fields.contains(&key.as_str())))
                    || outputs
                        .iter()
                        .enumerate()
                        .any(|(i, kind)| node["output"][i] != *kind)
                {
                    missing.push(format!("{name} 接口不兼容"));
                }
            };
        if id == "anima_lllite" {
            check(
                anima,
                "AnimaLLLiteApply_sdscripts",
                &[
                    "model",
                    "image",
                    "mask",
                    "strength",
                    "start_percent",
                    "end_percent",
                    "preserve_wrapper",
                    "lllite_name",
                ],
                &["MODEL"],
            );
        } else {
            check(
                prepare,
                "Krea2AnyPaintPrepare",
                &[
                    "source",
                    "generated_mask",
                    "left",
                    "top",
                    "right",
                    "bottom",
                    "reference_max_edge",
                    "boundary_redraw_px",
                ],
                &["IMAGE", "IMAGE", "MASK", "MASK"],
            );
            check(
                encode,
                "Krea2AnyPaintEncode",
                &[
                    "clip",
                    "prompt",
                    "vae",
                    "semantic_reference",
                    "known_image",
                    "keep_mask",
                    "vlm_reference",
                ],
                &["CONDITIONING", "LATENT"],
            );
            check(
                patch,
                "Krea2AnyPaintModelPatch",
                &["model", "kv_cache"],
                &["MODEL"],
            );
            check(
                lora,
                "LoraLoaderModelOnly",
                &["model", "strength_model", "lora_name"],
                &["MODEL"],
            );
        }
        let asset = loader.and_then(|node| {
            extract_combo_options(&node["input"]["required"][input])
                .into_iter()
                .find(|path| asset_name(path).eq_ignore_ascii_case(file))
        });
        if asset.is_none() {
            missing.push(file.to_owned());
        }
        results.push(InpaintAdapter {
            id: id.into(),
            asset,
            missing,
        });
    }
    results
}

pub fn build_output_image_url(filename: &str, subfolder: &str, endpoint: Option<&str>) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query
        .append_pair("filename", filename)
        .append_pair("subfolder", subfolder);
    if let Some(endpoint) = endpoint {
        query.append_pair("endpoint", endpoint);
    }
    format!("comfy-output://local/view?{}", query.finish())
}

/// Parse ComfyUI `/object_info` combo options across legacy array and v0.3+ COMBO schemas.
pub fn extract_combo_options(input_spec: &serde_json::Value) -> Vec<String> {
    let Some(first) = input_spec.get(0) else {
        return Vec::new();
    };

    if let Some(arr) = first.as_array() {
        return arr
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect();
    }

    if first.as_str() == Some("COMBO") {
        if let Some(opts) = input_spec
            .get(1)
            .and_then(|meta| meta.get("options"))
            .and_then(|v| v.as_array())
        {
            return opts
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect();
        }
    }

    Vec::new()
}

pub(super) async fn fetch_node_info(
    client: &reqwest::Client,
    endpoint: &str,
    node_name: &str,
) -> Result<Option<serde_json::Value>, String> {
    let _permit = super::request_gate()
        .acquire()
        .await
        .map_err(|_| "ComfyUI 请求队列已关闭".to_string())?;
    let mut url = url::Url::parse(endpoint).map_err(|_| "无效的 ComfyUI 地址")?;
    url.path_segments_mut()
        .map_err(|_| "无效的 ComfyUI 地址")?
        .pop_if_empty()
        .push("object_info")
        .push(node_name);
    let resp = client
        .get(url)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .map_err(|error| {
            format!(
                "读取 ComfyUI 节点 {node_name} 失败：{}",
                error.without_url()
            )
        })?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    let mut nodes: serde_json::Map<String, serde_json::Value> = resp
        .error_for_status()
        .map_err(|error| {
            format!(
                "读取 ComfyUI 节点 {node_name} 失败：{}",
                error.without_url()
            )
        })?
        .json()
        .await
        .map_err(|_| format!("ComfyUI 节点 {node_name} 返回无效数据"))?;
    Ok(nodes.remove(node_name).filter(|node| !node.is_null()))
}

pub async fn prepare_card_reference(
    app: CoreContext,
    endpoint: String,
    card_id: String,
    proxy: Option<String>,
) -> Result<Option<IpAdapterReference>, String> {
    let _ = proxy;
    let endpoint = normalize_endpoint(&endpoint);
    let url = url::Url::parse(&endpoint).map_err(|_| "无效的 ComfyUI 地址")?;
    let client = HttpClientFactory::from_settings(&app, &url)?;
    let (loader, adapter, models, vision) = tokio::try_join!(
        fetch_node_info(&client, &endpoint, "IPAdapterUnifiedLoader"),
        fetch_node_info(&client, &endpoint, "IPAdapter"),
        fetch_node_info(&client, &endpoint, "IPAdapterModelLoader"),
        fetch_node_info(&client, &endpoint, "CLIPVisionLoader"),
    )?;
    let (Some(loader), Some(_), Some(models), Some(vision)) = (loader, adapter, models, vision)
    else {
        return Ok(None);
    };
    let options = |node: &serde_json::Value, field: &str| {
        node.pointer(&format!("/input/required/{field}"))
            .map(extract_combo_options)
            .unwrap_or_default()
    };
    let has_model = |names: &[String], stem: &str| {
        names.iter().any(|name| {
            let name = name
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(name)
                .to_ascii_lowercase();
            name.rsplit_once('.')
                .is_some_and(|(name, ext)| name == stem && matches!(ext, "safetensors" | "bin"))
        })
    };
    let presets = options(&loader, "preset");
    let weights = options(&models, "ipadapter_file");
    let preset = [
        ("STANDARD (medium strength)", "ip-adapter_sdxl_vit-h"),
        ("PLUS (high strength)", "ip-adapter-plus_sdxl_vit-h"),
    ]
    .into_iter()
    .find(|(preset, weight)| {
        presets.iter().any(|item| item == preset) && has_model(&weights, weight)
    });
    let Some((preset, _)) = preset else {
        return Ok(None);
    };
    if !has_model(
        &options(&vision, "clip_name"),
        "clip-vit-h-14-laion2b-s32b-b79k",
    ) {
        return Ok(None);
    }

    let cover = crate::cards::read_card_cover(&app, &card_id).await?;
    let filename = format!("{:x}.png", Sha256::digest(&cover));
    let subfolder = "ekaki-references";
    let form = Form::new()
        .part("image", Part::bytes(cover).file_name(filename.clone()))
        .text("type", "input")
        .text("subfolder", subfolder)
        .text("overwrite", "true");
    client
        .post(format!("{endpoint}/upload/image"))
        .multipart(form)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("上传角色卡参考图失败：{error}"))?;
    Ok(Some(IpAdapterReference {
        image: format!("{subfolder}/{filename}"),
        preset: preset.to_owned(),
        weight: 0.55,
    }))
}

pub async fn inspect_comfy_environment(endpoint: String) -> Result<ComfyEnvironment, String> {
    inspect_environment(&endpoint, 10).await
}

pub(crate) async fn inspect_environment(
    endpoint: &str,
    _timeout_secs: u64,
) -> Result<ComfyEnvironment, String> {
    let normalized = normalize_endpoint(endpoint);
    let client = HttpClientFactory::local_shared()?;

    let (
        ckpt_info,
        unet_info,
        clip_info,
        vae_info,
        lora_info,
        upscale_info,
        ksampler_info,
        ip_unified,
        ip_model,
        face_detailer,
        lanpaint,
        controlnet,
        anima_lllite,
        anypaint_prepare,
        anypaint_encode,
        anypaint_patch,
        model_lora,
    ) = tokio::try_join!(
        fetch_node_info(&client, &normalized, "CheckpointLoaderSimple"),
        fetch_node_info(&client, &normalized, "UNETLoader"),
        fetch_node_info(&client, &normalized, "CLIPLoader"),
        fetch_node_info(&client, &normalized, "VAELoader"),
        fetch_node_info(&client, &normalized, "LoraLoader"),
        fetch_node_info(&client, &normalized, "UpscaleModelLoader"),
        fetch_node_info(&client, &normalized, "KSampler"),
        fetch_node_info(&client, &normalized, "IPAdapterUnifiedLoader"),
        fetch_node_info(&client, &normalized, "IPAdapterModelLoader"),
        fetch_node_info(&client, &normalized, "FaceDetailer"),
        fetch_node_info(&client, &normalized, "LanPaint_KSampler"),
        fetch_node_info(&client, &normalized, "ControlNetLoader"),
        fetch_node_info(&client, &normalized, "AnimaLLLiteApply_sdscripts"),
        fetch_node_info(&client, &normalized, "Krea2AnyPaintPrepare"),
        fetch_node_info(&client, &normalized, "Krea2AnyPaintEncode"),
        fetch_node_info(&client, &normalized, "Krea2AnyPaintModelPatch"),
        fetch_node_info(&client, &normalized, "LoraLoaderModelOnly"),
    )?;

    let checkpoints = ckpt_info
        .as_ref()
        .and_then(|n| n.pointer("/input/required/ckpt_name"))
        .map(extract_combo_options)
        .unwrap_or_default();

    let diffusion_models = unet_info
        .as_ref()
        .and_then(|n| n.pointer("/input/required/unet_name"))
        .map(extract_combo_options)
        .unwrap_or_default();

    let text_encoders = clip_info
        .as_ref()
        .and_then(|n| n.pointer("/input/required/clip_name"))
        .map(extract_combo_options)
        .unwrap_or_default();

    let vaes = vae_info
        .as_ref()
        .and_then(|n| n.pointer("/input/required/vae_name"))
        .map(extract_combo_options)
        .unwrap_or_default();

    let loras = lora_info
        .as_ref()
        .and_then(|n| n.pointer("/input/required/lora_name"))
        .map(extract_combo_options)
        .unwrap_or_default();

    let samplers = ksampler_info
        .as_ref()
        .and_then(|n| n.pointer("/input/required/sampler_name"))
        .map(extract_combo_options)
        .unwrap_or_default();

    let schedulers = ksampler_info
        .as_ref()
        .and_then(|n| n.pointer("/input/required/scheduler"))
        .map(extract_combo_options)
        .unwrap_or_default();

    let inpaint_adapters = detect_inpaint_adapters(
        anima_lllite.as_ref(),
        controlnet.as_ref(),
        anypaint_prepare.as_ref(),
        anypaint_encode.as_ref(),
        anypaint_patch.as_ref(),
        model_lora.as_ref(),
    );

    Ok(ComfyEnvironment {
        checkpoints,
        diffusion_models,
        text_encoders,
        vaes,
        loras,
        upscale_models: upscale_info
            .as_ref()
            .and_then(|n| n.pointer("/input/required/model_name"))
            .map(extract_combo_options)
            .unwrap_or_default(),
        samplers,
        schedulers,
        has_ipadapter: ip_unified.is_some() || ip_model.is_some(),
        has_facedetailer: face_detailer.is_some(),
        has_lanpaint: lanpaint.is_some(),
        has_controlnet: controlnet.is_some(),
        inpaint_adapters,
    })
}

pub async fn interrupt_comfy(
    app: CoreContext,
    state: &Mutex<ComfyState>,
    prompt_id: String,
    endpoint: String,
    shot_id: String,
) -> Result<(), String> {
    let endpoint = state
        .lock()
        .map_err(|error| error.to_string())?
        .jobs
        .get(&prompt_id)
        .map(|job| job.endpoint.clone())
        .unwrap_or_else(|| normalize_endpoint(&endpoint));
    let version = super::probe_system_stats(&endpoint, 5).await?;
    let supported = version
        .as_deref()
        .and_then(|version| semver::Version::parse(version.trim_start_matches('v')).ok())
        .is_some_and(|version| version >= semver::Version::new(0, 3, 57));
    if !supported {
        return Err("按任务中断需要 ComfyUI 0.3.57 或更新版本".into());
    }
    let client = HttpClientFactory::local_shared()?;
    let queue = ComfyQueue::read(&client, &endpoint).await?;
    let pending = queue.pending(&prompt_id);
    if pending {
        client
            .post(format!("{endpoint}/queue"))
            .json(&json!({"delete": [&prompt_id]}))
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|error| format!("移除 ComfyUI 排队任务失败：{error}"))?;
    } else if !queue.running(&prompt_id) {
        return Err("此任务已离开 ComfyUI 队列".into());
    }
    // The queued task may have started by the time the deletion arrived.
    client
        .post(format!("{endpoint}/interrupt"))
        .json(&json!({"prompt_id": &prompt_id}))
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("中断 ComfyUI 任务失败：{error}"))?;
    if pending {
        if let Some(job) = state
            .lock()
            .map_err(|error| error.to_string())?
            .jobs
            .remove(&prompt_id)
        {
            let _ = job.stop_monitor.send(());
        } else {
            super::ws::emit_interrupted(&app, &shot_id, &prompt_id);
        }
    }
    Ok(())
}

pub async fn free_comfy_vram(endpoint: String) -> Result<(), String> {
    let normalized = normalize_endpoint(&endpoint);
    let client = HttpClientFactory::local_shared()?;
    let resp = client
        .post(format!("{normalized}/free"))
        .json(&json!({ "unload_models": true, "free_memory": true }))
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| format!("释放 ComfyUI 显存失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "ComfyUI /free 返回 HTTP {}",
            resp.status().as_u16()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adapters_require_their_own_ports_and_exact_weights() {
        let mut anima = json!({"output":["MODEL"],"input":{"required":{
            "model":["MODEL"],"image":["IMAGE"],"strength":["FLOAT"],"start_percent":["FLOAT"],
            "end_percent":["FLOAT"],"preserve_wrapper":["BOOLEAN"],
            "lllite_name":["COMBO",{"options":["Anima\\anima-lllite-inpainting-v2.safetensors"]}]
        },"optional":{"mask":["MASK"]}}});
        let lora = json!({"output":["MODEL"],"input":{"required":{"model":["MODEL"],"strength_model":["FLOAT"],"lora_name":[[KREA_WEIGHT]]}}});
        let check = |a: &serde_json::Value| {
            detect_inpaint_adapters(Some(a), None, None, None, None, Some(&lora))
        };
        let result = check(&anima);
        assert!(result[0].missing.is_empty());
        assert_eq!(
            result[0].asset.as_deref(),
            Some("Anima\\anima-lllite-inpainting-v2.safetensors")
        );
        assert_eq!(result[1].missing.len(), 3);
        anima["input"]["required"]["lllite_name"] =
            json!([["anima-lllite-inpainting-v2-backup.safetensors"]]);
        assert_eq!(check(&anima)[0].missing, [ANIMA_WEIGHT]);
        anima["input"]["required"]["new_required_port"] = json!(["BOOLEAN"]);
        assert_eq!(
            check(&anima)[0].missing,
            ["AnimaLLLiteApply_sdscripts 接口不兼容", ANIMA_WEIGHT]
        );
        anima["input"]["required"]
            .as_object_mut()
            .unwrap()
            .remove("new_required_port");
        anima["input"]["optional"] = json!({});
        assert_eq!(check(&anima)[0].missing.len(), 2);
    }

    #[test]
    fn finds_existing_weight_even_without_the_anima_plugin() {
        let loader = json!({"input":{"required":{"control_net_name":[[ANIMA_WEIGHT]]}}});
        let result = detect_inpaint_adapters(None, Some(&loader), None, None, None, None);
        assert_eq!(result[0].asset.as_deref(), Some(ANIMA_WEIGHT));
        assert_eq!(result[0].missing, ["AnimaLLLiteApply_sdscripts"]);
    }

    #[test]
    fn extracts_legacy_and_combo_options() {
        let legacy = json!([["a.safetensors", "b.safetensors"], {}]);
        assert_eq!(
            extract_combo_options(&legacy),
            vec!["a.safetensors".to_string(), "b.safetensors".to_string()]
        );

        let combo_v3 = json!(["COMBO", { "options": ["euler", "euler_ancestral"] }]);
        assert_eq!(
            extract_combo_options(&combo_v3),
            vec!["euler".to_string(), "euler_ancestral".to_string()]
        );

        let empty = json!(["INT", { "default": 28 }]);
        assert!(extract_combo_options(&empty).is_empty());
    }

    #[test]
    fn encodes_view_url_safely() {
        let url = build_output_image_url("shot 01.png", "ekaki\\default", None);
        assert!(url.starts_with("comfy-output://local/view?"));
        assert_eq!(
            url::Url::parse(&url).unwrap().query().unwrap(),
            "filename=shot+01.png&subfolder=ekaki%5Cdefault"
        );
    }
}
