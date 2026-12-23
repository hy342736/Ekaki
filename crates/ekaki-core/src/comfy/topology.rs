use super::custom_workflows::{read_workflow_for_topology, WorkflowSnapshot};
use super::normalize_endpoint;
use super::recipe_sync::{
    api_graph, builtin_workflow, parse_workflow_json, read_userdata_workflow,
    read_workflow_history, Graph,
};
use crate::context::CoreContext;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Cursor;

#[derive(Deserialize)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum InspectTopologyRequest {
    LiveLatest {
        endpoint: String,
    },
    WorkflowId {
        endpoint: String,
        workflow_id: String,
    },
    RawJson {
        json: String,
        title: Option<String>,
    },
    PngBytes {
        png_bytes: Vec<u8>,
        title: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowModelSlot {
    pub node_id: String,
    pub kind: String,
    pub filename: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowEncoderSlot {
    pub kind: String,
    pub filename: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowLoraSlot {
    pub node_id: String,
    pub filename: String,
    pub model_weight: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip_weight: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStageDigest {
    pub stage_index: usize,
    pub node_id: String,
    pub class_type: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sampler: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduler: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cfg: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub denoise: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u64>,
    pub is_refinement_or_hires: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowPromptSlot {
    pub node_id: String,
    pub title: String,
    pub role: String,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowNode {
    id: String,
    class_type: String,
    inputs: Vec<(String, String)>,
    mode: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowTopology {
    pub format: &'static str,
    pub title: String,
    pub node_count: usize,
    pub nodes: Vec<WorkflowNode>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub subgraphs: HashMap<String, Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canvas_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved: Option<WorkflowSnapshot>,
    pub base_models: Vec<WorkflowModelSlot>,
    pub encoders_and_vaes: Vec<WorkflowEncoderSlot>,
    pub loras: Vec<WorkflowLoraSlot>,
    pub stages: Vec<WorkflowStageDigest>,
    pub capabilities: Vec<String>,
    pub prompt_slots: Vec<WorkflowPromptSlot>,
    pub markdown_digest: String,
}

pub async fn workflow_node_info(
    app: CoreContext,
    endpoint: String,
    class_type: String,
) -> Result<Option<Value>, String> {
    let endpoint = normalize_endpoint(&endpoint);
    let url = url::Url::parse(&endpoint).map_err(|_| "无效的 ComfyUI 地址")?;
    let client = crate::network::HttpClientFactory::from_settings(&app, &url)?;
    let Some(info) = super::api::fetch_node_info(&client, &endpoint, &class_type).await? else {
        return Ok(None);
    };
    let inputs: Vec<_> = ["required", "optional"]
        .iter()
        .filter_map(|key| info["input"][key].as_object())
        .flat_map(|fields| fields.keys())
        .collect();
    Ok(Some(serde_json::json!({
        "module": info["python_module"].as_str().unwrap_or_default(),
        "description": shorten(info["description"].as_str().unwrap_or_default(), 420),
        "inputs": inputs,
        "outputs": info["output"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>(),
    })))
}

pub async fn inspect_workflow_topology(
    app: CoreContext,
    request: InspectTopologyRequest,
) -> Result<WorkflowTopology, String> {
    match request {
        InspectTopologyRequest::LiveLatest { endpoint } => {
            let history = read_workflow_history(&normalize_endpoint(&endpoint), 5).await?;
            inspect_latest_history(&history)
        }
        InspectTopologyRequest::WorkflowId {
            endpoint,
            workflow_id,
        } => {
            if let Some(raw) = builtin_workflow(&workflow_id) {
                inspect_json(raw, Some(workflow_id), false)
            } else if workflow_id.starts_with("custom:") {
                let (title, graph, snapshot) =
                    read_workflow_for_topology(&app, &workflow_id).await?;
                let mut result = inspect_document(&graph, Some(title), false)?;
                result.saved = Some(snapshot);
                Ok(result)
            } else {
                let raw =
                    read_userdata_workflow(&normalize_endpoint(&endpoint), &workflow_id).await?;
                inspect_json(&raw, Some(workflow_id), false)
            }
        }
        InspectTopologyRequest::RawJson { json, title } => inspect_json(&json, title, false),
        InspectTopologyRequest::PngBytes { png_bytes, title } => {
            tokio::task::spawn_blocking(move || inspect_png(&png_bytes, title))
                .await
                .map_err(|error| error.to_string())?
        }
    }
}

fn inspect_latest_history(history: &Graph) -> Result<WorkflowTopology, String> {
    let (graph, extras) = history
        .values()
        .filter_map(|entry| {
            let prompt = entry["prompt"].as_array()?;
            // ComfyUI also includes the prompt ID between the queue number and the graph.
            let graph_index = if prompt.get(1)?.is_object() { 1 } else { 2 };
            let graph = api_graph(prompt.get(graph_index)?.as_object()?).ok()?;
            let extras = prompt.get(graph_index + 1).unwrap_or(&Value::Null);
            Some((
                (extras["create_time"].as_u64(), prompt[0].as_i64()),
                (graph, extras),
            ))
        })
        .max_by_key(|(order, _)| *order)
        .map(|(_, entry)| entry)
        .ok_or("ComfyUI 最近没有可解析的历史任务，请先运行一次工作流。")?;
    let title = extras["extra_pnginfo"]["workflow"]["title"]
        .as_str()
        .unwrap_or("最近运行的工作流");
    Ok(summarize(api_nodes(graph), "api", title.into()))
}

fn inspect_png(bytes: &[u8], title: Option<String>) -> Result<WorkflowTopology, String> {
    let png_error = |error| format!("无法读取 PNG 工作流元数据：{error}");
    let mut reader = png::Decoder::new(Cursor::new(bytes))
        .read_info()
        .map_err(png_error)?;
    reader.finish().map_err(png_error)?;
    let raw = png_workflow(reader.info())?
        .ok_or("此 PNG 没有内嵌 ComfyUI 工作流（缺少 prompt 或 workflow 文本块）。")?;
    inspect_json(&raw, title, true)
}

pub(crate) fn png_workflow(info: &png::Info<'_>) -> Result<Option<String>, String> {
    let png_error = |error| format!("无法读取 PNG 工作流元数据：{error}");
    for key in ["prompt", "workflow"] {
        let metadata = if let Some(chunk) = info
            .uncompressed_latin1_text
            .iter()
            .find(|chunk| chunk.keyword == key)
        {
            Some(chunk.text.clone())
        } else if let Some(chunk) = info.utf8_text.iter().find(|chunk| chunk.keyword == key) {
            Some(chunk.get_text().map_err(png_error)?)
        } else if let Some(chunk) = info
            .compressed_latin1_text
            .iter()
            .find(|chunk| chunk.keyword == key)
        {
            Some(chunk.get_text().map_err(png_error)?)
        } else {
            None
        };
        if metadata.is_some() {
            return Ok(metadata);
        }
    }
    Ok(None)
}

fn inspect_json(raw: &str, title: Option<String>, png: bool) -> Result<WorkflowTopology, String> {
    inspect_document(&parse_workflow_json(raw)?, title, png)
}

fn inspect_document(
    doc: &Graph,
    title: Option<String>,
    png: bool,
) -> Result<WorkflowTopology, String> {
    let mut warning = None;
    let (nodes, format, default_title) =
        if let Some(canvas) = doc.get("nodes").and_then(Value::as_array) {
            let nodes = match super::canvas_prompt::convert(doc, None) {
                Ok(graph) => api_nodes(&graph),
                Err(reason) => {
                    warning = Some(reason);
                    ui_nodes(canvas, doc.get("links").and_then(Value::as_array))?
                }
            };
            (
                nodes,
                if png { "png_ui" } else { "ui" },
                "ComfyUI 画布工作流",
            )
        } else {
            let graph = doc.get("prompt").and_then(Value::as_object).unwrap_or(doc);
            let graph = api_graph(graph)
                .map_err(|_| "无法识别工作流，需提供 ComfyUI API 图谱或包含 nodes 的画布 JSON。")?;
            (
                api_nodes(graph),
                if png { "png_api" } else { "api" },
                "ComfyUI API 工作流",
            )
        };
    let title = title
        .or_else(|| doc.get("title").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_else(|| default_title.into());
    let mut topology = summarize(nodes, format, title);
    if warning.is_some() {
        topology
            .markdown_digest
            .insert_str(0, "仅画布连线，分支实际执行情况未确认。\n");
        topology.canvas_warning = warning;
    }
    if let Some(canvas) = doc.get("nodes").and_then(Value::as_array) {
        topology.node_count = canvas.len();
        topology.subgraphs = subgraph_types(doc);
    }
    Ok(topology)
}

pub(super) fn subgraph_types(doc: &Graph) -> HashMap<String, Vec<String>> {
    doc.get("definitions")
        .and_then(|d| d["subgraphs"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|group| {
            let id = group["id"].as_str()?;
            let classes = group["nodes"]
                .as_array()?
                .iter()
                .filter(|node| !matches!(node["mode"].as_u64(), Some(2 | 4)))
                .filter_map(|node| node["type"].as_str().map(str::to_owned))
                .collect();
            Some((id.to_owned(), classes))
        })
        .collect()
}

pub(super) struct Node {
    pub(super) id: String,
    pub(super) mode: u64,
    pub(super) class: String,
    pub(super) title: String,
    pub(super) values: Graph,
    pub(super) links: Vec<(String, String)>,
}

pub(super) fn node_id(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_owned)
        .or_else(|| value.as_u64().map(|id| id.to_string()))
}

pub(super) fn api_nodes(graph: &Graph) -> Vec<Node> {
    let mut nodes: Vec<_> = graph
        .iter()
        .map(|(id, node)| {
            let class = node["class_type"].as_str().unwrap();
            let values = node["inputs"].as_object().unwrap().clone();
            let links = values
                .iter()
                .filter_map(|(field, value)| {
                    let [source, slot] = value.as_array()?.as_slice() else {
                        return None;
                    };
                    let source = node_id(source)?;
                    (slot.is_u64() && graph.contains_key(&source)).then(|| (field.clone(), source))
                })
                .collect();
            Node {
                id: id.clone(),
                mode: 0,
                class: class.into(),
                title: node["_meta"]["title"].as_str().unwrap_or(class).into(),
                values,
                links,
            }
        })
        .collect();
    nodes.sort_by_key(|node| node.id.parse::<u64>().ok());
    nodes
}

pub(super) fn widget_fields(class: &str, widgets: &[Value]) -> &'static [&'static str] {
    match class {
        "CheckpointLoader" => &["config_name", "ckpt_name"],
        "CheckpointLoaderSimple" | "unCLIPCheckpointLoader" => &["ckpt_name"],
        "UNETLoader" | "UNETLoaderGGUF" => &["unet_name"],
        "CLIPLoader" | "CLIPLoaderGGUF" | "CLIPVisionLoader" => &["clip_name"],
        "DualCLIPLoader" | "DualCLIPLoaderGGUF" => &["clip_name1", "clip_name2"],
        "TripleCLIPLoader" => &["clip_name1", "clip_name2", "clip_name3"],
        "QuadrupleCLIPLoader" => &["clip_name1", "clip_name2", "clip_name3", "clip_name4"],
        "VAELoader" => &["vae_name"],
        "LoraLoader" | "LoraLoaderModelOnly" => &["lora_name", "strength_model", "strength_clip"],
        "KSampler" | "LanPaint_KSampler" if widgets.get(1).is_some_and(Value::is_string) => &[
            "seed",
            "",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "denoise",
        ],
        "KSampler" | "LanPaint_KSampler" => &[
            "seed",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "denoise",
        ],
        "KSamplerAdvanced" if widgets.get(2).is_some_and(Value::is_string) => &[
            "add_noise",
            "noise_seed",
            "",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "start_at_step",
            "end_at_step",
        ],
        "KSamplerAdvanced" => &[
            "add_noise",
            "noise_seed",
            "steps",
            "cfg",
            "sampler_name",
            "scheduler",
            "start_at_step",
            "end_at_step",
        ],
        "SamplerCustom" if widgets.get(2).is_some_and(Value::is_string) => {
            &["add_noise", "noise_seed", "", "cfg"]
        }
        "SamplerCustom" => &["add_noise", "noise_seed", "cfg"],
        "KSamplerSelect" => &["sampler_name"],
        "BasicScheduler" => &["scheduler", "steps", "denoise"],
        "RandomNoise" => &["noise_seed"],
        "CFGGuider" => &["cfg"],
        "EmptyLatentImage" | "EmptySD3LatentImage" | "EmptyFlux2LatentImage" => {
            &["width", "height"]
        }
        "LatentUpscale" | "ImageScale" => &["upscale_method", "width", "height"],
        "CLIPTextEncode" => &["text"],
        "CLIPTextEncodeSDXL" => &[
            "width",
            "height",
            "crop_w",
            "crop_h",
            "target_width",
            "target_height",
            "text_g",
            "text_l",
        ],
        "CLIPTextEncodeFlux" => &["clip_l", "t5xxl", "guidance"],
        _ => &[],
    }
}

pub(super) fn ui_nodes(canvas: &[Value], links: Option<&Vec<Value>>) -> Result<Vec<Node>, String> {
    let mut link_targets = HashMap::<String, Vec<_>>::new();
    for link in links.into_iter().flatten() {
        let (id, source, target, slot) = if link.is_array() {
            (&link[0], &link[1], &link[3], &link[4])
        } else {
            (
                &link["id"],
                &link["origin_id"],
                &link["target_id"],
                &link["target_slot"],
            )
        };
        if let (Some(link_id), Some(source), Some(target), Some(slot)) =
            (node_id(id), node_id(source), node_id(target), slot.as_u64())
        {
            link_targets
                .entry(target)
                .or_default()
                .push((link_id, source, slot as usize));
        }
    }
    // KJNodes stores these virtual connections as matching widget names, not canvas links.
    let mut setters: HashMap<&str, Vec<String>> = HashMap::new();
    for node in canvas
        .iter()
        .filter(|n| n["type"] == "SetNode" && n["mode"].as_u64().unwrap_or(0) == 0)
    {
        if let (Some(name), Some(id)) = (
            node["widgets_values"][0].as_str().filter(|s| !s.is_empty()),
            node_id(&node["id"]),
        ) {
            setters.entry(name).or_default().push(id);
        }
    }
    let mut seen = HashSet::new();
    canvas
        .iter()
        .map(|node| {
            let id = node_id(&node["id"]).ok_or("ComfyUI 画布节点缺少有效 ID。")?;
            let class = node["type"].as_str().ok_or("ComfyUI 画布节点缺少类型。")?;
            if !seen.insert(id.clone()) {
                return Err(format!("ComfyUI 画布包含重复节点 ID：{id}。"));
            }
            let slots = node["inputs"].as_array();
            let mut values = node["inputs"].as_object().cloned().unwrap_or_default();
            if let Some(named) = node["widgets_values"].as_object() {
                values.extend(named.clone());
            }
            if let Some(widgets) = node["widgets_values"].as_array() {
                for (field, value) in widget_fields(class, widgets).iter().zip(widgets) {
                    if !field.is_empty() {
                        values.insert((*field).into(), value.clone());
                    }
                }
                if class == "Power Lora Loader (rgthree)" {
                    for (index, value) in widgets
                        .iter()
                        .enumerate()
                        .filter(|(_, value)| value.is_object())
                    {
                        values.insert(format!("lora_{index}"), value.clone());
                    }
                }
            }
            for slot in slots.into_iter().flatten() {
                if let (Some(name), Some(value)) = (slot["name"].as_str(), slot.get("value")) {
                    values.entry(name).or_insert_with(|| value.clone());
                }
            }
            let mut links: Vec<_> = link_targets
                .remove(&id)
                .into_iter()
                .flatten()
                .map(|(link_id, source, index)| {
                    let slot = slots.and_then(|slots| {
                        slots
                            .iter()
                            .find(|slot| node_id(&slot["link"]).as_deref() == Some(&link_id))
                            .or_else(|| slots.get(index))
                    });
                    let field = slot
                        .and_then(|slot| slot["name"].as_str())
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("#{index}"));
                    (field, source)
                })
                .collect();
            if class == "GetNode" && links.is_empty() {
                let matches = node["widgets_values"][0]
                    .as_str()
                    .and_then(|name| setters.get(name));
                if let Some([source]) = matches.map(Vec::as_slice) {
                    links.push(("同名虚拟连线".into(), source.clone()));
                }
            }
            Ok(Node {
                id,
                mode: node["mode"].as_u64().unwrap_or(0),
                class: class.into(),
                title: node["title"].as_str().unwrap_or(class).into(),
                values,
                links,
            })
        })
        .collect()
}

fn is_sampler(class: &str) -> bool {
    matches!(
        class,
        "KSampler"
            | "KSamplerAdvanced"
            | "SamplerCustom"
            | "SamplerCustomAdvanced"
            | "LanPaint_KSampler"
            | "UltimateSDUpscale"
    )
}

fn is_upscale(class: &str) -> bool {
    class.starts_with("ImageScale")
        || class.starts_with("LatentUpscale")
        || matches!(class, "UpscaleModelLoader" | "UltimateSDUpscale")
}

fn visit_upstream<'a>(
    nodes: &HashMap<&str, &'a Node>,
    roots: impl IntoIterator<Item = &'a str>,
    mut visit: impl FnMut(&'a Node) -> bool,
) {
    let mut queue: VecDeque<_> = roots.into_iter().collect();
    let mut seen = HashSet::new();
    while let Some(id) = queue.pop_front() {
        if let Some(node) = nodes.get(id).filter(|_| seen.insert(id)) {
            if visit(node) {
                queue.extend(node.links.iter().map(|(_, source)| source.as_str()));
            }
        }
    }
}

fn ordered_nodes<'a>(nodes: &'a [Node], by_id: &HashMap<&str, &'a Node>) -> Vec<&'a Node> {
    let mut seen = HashSet::new();
    let mut order = Vec::with_capacity(nodes.len());
    for node in nodes {
        let mut pending = vec![(node, false)];
        while let Some((node, ready)) = pending.pop() {
            if ready {
                order.push(node);
            } else if seen.insert(&node.id) {
                pending.push((node, true));
                pending.extend(node.links.iter().rev().filter_map(|(_, source)| {
                    by_id.get(source.as_str()).map(|&parent| (parent, false))
                }));
            }
        }
    }
    order
}

fn stage_digest(node: &Node, index: usize, nodes: &HashMap<&str, &Node>) -> WorkflowStageDigest {
    let latent = node.links.iter().find(|(field, _)| field == "latent_image");
    let roots = node
        .links
        .iter()
        .filter(|(field, _)| {
            field == "latent_image" || (latent.is_none() && field.starts_with('#'))
        })
        .map(|(_, source)| source.as_str());
    let mut width = node.values.get("width").and_then(Value::as_u64);
    let mut height = node.values.get("height").and_then(Value::as_u64);
    let mut hires = false;
    visit_upstream(nodes, roots, |parent| {
        if is_sampler(&parent.class) {
            return false;
        }
        width = width.or_else(|| parent.values.get("width").and_then(Value::as_u64));
        height = height.or_else(|| parent.values.get("height").and_then(Value::as_u64));
        hires |= is_upscale(&parent.class) || parent.class.starts_with("VAEEncode");
        true
    });
    let param = |key: &str, inputs: &[&str]| {
        node.values
            .get(key)
            .filter(|value| !value.is_array())
            .or_else(|| {
                node.links
                    .iter()
                    .filter(|(field, _)| inputs.contains(&field.as_str()))
                    .filter_map(|(_, source)| nodes.get(source.as_str()))
                    .find_map(|parent| parent.values.get(key))
            })
    };
    let denoise = param("denoise", &["sigmas"]).and_then(Value::as_f64);
    let seed = param("seed", &[])
        .or_else(|| param("noise_seed", &["noise"]))
        .and_then(node_id);
    let model_roots = node
        .links
        .iter()
        .filter(|(field, _)| field == "model" || field == "guider")
        .map(|(_, source)| source.as_str());
    let mut base_model = None;
    visit_upstream(nodes, model_roots, |parent| {
        base_model = base_model.take().or_else(|| {
            ["unet_name", "ckpt_name"].into_iter().find_map(|key| {
                parent
                    .values
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
        });
        base_model.is_none() && !is_sampler(&parent.class)
    });
    WorkflowStageDigest {
        stage_index: index,
        node_id: node.id.clone(),
        class_type: node.class.clone(),
        title: node.title.clone(),
        base_model,
        sampler: param("sampler_name", &["sampler"])
            .and_then(Value::as_str)
            .map(str::to_owned),
        scheduler: param("scheduler", &["sigmas"])
            .and_then(Value::as_str)
            .map(str::to_owned),
        steps: param("steps", &["sigmas"]).and_then(Value::as_u64),
        cfg: param("cfg", &["guider"]).and_then(Value::as_f64),
        denoise,
        seed,
        width,
        height,
        is_refinement_or_hires: hires
            || is_upscale(&node.class)
            || denoise.is_some_and(|value| value < 0.95),
    }
}

pub(super) fn summarize(nodes: Vec<Node>, format: &'static str, title: String) -> WorkflowTopology {
    let by_id: HashMap<_, _> = nodes.iter().map(|node| (node.id.as_str(), node)).collect();
    let mut topology = WorkflowTopology {
        format,
        title,
        node_count: nodes.len(),
        nodes: Vec::with_capacity(nodes.len()),
        subgraphs: HashMap::new(),
        canvas_warning: None,
        saved: None,
        base_models: Vec::new(),
        encoders_and_vaes: Vec::new(),
        loras: Vec::new(),
        stages: Vec::new(),
        capabilities: Vec::new(),
        prompt_slots: Vec::new(),
        markdown_digest: String::new(),
    };
    let mut positive = HashSet::new();
    let mut negative = HashSet::new();
    for node in ordered_nodes(&nodes, &by_id) {
        topology.nodes.push(WorkflowNode {
            id: node.id.clone(),
            class_type: node.class.clone(),
            inputs: node.links.clone(),
            mode: node.mode,
        });
        if matches!(node.mode, 2 | 4) {
            continue;
        }
        if is_sampler(&node.class) {
            topology
                .stages
                .push(stage_digest(node, topology.stages.len() + 1, &by_id));
        }
        for (field, source) in &node.links {
            let prompts = match field.as_str() {
                "positive" => &mut positive,
                "negative" => &mut negative,
                _ => continue,
            };
            visit_upstream(&by_id, [source.as_str()], |parent| {
                if parent.class.starts_with("CLIPTextEncode") {
                    prompts.insert(parent.id.as_str());
                    return false;
                }
                // Each named conditioning input is traced separately by the outer loop.
                parent.class != "ConditioningZeroOut" && parent.class != "ControlNetApplyAdvanced"
            });
        }
    }

    for node in nodes.iter().filter(|node| !matches!(node.mode, 2 | 4)) {
        let field = |key: &str| node.values.get(key).unwrap_or(&Value::Null);
        match node.class.as_str() {
            "CheckpointLoaderSimple"
            | "CheckpointLoader"
            | "unCLIPCheckpointLoader"
            | "UNETLoader"
            | "UNETLoaderGGUF" => {
                let (kind, key) = if node.class.starts_with("UNETLoader") {
                    ("unet", "unet_name")
                } else {
                    ("checkpoint", "ckpt_name")
                };
                if let Some(filename) = field(key).as_str() {
                    topology.base_models.push(WorkflowModelSlot {
                        node_id: node.id.clone(),
                        kind: kind.into(),
                        filename: filename.into(),
                    });
                }
            }
            "CLIPLoader"
            | "CLIPLoaderGGUF"
            | "CLIPVisionLoader"
            | "DualCLIPLoader"
            | "DualCLIPLoaderGGUF"
            | "TripleCLIPLoader"
            | "QuadrupleCLIPLoader"
            | "VAELoader" => {
                for key in [
                    "clip_name",
                    "clip_name1",
                    "clip_name2",
                    "clip_name3",
                    "clip_name4",
                    "vae_name",
                ] {
                    if let Some(filename) = field(key).as_str() {
                        let kind = if key == "vae_name" { "vae" } else { "clip" };
                        topology.encoders_and_vaes.push(WorkflowEncoderSlot {
                            kind: kind.into(),
                            filename: filename.into(),
                        });
                    }
                }
            }
            "LoraLoader" | "LoraLoaderModelOnly" => {
                if let (Some(filename), Some(model_weight)) = (
                    field("lora_name").as_str(),
                    field("strength_model").as_f64(),
                ) {
                    topology.loras.push(WorkflowLoraSlot {
                        node_id: node.id.clone(),
                        filename: filename.into(),
                        model_weight,
                        clip_weight: field("strength_clip").as_f64(),
                    });
                }
            }
            "Power Lora Loader (rgthree)" => {
                for lora in node
                    .values
                    .values()
                    .filter(|lora| lora["on"].as_bool() != Some(false))
                {
                    if let (Some(filename), Some(model_weight)) =
                        (lora["lora"].as_str(), lora["strength"].as_f64())
                    {
                        topology.loras.push(WorkflowLoraSlot {
                            node_id: node.id.clone(),
                            filename: filename.into(),
                            model_weight,
                            clip_weight: lora["strengthTwo"].as_f64(),
                        });
                    }
                }
            }
            "CLIPTextEncode" | "CLIPTextEncodeSDXL" | "CLIPTextEncodeFlux" => {
                let role = if positive.contains(node.id.as_str()) {
                    "positive"
                } else if negative.contains(node.id.as_str()) {
                    "negative"
                } else {
                    "text"
                };
                let text = ["text", "text_g", "text_l", "clip_l", "t5xxl"]
                    .iter()
                    .filter_map(|key| field(key).as_str())
                    .filter(|text| !text.is_empty())
                    .collect::<Vec<_>>()
                    .join(" / ");
                topology.prompt_slots.push(WorkflowPromptSlot {
                    node_id: node.id.clone(),
                    title: node.title.clone(),
                    role: role.into(),
                    preview: shorten(&text, 120),
                });
            }
            _ => {}
        }
    }
    let classes: Vec<_> = nodes
        .iter()
        .filter(|node| !matches!(node.mode, 2 | 4))
        .map(|node| node.class.to_ascii_lowercase())
        .collect();
    let contains = |name| classes.iter().any(|class| class.contains(name));
    for (active, label) in [
        (topology.stages.len() >= 2, "多个采样节点"),
        (
            nodes
                .iter()
                .any(|node| !matches!(node.mode, 2 | 4) && is_upscale(&node.class)),
            "高清放大",
        ),
        (contains("controlnet"), "ControlNet"),
        (contains("ipadapter"), "IPAdapter"),
        (contains("facedetailer"), "FaceDetailer修脸"),
        (
            contains("conditioningsetarea") || contains("attentioncouple"),
            "区域提示词",
        ),
        (
            contains("loadimagemask")
                || contains("setlatentnoisemask")
                || contains("vaeencodeforinpaint"),
            "蒙版重绘",
        ),
    ] {
        if active {
            topology.capabilities.push(label.into());
        }
    }
    topology.markdown_digest = markdown_digest(&topology);
    topology
}

fn shorten(text: &str, limit: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(limit - 1).collect();
    if chars.nth(1).is_some() {
        format!("{head}…")
    } else {
        text
    }
}

fn markdown_digest(topology: &WorkflowTopology) -> String {
    let mut lines = vec![format!(
        "**{}**（{}，{} 个节点）",
        shorten(&topology.title, 68),
        topology.format,
        topology.node_count
    )];
    let sections = [
        (
            "底模",
            topology
                .base_models
                .iter()
                .map(|slot| slot.filename.clone())
                .collect::<Vec<_>>()
                .join("、"),
            95,
        ),
        (
            "编码器 / VAE",
            topology
                .encoders_and_vaes
                .iter()
                .map(|slot| format!("{} {}", slot.kind, slot.filename))
                .collect::<Vec<_>>()
                .join("、"),
            110,
        ),
        (
            "采样阶段",
            topology
                .stages
                .iter()
                .map(|stage| {
                    let mut details = vec![format!("{}. {}", stage.stage_index, stage.title)];
                    if let Some(model) = &stage.base_model {
                        details.push(shorten(model, 34));
                    }
                    if let Some(sampler) = &stage.sampler {
                        details.push(sampler.clone());
                    }
                    if let Some(steps) = stage.steps {
                        details.push(format!("{steps}步"));
                    }
                    if let (Some(width), Some(height)) = (stage.width, stage.height) {
                        details.push(format!("{width}×{height}"));
                    }
                    if let Some(denoise) = stage.denoise {
                        details.push(format!("重绘 {denoise}"));
                    }
                    if stage.is_refinement_or_hires {
                        details.push("精修".into());
                    }
                    details.join(" ")
                })
                .collect::<Vec<_>>()
                .join("、"),
            145,
        ),
        (
            "LoRA",
            topology
                .loras
                .iter()
                .map(|slot| format!("{} ×{}", slot.filename, slot.model_weight))
                .collect::<Vec<_>>()
                .join("、"),
            100,
        ),
        (
            "提示词",
            topology
                .prompt_slots
                .iter()
                .map(|slot| {
                    let role = match slot.role.as_str() {
                        "positive" => "正向",
                        "negative" => "负向",
                        _ => "文本",
                    };
                    format!("{role} #{} {}", slot.node_id, shorten(&slot.preview, 40))
                })
                .collect::<Vec<_>>()
                .join(" / "),
            115,
        ),
        ("能力", topology.capabilities.join("、"), 70),
    ];
    for (label, text, limit) in sections {
        let text = if text.is_empty() {
            "无".into()
        } else {
            shorten(&text, limit)
        };
        lines.push(format!("- {label}：{text}"));
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preserves_unrecognized_canvas_links_without_exposing_widget_values() {
        let doc = json!({
            "nodes":[
                {"id":9, "type":"SaveImage", "inputs":[{"name":"images","link":5}]},
                {"id":7, "type":"ThirdPartyFilter", "widgets_values":["PRIVATE_FIXTURE"]},
                {"id":1, "type":"FaceDetailer", "mode":4},
                {"id":2, "type":"KSampler", "mode":2}
            ],
            "links":[[5,7,0,9,0,"IMAGE"]],
            "definitions":{"subgraphs":[{"id":"group","nodes":[
                {"type":"ControlNetApply"}, {"type":"FaceDetailer","mode":4}
            ]}]}
        });
        let t = inspect_json(&doc.to_string(), None, false).unwrap();
        assert!(t.canvas_warning.is_some());
        assert_eq!(t.subgraphs["group"], ["ControlNetApply"]);
        assert!(t.stages.is_empty());
        assert!(t.capabilities.is_empty());
        assert_eq!(t.nodes[0].id, "7");
        assert_eq!(t.nodes[1].inputs, [("images".into(), "7".into())]);
        assert!(!serde_json::to_string(&t.nodes)
            .unwrap()
            .contains("PRIVATE_FIXTURE"));
    }

    #[test]
    fn only_traces_unambiguous_virtual_canvas_links() {
        let mut canvas = vec![
            json!({"id":2, "type":"GetNode", "widgets_values":["Result"]}),
            json!({"id":1, "type":"SetNode", "widgets_values":["Result"]}),
        ];
        let nodes = ui_nodes(&canvas, None).unwrap();
        assert_eq!(nodes[0].links[0].1, "1");
        canvas.push(json!({"id":3, "type":"SetNode", "widgets_values":["Result"]}));
        assert!(ui_nodes(&canvas, None).unwrap()[0].links.is_empty());
    }

    #[test]
    fn controlnet_keeps_positive_and_negative_text_separate() {
        let mut doc = api_fixture();
        doc["7"] = json!({"class_type":"ControlNetApplyAdvanced", "inputs":{"positive":["4",0], "negative":["5",0]}});
        doc["6"]["inputs"]["positive"] = json!(["7", 0]);
        doc["6"]["inputs"]["negative"] = json!(["7", 1]);
        let t = inspect_json(&doc.to_string(), None, false).unwrap();
        assert_eq!(t.prompt_slots[0].role, "positive");
        assert_eq!(t.prompt_slots[1].role, "negative");
    }

    #[test]
    fn traces_both_outputs_in_dependency_order() {
        let doc = json!({
            "1":{"class_type":"SaveImage","inputs":{"images":["90",0]}},
            "2":{"class_type":"SaveImage","inputs":{"images":["91",0]}},
            "90":{"class_type":"NewPlugin","inputs":{"image":["91",0]}},
            "91":{"class_type":"LoadImage","inputs":{"image":"private.png"}}
        });
        let t = inspect_json(&doc.to_string(), None, false).unwrap();
        assert!(t.canvas_warning.is_none());
        assert_eq!(
            t.nodes.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            ["91", "90", "1", "2"]
        );
        assert_eq!(t.nodes[3].inputs[0].1, "91");
    }

    fn api_fixture() -> Value {
        json!({
            "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "sdxl.safetensors"}},
            "2": {"class_type": "LoraLoader", "inputs": {"lora_name": "style.safetensors", "strength_model": 0.8, "strength_clip": 0.6}},
            "3": {"class_type": "EmptySD3LatentImage", "inputs": {"width": 640, "height": 896}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "山间列车"}, "_meta": {"title": "主提示"}},
            "5": {"class_type": "CLIPTextEncodeFlux", "inputs": {"clip_l": "low quality"}},
            "6": {"class_type": "KSampler", "inputs": {"latent_image": ["3", 0], "positive": ["4", 0], "negative": ["5", 0], "steps": 20, "seed": 18446744073709551615_u64, "denoise": 1.0}}
        })
    }

    fn ui_fixture() -> Value {
        json!({
            "title": "双采测试",
            "nodes": [
                {"id": 1, "type": "UNETLoader", "widgets_values": ["anima.safetensors", "default"]},
                {"id": 2, "type": "DualCLIPLoader", "widgets_values": ["a.safetensors", "b.safetensors"]},
                {"id": 3, "type": "VAELoader", "widgets_values": ["vae.safetensors"]},
                {"id": 4, "type": "EmptyLatentImage", "widgets_values": [512, 704, 1]},
                {"id": 5, "type": "CLIPTextEncodeSDXL", "widgets_values": [512, 704, 0, 0, 512, 704, "positive", "local"]},
                {"id": 6, "type": "ControlNetApplyAdvanced", "inputs": [{"name": "positive", "link": 10}]},
                {"id": 7, "type": "KSampler", "title": "一采", "widgets_values": [12, "randomize", 24, 5, "euler", "normal", 1.0],
                    "inputs": [{"name": "positive", "link": 11}, {"name": "latent_image", "link": 12}]},
                {"id": 9, "type": "KSamplerAdvanced", "title": "二采", "widgets_values": ["enable", 44, "fixed", 12, 5, "euler", "normal", 5, 12, "disable"],
                    "inputs": [{"name": "latent_image", "link": 14}]},
                {"id": 8, "type": "LatentUpscale", "widgets_values": ["bislerp", 768, 1056, "disabled"]},
                {"id": 20, "type": "Power Lora Loader (rgthree)", "widgets_values": [
                    {"on": true, "lora": "style.safetensors", "strength": 0.7, "strengthTwo": 0.5},
                    {"on": false, "lora": "disabled.safetensors", "strength": 1}
                ]}
            ],
            "links": [
                [10, 5, 0, 6, 0, "CONDITIONING"], [11, 6, 0, 7, 0, "CONDITIONING"],
                [12, 4, 0, 7, 1, "LATENT"], [13, 7, 0, 8, 0, "LATENT"], [14, 8, 0, 9, 0, "LATENT"]
            ]
        })
    }

    #[test]
    fn inspects_wrapped_api_and_preserves_seed_precision() {
        let topology = inspect_json(
            &json!({"prompt": api_fixture()}).to_string(),
            Some("项目工作流".into()),
            false,
        )
        .unwrap();
        assert_eq!(topology.format, "api");
        assert_eq!(topology.title, "项目工作流");
        assert_eq!(topology.node_count, 6);
        assert_eq!(topology.base_models[0].kind, "checkpoint");
        assert_eq!(topology.loras[0].clip_weight, Some(0.6));
        assert_eq!(topology.stages[0].width, Some(640));
        assert_eq!(
            topology.stages[0].seed.as_deref(),
            Some("18446744073709551615")
        );
        assert_eq!(topology.prompt_slots[0].role, "positive");
        assert_eq!(topology.prompt_slots[1].role, "negative");
        assert!(topology.markdown_digest.contains("山间列车"));
        let serialized = serde_json::to_value(topology).unwrap();
        assert_eq!(serialized["stages"][0]["stageIndex"], 1);
        assert!(serialized["stages"][0].get("sampler").is_none());
    }

    #[test]
    fn inspects_canvas_widgets_and_linked_sampling_stages() {
        let mut doc = ui_fixture();
        doc["nodes"].as_array_mut().unwrap().reverse();
        let topology = inspect_json(&doc.to_string(), None, false).unwrap();
        assert_eq!(topology.format, "ui");
        assert_eq!(topology.title, "双采测试");
        assert_eq!(topology.base_models[0].filename, "anima.safetensors");
        assert_eq!(topology.encoders_and_vaes.len(), 3);
        assert_eq!(topology.loras.len(), 1);
        assert_eq!(topology.loras[0].model_weight, 0.7);
        assert_eq!(topology.prompt_slots[0].role, "positive");
        assert_eq!(topology.prompt_slots[0].preview, "positive / local");
        assert_eq!(topology.stages[0].title, "一采");
        assert!(!topology.stages[0].is_refinement_or_hires);
        assert_eq!(topology.stages[1].steps, Some(12));
        assert_eq!(topology.stages[1].height, Some(1056));
        assert!(topology.stages[1].is_refinement_or_hires);
        assert_eq!(
            topology.capabilities,
            ["多个采样节点", "高清放大", "ControlNet"]
        );
    }

    #[test]
    fn reads_lanpaint_sampling_parameters_from_canvas() {
        let canvas = json!({"nodes": [{
            "id": 473,
            "type": "LanPaint_KSampler",
            "widgets_values": [0, "randomize", 8, 1, "euler", "simple", 1, 10, "Image First"]
        }]});
        let topology = inspect_document(canvas.as_object().unwrap(), None, false).unwrap();
        assert_eq!(topology.stages.len(), 1);
        assert_eq!(topology.stages[0].class_type, "LanPaint_KSampler");
        assert_eq!(topology.stages[0].steps, Some(8));
        assert_eq!(topology.stages[0].cfg, Some(1.0));
        assert_eq!(topology.stages[0].scheduler.as_deref(), Some("simple"));
    }

    fn make_png(chunks: &[(&str, &Value)]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 1, 1);
        for (key, value) in chunks {
            encoder
                .add_text_chunk((*key).into(), value.to_string())
                .unwrap();
        }
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&[0])
            .unwrap();
        bytes
    }

    #[test]
    fn png_prompt_takes_priority_over_canvas_metadata() {
        let canvas = json!({"nodes": [{ "id": 1, "type": "CheckpointLoaderSimple", "widgets_values": ["model.safetensors"] }]});
        let bytes = make_png(&[("workflow", &canvas), ("prompt", &api_fixture_for_png())]);
        assert_eq!(inspect_png(&bytes, None).unwrap().format, "png_api");
        let bytes = make_png(&[("workflow", &canvas)]);
        assert_eq!(inspect_png(&bytes, None).unwrap().format, "png_ui");
    }

    fn api_fixture_for_png() -> Value {
        json!({"1": {"class_type": "EmptyLatentImage", "inputs": {"width": 640, "height": 896}}})
    }

    #[test]
    fn reports_invalid_or_missing_metadata() {
        assert!(inspect_json("{", None, false).unwrap_err().contains("JSON"));
        assert!(inspect_json("{}", None, false)
            .unwrap_err()
            .contains("无法识别"));
        assert!(inspect_json(r#"{"nodes": [{}]}"#, None, false)
            .unwrap_err()
            .contains("节点"));
        assert!(inspect_png(&[], None).unwrap_err().contains("无法读取 PNG"));
        assert!(inspect_png(&make_png(&[]), None)
            .unwrap_err()
            .contains("没有内嵌"));
    }

    #[test]
    fn uses_latest_valid_history_entry_for_both_prompt_layouts() {
        let graph = api_fixture();
        let title = "最新画布";
        let history = json!({
            "z": {"prompt": [1, "id", graph, {"create_time": 100}]},
            "a": {"prompt": [2, graph, {"create_time": 200, "extra_pnginfo": {"workflow": {"title": title}}}]},
            "invalid": {"prompt": [3, 7, {"unrecognized": null}]}
        });
        let topology = inspect_latest_history(history.as_object().unwrap()).unwrap();
        assert_eq!(topology.title, title);
        assert_eq!(topology.format, "api");
        assert!(inspect_latest_history(&Graph::new())
            .unwrap_err()
            .contains("先运行一次"));
    }

    #[test]
    fn digest_stays_within_agent_context_limit_for_long_unicode_fields() {
        let mut graph = api_fixture();
        let long = "长".repeat(2000);
        graph["4"]["inputs"]["text"] = json!(long);
        graph["1"]["inputs"]["ckpt_name"] = json!(long);
        graph["6"]["_meta"]["title"] = json!(long);
        let topology = inspect_json(&graph.to_string(), Some(long), false).unwrap();
        assert!(topology.markdown_digest.chars().count() <= 800);
        assert!(topology.markdown_digest.contains("提示词"));
        assert!(topology.markdown_digest.contains("能力"));
    }
}
