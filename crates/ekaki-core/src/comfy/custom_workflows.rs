use super::api::{extract_combo_options, fetch_node_info};
use super::recipe_sync::{
    api_graph, linked_to, parse_workflow_json, read_userdata_workflow, Graph,
};
use super::workflow::{sanitize_project_slug, Txt2ImgRequest};
use crate::context::CoreContext;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub mod bridge;
pub mod patch;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Field {
    Positive,
    Character,
    Style,
    Negative,
    Seed,
    Steps,
    Cfg,
    Width,
    Height,
}

impl Field {
    const ALL: [Self; 9] = [
        Self::Positive,
        Self::Character,
        Self::Style,
        Self::Negative,
        Self::Seed,
        Self::Steps,
        Self::Cfg,
        Self::Width,
        Self::Height,
    ];

    fn label(self) -> &'static str {
        match self {
            Self::Positive => "正向提示词",
            Self::Character => "角色外貌提示词",
            Self::Style => "画风与光影提示词",
            Self::Negative => "负向提示词",
            Self::Seed => "Seed",
            Self::Steps => "步数",
            Self::Cfg => "CFG",
            Self::Width => "一采潜空间宽度",
            Self::Height => "一采潜空间高度",
        }
    }

    fn accepts(self, value: &Value) -> bool {
        match self {
            Self::Positive | Self::Character | Self::Style | Self::Negative => value.is_string(),
            Self::Seed => value.is_u64(),
            Self::Steps => value.as_u64().is_some_and(|n| u32::try_from(n).is_ok()),
            Self::Cfg => value.is_number(),
            Self::Width | Self::Height => value
                .as_u64()
                .is_some_and(|n| n > 0 && u32::try_from(n).is_ok()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Binding {
    node_id: String,
    input: String,
    class_type: String,
}

type Bindings = BTreeMap<Field, Binding>;

#[derive(Serialize)]
pub struct Candidate {
    #[serde(flatten)]
    binding: Binding,
    title: String,
    current: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowOutput {
    node_id: String,
    title: String,
    fields: BTreeMap<Field, Vec<Candidate>>,
    extras: Vec<Candidate>,
}

pub(super) fn upstream<'a>(
    graph: &'a Graph,
    start: (&'a str, u64),
    condition_branch: bool,
) -> Vec<(&'a str, &'a Value)> {
    let mut seen = HashSet::new();
    let mut pending = vec![start];
    let mut result = Vec::new();
    while let Some((id, slot)) = pending.pop() {
        if !seen.insert((id, condition_branch.then_some(slot))) {
            continue;
        }
        if let Some(node) = graph.get(id) {
            // Krea 2 Turbo deliberately discards the negative text behind this node.
            if condition_branch && node["class_type"] == "ConditioningZeroOut" {
                continue;
            }
            result.push((id, node));
            let inputs = node["inputs"].as_object().unwrap();
            let class = node["class_type"].as_str().unwrap();
            if condition_branch && class == "ControlNetApplyAdvanced" {
                let role = if slot == 0 { "positive" } else { "negative" };
                pending.extend(inputs.get(role).and_then(link));
            } else {
                pending.extend(inputs.iter().filter_map(|(input, value)| {
                    if condition_branch
                        && ((class.starts_with("CLIPTextEncode") && !is_text_input(input))
                            || is_protected_input(class, input.as_str()))
                    {
                        return None;
                    }
                    link(value)
                }));
            }
        }
    }
    result
}

fn link(value: &Value) -> Option<(&str, u64)> {
    let pair = value.as_array()?;
    match pair.as_slice() {
        [node, slot] => Some((node.as_str()?, slot.as_u64()?)),
        _ => None,
    }
}

fn is_text_input(input: &str) -> bool {
    input == "text" || input.starts_with("text_")
}

fn is_protected_input(class: &str, input: &str) -> bool {
    matches!(
        input,
        "ckpt_name"
            | "unet_name"
            | "clip_name"
            | "clip_name1"
            | "clip_name2"
            | "vae_name"
            | "lora_name"
            | "control_net_name"
            | "lllite_name"
            | "model_name"
            | "upscale_model"
            | "filename_prefix"
            | "delimiter"
    ) || (class == "JoinStringMulti" && matches!(input, "inputcount" | "return_list"))
}

pub(super) fn parse_api_workflow(raw: &str) -> Result<Graph, String> {
    let mut document = parse_workflow_json(raw.trim_start_matches('\u{feff}'))?;
    if document
        .get("prompt")
        .is_some_and(|prompt| prompt.is_object() && prompt.get("class_type").is_none())
    {
        document = serde_json::from_value(document.remove("prompt").unwrap())
            .map_err(|e| e.to_string())?;
    }
    if document.get("nodes").is_some_and(Value::is_array) {
        return super::canvas_prompt::convert(&document, None);
    }
    api_graph(&document)?;
    Ok(document)
}

fn title(node: &Value) -> String {
    node["_meta"]["title"]
        .as_str()
        .or_else(|| node["class_type"].as_str())
        .unwrap()
        .to_owned()
}

fn candidate(node_id: &str, node: &Value, input: &str) -> Candidate {
    let value = &node["inputs"][input];
    Candidate {
        binding: Binding {
            node_id: node_id.to_owned(),
            input: input.to_owned(),
            class_type: if super::refinement::standard_sampler(node) {
                "KSampler".to_owned()
            } else {
                node["class_type"].as_str().unwrap().to_owned()
            },
        },
        title: node["inputs"]["lora_name"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| title(node)),
        current: value
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| value.to_string()),
    }
}

fn describe_outputs(graph: &Graph) -> Vec<WorkflowOutput> {
    let protected_nodes: HashSet<&str> = graph
        .values()
        .filter_map(|node| {
            let class = node["class_type"].as_str()?;
            let inputs = node["inputs"].as_object()?;
            Some((class, inputs))
        })
        .flat_map(|(class, inputs)| {
            inputs
                .iter()
                .filter(move |(input, _)| is_protected_input(class, input.as_str()))
                .filter_map(|(_, value)| link(value).map(|(source, _)| source))
        })
        .collect();
    graph
        .iter()
        .filter(|(_, node)| {
            node["class_type"] == "SaveImage" && node["inputs"]["filename_prefix"].is_string()
        })
        .map(|(id, output)| {
            let mut fields: BTreeMap<_, Vec<Candidate>> = Field::ALL
                .into_iter()
                .map(|field| (field, Vec::new()))
                .collect();
            let mut extras = Vec::new();
            let mut add = |field: Field, node_id: &str, node: &Value, input: &str| {
                let value = &node["inputs"][input];
                if !field.accepts(value) {
                    return;
                }
                let candidates = fields.get_mut(&field).unwrap();
                if candidates.iter().all(|candidate| {
                    candidate.binding.node_id != node_id || candidate.binding.input != input
                }) {
                    candidates.push(candidate(node_id, node, input));
                }
            };
            for (node_id, node) in upstream(graph, (id, 0), false) {
                let inputs = node["inputs"].as_object().unwrap();
                let class = node["class_type"].as_str().unwrap();
                let controls: &[&str] = match class {
                    "KSampler" | "BasicScheduler" | "LanPaint_KSampler" => &["denoise"],
                    "ImageScaleBy" | "LatentUpscaleBy" => &["scale_by"],
                    "ImageSharpen" => &["alpha"],
                    "LoraLoader" => &["strength_model", "strength_clip"],
                    "LoraLoaderModelOnly" => &["strength_model"],
                    _ => &[],
                };
                for &input in controls {
                    if inputs.get(input).is_some_and(Value::is_number) {
                        extras.push(candidate(node_id, node, input));
                    }
                }
                if matches!(class, "EmptyLatentImage" | "EmptySD3LatentImage") {
                    add(Field::Width, node_id, node, "width");
                    add(Field::Height, node_id, node, "height");
                }
                if class == "RandomNoise" {
                    add(Field::Seed, node_id, node, "noise_seed");
                }
                let uses_conditioning = inputs.contains_key("steps")
                    || inputs.contains_key("cfg")
                    || matches!(class, "CFGGuider" | "BasicGuider");
                if uses_conditioning {
                    let positive = if class == "BasicGuider" {
                        "conditioning"
                    } else {
                        "positive"
                    };
                    for (role, field) in
                        [(positive, Field::Positive), ("negative", Field::Negative)]
                    {
                        if let Some(source) = inputs.get(role) {
                            add(field, node_id, node, role);
                            if let Some(connection) = link(source) {
                                for (text_id, text_node) in upstream(graph, connection, true) {
                                    if protected_nodes.contains(text_id) {
                                        continue;
                                    }
                                    let text_class = text_node["class_type"].as_str().unwrap();
                                    for input in text_node["inputs"].as_object().unwrap().keys() {
                                        if (text_class.starts_with("CLIPTextEncode")
                                            && is_text_input(input))
                                            || (text_class == "CR Prompt Text" && input == "prompt")
                                            || (matches!(
                                                text_class,
                                                "PrimitiveString" | "PrimitiveStringMultiline"
                                            ) && input == "value")
                                        {
                                            let field =
                                                match (field, text_node["_meta"]["title"].as_str())
                                                {
                                                    (Field::Positive, Some("角色外貌提示词")) => {
                                                        Field::Character
                                                    }
                                                    (Field::Positive, Some("画风与光影提示词")) => {
                                                        Field::Style
                                                    }
                                                    _ => field,
                                                };
                                            add(field, text_id, text_node, input);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if uses_conditioning || class == "BasicScheduler" {
                    for (field, input) in [
                        (Field::Seed, "seed"),
                        (Field::Seed, "noise_seed"),
                        (Field::Steps, "steps"),
                        (Field::Cfg, "cfg"),
                    ] {
                        add(field, node_id, node, input);
                    }
                }
            }
            for candidates in fields.values_mut() {
                candidates.sort_by(|a, b| {
                    (&a.binding.node_id, &a.binding.input)
                        .cmp(&(&b.binding.node_id, &b.binding.input))
                });
            }
            WorkflowOutput {
                node_id: id.clone(),
                title: title(output),
                fields,
                extras,
            }
        })
        .collect()
}

fn validate_bindings(
    graph: &Graph,
    output_id: &str,
    bindings: &Bindings,
) -> Result<WorkflowOutput, String> {
    let output = describe_outputs(graph)
        .into_iter()
        .find(|output| output.node_id == output_id)
        .ok_or_else(|| format!("工作流绑定失效：保存节点 #{output_id} 不可用，请重新确认输出。"))?;
    let mut seen = HashSet::new();
    for (field, binding) in bindings {
        if !output.fields[field]
            .iter()
            .any(|candidate| candidate.binding == *binding)
            && !(*field == Field::Positive
                && [Field::Character, Field::Style]
                    .into_iter()
                    .flat_map(|field| &output.fields[&field])
                    .any(|candidate| candidate.binding == *binding))
        {
            return Err(format!(
                "工作流绑定失效：{}的节点 #{} · {} 不可用，请重新确认。",
                field.label(),
                binding.node_id,
                binding.input
            ));
        }
        if !seen.insert((&binding.node_id, &binding.input)) {
            return Err(format!(
                "节点 #{} · {} 只能绑定一个字段。",
                binding.node_id, binding.input
            ));
        }
    }
    Ok(output)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWorkflow {
    #[serde(skip_serializing_if = "Option::is_none")]
    template: Option<WorkflowTemplate>,
    id: String,
    name: String,
    output_id: String,
    bindings: Bindings,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditableCustomWorkflow {
    pub summary: SavedWorkflow,
    pub workflow_json: String,
    source_canvas_json: Option<String>,
    pub outputs: Vec<WorkflowOutput>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredWorkflow {
    #[serde(flatten)]
    summary: SavedWorkflow,
    graph: Graph,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    canvas: Option<Graph>,
    // Native Bridge snapshots are archival. Never run the offline converter on them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_canvas: Option<Graph>,
}

#[derive(Clone, Deserialize, Serialize)]
struct WorkflowTemplate {
    #[serde(rename = "targetSize", skip_serializing_if = "Option::is_none")]
    target_size: Option<[u32; 2]>,
    composition: Option<super::composition::Composition>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveInput {
    source_canvas_json: Option<String>,
    template: Option<WorkflowTemplate>,
    id: Option<String>,
    name: String,
    workflow_json: String,
    output_id: String,
    bindings: Bindings,
}

fn workflow_path(directory: &Path, id: &str) -> Result<PathBuf, String> {
    let uuid = id
        .strip_prefix("custom:")
        .and_then(|id| Uuid::parse_str(id).ok())
        .ok_or_else(|| "自定义工作流 ID 无效".to_owned())?;
    Ok(directory.join(format!("{uuid}.json")))
}

fn read_workflow(path: &Path) -> Result<StoredWorkflow, String> {
    let bytes =
        fs::read(path).map_err(|e| format!("读取自定义工作流 {} 失败：{e}", path.display()))?;
    serde_json::from_slice(&bytes)
        .map_err(|e| format!("自定义工作流 {} 无法解析：{e}", path.display()))
}

pub(super) async fn read_workflow_for_topology(
    app: &CoreContext,
    id: &str,
) -> Result<(String, Graph, WorkflowSnapshot), String> {
    let path = workflow_path(&app.data_dir.join("workflows"), id)?;
    let StoredWorkflow { summary, graph, .. } =
        tokio::task::spawn_blocking(move || read_workflow(&path))
            .await
            .map_err(|error| error.to_string())??;
    let snapshot = WorkflowSnapshot {
        output_id: summary.output_id,
        bindings: summary.bindings,
        changed_fields: Vec::new(),
    };
    Ok((summary.name, graph, snapshot))
}

fn save_workflow(directory: &Path, mut input: SaveInput) -> Result<SavedWorkflow, String> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err("请输入工作流名称".into());
    }
    let document = parse_workflow_json(input.workflow_json.trim_start_matches('\u{feff}'))?;
    let canvas = document
        .get("nodes")
        .is_some_and(Value::is_array)
        .then_some(document);
    let mut graph = parse_api_workflow(&input.workflow_json)?;
    let from_shot = input.template.is_some() && input.id.is_none();
    if from_shot {
        super::composition::remove(&mut graph);
        if input.output_id.is_empty() {
            let output = if graph.contains_key("ekaki-hires-sampler") {
                let mut first_pass = graph.clone();
                super::workflow::remove_hires_stage(&mut first_pass);
                single_output(&first_pass)?
            } else {
                single_output(&graph)?
            };
            input.output_id = output.node_id;
            for (field, candidates) in output.fields {
                if let [candidate] = candidates.as_slice() {
                    if !input
                        .bindings
                        .values()
                        .any(|binding| *binding == candidate.binding)
                    {
                        input.bindings.insert(field, candidate.binding.clone());
                    }
                }
            }
        }
        if !input.bindings.contains_key(&Field::Positive) {
            return Err("无法确定模板的正向提示词，请在工作流库中手动绑定。".into());
        }
    }
    validate_bindings(&graph, &input.output_id, &input.bindings)?;
    if from_shot {
        for (&field, binding) in &input.bindings {
            match field {
                Field::Positive | Field::Character | Field::Style | Field::Negative => {
                    write_field(&mut graph, binding, field, json!(""));
                }
                Field::Seed => {
                    write_field(&mut graph, binding, field, json!(0));
                }
                _ => {}
            }
        }
    }
    let id = input
        .id
        .clone()
        .unwrap_or_else(|| format!("custom:{}", Uuid::new_v4()));
    let path = workflow_path(directory, &id)?;
    if input.id.is_some() && !path.is_file() {
        return Err("要替换的工作流已不存在，请重新导入。".into());
    }
    let stored = StoredWorkflow {
        source_canvas: input
            .source_canvas_json
            .as_deref()
            .map(parse_workflow_json)
            .transpose()?,
        summary: SavedWorkflow {
            template: input.template,
            id,
            name: name.to_owned(),
            output_id: input.output_id,
            bindings: input.bindings,
        },
        graph,
        canvas,
    };
    let bytes = serde_json::to_vec_pretty(&stored).map_err(|e| e.to_string())?;
    fs::create_dir_all(directory).map_err(|e| format!("创建工作流库失败：{e}"))?;
    let temp = directory.join(format!("{}.tmp", Uuid::new_v4()));
    if let Err(error) = fs::write(&temp, bytes).and_then(|_| fs::rename(&temp, path)) {
        let _ = fs::remove_file(&temp);
        return Err(format!("保存工作流失败：{error}"));
    }
    Ok(stored.summary)
}

pub async fn inspect_custom_workflow(workflow_json: String) -> Result<Vec<WorkflowOutput>, String> {
    let graph = parse_api_workflow(&workflow_json)?;
    let outputs = describe_outputs(&graph);
    if outputs.is_empty() {
        return Err(
            "没有找到可用的 SaveImage 节点，请在 ComfyUI 添加保存图像节点后重新导出。".into(),
        );
    }
    Ok(outputs)
}

pub async fn list_custom_workflows(app: CoreContext) -> Result<Vec<SavedWorkflow>, String> {
    let directory = app.data_dir.join("workflows");
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("读取工作流库失败：{e}")),
    };
    let mut workflows = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| format!("读取工作流库失败：{e}"))?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            workflows.push(read_workflow(&path)?.summary);
        }
    }
    workflows.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
    Ok(workflows)
}

pub(super) struct AgentOutputSummary {
    pub node_id: String,
    pub fields: BTreeMap<String, Vec<Binding>>,
}

pub(super) fn describe_outputs_for_agent(graph: &Graph) -> Vec<AgentOutputSummary> {
    describe_outputs(graph)
        .into_iter()
        .map(|out| AgentOutputSummary {
            node_id: out.node_id,
            fields: out
                .fields
                .into_iter()
                .map(|(k, v)| {
                    let key = serde_json::to_value(k)
                        .ok()
                        .and_then(|val| val.as_str().map(str::to_owned))
                        .unwrap_or_default();
                    (key, v.into_iter().map(|c| c.binding).collect())
                })
                .collect(),
        })
        .collect()
}

pub(super) fn save_workflow_from_agent(
    app: &CoreContext,
    id: Option<String>,
    name: String,
    workflow_json: String,
    output_id: String,
    bindings_value: Value,
) -> Result<SavedWorkflow, String> {
    let bindings: Bindings = serde_json::from_value(bindings_value)
        .map_err(|e| format!("工作流字段绑定格式无效：{e}"))?;
    let directory = app.data_dir.join("workflows");
    save_workflow(
        &directory,
        SaveInput {
            source_canvas_json: None,
            template: None,
            id,
            name,
            workflow_json,
            output_id,
            bindings,
        },
    )
}

pub async fn save_custom_workflow(
    app: CoreContext,
    input: SaveInput,
) -> Result<SavedWorkflow, String> {
    let directory = app.data_dir.join("workflows");
    tokio::task::spawn_blocking(move || save_workflow(&directory, input))
        .await
        .map_err(|error| error.to_string())?
}

fn delete_workflow(directory: &Path, id: &str) -> Result<(), String> {
    fs::remove_file(workflow_path(directory, id)?).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "要删除的自定义工作流已不存在。".into(),
        _ => format!("删除自定义工作流失败：{error}"),
    })
}

pub async fn delete_custom_workflow(app: CoreContext, id: String) -> Result<(), String> {
    let directory = app.data_dir.join("workflows");
    tokio::task::spawn_blocking(move || delete_workflow(&directory, &id))
        .await
        .map_err(|error| error.to_string())?
}

fn read_workflow_for_edit(directory: &Path, id: &str) -> Result<EditableCustomWorkflow, String> {
    let StoredWorkflow {
        summary,
        graph,
        canvas,
        source_canvas,
    } = read_workflow(&workflow_path(directory, id)?)?;
    let outputs = describe_outputs(api_graph(&graph)?);
    let workflow_json = serde_json::to_string(canvas.as_ref().unwrap_or(&graph))
        .map_err(|error| error.to_string())?;
    Ok(EditableCustomWorkflow {
        summary,
        workflow_json,
        source_canvas_json: source_canvas.map(|canvas| Value::Object(canvas).to_string()),
        outputs,
    })
}

pub async fn read_custom_workflow_for_edit(
    app: CoreContext,
    id: String,
) -> Result<EditableCustomWorkflow, String> {
    let directory = app.data_dir.join("workflows");
    tokio::task::spawn_blocking(move || read_workflow_for_edit(&directory, &id))
        .await
        .map_err(|error| error.to_string())?
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSnapshot {
    pub(super) output_id: String,
    bindings: Bindings,
    changed_fields: Vec<Field>,
}

pub async fn prepare_auto_inpaint(
    workflow_json: String,
    binding: Option<WorkflowSnapshot>,
    prefer_builtin: bool,
    replacement: Option<String>,
) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || {
        if let Some(model) = replacement {
            let graph = super::composition::model_graph(&model)?;
            return auto_inpaint(graph, None);
        }
        let graph = parse_workflow_json(&workflow_json)?;
        if prefer_builtin && super::refinement::can_inpaint_builtin(&graph) {
            return Ok(Value::Null);
        }
        auto_inpaint(graph, binding)
    })
    .await
    .map_err(|error| error.to_string())?
}

// Build a transient recipe from the selected output. Keep its model and conditioning,
// but replace the latent path so the original generation and other outputs do not run.
pub(super) fn auto_inpaint(
    mut graph: Graph,
    snapshot: Option<WorkflowSnapshot>,
) -> Result<Value, String> {
    api_graph(&graph)?;
    let output_id = match &snapshot {
        Some(saved) => {
            validate_bindings(&graph, &saved.output_id, &saved.bindings)?;
            saved.output_id.clone()
        }
        None => single_output(&graph)?.node_id,
    };
    let (mut decode_id, mut decode) = linked_to(&graph, &graph[&output_id], "images")?;
    if decode["class_type"] == "ImageFromBatch" {
        (decode_id, decode) = linked_to(&graph, decode, "image")?;
    }
    // A saved LanPaint repair already has its own sampler and blend. Reuse them.
    if decode["class_type"] == "LanPaint_MaskBlend" {
        let saved = snapshot.ok_or("这份 LanPaint 工作流尚未绑定重绘提示词。")?;
        let nodes = upstream(&graph, (&output_id, 0), false);
        let count = |class: &str| {
            nodes
                .iter()
                .filter(|(_, n)| n["class_type"] == class)
                .count()
        };
        if count("LoadImage") != 1 || count("LoadImageMask") != 1 || count("LanPaint_KSampler") != 1
        {
            return Err("无法确定 LanPaint 的原图、蒙版或采样器。".into());
        }
        let keep: HashSet<String> = nodes.into_iter().map(|(id, _)| id.to_owned()).collect();
        graph.retain(|id, _| keep.contains(id));
        let mut recipe = inpaint_recipe(graph, output_id, saved.bindings)?;
        recipe["nativeInpaint"] = json!(true);
        return Ok(recipe);
    }
    if decode["class_type"] == "ImageCompositeMasked" && decode["_meta"]["ekaki_inpaint"] == true {
        (decode_id, decode) = linked_to(&graph, decode, "source")?;
    }
    if decode["_meta"]["ekaki_restore_size"] == true {
        (decode_id, decode) = linked_to(&graph, decode, "image")?;
    }
    if decode["_meta"]["ekaki_scale"] == true {
        (decode_id, decode) = linked_to(&graph, decode, "image")?;
        if decode["class_type"] == "ImageUpscaleWithModel" {
            (decode_id, decode) = linked_to(&graph, decode, "image")?;
        }
    }
    if decode["class_type"] != "VAEDecode" {
        return Err(format!(
            "保存前经过 {}，无法确定重绘位置。",
            decode["class_type"]
        ));
    }
    let (sampler_id, sampler) = linked_to(&graph, decode, "samples")?;
    if !super::refinement::standard_sampler(sampler) {
        return Err("自动重绘需要标准 KSampler 连接 VAE 解码。".into());
    }
    linked_to(&graph, decode, "vae")?;
    for input in ["model", "positive", "negative"] {
        linked_to(&graph, sampler, input)?;
    }
    let vae = decode["inputs"]["vae"].clone();
    let decode_id = decode_id.to_owned();
    let sampler_id = sampler_id.to_owned();
    super::refinement::reset_sampler(graph.get_mut(&sampler_id).unwrap());
    graph.get_mut(&sampler_id).unwrap()["inputs"]["latent_image"] = Value::Null;
    let keep: HashSet<String> = upstream(&graph, (&decode_id, 0), false)
        .into_iter()
        .map(|(id, _)| id.to_owned())
        .collect();
    graph.retain(|id, _| id == &output_id || keep.contains(id));
    if graph.values().any(|node| {
        matches!(
            node["class_type"].as_str(),
            Some("LoadImage" | "LoadImageMask")
        )
    }) {
        return Err("原图的条件分支还依赖其他图片或蒙版，无法确定重绘输入。".into());
    }
    if graph
        .iter()
        .any(|(id, node)| id != &sampler_id && node["inputs"]["denoise"].is_number())
    {
        return Err("多个采样步骤仍然相连，无法单独重绘。".into());
    }
    graph.get_mut(&sampler_id).unwrap()["inputs"]["denoise"] = json!(0.65);
    let mut next = 1;
    let mut add = |class: &str, inputs: Value| {
        while graph.contains_key(&next.to_string()) {
            next += 1;
        }
        let id = next.to_string();
        graph.insert(id.clone(), json!({"class_type":class,"inputs":inputs}));
        id
    };
    let source = add("LoadImage", json!({"image":""}));
    let mask = add("LoadImageMask", json!({"image":"","channel":"red"}));
    let encoded = add("VAEEncode", json!({"pixels":[source,0],"vae":vae}));
    let latent = add(
        "SetLatentNoiseMask",
        json!({"samples":[encoded,0],"mask":[mask,0]}),
    );
    let composite = add(
        "ImageCompositeMasked",
        json!({
            "destination":[source,0], "source":[decode_id,0], "mask":[mask,0],
            "x":0,"y":0,"resize_source":false
        }),
    );
    graph.get_mut(&composite).unwrap()["_meta"] = json!({"ekaki_inpaint":true});
    graph.get_mut(&sampler_id).unwrap()["inputs"]["latent_image"] = json!([latent, 0]);
    graph.get_mut(&output_id).unwrap()["inputs"]["images"] = json!([composite, 0]);
    // A separately loaded second model has its own encoders, outside the first-pass bindings.
    let independent = graph.contains_key("ekaki-mix-base-1");
    let bindings = match snapshot.filter(|_| !independent) {
        Some(mut saved) => {
            saved
                .bindings
                .retain(|_, binding| keep.contains(&binding.node_id));
            saved.bindings
        }
        None => single_output(&graph)?
            .fields
            .into_iter()
            .filter_map(|(field, mut candidates)| {
                (candidates.len() == 1).then(|| (field, candidates.remove(0).binding))
            })
            .collect(),
    };
    inpaint_recipe(graph, output_id, bindings)
}

fn inpaint_recipe(graph: Graph, output_id: String, bindings: Bindings) -> Result<Value, String> {
    if !bindings.contains_key(&Field::Positive) {
        return Err("最后一次采样没有可编辑的正向提示词。".into());
    }
    prepare(
        StoredWorkflow {
            summary: SavedWorkflow {
                template: None,
                id: String::new(),
                name: "原图局部重绘".into(),
                output_id,
                bindings,
            },
            graph,
            canvas: None,
            source_canvas: None,
        },
        BTreeMap::new(),
    )
}

pub(super) fn apply_inpaint_inputs(
    graph: &mut Graph,
    snapshot: &WorkflowSnapshot,
    source: &str,
    mask: &str,
    prompt: &str,
    denoise: Option<f64>,
) -> Result<f64, String> {
    let output = &snapshot.output_id;
    validate_bindings(graph, output, &snapshot.bindings)?;
    let nodes = upstream(graph, (output, 0), false);
    let only = |class: &str, role: &str| {
        let matching: Vec<_> = nodes
            .iter()
            .filter(|(_, node)| node["class_type"] == class)
            .collect();
        match matching.as_slice() {
            [(id, _)] => Ok((*id).to_owned()),
            _ => Err(format!(
                "局部重绘工作流需要一个明确的{role}节点（{class}）。"
            )),
        }
    };
    let image_id = only("LoadImage", "原图")?;
    let mask_id = only("LoadImageMask", "蒙版")?;
    let sampler = nodes
        .iter()
        .find(|(_, node)| node["inputs"]["denoise"].is_number())
        .map(|(id, node)| {
            (
                (*id).to_owned(),
                node["inputs"]["denoise"].as_f64().unwrap(),
            )
        });
    let unconnected_masks: Vec<_> = nodes
        .iter()
        .filter(|(_, node)| {
            node["class_type"] == "SetLatentNoiseMask" && node["inputs"]["mask"].is_null()
        })
        .map(|(id, _)| (*id).to_owned())
        .collect();
    let source_link = json!([image_id, 0]);
    let mask_link = json!([mask_id, 0]);
    let reversed_blends: Vec<_> = nodes
        .iter()
        .filter(|(_, node)| {
            node["class_type"] == "LanPaint_MaskBlend"
                && node["inputs"]["mask"] == mask_link
                && node["inputs"]["image2"] == source_link
        })
        .map(|(id, node)| ((*id).to_owned(), node["inputs"]["image1"].clone()))
        .collect();
    let positive = snapshot
        .bindings
        .get(&Field::Positive)
        .ok_or("此重绘工作流没有绑定正向提示词。")?;
    graph.get_mut(&image_id).unwrap()["inputs"]["image"] = json!(source);
    graph.get_mut(&mask_id).unwrap()["inputs"]["image"] = json!(mask);
    graph.get_mut(&mask_id).unwrap()["inputs"]["channel"] = json!("red");
    for id in unconnected_masks {
        graph.get_mut(&id).unwrap()["inputs"]["mask"] = mask_link.clone();
    }
    for (id, repainted) in reversed_blends {
        // LanPaint uses image2 inside the painted mask and image1 outside it.
        let inputs = &mut graph.get_mut(&id).unwrap()["inputs"];
        inputs["image1"] = source_link.clone();
        inputs["image2"] = repainted;
    }
    write_field(graph, positive, Field::Positive, json!(prompt));
    if let Some(character) = snapshot.bindings.get(&Field::Character) {
        write_field(graph, character, Field::Character, json!(""));
    }
    if let Some((id, default)) = sampler {
        let denoise = denoise.unwrap_or(default);
        graph.get_mut(&id).unwrap()["inputs"]["denoise"] = json!(denoise);
        return Ok(denoise);
    }
    Ok(denoise.unwrap_or(1.0))
}

fn write_field(graph: &mut Graph, binding: &Binding, field: Field, value: Value) -> bool {
    let target = &mut graph.get_mut(&binding.node_id).unwrap()["inputs"][&binding.input];
    if *target == value || (field == Field::Cfg && target.as_f64() == value.as_f64()) {
        return false;
    }
    *target = value;
    true
}

fn prepare(mut stored: StoredWorkflow, changes: BTreeMap<Field, Value>) -> Result<Value, String> {
    let SavedWorkflow {
        template,
        name,
        output_id,
        bindings,
        ..
    } = stored.summary;
    let graph = &mut stored.graph;
    let output = validate_bindings(api_graph(graph)?, &output_id, &bindings)?;
    // A new prompt replaces the entire conditioning text, including unbound fragments.
    // Clean the execution snapshot before the bound values are applied at submission.
    if changes.contains_key(&Field::Positive) {
        for field in [
            Field::Positive,
            Field::Character,
            Field::Style,
            Field::Negative,
        ] {
            for candidate in &output.fields[&field] {
                write_field(graph, &candidate.binding, field, json!(""));
            }
        }
    }
    let workflow_json = serde_json::to_string(graph).map_err(|e| e.to_string())?;
    let mut changed_fields = Vec::new();
    let mut changes = changes;
    let target = template
        .as_ref()
        .and_then(|t| t.target_size)
        .filter(|_| bindings.contains_key(&Field::Width) && bindings.contains_key(&Field::Height));
    if let Some([width, height]) = target {
        changes.entry(Field::Width).or_insert(json!(width));
        changes.entry(Field::Height).or_insert(json!(height));
    }
    for (field, mut value) in changes {
        let binding = bindings
            .get(&field)
            .ok_or_else(|| format!("该工作流未开放{}。", field.label()))?;
        if field == Field::Seed {
            value = value
                .as_str()
                .and_then(|text| text.parse::<u64>().ok())
                .map(Value::from)
                .ok_or_else(|| "Seed 必须是无符号 64 位整数的十进制文本。".to_owned())?;
        }
        if !field.accepts(&value) {
            return Err(format!("{}的值类型不匹配。", field.label()));
        }
        if write_field(graph, binding, field, value) {
            changed_fields.push(field);
        }
    }
    let bound = |field| {
        bindings
            .get(&field)
            .map(|binding| &graph[&binding.node_id]["inputs"][&binding.input])
            .unwrap_or(&Value::Null)
    };
    let nodes = upstream(graph, (&output_id, 0), false);
    let model_names: Vec<_> = nodes
        .iter()
        .filter_map(|(_, node)| {
            let inputs = &node["inputs"];
            inputs["unet_name"]
                .as_str()
                .map(|name| (name, "unet"))
                .or_else(|| {
                    inputs["ckpt_name"]
                        .as_str()
                        .map(|name| (name, "checkpoint"))
                })
        })
        .collect();
    let model = model_names.first().copied();
    let sampler_inputs = |node: &Value| node["inputs"]["sampler_name"].is_string();
    let sampler = nodes
        .iter()
        .find(|(_, node)| node["class_type"] == "KSampler" && sampler_inputs(node))
        .or_else(|| nodes.iter().find(|(_, node)| sampler_inputs(node)))
        .map(|(_, node)| &node["inputs"]);
    let upscale = nodes
        .iter()
        .find(|(_, node)| node["class_type"] == "UltimateSDUpscale")
        .map(|(_, node)| &node["inputs"]);
    let mut loras = Vec::new();
    for (_, node) in nodes.iter().rev() {
        let inputs = node["inputs"].as_object().unwrap();
        if node["class_type"] == "Power Lora Loader (rgthree)" {
            loras.extend(
                inputs
                    .iter()
                    .filter(|(key, value)| key.starts_with("lora_") && value["on"] == true)
                    .filter_map(|(_, value)| {
                        Some(json!({
                            "filename": value["lora"].as_str()?,
                            "weight": value["strength"].as_f64()?,
                            "enabled": true,
                            "clipWeight": value["strengthTwo"].as_f64(),
                            "category": "other",
                        }))
                    }),
            );
        } else if let Some(filename) = inputs.get("lora_name").and_then(Value::as_str) {
            loras.push(json!({
                "filename": filename,
                "weight": inputs.get("strength_model").and_then(Value::as_f64).unwrap_or(1.0),
                "clipWeight": inputs.get("strength_clip").and_then(Value::as_f64),
                "enabled": true,
                "category": "other",
            }));
        }
    }
    let number_from_sampler = |field, name: &str| {
        if bound(field).is_number() {
            bound(field)
        } else {
            sampler
                .and_then(|inputs| inputs.get(name))
                .unwrap_or(&Value::Null)
        }
    };
    let size = nodes.iter().find_map(|(_, node)| {
        let inputs = &node["inputs"];
        Some((inputs["width"].as_u64()?, inputs["height"].as_u64()?))
    });
    Ok(json!({
        "profileLabel": name,
        "dialect": "natural_language",
        "checkpoint": model.map(|(name, _)| name),
        "modelKind": model.map(|(_, kind)| kind),
        "clipName": nodes.iter().find_map(|(_, node)| node["inputs"]["clip_name"].as_str()),
        "vaeName": nodes.iter().find_map(|(_, node)| node["inputs"]["vae_name"].as_str()),
        "sampler": sampler.and_then(|inputs| inputs["sampler_name"].as_str()).unwrap_or(""),
        "scheduler": sampler.and_then(|inputs| inputs["scheduler"].as_str()),
        "finalSize": target.is_some(),
        "width": bound(Field::Width).as_u64().or(size.map(|(width, _)| width)).unwrap_or(0),
        "height": bound(Field::Height).as_u64().or(size.map(|(_, height)| height)).unwrap_or(0),
        "steps": number_from_sampler(Field::Steps, "steps").as_u64().unwrap_or(0),
        "cfg": number_from_sampler(Field::Cfg, "cfg").as_f64().unwrap_or(0.0),
        "seed": number_from_sampler(Field::Seed, "seed").as_u64().unwrap_or(0).to_string(),
        "positive": bound(Field::Positive).as_str().unwrap_or(""),
        "character": bound(Field::Character).as_str(),
        "style": bound(Field::Style).as_str(),
        "negative": bound(Field::Negative).as_str().unwrap_or(""),
        "supportsNegative": bindings.contains_key(&Field::Negative),
        "loraName": "",
        "loraWeight": 0,
        "loras": loras,
        "canEditLoras": model_names.iter().all(|candidate| Some(*candidate) == model) && nodes.iter().any(|(_, node)| node["class_type"] == "Power Lora Loader (rgthree)"),
        "hiresScale": upscale.and_then(|inputs| inputs["upscale_by"].as_f64()),
        "hiresDenoise": upscale.and_then(|inputs| inputs["denoise"].as_f64()),
        "workflowName": name,
        "template": template,
        "workflowJson": workflow_json,
        "customWorkflow": WorkflowSnapshot { output_id, bindings, changed_fields },
    }))
}

pub async fn prepare_custom_workflow(
    app: CoreContext,
    id: String,
    changes: BTreeMap<Field, Value>,
    endpoint: Option<String>,
    source_revision: Option<String>,
    pipeline_mode: Option<super::workflow::PipelineMode>,
    hires_scale: Option<f64>,
    hires_denoise: Option<f64>,
    loras: Option<Vec<CanvasLora>>,
) -> Result<Value, String> {
    let (mut stored, revision) = if id.starts_with("custom:") {
        let stored = read_workflow(&workflow_path(&app.data_dir.join("workflows"), &id)?)?;
        let bytes = serde_json::to_vec(&stored).map_err(|e| e.to_string())?;
        (stored, format!("{:x}", Sha256::digest(bytes)))
    } else {
        let endpoint = super::normalize_endpoint(&endpoint.ok_or("未指定 ComfyUI 地址。")?);
        let raw = read_userdata_workflow(&endpoint, &id).await?;
        let revision = format!("{:x}", Sha256::digest(raw.as_bytes()));
        let document = parse_workflow_json(raw.trim_start_matches('\u{feff}'))?;
        let graph = parse_api_workflow(&raw)?;
        let output = single_output(&graph)?;
        let bindings = output
            .fields
            .into_iter()
            .filter_map(|(field, candidates)| {
                if let [candidate] = candidates.as_slice() {
                    return Some((field, candidate.binding.clone()));
                }
                let preferred = match field {
                    Field::Positive => candidates
                        .iter()
                        .find(|item| item.title == "简单描述提示词"),
                    Field::Seed | Field::Steps | Field::Cfg => candidates
                        .iter()
                        .find(|item| item.binding.class_type == "KSampler")
                        .filter(|_| {
                            candidates
                                .iter()
                                .filter(|item| item.binding.class_type == "KSampler")
                                .count()
                                == 1
                        }),
                    _ => None,
                };
                preferred.map(|item| (field, item.binding.clone()))
            })
            .collect::<Bindings>();
        let output_id = single_output(&graph)?.node_id;
        let canvas = document
            .get("nodes")
            .is_some_and(Value::is_array)
            .then_some(document);
        (
            StoredWorkflow {
                summary: SavedWorkflow {
                    template: None,
                    id: id.clone(),
                    name: id,
                    output_id,
                    bindings,
                },
                graph,
                canvas,
                source_canvas: None,
            },
            revision,
        )
    };
    if source_revision.is_some_and(|previous| previous != revision) {
        return Err("工作流已保存了新版本，请重新读取工作流并生成方案。".into());
    }
    let output_id = &stored.summary.output_id;
    let optional_upscale = stored
        .canvas
        .as_ref()
        .filter(|_| describe_outputs(&stored.graph).len() == 1)
        .and_then(|source| super::canvas_prompt::optional_upscale(source, output_id));
    if let (Some(source), Some(mode), Some(_)) = (&stored.canvas, pipeline_mode, optional_upscale) {
        stored.graph = super::canvas_prompt::convert(
            source,
            Some(mode == super::workflow::PipelineMode::TwoStageHires),
        )?;
    }
    let upscale_defaults = optional_upscale
        .and_then(|node| node["widgets_values"].as_array())
        .map(|widgets| {
            (
                widgets.first().and_then(Value::as_f64),
                widgets.get(7).and_then(Value::as_f64),
            )
        });
    let can_change_pipeline = optional_upscale.is_some();
    let graph = &mut stored.graph;
    if let Some(values) = loras {
        apply_canvas_loras(graph, output_id, values)?;
    }
    if let Some(upscale) = graph
        .values_mut()
        .find(|node| node["class_type"] == "UltimateSDUpscale")
    {
        if let Some(scale) = hires_scale {
            upscale["inputs"]["upscale_by"] = json!(scale);
        }
        if let Some(denoise) = hires_denoise {
            upscale["inputs"]["denoise"] = json!(denoise);
        }
    }
    let pipeline = if graph.contains_key("ekaki-hires-sampler")
        || upstream(graph, (output_id, 0), false)
            .iter()
            .any(|(_, node)| {
                node["class_type"] == "UltimateSDUpscale"
                    || matches!(
                        node["class_type"].as_str(),
                        Some("KSampler" | "KSamplerAdvanced")
                    ) && node["inputs"]["latent_image"]
                        .as_array()
                        .is_some_and(|link| {
                            link.first()
                                .and_then(Value::as_str)
                                .and_then(|id| graph.get(id))
                                .is_some_and(|upstream| {
                                    matches!(
                                        upstream["class_type"].as_str(),
                                        Some("LatentUpscale" | "LatentUpscaleBy")
                                    )
                                })
                        })
            }) {
        "two_stage_hires"
    } else {
        "single_pass"
    };
    let mut recipe = prepare(stored, changes)?;
    if let Some((scale, denoise)) = upscale_defaults {
        if recipe["hiresScale"].is_null() {
            recipe["hiresScale"] = json!(scale);
        }
        if recipe["hiresDenoise"].is_null() {
            recipe["hiresDenoise"] = json!(denoise);
        }
    }
    recipe["pipelineMode"] = json!(pipeline);
    recipe["sourceRevision"] = json!(revision);
    recipe["canChangePipeline"] = json!(can_change_pipeline);
    Ok(recipe)
}

fn single_output(graph: &Graph) -> Result<WorkflowOutput, String> {
    let mut outputs = describe_outputs(graph);
    if outputs.len() != 1 {
        return Err(
            "这份工作流没有唯一的保存输出，请到「底模方言与工作流」导入并选择输出节点。".into(),
        );
    }
    Ok(outputs.remove(0))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasLora {
    filename: String,
    weight: f64,
    enabled: bool,
    clip_weight: Option<f64>,
}

fn apply_canvas_loras(
    graph: &mut Graph,
    output: &str,
    values: Vec<CanvasLora>,
) -> Result<(), String> {
    let loaders: Vec<_> = upstream(graph, (output, 0), false)
        .into_iter()
        .filter(|(_, node)| node["class_type"] == "Power Lora Loader (rgthree)")
        .map(|(id, _)| id.to_owned())
        .collect();
    let Some(last) = loaders.first() else {
        if values.is_empty() {
            return Ok(());
        }
        return Err("该自定义工作流未开放可编辑的 LoRA 组合。".into());
    };
    let mut added = HashSet::new();
    for id in &loaders {
        let inputs = graph.get_mut(id).unwrap()["inputs"]
            .as_object_mut()
            .unwrap();
        for (_, item) in inputs
            .iter_mut()
            .filter(|(key, item)| key.starts_with("lora_") && item.is_object())
        {
            let name = item["lora"].as_str().unwrap_or("");
            let Some(value) = values.iter().find(|value| value.filename == name) else {
                item["on"] = json!(false);
                continue;
            };
            added.insert(value.filename.as_str());
            item["on"] = json!(value.enabled);
            item["strength"] = json!(value.weight);
            if let Some(clip) = value.clip_weight {
                item["strengthTwo"] = json!(clip);
            }
        }
    }
    let inputs = graph.get_mut(last).unwrap()["inputs"]
        .as_object_mut()
        .unwrap();
    for value in values
        .iter()
        .filter(|value| !added.contains(value.filename.as_str()))
    {
        let index = (0..)
            .find(|index| !inputs.contains_key(&format!("lora_ekaki_{index:03}")))
            .unwrap();
        inputs.insert(format!("lora_ekaki_{index:03}"), json!({
            "on": value.enabled, "lora": value.filename, "strength": value.weight, "strengthTwo": value.clip_weight,
        }));
    }
    Ok(())
}

pub(super) fn build_snapshot(
    request: &Txt2ImgRequest,
    snapshot: &WorkflowSnapshot,
) -> Result<(Value, WorkflowSnapshot), String> {
    let raw = request
        .workflow_json
        .as_deref()
        .ok_or_else(|| "自定义工作流缺少图谱快照".to_owned())?;
    let mut graph = parse_workflow_json(raw)?;
    super::composition::remove(&mut graph);
    validate_bindings(api_graph(&graph)?, &snapshot.output_id, &snapshot.bindings)?;
    if let Some(loras) = &request.loras {
        apply_canvas_loras(
            &mut graph,
            &snapshot.output_id,
            loras
                .iter()
                .map(|lora| CanvasLora {
                    filename: lora.filename.clone(),
                    weight: lora.weight,
                    enabled: lora.enabled,
                    clip_weight: lora.clip_weight,
                })
                .collect(),
        )?;
    }
    let mut snapshot = snapshot.clone();
    snapshot.changed_fields.clear();
    if !snapshot.bindings.contains_key(&Field::Character)
        && snapshot
            .bindings
            .get(&Field::Positive)
            .is_some_and(|binding| {
                graph[&binding.node_id]["inputs"][&binding.input] != json!(request.positive)
            })
    {
        let output = describe_outputs(&graph)
            .into_iter()
            .find(|output| output.node_id == snapshot.output_id)
            .unwrap();
        if let [candidate] = output.fields[&Field::Character].as_slice() {
            write_field(&mut graph, &candidate.binding, Field::Character, json!(""));
            snapshot
                .bindings
                .insert(Field::Character, candidate.binding.clone());
            snapshot.changed_fields.push(Field::Character);
        }
    }
    // Only the output image/latent chain changes the sampling size. Reference images are independent.
    let mut workflow_scale = 1.0;
    if request.final_size {
        let mut id = snapshot.output_id.as_str();
        for _ in 0..graph.len() {
            let Some(node) = graph.get(id) else { break };
            let inputs = &node["inputs"];
            let scale = match node["class_type"].as_str() {
                Some("UltimateSDUpscale") => inputs["upscale_by"].as_f64(),
                Some("ImageScaleBy" | "LatentUpscaleBy") => inputs["scale_by"].as_f64(),
                _ => node["_meta"]["ekaki_scale_factor"].as_f64(),
            };
            workflow_scale *= scale.unwrap_or(1.0);
            let Some((source, _)) = ["images", "image", "samples", "latent_image", "pixels"]
                .iter()
                .find_map(|key| link(&inputs[*key]))
            else {
                break;
            };
            id = source;
        }
    }
    for (&field, binding) in &snapshot.bindings {
        let value = match field {
            Field::Positive => json!(request.positive),
            Field::Character => match &request.character_prompt {
                Some(value) => json!(value),
                None => continue,
            },
            Field::Style => match &request.style_prompt {
                Some(value) => json!(value),
                None => continue,
            },
            Field::Negative => json!(request.negative),
            Field::Seed => json!(request.seed),
            Field::Steps => json!(request.steps),
            Field::Cfg => json!(request.cfg),
            Field::Width => json!(request.first_pass(request.width, workflow_scale)),
            Field::Height => json!(request.first_pass(request.height, workflow_scale)),
        };
        if write_field(&mut graph, binding, field, value) {
            snapshot.changed_fields.push(field);
        }
    }
    super::workflow::refresh_quick_hires(&mut graph, request);
    graph.get_mut(&snapshot.output_id).unwrap()["inputs"]["filename_prefix"] = json!(format!(
        "ekaki/{}/shot",
        sanitize_project_slug(&request.project_slug)
    ));
    Ok((Value::Object(graph), snapshot))
}

pub(super) fn prepare_single_image(
    prompt: &mut Value,
    output_id: Option<&str>,
) -> Result<String, String> {
    let graph = prompt.as_object_mut().expect("API workflow object");
    let output_id = match output_id {
        Some(id) => id.to_owned(),
        None => {
            let mut outputs = graph
                .iter()
                .filter(|(_, node)| node["class_type"] == "SaveImage");
            let (id, _) = outputs.next().ok_or("每日一抽需要一个保存图片节点。")?;
            if outputs.next().is_some() {
                return Err("每日一抽只用一个保存图片节点，请在自定义工作流中选择输出。".into());
            }
            id.clone()
        }
    };
    let batch_nodes: Vec<_> = upstream(graph, (&output_id, 0), false)
        .into_iter()
        .filter(|(_, node)| node["inputs"]["batch_size"].is_u64())
        .map(|(id, _)| id.to_owned())
        .collect();
    for id in batch_nodes {
        graph.get_mut(&id).unwrap()["inputs"]["batch_size"] = json!(1);
    }
    let images = &graph[&output_id]["inputs"]["images"];
    if link(images).is_none() {
        return Err("每日一抽需要保存图片节点连接到图像输出。".into());
    }
    let slice_id = (1..)
        .map(|index| index.to_string())
        .find(|id| !graph.contains_key(id))
        .expect("unused node ID");
    graph.insert(
        slice_id.clone(),
        json!({
            "class_type": "ImageFromBatch",
            "inputs": { "image": images, "batch_index": 0, "length": 1 },
        }),
    );
    graph.get_mut(&output_id).unwrap()["inputs"]["images"] = json!([slice_id, 0]);
    Ok(output_id)
}

pub(super) async fn preflight(
    client: &reqwest::Client,
    endpoint: &str,
    prompt: &Value,
    output_id: &str,
) -> Result<(), String> {
    const ASSET_FIELDS: [&str; 12] = [
        "ckpt_name",
        "unet_name",
        "clip_name",
        "clip_name1",
        "clip_name2",
        "vae_name",
        "lora_name",
        "control_net_name",
        "lllite_name",
        "model_name",
        "upscale_model",
        "image",
    ];
    let mut definitions = BTreeMap::new();
    for (id, node) in upstream(prompt.as_object().unwrap(), (output_id, 0), false) {
        let class = node["class_type"].as_str().unwrap();
        if !definitions.contains_key(class) {
            let definition = fetch_node_info(client, endpoint, class)
                .await?
                .ok_or_else(|| format!("节点 #{id}（{class}）未安装，请在 ComfyUI 安装后重试。"))?;
            definitions.insert(class, definition);
        }
        let definition = &definitions[class]["input"];
        for input in ASSET_FIELDS {
            let Some(selected) = node["inputs"][input].as_str() else {
                continue;
            };
            // ComfyUI lists only top-level input files, not Ekaki's uploaded subfolder.
            if input == "image" && selected.starts_with("ekaki-refinement/") {
                continue;
            }
            let spec = definition["required"]
                .get(input)
                .or_else(|| definition["optional"].get(input));
            if let Some(spec) = spec {
                if (spec[0].is_array() || spec[0] == "COMBO")
                    && !extract_combo_options(spec)
                        .iter()
                        .any(|name| name == selected)
                {
                    return Err(format!("节点 #{id}（{class}）缺少 {input} 文件「{selected}」，请在当前 ComfyUI 中补齐后重试。"));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANIMA: &str = include_str!("../../../../workflows/anima_txt2img.json");

    fn anima() -> Graph {
        parse_workflow_json(ANIMA).unwrap()
    }

    fn default_bindings(graph: &Graph) -> Bindings {
        describe_outputs(graph)
            .remove(0)
            .fields
            .into_iter()
            .filter_map(|(field, mut candidates)| {
                (candidates.len() == 1).then(|| (field, candidates.remove(0).binding))
            })
            .collect()
    }

    #[test]
    fn automatic_inpaint_preserves_checkpoint_and_supports_repeated_edits() {
        let raw = include_str!("../../../../workflows/txt2img_basic.json");
        let original = parse_workflow_json(raw).unwrap();
        let mut recipe = auto_inpaint(original.clone(), None).unwrap();
        for _ in 0..2 {
            let mut graph = parse_workflow_json(recipe["workflowJson"].as_str().unwrap()).unwrap();
            let binding: WorkflowSnapshot =
                serde_json::from_value(recipe["customWorkflow"].clone()).unwrap();
            assert!(!binding.bindings.contains_key(&Field::Width));
            let amount = apply_inpaint_inputs(
                &mut graph,
                &binding,
                "photo.png",
                "area.png",
                "hands",
                Some(0.55),
            )
            .unwrap();
            assert_eq!(amount, 0.55);
            assert_eq!(graph["1"], original["1"]);
            assert_eq!(graph["2"]["inputs"]["text"], "hands");
            assert_eq!(graph["5"]["inputs"]["denoise"], 0.55);
            let (_, composite) = linked_to(&graph, &graph["7"], "images").unwrap();
            assert_eq!(composite["class_type"], "ImageCompositeMasked");
            let (_, source) = linked_to(&graph, composite, "destination").unwrap();
            assert_eq!(source["inputs"]["image"], "photo.png");
            let (_, latent) = linked_to(&graph, &graph["5"], "latent_image").unwrap();
            assert_eq!(latent["inputs"]["mask"], composite["inputs"]["mask"]);
            let (_, mask) = linked_to(&graph, latent, "mask").unwrap();
            assert_eq!(mask["inputs"], json!({"image":"area.png","channel":"red"}));
            let (_, encoded) = linked_to(&graph, latent, "samples").unwrap();
            assert_eq!(encoded["inputs"]["vae"], json!(["1", 2]));
            assert_eq!(
                graph
                    .values()
                    .filter(|n| n["class_type"] == "ImageCompositeMasked")
                    .count(),
                1
            );
            recipe = auto_inpaint(graph, Some(binding)).unwrap();
        }
        assert_eq!(original, parse_workflow_json(raw).unwrap());
    }

    #[test]
    fn automatic_inpaint_follows_selected_output_and_keeps_loras() {
        let mut graph = anima();
        graph.insert("lora".into(), json!({"class_type":"LoraLoader","inputs":{
            "model":["1",0],"clip":["2",0],"lora_name":"sample.safetensors","strength_model":0.7,"strength_clip":0.6
        }}));
        graph.get_mut("7").unwrap()["inputs"]["model"] = json!(["lora", 0]);
        graph.get_mut("4").unwrap()["inputs"]["clip"] = json!(["lora", 1]);
        let mut last = graph["7"].clone();
        last["inputs"]["latent_image"] = json!(["7", 0]);
        graph.insert("last".into(), last);
        graph.get_mut("8").unwrap()["inputs"]["samples"] = json!(["last", 0]);
        graph.insert(
            "batch".into(),
            json!({"class_type":"ImageFromBatch","inputs":{"image":["8",0]}}),
        );
        graph.get_mut("9").unwrap()["inputs"]["images"] = json!(["batch", 0]);
        let binding = WorkflowSnapshot {
            output_id: "9".into(),
            bindings: default_bindings(&graph),
            changed_fields: vec![],
        };
        graph.insert("other".into(), graph["9"].clone());
        assert!(auto_inpaint(graph.clone(), None).is_err());
        graph.get_mut("2").unwrap()["inputs"]["clip_name"] =
            json!("custom/qwen_3_06b_base.safetensors");
        graph.get_mut("3").unwrap()["inputs"]["vae_name"] =
            json!("custom/qwen_image_vae.safetensors");
        let recipe = auto_inpaint(graph.clone(), Some(binding)).unwrap();
        assert_eq!(recipe["clipName"], graph["2"]["inputs"]["clip_name"]);
        assert_eq!(recipe["vaeName"], graph["3"]["inputs"]["vae_name"]);
        let result = parse_workflow_json(recipe["workflowJson"].as_str().unwrap()).unwrap();
        for id in ["1", "2", "3", "4", "5", "lora", "8"] {
            assert_eq!(result[id], graph[id]);
        }
        assert!(!result.contains_key("other"));
        assert!(!result
            .values()
            .any(|n| n["class_type"] == "EmptyLatentImage"));
        assert_eq!(result["last"]["inputs"]["model"], json!(["lora", 0]));
        assert_eq!(
            result
                .values()
                .filter(|n| n["class_type"] == "KSampler")
                .count(),
            1
        );
    }

    #[test]
    fn automatic_inpaint_rejects_ambiguous_or_uneditable_branches() {
        let mut graph = anima();
        graph.get_mut("7").unwrap()["class_type"] = json!("KSamplerAdvanced");
        assert!(auto_inpaint(graph, None).unwrap_err().contains("KSampler"));
        let snapshot = WorkflowSnapshot {
            output_id: "9".into(),
            bindings: Bindings::new(),
            changed_fields: vec![],
        };
        assert!(auto_inpaint(anima(), Some(snapshot))
            .unwrap_err()
            .contains("正向提示词"));
        let mut graph = anima();
        graph.get_mut("8").unwrap()["class_type"] = json!("FaceDetailer");
        assert!(auto_inpaint(graph, None)
            .unwrap_err()
            .contains("FaceDetailer"));
    }

    #[test]
    fn automatic_inpaint_reuses_a_saved_lanpaint_branch() {
        let mut graph = anima();
        graph.insert(
            "21".into(),
            json!({"class_type":"LoadImage","inputs":{"image":"old.png"}}),
        );
        graph.insert(
            "22".into(),
            json!({"class_type":"LoadImageMask","inputs":{"image":"mask.png","channel":"red"}}),
        );
        graph.insert("23".into(), json!({"class_type":"LanPaint_MaskBlend","inputs":{"image1":["8",0],"image2":["21",0],"mask":["22",0]}}));
        graph.get_mut("9").unwrap()["inputs"]["images"] = json!(["23", 0]);
        graph.get_mut("7").unwrap()["class_type"] = json!("LanPaint_KSampler");
        graph.get_mut("6").unwrap()["class_type"] = json!("SetLatentNoiseMask");
        let saved = WorkflowSnapshot {
            output_id: "9".into(),
            bindings: default_bindings(&graph),
            changed_fields: vec![],
        };
        let recipe = auto_inpaint(graph, Some(saved)).unwrap();
        let mut graph = parse_workflow_json(recipe["workflowJson"].as_str().unwrap()).unwrap();
        let binding = serde_json::from_value(recipe["customWorkflow"].clone()).unwrap();
        apply_inpaint_inputs(
            &mut graph,
            &binding,
            "source.png",
            "new-mask.png",
            "hands",
            Some(0.55),
        )
        .unwrap();
        assert_eq!(graph["7"]["class_type"], "LanPaint_KSampler");
        assert_eq!(graph["6"]["inputs"]["mask"], json!(["22", 0]));
        assert_eq!(graph["23"]["inputs"]["image1"], json!(["21", 0]));
        assert_eq!(graph["22"]["inputs"]["image"], "new-mask.png");
    }

    #[test]
    fn lanpaint_keeps_the_source_outside_the_painted_mask() {
        let mut graph = anima();
        graph.insert(
            "21".into(),
            json!({"class_type":"LoadImage", "inputs":{"image":"old.png"}}),
        );
        graph.insert("22".into(), json!({"class_type":"LoadImageMask", "inputs":{"image":"old-mask.png","channel":"red"}}));
        graph.insert("23".into(), json!({"class_type":"LanPaint_MaskBlend", "inputs":{"image1":["8",0],"image2":["21",0],"mask":["22",0],"blend_overlap":1}}));
        graph.get_mut("9").unwrap()["inputs"]["images"] = json!(["23", 0]);
        let snapshot = WorkflowSnapshot {
            output_id: "9".into(),
            bindings: default_bindings(&graph),
            changed_fields: Vec::new(),
        };
        for _ in 0..2 {
            apply_inpaint_inputs(
                &mut graph,
                &snapshot,
                "source.png",
                "mask.png",
                "redraw",
                None,
            )
            .unwrap();
            assert_eq!(graph["23"]["inputs"]["image1"], json!(["21", 0]));
            assert_eq!(graph["23"]["inputs"]["image2"], json!(["8", 0]));
        }
    }

    #[test]
    fn fresh_prompt_replaces_all_prompt_branches_but_inpaint_preserves_style() {
        let mut graph = anima();
        for (id, title, prompt) in [
            ("351", "简单描述提示词", "original scene"),
            ("352", "角色外貌提示词", "Furina"),
            ("353", "画风与光影提示词", "rim light"),
            ("354", "质量(不动)", "quality"),
        ] {
            graph.insert(id.into(), json!({"class_type":"CR Prompt Text", "_meta":{"title":title}, "inputs":{"prompt":prompt}}));
        }
        graph.insert("355".into(), json!({"class_type":"JoinStringMulti", "inputs":{"string_1":["351",0],"string_2":["352",0],"string_3":["353",0],"string_4":["354",0]}}));
        graph.get_mut("4").unwrap()["inputs"]["text"] = json!(["355", 0]);
        let mut bindings = default_bindings(&graph);
        bindings.insert(
            Field::Positive,
            Binding {
                node_id: "351".into(),
                input: "prompt".into(),
                class_type: "CR Prompt Text".into(),
            },
        );
        let repair = auto_inpaint(
            graph.clone(),
            Some(WorkflowSnapshot {
                output_id: "9".into(),
                bindings: bindings.clone(),
                changed_fields: vec![],
            }),
        )
        .unwrap();
        let mut local = parse_workflow_json(repair["workflowJson"].as_str().unwrap()).unwrap();
        let binding = serde_json::from_value(repair["customWorkflow"].clone()).unwrap();
        apply_inpaint_inputs(&mut local, &binding, "a.png", "b.png", "wood", None).unwrap();
        assert_eq!(local["351"]["inputs"]["prompt"], "wood");
        assert_eq!(local["352"]["inputs"]["prompt"], "");
        assert_eq!(local["353"]["inputs"]["prompt"], "rim light");
        assert_eq!(local["354"]["inputs"]["prompt"], "quality");
        graph.get_mut("5").unwrap()["inputs"]["text"] = json!("old negative");
        graph.insert(
            "356".into(),
            json!({"class_type":"CR Prompt Text", "inputs":{"prompt":"unused"}}),
        );
        let stored = || StoredWorkflow {
            summary: SavedWorkflow {
                template: None,
                id: "test".into(),
                name: "test".into(),
                output_id: "9".into(),
                bindings: bindings.clone(),
            },
            graph: graph.clone(),
            canvas: None,
            source_canvas: None,
        };
        let replay = prepare(stored(), BTreeMap::from([(Field::Steps, json!(12))])).unwrap();
        assert_eq!(replay["positive"], "original scene");
        assert_eq!(replay["style"], "rim light");
        assert_eq!(replay["negative"], "old negative");
        assert_eq!(
            parse_workflow_json(replay["workflowJson"].as_str().unwrap()).unwrap(),
            graph
        );
        let recipe = prepare(
            stored(),
            BTreeMap::from([(Field::Positive, json!("Kazuha"))]),
        )
        .unwrap();
        assert_eq!(recipe["negative"], "");
        assert_eq!(recipe["style"], "");
        let snapshot = serde_json::from_value(recipe["customWorkflow"].clone()).unwrap();
        let request: Txt2ImgRequest = serde_json::from_value(json!({
            "endpoint":"http://127.0.0.1:8188","shot_id":"test","project_slug":"test","checkpoint":"anima","positive":"Kazuha","character_prompt":recipe["character"],"style_prompt":recipe["style"],"negative":"","width":512,"height":512,"steps":8,"cfg":1,"sampler":"euler","scheduler":"simple","seed":1,"workflow_json":recipe["workflowJson"]
        })).unwrap();
        let (graph, _) = build_snapshot(&request, &snapshot).unwrap();
        assert_eq!(graph["351"]["inputs"]["prompt"], "Kazuha");
        assert_eq!(graph["352"]["inputs"]["prompt"], "");
        assert_eq!(graph["353"]["inputs"]["prompt"], "");
        assert_eq!(graph["354"]["inputs"]["prompt"], "");
        assert_eq!(graph["356"]["inputs"]["prompt"], "unused");
        assert_eq!(graph["5"]["inputs"]["text"], "");
        let explicit = prepare(
            stored(),
            BTreeMap::from([
                (Field::Positive, json!("wide shot")),
                (Field::Character, json!("Raiden Ei")),
                (Field::Style, json!("morning light")),
                (Field::Negative, json!("watermark")),
            ]),
        )
        .unwrap();
        assert_eq!(explicit["positive"], "wide shot");
        assert_eq!(explicit["character"], "Raiden Ei");
        assert_eq!(explicit["style"], "morning light");
        assert_eq!(explicit["negative"], "watermark");
    }

    #[test]
    fn fresh_prompt_preserves_separators_paths_loras_and_unselected_outputs() {
        let mut graph = anima();
        graph.insert(
            "351".into(),
            json!({"class_type":"CR Prompt Text", "_meta":{"title":"简单描述提示词"}, "inputs":{"prompt":"old scene"}}),
        );
        graph.insert(
            "352".into(),
            json!({"class_type":"CR Prompt Text", "_meta":{"title":"质量词"}, "inputs":{"prompt":"masterpiece"}}),
        );
        graph.insert(
            "sep".into(),
            json!({"class_type":"PrimitiveString", "inputs":{"value":", "}}),
        );
        graph.insert(
            "sep2".into(),
            json!({"class_type":"CR Prompt Text", "inputs":{"prompt":" | "}}),
        );
        graph.insert(
            "count".into(),
            json!({"class_type":"PrimitiveString", "inputs":{"value":"3"}}),
        );
        graph.insert(
            "model_path".into(),
            json!({"class_type":"PrimitiveString", "inputs":{"value":"custom/anima.safetensors"}}),
        );
        graph.insert(
            "prefix".into(),
            json!({"class_type":"PrimitiveString", "inputs":{"value":"keep/prefix"}}),
        );
        graph.insert(
            "neg".into(),
            json!({"class_type":"CR Prompt Text", "inputs":{"prompt":"old negative"}}),
        );
        graph.insert(
            "lora".into(),
            json!({"class_type":"LoraLoaderModelOnly", "inputs":{"model":["1",0],"lora_name":"style.safetensors","strength_model":0.7}}),
        );
        graph.insert(
            "355".into(),
            json!({"class_type":"JoinStringMulti", "inputs":{
                "inputcount":["count",0],
                "delimiter":["sep",0],
                "string_1":["351",0],
                "string_2":["352",0],
                "string_3":["model_path",0]
            }}),
        );
        graph.insert(
            "356".into(),
            json!({"class_type":"StringConcatenate", "inputs":{
                "string_a":["355",0],
                "string_b":"tail",
                "delimiter":["sep2",0]
            }}),
        );
        graph.get_mut("1").unwrap()["inputs"]["unet_name"] = json!(["model_path", 0]);
        graph.get_mut("7").unwrap()["inputs"]["model"] = json!(["lora", 0]);
        graph.get_mut("4").unwrap()["inputs"]["text"] = json!(["356", 0]);
        graph.get_mut("5").unwrap()["inputs"]["text"] = json!(["neg", 0]);
        graph.insert(
            "other_pos".into(),
            json!({"class_type":"CLIPTextEncode", "inputs":{"text":"unselected branch","clip":["2",0]}}),
        );
        let mut other_sampler = graph["7"].clone();
        other_sampler["inputs"]["positive"] = json!(["other_pos", 0]);
        graph.insert("other_sampler".into(), other_sampler);
        let mut other_decode = graph["8"].clone();
        other_decode["inputs"]["samples"] = json!(["other_sampler", 0]);
        graph.insert("other_decode".into(), other_decode);
        let mut other_save = graph["9"].clone();
        other_save["inputs"]["images"] = json!(["other_decode", 0]);
        other_save["inputs"]["filename_prefix"] = json!("other/shot");
        graph.insert("other_save".into(), other_save);
        let mut protected_save = graph["9"].clone();
        protected_save["inputs"]["filename_prefix"] = json!(["prefix", 0]);
        graph.insert("protected_save".into(), protected_save);

        let outputs = describe_outputs(&graph);
        let selected = outputs.iter().find(|output| output.node_id == "9").unwrap();
        let positive_ids: HashSet<&str> = selected.fields[&Field::Positive]
            .iter()
            .map(|candidate| candidate.binding.node_id.as_str())
            .collect();
        let negative_ids: HashSet<&str> = selected.fields[&Field::Negative]
            .iter()
            .map(|candidate| candidate.binding.node_id.as_str())
            .collect();
        assert_eq!(positive_ids, HashSet::from(["351", "352"]));
        assert_eq!(negative_ids, HashSet::from(["neg"]));

        let mut bad_bindings = Bindings::new();
        bad_bindings.insert(
            Field::Positive,
            Binding {
                node_id: "sep".into(),
                input: "value".into(),
                class_type: "PrimitiveString".into(),
            },
        );
        assert!(validate_bindings(&graph, "9", &bad_bindings)
            .err()
            .unwrap()
            .contains("#sep"));

        let mut bindings = default_bindings(&graph);
        bindings.insert(
            Field::Positive,
            Binding {
                node_id: "351".into(),
                input: "prompt".into(),
                class_type: "CR Prompt Text".into(),
            },
        );
        bindings.insert(
            Field::Negative,
            Binding {
                node_id: "neg".into(),
                input: "prompt".into(),
                class_type: "CR Prompt Text".into(),
            },
        );
        bindings.insert(
            Field::Steps,
            Binding {
                node_id: "7".into(),
                input: "steps".into(),
                class_type: "KSampler".into(),
            },
        );
        bindings.insert(
            Field::Seed,
            Binding {
                node_id: "7".into(),
                input: "seed".into(),
                class_type: "KSampler".into(),
            },
        );
        bindings.insert(
            Field::Cfg,
            Binding {
                node_id: "7".into(),
                input: "cfg".into(),
                class_type: "KSampler".into(),
            },
        );
        let stored = || StoredWorkflow {
            summary: SavedWorkflow {
                template: None,
                id: "test".into(),
                name: "test".into(),
                output_id: "9".into(),
                bindings: bindings.clone(),
            },
            graph: graph.clone(),
            canvas: None,
            source_canvas: None,
        };

        let replay = prepare(stored(), BTreeMap::from([(Field::Steps, json!(12))])).unwrap();
        assert_eq!(
            parse_workflow_json(replay["workflowJson"].as_str().unwrap()).unwrap(),
            graph
        );

        let recipe = prepare(
            stored(),
            BTreeMap::from([(Field::Positive, json!("new chat scene"))]),
        )
        .unwrap();
        let cleared = parse_workflow_json(recipe["workflowJson"].as_str().unwrap()).unwrap();
        assert_eq!(cleared["prefix"]["inputs"]["value"], "keep/prefix");
        let snapshot: WorkflowSnapshot =
            serde_json::from_value(recipe["customWorkflow"].clone()).unwrap();
        let request: Txt2ImgRequest = serde_json::from_value(json!({
            "endpoint":"http://127.0.0.1:8188","shot_id":"test","project_slug":"test","checkpoint":"anima","positive":"new chat scene","character_prompt":recipe["character"],"style_prompt":recipe["style"],"negative":"","width":512,"height":512,"steps":8,"cfg":1,"sampler":"euler","scheduler":"simple","seed":1,"workflow_json":recipe["workflowJson"]
        })).unwrap();
        let (rebuilt, _) = build_snapshot(&request, &snapshot).unwrap();
        assert_eq!(rebuilt["351"]["inputs"]["prompt"], "new chat scene");
        assert_eq!(rebuilt["352"]["inputs"]["prompt"], "");
        assert_eq!(rebuilt["neg"]["inputs"]["prompt"], "");
        assert_eq!(rebuilt["sep"]["inputs"]["value"], ", ");
        assert_eq!(rebuilt["sep2"]["inputs"]["prompt"], " | ");
        assert_eq!(rebuilt["count"]["inputs"]["value"], "3");
        assert_eq!(
            rebuilt["model_path"]["inputs"]["value"],
            "custom/anima.safetensors"
        );
        assert_eq!(rebuilt["prefix"]["inputs"]["value"], "keep/prefix");
        assert_eq!(
            rebuilt["protected_save"]["inputs"]["filename_prefix"],
            json!(["prefix", 0])
        );
        assert_eq!(rebuilt["other_pos"]["inputs"]["text"], "unselected branch");
        assert_eq!(rebuilt["lora"]["inputs"]["lora_name"], "style.safetensors");
        assert_eq!(rebuilt["lora"]["inputs"]["strength_model"], 0.7);
    }

    #[test]
    fn custom_scale_preserves_target_and_reuses_one_output_resize() {
        let mut graph = anima();
        let snapshot = WorkflowSnapshot {
            output_id: "9".into(),
            bindings: default_bindings(&graph),
            changed_fields: vec![],
        };
        graph.insert(
            "up".into(),
            json!({"class_type":"UltimateSDUpscale",
            "inputs":{"image":["8",0],"upscale_by":1.5,"reference":["ref",0]}}),
        );
        graph.insert(
            "ref".into(),
            json!({"class_type":"ImageScaleBy","inputs":{"scale_by":2.0}}),
        );
        graph.get_mut("9").unwrap()["inputs"]["images"] = json!(["up", 0]);
        let mut req: Txt2ImgRequest = serde_json::from_value(json!({
            "endpoint":"localhost","shot_id":"test","project_slug":"test","checkpoint":"anima",
            "positive":"sky","negative":"","width":2560,"height":1440,"steps":20,"cfg":4,
            "sampler":"euler","scheduler":"simple","seed":123, "final_size":true,
            "workflow_json":serde_json::to_string(&graph).unwrap(),"custom_workflow":snapshot
        }))
        .unwrap();
        for _ in 0..2 {
            let (mut graph, _) = build_snapshot(&req, &snapshot).unwrap();
            super::super::workflow::finish_size(&mut graph, &req).unwrap();
            assert_eq!(graph["6"]["inputs"]["width"], 1704);
            assert_eq!(
                graph["ekaki-final-size"]["inputs"]["image"],
                json!(["up", 0])
            );
            assert_eq!(
                super::super::workflow::output_dimensions(&graph),
                Some((2560, 1440))
            );
            req.workflow_json = Some(graph.to_string());
        }
    }

    #[test]
    fn saves_a_reusable_template_without_bound_prompts_or_seed() {
        let directory = std::env::temp_dir().join(format!("ekaki-template-{}", Uuid::new_v4()));
        let mut graph: Value = serde_json::from_str(ANIMA).unwrap();
        graph["4"]["inputs"]["text"] = json!("old prompt");
        let mut req: Txt2ImgRequest = serde_json::from_value(json!({
            "endpoint":"localhost", "shot_id":"test", "project_slug":"test", "checkpoint":"anima-base-v1.0.safetensors",
            "positive":"old prompt","negative":"","width":512,"height":704,"steps":20,"cfg":4,
            "sampler":"euler","scheduler":"simple","seed":123
        })).unwrap();
        let plan = serde_json::from_value(json!({
            "upscaleLast": false, "second":{"denoise":0.36,"model":"unet::krea2_turbo_fp8_scaled.safetensors"}
        })).unwrap();
        req.width = 1366;
        req.height = 769;
        req.final_size = true;
        super::super::composition::append(&mut graph, &req, &plan).unwrap();
        super::super::workflow::finish_size(&mut graph, &req).unwrap();
        prepare_single_image(&mut graph, None).unwrap();
        let saved = save_workflow(
            &directory,
            SaveInput {
                source_canvas_json: None,
                template: Some(WorkflowTemplate {
                    target_size: Some([1366, 769]),
                    composition: Some(plan.clone()),
                }),
                id: None,
                name: "同尺寸二采".into(),
                workflow_json: serde_json::to_string(&graph).unwrap(),
                output_id: String::new(),
                bindings: Bindings::new(),
            },
        )
        .unwrap();
        let stored = read_workflow(&workflow_path(&directory, &saved.id).unwrap()).unwrap();
        assert_eq!(stored.graph["4"]["inputs"]["text"], "");
        assert_eq!(stored.graph["7"]["inputs"]["seed"], 0);
        let recipe = prepare(
            stored,
            BTreeMap::from([(Field::Positive, json!("new prompt"))]),
        )
        .unwrap();
        assert_eq!(recipe["template"]["composition"]["second"]["denoise"], 0.36);
        assert_eq!(recipe["positive"], "new prompt");
        assert_eq!(recipe["finalSize"], true);
        assert_eq!(recipe["width"], 1366);
        assert_eq!(recipe["height"], 769);
        assert_eq!(graph["4"]["inputs"]["text"], "old prompt");
        req.positive = "new prompt".into();
        req.workflow_json = Some(recipe["workflowJson"].as_str().unwrap().to_owned());
        let binding: WorkflowSnapshot =
            serde_json::from_value(recipe["customWorkflow"].clone()).unwrap();
        req.custom_workflow = Some(binding.clone());
        let (mut replay, _) = build_snapshot(&req, &binding).unwrap();
        super::super::composition::append(&mut replay, &req, &plan).unwrap();
        super::super::workflow::finish_size(&mut replay, &req).unwrap();
        assert_eq!(
            super::super::workflow::output_dimensions(&replay),
            Some((1366, 769))
        );
        assert_eq!(replay["ekaki-mix-base-4"]["inputs"]["text"], "new prompt");
        let inpaint = auto_inpaint(replay.as_object().unwrap().clone(), Some(binding)).unwrap();
        assert_eq!(inpaint["positive"], "new prompt");
        delete_workflow(&directory, &saved.id).unwrap();
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn loads_workflow_for_editing_and_deletes_only_valid_ids() {
        let directory = std::env::temp_dir().join(format!("ekaki-workflows-{}", Uuid::new_v4()));
        let graph = anima();
        let saved = save_workflow(
            &directory,
            SaveInput {
                source_canvas_json: None,
                template: None,
                id: None,
                name: "可编辑的 Anima".into(),
                workflow_json: ANIMA.into(),
                output_id: "9".into(),
                bindings: default_bindings(&graph),
            },
        )
        .unwrap();
        let editable = read_workflow_for_edit(&directory, &saved.id).unwrap();
        assert_eq!(parse_workflow_json(&editable.workflow_json).unwrap(), graph);
        let editable = serde_json::to_value(editable).unwrap();
        assert_eq!(editable["summary"], serde_json::to_value(&saved).unwrap());
        assert!(editable["workflowJson"].is_string());
        assert_eq!(editable["outputs"][0]["nodeId"], "9");
        assert_eq!(
            editable["outputs"][0]["fields"]["positive"][0]["nodeId"],
            "4"
        );
        let edited = save_workflow(
            &directory,
            SaveInput {
                source_canvas_json: None,
                template: None,
                id: Some(saved.id.clone()),
                name: "改名后的 Anima".into(),
                workflow_json: editable["workflowJson"].as_str().unwrap().into(),
                output_id: "9".into(),
                bindings: default_bindings(&graph),
            },
        )
        .unwrap();
        assert_eq!(edited.id, saved.id);
        assert_eq!(edited.name, "改名后的 Anima");
        for invalid in ["../escape", "custom:../escape", "custom:"] {
            assert_eq!(
                delete_workflow(&directory, invalid).unwrap_err(),
                "自定义工作流 ID 无效"
            );
            assert_eq!(
                read_workflow_for_edit(&directory, invalid).err().unwrap(),
                "自定义工作流 ID 无效",
            );
        }
        delete_workflow(&directory, &saved.id).unwrap();
        assert!(!workflow_path(&directory, &saved.id).unwrap().exists());
        assert_eq!(
            delete_workflow(&directory, &saved.id).unwrap_err(),
            "要删除的自定义工作流已不存在。"
        );
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn follows_the_selected_output_and_keeps_distinct_sampler_candidates() {
        let mut graph = anima();
        graph.insert("10".into(), graph["7"].clone());
        graph.insert("11".into(), graph["4"].clone());
        graph.get_mut("10").unwrap()["inputs"]["latent_image"] = json!(["7", 0]);
        graph.get_mut("10").unwrap()["inputs"]["positive"] = json!(["11", 0]);
        graph.get_mut("10").unwrap()["inputs"]["seed"] = json!(u64::MAX);
        graph.insert("12".into(), graph["8"].clone());
        graph.get_mut("12").unwrap()["inputs"]["samples"] = json!(["10", 0]);
        graph.insert("13".into(), graph["9"].clone());
        graph.get_mut("13").unwrap()["inputs"]["images"] = json!(["12", 0]);
        let outputs = describe_outputs(&graph);
        let first = outputs.iter().find(|output| output.node_id == "9").unwrap();
        let second = outputs
            .iter()
            .find(|output| output.node_id == "13")
            .unwrap();
        assert_eq!(first.fields[&Field::Seed].len(), 1);
        assert_eq!(second.fields[&Field::Seed].len(), 2);
        assert_eq!(second.fields[&Field::Positive].len(), 2);
        assert_eq!(second.fields[&Field::Seed][0].current, u64::MAX.to_string());
        let turbo = parse_workflow_json(include_str!(
            "../../../../workflows/krea2_turbo_txt2img.json"
        ))
        .unwrap();
        assert!(describe_outputs(&turbo)[0].fields[&Field::Negative].is_empty());
    }

    #[test]
    fn daily_draw_reduces_batch_and_targets_one_save_node() {
        let mut graph = Value::Object(anima());
        graph["6"]["inputs"]["batch_size"] = json!(4);
        graph["10"] = graph["9"].clone();
        assert!(prepare_single_image(&mut graph, None).is_err());
        assert_eq!(prepare_single_image(&mut graph, Some("9")).unwrap(), "9");
        assert_eq!(graph["6"]["inputs"]["batch_size"], 1);
        assert_eq!(graph["10"]["inputs"]["images"], json!(["8", 0]));
        let slice = graph["9"]["inputs"]["images"][0].as_str().unwrap();
        assert_eq!(
            graph[slice],
            json!({
                "class_type": "ImageFromBatch",
                "inputs": { "image": ["8", 0], "batch_index": 0, "length": 1 },
            })
        );
    }

    #[test]
    fn reads_wrapped_prompts_and_follows_controlnet_conditioning_slots() {
        let mut graph = anima();
        graph.insert(
            "11".into(),
            json!({
                "class_type": "ControlNetApplyAdvanced",
                "inputs": { "positive": ["4", 0], "negative": ["5", 0] },
            }),
        );
        graph.insert(
            "12".into(),
            json!({
                "class_type": "CR Prompt Text",
                "inputs": { "prompt": "original scenery" },
            }),
        );
        graph.get_mut("4").unwrap()["inputs"]["text"] = json!(["12", 0]);
        graph.get_mut("7").unwrap()["inputs"]["positive"] = json!(["11", 0]);
        graph.get_mut("7").unwrap()["inputs"]["negative"] = json!(["11", 1]);
        let document = json!({ "prompt": graph, "extra_data": {} });
        let imported = parse_api_workflow(&document.to_string()).unwrap();
        assert_eq!(imported, graph);
        let bindings = default_bindings(&imported);
        assert_eq!(bindings[&Field::Positive].node_id, "12");
        assert_eq!(bindings[&Field::Positive].input, "prompt");
        assert_eq!(bindings[&Field::Negative].node_id, "5");
    }

    #[test]
    fn persisted_workflow_applies_only_bound_changes_and_rejects_stale_replacement() {
        let directory = std::env::temp_dir().join(format!("ekaki-workflows-{}", Uuid::new_v4()));
        let mut graph = anima();
        graph.get_mut("7").unwrap()["inputs"]["seed"] = json!(u64::MAX);
        let bindings = default_bindings(&graph);
        let save = |id, graph: &Graph, bindings| SaveInput {
            source_canvas_json: None,
            template: None,
            id,
            name: "我的 Anima".into(),
            workflow_json: serde_json::to_string(graph).unwrap(),
            output_id: "9".into(),
            bindings,
        };
        let saved = save_workflow(&directory, save(None, &graph, bindings.clone())).unwrap();
        let path = workflow_path(&directory, &saved.id).unwrap();
        let positive = json!("rainy city at night");
        let recipe = prepare(
            read_workflow(&path).unwrap(),
            BTreeMap::from([(Field::Positive, positive.clone())]),
        )
        .unwrap();
        assert_eq!(recipe["seed"], u64::MAX.to_string());
        assert_eq!(
            recipe["customWorkflow"]["changedFields"],
            json!(["positive"])
        );
        let request = serde_json::from_value(json!({
            "endpoint": "", "shot_id": "", "project_slug": "qa", "checkpoint": "",
            "positive": recipe["positive"], "negative": recipe["negative"], "seed": recipe["seed"],
            "steps": recipe["steps"], "cfg": recipe["cfg"], "sampler": "", "scheduler": "",
            "width": recipe["width"], "height": recipe["height"], "workflow_json": recipe["workflowJson"],
            "custom_workflow": recipe["customWorkflow"],
        }))
        .unwrap();
        let request: Txt2ImgRequest = request;
        let (actual, snapshot) =
            build_snapshot(&request, request.custom_workflow.as_ref().unwrap()).unwrap();
        assert_eq!(snapshot.changed_fields, vec![Field::Positive]);
        let mut expected = graph.clone();
        expected.get_mut("4").unwrap()["inputs"]["text"] = positive;
        expected.get_mut("9").unwrap()["inputs"]["filename_prefix"] = json!("ekaki/qa/shot");
        assert_eq!(actual, Value::Object(expected));
        assert_eq!(read_workflow(&path).unwrap().graph, graph);

        let mut revised = graph.clone();
        let text = revised.remove("4").unwrap();
        revised.insert("14".into(), text);
        revised.get_mut("7").unwrap()["inputs"]["positive"] = json!(["14", 0]);
        let error = save_workflow(&directory, save(Some(saved.id.clone()), &revised, bindings))
            .err()
            .unwrap();
        assert!(error.contains("#4"));
        assert_eq!(read_workflow(&path).unwrap().graph, graph);
        let replacement = save_workflow(
            &directory,
            save(Some(saved.id.clone()), &revised, default_bindings(&revised)),
        )
        .unwrap();
        assert_eq!(replacement.id, saved.id);
        assert_eq!(read_workflow(&path).unwrap().graph, revised);
        fs::remove_file(path).unwrap();
        fs::remove_dir(directory).unwrap();
    }
}
