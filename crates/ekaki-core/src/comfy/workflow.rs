use super::recipe_sync::{is_class, linked_to, Graph};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

const TXT2IMG_BASIC_TEMPLATE: &str = include_str!("../../../../workflows/txt2img_basic.json");

#[derive(Debug, Clone, Deserialize)]
pub struct Txt2ImgRequest {
    pub endpoint: String,
    pub shot_id: String,
    pub project_slug: String,
    pub checkpoint: String,
    #[serde(default)]
    pub model_kind: Option<String>,
    #[serde(default)]
    pub clip_name: Option<String>,
    #[serde(default)]
    pub clip_type: Option<String>,
    #[serde(default)]
    pub vae_name: Option<String>,
    pub positive: String,
    pub character_prompt: Option<String>,
    pub style_prompt: Option<String>,
    pub negative: String,
    // Missing on legacy recipes, whose dimensions describe the first pass.
    #[serde(default)]
    pub final_size: bool,
    pub width: u32,
    pub height: u32,
    pub steps: u32,
    pub cfg: f64,
    pub sampler: String,
    pub scheduler: String,
    #[serde(deserialize_with = "deserialize_seed")]
    pub seed: u64,
    pub lora_name: Option<String>,
    pub lora_weight: Option<f64>,
    pub loras: Option<Vec<SelectedLora>>,
    #[serde(default)]
    pub install_path: String,
    pub ipadapter: Option<IpAdapterReference>,
    pub workflow_json: Option<String>,
    pub custom_workflow: Option<super::custom_workflows::WorkflowSnapshot>,
    #[serde(default)]
    pub single_image: bool,
    #[serde(default)]
    pub pipeline_mode: Option<PipelineMode>,
    pub composition: Option<super::composition::Composition>,
    #[serde(default)]
    pub hires_scale: Option<f64>,
    #[serde(default)]
    pub hires_denoise: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PipelineMode {
    SinglePass,
    TwoStageHires,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum LoraCategory {
    Character,
    Style,
    Lighting,
    Other,
}

impl LoraCategory {
    pub fn key(self) -> &'static str {
        match self {
            Self::Character => "character",
            Self::Style => "style",
            Self::Lighting => "lighting",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SelectedLora {
    pub filename: String,
    pub category: LoraCategory,
    pub weight: f64,
    pub enabled: bool,
    #[serde(
        rename = "clipWeight",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub clip_weight: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IpAdapterReference {
    pub image: String,
    pub preset: String,
    pub weight: f64,
}

fn deserialize_seed<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Seed {
        Integer(u64),
        Decimal(String),
    }
    match Seed::deserialize(deserializer)? {
        Seed::Integer(seed) => Ok(seed),
        Seed::Decimal(seed) => seed.parse().map_err(serde::de::Error::custom),
    }
}

/// Restrict SaveImage subfolder segment to safe ASCII characters to block path traversal.
pub fn sanitize_project_slug(input: &str) -> String {
    let mut slug = String::with_capacity(input.len());
    let mut prev_underscore = false;

    for ch in input.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            slug.push(ch.to_ascii_lowercase());
            prev_underscore = false;
        } else if !prev_underscore && !slug.is_empty() {
            slug.push('_');
            prev_underscore = true;
        }
    }

    let trimmed = slug.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "default".to_string()
    } else {
        trimmed
    }
}

impl Txt2ImgRequest {
    pub(super) fn first_pass(&self, size: u32, workflow_scale: f64) -> u32 {
        if !self.final_size {
            return if self.custom_workflow.is_some() {
                size
            } else {
                clamp_dimension(size)
            };
        }
        let scale = self
            .composition
            .as_ref()
            .and_then(|plan| plan.upscale.as_ref())
            .map_or(1.0, |upscale| upscale.scale);
        ((size as f64 / (workflow_scale * scale * 8.0)).round() as u32).clamp(2, 16384 / 8) * 8
    }

    pub(super) fn base_dimension(&self, size: u32) -> u32 {
        let scale = if self.composition.is_none()
            && self.pipeline_mode == Some(PipelineMode::TwoStageHires)
        {
            self.hires_scale.unwrap_or(1.5).clamp(1.2, 2.0)
        } else {
            1.0
        };
        self.first_pass(size, scale)
    }
}

// Preserve the historical ceiling only for first-pass recipes without a target.
fn clamp_dimension(dim: u32) -> u32 {
    let clamped = dim.clamp(256, 2048);
    (clamped / 8) * 8
}

fn active_lora(req: &Txt2ImgRequest) -> Option<(&str, f64)> {
    let name =
        req.lora_name.as_deref().map(str::trim).filter(|name| {
            !name.is_empty() && !name.eq_ignore_ascii_case("none") && *name != "无"
        })?;
    let weight = req.lora_weight.unwrap_or(0.0);
    if weight > 0.0 {
        Some((name, weight))
    } else {
        None
    }
}

fn build_split_unet_workflow(
    req: &Txt2ImgRequest,
    unet_name: &str,
    width: u32,
    height: u32,
    steps: u32,
    sampler: &str,
    scheduler: &str,
    prefix: &str,
) -> Result<serde_json::Value, String> {
    let clip_name = req
        .clip_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "分体式 UNET 底模缺少文本编码器（Text Encoder / CLIPLoader）".to_string())?;
    let vae_name = req
        .vae_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "分体式 UNET 底模缺少 VAE（VAELoader）".to_string())?;
    let clip_type = req
        .clip_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("stable_diffusion");

    let mut workflow = json!({
        "1": {
            "class_type": "UNETLoader",
            "inputs": {
                "unet_name": unet_name,
                "weight_dtype": "default"
            }
        },
        "2": {
            "class_type": "CLIPLoader",
            "inputs": {
                "clip_name": clip_name,
                "type": clip_type,
                "device": "default"
            }
        },
        "3": {
            "class_type": "VAELoader",
            "inputs": {
                "vae_name": vae_name
            }
        },
        "4": {
            "class_type": "CLIPTextEncode",
            "inputs": {
                "text": req.positive,
                "clip": ["2", 0]
            }
        },
        "5": {
            "class_type": "CLIPTextEncode",
            "inputs": {
                "text": req.negative,
                "clip": ["2", 0]
            }
        },
        "6": {
            "class_type": "EmptyLatentImage",
            "inputs": {
                "width": width,
                "height": height,
                "batch_size": 1
            }
        },
        "7": {
            "class_type": "KSampler",
            "inputs": {
                "model": ["1", 0],
                "positive": ["4", 0],
                "negative": ["5", 0],
                "latent_image": ["6", 0],
                "seed": req.seed,
                "steps": steps,
                "cfg": req.cfg,
                "sampler_name": sampler,
                "scheduler": scheduler,
                "denoise": 1.0
            }
        },
        "8": {
            "class_type": "VAEDecode",
            "inputs": {
                "samples": ["7", 0],
                "vae": ["3", 0]
            }
        },
        "9": {
            "class_type": "SaveImage",
            "inputs": {
                "images": ["8", 0],
                "filename_prefix": prefix
            }
        }
    });

    if let Some((lora_name, lora_weight)) = active_lora(req) {
        if let Some(root) = workflow.as_object_mut() {
            root.insert(
                "10".to_string(),
                json!({
                    "class_type": "LoraLoader",
                    "inputs": {
                        "model": ["1", 0],
                        "clip": ["2", 0],
                        "lora_name": lora_name,
                        "strength_model": lora_weight,
                        "strength_clip": lora_weight
                    }
                }),
            );
            if let Some(n4) = root.get_mut("4").and_then(|v| v.get_mut("inputs")) {
                n4["clip"] = json!(["10", 1]);
            }
            if let Some(n5) = root.get_mut("5").and_then(|v| v.get_mut("inputs")) {
                n5["clip"] = json!(["10", 1]);
            }
            if let Some(n7) = root.get_mut("7").and_then(|v| v.get_mut("inputs")) {
                n7["model"] = json!(["10", 0]);
            }
        }
    }

    Ok(workflow)
}

const HIRES_SCALE: &str = "ekaki-hires-scale";
const HIRES_ENCODE: &str = "ekaki-hires-encode";
const HIRES_SAMPLER: &str = "ekaki-hires-sampler";
const HIRES_DECODE: &str = "ekaki-hires-decode";

pub fn build_txt2img_workflow(req: &Txt2ImgRequest) -> Result<Value, String> {
    let mut graph = build_single_pass(req)?;
    if req.composition.is_none()
        && req.custom_workflow.is_none()
        && req.pipeline_mode == Some(PipelineMode::TwoStageHires)
    {
        append_hires_stage(graph.as_object_mut().expect("API workflow object"), req)?;
    }
    Ok(graph)
}

const FINAL_SIZE: &str = "ekaki-final-size";

// Latents have an 8 px grid. Imported graphs can also resize after sampling.
pub(super) fn finish_size(graph: &mut Value, req: &Txt2ImgRequest) -> Result<(), String> {
    if !req.final_size {
        return Ok(());
    }
    let custom = req.custom_workflow.as_ref();
    if (custom.is_none() || graph.get("ekaki-mix-scale").is_some())
        && req.width % 8 == 0
        && req.height % 8 == 0
    {
        return Ok(());
    }
    let graph = graph.as_object_mut().unwrap();
    let save = if let Some(snapshot) = custom {
        snapshot.output_id.clone()
    } else {
        graph
            .iter()
            .find(|(_, node)| is_class(node, "SaveImage"))
            .map(|(id, _)| id.clone())
            .ok_or("工作流缺少保存图片节点。")?
    };
    if graph.contains_key(FINAL_SIZE) {
        return Err("工作流已有同名尺寸节点，请先重命名。".into());
    }
    let image = graph[&save]["inputs"]["images"].clone();
    graph.insert(FINAL_SIZE.into(), json!({
        "class_type":"ImageScale", "_meta":{"ekaki_restore_size":true},
        "inputs":{"image":image,"width":req.width,"height":req.height,"crop":"disabled","upscale_method":"bicubic"}
    }));
    graph.get_mut(&save).unwrap()["inputs"]["images"] = json!([FINAL_SIZE, 0]);
    Ok(())
}

pub(super) fn remove_final_size(graph: &mut Graph) {
    if graph
        .get(FINAL_SIZE)
        .is_some_and(|node| node["_meta"]["ekaki_restore_size"] == true)
    {
        let source = graph.remove(FINAL_SIZE).unwrap()["inputs"]["image"].take();
        reconnect(graph, FINAL_SIZE, &source);
    }
}

pub(super) fn output_dimensions(graph: &Value) -> Option<(u32, u32)> {
    let graph = graph.as_object()?;
    let node = if let Some(scale) = graph
        .get(FINAL_SIZE)
        .or_else(|| graph.get("ekaki-mix-scale"))
        .or_else(|| graph.get(HIRES_SCALE))
    {
        scale
    } else {
        let sampler = graph.values().find(|node| is_class(node, "KSampler"))?;
        linked_to(graph, sampler, "latent_image").ok()?.1
    };
    let inputs = &node["inputs"];
    Some((
        u32::try_from(inputs["width"].as_u64()?).ok()?,
        u32::try_from(inputs["height"].as_u64()?).ok()?,
    ))
}

// Queued graphs are reused as recipe templates. Recover the first pass before applying edits.
pub(super) fn remove_hires_stage(graph: &mut Graph) {
    if !graph.contains_key(HIRES_SAMPLER) {
        return;
    }
    let Some(scale) = graph.remove(HIRES_SCALE) else {
        return;
    };
    graph.remove(HIRES_SAMPLER);
    let (source_id, original) = if is_class(&scale, "LatentUpscale") {
        (HIRES_SAMPLER, &scale["inputs"]["samples"])
    } else {
        graph.remove(HIRES_ENCODE);
        graph.remove(HIRES_DECODE);
        (HIRES_DECODE, &scale["inputs"]["image"])
    };
    reconnect(graph, source_id, original);
}

pub(super) fn reconnect(graph: &mut Graph, source_id: &str, original: &Value) {
    for inputs in graph
        .values_mut()
        .filter_map(|node| node["inputs"].as_object_mut())
    {
        for input in inputs.values_mut() {
            if input
                .as_array()
                .is_some_and(|link| link.len() == 2 && link[0].as_str() == Some(source_id))
            {
                *input = original.clone();
            }
        }
    }
}

// A quick-hires result saved as a custom template still follows edits to its first pass.
pub(super) fn refresh_quick_hires(graph: &mut Graph, req: &Txt2ImgRequest) {
    let Some(node) = graph.get_mut(HIRES_SCALE) else {
        return;
    };
    let Some(scale) = node["_meta"]["ekaki_scale_factor"].as_f64() else {
        return;
    };
    for (key, size) in [("width", req.width), ("height", req.height)] {
        let output = if req.final_size {
            req.first_pass(size, 1.0)
        } else {
            clamp_dimension((size as f64 * scale).round() as u32)
        };
        node["inputs"][key] = json!(output);
    }
    if let Some(sampler) = graph.get_mut(HIRES_SAMPLER) {
        sampler["inputs"]["seed"] = json!(req.seed ^ 0x9E37_79B9);
    }
}

fn append_hires_stage(graph: &mut Graph, req: &Txt2ImgRequest) -> Result<(), String> {
    let scale = req.hires_scale.unwrap_or(1.5);
    if !scale.is_finite() {
        return Err("高清放大倍率必须是有限数字。".into());
    }
    let scale = scale.clamp(1.2, 2.0);
    let checkpoint = req.checkpoint.to_ascii_lowercase();
    let is_turbo = checkpoint.contains("krea2") && checkpoint.contains("turbo");
    let denoise = req
        .hires_denoise
        .unwrap_or(if is_turbo { 0.45 } else { 0.36 });
    if !(0.20..=0.75).contains(&denoise) {
        return Err("二采重绘幅度须在 0.20 到 0.75 之间。".into());
    }

    let single_node_id = |class| {
        let mut nodes = graph.iter().filter(|(_, node)| is_class(node, class));
        match (nodes.next(), nodes.next()) {
            (Some((id, _)), None) => Ok(id.clone()),
            _ => Err(format!("双采高清需要工作流中有且仅有一个 {class} 节点。")),
        }
    };
    let sampler = single_node_id("KSampler")?;
    let decode = single_node_id("VAEDecode")?;
    let save = single_node_id("SaveImage")?;
    let (_, latent) = linked_to(graph, &graph[&sampler], "latent_image")?;
    let scaled_dimension = |key| {
        latent["inputs"][key]
            .as_u64()
            .map(|size| clamp_dimension((size as f64 * scale).round() as u32))
            .ok_or_else(|| format!("双采高清缺少一采尺寸 {key}。"))
    };
    let (width, height) = if req.final_size {
        (
            req.width.next_multiple_of(8),
            req.height.next_multiple_of(8),
        )
    } else {
        (scaled_dimension("width")?, scaled_dimension("height")?)
    };
    let vae = graph[&decode]["inputs"]["vae"].clone();
    let mut sampler_inputs = graph[&sampler]["inputs"].clone();
    let steps = sampler_inputs["steps"]
        .as_u64()
        .ok_or("双采高清缺少一采步数。")?;
    sampler_inputs["steps"] = json!(((steps * 2) / 3).max(if is_turbo { 6 } else { 8 }));
    sampler_inputs["seed"] = json!(req.seed ^ 0x9E37_79B9);
    sampler_inputs["denoise"] = json!(denoise);
    let (class, source_field, source_id, method) = if is_turbo {
        ("LatentUpscale", "samples", &sampler, "bislerp")
    } else {
        ("ImageScale", "image", &decode, "lanczos")
    };
    let mut scale_inputs = json!({
        "width": width, "height": height, "crop": "disabled", "upscale_method": method
    });
    scale_inputs[source_field] = json!([source_id, 0]);
    graph.insert(
        HIRES_SCALE.into(),
        json!({ "class_type": class, "inputs": scale_inputs, "_meta": { "ekaki_scale_factor":scale } }),
    );
    if is_turbo {
        sampler_inputs["latent_image"] = json!([HIRES_SCALE, 0]);
        graph.get_mut(&decode).unwrap()["inputs"]["samples"] = json!([HIRES_SAMPLER, 0]);
    } else {
        graph.insert(
            HIRES_ENCODE.into(),
            json!({
                "class_type": "VAEEncode", "inputs": { "pixels": [HIRES_SCALE, 0], "vae": vae }
            }),
        );
        sampler_inputs["latent_image"] = json!([HIRES_ENCODE, 0]);
        graph.insert(
            HIRES_DECODE.into(),
            json!({
                "class_type": "VAEDecode", "inputs": { "samples": [HIRES_SAMPLER, 0], "vae": vae }
            }),
        );
        graph.get_mut(&save).unwrap()["inputs"]["images"] = json!([HIRES_DECODE, 0]);
    }
    graph.insert(
        HIRES_SAMPLER.into(),
        json!({ "class_type": "KSampler", "inputs": sampler_inputs }),
    );
    Ok(())
}

fn build_single_pass(req: &Txt2ImgRequest) -> Result<Value, String> {
    if let Some(raw) = &req.workflow_json {
        return super::recipe_sync::apply_recipe(raw, req);
    }
    if req.loras.iter().flatten().any(|lora| lora.enabled) {
        return Err("多 LoRA 需要选择可回放的 ComfyUI 工作流".into());
    }
    let model_name = req.checkpoint.trim();
    if model_name.is_empty() {
        return Err(
            "未选择本地底模（Checkpoint / Diffusion Model），无法构建生图工作流".to_string(),
        );
    }

    let width = req.base_dimension(req.width);
    let height = req.base_dimension(req.height);
    let steps = req.steps.max(1);
    let sampler = if req.sampler.trim().is_empty() {
        "euler_ancestral"
    } else {
        req.sampler.trim()
    };
    let scheduler = if req.scheduler.trim().is_empty() {
        "normal"
    } else {
        req.scheduler.trim()
    };
    let prefix = format!("ekaki/{}/shot", sanitize_project_slug(&req.project_slug));

    if req.model_kind.as_deref() == Some("unet") {
        return build_split_unet_workflow(
            req, model_name, width, height, steps, sampler, scheduler, &prefix,
        );
    }

    let mut workflow: serde_json::Value = serde_json::from_str(TXT2IMG_BASIC_TEMPLATE)
        .map_err(|e| format!("内置 txt2img 工作流模板解析失败: {e}"))?;

    let root = workflow
        .as_object_mut()
        .ok_or_else(|| "工作流模板根节点不是 JSON Object".to_string())?;

    if let Some(n1) = root.get_mut("1").and_then(|v| v.get_mut("inputs")) {
        n1["ckpt_name"] = json!(model_name);
    }
    if let Some(n2) = root.get_mut("2").and_then(|v| v.get_mut("inputs")) {
        n2["text"] = json!(req.positive);
    }
    if let Some(n3) = root.get_mut("3").and_then(|v| v.get_mut("inputs")) {
        n3["text"] = json!(req.negative);
    }
    if let Some(n4) = root.get_mut("4").and_then(|v| v.get_mut("inputs")) {
        n4["width"] = json!(width);
        n4["height"] = json!(height);
    }
    if let Some(n5) = root.get_mut("5").and_then(|v| v.get_mut("inputs")) {
        n5["seed"] = json!(req.seed);
        n5["steps"] = json!(steps);
        n5["cfg"] = json!(req.cfg);
        n5["sampler_name"] = json!(sampler);
        n5["scheduler"] = json!(scheduler);
    }
    if let Some(n7) = root.get_mut("7").and_then(|v| v.get_mut("inputs")) {
        n7["filename_prefix"] = json!(prefix);
    }

    if let Some((lora_name, lora_weight)) = active_lora(req) {
        root.insert(
            "8".to_string(),
            json!({
                "class_type": "LoraLoader",
                "inputs": {
                    "model": ["1", 0],
                    "clip": ["1", 1],
                    "lora_name": lora_name,
                    "strength_model": lora_weight,
                    "strength_clip": lora_weight
                }
            }),
        );

        if let Some(n2) = root.get_mut("2").and_then(|v| v.get_mut("inputs")) {
            n2["clip"] = json!(["8", 1]);
        }
        if let Some(n3) = root.get_mut("3").and_then(|v| v.get_mut("inputs")) {
            n3["clip"] = json!(["8", 1]);
        }
        if let Some(n5) = root.get_mut("5").and_then(|v| v.get_mut("inputs")) {
            n5["model"] = json!(["8", 0]);
        }
    }

    if let Some(reference) = &req.ipadapter {
        let model = root["5"]["inputs"]["model"].clone();
        root.insert(
            "9".into(),
            json!({ "class_type": "LoadImage", "inputs": { "image": reference.image } }),
        );
        root.insert("10".into(), json!({
            "class_type": "IPAdapterUnifiedLoader", "inputs": { "model": model, "preset": reference.preset }
        }));
        root.insert("11".into(), json!({
            "class_type": "IPAdapter",
            "inputs": {
                "model": ["10", 0], "ipadapter": ["10", 1], "image": ["9", 0],
                "weight": reference.weight, "start_at": 0.0, "end_at": 1.0, "weight_type": "standard"
            }
        }));
        root.get_mut("5").expect("built-in workflow has a sampler")["inputs"]["model"] =
            json!(["11", 0]);
    }

    Ok(workflow)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_req() -> Txt2ImgRequest {
        Txt2ImgRequest {
            endpoint: "http://127.0.0.1:8188".to_string(),
            shot_id: "shot_1".to_string(),
            project_slug: "Sky Atelier".to_string(),
            checkpoint: "illustriousXL_v10.safetensors".to_string(),
            model_kind: None,
            clip_name: None,
            clip_type: None,
            vae_name: None,
            positive: "1girl, blue eyes, seaside".to_string(),
            character_prompt: None,
            style_prompt: None,
            negative: "lowres, bad anatomy".to_string(),
            final_size: false,
            width: 833,
            height: 1216,
            steps: 28,
            cfg: 5.5,
            sampler: "euler_ancestral".to_string(),
            scheduler: "normal".to_string(),
            seed: 424242,
            workflow_json: None,
            custom_workflow: None,
            single_image: false,
            pipeline_mode: None,
            composition: None,
            hires_scale: None,
            hires_denoise: None,
            ipadapter: None,
            lora_name: None,
            lora_weight: None,
            loras: None,
            install_path: String::new(),
        }
    }

    #[test]
    fn final_pixels_survive_sampling_scaling_and_replay() {
        for (width, height) in [(2560, 1440), (3840, 2160), (3072, 2048), (1366, 769)] {
            for model in ["内置：Anima 文生图", "内置：Krea 2 Turbo 文生图"] {
                for hires in [false, true] {
                    let mut req = sample_req();
                    req.final_size = true;
                    req.width = width;
                    req.height = height;
                    req.checkpoint = model.into();
                    req.workflow_json =
                        super::super::recipe_sync::builtin_workflow(model).map(str::to_owned);
                    req.pipeline_mode = hires.then_some(PipelineMode::TwoStageHires);
                    let mut graph = build_txt2img_workflow(&req).unwrap();
                    finish_size(&mut graph, &req).unwrap();
                    assert_eq!(output_dimensions(&graph), Some((width, height)));
                    assert_eq!(graph["6"]["inputs"]["width"].as_u64().unwrap() % 8, 0);
                    if hires && width == 2560 {
                        assert_eq!(graph["6"]["inputs"]["width"], 1704);
                        assert_eq!(graph[HIRES_SCALE]["inputs"]["width"], 2560);
                    }
                    req.workflow_json = Some(graph.to_string());
                    let mut replay = build_txt2img_workflow(&req).unwrap();
                    finish_size(&mut replay, &req).unwrap();
                    assert_eq!(graph, replay);
                }
            }
        }
    }

    #[test]
    fn final_pixels_for_both_composition_orders() {
        for last in [false, true] {
            let mut req = sample_req();
            req.width = 2560;
            req.height = 1440;
            req.final_size = true;
            req.composition = Some(
                serde_json::from_value(json!({
                    "upscaleLast":last, "second":{"denoise":0.35}, "upscale":{"scale":1.5}
                }))
                .unwrap(),
            );
            let mut graph = build_txt2img_workflow(&req).unwrap();
            super::super::composition::append(&mut graph, &req, req.composition.as_ref().unwrap())
                .unwrap();
            finish_size(&mut graph, &req).unwrap();
            assert_eq!(graph["4"]["inputs"]["width"], 1704);
            assert_eq!(graph["4"]["inputs"]["height"], 960);
            assert_eq!(output_dimensions(&graph), Some((2560, 1440)));
        }
    }

    #[test]
    fn composition_orders_replay_without_stacking() {
        for (second, upscale, last) in [
            (true, false, false),
            (false, true, false),
            (true, true, false),
            (true, true, true),
        ] {
            let mut req = sample_req();
            req.width = 512;
            req.height = 512;
            req.checkpoint = "anima-base-v1.0.safetensors".into();
            req.model_kind = Some("unet".into());
            req.workflow_json = super::super::recipe_sync::builtin_workflow("内置：Anima 文生图")
                .map(str::to_owned);
            req.positive =
                "still life, blue porcelain teapot on a wooden table, flowers, sunlight".into();
            req.negative = "blurry".into();
            req.steps = 12;
            req.cfg = 4.0;
            let plan = serde_json::from_value(json!({
                "upscaleLast":last,
                "second":second.then(||json!({"steps":6,"cfg":1.0,"denoise":0.35,
                    "model":"unet::krea2_turbo_fp8_scaled.safetensors","loras":[]})),
                "upscale":upscale.then(||json!({"scale":1.5,"model":"4x-AnimeSharp.pth"}))
            }))
            .unwrap();
            let mut graph = build_txt2img_workflow(&req).unwrap();
            super::super::composition::append(&mut graph, &req, &plan).unwrap();
            let end = if second && (!upscale || !last) {
                "ekaki-mix-decode"
            } else {
                "ekaki-mix-scale"
            };
            assert_eq!(graph["9"]["inputs"]["images"][0], end);
            let size = if upscale { 768 } else { 512 };
            assert_eq!(output_dimensions(&graph), Some((size, size)));
            if second {
                assert_eq!(
                    graph["ekaki-mix-encode"]["inputs"]["pixels"][0],
                    if upscale && !last {
                        "ekaki-mix-scale"
                    } else {
                        "8"
                    }
                );
                assert_eq!(graph["ekaki-mix-base-2"]["inputs"]["type"], "krea2");
                assert_eq!(graph["ekaki-mix-base-4"]["inputs"]["text"], req.positive);
                assert_eq!(graph["ekaki-mix-sampler"]["inputs"]["steps"], 6);
            }
            if upscale {
                assert_eq!(
                    graph["ekaki-mix-upscale"]["inputs"]["image"][0],
                    if last { "ekaki-mix-decode" } else { "8" }
                );
            }
            req.workflow_json = Some(graph.to_string());
            let mut replay = build_txt2img_workflow(&req).unwrap();
            super::super::composition::append(&mut replay, &req, &plan).unwrap();
            assert_eq!(replay, graph);
        }
    }

    #[test]
    fn inherited_second_pass_and_quick_template_follow_the_first_pass() {
        let mut req = sample_req();
        req.width = 512;
        req.height = 512;
        let mut graph = build_txt2img_workflow(&req).unwrap();
        let plan = serde_json::from_value(json!({"upscaleLast":false, "second":{"denoise":0.28}}))
            .unwrap();
        super::super::composition::append(&mut graph, &req, &plan).unwrap();
        assert_eq!(
            graph["ekaki-mix-sampler"]["inputs"]["model"],
            graph["5"]["inputs"]["model"]
        );
        assert_eq!(
            graph["ekaki-mix-encode"]["inputs"]["pixels"],
            json!(["6", 0])
        );
        assert_eq!(output_dimensions(&graph), Some((512, 512)));
        req.pipeline_mode = Some(PipelineMode::TwoStageHires);
        let mut quick = build_txt2img_workflow(&req).unwrap();
        req.seed = 42;
        req.width = 800;
        refresh_quick_hires(quick.as_object_mut().unwrap(), &req);
        assert_eq!(
            quick[HIRES_SAMPLER]["inputs"]["seed"],
            req.seed ^ 0x9E37_79B9
        );
        assert_eq!(output_dimensions(&quick), Some((1200, 768)));
    }

    #[test]
    fn sanitizes_project_slug_against_traversal() {
        assert_eq!(sanitize_project_slug("../etc/passwd"), "etc_passwd");
        assert_eq!(sanitize_project_slug("///"), "default");
        assert_eq!(sanitize_project_slug("Anime_Girl-01"), "anime_girl-01");
    }

    #[test]
    fn patches_basic_workflow_and_clamps_dimensions() {
        let wf = build_txt2img_workflow(&sample_req()).expect("workflow builds");
        assert_eq!(
            wf["1"]["inputs"]["ckpt_name"],
            "illustriousXL_v10.safetensors"
        );
        assert_eq!(wf["2"]["inputs"]["text"], "1girl, blue eyes, seaside");
        assert_eq!(wf["3"]["inputs"]["text"], "lowres, bad anatomy");
        assert_eq!(wf["4"]["inputs"]["width"], 832);
        assert_eq!(wf["4"]["inputs"]["height"], 1216);
        assert_eq!(wf["5"]["inputs"]["seed"], 424242);
        assert_eq!(
            wf["7"]["inputs"]["filename_prefix"],
            "ekaki/sky_atelier/shot"
        );
        assert!(wf.get("8").is_none());
    }

    #[test]
    fn anima_hires_uses_lanczos_and_replays_the_first_pass() {
        let mut req = sample_req();
        req.checkpoint = "anima-base-v1.0.safetensors".into();
        req.workflow_json =
            super::super::recipe_sync::builtin_workflow("内置：Anima 文生图").map(str::to_owned);
        req.pipeline_mode = Some(PipelineMode::TwoStageHires);
        req.lora_name = Some("style.safetensors".into());
        req.lora_weight = Some(0.7);

        let graph = build_txt2img_workflow(&req).unwrap();
        assert_eq!(graph["6"]["inputs"]["width"], 832);
        assert_eq!(graph[HIRES_SCALE]["class_type"], "ImageScale");
        assert_eq!(graph[HIRES_SCALE]["inputs"]["upscale_method"], "lanczos");
        assert_eq!(graph[HIRES_SCALE]["inputs"]["image"], json!(["8", 0]));
        assert_eq!(graph[HIRES_ENCODE]["class_type"], "VAEEncode");
        assert_eq!(graph[HIRES_ENCODE]["inputs"]["vae"], json!(["3", 0]));
        assert_eq!(graph[HIRES_SAMPLER]["class_type"], "KSampler");
        assert_eq!(
            graph[HIRES_SAMPLER]["inputs"]["latent_image"],
            json!([HIRES_ENCODE, 0])
        );
        assert_eq!(graph[HIRES_SAMPLER]["inputs"]["denoise"], 0.36);
        assert_eq!(graph[HIRES_SAMPLER]["inputs"]["steps"], 18);
        assert_eq!(
            graph[HIRES_SAMPLER]["inputs"]["seed"],
            req.seed ^ 0x9E37_79B9
        );
        for key in [
            "model",
            "positive",
            "negative",
            "cfg",
            "sampler_name",
            "scheduler",
        ] {
            assert_eq!(
                graph[HIRES_SAMPLER]["inputs"][key],
                graph["7"]["inputs"][key]
            );
        }
        assert_eq!(graph["9"]["inputs"]["images"], json!([HIRES_DECODE, 0]));
        assert_eq!(output_dimensions(&graph), Some((1248, 1824)));

        req.workflow_json = Some(graph.to_string());
        assert_eq!(build_txt2img_workflow(&req).unwrap(), graph);
        req.pipeline_mode = Some(PipelineMode::SinglePass);
        let replay = build_txt2img_workflow(&req).unwrap();
        assert!(replay.get(HIRES_SAMPLER).is_none());
        assert_eq!(replay["9"]["inputs"]["images"], json!(["8", 0]));
        assert_eq!(output_dimensions(&replay), Some((832, 1216)));
    }

    #[test]
    fn krea_turbo_hires_uses_latent_scaling_and_bounds_the_parameters() {
        let mut req = sample_req();
        req.checkpoint = "Krea2_TURBO.safetensors".into();
        req.workflow_json =
            super::super::recipe_sync::builtin_workflow("内置：Krea 2 Turbo 文生图")
                .map(str::to_owned);
        req.pipeline_mode = Some(PipelineMode::TwoStageHires);
        req.steps = 8;
        req.hires_scale = Some(3.0);

        let graph = build_txt2img_workflow(&req).unwrap();
        assert_eq!(graph[HIRES_SCALE]["class_type"], "LatentUpscale");
        assert_eq!(graph[HIRES_SCALE]["inputs"]["upscale_method"], "bislerp");
        assert_eq!(graph[HIRES_SCALE]["inputs"]["samples"], json!(["7", 0]));
        assert_eq!(
            graph[HIRES_SAMPLER]["inputs"]["latent_image"],
            json!([HIRES_SCALE, 0])
        );
        assert_eq!(graph[HIRES_SAMPLER]["inputs"]["denoise"], 0.45);
        assert_eq!(graph[HIRES_SAMPLER]["inputs"]["steps"], 6);
        assert_eq!(graph["8"]["inputs"]["samples"], json!([HIRES_SAMPLER, 0]));
        assert_eq!(graph["9"]["inputs"]["images"], json!(["8", 0]));
        assert!(graph.get(HIRES_ENCODE).is_none());
        assert_eq!(output_dimensions(&graph), Some((1664, 2048)));

        req.workflow_json = Some(graph.to_string());
        req.hires_denoise = Some(0.20);
        req.hires_scale = Some(1.0);
        let graph = build_txt2img_workflow(&req).unwrap();
        assert_eq!(graph[HIRES_SAMPLER]["inputs"]["denoise"], 0.20);
        assert_eq!(output_dimensions(&graph), Some((992, 1456)));
        for denoise in [0.19, 0.76, f64::INFINITY, f64::NAN] {
            req.hires_denoise = Some(denoise);
            assert!(build_txt2img_workflow(&req)
                .unwrap_err()
                .contains("重绘幅度"));
        }
        req.hires_scale = Some(f64::INFINITY);
        assert!(build_txt2img_workflow(&req)
            .unwrap_err()
            .contains("放大倍率"));
    }

    #[test]
    fn injects_lora_loader_and_rewires_clips_and_model() {
        let mut req = sample_req();
        req.lora_name = Some("lily_style.safetensors".to_string());
        req.lora_weight = Some(0.85);

        let wf = build_txt2img_workflow(&req).expect("workflow with lora builds");
        assert_eq!(wf["8"]["class_type"], "LoraLoader");
        assert_eq!(wf["8"]["inputs"]["lora_name"], "lily_style.safetensors");
        assert_eq!(wf["8"]["inputs"]["strength_model"], 0.85);
        assert_eq!(wf["2"]["inputs"]["clip"], json!(["8", 1]));
        assert_eq!(wf["3"]["inputs"]["clip"], json!(["8", 1]));
        assert_eq!(wf["5"]["inputs"]["model"], json!(["8", 0]));
    }

    #[test]
    fn applies_the_card_reference_after_lora_and_keeps_it_on_rerun() {
        let mut request = sample_req();
        request.lora_name = Some("character.safetensors".into());
        request.lora_weight = Some(0.7);
        request.ipadapter = Some(IpAdapterReference {
            image: "ekaki-references/card.png".into(),
            preset: "STANDARD (medium strength)".into(),
            weight: 0.55,
        });
        let graph = build_txt2img_workflow(&request).unwrap();
        assert_eq!(graph["5"]["inputs"]["model"], json!(["11", 0]));
        assert_eq!(graph["10"]["inputs"]["model"], json!(["8", 0]));
        assert_eq!(graph["11"]["inputs"]["image"], json!(["9", 0]));
        assert_eq!(graph["9"]["inputs"]["image"], "ekaki-references/card.png");

        request.workflow_json = Some(graph.to_string());
        request.steps = 12;
        let rerun = build_txt2img_workflow(&request).unwrap();
        assert_eq!(rerun["5"]["inputs"]["steps"], 12);
        assert_eq!(rerun["11"], graph["11"]);
    }

    #[test]
    fn builds_split_unet_workflow_with_clip_and_vae() {
        let mut req = sample_req();
        req.checkpoint = "anima-base-v1.0.safetensors".to_string();
        req.model_kind = Some("unet".to_string());
        req.clip_name = Some("qwen_3_06b_base.safetensors".to_string());
        req.vae_name = Some("qwen_image_vae.safetensors".to_string());
        req.sampler = "euler".to_string();
        req.scheduler = "simple".to_string();

        let wf = build_txt2img_workflow(&req).expect("split unet builds");
        assert_eq!(wf["1"]["class_type"], "UNETLoader");
        assert_eq!(
            wf["1"]["inputs"]["unet_name"],
            "anima-base-v1.0.safetensors"
        );
        assert_eq!(wf["2"]["class_type"], "CLIPLoader");
        assert_eq!(
            wf["2"]["inputs"]["clip_name"],
            "qwen_3_06b_base.safetensors"
        );
        assert_eq!(wf["2"]["inputs"]["type"], "stable_diffusion");
        assert_eq!(wf["3"]["class_type"], "VAELoader");
        assert_eq!(wf["3"]["inputs"]["vae_name"], "qwen_image_vae.safetensors");
        assert_eq!(wf["7"]["inputs"]["model"], json!(["1", 0]));
        assert_eq!(
            wf["9"]["inputs"]["filename_prefix"],
            "ekaki/sky_atelier/shot"
        );
        assert!(wf.get("10").is_none());
    }

    #[test]
    fn injects_lora_loader_into_split_unet_workflow() {
        let mut req = sample_req();
        req.checkpoint = "One obsession_animaV5turbo.safetensors".to_string();
        req.model_kind = Some("unet".to_string());
        req.clip_name = Some("qwen_3_06b_base.safetensors".to_string());
        req.vae_name = Some("qwen_image_vae.safetensors".to_string());
        req.lora_name = Some("anima-aesthetic-improvement-v1.1.safetensors".to_string());
        req.lora_weight = Some(0.75);

        let wf = build_txt2img_workflow(&req).expect("split unet + lora builds");
        assert_eq!(wf["10"]["class_type"], "LoraLoader");
        assert_eq!(wf["10"]["inputs"]["model"], json!(["1", 0]));
        assert_eq!(wf["10"]["inputs"]["clip"], json!(["2", 0]));
        assert_eq!(wf["4"]["inputs"]["clip"], json!(["10", 1]));
        assert_eq!(wf["5"]["inputs"]["clip"], json!(["10", 1]));
        assert_eq!(wf["7"]["inputs"]["model"], json!(["10", 0]));
    }
}
