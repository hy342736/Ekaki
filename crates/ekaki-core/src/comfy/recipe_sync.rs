use super::normalize_endpoint;
use super::workflow::{sanitize_project_slug, LoraCategory, SelectedLora, Txt2ImgRequest};
use crate::network::HttpClientFactory;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

pub(super) type Graph = Map<String, Value>;
const MANAGED_LORA_PREFIX: &str = "ekaki-lora-";

const BUILTIN_WORKFLOWS: [(&str, &str); 2] = [
    (
        "内置：Anima 文生图",
        include_str!("../../../../workflows/anima_txt2img.json"),
    ),
    (
        "内置：Krea 2 Turbo 文生图",
        include_str!("../../../../workflows/krea2_turbo_txt2img.json"),
    ),
];

struct RecipeNodes {
    sampler: String,
    positive: String,
    negative: Option<String>,
    latent: String,
    model: String,
    unet: bool,
    lora: Option<String>,
    managed_loras: Vec<String>,
}

pub(super) fn is_class(node: &Value, class: &str) -> bool {
    node["class_type"].as_str() == Some(class)
}

pub(super) fn linked_to<'a>(
    graph: &'a Graph,
    node: &Value,
    input: &str,
) -> Result<(&'a str, &'a Value), String> {
    node["inputs"][input]
        .get(0)
        .and_then(Value::as_str)
        .and_then(|id| graph.get_key_value(id))
        .map(|(id, node)| (id.as_str(), node))
        .ok_or_else(|| format!("找不到工作流中连接到 {input} 的节点"))
}

impl RecipeNodes {
    fn from_graph(graph: &Graph) -> Result<Self, String> {
        let mut samplers = graph
            .iter()
            .filter(|(_, node)| super::refinement::standard_sampler(node));
        let (sampler, sample) = samplers.next().ok_or("工作流缺少 KSampler 节点")?;
        if samplers.next().is_some() {
            return Err("工作流有多个 KSampler，白盒配方需要一个明确的采样器".into());
        }
        let (positive, positive_node) = linked_to(graph, sample, "positive")?;
        let (negative, negative_node) = linked_to(graph, sample, "negative")?;
        let (latent, latent_node) = linked_to(graph, sample, "latent_image")?;
        let (latent, latent_node) = if matches!(
            latent,
            "ekaki-refine-encoded" | "ekaki-refine-scaled" | "ekaki-refine-latent"
        ) {
            graph
                .get("6")
                .map(|node| ("6", node))
                .ok_or("精修工作流缺少尺寸记录")?
        } else {
            (latent, latent_node)
        };
        if !is_class(positive_node, "CLIPTextEncode") || !is_class(latent_node, "EmptyLatentImage")
        {
            return Err("白盒配方需要正向 CLIPTextEncode 和 EmptyLatentImage 节点".into());
        }
        let negative = if is_class(negative_node, "ConditioningZeroOut") {
            None
        } else if positive != negative && is_class(negative_node, "CLIPTextEncode") {
            Some(negative.to_owned())
        } else {
            return Err("负向条件需要独立的 CLIPTextEncode 或 ConditioningZeroOut 节点".into());
        };

        let (mut model, mut model_node) = linked_to(graph, sample, "model")?;
        let mut lora = None;
        let mut managed_loras = Vec::new();
        let mut at_sampler = true;
        for _ in 0..graph.len() {
            if at_sampler
                && is_class(model_node, "LoraLoaderModelOnly")
                && model.starts_with(MANAGED_LORA_PREFIX)
            {
                managed_loras.push(model.to_owned());
            } else if is_class(model_node, "LoraLoader")
                || is_class(model_node, "LoraLoaderModelOnly")
            {
                at_sampler = false;
                lora.get_or_insert_with(|| model.to_owned());
            } else if is_class(model_node, "IPAdapter")
                || is_class(model_node, "IPAdapterUnifiedLoader")
                || is_class(model_node, "ModelSamplingAuraFlow")
            {
                at_sampler = false;
            } else {
                break;
            }
            (model, model_node) = linked_to(graph, model_node, "model")?;
        }
        let unet = is_class(model_node, "UNETLoader");
        if !unet && !is_class(model_node, "CheckpointLoaderSimple") {
            return Err("白盒配方需要 CheckpointLoaderSimple 或 UNETLoader 底模节点".into());
        }

        managed_loras.reverse();
        Ok(Self {
            sampler: sampler.clone(),
            positive: positive.to_owned(),
            negative,
            latent: latent.to_owned(),
            model: model.to_owned(),
            unet,
            lora,
            managed_loras,
        })
    }
}

#[derive(Serialize)]
pub struct ImportedRecipe {
    workflow_json: String,
    checkpoint: String,
    model_kind: &'static str,
    positive: String,
    negative: String,
    supports_negative: bool,
    width: u32,
    height: u32,
    sampler: String,
    scheduler: String,
    steps: u32,
    cfg: f64,
    seed: String,
    lora_name: Option<String>,
    lora_weight: Option<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    loras: Vec<SelectedLora>,
    assets: WorkflowAssets,
}

#[derive(Default, Serialize)]
struct WorkflowAssets {
    text_encoders: BTreeSet<String>,
    vaes: BTreeSet<String>,
    additional_loras: BTreeSet<String>,
}

fn workflow_assets(graph: &Graph, nodes: &RecipeNodes) -> WorkflowAssets {
    let mut pending: Vec<&str> = graph
        .iter()
        .filter(|(_, node)| is_class(node, "SaveImage") || is_class(node, "PreviewImage"))
        .map(|(id, _)| id.as_str())
        .collect();
    pending.push(&nodes.sampler);
    let mut seen = BTreeSet::new();
    let mut assets = WorkflowAssets::default();
    while let Some(id) = pending.pop() {
        if !seen.insert(id) {
            continue;
        }
        let node = &graph[id];
        let inputs = &node["inputs"];
        let assets_to_read: Option<(&mut BTreeSet<String>, &[&str])> =
            match node["class_type"].as_str() {
                Some("CLIPLoader") => Some((&mut assets.text_encoders, &["clip_name"])),
                Some("DualCLIPLoader") => {
                    Some((&mut assets.text_encoders, &["clip_name1", "clip_name2"]))
                }
                Some("VAELoader") => Some((&mut assets.vaes, &["vae_name"])),
                Some("LoraLoader" | "LoraLoaderModelOnly")
                    if nodes.lora.as_deref() != Some(id)
                        && !nodes.managed_loras.iter().any(|managed| managed == id) =>
                {
                    Some((&mut assets.additional_loras, &["lora_name"]))
                }
                _ => None,
            };
        if let Some((files, fields)) = assets_to_read {
            files.extend(
                fields
                    .iter()
                    .filter_map(|field| inputs[*field].as_str().map(str::to_owned)),
            );
        }
        if let Some(inputs) = inputs.as_object() {
            pending.extend(inputs.values().filter_map(|input| {
                let link = input.as_array()?;
                match link.as_slice() {
                    [source, slot] if slot.is_u64() => {
                        source.as_str().filter(|id| graph.contains_key(*id))
                    }
                    _ => None,
                }
            }));
        }
    }
    assets
}

pub(super) fn parse_workflow_json(raw: &str) -> Result<Graph, String> {
    serde_json::from_str(raw).map_err(|e| format!("工作流 JSON 无法读取：{e}"))
}

pub(super) fn api_graph(graph: &Graph) -> Result<&Graph, String> {
    if graph.is_empty()
        || !graph
            .values()
            .all(|node| node["class_type"].is_string() && node["inputs"].is_object())
    {
        return Err("请在 ComfyUI 导出 API 格式的工作流 JSON".into());
    }
    Ok(graph)
}

fn normalize_canvas(mut canvas: Graph) -> Graph {
    if let Some(extra) = canvas.get_mut("extra").and_then(Value::as_object_mut) {
        extra.remove("ds");
        extra.remove("frontendVersion");
        if extra.is_empty() {
            canvas.remove("extra");
        }
    }
    let mut target_slots = std::collections::HashMap::new();
    if let Some(nodes) = canvas.get_mut("nodes").and_then(Value::as_array_mut) {
        nodes.sort_by_cached_key(|node| node["id"].to_string());
        for node in nodes {
            // ComfyUI's graphToPrompt strips localized names and compresses widget slots.
            if let Some(inputs) = node.get_mut("inputs").and_then(Value::as_array_mut) {
                inputs.retain(|input| {
                    input["widget"].is_null()
                        || !input["link"].is_null()
                        || input["label"]
                            .as_str()
                            .is_some_and(|label| !label.is_empty())
                });
                for (index, input) in inputs.iter().enumerate() {
                    if let Some(link) = input["link"].as_u64() {
                        target_slots.insert(link, index);
                    }
                }
            }
            for field in ["inputs", "outputs"] {
                if let Some(slots) = node.get_mut(field).and_then(Value::as_array_mut) {
                    for slot in slots.iter_mut().filter_map(Value::as_object_mut) {
                        slot.remove("localized_name");
                    }
                }
            }
        }
    }
    if let Some(links) = canvas.get_mut("links").and_then(Value::as_array_mut) {
        for link in links {
            if let Some(slot) = link[0].as_u64().and_then(|id| target_slots.get(&id)) {
                link[4] = json!(slot);
            }
        }
    }
    canvas
}

fn matching_history_graph<'a>(history: &'a Graph, canvas: &Graph) -> Option<&'a Graph> {
    let workflow_id = canvas.get("id");
    let normalized = normalize_canvas(canvas.clone());
    history
        .values()
        .filter(|entry| entry["status"]["status_str"].as_str() == Some("success"))
        .filter_map(|entry| {
            let prompt = entry["prompt"].as_array()?;
            let graph = prompt.get(2)?.as_object()?;
            let extras = prompt.get(3)?;
            let saved = extras["extra_pnginfo"]["workflow"].as_object()?;
            (saved.get("id") == workflow_id && normalize_canvas(saved.clone()) == normalized)
                .then(|| (extras["create_time"].as_u64(), graph))
        })
        .max_by_key(|(created_at, _)| *created_at)
        .map(|(_, graph)| graph)
}

fn read_fields(graph: &Graph) -> Result<ImportedRecipe, String> {
    let workflow_json = serde_json::to_string(graph).map_err(|e| e.to_string())?;
    let mut editable;
    let graph = if graph.contains_key("ekaki-refine-anypaint-model")
        || graph.contains_key("ekaki-refine-anima-lllite")
    {
        editable = graph.clone();
        super::refinement::detach_adapter(&mut editable)?;
        &editable
    } else {
        graph
    };
    let nodes = RecipeNodes::from_graph(graph)?;
    let sampler = &graph[&nodes.sampler]["inputs"];
    let latent = &graph[&nodes.latent]["inputs"];
    let model = &graph[&nodes.model]["inputs"];
    let string = |node: &Value, key: &str| {
        node[key]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| format!("工作流字段 {key} 需要是文本值"))
    };
    let integer = |node: &Value, key: &str| {
        node[key]
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .ok_or_else(|| format!("工作流字段 {key} 需要是非负整数"))
    };
    let lora = nodes.lora.as_ref().map(|id| &graph[id]["inputs"]);
    let loras = nodes
        .managed_loras
        .iter()
        .map(|id| {
            let inputs = &graph[id]["inputs"];
            let category = id[MANAGED_LORA_PREFIX.len()..].split('-').next().unwrap();
            Ok::<_, String>(SelectedLora {
                filename: string(inputs, "lora_name")?,
                weight: inputs["strength_model"]
                    .as_f64()
                    .ok_or("LoRA 权重需要是数字")?,
                category: serde_json::from_value::<LoraCategory>(json!(category))
                    .map_err(|_| format!("工作流中的 LoRA 分类无效：{id}"))?,
                enabled: true,
                clip_weight: inputs["strength_clip"].as_f64(),
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ImportedRecipe {
        workflow_json,
        checkpoint: string(model, if nodes.unet { "unet_name" } else { "ckpt_name" })?,
        model_kind: if nodes.unet { "unet" } else { "checkpoint" },
        positive: string(&graph[&nodes.positive]["inputs"], "text")?,
        negative: nodes
            .negative
            .as_ref()
            .map(|id| string(&graph[id]["inputs"], "text"))
            .transpose()?
            .unwrap_or_default(),
        supports_negative: nodes.negative.is_some(),
        width: integer(latent, "width")?,
        height: integer(latent, "height")?,
        sampler: string(sampler, "sampler_name")?,
        scheduler: string(sampler, "scheduler")?,
        steps: integer(sampler, "steps")?,
        cfg: sampler["cfg"].as_f64().ok_or("工作流 CFG 需要是数字")?,
        seed: sampler["seed"]
            .as_u64()
            .ok_or("工作流 Seed 需要是非负整数")?
            .to_string(),
        lora_name: lora.map(|inputs| string(inputs, "lora_name")).transpose()?,
        lora_weight: lora
            .map(|inputs| {
                inputs["strength_model"]
                    .as_f64()
                    .ok_or("LoRA 权重需要是数字")
            })
            .transpose()?,
        loras,
        assets: workflow_assets(graph, &nodes),
    })
}

pub async fn import_comfy_workflow(workflow_json: String) -> Result<ImportedRecipe, String> {
    read_fields(api_graph(&parse_workflow_json(&workflow_json)?)?)
}

pub async fn list_comfy_workflows(endpoint: String) -> Result<Vec<String>, String> {
    let response = HttpClientFactory::local_shared()?
        .get(format!("{}/userdata", normalize_endpoint(&endpoint)))
        .query(&[("dir", "workflows"), ("recurse", "true")])
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .map_err(|error| format!("读取 ComfyUI 工作流目录失败：{error}"))?;
    let mut paths = if response.status() == reqwest::StatusCode::NOT_FOUND {
        Vec::new()
    } else {
        response
            .error_for_status()
            .map_err(|error| format!("读取 ComfyUI 工作流目录失败：{error}"))?
            .json::<Vec<String>>()
            .await
            .map_err(|error| format!("ComfyUI 工作流目录格式错误：{error}"))?
    };
    paths.retain(|path| path.to_ascii_lowercase().ends_with(".json"));
    paths.sort();
    paths.extend(BUILTIN_WORKFLOWS.iter().map(|(name, _)| (*name).to_owned()));
    Ok(paths)
}

pub async fn read_comfy_workflow(
    endpoint: String,
    workflow_id: String,
    skip_incompatible: Option<bool>,
) -> Result<Option<ImportedRecipe>, String> {
    if let Some(raw) = builtin_workflow(&workflow_id) {
        return import_comfy_workflow(raw.to_owned()).await.map(Some);
    }
    let endpoint = normalize_endpoint(&endpoint);
    let raw = read_userdata_workflow(&endpoint, &workflow_id).await?;
    let recipe = async {
        let doc = parse_workflow_json(&raw)?;
        if skip_incompatible != Some(true) && doc.get("nodes").is_some_and(Value::is_array) {
            let history = read_workflow_history(&endpoint, 50).await?;
            let matching = matching_history_graph(&history, &doc).ok_or_else(|| {
                "最近 50 个任务中找不到此画布版本的成功记录。请在 ComfyUI 打开并运行该版本后重试，或导出 API 格式 JSON。".to_string()
            })?;
            return read_fields(api_graph(matching)?);
        }
        read_fields(api_graph(&doc)?)
    }.await;
    match recipe {
        Ok(recipe) => Ok(Some(recipe)),
        Err(_) if skip_incompatible == Some(true) => Ok(None),
        Err(error) => Err(format!("{workflow_id}：{error}")),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComfyWorkflowPayload {
    pub workflow_json: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_canvas_json: Option<String>,
}

pub async fn read_comfy_workflow_json(
    endpoint: String,
    workflow_id: String,
) -> Result<ComfyWorkflowPayload, String> {
    if let Some(raw) = builtin_workflow(&workflow_id) {
        return Ok(ComfyWorkflowPayload {
            workflow_json: raw.to_owned(),
            source_canvas_json: None,
        });
    }
    let endpoint = normalize_endpoint(&endpoint);
    let raw = read_userdata_workflow(&endpoint, &workflow_id).await?;
    let trimmed = raw.trim_start_matches('\u{feff}');
    let doc = parse_workflow_json(trimmed)?;
    if doc.get("nodes").is_some_and(Value::is_array) {
        match super::canvas_prompt::convert(&doc, None) {
            Ok(graph) => Ok(ComfyWorkflowPayload {
                workflow_json: serde_json::to_string(&graph).map_err(|e| e.to_string())?,
                source_canvas_json: Some(trimmed.to_owned()),
            }),
            Err(convert_error) => {
                if let Ok(history) = read_workflow_history(&endpoint, 50).await {
                    if let Some(graph) = matching_history_graph(&history, &doc) {
                        return Ok(ComfyWorkflowPayload {
                            workflow_json: serde_json::to_string(graph)
                                .map_err(|e| e.to_string())?,
                            source_canvas_json: Some(trimmed.to_owned()),
                        });
                    }
                }
                Err(format!("{workflow_id}：{convert_error}"))
            }
        }
    } else {
        api_graph(&doc)?;
        Ok(ComfyWorkflowPayload {
            workflow_json: trimmed.to_owned(),
            source_canvas_json: None,
        })
    }
}

pub(super) fn builtin_workflow(workflow_id: &str) -> Option<&'static str> {
    BUILTIN_WORKFLOWS
        .iter()
        .find(|(name, _)| *name == workflow_id)
        .map(|(_, raw)| *raw)
}

pub(super) async fn read_userdata_workflow(
    endpoint: &str,
    workflow_id: &str,
) -> Result<String, String> {
    if !workflow_id.to_ascii_lowercase().ends_with(".json")
        || workflow_id.contains(['\\', ':'])
        || workflow_id
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err("无效的 ComfyUI 工作流路径".into());
    }
    let mut url =
        reqwest::Url::parse(endpoint).map_err(|error| format!("无效的 ComfyUI 地址：{error}"))?;
    url.path_segments_mut()
        .map_err(|_| "无效的 ComfyUI 地址".to_string())?
        .push("userdata")
        .push(&format!("workflows/{workflow_id}"));
    let client = HttpClientFactory::local_shared()?;
    let mut last_error = String::new();
    for attempt in 0..3 {
        let resp = match client
            .get(url.clone())
            .timeout(std::time::Duration::from_secs(15))
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(error) => {
                last_error = format!("读取 ComfyUI 工作流 {workflow_id} 失败：{error}");
                if attempt < 2 {
                    tokio::time::sleep(std::time::Duration::from_millis(300 * (attempt + 1))).await;
                    continue;
                }
                return Err(last_error);
            }
        };
        let status = resp.status();
        if status.is_server_error() {
            last_error = format!("读取 ComfyUI 工作流 {workflow_id} 失败：HTTP {status}");
            if attempt < 2 {
                tokio::time::sleep(std::time::Duration::from_millis(300 * (attempt + 1))).await;
                continue;
            }
            return Err(last_error);
        }
        let resp = resp
            .error_for_status()
            .map_err(|error| format!("读取 ComfyUI 工作流 {workflow_id} 失败：{error}"))?;
        match resp.text().await {
            Ok(text) => return Ok(text),
            Err(error) => {
                last_error = format!("读取 ComfyUI 工作流 {workflow_id} 失败：{error}");
                if attempt < 2 {
                    tokio::time::sleep(std::time::Duration::from_millis(300 * (attempt + 1))).await;
                    continue;
                }
                return Err(last_error);
            }
        }
    }
    Err(last_error)
}

pub(super) async fn read_workflow_history(endpoint: &str, limit: usize) -> Result<Graph, String> {
    HttpClientFactory::local_shared()?
        .get(format!("{endpoint}/history"))
        .query(&[("max_items", limit)])
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("读取 ComfyUI 历史失败：{error}"))?
        .json()
        .await
        .map_err(|error| format!("ComfyUI 历史格式错误：{error}"))
}

pub async fn sync_latest_comfy_workflow(
    endpoint: String,
    skip_incompatible: Option<bool>,
) -> Result<Option<ImportedRecipe>, String> {
    let endpoint = normalize_endpoint(&endpoint);
    let history = read_workflow_history(&endpoint, 1).await?;
    let recipe = history
        .values()
        .next()
        .filter(|entry| entry["status"]["status_str"].as_str() == Some("success"))
        .and_then(|entry| entry["prompt"][2].as_object())
        .ok_or_else(|| {
            "ComfyUI 最近没有可复用的成功任务，请先运行工作流或导出 API 格式 JSON".to_string()
        })
        .and_then(read_fields);
    match recipe {
        Ok(recipe) => Ok(Some(recipe)),
        Err(_) if skip_incompatible == Some(true) => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn apply_recipe(raw: &str, recipe: &Txt2ImgRequest) -> Result<Value, String> {
    let mut graph = parse_workflow_json(raw)?;
    api_graph(&graph)?;
    super::composition::remove(&mut graph);
    super::workflow::remove_hires_stage(&mut graph);
    let adapter = super::refinement::detach_adapter(&mut graph)?;
    let nodes = RecipeNodes::from_graph(&graph)?;
    let model_key = if nodes.unet { "unet_name" } else { "ckpt_name" };
    graph.get_mut(&nodes.model).unwrap()["inputs"][model_key] = json!(recipe.checkpoint);
    graph.get_mut(&nodes.positive).unwrap()["inputs"]["text"] = json!(recipe.positive);
    if let Some(id) = &nodes.negative {
        graph.get_mut(id).unwrap()["inputs"]["text"] = json!(recipe.negative);
    }
    let latent = &mut graph.get_mut(&nodes.latent).unwrap()["inputs"];
    latent["width"] = json!(recipe.base_dimension(recipe.width));
    latent["height"] = json!(recipe.base_dimension(recipe.height));
    let sampler = &mut graph.get_mut(&nodes.sampler).unwrap()["inputs"];
    sampler["steps"] = json!(recipe.steps);
    sampler["cfg"] = json!(recipe.cfg);
    sampler["seed"] = json!(recipe.seed);
    if recipe.loras.is_some() {
        if let Some(first) = nodes.managed_loras.first() {
            let base_model = graph[first]["inputs"]["model"].clone();
            graph.get_mut(&nodes.sampler).unwrap()["inputs"]["model"] = base_model;
            for id in &nodes.managed_loras {
                graph.remove(id);
            }
        }
    }
    if let (Some(id), Some(weight)) = (&nodes.lora, recipe.lora_weight) {
        let inputs = &mut graph.get_mut(id).unwrap()["inputs"];
        if let Some(name) = &recipe.lora_name {
            inputs["lora_name"] = json!(name);
        }
        if inputs.get("strength_clip") == inputs.get("strength_model") {
            inputs["strength_clip"] = json!(weight);
        }
        inputs["strength_model"] = json!(weight);
    } else if let (Some(name), Some(weight)) = (&recipe.lora_name, recipe.lora_weight) {
        if weight > 0.0 {
            let id = (1..)
                .map(|index| index.to_string())
                .find(|id| !graph.contains_key(id))
                .expect("unused node ID");
            let model = graph[&nodes.sampler]["inputs"]["model"].clone();
            graph.insert(
                id.clone(),
                json!({
                    "class_type": "LoraLoaderModelOnly",
                    "inputs": { "model": model, "lora_name": name, "strength_model": weight }
                }),
            );
            graph.get_mut(&nodes.sampler).unwrap()["inputs"]["model"] = json!([id, 0]);
        }
    }
    if let Some(loras) = &recipe.loras {
        let mut enabled: Vec<_> = loras
            .iter()
            .enumerate()
            .filter(|(_, lora)| lora.enabled)
            .collect();
        enabled.sort_by_key(|(_, lora)| lora.category);
        if !enabled.is_empty() {
            let existing = workflow_assets(&graph, &nodes).additional_loras;
            let primary = nodes
                .lora
                .as_ref()
                .and_then(|id| graph[id]["inputs"]["lora_name"].as_str());
            for (_, lora) in &enabled {
                if existing.contains(&lora.filename) || primary == Some(lora.filename.as_str()) {
                    return Err(format!(
                        "工作流已加载 LoRA「{}」。请移除输入舱中重复选择的条目。",
                        lora.filename
                    ));
                }
            }
        }
        let mut model = graph[&nodes.sampler]["inputs"]["model"].clone();
        for (index, lora) in enabled {
            let stem = format!("{MANAGED_LORA_PREFIX}{}-{index}", lora.category.key());
            let id = if graph.contains_key(&stem) {
                (1..)
                    .map(|suffix| format!("{stem}-{suffix}"))
                    .find(|id| !graph.contains_key(id))
                    .expect("unused node ID")
            } else {
                stem
            };
            graph.insert(id.clone(), json!({
                "class_type": "LoraLoaderModelOnly",
                "inputs": { "model": model, "lora_name": lora.filename, "strength_model": lora.weight }
            }));
            model = json!([id, 0]);
        }
        graph.get_mut(&nodes.sampler).unwrap()["inputs"]["model"] = model;
    }
    if let Some(adapter) = adapter {
        super::refinement::reattach_adapter(&mut graph, &adapter)?;
    }
    let prefix = format!("ekaki/{}/shot", sanitize_project_slug(&recipe.project_slug));
    for node in graph.values_mut() {
        if is_class(node, "SaveImage") && node["inputs"]["filename_prefix"].is_string() {
            node["inputs"]["filename_prefix"] = json!(prefix);
        }
    }
    Ok(Value::Object(graph))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn imports_and_reruns_a_turbo_graph_with_zeroed_negative_conditioning() {
        let recipe = read_comfy_workflow(
            "http://127.0.0.1:8188".into(),
            "内置：Krea 2 Turbo 文生图".into(),
            None,
        )
        .await
        .unwrap()
        .unwrap();
        assert!(recipe.negative.is_empty());
        assert!(!recipe.supports_negative);
        assert_eq!(recipe.steps, 8);
        assert_eq!(recipe.cfg, 1.0);

        let request: Txt2ImgRequest = serde_json::from_value(json!({
            "endpoint": "http://127.0.0.1:8188", "shot_id": "turbo", "project_slug": "test",
            "checkpoint": recipe.checkpoint, "positive": "a rainy evening", "negative": "ignored",
            "width": 833, "height": 2160, "steps": recipe.steps, "cfg": recipe.cfg,
            "sampler": recipe.sampler, "scheduler": recipe.scheduler, "seed": recipe.seed,
            "workflow_json": recipe.workflow_json
        }))
        .unwrap();
        let rerun = crate::comfy::workflow::build_txt2img_workflow(&request).unwrap();
        assert_eq!(rerun["6"]["inputs"]["width"], 832);
        assert_eq!(rerun["6"]["inputs"]["height"], 2048);
        assert_eq!(rerun["4"]["inputs"]["text"], "a rainy evening");
        assert_eq!(
            rerun["5"],
            json!({
                "class_type": "ConditioningZeroOut",
                "inputs": { "conditioning": ["4", 0] }
            })
        );
        assert_eq!(rerun["7"]["inputs"]["negative"], json!(["5", 0]));
    }

    #[test]
    fn applies_ordered_loras_and_edits_saved_graph_without_duplicating_loaders() {
        let raw = include_str!("../../../../workflows/anima_txt2img.json");
        let mut request: Txt2ImgRequest = serde_json::from_value(json!({
            "endpoint": "http://127.0.0.1:8188", "shot_id": "anima", "project_slug": "test",
            "checkpoint": "anima-base-v1.0.safetensors", "positive": "daylight", "negative": "noise",
            "width": 512, "height": 704, "steps": 20, "cfg": 4, "seed": 123,
            "sampler": "euler", "scheduler": "simple",
            "loras": [
                {"filename": "style-a", "category": "style", "weight": 0.6, "enabled": true},
                {"filename": "style-b", "category": "style", "weight": 0.4, "enabled": true},
                {"filename": "disabled-style", "category": "style", "weight": 0.8, "enabled": false},
                {"filename": "character", "category": "character", "weight": 0.5, "enabled": true}
            ]
        })).unwrap();
        let graph = apply_recipe(raw, &request).unwrap();
        let parsed = read_fields(graph.as_object().unwrap()).unwrap();
        let ordered: Vec<_> = parsed
            .loras
            .iter()
            .map(|lora| (lora.filename.as_str(), lora.weight))
            .collect();
        assert_eq!(
            ordered,
            [("character", 0.5), ("style-a", 0.6), ("style-b", 0.4)]
        );
        assert_eq!(
            graph["ekaki-lora-character-3"]["inputs"]["model"],
            json!(["1", 0])
        );
        assert_eq!(
            graph["7"]["inputs"]["model"],
            json!(["ekaki-lora-style-1", 0])
        );
        assert!(graph.get("ekaki-lora-style-2").is_none());

        request.positive = "sunset".into();
        request.loras.as_mut().unwrap()[0].weight = 0.7;
        let mut expected = graph.clone();
        expected["4"]["inputs"]["text"] = json!("sunset");
        expected["ekaki-lora-style-0"]["inputs"]["strength_model"] = json!(0.7);
        assert_eq!(
            apply_recipe(&graph.to_string(), &request).unwrap(),
            expected
        );
    }

    #[test]
    fn reports_connected_split_model_assets_and_additional_loras() {
        let mut graph: Graph =
            serde_json::from_str(include_str!("../../../../workflows/txt2img_basic.json")).unwrap();
        graph.insert(
            "1".into(),
            json!({ "class_type": "UNETLoader", "inputs": { "unet_name": "anima.safetensors" } }),
        );
        graph.get_mut("2").unwrap()["inputs"]["clip"] = json!(["clip", 0]);
        graph.get_mut("3").unwrap()["inputs"]["clip"] = json!(["clip", 0]);
        graph.get_mut("5").unwrap()["inputs"]["model"] = json!(["style", 0]);
        graph.get_mut("6").unwrap()["inputs"]["vae"] = json!(["vae", 0]);
        graph.insert("clip".into(), json!({
            "class_type": "DualCLIPLoader", "inputs": { "clip_name1": "encoder_a.safetensors", "clip_name2": "encoder_b.safetensors" }
        }));
        graph.insert(
            "vae".into(),
            json!({
                "class_type": "VAELoader", "inputs": { "vae_name": "anima_vae.safetensors" }
            }),
        );
        graph.insert(
            "unused".into(),
            json!({
                "class_type": "VAELoader", "inputs": { "vae_name": "unused.safetensors" }
            }),
        );
        for (id, model, lora) in [
            ("pose", "1", "pose.safetensors"),
            ("style", "pose", "style.safetensors"),
        ] {
            graph.insert(
                id.into(),
                json!({
                    "class_type": "LoraLoaderModelOnly",
                    "inputs": { "model": [model, 0], "lora_name": lora, "strength_model": 0.7 }
                }),
            );
        }
        let recipe = read_fields(&graph).unwrap();
        assert_eq!(recipe.lora_name.as_deref(), Some("style.safetensors"));
        assert_eq!(
            serde_json::to_value(recipe.assets).unwrap(),
            json!({
                "text_encoders": ["encoder_a.safetensors", "encoder_b.safetensors"],
                "vaes": ["anima_vae.safetensors"],
                "additional_loras": ["pose.safetensors"]
            })
        );
    }

    #[test]
    fn preserves_custom_nodes_and_full_seed_on_edited_rerun() {
        let mut graph: Graph =
            serde_json::from_str(include_str!("../../../../workflows/txt2img_basic.json")).unwrap();
        graph.get_mut("1").unwrap()["inputs"]["ckpt_name"] = json!("illustration.safetensors");
        graph.get_mut("5").unwrap()["inputs"]["seed"] = json!(u64::MAX);
        let custom = json!({
            "class_type": "LocalColorCorrection",
            "inputs": { "image": ["6", 0], "strength": 0.3 },
            "_meta": { "title": "保留自定义节点" },
        });
        graph.insert("custom".into(), custom.clone());
        graph.get_mut("7").unwrap()["inputs"]["images"] = json!(["custom", 0]);
        let imported = read_fields(&graph).unwrap();
        assert_eq!(imported.checkpoint, "illustration.safetensors");
        assert_eq!(imported.steps, 28);
        assert_eq!(imported.seed, u64::MAX.to_string());
        let request: Txt2ImgRequest = serde_json::from_value(json!({
            "endpoint": "http://127.0.0.1:8188",
            "shot_id": "test",
            "project_slug": "test",
            "checkpoint": "local-replacement.safetensors",
            "positive": "red sky",
            "negative": "",
            "width": imported.width,
            "height": imported.height,
            "steps": 12,
            "cfg": imported.cfg,
            "sampler": imported.sampler,
            "scheduler": imported.scheduler,
            "seed": imported.seed,
            "lora_name": "local-style.safetensors",
            "lora_weight": 0.65,
            "workflow_json": imported.workflow_json,
        }))
        .unwrap();
        let edited = super::super::workflow::build_txt2img_workflow(&request).unwrap();
        assert_eq!(
            edited["1"]["inputs"]["ckpt_name"],
            "local-replacement.safetensors"
        );
        let lora_id = edited["5"]["inputs"]["model"][0].as_str().unwrap();
        assert_eq!(edited[lora_id]["class_type"], "LoraLoaderModelOnly");
        assert_eq!(edited[lora_id]["inputs"]["model"], json!(["1", 0]));
        assert_eq!(
            edited[lora_id]["inputs"]["lora_name"],
            "local-style.safetensors"
        );
        assert_eq!(edited[lora_id]["inputs"]["strength_model"], json!(0.65));
        assert_eq!(edited["2"]["inputs"]["text"], "red sky");
        assert_eq!(edited["5"]["inputs"]["steps"], 12);
        assert_eq!(edited["5"]["inputs"]["seed"].as_u64(), Some(u64::MAX));
        assert_eq!(edited["custom"], custom);
        assert_eq!(edited["7"]["inputs"]["images"], json!(["custom", 0]));
        assert_eq!(edited["7"]["inputs"]["filename_prefix"], "ekaki/test/shot");

        let mut revision = request;
        revision.workflow_json = Some(edited.to_string());
        revision.positive = "warmer sunset".into();
        let actual_revision = super::super::workflow::build_txt2img_workflow(&revision).unwrap();
        let mut expected_revision = edited;
        expected_revision["2"]["inputs"]["text"] = json!("warmer sunset");
        assert_eq!(actual_revision, expected_revision);
    }

    #[tokio::test]
    async fn reads_builtin_workflow_json_and_rejects_invalid_userdata_paths() {
        let builtin = read_comfy_workflow_json(
            "http://127.0.0.1:8188".into(),
            "内置：Anima 文生图".into(),
        )
        .await
        .unwrap();
        assert!(builtin.source_canvas_json.is_none());
        let graph = parse_workflow_json(&builtin.workflow_json).unwrap();
        api_graph(&graph).unwrap();

        for invalid in ["../secret.json", "sub\\file.json", "C:/file.json", "file.txt"] {
            let err = read_comfy_workflow_json("http://127.0.0.1:8188".into(), invalid.into())
                .await
                .unwrap_err();
            assert!(err.contains("无效"), "unexpected error for {invalid}: {err}");
        }
    }
}
