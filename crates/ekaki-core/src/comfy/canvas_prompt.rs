use super::recipe_sync::Graph;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
struct Node {
    id: u64,
    #[serde(rename = "type")]
    class: String,
    title: Option<String>,
    #[serde(default)]
    mode: u8,
    #[serde(default)]
    inputs: Vec<Input>,
    #[serde(default)]
    outputs: Vec<Slot>,
    #[serde(default)]
    widgets_values: Vec<Value>,
}

#[derive(Deserialize)]
struct Slot {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct Input {
    name: String,
    link: Option<u64>,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Deserialize)]
struct Link(u64, u64, usize, u64, usize, String);

// Only classes whose serialized widget order Ekaki knows are converted.
// Third-party widgets can implement serializeValue with arbitrary behavior.
fn widget_names(class: &str) -> Option<&'static [&'static str]> {
    Some(match class {
        "UNETLoader" => &["unet_name", "weight_dtype"],
        "CheckpointLoaderSimple" => &["ckpt_name"],
        "ModelSamplingAuraFlow" => &["shift"],
        "CLIPLoader" => &["clip_name", "type", "device"],
        "VAELoader" => &["vae_name"],
        "CLIPTextEncode" => &["text"],
        "CR Prompt Text" => &["prompt"],
        "JoinStringMulti" => &["inputcount", "delimiter", "return_list"],
        "KSampler" => &[
            "seed",
            "",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "denoise",
        ],
        "EmptyLatentImage" | "EmptySD3LatentImage" => &["width", "height", "batch_size"],
        "LoraLoader" => &["lora_name", "strength_model", "strength_clip"],
        "LoraLoaderModelOnly" => &["lora_name", "strength_model"],
        "LoadImage" => &["image"],
        "LoadImageMask" => &["image", "channel"],
        "LanPaint_KSampler" => &[
            "seed",
            "",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "denoise",
            "LanPaint_NumSteps",
            "LanPaint_PromptMode",
            "LanPaint_Info",
            "Inpainting_mode",
        ],
        "LanPaint_MaskBlend" => &["blend_overlap"],
        "UpscaleModelLoader" => &["model_name"],
        "UltimateSDUpscale" => &[
            "upscale_by",
            "seed",
            "",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "denoise",
            "mode_type",
            "tile_width",
            "tile_height",
            "mask_blur",
            "tile_padding",
            "seam_fix_mode",
            "seam_fix_denoise",
            "seam_fix_width",
            "seam_fix_mask_blur",
            "seam_fix_padding",
            "force_uniform_tiles",
            "tiled_decode",
            "batch_size",
        ],
        "SaveImage" => &["filename_prefix"],
        "VAEDecode"
        | "VAEEncode"
        | "SetLatentNoiseMask"
        | "ConditioningZeroOut"
        | "Power Lora Loader (rgthree)" => &[],
        _ => return None,
    })
}

struct Canvas {
    nodes: HashMap<u64, Node>,
    links: HashMap<u64, (u64, usize)>,
    graph: Graph,
    visiting: HashSet<u64>,
}

impl Canvas {
    fn resolve(&mut self, id: u64, slot: usize) -> Result<Value, String> {
        let node = self
            .nodes
            .get(&id)
            .ok_or_else(|| format!("画布缺少节点 #{id}。"))?;
        if node.mode == 4 {
            let kind = &node
                .outputs
                .get(slot)
                .ok_or_else(|| format!("旁路节点 #{id} 缺少输出。"))?
                .kind;
            let mut inputs = node
                .inputs
                .iter()
                .filter(|input| &input.kind == kind && input.link.is_some());
            let link = inputs.next().and_then(|input| input.link);
            if inputs.next().is_some() || link.is_none() {
                return Err(format!(
                    "旁路节点 #{id} 的连线不唯一，请导出 API 格式 JSON。"
                ));
            }
            let (parent, parent_slot) = self.source(link.unwrap())?;
            if !self.visiting.insert(id) {
                return Err(format!("节点 #{id} 的连线形成回路。"));
            }
            let result = self.resolve(parent, parent_slot);
            self.visiting.remove(&id);
            return result;
        }
        self.visit(id)?;
        Ok(json!([id.to_string(), slot]))
    }

    fn source(&self, link: u64) -> Result<(u64, usize), String> {
        self.links
            .get(&link)
            .copied()
            .ok_or_else(|| format!("画布缺少连线 #{link}。"))
    }

    fn visit(&mut self, id: u64) -> Result<(), String> {
        let key = id.to_string();
        if self.graph.contains_key(&key) {
            return Ok(());
        }
        if !self.visiting.insert(id) {
            return Err(format!("节点 #{id} 的连线形成回路。"));
        }
        let node = self
            .nodes
            .get(&id)
            .ok_or_else(|| format!("画布缺少节点 #{id}。"))?;
        if node.mode != 0 {
            return Err(format!(
                "节点 #{id}（{}）已停用，无法用于保存输出。",
                node.class
            ));
        }
        let class = node.class.clone();
        let title = node.title.as_deref().unwrap_or(&class).to_owned();
        let names = widget_names(&class).ok_or_else(|| {
            format!("节点 #{id}（{class}）的画布挂件暂未适配，请在 ComfyUI 导出 API 格式 JSON。")
        })?;
        let mut inputs: Map<String, Value> = names
            .iter()
            .zip(&node.widgets_values)
            .filter(|(name, value)| !name.is_empty() && !value.is_null())
            .map(|(name, value)| ((*name).to_owned(), value.clone()))
            .collect();
        if class == "Power Lora Loader (rgthree)" {
            for (index, widget) in node.widgets_values.iter().enumerate() {
                if widget["on"].is_boolean() && widget["lora"].is_string() {
                    inputs.insert(format!("lora_{index:03}"), widget.clone());
                }
            }
        }
        let connections = node
            .inputs
            .iter()
            .filter_map(|input| {
                input
                    .link
                    .map(|link| Ok((input.name.clone(), self.source(link)?)))
            })
            .collect::<Result<Vec<_>, String>>()?;
        for (name, (source, slot)) in connections {
            inputs.insert(name, self.resolve(source, slot)?);
        }
        self.graph.insert(
            key,
            json!({ "class_type": class, "inputs": inputs, "_meta": { "title": title } }),
        );
        self.visiting.remove(&id);
        Ok(())
    }
}

pub(super) fn convert(document: &Graph, two_stage: Option<bool>) -> Result<Graph, String> {
    let nodes = serde_json::from_value::<Vec<Node>>(document["nodes"].clone())
        .map_err(|error| format!("无法读取画布节点：{error}"))?;
    let links =
        serde_json::from_value::<Vec<Link>>(document.get("links").cloned().unwrap_or(Value::Null))
            .map_err(|error| {
                format!("暂不支持这份画布的连线格式，请导出 API 格式 JSON（{error}）。")
            })?;
    let mut canvas = Canvas {
        nodes: nodes.into_iter().map(|node| (node.id, node)).collect(),
        links: links
            .into_iter()
            .map(|Link(id, source, slot, _target, _input, _kind)| (id, (source, slot)))
            .collect(),
        graph: Graph::new(),
        visiting: HashSet::new(),
    };
    let mut outputs: Vec<_> = canvas
        .nodes
        .values()
        .filter(|node| node.mode == 0 && node.class == "SaveImage")
        .map(|node| node.id)
        .collect();
    outputs.sort_unstable();
    if outputs.is_empty() {
        return Err("画布没有可用的 SaveImage，请在 ComfyUI 添加保存图像节点后重新导出。".into());
    }
    if let (Some(enabled), [output]) = (two_stage, outputs.as_slice()) {
        let upstream = |node: &Node, name: &str| {
            node.inputs
                .iter()
                .find(|input| input.name == name)
                .and_then(|input| input.link)
                .and_then(|link| canvas.links.get(&link))
                .map(|(id, _)| *id)
        };
        if let Some(upscale) = upstream(&canvas.nodes[output], "images").filter(|id| {
            canvas
                .nodes
                .get(id)
                .is_some_and(|node| node.class == "UltimateSDUpscale" && matches!(node.mode, 0 | 4))
        }) {
            let loader = upstream(&canvas.nodes[&upscale], "upscale_model");
            if enabled {
                if let Some(loader) = loader
                    .and_then(|id| canvas.nodes.get_mut(&id))
                    .filter(|node| node.class == "UpscaleModelLoader" && node.mode == 4)
                {
                    loader.mode = 0;
                }
            }
            canvas.nodes.get_mut(&upscale).unwrap().mode = if enabled { 0 } else { 4 };
        } else if enabled {
            return Err("该画布没有可切换的二采分支。".into());
        }
    }
    for output in outputs {
        canvas.visit(output)?;
    }
    Ok(canvas.graph)
}

pub(super) fn optional_upscale<'a>(document: &'a Graph, output: &str) -> Option<&'a Value> {
    let Ok(output) = output.parse::<u64>() else {
        return None;
    };
    let Some(nodes) = document.get("nodes").and_then(Value::as_array) else {
        return None;
    };
    let input_link = nodes
        .iter()
        .find(|node| node["id"].as_u64() == Some(output))
        .and_then(|node| node["inputs"].as_array())
        .and_then(|inputs| inputs.iter().find(|input| input["name"] == "images"))
        .and_then(|input| input["link"].as_u64());
    let Some(input_link) = input_link else {
        return None;
    };
    let source = document
        .get("links")
        .and_then(Value::as_array)
        .and_then(|links| {
            links
                .iter()
                .find(|link| link[0].as_u64() == Some(input_link))
        })
        .and_then(|link| link[1].as_u64());
    source.and_then(|id| {
        nodes.iter().find(|node| {
            node["id"].as_u64() == Some(id)
                && node["type"] == "UltimateSDUpscale"
                && matches!(node["mode"].as_u64(), None | Some(0 | 4))
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_saved_latent_and_bypasses_upscaler_without_history() {
        let value = json!({
            "nodes": [
                {"id":1,"type":"EmptyLatentImage","widgets_values":[1920,1080,1]},
                {"id":2,"type":"KSampler","inputs":[{"name":"latent_image","type":"LATENT","link":10}],"widgets_values":[42,"randomize",8,1,"euler","simple",1]},
                {"id":3,"type":"VAEDecode","inputs":[{"name":"samples","type":"LATENT","link":11}]},
                {"id":4,"type":"UltimateSDUpscale","mode":4,"inputs":[{"name":"image","type":"IMAGE","link":12}],"outputs":[{"type":"IMAGE"}]},
                {"id":5,"type":"SaveImage","inputs":[{"name":"images","type":"IMAGE","link":13}],"widgets_values":["test"]},
                {"id":6,"type":"Fast Groups Bypasser (rgthree)","widgets_values":[]}
            ],
            "links":[[10,1,0,2,0,"LATENT"],[11,2,0,3,0,"LATENT"],[12,3,0,4,0,"IMAGE"],[13,4,0,5,0,"IMAGE"]]
        });
        let graph = convert(value.as_object().unwrap(), None).unwrap();
        assert_eq!(graph["5"]["inputs"]["images"], json!(["3", 0]));
        assert_eq!(graph["2"]["inputs"]["steps"], 8);
        assert_eq!(graph["1"]["inputs"]["width"], 1920);
        assert_eq!(graph.len(), 4);
    }
}
