use super::recipe_sync::{is_class, linked_to, parse_workflow_json, Graph};
use super::workflow::{SelectedLora, Txt2ImgRequest};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Composition {
    pub second: Option<SecondPass>,
    pub upscale: Option<Upscale>,
    pub upscale_last: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SecondPass {
    pub model: Option<String>,
    pub loras: Option<Vec<SelectedLora>>,
    steps: Option<u32>,
    cfg: Option<f64>,
    sampler: Option<String>,
    scheduler: Option<String>,
    denoise: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Upscale {
    pub(super) scale: f64,
    model: Option<String>,
}

pub(super) fn model_graph(model: &str) -> Result<Graph, String> {
    let (kind, name) = model.split_once("::").ok_or("请选择本机底模。")?;
    let lower = name.to_ascii_lowercase();
    let (raw, field) = match kind {
        "checkpoint" => (
            include_str!("../../../../workflows/txt2img_basic.json"),
            "ckpt_name",
        ),
        "unet" if lower.contains("anima") => (
            include_str!("../../../../workflows/anima_txt2img.json"),
            "unet_name",
        ),
        "unet" if lower.contains("krea2") && lower.contains("turbo") => (
            include_str!("../../../../workflows/krea2_turbo_txt2img.json"),
            "unet_name",
        ),
        _ => return Err("此底模需要配套的文本编码器和 VAE，请选择已适配的底模或原工作流。".into()),
    };
    let mut graph = parse_workflow_json(raw)?;
    graph.get_mut("1").unwrap()["inputs"][field] = json!(name);
    Ok(graph)
}

// A queued graph may have an ImageFromBatch between our last step and SaveImage.
pub(super) fn remove(graph: &mut Graph) {
    super::workflow::remove_final_size(graph);
    let Some((last, original)) = graph.iter().find_map(|(id, node)| {
        node["_meta"]
            .get("ekaki_mix_source")
            .map(|source| (id.clone(), source.clone()))
    }) else {
        return;
    };
    graph.retain(|id, _| !id.starts_with("ekaki-mix-"));
    super::workflow::reconnect(graph, &last, &original);
}

fn upscale(
    graph: &mut Graph,
    image: Value,
    options: &Upscale,
    req: &Txt2ImgRequest,
) -> Result<Value, String> {
    if !(1.2..=2.0).contains(&options.scale) || req.width == 0 || req.height == 0 {
        return Err("放大需要明确的首采尺寸和 1.2 到 2 倍的倍率。".into());
    }
    let size = |value: u32| {
        if req.final_size {
            value.next_multiple_of(8)
        } else {
            ((value as f64 * options.scale).round() as u32 / 8) * 8
        }
    };
    let input = if let Some(model) = &options.model {
        graph.insert(
            "ekaki-mix-loader".into(),
            json!({"class_type":"UpscaleModelLoader", "inputs":{"model_name":model}}),
        );
        graph.insert(
            "ekaki-mix-upscale".into(),
            json!({"class_type":"ImageUpscaleWithModel",
            "inputs":{"image": image, "upscale_model":["ekaki-mix-loader",0]}}),
        );
        json!(["ekaki-mix-upscale", 0])
    } else {
        image
    };
    graph.insert("ekaki-mix-scale".into(), json!({"class_type":"ImageScale", "_meta":{"ekaki_scale":true},
        "inputs":{"image":input, "upscale_method":"lanczos","crop":"disabled","width":size(req.width),"height":size(req.height)}}));
    Ok(json!(["ekaki-mix-scale", 0]))
}

fn resample(
    graph: &mut Graph,
    image: Value,
    pass: &SecondPass,
    req: &Txt2ImgRequest,
    source: &str,
) -> Result<Value, String> {
    if !(0.01..=1.0).contains(&pass.denoise)
        || pass.steps.is_some_and(|v| !(1..=80).contains(&v))
        || pass.cfg.is_some_and(|v| !(0.5..=20.0).contains(&v))
    {
        return Err("请检查二采步数、CFG 和重绘幅度。".into());
    }
    let (mut inputs, vae) = if pass.model.is_some() || pass.loras.is_some() {
        let current = format!(
            "{}::{}",
            req.model_kind.as_deref().unwrap_or("checkpoint"),
            req.checkpoint
        );
        let mut base = model_graph(pass.model.as_deref().unwrap_or(&current))?;
        let mut inputs = Value::Null;
        let mut vae = Value::Null;
        for (id, mut node) in std::mem::take(&mut base) {
            let class = node["class_type"].as_str().unwrap().to_owned();
            if matches!(class.as_str(), "EmptyLatentImage" | "SaveImage") {
                continue;
            }
            for input in node["inputs"].as_object_mut().unwrap().values_mut() {
                if let Some(target) = input[0].as_str() {
                    input[0] = json!(format!("ekaki-mix-base-{target}"));
                }
            }
            match class.as_str() {
                "VAEDecode" => vae = node["inputs"]["vae"].take(),
                "KSampler" => inputs = node["inputs"].take(),
                _ => {
                    base.insert(format!("ekaki-mix-base-{id}"), node);
                }
            }
        }
        for (key, text) in [("positive", &req.positive), ("negative", &req.negative)] {
            let encoder = base.get_mut(inputs[key][0].as_str().unwrap()).unwrap();
            if is_class(encoder, "CLIPTextEncode") {
                encoder["inputs"]["text"] = json!(text);
            }
        }
        graph.extend(base);
        for (i, lora) in pass
            .loras
            .iter()
            .flatten()
            .filter(|l| l.enabled)
            .enumerate()
        {
            let id = format!("ekaki-mix-lora-{i}");
            graph.insert(
                id.clone(),
                json!({"class_type":"LoraLoaderModelOnly", "inputs":{
                "model":inputs["model"], "lora_name":lora.filename,"strength_model":lora.weight}}),
            );
            inputs["model"] = json!([id, 0]);
        }
        (inputs, vae)
    } else {
        let mut decode = &graph[source];
        if is_class(decode, "ImageFromBatch") {
            decode = linked_to(graph, decode, "image")?.1;
        }
        let hint = "无法从此输出沿用一采，请为二采单独选择底模。";
        if !is_class(decode, "VAEDecode") {
            return Err(hint.into());
        }
        let sampler = linked_to(graph, decode, "samples")?.1;
        if !is_class(sampler, "KSampler") {
            return Err(hint.into());
        }
        (sampler["inputs"].clone(), decode["inputs"]["vae"].clone())
    };
    inputs["seed"] = json!(req.seed ^ 0x9E37_79B9);
    inputs["denoise"] = json!(pass.denoise);
    if let Some(v) = pass.steps {
        inputs["steps"] = json!(v);
    }
    if let Some(v) = pass.cfg {
        inputs["cfg"] = json!(v);
    }
    if let Some(v) = &pass.sampler {
        inputs["sampler_name"] = json!(v);
    }
    if let Some(v) = &pass.scheduler {
        inputs["scheduler"] = json!(v);
    }
    inputs["latent_image"] = json!(["ekaki-mix-encode", 0]);
    graph.insert(
        "ekaki-mix-encode".into(),
        json!({"class_type":"VAEEncode","inputs":{"pixels":image,"vae":vae}}),
    );
    graph.insert(
        "ekaki-mix-sampler".into(),
        json!({"class_type":"KSampler","inputs":inputs}),
    );
    graph.insert(
        "ekaki-mix-decode".into(),
        json!({"class_type":"VAEDecode","inputs":{"samples":["ekaki-mix-sampler",0],"vae":vae}}),
    );
    Ok(json!(["ekaki-mix-decode", 0]))
}

pub(super) fn append(
    prompt: &mut Value,
    req: &Txt2ImgRequest,
    plan: &Composition,
) -> Result<String, String> {
    let graph = prompt.as_object_mut().unwrap();
    if graph.keys().any(|id| id.starts_with("ekaki-mix-")) {
        return Err("工作流已有同名组合节点，请先重命名。".into());
    }
    let output = if let Some(snapshot) = &req.custom_workflow {
        snapshot.output_id.clone()
    } else {
        let mut saves = graph.iter().filter(|(_, n)| is_class(n, "SaveImage"));
        let (Some((id, _)), None) = (saves.next(), saves.next()) else {
            return Err("请先在自定义工作流中选定一个保存输出。".into());
        };
        id.clone()
    };
    let original = graph[&output]["inputs"]["images"].clone();
    let source = linked_to(graph, &graph[&output], "images")?.0.to_owned();
    let mut image = original.clone();
    if let Some(scale) = plan.upscale.as_ref().filter(|_| !plan.upscale_last) {
        image = upscale(graph, image, scale, req)?;
    }
    if let Some(pass) = &plan.second {
        image = resample(graph, image, pass, req, &source)?;
    }
    if let Some(scale) = plan.upscale.as_ref().filter(|_| plan.upscale_last) {
        image = upscale(graph, image, scale, req)?;
    }
    if image == original {
        return Err("请至少选择一个组合步骤。".into());
    }
    graph.get_mut(image[0].as_str().unwrap()).unwrap()["_meta"]["ekaki_mix_source"] = original;
    graph.get_mut(&output).unwrap()["inputs"]["images"] = image;
    Ok(output)
}
