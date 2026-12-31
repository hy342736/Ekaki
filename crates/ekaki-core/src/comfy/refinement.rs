use super::output::{endpoint_url, ImageRef};
use super::recipe_sync::{api_graph, linked_to, parse_workflow_json, Graph};
use super::workflow::sanitize_project_slug;
use super::ws::{submit_graph, QueueResult};
use super::ComfyState;
use crate::context::CoreContext;
use crate::network::{is_loopback, HttpClientFactory};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::multipart::{Form, Part};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::Cursor, sync::Mutex};

const OUTPUT: &str = "9";
const SOURCE: &str = "ekaki-refine-source";
const MASK: &str = "ekaki-refine-mask";
const SCALED: &str = "ekaki-refine-scaled";
const ENCODED: &str = "ekaki-refine-encoded";
const LATENT: &str = "ekaki-refine-latent";
const COMPOSITE: &str = "ekaki-refine-composite";
const LLLITE: &str = "ekaki-refine-anima-lllite";
const ANYPAINT_PREPARE: &str = "ekaki-refine-anypaint-prepare";
const ANYPAINT_ENCODE: &str = "ekaki-refine-anypaint-encode";
const ANYPAINT_MODEL: &str = "ekaki-refine-anypaint-model";
const ANYPAINT_LORA: &str = "ekaki-refine-anypaint-lora";

#[derive(Deserialize)]
pub struct RefinementRequest {
    endpoint: String,
    shot_id: String,
    project_slug: String,
    workflow_json: String,
    source_filename: String,
    source_subfolder: String,
    workflow_binding: Option<super::custom_workflows::WorkflowSnapshot>,
    #[serde(flatten)]
    operation: Operation,
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
enum Operation {
    Inpaint {
        mask_png: String,
        options: Option<InpaintOptions>,
        prompt: String,
        #[serde(default)]
        denoise: Option<f64>,
    },
    Upscale {
        #[serde(default)]
        denoise: Option<f64>,
    },
}

#[derive(Deserialize)]
struct InpaintOptions {
    lanpaint: bool,
    adapter: Option<InpaintAdapterChoice>,
    crop_size: Option<u32>,
    context: f64,
    loras: Option<Vec<super::workflow::SelectedLora>>,
    steps: Option<u32>,
    cfg: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InpaintAdapterId {
    AnimaLllite,
    Krea2Anypaint,
}

#[derive(Deserialize)]
pub(super) struct InpaintAdapterChoice {
    id: InpaintAdapterId,
    asset: String,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct RefinementResult {
    mode: &'static str,
    denoise: f64,
    width: u32,
    height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    mask_path: Option<String>,
}

fn add_node(graph: &mut Graph, id: &str, class_type: &str, inputs: Value) {
    graph.insert(
        id.into(),
        json!({ "class_type": class_type, "inputs": inputs }),
    );
}

pub(super) fn standard_sampler(node: &Value) -> bool {
    node["class_type"] == "KSampler"
        || (node["class_type"] == "LanPaint_KSampler" && node["_meta"]["ekaki_lanpaint"] == true)
}

pub(super) fn reset_sampler(node: &mut Value) {
    if node["_meta"]["ekaki_lanpaint"] == true {
        node["class_type"] = json!("KSampler");
        node["_meta"]
            .as_object_mut()
            .unwrap()
            .remove("ekaki_lanpaint");
        for key in [
            "LanPaint_NumSteps",
            "LanPaint_PromptMode",
            "LanPaint_Info",
            "Inpainting_mode",
        ] {
            node["inputs"].as_object_mut().unwrap().remove(key);
        }
    }
}

// Only replace explicit loader chains. Reconnect both MODEL and CLIP before removing a loader.
fn replace_loras(
    graph: &mut Graph,
    sampler: &str,
    loras: &[super::workflow::SelectedLora],
) -> Result<(), String> {
    let mut pending: Vec<_> = loras.iter().filter(|l| l.enabled).collect();
    for lora in &pending {
        if !(0.0..=2.0).contains(&lora.weight) || lora.filename.trim().is_empty() {
            return Err("请选择 LoRA，并将权重设在 0 到 2 之间。".into());
        }
    }
    // Keep existing connections, including CLIP branches and the loader order.
    let mut loaders = Vec::new();
    for (id, node) in graph.iter_mut() {
        match node["class_type"].as_str() {
            Some("LoraLoader" | "LoraLoaderModelOnly") => {
                let inputs = &mut node["inputs"];
                if let Some(i) = pending
                    .iter()
                    .position(|l| inputs["lora_name"] == l.filename)
                {
                    let lora = pending.remove(i);
                    inputs["strength_model"] = json!(lora.weight);
                    if let Some(weight) = lora.clip_weight {
                        if inputs.get("strength_clip").is_some() {
                            inputs["strength_clip"] = json!(weight);
                        }
                    }
                } else {
                    loaders.push(id.clone());
                }
            }
            Some("Power Lora Loader (rgthree)") => {
                for (key, slot) in node["inputs"].as_object_mut().unwrap() {
                    if !key.starts_with("lora_") || slot["on"] != true {
                        continue;
                    }
                    if let Some(i) = pending.iter().position(|l| slot["lora"] == l.filename) {
                        let lora = pending.remove(i);
                        slot["strength"] = json!(lora.weight);
                        if let Some(weight) = lora.clip_weight {
                            slot["strengthTwo"] = json!(weight);
                        }
                    } else {
                        slot["on"] = json!(false);
                    }
                }
            }
            Some(class) if class.to_ascii_lowercase().contains("lora") => {
                return Err(format!(
                    "无法替换 {class}，请沿用原图 LoRA 或选择独立底模。"
                ))
            }
            _ => {}
        }
    }
    for id in loaders {
        let loader = graph.remove(&id).unwrap();
        for node in graph.values_mut() {
            for input in node["inputs"].as_object_mut().unwrap().values_mut() {
                if input.get(0).and_then(Value::as_str) == Some(&id) {
                    let field = match input[1].as_u64() {
                        Some(0) => "model",
                        Some(1) => "clip",
                        _ => return Err("无法替换多输出 LoRA，请沿用原图配置。".into()),
                    };
                    *input = loader["inputs"]
                        .get(field)
                        .ok_or("LoRA 缺少输入连接。")?
                        .clone();
                }
            }
        }
    }
    let mut model = graph[sampler]["inputs"]["model"].clone();
    for lora in pending {
        let id = (0..)
            .map(|i| format!("ekaki-lora-{}-{i}", lora.category.key()))
            .find(|id| !graph.contains_key(id))
            .unwrap();
        add_node(
            graph,
            &id,
            "LoraLoaderModelOnly",
            json!({
                "model":model, "lora_name": lora.filename, "strength_model":lora.weight
            }),
        );
        model = json!([id, 0]);
    }
    graph.get_mut(sampler).unwrap()["inputs"]["model"] = model;
    Ok(())
}

#[derive(Debug, PartialEq)]
struct Rect {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

impl Rect {
    fn padded(self, size: (u32, u32), context: f64) -> Self {
        let side = ((self.w.max(self.h) as f64 * context).ceil() as u32).max(64);
        let axis = |start: u32, len: u32, limit: u32| {
            let span = side.min(limit);
            (
                start.saturating_sub((span - len) / 2).min(limit - span),
                span,
            )
        };
        let (x, w) = axis(self.x, self.w, size.0);
        let (y, h) = axis(self.y, self.h, size.1);
        Self { x, y, w, h }
    }
}

const CROP: &str = "ekaki-refine-crop";
const CROP_MASK: &str = "ekaki-refine-crop-mask";
const BLEND_MASK: &str = "ekaki-refine-blend-mask";
const BLEND_CROP: &str = "ekaki-refine-blend-crop";
const RESTORE: &str = "ekaki-refine-restore";

fn customize_inpaint(
    graph: &mut Graph,
    output: &str,
    options: &InpaintOptions,
    area: Rect,
) -> Result<(), String> {
    let (composite, blend) = linked_to(graph, &graph[output], "images")?;
    if blend["class_type"] != "ImageCompositeMasked" {
        return Err("自选工作流请使用其原有的重绘方式。".into());
    }
    let (_, decode) = linked_to(graph, blend, "source")?;
    let (sampler, sample) = linked_to(graph, decode, "samples")?;
    let (latent, noise) = linked_to(graph, sample, "latent_image")?;
    let (encoded, _) = linked_to(graph, noise, "samples")?;
    let (composite, sampler, latent, encoded) = (
        composite.to_owned(),
        sampler.to_owned(),
        latent.to_owned(),
        encoded.to_owned(),
    );
    let (_, mask_loader) = linked_to(graph, blend, "mask")?;
    let mask_file = mask_loader["inputs"]["image"].clone();
    let source = blend["inputs"]["destination"].clone();
    let mask = blend["inputs"]["mask"].clone();
    let image = blend["inputs"]["source"].clone();
    add_node(
        graph,
        BLEND_MASK,
        "LoadImageMask",
        json!({"image":mask_file,"channel":"green"}),
    );
    if let Some(target) = options.crop_size {
        if !matches!(target, 512 | 768 | 1024) {
            return Err("局部精修分辨率无效。".into());
        }
        let Rect { x, y, w, h } = area;
        let longest = w.max(h);
        // Preserve aspect ratio, round to VAE-friendly dimensions and never shrink the selection.
        let scaled = |v: u32| {
            ((v as f64 * target.max(longest) as f64 / longest as f64 / 16.0).ceil() as u32) * 16
        };
        add_node(
            graph,
            CROP,
            "ImageCrop",
            json!({"image":source,"x":x,"y":y,"width":w,"height":h}),
        );
        add_node(
            graph,
            CROP_MASK,
            "CropMask",
            json!({"mask":mask,"x":x,"y":y,"width":w,"height":h}),
        );
        add_node(
            graph,
            SCALED,
            "ImageScale",
            json!({"image":[CROP,0],"upscale_method":"bicubic","width":scaled(w),"height":scaled(h),"crop":"disabled"}),
        );
        graph.get_mut(&encoded).unwrap()["inputs"]["pixels"] = json!([SCALED, 0]);
        graph.get_mut(&latent).unwrap()["inputs"]["mask"] = json!([CROP_MASK, 0]);
        add_node(
            graph,
            RESTORE,
            "ImageScale",
            json!({"image":image,"upscale_method":"lanczos","width":w,"height":h,"crop":"disabled"}),
        );
        graph.get_mut(RESTORE).unwrap()["_meta"]["ekaki_restore_size"] = json!(true);
        let blend = &mut graph.get_mut(&composite).unwrap()["inputs"];
        blend["source"] = json!([RESTORE, 0]);
        blend["mask"] = json!([BLEND_CROP, 0]);
        blend["x"] = json!(x);
        blend["y"] = json!(y);
        add_node(
            graph,
            BLEND_CROP,
            "CropMask",
            json!({"mask":[BLEND_MASK,0],"x":x,"y":y,"width":w,"height":h}),
        );
    } else {
        graph.get_mut(&composite).unwrap()["inputs"]["mask"] = json!([BLEND_MASK, 0]);
    }
    if let Some(loras) = &options.loras {
        replace_loras(graph, &sampler, loras)?;
    }
    let node = graph.get_mut(&sampler).unwrap();
    if let Some(steps) = options.steps {
        if !(1..=100).contains(&steps) {
            return Err("采样步数应为 1 至 100。".into());
        }
        node["inputs"]["steps"] = json!(steps);
    }
    if let Some(cfg) = options.cfg {
        if !(0.0..=30.0).contains(&cfg) {
            return Err("CFG 应为 0 至 30。".into());
        }
        node["inputs"]["cfg"] = json!(cfg);
    }
    if options.lanpaint {
        node["class_type"] = json!("LanPaint_KSampler");
        node["_meta"]["ekaki_lanpaint"] = json!(true);
        let inputs = &mut node["inputs"];
        inputs["LanPaint_NumSteps"] = json!(3);
        inputs["LanPaint_PromptMode"] = json!("Image First");
        inputs["LanPaint_Info"] = json!("LanPaint KSampler.");
        inputs["Inpainting_mode"] = json!("🖼️ Image Inpainting");
    }
    if let Some(adapter) = &options.adapter {
        if options.lanpaint {
            return Err("请选择一种重绘方式。".into());
        }
        let pixels = graph[&encoded]["inputs"]["pixels"].clone();
        let mask = graph[&latent]["inputs"]["mask"].clone();
        attach_adapter(graph, &sampler, adapter, pixels, mask)?;
        if matches!(adapter.id, InpaintAdapterId::Krea2Anypaint) && options.crop_size.is_none() {
            // AnyPaint pads right/bottom to 16px. Composite would stretch the mask to that canvas.
            let size = &graph["6"]["inputs"];
            let crop = json!({"image":image,"x":0,"y":0,"width":size["width"],"height":size["height"]});
            add_node(graph, RESTORE, "ImageCrop", crop);
            graph.get_mut(&composite).unwrap()["inputs"]["source"] = json!([RESTORE, 0]);
        }
    }
    Ok(())
}

fn attach_adapter(
    graph: &mut Graph,
    sampler: &str,
    adapter: &InpaintAdapterChoice,
    pixels: Value,
    mask: Value,
) -> Result<(), String> {
    use super::api::{asset_name, ANIMA_WEIGHT, KREA_WEIGHT};
    let (turbo, weight, encoder) = match adapter.id {
        InpaintAdapterId::AnimaLllite => (false, ANIMA_WEIGHT, "qwen_3_06b"),
        InpaintAdapterId::Krea2Anypaint => (true, KREA_WEIGHT, "qwen3vl_4b"),
    };
    let name = |key: &str, input: &str| {
        graph
            .get(key)
            .and_then(|n| n["inputs"][input].as_str())
            .map(asset_name)
            .unwrap_or_default()
            .to_ascii_lowercase()
    };
    if sampler != "7"
        || builtin_turbo(graph) != Some(turbo)
        || !asset_name(&adapter.asset).eq_ignore_ascii_case(weight)
        || !name("2", "clip_name").contains(encoder)
        || !name("3", "vae_name").contains("qwen_image_vae")
        || (turbo && graph["2"]["inputs"]["type"] != "krea2")
    {
        return Err("重绘适配器与工作流的底模、编码器或权重不匹配，请改选标准重绘。".into());
    }
    let mut model = &graph[sampler]["inputs"]["model"];
    for _ in 0..graph.len() {
        let id = model[0].as_str().ok_or("无法识别重绘底模连接。")?;
        if id == "1" {
            break;
        }
        let node = graph.get(id).ok_or("找不到重绘底模。")?;
        if node["inputs"]["lora_name"] == adapter.asset {
            return Err("请从普通 LoRA 列表移除重复的专用重绘权重。".into());
        }
        model = &node["inputs"]["model"];
    }
    if model != &json!(["1", 0]) {
        return Err("无法确认原图底模。".into());
    }
    let model = graph[sampler]["inputs"]["model"].clone();
    if !turbo {
        add_node(
            graph,
            LLLITE,
            "AnimaLLLiteApply_sdscripts",
            json!({
                "model":model, "lllite_name":adapter.asset, "image":pixels, "mask":mask,
                "strength":1.0, "start_percent":0.0, "end_percent":1.0, "preserve_wrapper":true
            }),
        );
        graph.get_mut(sampler).unwrap()["inputs"]["model"] = json!([LLLITE, 0]);
        return Ok(());
    }
    add_node(
        graph,
        ANYPAINT_LORA,
        "LoraLoaderModelOnly",
        json!({"model":model,"lora_name":adapter.asset,"strength_model":1.0}),
    );
    add_node(
        graph,
        ANYPAINT_MODEL,
        "Krea2AnyPaintModelPatch",
        json!({"model":[ANYPAINT_LORA,0],"kv_cache":true}),
    );
    add_node(
        graph,
        ANYPAINT_PREPARE,
        "Krea2AnyPaintPrepare",
        json!({
            "source":pixels,"generated_mask":mask,"left":0,"top":0,"right":0,"bottom":0,
            "reference_max_edge":384,"boundary_redraw_px":32
        }),
    );
    add_node(
        graph,
        ANYPAINT_ENCODE,
        "Krea2AnyPaintEncode",
        json!({
            "clip":graph["4"]["inputs"]["clip"],"prompt":graph["4"]["inputs"]["text"],"vae":["3",0],
            "semantic_reference":[ANYPAINT_PREPARE,0],"known_image":[ANYPAINT_PREPARE,1],
            "keep_mask":[ANYPAINT_PREPARE,3],"vlm_reference":true
        }),
    );
    let inputs = &mut graph.get_mut(sampler).unwrap()["inputs"];
    inputs["model"] = json!([ANYPAINT_MODEL, 0]);
    inputs["positive"] = json!([ANYPAINT_ENCODE, 0]);
    inputs["latent_image"] = json!([ANYPAINT_ENCODE, 1]);
    inputs["steps"] = json!(8);
    inputs["cfg"] = json!(1);
    inputs["sampler_name"] = json!("euler");
    inputs["scheduler"] = json!("simple");
    inputs["denoise"] = json!(1);
    Ok(())
}

fn build_graph(
    request: &RefinementRequest,
    size: (u32, u32),
    source: &str,
    mask: Option<&str>,
) -> Result<(Value, RefinementResult), String> {
    let mut graph = parse_workflow_json(&request.workflow_json)?;
    api_graph(&graph)?;
    if let (
        Some(binding),
        Operation::Inpaint {
            prompt, denoise, ..
        },
        Some(mask),
    ) = (&request.workflow_binding, &request.operation, mask)
    {
        if prompt.trim().is_empty() || denoise.is_some_and(|value| !(0.1..=1.0).contains(&value)) {
            return Err("请填写重绘提示词，并将重绘强度设在 0.1 到 1.0。".into());
        }
        let denoise = super::custom_workflows::apply_inpaint_inputs(
            &mut graph, binding, source, mask, prompt, *denoise,
        )?;
        graph.get_mut(&binding.output_id).unwrap()["inputs"]["filename_prefix"] = json!(format!(
            "ekaki/{}/inpaint",
            sanitize_project_slug(&request.project_slug)
        ));
        return Ok((
            Value::Object(graph),
            RefinementResult {
                mode: "inpaint",
                denoise,
                width: size.0,
                height: size.1,
                mask_path: Some(mask.to_owned()),
            },
        ));
    }
    let turbo = builtin_turbo(&graph)
        .ok_or("本机精修需要 Ekaki 的 Anima 或 Krea 2 Turbo 内置工作流成图。")?;

    detach_adapter(&mut graph)?;
    reset_sampler(graph.get_mut("7").unwrap());
    for id in [
        SOURCE, MASK, SCALED, ENCODED, LATENT, COMPOSITE, CROP, CROP_MASK, BLEND_MASK, BLEND_CROP,
        RESTORE,
    ] {
        graph.remove(id);
    }
    add_node(&mut graph, SOURCE, "LoadImage", json!({ "image": source }));
    let (mut width, mut height) = size;
    let (mode, denoise, latent, output) = match &request.operation {
        Operation::Inpaint {
            prompt, denoise, ..
        } => {
            let prompt = prompt.trim();
            if prompt.is_empty() {
                return Err("请描述重绘区域要画出的内容。".into());
            }
            graph.get_mut("4").unwrap()["inputs"]["text"] = json!(prompt);
            add_node(
                &mut graph,
                MASK,
                "LoadImageMask",
                json!({ "image": mask, "channel": "red" }),
            );
            add_node(
                &mut graph,
                ENCODED,
                "VAEEncode",
                json!({ "pixels": [SOURCE, 0], "vae": ["3", 0] }),
            );
            add_node(
                &mut graph,
                LATENT,
                "SetLatentNoiseMask",
                json!({ "samples": [ENCODED, 0], "mask": [MASK, 0] }),
            );
            add_node(
                &mut graph,
                COMPOSITE,
                "ImageCompositeMasked",
                json!({
                    "destination": [SOURCE, 0], "source": ["8", 0], "mask": [MASK, 0],
                    "x": 0, "y": 0, "resize_source": false
                }),
            );
            (
                "inpaint",
                denoise.unwrap_or(if turbo { 0.80 } else { 0.85 }),
                LATENT,
                COMPOSITE,
            )
        }
        Operation::Upscale { denoise } => {
            width = width * 3 / 16 * 8;
            height = height * 3 / 16 * 8;
            if turbo {
                add_node(
                    &mut graph,
                    ENCODED,
                    "VAEEncode",
                    json!({ "pixels": [SOURCE, 0], "vae": ["3", 0] }),
                );
                add_node(
                    &mut graph,
                    SCALED,
                    "LatentUpscale",
                    json!({
                        "samples": [ENCODED, 0], "upscale_method": "bislerp",
                        "width": width, "height": height, "crop": "disabled"
                    }),
                );
                ("upscale", denoise.unwrap_or(0.50), SCALED, "8")
            } else {
                add_node(
                    &mut graph,
                    SCALED,
                    "ImageScale",
                    json!({
                        "image": [SOURCE, 0], "upscale_method": "lanczos",
                        "width": width, "height": height, "crop": "disabled"
                    }),
                );
                add_node(
                    &mut graph,
                    ENCODED,
                    "VAEEncode",
                    json!({ "pixels": [SCALED, 0], "vae": ["3", 0] }),
                );
                ("upscale", denoise.unwrap_or(0.38), ENCODED, "8")
            }
        }
    };
    if !(0.1..=1.0).contains(&denoise) {
        return Err("重绘强度必须在 0.1 到 1.0 之间。".into());
    }
    let dimensions = &mut graph.get_mut("6").unwrap()["inputs"];
    dimensions["width"] = json!(width);
    dimensions["height"] = json!(height);
    let sampler = &mut graph.get_mut("7").unwrap()["inputs"];
    sampler["latent_image"] = json!([latent, 0]);
    sampler["denoise"] = json!(denoise);
    let save = &mut graph.get_mut(OUTPUT).unwrap()["inputs"];
    save["images"] = json!([output, 0]);
    save["filename_prefix"] = json!(format!(
        "ekaki/{}/{}",
        sanitize_project_slug(&request.project_slug),
        mode
    ));
    Ok((
        Value::Object(graph),
        RefinementResult {
            mode,
            denoise,
            width,
            height,
            mask_path: mask.map(str::to_owned),
        },
    ))
}

pub(super) fn can_inpaint_builtin(graph: &Graph) -> bool {
    if builtin_turbo(graph).is_none() {
        return false;
    }
    let images = &graph[OUTPUT]["inputs"]["images"];
    images == &json!(["8", 0]) || images == &json!([COMPOSITE, 0])
}

fn builtin_turbo(graph: &Graph) -> Option<bool> {
    let model = super::api::asset_name(graph.get("1")?["inputs"]["unet_name"].as_str()?)
        .to_ascii_lowercase();
    let turbo = model.contains("krea2") && model.contains("turbo");
    let sampler = graph.get("7")?;
    let prior_anypaint = graph.get(ANYPAINT_ENCODE).is_some_and(|node| {
        node["class_type"] == "Krea2AnyPaintEncode"
            && sampler["inputs"]["positive"] == json!([ANYPAINT_ENCODE, 0])
            && sampler["inputs"]["latent_image"] == json!([ANYPAINT_ENCODE, 1])
    });
    let builtin = (turbo || model.contains("anima"))
        && [
            ("1", "UNETLoader"),
            ("2", "CLIPLoader"),
            ("3", "VAELoader"),
            ("4", "CLIPTextEncode"),
            ("6", "EmptyLatentImage"),
            ("8", "VAEDecode"),
            (OUTPUT, "SaveImage"),
        ]
        .iter()
        .all(|(id, kind)| {
            graph
                .get(*id)
                .is_some_and(|node| node["class_type"] == *kind)
        })
        && graph.values().filter(|node| standard_sampler(node)).count() == 1
        && graph
            .values()
            .filter(|node| node["class_type"] == "SaveImage")
            .count()
            == 1
        && graph.get("7").is_some_and(standard_sampler)
        && (graph["7"]["inputs"]["positive"] == json!(["4", 0]) || (turbo && prior_anypaint))
        && graph["8"]["inputs"]["samples"] == json!(["7", 0])
        && graph["8"]["inputs"]["vae"] == json!(["3", 0]);
    builtin.then_some(turbo)
}

// Reconnect the original model before changing LoRAs or starting a fresh mask.
pub(super) fn detach_adapter(graph: &mut Graph) -> Result<Option<InpaintAdapterChoice>, String> {
    let Some(sample) = graph.get("7") else {
        return Ok(None);
    };
    let (id, loader, key) = if sample["inputs"]["model"] == json!([LLLITE, 0]) {
        (InpaintAdapterId::AnimaLllite, LLLITE, "lllite_name")
    } else if sample["inputs"]["model"] == json!([ANYPAINT_MODEL, 0]) {
        (InpaintAdapterId::Krea2Anypaint, ANYPAINT_LORA, "lora_name")
    } else {
        return Ok(None);
    };
    let node = graph.remove(loader).ok_or("重绘工作流缺少适配器节点。")?;
    let asset = node["inputs"][key]
        .as_str()
        .ok_or("重绘适配器缺少权重。")?
        .to_owned();
    let inputs = &mut graph.get_mut("7").unwrap()["inputs"];
    inputs["model"] = node["inputs"]["model"].clone();
    if loader == ANYPAINT_LORA {
        inputs["positive"] = json!(["4", 0]);
        inputs["latent_image"] = json!([LATENT, 0]);
        for key in [ANYPAINT_PREPARE, ANYPAINT_ENCODE, ANYPAINT_MODEL] {
            graph.remove(key);
        }
    }
    Ok(Some(InpaintAdapterChoice { id, asset }))
}

pub(super) fn reattach_adapter(
    graph: &mut Graph,
    adapter: &InpaintAdapterChoice,
) -> Result<(), String> {
    let pixels = graph.get(ENCODED).ok_or("重绘工作流缺少原图编码。")?["inputs"]["pixels"].clone();
    let mask = graph.get(LATENT).ok_or("重绘工作流缺少蒙版。")?["inputs"]["mask"].clone();
    attach_adapter(graph, "7", adapter, pixels, mask)
}

fn validate_images(
    source: &[u8],
    mask: Option<&[u8]>,
) -> Result<((u32, u32), Option<Rect>), String> {
    let source = png::Decoder::new(Cursor::new(source))
        .read_info()
        .map_err(|error| format!("精修需要可读取的原图 PNG：{error}"))?;
    let size = source.info().size();
    if let Some(mask) = mask {
        let mut reader = png::Decoder::new(Cursor::new(mask))
            .read_info()
            .map_err(|error| format!("读取蒙版失败：{error}"))?;
        if reader.info().size() != size {
            return Err("蒙版与原图尺寸不同，请重新打开局部重绘。".into());
        }
        let stride = match (reader.info().color_type, reader.info().bit_depth) {
            (png::ColorType::Rgb, png::BitDepth::Eight) => 3,
            (png::ColorType::Rgba, png::BitDepth::Eight) => 4,
            _ => return Err("蒙版须为 RGB PNG。".into()),
        };
        let mut pixels = vec![0; reader.output_buffer_size().ok_or("蒙版尺寸过大")?];
        let info = reader
            .next_frame(&mut pixels)
            .map_err(|error| format!("读取蒙版失败：{error}"))?;
        let (mut x, mut y) = size;
        let (mut right, mut bottom) = (0, 0);
        for (i, pixel) in pixels[..info.buffer_size()]
            .chunks_exact(stride)
            .enumerate()
        {
            if pixel[0] == 0 {
                continue;
            }
            let (px, py) = (i as u32 % size.0, i as u32 / size.0);
            x = x.min(px);
            y = y.min(py);
            right = right.max(px + 1);
            bottom = bottom.max(py + 1);
        }
        if right == 0 {
            return Err("请先用画笔涂抹重绘区域。".into());
        }
        return Ok((
            size,
            Some(Rect {
                x,
                y,
                w: right - x,
                h: bottom - y,
            }),
        ));
    }
    Ok((size, None))
}

fn asset_path(bytes: &[u8]) -> String {
    format!("ekaki-refinement/{:x}.png", Sha256::digest(bytes))
}

async fn upload(
    client: &reqwest::Client,
    endpoint: &str,
    path: &str,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let (folder, filename) = path.split_once('/').expect("refinement asset path");
    let form = Form::new()
        .part("image", Part::bytes(bytes).file_name(filename.to_owned()))
        .text("type", "input")
        .text("subfolder", folder.to_owned())
        .text("overwrite", "true");
    client
        .post(format!("{endpoint}/upload/image"))
        .multipart(form)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("上传精修图片失败：{error}"))?;
    Ok(())
}

pub async fn queue_refinement(
    app: CoreContext,
    state: &Mutex<ComfyState>,
    request: RefinementRequest,
) -> Result<QueueResult, String> {
    let url = endpoint_url(&request.endpoint)?;
    if !is_loopback(&url) {
        return Err("精修需要连接原图所在的本机 ComfyUI。".into());
    }
    let endpoint = url.as_str().trim_end_matches('/').to_owned();
    let mask = match &request.operation {
        Operation::Inpaint { mask_png, .. } => Some(
            STANDARD
                .decode(mask_png)
                .map_err(|_| "无法解码蒙版 PNG。")?,
        ),
        Operation::Upscale { .. } => None,
    };
    let image = ImageRef::new(
        request.source_subfolder.clone(),
        request.source_filename.clone(),
    )
    .ok_or("原图位置无效。")?;
    let bytes = image
        .request(&app, &url, 15)
        .await?
        .error_for_status()
        .map_err(|error| format!("无法读取原图：{error}"))?
        .bytes()
        .await
        .map_err(|error| format!("无法读取原图：{error}"))?
        .to_vec();
    let (size, bounds) = validate_images(&bytes, mask.as_deref())?;
    let source_path = asset_path(&bytes);
    let mask_path = mask.as_deref().map(asset_path);
    let (mut graph, refinement) = build_graph(&request, size, &source_path, mask_path.as_deref())?;
    let output = request
        .workflow_binding
        .as_ref()
        .map_or(OUTPUT, |b| &b.output_id);
    if let (
        Operation::Inpaint {
            options: Some(options),
            ..
        },
        Some(bounds),
    ) = (&request.operation, bounds)
    {
        if !(1.0..=4.0).contains(&options.context) {
            return Err("局部范围应为选区的 1 到 4 倍。".into());
        }
        customize_inpaint(
            graph.as_object_mut().unwrap(),
            output,
            options,
            bounds.padded(size, options.context),
        )?;
    }
    let client = HttpClientFactory::local_shared()?;
    super::custom_workflows::preflight(&client, &endpoint, &graph, output).await?;
    if let (Some(path), Some(bytes)) = (mask_path, mask.as_ref()) {
        let target = app.data_dir.join(path);
        let bytes = bytes.clone();
        tokio::task::spawn_blocking(move || {
            std::fs::create_dir_all(target.parent().expect("refinement asset directory"))?;
            std::fs::write(target, bytes)
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("保存蒙版失败：{error}"))?;
    }
    upload(&client, &endpoint, &source_path, bytes).await?;
    if let (Some(path), Some(bytes)) = (&refinement.mask_path, mask) {
        upload(&client, &endpoint, path, bytes).await?;
    }
    let mut queued = submit_graph(
        app,
        state,
        client,
        endpoint,
        request.shot_id,
        graph,
        Some(output.to_owned()),
        request.workflow_binding,
        Some((refinement.width, refinement.height)),
    )
    .await?;
    queued.refinement = Some(refinement);
    Ok(queued)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(workflow: &str, mode: &str) -> Value {
        json!({
            "endpoint": "http://localhost:8188",
            "shot_id": "shot",
            "project_slug": "test",
            "workflow_json": workflow,
            "source_filename": "source.png",
            "source_subfolder": "",
            "mode": mode,
            "mask_png": "mask",
            "prompt": "redraw",
        })
    }

    #[test]
    fn cropped_lanpaint_reopens_as_editable_inpaint_for_split_models() {
        for workflow in [
            include_str!("../../../../workflows/anima_txt2img.json"),
            include_str!("../../../../workflows/krea2_turbo_txt2img.json"),
        ] {
            let mut recipe = super::super::custom_workflows::auto_inpaint(
                parse_workflow_json(workflow).unwrap(),
                None,
            )
            .unwrap();
            for _ in 0..3 {
                let mut request = request(recipe["workflowJson"].as_str().unwrap(), "inpaint");
                request["workflow_binding"] = recipe["customWorkflow"].clone();
                let req: RefinementRequest = serde_json::from_value(request).unwrap();
                let (mut graph, _) =
                    build_graph(&req, (768, 768), "portrait.png", Some("mask.png")).unwrap();
                let options =
                    serde_json::from_value(json!({"lanpaint":true,"crop_size":768,"context":2.0}))
                        .unwrap();
                let binding = req.workflow_binding.unwrap();
                customize_inpaint(
                    graph.as_object_mut().unwrap(),
                    &binding.output_id,
                    &options,
                    Rect {
                        x: 50,
                        y: 20,
                        w: 300,
                        h: 300,
                    },
                )
                .unwrap();
                recipe = super::super::custom_workflows::auto_inpaint(
                    graph.as_object_mut().unwrap().clone(),
                    Some(binding),
                )
                .unwrap();
                let next = parse_workflow_json(recipe["workflowJson"].as_str().unwrap()).unwrap();
                assert_eq!(
                    next.values()
                        .filter(|n| n["class_type"] == "LoadImageMask")
                        .count(),
                    1
                );
                assert_eq!(next["7"]["class_type"], "KSampler");
                assert_eq!(next["4"]["inputs"]["text"], "redraw");
            }
        }
    }

    #[test]
    fn repeated_detail_passes_use_one_crop_and_restore_original_dimensions() {
        let mut raw = include_str!("../../../../workflows/anima_txt2img.json").to_owned();
        for lanpaint in [false, true, false] {
            let mut input = request(&raw, "inpaint");
            input["denoise"] = json!(0.82);
            let req = serde_json::from_value(input).unwrap();
            let (mut graph, _) =
                build_graph(&req, (512, 512), "source.png", Some("mask.png")).unwrap();
            let options: InpaintOptions = serde_json::from_value(
                json!({"lanpaint":lanpaint,"crop_size":512,"context":2.0,"steps":12,"cfg":4.0}),
            )
            .unwrap();
            let rect = Rect {
                x: 192,
                y: 204,
                w: 128,
                h: 104,
            }
            .padded((512, 512), 2.0);
            customize_inpaint(graph.as_object_mut().unwrap(), OUTPUT, &options, rect).unwrap();
            assert_eq!(graph[COMPOSITE]["inputs"]["x"], 128);
            assert_eq!(graph[COMPOSITE]["inputs"]["y"], 128);
            assert_eq!(graph[RESTORE]["inputs"]["width"], 256);
            assert_eq!(graph[SCALED]["inputs"]["width"], 512);
            assert_eq!(graph[LATENT]["inputs"]["mask"], json!([CROP_MASK, 0]));
            assert_eq!(graph[BLEND_MASK]["inputs"]["channel"], "green");
            assert_eq!(graph[COMPOSITE]["inputs"]["mask"], json!([BLEND_CROP, 0]));
            assert_eq!(graph["7"]["inputs"]["steps"], 12);
            assert_eq!(
                graph["7"]["inputs"]["LanPaint_NumSteps"].is_number(),
                lanpaint
            );
            assert!(can_inpaint_builtin(graph.as_object().unwrap()));
            assert_eq!(
                graph
                    .as_object()
                    .unwrap()
                    .values()
                    .filter(|n| n["class_type"] == "ImageCrop")
                    .count(),
                1
            );
            raw = graph.to_string();
        }
        assert_eq!(
            Rect {
                x: 470,
                y: 0,
                w: 42,
                h: 120
            }
            .padded((512, 384), 2.0),
            Rect {
                x: 272,
                y: 0,
                w: 240,
                h: 240
            }
        );
    }

    #[test]
    fn inpaint_filter_keeps_dual_loader_clip_and_reconnects_removed_neighbor() {
        let mut graph =
            parse_workflow_json(include_str!("../../../../workflows/anima_txt2img.json")).unwrap();
        add_node(
            &mut graph,
            "10",
            "LoraLoader",
            json!({
                "model":["1",0], "clip":["2",0], "lora_name":"character"
            }),
        );
        add_node(
            &mut graph,
            "11",
            "LoraLoader",
            json!({
                "model":["10",0], "clip":["10",1], "lora_name":"style", "strength_model":1.2, "strength_clip":0.4
            }),
        );
        graph.get_mut("7").unwrap()["inputs"]["model"] = json!(["11", 0]);
        graph.get_mut("4").unwrap()["inputs"]["clip"] = json!(["11", 1]);
        let selected = serde_json::from_value(json!({
            "filename":"style","category":"style","weight":1.2,"enabled":true,"clipWeight":0.4
        }))
        .unwrap();
        replace_loras(&mut graph, "7", &[selected]).unwrap();
        assert!(!graph.contains_key("10"));
        assert_eq!(graph["11"]["inputs"]["model"], json!(["1", 0]));
        assert_eq!(graph["11"]["inputs"]["clip"], json!(["2", 0]));
        assert_eq!(graph["11"]["inputs"]["strength_clip"], 0.4);
        assert_eq!(graph["4"]["inputs"]["clip"], json!(["11", 1]));
        assert_eq!(graph["7"]["inputs"]["model"], json!(["11", 0]));
    }

    #[test]
    fn lora_override_replaces_model_and_clip_links_and_can_be_disabled() {
        let mut graph =
            parse_workflow_json(include_str!("../../../../workflows/anima_txt2img.json")).unwrap();
        add_node(
            &mut graph,
            "10",
            "LoraLoader",
            json!({"model":["1",0],"clip":["2",0],"lora_name":"old"}),
        );
        graph.get_mut("7").unwrap()["inputs"]["model"] = json!(["10", 0]);
        graph.get_mut("4").unwrap()["inputs"]["clip"] = json!(["10", 1]);
        let selected = serde_json::from_value(
            json!({"filename":"new","category":"other","weight":0.55,"enabled":true}),
        )
        .unwrap();
        replace_loras(&mut graph, "7", &[selected]).unwrap();
        assert_eq!(graph["4"]["inputs"]["clip"], json!(["2", 0]));
        assert_eq!(
            graph["ekaki-lora-other-0"]["inputs"]["strength_model"],
            0.55
        );
        replace_loras(&mut graph, "7", &[]).unwrap();
        assert_eq!(graph["7"]["inputs"]["model"], json!(["1", 0]));
        assert_eq!(graph.len(), 9);
    }

    #[test]
    fn builtin_inpaint_checks_the_actual_output_before_painting() {
        let mut graph =
            parse_workflow_json(include_str!("../../../../workflows/anima_txt2img.json")).unwrap();
        assert!(can_inpaint_builtin(&graph));
        graph.get_mut(OUTPUT).unwrap()["inputs"]["images"] = json!(["detailer", 0]);
        assert!(!can_inpaint_builtin(&graph));
        graph.get_mut(OUTPUT).unwrap()["inputs"]["images"] = json!([COMPOSITE, 0]);
        assert!(can_inpaint_builtin(&graph));
        graph.insert("another".into(), graph[OUTPUT].clone());
        assert!(!can_inpaint_builtin(&graph));
    }

    #[test]
    fn anima_lllite_is_applied_to_the_selected_base_model_and_original_mask() {
        let input = request(
            include_str!("../../../../workflows/anima_txt2img.json"),
            "inpaint",
        );
        let req = serde_json::from_value(input).unwrap();
        let (mut graph, _) = build_graph(&req, (768, 768), "source.png", Some("mask.png")).unwrap();
        let options: InpaintOptions = serde_json::from_value(json!({
            "lanpaint":false,"adapter":{"id":"anima_lllite","asset":"Anima/anima-lllite-inpainting-v2.safetensors"},
            "crop_size":768,"context":2.0
        })).unwrap();
        customize_inpaint(
            graph.as_object_mut().unwrap(),
            OUTPUT,
            &options,
            Rect {
                x: 180,
                y: 220,
                w: 240,
                h: 240,
            }
            .padded((768, 768), 2.0),
        )
        .unwrap();
        assert_eq!(graph["7"]["inputs"]["model"], json!([LLLITE, 0]));
        assert_eq!(
            graph[LLLITE]["inputs"]["lllite_name"],
            "Anima/anima-lllite-inpainting-v2.safetensors"
        );
        assert_eq!(graph[LLLITE]["inputs"]["image"], json!([SCALED, 0]));
        assert_eq!(graph[LLLITE]["inputs"]["mask"], json!([CROP_MASK, 0]));
        assert_eq!(graph[COMPOSITE]["inputs"]["mask"], json!([BLEND_CROP, 0]));
    }

    #[test]
    fn krea_anypaint_uses_the_installed_adapter_and_can_return_to_standard_inpaint() {
        let raw = include_str!("../../../../workflows/krea2_turbo_txt2img.json");
        let options = json!({
            "lanpaint":false,"adapter":{"id":"krea2_anypaint","asset":"krea2_anypaint_rank32.safetensors"},
            "context":2.0
        });
        let input = request(raw, "inpaint");
        let req: RefinementRequest = serde_json::from_value(input).unwrap();
        let (mut graph, _) = build_graph(&req, (1920, 1080), "source.png", Some("mask.png")).unwrap();
        let options: InpaintOptions = serde_json::from_value(options).unwrap();
        customize_inpaint(
            graph.as_object_mut().unwrap(),
            OUTPUT,
            &options,
            Rect {
                x: 180,
                y: 220,
                w: 240,
                h: 240,
            }
            .padded((768, 768), 2.0),
        )
        .unwrap();
        assert_eq!(
            graph["ekaki-refine-anypaint-lora"]["inputs"]["lora_name"],
            "krea2_anypaint_rank32.safetensors"
        );
        assert_eq!(graph["7"]["inputs"]["model"], json!([ANYPAINT_MODEL, 0]));
        assert_eq!(
            graph["7"]["inputs"]["positive"],
            json!([ANYPAINT_ENCODE, 0])
        );
        assert_eq!(
            graph["7"]["inputs"]["latent_image"],
            json!([ANYPAINT_ENCODE, 1])
        );
        assert_eq!(graph["7"]["inputs"]["steps"], 8);
        assert_eq!(graph["7"]["inputs"]["cfg"], 1);
        assert_eq!(graph[OUTPUT]["inputs"]["images"], json!([COMPOSITE, 0]));
        assert_eq!(graph[COMPOSITE]["inputs"]["mask"], json!([BLEND_MASK, 0]));
        assert_eq!(graph[COMPOSITE]["inputs"]["source"], json!([RESTORE, 0]));
        assert_eq!(graph[RESTORE]["class_type"], "ImageCrop");
        assert_eq!(
            graph[RESTORE]["inputs"],
            json!({"image":["8",0],"x":0,"y":0,"width":1920,"height":1080})
        );
        assert_eq!(
            graph[ANYPAINT_ENCODE]["inputs"]["keep_mask"],
            json!([ANYPAINT_PREPARE, 3])
        );
        assert_eq!(
            graph[ANYPAINT_PREPARE]["inputs"]["generated_mask"],
            json!([MASK, 0])
        );
        assert!(can_inpaint_builtin(graph.as_object().unwrap()));

        let rerun = |checkpoint: &str| {
            let request = serde_json::from_value(json!({
                "endpoint":"localhost","shot_id":"test","project_slug":"test","checkpoint":checkpoint,
                "positive":"new prompt","negative":"","steps":8,"cfg":1,"seed":4,
                "sampler":"euler","scheduler":"simple","width":768,"height":768,"loras":[]
            })).unwrap();
            super::super::recipe_sync::apply_recipe(&graph.to_string(), &request)
        };
        let repeated = rerun("krea2_turbo_fp8_scaled.safetensors").unwrap();
        assert_eq!(repeated[ANYPAINT_ENCODE]["inputs"]["prompt"], "new prompt");
        assert_eq!(repeated[ANYPAINT_LORA]["inputs"]["model"], json!(["1", 0]));
        assert!(rerun("anima-base-v1.0.safetensors").is_err());
        assert!(rerun("krea2_raw.safetensors").is_err());

        let mut next = request(&graph.to_string(), "inpaint");
        next["options"] = json!({"lanpaint":false,"context":2.0});
        let req: RefinementRequest = serde_json::from_value(next).unwrap();
        let (graph, _) =
            build_graph(&req, (768, 768), "next-source.png", Some("next-mask.png")).unwrap();
        assert_eq!(graph["7"]["inputs"]["model"], json!(["1", 0]));
        assert_eq!(graph["7"]["inputs"]["positive"], json!(["4", 0]));
        assert_eq!(graph[OUTPUT]["inputs"]["images"], json!([COMPOSITE, 0]));
        assert!(!graph
            .as_object()
            .unwrap()
            .values()
            .any(|node| node["class_type"] == "Krea2AnyPaintEncode"));
    }

    #[test]
    fn refinement_keeps_model_defaults_and_accepts_custom_denoise() {
        for (workflow, inpaint, upscale) in [
            (
                include_str!("../../../../workflows/anima_txt2img.json"),
                0.85,
                0.38,
            ),
            (
                include_str!("../../../../workflows/krea2_turbo_txt2img.json"),
                0.80,
                0.50,
            ),
        ] {
            for (mode, default) in [("inpaint", inpaint), ("upscale", upscale)] {
                let input = request(workflow, mode);
                for denoise in [None, Some(0.1), Some(0.42), Some(1.0)] {
                    let mut input = input.clone();
                    if let Some(denoise) = denoise {
                        input["denoise"] = json!(denoise);
                    }
                    let request = serde_json::from_value(input).unwrap();
                    let (graph, result) =
                        build_graph(&request, (640, 480), "source.png", Some("mask.png")).unwrap();
                    let expected = denoise.unwrap_or(default);
                    assert_eq!(result.denoise, expected);
                    assert_eq!(graph["7"]["inputs"]["denoise"], json!(expected));
                    if mode == "inpaint" {
                        assert_eq!(graph[OUTPUT]["inputs"]["images"], json!([COMPOSITE, 0]));
                        assert_eq!(
                            graph[COMPOSITE],
                            json!({
                                "class_type": "ImageCompositeMasked",
                                "inputs": {
                                    "destination": [SOURCE, 0], "source": ["8", 0], "mask": [MASK, 0],
                                    "x": 0, "y": 0, "resize_source": false,
                                }
                            })
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn refinement_rejects_out_of_range_and_non_finite_denoise() {
        let workflow = include_str!("../../../../workflows/anima_txt2img.json");
        for mode in ["inpaint", "upscale"] {
            let mut request: RefinementRequest =
                serde_json::from_value(request(workflow, mode)).unwrap();
            for invalid in [0.09, 1.01, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
                match &mut request.operation {
                    Operation::Inpaint { denoise, .. } | Operation::Upscale { denoise } => {
                        *denoise = Some(invalid);
                    }
                }
                let error =
                    build_graph(&request, (640, 480), "source.png", Some("mask.png")).unwrap_err();
                assert_eq!(error, "重绘强度必须在 0.1 到 1.0 之间。");
            }
        }
    }
}
