use super::api::extract_combo_options;
use super::canvas_prompt;
use super::manager::{
    lookup_missing_nodes, ManagerLookupReport, ManagerPackageCandidate, MissingNodeResolution,
};
use super::output::endpoint_url;
use super::recipe_sync::{api_graph, parse_workflow_json, Graph};
use super::topology::{
    api_nodes, node_id, subgraph_types, summarize, ui_nodes, widget_fields, Node, WorkflowLoraSlot,
    WorkflowNode, WorkflowStageDigest,
};
use crate::context::CoreContext;
use crate::network::HttpClientFactory;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;
use std::time::Duration;

const OBJECT_INFO_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowHealthOutputOption {
    pub node_id: String,
    pub title: String,
    pub class_type: String,
    pub mode: u64,
    pub can_bind: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowBranchSummary {
    pub total_nodes: usize,
    pub active_upstream_nodes: usize,
    pub unrelated_branch_nodes: usize,
    pub muted_nodes: usize,
    pub bypassed_nodes: usize,
    pub virtual_nodes: usize,
    pub subgraph_instances: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowUncertainty {
    pub code: &'static str,
    pub message: String,
    pub node_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingNodeItem {
    pub class_type: String,
    pub node_ids: Vec<String>,
    pub titles: Vec<String>,
    pub in_subgraph: bool,
    pub resolution_status: &'static str,
    pub package_id: Option<String>,
    pub package_title: Option<String>,
    pub source_kind: &'static str,
    pub candidates: Vec<ManagerPackageCandidate>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowModelItem {
    pub id: String,
    pub node_id: String,
    pub node_title: String,
    pub class_type: String,
    pub field: String,
    pub model_type: &'static str,
    pub filename: String,
    pub status: &'static str,
    pub available_options: Vec<String>,
    pub replaceable: bool,
    pub reason: Option<String>,
    pub in_subgraph: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowBranchGuide {
    nodes: Vec<WorkflowNode>,
    stages: Vec<WorkflowStageDigest>,
    loras: Vec<WorkflowLoraSlot>,
    subgraphs: HashMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowHealthReport {
    pub guide: WorkflowBranchGuide,
    pub format: &'static str,
    pub title: String,
    pub convertible_to_api: bool,
    pub conversion_error: Option<String>,
    pub comfy_online: bool,
    pub comfy_error: Option<String>,
    pub selected_output_id: Option<String>,
    pub outputs: Vec<WorkflowHealthOutputOption>,
    pub summary: WorkflowBranchSummary,
    pub registered_node_types: BTreeSet<String>,
    pub missing_nodes: Vec<MissingNodeItem>,
    pub models: Vec<WorkflowModelItem>,
    pub uncertainties: Vec<WorkflowUncertainty>,
    pub manager: Option<ManagerLookupReport>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelReplacement {
    pub id: String,
    pub node_id: String,
    pub field: String,
    pub replacement: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyModelReplacementsResult {
    pub workflow_json: String,
    pub applied_count: usize,
    pub warnings: Vec<String>,
}

struct CanvasEdge {
    origin_id: String,
    origin_slot: Option<usize>,
    input_type: Option<String>,
    link_type: Option<String>,
}

struct ExtractedModel {
    node_id: String,
    node_title: String,
    class_type: String,
    field: String,
    model_type: &'static str,
    filename: String,
    replaceable: bool,
    reason: Option<String>,
    in_subgraph: bool,
}

struct TraversalOutcome {
    active_upstream_ids: HashSet<String>,
    reachable_subgraph_ids: HashSet<String>,
    muted_upstream_ids: BTreeSet<String>,
    bypass_ambiguous_ids: BTreeSet<String>,
    virtual_link_uncertain_ids: BTreeSet<String>,
}

fn is_virtual_node(class: &str) -> bool {
    matches!(
        class,
        "Note"
            | "MarkdownNote"
            | "Reroute"
            | "PrimitiveNode"
            | "SetNode"
            | "GetNode"
            | "Fast Groups Bypasser (rgthree)"
            | "Fast Groups Muter (rgthree)"
            | "Fast Bypasser (rgthree)"
            | "Fast Muter (rgthree)"
            | "Label (rgthree)"
            | "Bookmark (rgthree)"
            | "Group"
    )
}

fn is_output_node(node: &Node, object_info: Option<&Map<String, Value>>) -> bool {
    if is_virtual_node(&node.class) {
        return false;
    }
    if node.class == "SaveImage" {
        return true;
    }
    if node.mode != 0 {
        return false;
    }
    matches!(
        node.class.as_str(),
        "PreviewImage"
            | "SaveAnimatedWEBP"
            | "SaveAnimatedPNG"
            | "VHS_VideoCombine"
            | "SaveImageWebsocket"
    ) || object_info
        .and_then(|oi| oi.get(&node.class))
        .and_then(|info| info.get("output_node"))
        .and_then(Value::as_bool)
        == Some(true)
}

fn loader_widget_fields(class: &str, widgets: &[Value]) -> &'static [&'static str] {
    let base = widget_fields(class, widgets);
    if !base.is_empty() {
        return base;
    }
    match class {
        "UnetLoaderGGUF" => &["unet_name"],
        "ControlNetLoader" | "DiffControlNetLoader" => &["control_net_name"],
        "UpscaleModelLoader" => &["model_name"],
        "IPAdapterModelLoader" => &["ipadapter_file"],
        "StyleModelLoader" => &["style_model_name"],
        "GLIGENLoader" => &["gligen_name"],
        _ => &[],
    }
}

fn standard_model_fields(class: &str) -> &'static [(&'static str, &'static str)] {
    match class {
        "CheckpointLoaderSimple" | "CheckpointLoader" | "unCLIPCheckpointLoader" => {
            &[("ckpt_name", "checkpoint")]
        }
        "UNETLoader" | "UNETLoaderGGUF" | "UnetLoaderGGUF" => &[("unet_name", "unet")],
        "CLIPLoader" | "CLIPLoaderGGUF" | "CLIPVisionLoader" => &[("clip_name", "clip")],
        "DualCLIPLoader" | "DualCLIPLoaderGGUF" => {
            &[("clip_name1", "clip"), ("clip_name2", "clip")]
        }
        "TripleCLIPLoader" => &[
            ("clip_name1", "clip"),
            ("clip_name2", "clip"),
            ("clip_name3", "clip"),
        ],
        "QuadrupleCLIPLoader" => &[
            ("clip_name1", "clip"),
            ("clip_name2", "clip"),
            ("clip_name3", "clip"),
            ("clip_name4", "clip"),
        ],
        "VAELoader" => &[("vae_name", "vae")],
        "LoraLoader" | "LoraLoaderModelOnly" => &[("lora_name", "lora")],
        "ControlNetLoader" | "DiffControlNetLoader" => &[("control_net_name", "controlnet")],
        "UpscaleModelLoader" => &[("model_name", "upscale")],
        "IPAdapterModelLoader" => &[("ipadapter_file", "ipadapter")],
        "StyleModelLoader" => &[("style_model_name", "other")],
        "GLIGENLoader" => &[("gligen_name", "other")],
        _ => &[],
    }
}

fn is_non_empty_model_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("none")
}

fn node_id_sort_key(id: &str) -> (u8, u64, &str) {
    match id.parse::<u64>() {
        Ok(num) => (0, num, id),
        Err(_) => (1, u64::MAX, id),
    }
}

fn unwrap_api_graph(doc: &Graph) -> &Graph {
    doc.get("prompt")
        .and_then(Value::as_object)
        .filter(|p| p.get("class_type").is_none())
        .unwrap_or(doc)
}

fn build_canvas_edges(
    raw_nodes: &HashMap<String, &Value>,
    links: Option<&Vec<Value>>,
) -> HashMap<String, Vec<CanvasEdge>> {
    let mut incoming: HashMap<String, Vec<CanvasEdge>> = HashMap::new();
    for link in links.into_iter().flatten() {
        let (id_val, origin_val, origin_slot_val, target_val, target_slot_val, type_val) =
            if link.is_array() {
                (
                    &link[0],
                    &link[1],
                    &link[2],
                    &link[3],
                    &link[4],
                    link.get(5).unwrap_or(&Value::Null),
                )
            } else {
                (
                    &link["id"],
                    &link["origin_id"],
                    &link["origin_slot"],
                    &link["target_id"],
                    &link["target_slot"],
                    &link["type"],
                )
            };
        let (Some(link_id), Some(origin_id), Some(target_id)) =
            (node_id(id_val), node_id(origin_val), node_id(target_val))
        else {
            continue;
        };
        let origin_slot = origin_slot_val.as_u64().map(|v| v as usize);
        let target_slot = target_slot_val.as_u64().map(|v| v as usize);
        let input_type = raw_nodes
            .get(&target_id)
            .and_then(|n| n.get("inputs"))
            .and_then(Value::as_array)
            .and_then(|slots| {
                slots
                    .iter()
                    .find(|s| node_id(&s["link"]).as_deref() == Some(link_id.as_str()))
                    .or_else(|| target_slot.and_then(|i| slots.get(i)))
            })
            .and_then(|s| s.get("type"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        incoming.entry(target_id).or_default().push(CanvasEdge {
            origin_id,
            origin_slot,
            input_type,
            link_type: type_val.as_str().map(str::to_owned),
        });
    }
    incoming
}

fn discover_outputs(
    nodes: &[Node],
    object_info: Option<&Map<String, Value>>,
) -> Vec<WorkflowHealthOutputOption> {
    let mut outputs: Vec<_> = nodes
        .iter()
        .filter(|node| is_output_node(node, object_info))
        .map(|node| WorkflowHealthOutputOption {
            node_id: node.id.clone(),
            title: node.title.clone(),
            class_type: node.class.clone(),
            mode: node.mode,
            can_bind: node.class == "SaveImage" && node.mode == 0,
        })
        .collect();
    outputs.sort_by(|a, b| {
        let rank = |o: &WorkflowHealthOutputOption| {
            if o.can_bind {
                0u8
            } else if o.mode == 0 {
                1
            } else {
                2
            }
        };
        rank(a)
            .cmp(&rank(b))
            .then_with(|| node_id_sort_key(&a.node_id).cmp(&node_id_sort_key(&b.node_id)))
    });
    outputs
}

fn select_output_id(
    outputs: &[WorkflowHealthOutputOption],
    requested: Option<&str>,
) -> Option<String> {
    if let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        if outputs.iter().any(|out| out.node_id == req) {
            return Some(req.to_owned());
        }
    }
    outputs
        .iter()
        .find(|out| out.can_bind)
        .or_else(|| outputs.iter().find(|out| out.mode == 0))
        .map(|out| out.node_id.clone())
}

fn traverse_api_upstream(nodes: &[Node], root_id: Option<&str>) -> HashSet<String> {
    let Some(root_id) = root_id else {
        return nodes
            .iter()
            .filter(|n| n.mode == 0 && !is_virtual_node(&n.class))
            .map(|n| n.id.clone())
            .collect();
    };
    let by_id: HashMap<&str, &Node> = nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut visited = HashSet::new();
    let mut active = HashSet::new();
    let mut queue = VecDeque::from([root_id.to_owned()]);
    while let Some(id) = queue.pop_front() {
        let Some(node) = by_id.get(id.as_str()) else {
            continue;
        };
        if !visited.insert(id.clone()) {
            continue;
        }
        if !is_virtual_node(&node.class) {
            active.insert(id);
        }
        queue.extend(node.links.iter().map(|(_, src)| src.clone()));
    }
    active
}

fn traverse_canvas_fallback(
    nodes: &[Node],
    raw_canvas_nodes: &HashMap<String, &Value>,
    links: Option<&Vec<Value>>,
    subgraph_defs: &HashMap<String, &Value>,
    selected_output_id: Option<&str>,
) -> TraversalOutcome {
    let mut out = TraversalOutcome {
        active_upstream_ids: HashSet::new(),
        reachable_subgraph_ids: HashSet::new(),
        muted_upstream_ids: BTreeSet::new(),
        bypass_ambiguous_ids: BTreeSet::new(),
        virtual_link_uncertain_ids: BTreeSet::new(),
    };
    let Some(root_id) = selected_output_id else {
        for node in nodes.iter().filter(|n| n.mode == 0) {
            if is_virtual_node(&node.class) {
                if node.class == "GetNode" && node.links.is_empty() {
                    out.virtual_link_uncertain_ids.insert(node.id.clone());
                }
                continue;
            }
            out.active_upstream_ids.insert(node.id.clone());
            if subgraph_defs.contains_key(&node.class) {
                out.reachable_subgraph_ids.insert(node.id.clone());
            }
        }
        return out;
    };

    let by_id: HashMap<&str, &Node> = nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let edges = build_canvas_edges(raw_canvas_nodes, links);
    let mut queue = VecDeque::from([(root_id.to_owned(), None::<usize>, None::<String>)]);
    let mut visited_bypass = HashSet::new();
    let mut visited_nodes = HashSet::new();

    while let Some((curr_id, out_slot, out_type)) = queue.pop_front() {
        let Some(node) = by_id.get(curr_id.as_str()) else {
            continue;
        };
        if node.mode == 2 {
            out.muted_upstream_ids.insert(curr_id);
            continue;
        }
        if node.mode == 4 {
            if !visited_bypass.insert((curr_id.clone(), out_slot)) {
                continue;
            }
            let incoming = edges.get(&curr_id).map(Vec::as_slice).unwrap_or(&[]);
            if incoming.is_empty() {
                continue;
            }
            let wanted = out_slot
                .and_then(|idx| {
                    raw_canvas_nodes
                        .get(&curr_id)?
                        .get("outputs")?
                        .get(idx)?
                        .get("type")?
                        .as_str()
                        .filter(|t| !t.is_empty() && *t != "*")
                        .map(str::to_owned)
                })
                .or_else(|| out_type.filter(|t| !t.is_empty() && t != "*"));

            // Bypass only passes through matching slot type (e.g. UltimateSDUpscale follows IMAGE, not UPSCALE_MODEL).
            let chosen: Vec<&CanvasEdge> = if let Some(ref want) = wanted {
                let exact: Vec<_> = incoming
                    .iter()
                    .filter(|e| {
                        e.input_type
                            .as_deref()
                            .or(e.link_type.as_deref())
                            .is_some_and(|c| c.eq_ignore_ascii_case(want))
                    })
                    .collect();
                let matched = if !exact.is_empty() {
                    exact
                } else {
                    incoming
                        .iter()
                        .filter(|e| e.input_type.as_deref().or(e.link_type.as_deref()) == Some("*"))
                        .collect()
                };
                if matched.len() != 1 {
                    out.bypass_ambiguous_ids.insert(curr_id.clone());
                }
                matched
            } else if incoming.len() == 1 {
                incoming.iter().collect()
            } else {
                out.bypass_ambiguous_ids.insert(curr_id.clone());
                incoming.iter().collect()
            };
            for edge in chosen {
                queue.push_back((
                    edge.origin_id.clone(),
                    edge.origin_slot,
                    edge.link_type.clone().or_else(|| edge.input_type.clone()),
                ));
            }
            continue;
        }

        if !visited_nodes.insert(curr_id.clone()) {
            continue;
        }
        if is_virtual_node(&node.class) {
            if let Some(inc) = edges.get(&curr_id) {
                for edge in inc {
                    let next_type = edge
                        .link_type
                        .clone()
                        .or_else(|| edge.input_type.clone())
                        .filter(|t| !t.is_empty() && t != "*")
                        .or_else(|| out_type.clone());
                    queue.push_back((edge.origin_id.clone(), edge.origin_slot, next_type));
                }
            } else if node.class == "GetNode" {
                if node.links.is_empty() {
                    out.virtual_link_uncertain_ids.insert(curr_id);
                } else {
                    for (_, src) in &node.links {
                        queue.push_back((src.clone(), None, out_type.clone()));
                    }
                }
            }
            continue;
        }

        out.active_upstream_ids.insert(curr_id.clone());
        if subgraph_defs.contains_key(&node.class) {
            out.reachable_subgraph_ids.insert(curr_id.clone());
        }
        for edge in edges.get(&curr_id).into_iter().flatten() {
            queue.push_back((
                edge.origin_id.clone(),
                edge.origin_slot,
                edge.link_type.clone().or_else(|| edge.input_type.clone()),
            ));
        }
    }
    out
}

fn is_canvas_field_linked(raw_node: &Value, field: &str) -> bool {
    raw_node
        .get("inputs")
        .and_then(Value::as_array)
        .is_some_and(|slots| {
            slots.iter().any(|s| {
                s.get("name").and_then(Value::as_str) == Some(field)
                    && !s.get("link").unwrap_or(&Value::Null).is_null()
            })
        })
}

fn read_canvas_field(raw_node: &Value, class: &str, field: &str) -> Option<String> {
    if is_canvas_field_linked(raw_node, field) {
        return None;
    }
    if let Some(val) = raw_node
        .get("widgets_values")
        .and_then(Value::as_object)
        .and_then(|obj| obj.get(field))
        .and_then(Value::as_str)
    {
        return Some(val.to_owned());
    }
    if let Some(arr) = raw_node.get("widgets_values").and_then(Value::as_array) {
        if let Some(idx) = loader_widget_fields(class, arr)
            .iter()
            .position(|f| *f == field)
        {
            if let Some(val) = arr.get(idx).and_then(Value::as_str) {
                return Some(val.to_owned());
            }
        }
    }
    raw_node
        .get("inputs")
        .and_then(Value::as_array)
        .and_then(|slots| {
            slots.iter().find_map(|s| {
                (s.get("name").and_then(Value::as_str) == Some(field)
                    && s.get("link").unwrap_or(&Value::Null).is_null())
                .then(|| s.get("value").and_then(Value::as_str).map(str::to_owned))
                .flatten()
            })
        })
}

fn extract_models_from_node(
    node: &Node,
    format: &'static str,
    raw_canvas_node: Option<&Value>,
    in_subgraph: bool,
    display_node_id: &str,
    out: &mut Vec<ExtractedModel>,
) {
    let sub_reason = || {
        in_subgraph
            .then(|| "子图内部节点暂不支持安全自动替换，请在 ComfyUI 子图中手动修改。".to_owned())
    };

    if node.class == "Power Lora Loader (rgthree)" {
        let mut push_lora = |field: String, widget: &Value| {
            let Some(obj) = widget.as_object() else {
                return;
            };
            if obj.get("on").and_then(Value::as_bool) == Some(false) {
                return;
            }
            let Some(filename) = obj.get("lora").and_then(Value::as_str) else {
                return;
            };
            if is_non_empty_model_name(filename) {
                out.push(ExtractedModel {
                    node_id: display_node_id.to_owned(),
                    node_title: node.title.clone(),
                    class_type: node.class.clone(),
                    field,
                    model_type: "lora",
                    filename: filename.to_owned(),
                    replaceable: !in_subgraph,
                    reason: sub_reason(),
                    in_subgraph,
                });
            }
        };
        if format == "ui" {
            if let Some(widgets) = raw_canvas_node
                .and_then(|r| r.get("widgets_values"))
                .and_then(Value::as_array)
            {
                for (idx, widget) in widgets.iter().enumerate() {
                    push_lora(format!("lora_widget:{idx}"), widget);
                }
            }
        } else {
            let mut entries: Vec<_> = node.values.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.cmp(b));
            for (key, widget) in entries {
                push_lora(key.clone(), widget);
            }
        }
        return;
    }

    for &(field, model_type) in standard_model_fields(&node.class) {
        let filename = if format == "ui" {
            raw_canvas_node.and_then(|raw| read_canvas_field(raw, &node.class, field))
        } else {
            node.values
                .get(field)
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        if let Some(filename) = filename.filter(|name| is_non_empty_model_name(name)) {
            out.push(ExtractedModel {
                node_id: display_node_id.to_owned(),
                node_title: node.title.clone(),
                class_type: node.class.clone(),
                field: field.to_owned(),
                model_type,
                filename,
                replaceable: !in_subgraph,
                reason: sub_reason(),
                in_subgraph,
            });
        }
    }
}

fn node_field_combo_options(
    object_info: &Map<String, Value>,
    class_type: &str,
    field: &str,
) -> Option<Vec<String>> {
    let info = object_info.get(class_type)?;
    for section in ["required", "optional"] {
        if let Some(spec) = info
            .get("input")
            .and_then(|i| i.get(section))
            .and_then(|m| m.get(field))
        {
            let opts = extract_combo_options(spec);
            if !opts.is_empty()
                || spec
                    .get(0)
                    .is_some_and(|first| first.is_array() || first.as_str() == Some("COMBO"))
            {
                return Some(opts);
            }
        }
    }
    None
}

fn fallback_combo_options(
    object_info: &Map<String, Value>,
    model_type: &str,
    field: &str,
) -> Option<Vec<String>> {
    let candidates: &[(&str, &str)] = match model_type {
        "checkpoint" => &[
            ("CheckpointLoaderSimple", "ckpt_name"),
            ("CheckpointLoader", "ckpt_name"),
        ],
        "unet" => &[
            ("UNETLoader", "unet_name"),
            ("UNETLoaderGGUF", "unet_name"),
            ("UnetLoaderGGUF", "unet_name"),
        ],
        "clip" => &[
            ("CLIPLoader", "clip_name"),
            ("DualCLIPLoader", "clip_name1"),
            ("CLIPLoaderGGUF", "clip_name"),
            ("CLIPVisionLoader", "clip_name"),
        ],
        "vae" => &[("VAELoader", "vae_name")],
        "lora" => &[
            ("LoraLoader", "lora_name"),
            ("LoraLoaderModelOnly", "lora_name"),
        ],
        "controlnet" => &[
            ("ControlNetLoader", "control_net_name"),
            ("DiffControlNetLoader", "control_net_name"),
        ],
        "upscale" => &[("UpscaleModelLoader", "model_name")],
        "ipadapter" => &[("IPAdapterModelLoader", "ipadapter_file")],
        "other" => match field {
            "style_model_name" => &[("StyleModelLoader", "style_model_name")],
            "gligen_name" => &[("GLIGENLoader", "gligen_name")],
            _ => &[],
        },
        _ => &[],
    };
    candidates
        .iter()
        .find_map(|(cls, f)| node_field_combo_options(object_info, cls, f))
}

fn verify_model_item(
    item: ExtractedModel,
    object_info: Option<&Map<String, Value>>,
) -> WorkflowModelItem {
    let id = format!("{}::{}", item.node_id, item.field);
    let Some(oi) = object_info else {
        return WorkflowModelItem {
            id,
            node_id: item.node_id,
            node_title: item.node_title,
            class_type: item.class_type,
            field: item.field,
            model_type: item.model_type,
            filename: item.filename,
            status: "unverified",
            available_options: Vec::new(),
            replaceable: item.replaceable,
            reason: item
                .reason
                .or_else(|| Some("ComfyUI 离线，无法确认本机是否存在该模型文件。".into())),
            in_subgraph: item.in_subgraph,
        };
    };

    let own = node_field_combo_options(oi, &item.class_type, &item.field);
    let fallback = own
        .is_none()
        .then(|| fallback_combo_options(oi, item.model_type, &item.field))
        .flatten();
    let has_model = |opts: &[String]| opts.contains(&item.filename);
    let missing_opts = |opts: Vec<String>| if item.replaceable { opts } else { Vec::new() };

    let (status, available_options, extra_reason) = if let Some(opts) = own {
        if has_model(&opts) {
            ("ok", Vec::new(), None)
        } else {
            ("missing", missing_opts(opts), None)
        }
    } else if let Some(opts) = fallback {
        if has_model(&opts) {
            ("ok", Vec::new(), None)
        } else if !oi.contains_key(&item.class_type)
            && item.class_type.to_ascii_lowercase().contains("gguf")
        {
            (
                "unverified",
                Vec::new(),
                Some(format!(
                    "节点 {} 未在本机安装，无法确认 GGUF 模型文件列表。",
                    item.class_type
                )),
            )
        } else {
            ("missing", missing_opts(opts), None)
        }
    } else {
        (
            "unverified",
            Vec::new(),
            Some(format!(
                "本机 ComfyUI 未提供 {} 的同类模型列表，无法确认该模型是否存在。",
                item.class_type
            )),
        )
    };

    WorkflowModelItem {
        id,
        node_id: item.node_id,
        node_title: item.node_title,
        class_type: item.class_type,
        field: item.field,
        model_type: item.model_type,
        filename: item.filename,
        status,
        available_options,
        replaceable: item.replaceable,
        reason: item.reason.or(extra_reason),
        in_subgraph: item.in_subgraph,
    }
}

struct MissingNodeAcc {
    node_ids: Vec<String>,
    titles: Vec<String>,
    subgraph_only: bool,
}

#[derive(Default)]
struct NodeInventory {
    registered: BTreeSet<String>,
    missing: BTreeMap<String, MissingNodeAcc>,
}

impl NodeInventory {
    fn check(&mut self, info: &Map<String, Value>, node: &Node, id: &str, in_subgraph: bool) {
        if info.contains_key(&node.class) {
            self.registered.insert(node.class.clone());
            return;
        }
        let entry = self
            .missing
            .entry(node.class.clone())
            .or_insert_with(|| MissingNodeAcc {
                node_ids: Vec::new(),
                titles: Vec::new(),
                subgraph_only: true,
            });
        entry.subgraph_only &= in_subgraph;
        push_unique(&mut entry.node_ids, id.to_owned());
        push_unique(&mut entry.titles, node.title.clone());
    }
}

fn push_unique(list: &mut Vec<String>, value: String) {
    if !list.iter().any(|item| item == &value) {
        list.push(value);
    }
}

fn inspect_subgraph_internals(
    prefix: &str,
    subgraph_id: &str,
    subgraph_defs: &HashMap<String, &Value>,
    object_info: Option<&Map<String, Value>>,
    visited: &mut HashSet<String>,
    inventory: &mut NodeInventory,
    extracted_models: &mut Vec<ExtractedModel>,
) -> Result<(), String> {
    if !visited.insert(subgraph_id.to_owned()) {
        return Ok(());
    }
    let Some(sub_nodes_raw) = subgraph_defs
        .get(subgraph_id)
        .and_then(|d| d.get("nodes"))
        .and_then(Value::as_array)
    else {
        visited.remove(subgraph_id);
        return Ok(());
    };
    let raw_map: HashMap<String, &Value> = sub_nodes_raw
        .iter()
        .filter_map(|n| Some((node_id(&n["id"])?, n)))
        .collect();
    let parsed =
        ui_nodes(sub_nodes_raw, None).map_err(|err| format!("子图 #{prefix} 无法解析，{err}"))?;

    for inner in &parsed {
        if inner.mode != 0 || is_virtual_node(&inner.class) {
            continue;
        }
        let qid = format!("{prefix}:{}", inner.id);
        if subgraph_defs.contains_key(&inner.class) {
            inspect_subgraph_internals(
                &qid,
                &inner.class,
                subgraph_defs,
                object_info,
                visited,
                inventory,
                extracted_models,
            )?;
            continue;
        }
        if let Some(info) = object_info {
            inventory.check(info, inner, &qid, true);
        }
        extract_models_from_node(
            inner,
            "ui",
            raw_map.get(&inner.id).copied(),
            true,
            &qid,
            extracted_models,
        );
    }
    visited.remove(subgraph_id);
    Ok(())
}

fn analyze_workflow_health(
    doc: &Graph,
    output_id: Option<&str>,
    object_info_result: Result<Map<String, Value>, String>,
) -> Result<WorkflowHealthReport, String> {
    let (
        format,
        default_title,
        convertible_to_api,
        conversion_error,
        converted_graph,
        nodes,
        raw_canvas_nodes,
        subgraph_defs,
    ) = if let Some(canvas) = doc.get("nodes").and_then(Value::as_array) {
        let (convertible, conv_err, conv_graph) = match canvas_prompt::convert(doc, None) {
            Ok(graph) => (true, None, Some(graph)),
            Err(err) => (false, Some(err), None),
        };
        let nodes = ui_nodes(canvas, doc.get("links").and_then(Value::as_array))?;
        let raw_map: HashMap<String, &Value> = canvas
            .iter()
            .filter_map(|n| Some((node_id(&n["id"])?, n)))
            .collect();
        let sub_defs: HashMap<String, &Value> = doc
            .get("definitions")
            .and_then(|d| d.get("subgraphs"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|s| Some((s.get("id")?.as_str()?.to_owned(), s)))
            .collect();
        (
            "ui",
            "ComfyUI 画布工作流",
            convertible,
            conv_err,
            conv_graph,
            nodes,
            raw_map,
            sub_defs,
        )
    } else {
        let graph = api_graph(unwrap_api_graph(doc))
            .map_err(|_| "无法识别工作流，需提供 ComfyUI API 图谱或包含 nodes 的画布 JSON。")?;
        (
            "api",
            "ComfyUI API 工作流",
            true,
            None,
            None,
            api_nodes(graph),
            HashMap::new(),
            HashMap::new(),
        )
    };

    let title = doc
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_title)
        .to_owned();
    let (comfy_online, comfy_error, object_info) = match object_info_result {
        Ok(oi) => (true, None, Some(oi)),
        Err(err) => (false, Some(err), None),
    };

    let outputs = discover_outputs(&nodes, object_info.as_ref());
    let selected_output_id = select_output_id(&outputs, output_id);

    let execution_nodes = converted_graph
        .as_ref()
        .filter(|graph| {
            selected_output_id
                .as_ref()
                .is_some_and(|id| graph.contains_key(id))
        })
        .map(api_nodes);
    let traversal = if format == "api" || execution_nodes.is_some() {
        TraversalOutcome {
            active_upstream_ids: traverse_api_upstream(
                execution_nodes.as_deref().unwrap_or(&nodes),
                selected_output_id.as_deref(),
            ),
            reachable_subgraph_ids: HashSet::new(),
            muted_upstream_ids: BTreeSet::new(),
            bypass_ambiguous_ids: BTreeSet::new(),
            virtual_link_uncertain_ids: BTreeSet::new(),
        }
    } else {
        traverse_canvas_fallback(
            &nodes,
            &raw_canvas_nodes,
            doc.get("links").and_then(Value::as_array),
            &subgraph_defs,
            selected_output_id.as_deref(),
        )
    };

    let mut summary = WorkflowBranchSummary {
        total_nodes: nodes.len(),
        active_upstream_nodes: traversal.active_upstream_ids.len(),
        ..Default::default()
    };
    for node in &nodes {
        match node.mode {
            2 => summary.muted_nodes += 1,
            4 => summary.bypassed_nodes += 1,
            _ => {}
        }
        if is_virtual_node(&node.class) {
            summary.virtual_nodes += 1;
            continue;
        }
        if subgraph_defs.contains_key(&node.class) {
            summary.subgraph_instances += 1;
        }
        if node.mode == 0 && !traversal.active_upstream_ids.contains(&node.id) {
            summary.unrelated_branch_nodes += 1;
        }
    }

    let mut uncertainties = Vec::new();
    if format == "api" {
        let graph = unwrap_api_graph(doc);
        for node in nodes
            .iter()
            .filter(|n| traversal.active_upstream_ids.contains(&n.id))
        {
            for (field, value) in &node.values {
                if let Some([source, slot]) = value.as_array().map(Vec::as_slice) {
                    if let Some(id) = source
                        .as_str()
                        .filter(|id| slot.is_u64() && !graph.contains_key(*id))
                    {
                        uncertainties.push(WorkflowUncertainty {
                            code: "missing_link",
                            message: format!("节点 #{} 的 {field} 引用了不存在的节点 #{id}，请在 ComfyUI 中重新连线。", node.id),
                            node_ids: vec![node.id.clone()],
                        });
                    }
                }
            }
        }
    }
    if let Some(ref err) = comfy_error {
        uncertainties.push(WorkflowUncertainty {
            code: "offline",
            message: format!("ComfyUI 当前离线或无法读取 /object_info（{err}），无法核验缺失插件节点与本机模型状态。"),
            node_ids: Vec::new(),
        });
    }
    if selected_output_id.is_none() {
        uncertainties.push(WorkflowUncertainty {
            code: "no_output",
            message: "工作流未找到激活的输出节点（如 SaveImage / PreviewImage），已回退分析全部激活节点。".into(),
            node_ids: Vec::new(),
        });
    }
    if !traversal.muted_upstream_ids.is_empty() {
        let node_ids: Vec<_> = traversal.muted_upstream_ids.into_iter().collect();
        uncertainties.push(WorkflowUncertainty {
            code: "muted_upstream",
            message: format!("所选输出上游存在 {} 个静音（Muted）节点，已停止继续向上游追溯，且未将其计为缺失插件。", node_ids.len()),
            node_ids,
        });
    }
    if !traversal.bypass_ambiguous_ids.is_empty() {
        let node_ids: Vec<_> = traversal.bypass_ambiguous_ids.into_iter().collect();
        uncertainties.push(WorkflowUncertainty {
            code: "bypass_ambiguous",
            message: format!(
                "有 {} 个旁路（Bypass）节点的透传连线存在歧义或缺少同类型输入，请核对画布连线。",
                node_ids.len()
            ),
            node_ids,
        });
    }
    if !traversal.virtual_link_uncertain_ids.is_empty() {
        let node_ids: Vec<_> = traversal.virtual_link_uncertain_ids.into_iter().collect();
        uncertainties.push(WorkflowUncertainty {
            code: "virtual_link",
            message: format!(
                "有 {} 个 GetNode 虚拟连线未找到唯一匹配的激活 SetNode，上游依赖可能不完整。",
                node_ids.len()
            ),
            node_ids,
        });
    }
    if !traversal.reachable_subgraph_ids.is_empty() {
        let mut node_ids: Vec<_> = traversal.reachable_subgraph_ids.into_iter().collect();
        node_ids.sort_by(|a, b| node_id_sort_key(a).cmp(&node_id_sort_key(b)));
        uncertainties.push(WorkflowUncertainty {
            code: "subgraph",
            message: format!("工作流包含 {} 个激活子图实例；已静态检查子图内部激活节点的缺失插件与模型，静态分析无法确认子图内部动态分支。", node_ids.len()),
            node_ids,
        });
    }

    let mut inventory = NodeInventory::default();
    let mut extracted_models = Vec::new();
    let mut active_nodes: Vec<&Node> = nodes
        .iter()
        .filter(|n| traversal.active_upstream_ids.contains(&n.id))
        .collect();
    active_nodes.sort_by(|a, b| node_id_sort_key(&a.id).cmp(&node_id_sort_key(&b.id)));

    for node in active_nodes {
        if subgraph_defs.contains_key(&node.class) {
            inspect_subgraph_internals(
                &node.id,
                &node.class,
                &subgraph_defs,
                object_info.as_ref(),
                &mut HashSet::new(),
                &mut inventory,
                &mut extracted_models,
            )?;
            continue;
        }
        if let Some(info) = &object_info {
            inventory.check(info, node, &node.id, false);
        }
        extract_models_from_node(
            node,
            format,
            raw_canvas_nodes.get(&node.id).copied(),
            false,
            &node.id,
            &mut extracted_models,
        );
    }

    let missing_nodes = inventory
        .missing
        .into_iter()
        .map(|(class_type, acc)| MissingNodeItem {
            class_type,
            node_ids: acc.node_ids,
            titles: acc.titles,
            in_subgraph: acc.subgraph_only,
            resolution_status: "unverified",
            package_id: None,
            package_title: None,
            source_kind: "unknown",
            candidates: Vec::new(),
            reason: acc
                .subgraph_only
                .then(|| "仅在子图中发现，请在 ComfyUI 中核实是否需要安装。".into()),
        })
        .collect();
    let models = extracted_models
        .into_iter()
        .map(|m| verify_model_item(m, object_info.as_ref()))
        .collect();

    // Keep the guide on the same branch as the inventory, even when a canvas
    // bypass or virtual link cannot be converted into an executable connection.
    let mut branch = execution_nodes.unwrap_or(nodes);
    branch.retain(|node| traversal.active_upstream_ids.contains(&node.id));
    for node in &mut branch {
        node.links
            .retain(|(_, id)| traversal.active_upstream_ids.contains(id));
    }
    let topology = summarize(branch, format, title.clone());
    Ok(WorkflowHealthReport {
        guide: WorkflowBranchGuide {
            nodes: topology.nodes,
            stages: topology.stages,
            loras: topology.loras,
            subgraphs: subgraph_types(doc),
        },
        format,
        title,
        convertible_to_api,
        conversion_error,
        comfy_online,
        comfy_error,
        selected_output_id,
        outputs,
        summary,
        registered_node_types: inventory.registered,
        missing_nodes,
        models,
        uncertainties,
        manager: None,
    })
}

fn merge_manager_report(report: &mut WorkflowHealthReport, manager: ManagerLookupReport) {
    let map: HashMap<&str, &MissingNodeResolution> = manager
        .resolutions
        .iter()
        .map(|r| (r.class_type.as_str(), r))
        .collect();
    for item in &mut report.missing_nodes {
        if item.in_subgraph {
            continue;
        }
        if manager.available {
            if let Some(res) = map.get(item.class_type.as_str()) {
                item.resolution_status = res.status;
                item.package_id = res.package_id.clone();
                item.package_title = res.title.clone();
                item.source_kind = res.source_kind;
                item.candidates = res.candidates.clone();
                item.reason = res.reason.clone();
                continue;
            }
        }
        item.resolution_status = "unverified";
        item.source_kind = "unknown";
        item.reason = manager
            .error
            .clone()
            .or_else(|| manager.install_disabled_reason.clone())
            .or_else(|| Some("本机 ComfyUI-Manager 不可用，请手动查找并安装对应插件。".into()));
    }
    report.manager = Some(manager);
}

async fn fetch_object_info(
    client: &reqwest::Client,
    normalized_endpoint: &str,
) -> Result<Map<String, Value>, String> {
    let url = format!("{normalized_endpoint}/object_info");
    let fut = async {
        let resp = client
            .get(&url)
            .send()
            .await
            .map_err(|err| format!("无法连接 ComfyUI：{}", err.without_url()))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!(
                "ComfyUI /object_info 返回 HTTP {}",
                status.as_u16()
            ));
        }
        resp.json::<Map<String, Value>>()
            .await
            .map_err(|_| "ComfyUI /object_info 返回了无效的 JSON 数据".to_string())
    };
    tokio::time::timeout(OBJECT_INFO_TIMEOUT, fut)
        .await
        .map_err(|_| "读取 ComfyUI /object_info 超时".to_string())?
}

pub async fn inspect_workflow_health(
    app: CoreContext,
    workflow_json: String,
    endpoint: String,
    output_id: Option<String>,
) -> Result<WorkflowHealthReport, String> {
    let doc = parse_workflow_json(workflow_json.trim_start_matches('\u{feff}'))?;
    // Only trust Ekaki's configured endpoint argument; never read URLs or commands from imported JSON.
    let (normalized, object_info_result) = match endpoint_url(&endpoint) {
        Ok(url) => {
            let base = url.as_str().trim_end_matches('/').to_owned();
            let res = match HttpClientFactory::from_settings(&app, &url) {
                Ok(client) => fetch_object_info(&client, &base).await,
                Err(err) => Err(err),
            };
            (Some(base), res)
        }
        Err(err) => (None, Err(err)),
    };
    let mut report = analyze_workflow_health(&doc, output_id.as_deref(), object_info_result)?;
    if let (true, Some(base)) = (
        report.comfy_online && !report.missing_nodes.is_empty(),
        normalized,
    ) {
        let missing_classes: Vec<String> = report
            .missing_nodes
            .iter()
            .filter(|item| !item.in_subgraph)
            .map(|item| item.class_type.clone())
            .collect();
        if missing_classes.is_empty() {
            return Ok(report);
        }
        let manager_report = lookup_missing_nodes(&app, &base, &missing_classes).await;
        merge_manager_report(&mut report, manager_report);
    }
    Ok(report)
}

fn apply_model_replacements_in_memory(
    workflow_json: &str,
    replacements: &[ModelReplacement],
) -> Result<ApplyModelReplacementsResult, String> {
    let mut root: Value = serde_json::from_str(workflow_json.trim_start_matches('\u{feff}'))
        .map_err(|err| format!("工作流 JSON 无法读取：{err}"))?;
    let root_obj = root
        .as_object_mut()
        .ok_or("工作流 JSON 根节点必须是对象。")?;
    let mut applied_count = 0usize;
    let mut warnings = Vec::new();

    if root_obj.get("nodes").is_some_and(Value::is_array) {
        let nodes = root_obj
            .get_mut("nodes")
            .and_then(Value::as_array_mut)
            .ok_or("工作流画布缺少 nodes 数组。")?;
        for rep in replacements {
            let new_name = rep.replacement.trim();
            if new_name.is_empty() {
                warnings.push(format!("已跳过空的模型替换目标（{}）。", rep.id));
                continue;
            }
            let Some(node) = nodes
                .iter_mut()
                .find(|n| node_id(&n["id"]).as_deref() == Some(rep.node_id.as_str()))
            else {
                warnings.push(format!("画布中未找到节点 #{}，未应用替换。", rep.node_id));
                continue;
            };
            let class = node
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();

            if class == "Power Lora Loader (rgthree)" {
                let idx = rep
                    .field
                    .strip_prefix("lora_widget:")
                    .and_then(|s| s.parse::<usize>().ok());
                if let Some(obj) = idx
                    .and_then(|i| {
                        node.get_mut("widgets_values")
                            .and_then(Value::as_array_mut)
                            .and_then(|arr| arr.get_mut(i))
                            .and_then(Value::as_object_mut)
                    })
                    .filter(|o| {
                        o.get("on").and_then(Value::as_bool) != Some(false)
                            && o.get("lora").is_some_and(Value::is_string)
                    })
                {
                    obj.insert("lora".into(), Value::String(new_name.to_owned()));
                    applied_count += 1;
                } else {
                    warnings.push(format!(
                        "节点 #{} 的 {} 不是已启用的 rgthree LoRA 槽位，未应用替换。",
                        rep.node_id, rep.field
                    ));
                }
                continue;
            }

            if !standard_model_fields(&class)
                .iter()
                .any(|(f, _)| *f == rep.field)
            {
                warnings.push(format!(
                    "节点 #{}（{}）的字段 {} 不是已知可替换模型槽位，未应用替换。",
                    rep.node_id, class, rep.field
                ));
                continue;
            }
            if is_canvas_field_linked(node, &rep.field) {
                warnings.push(format!(
                    "节点 #{} 的 {} 已连接到上游节点，未覆盖连线输入。",
                    rep.node_id, rep.field
                ));
                continue;
            }

            let mut patched = false;
            if let Some(obj) = node
                .get_mut("widgets_values")
                .and_then(Value::as_object_mut)
            {
                if obj.get(&rep.field).is_some_and(Value::is_string) {
                    obj.insert(rep.field.clone(), Value::String(new_name.to_owned()));
                    patched = true;
                }
            }
            if !patched {
                if let Some(arr) = node.get_mut("widgets_values").and_then(Value::as_array_mut) {
                    if let Some(idx) = loader_widget_fields(&class, arr)
                        .iter()
                        .position(|f| *f == rep.field)
                    {
                        if arr.get(idx).is_some_and(Value::is_string) {
                            arr[idx] = Value::String(new_name.to_owned());
                            patched = true;
                        }
                    }
                }
            }
            if !patched {
                if let Some(slots) = node.get_mut("inputs").and_then(Value::as_array_mut) {
                    for slot in slots {
                        if slot.get("name").and_then(Value::as_str) == Some(rep.field.as_str())
                            && slot.get("link").unwrap_or(&Value::Null).is_null()
                            && slot.get("value").is_some_and(Value::is_string)
                        {
                            slot["value"] = Value::String(new_name.to_owned());
                            patched = true;
                            break;
                        }
                    }
                }
            }
            if patched {
                applied_count += 1;
            } else {
                warnings.push(format!(
                    "节点 #{}（{}）的字段 {} 无法安全定位，未应用替换。",
                    rep.node_id, class, rep.field
                ));
            }
        }
    } else {
        let is_wrapped = root_obj
            .get("prompt")
            .is_some_and(|p| p.is_object() && p.get("class_type").is_none());
        let graph = if is_wrapped {
            root_obj
                .get_mut("prompt")
                .and_then(Value::as_object_mut)
                .ok_or("工作流 prompt 包装格式无效。")?
        } else {
            root_obj
        };
        api_graph(graph)
            .map_err(|_| "无法识别工作流，需提供 ComfyUI API 图谱或包含 nodes 的画布 JSON。")?;

        for rep in replacements {
            let new_name = rep.replacement.trim();
            if new_name.is_empty() {
                warnings.push(format!("已跳过空的模型替换目标（{}）。", rep.id));
                continue;
            }
            let Some(node) = graph.get_mut(&rep.node_id) else {
                warnings.push(format!(
                    "API 图谱中未找到节点 #{}，未应用替换。",
                    rep.node_id
                ));
                continue;
            };
            let class = node
                .get("class_type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let Some(inputs) = node.get_mut("inputs").and_then(Value::as_object_mut) else {
                warnings.push(format!(
                    "节点 #{} 缺少 inputs 对象，未应用替换。",
                    rep.node_id
                ));
                continue;
            };

            if class == "Power Lora Loader (rgthree)" {
                if let Some(Value::Object(obj)) = inputs.get_mut(&rep.field) {
                    if obj.get("on").and_then(Value::as_bool) != Some(false)
                        && obj.get("lora").is_some_and(Value::is_string)
                    {
                        obj.insert("lora".into(), Value::String(new_name.to_owned()));
                        applied_count += 1;
                        continue;
                    }
                }
                warnings.push(format!(
                    "节点 #{} 的 {} 不是已启用的 rgthree LoRA 字段，未应用替换。",
                    rep.node_id, rep.field
                ));
                continue;
            }

            if !standard_model_fields(&class)
                .iter()
                .any(|(f, _)| *f == rep.field)
            {
                warnings.push(format!(
                    "节点 #{}（{}）的字段 {} 不是明确的模型字段，未应用替换。",
                    rep.node_id, class, rep.field
                ));
                continue;
            }

            match inputs.get_mut(&rep.field) {
                Some(Value::String(existing)) => {
                    *existing = new_name.to_owned();
                    applied_count += 1;
                }
                Some(Value::Array(_)) => warnings.push(format!(
                    "节点 #{} 的 {} 为节点连线输入，未静态覆盖。",
                    rep.node_id, rep.field
                )),
                _ => warnings.push(format!(
                    "节点 #{} 中未找到可替换的字符串模型字段 {}。",
                    rep.node_id, rep.field
                )),
            }
        }
    }

    let workflow_json =
        serde_json::to_string_pretty(&root).map_err(|err| format!("序列化工作流失败：{err}"))?;
    Ok(ApplyModelReplacementsResult {
        workflow_json,
        applied_count,
        warnings,
    })
}

pub async fn apply_workflow_model_replacements(
    workflow_json: String,
    replacements: Vec<ModelReplacement>,
) -> Result<ApplyModelReplacementsResult, String> {
    apply_model_replacements_in_memory(&workflow_json, &replacements)
}

fn sanitize_export_filename(suggested_name: Option<&str>) -> String {
    let raw = suggested_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("workflow-repaired.json");
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || ch.is_control()
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']);
    if trimmed.is_empty() {
        "workflow-repaired.json".to_owned()
    } else if trimmed.to_ascii_lowercase().ends_with(".json") {
        trimmed.to_owned()
    } else {
        format!("{trimmed}.json")
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn write_new_file_no_overwrite(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|err| match err.kind() {
            std::io::ErrorKind::AlreadyExists => {
                "目标文件已存在，为防止覆盖已有文件已取消导出，请另存为新文件名。".to_owned()
            }
            _ => format!("写出工作流文件失败：{err}"),
        })?;
    file.write_all(bytes)
        .map_err(|err| format!("写出工作流文件失败：{err}"))
}

pub async fn export_repaired_workflow(
    workflow_json: String,
    suggested_name: Option<String>,
) -> Result<Option<String>, String> {
    let parsed: Value = serde_json::from_str(workflow_json.trim_start_matches('\u{feff}'))
        .map_err(|err| format!("待导出的工作流 JSON 无效：{err}"))?;
    let formatted =
        serde_json::to_string_pretty(&parsed).map_err(|err| format!("格式化工作流失败：{err}"))?;
    let file_name = sanitize_export_filename(suggested_name.as_deref());

    #[cfg(windows)]
    {
        let Some(handle) = rfd::AsyncFileDialog::new()
            .set_title("导出工作流 JSON")
            .set_file_name(&file_name)
            .add_filter("ComfyUI 工作流 JSON", &["json"])
            .save_file()
            .await
        else {
            return Ok(None);
        };
        let path = handle.path().to_path_buf();
        let write_path = path.clone();
        tokio::task::spawn_blocking(move || {
            write_new_file_no_overwrite(&write_path, formatted.as_bytes())
        })
        .await
        .map_err(|err| err.to_string())??;
        Ok(Some(path.to_string_lossy().into_owned()))
    }

    #[cfg(not(windows))]
    {
        let _ = (formatted, file_name);
        Err("当前平台暂未接入原生工作流导出对话框。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Read;
    use std::net::TcpListener;
    use std::thread;

    fn parse_graph(val: Value) -> Graph {
        val.as_object().cloned().unwrap()
    }

    fn spawn_mock_object_info_server(body: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    #[test]
    fn anima_bypassed_ultimate_sd_upscale_only_follows_image_in_both_converted_and_fallback_paths()
    {
        let oi = parse_graph(json!({
            "UNETLoader": {"input": {"required": {"unet_name": [["anima.safetensors"]]}}},
            "CLIPLoader": {"input": {"required": {"clip_name": [["qwen.safetensors"]]}}},
            "VAELoader": {"input": {"required": {"vae_name": [["vae.safetensors"]]}}},
            "UpscaleModelLoader": {"input": {"required": {"model_name": [["other_upscaler.pth"]]}}},
            "CLIPTextEncode": {"input": {"required": {"text": ["STRING"]}}},
            "EmptyLatentImage": {"input": {"required": {"width": ["INT"]}}},
            "KSampler": {"input": {"required": {"steps": ["INT"]}}},
            "VAEDecode": {"input": {"required": {}}},
            "SaveImage": {"output_node": true, "input": {"required": {"filename_prefix": ["STRING"]}}}
        }));

        let base_canvas = json!({
            "title": "Anima Bypass Test",
            "nodes": [
                {"id": 1, "type": "UNETLoader", "widgets_values": ["anima.safetensors", "default"]},
                {"id": 2, "type": "CLIPLoader", "widgets_values": ["qwen.safetensors", "stable_diffusion", "default"]},
                {"id": 3, "type": "VAELoader", "widgets_values": ["vae.safetensors"]},
                {"id": 4, "type": "CLIPTextEncode", "inputs": [{"name": "clip", "type": "CLIP", "link": 1}], "widgets_values": ["cat"]},
                {"id": 5, "type": "CLIPTextEncode", "inputs": [{"name": "clip", "type": "CLIP", "link": 2}], "widgets_values": [""]},
                {"id": 6, "type": "EmptyLatentImage", "widgets_values": [512, 704, 1]},
                {"id": 7, "type": "KSampler", "inputs": [
                    {"name": "model", "type": "MODEL", "link": 3},
                    {"name": "positive", "type": "CONDITIONING", "link": 4},
                    {"name": "negative", "type": "CONDITIONING", "link": 5},
                    {"name": "latent_image", "type": "LATENT", "link": 6}
                ], "widgets_values": [1, "fixed", 20, 4, "euler", "simple", 1]},
                {"id": 8, "type": "VAEDecode", "inputs": [
                    {"name": "samples", "type": "LATENT", "link": 7},
                    {"name": "vae", "type": "VAE", "link": 8}
                ]},
                {"id": 391, "type": "UpscaleModelLoader", "widgets_values": ["missing_4x_ultrasharp.pth"]},
                {"id": 392, "type": "UltimateSDUpscale", "mode": 4, "inputs": [
                    {"name": "image", "type": "IMAGE", "link": 9},
                    {"name": "model", "type": "MODEL", "link": 10},
                    {"name": "positive", "type": "CONDITIONING", "link": 11},
                    {"name": "negative", "type": "CONDITIONING", "link": 12},
                    {"name": "vae", "type": "VAE", "link": 13},
                    {"name": "upscale_model", "type": "UPSCALE_MODEL", "link": 14}
                ], "outputs": [{"type": "IMAGE"}]},
                {"id": 9, "type": "SaveImage", "inputs": [{"name": "images", "type": "IMAGE", "link": 15}], "widgets_values": ["out"]}
            ],
            "links": [
                [1, 2, 0, 4, 0, "CLIP"], [2, 2, 0, 5, 0, "CLIP"],
                [3, 1, 0, 7, 0, "MODEL"], [4, 4, 0, 7, 1, "CONDITIONING"],
                [5, 5, 0, 7, 2, "CONDITIONING"], [6, 6, 0, 7, 3, "LATENT"],
                [7, 7, 0, 8, 0, "LATENT"], [8, 3, 0, 8, 1, "VAE"],
                [9, 8, 0, 392, 0, "IMAGE"], [10, 1, 0, 392, 1, "MODEL"],
                [11, 4, 0, 392, 2, "CONDITIONING"], [12, 5, 0, 392, 3, "CONDITIONING"],
                [13, 3, 0, 392, 4, "VAE"], [14, 391, 0, 392, 5, "UPSCALE_MODEL"],
                [15, 392, 0, 9, 0, "IMAGE"]
            ]
        });

        // 1. Convertible path (uses canvas_prompt::convert directly)
        let conv_report =
            analyze_workflow_health(&parse_graph(base_canvas.clone()), None, Ok(oi.clone()))
                .unwrap();
        assert!(conv_report.convertible_to_api);
        assert_eq!(
            conv_report.guide.nodes.len(),
            conv_report.summary.active_upstream_nodes
        );
        assert_eq!(conv_report.guide.stages.len(), 1);
        assert_eq!(conv_report.guide.stages[0].class_type, "KSampler");
        assert!(conv_report.missing_nodes.is_empty());
        assert_eq!(conv_report.summary.bypassed_nodes, 1);
        assert!(!conv_report.models.iter().any(|m| m.model_type == "upscale"));
        assert_eq!(conv_report.models.len(), 3);
        assert!(conv_report
            .models
            .iter()
            .all(|m| m.status == "ok" && m.available_options.is_empty()));

        // 2. Non-convertible fallback path (insert an unrecognized plugin node on the active path)
        let mut fallback_canvas = base_canvas;
        fallback_canvas["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({
                "id": 88,
                "type": "CustomAnimaPostNode",
                "inputs": [{"name": "image", "type": "IMAGE", "link": 9}],
                "outputs": [{"type": "IMAGE"}]
            }));
        fallback_canvas["nodes"][9]["inputs"][0]["link"] = json!(16);
        fallback_canvas["links"].as_array_mut().unwrap()[8] = json!([9, 8, 0, 88, 0, "IMAGE"]);
        fallback_canvas["links"]
            .as_array_mut()
            .unwrap()
            .push(json!([16, 88, 0, 392, 0, "IMAGE"]));

        let fb_report =
            analyze_workflow_health(&parse_graph(fallback_canvas), None, Ok(oi)).unwrap();
        assert!(!fb_report.convertible_to_api);
        let guide = serde_json::to_string(&fb_report.guide).unwrap();
        assert!(guide.contains("CustomAnimaPostNode"));
        assert!(!guide.contains("UltimateSDUpscale") && !guide.contains("UpscaleModelLoader"));
        assert_eq!(fb_report.missing_nodes.len(), 1);
        assert_eq!(fb_report.missing_nodes[0].class_type, "CustomAnimaPostNode");
        assert!(!fb_report.models.iter().any(|m| m.model_type == "upscale"));
        assert!(!fb_report
            .uncertainties
            .iter()
            .any(|u| u.code == "bypass_ambiguous"));
    }

    #[test]
    fn multi_output_muted_virtual_and_subgraph_rules_are_honored() {
        let sub_uuid = "a1b2c3d4-0000-4000-8000-111122223333";
        let doc = parse_graph(json!({
            "nodes": [
                {"id": 1, "type": "Note", "widgets_values": ["note"]},
                {"id": 2, "type": "CheckpointLoaderSimple", "widgets_values": ["ok.safetensors"]},
                {"id": 3, "type": "SetNode", "widgets_values": ["VarA"], "inputs": [{"name": "MODEL", "type": "MODEL", "link": 1}]},
                {"id": 4, "type": "GetNode", "widgets_values": ["VarA"]},
                {"id": 5, "type": "SetNode", "widgets_values": ["Dup"]},
                {"id": 6, "type": "SetNode", "widgets_values": ["Dup"]},
                {"id": 7, "type": "GetNode", "widgets_values": ["Dup"]},
                {"id": 8, "type": "HiddenBehindMute", "mode": 0},
                {"id": 9, "type": "MutedMissing", "mode": 2, "inputs": [{"name": "image", "type": "IMAGE", "link": 2}]},
                {"id": 10, "type": sub_uuid, "mode": 0, "outputs": [{"type": "IMAGE"}]},
                {"id": 11, "type": "SaveImage", "mode": 0, "inputs": [
                    {"name": "images", "type": "IMAGE", "link": 3},
                    {"name": "a", "type": "MODEL", "link": 4},
                    {"name": "b", "type": "IMAGE", "link": 5},
                    {"name": "c", "type": "IMAGE", "link": 6}
                ]},
                {"id": 12, "type": "UnrelatedPlugin", "mode": 0},
                {"id": 13, "type": "SaveImage", "mode": 0, "inputs": [{"name": "images", "type": "IMAGE", "link": 7}]}
            ],
            "links": [
                [1, 2, 0, 3, 0, "MODEL"], [2, 8, 0, 9, 0, "IMAGE"],
                [3, 10, 0, 11, 0, "IMAGE"], [4, 4, 0, 11, 1, "MODEL"],
                [5, 7, 0, 11, 2, "IMAGE"], [6, 9, 0, 11, 3, "IMAGE"],
                [7, 12, 0, 13, 0, "IMAGE"]
            ],
            "definitions": {"subgraphs": [{
                "id": sub_uuid,
                "nodes": [
                    {"id": 1, "type": "MissingInSub", "mode": 0},
                    {"id": 2, "type": "VAELoader", "mode": 0, "widgets_values": ["sub_missing.safetensors"]}
                ]
            }]}
        }));
        let oi = parse_graph(json!({
            "CheckpointLoaderSimple": {"input": {"required": {"ckpt_name": [["ok.safetensors"]]}}},
            "VAELoader": {"input": {"required": {"vae_name": [["local_vae.safetensors"]]}}},
            "SaveImage": {"output_node": true, "input": {"required": {"filename_prefix": ["STRING"]}}}
        }));

        let r = analyze_workflow_health(&doc, Some("11"), Ok(oi.clone())).unwrap();
        assert_eq!(r.outputs.len(), 2);
        assert_eq!(r.summary.muted_nodes, 1);
        assert_eq!(r.summary.subgraph_instances, 1);
        assert_eq!(r.missing_nodes.len(), 1);
        assert_eq!(r.missing_nodes[0].class_type, "MissingInSub");
        assert!(r.missing_nodes[0].in_subgraph);
        assert_eq!(r.missing_nodes[0].node_ids, vec!["10:1"]);
        assert!(r
            .uncertainties
            .iter()
            .any(|u| u.code == "muted_upstream" && u.node_ids == vec!["9"]));
        assert!(r
            .uncertainties
            .iter()
            .any(|u| u.code == "virtual_link" && u.node_ids == vec!["7"]));
        assert!(r
            .uncertainties
            .iter()
            .any(|u| u.code == "subgraph" && u.node_ids == vec!["10"]));
        let sub_vae = r.models.iter().find(|m| m.in_subgraph).unwrap();
        assert_eq!(sub_vae.status, "missing");
        assert!(!sub_vae.replaceable);
        assert!(sub_vae.available_options.is_empty());

        let mut mixed = doc;
        mixed["nodes"][1]["type"] = json!("MissingInSub");
        let report = analyze_workflow_health(&mixed, Some("11"), Ok(oi.clone())).unwrap();
        assert_eq!(report.missing_nodes[0].node_ids, ["2", "10:1"]);
        assert!(!report.missing_nodes[0].in_subgraph);
        let mut registered = oi;
        registered.insert("MissingInSub".into(), json!({}));
        let report = analyze_workflow_health(&mixed, Some("11"), Ok(registered)).unwrap();
        assert!(report.missing_nodes.is_empty());
        assert!(report.registered_node_types.contains("MissingInSub"));
    }

    #[tokio::test]
    async fn online_mock_requires_exact_paths_skips_ok_options_and_ignores_plain_text_and_untrusted_props(
    ) {
        let oi_body = json!({
            "CheckpointLoaderSimple": {"input": {"required": {"ckpt_name": [["SDXL\\anime.safetensors", "alt.safetensors"]]}}},
            "VAELoader": {"input": {"required": {"vae_name": ["COMBO", {"options": ["local_vae.safetensors"]}]}}},
            "LoraLoader": {"input": {"required": {"lora_name": [["styles/ink.safetensors"]]}}},
            "CLIPTextEncode": {"input": {"required": {"text": ["STRING"]}}},
            "SaveImage": {"output_node": true, "input": {"required": {"filename_prefix": ["STRING"]}}}
        })
        .to_string();
        let endpoint = spawn_mock_object_info_server(oi_body);
        let oi = fetch_object_info(&HttpClientFactory::local_shared().unwrap(), &endpoint)
            .await
            .unwrap();

        let doc = parse_graph(json!({
            "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "SDXL/anime.safetensors"}},
            "2": {"class_type": "VAELoader", "inputs": {"vae_name": "missing_vae.safetensors"}},
            "3": {"class_type": "Power Lora Loader (rgthree)", "inputs": {
                "model": ["1", 0],
                "lora_001": {"on": true, "lora": "styles\\missing.safetensors", "strength": 0.7},
                "lora_002": {"on": false, "lora": "disabled.safetensors", "strength": 1.0}
            }},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "ckpt_name.safetensors"}},
            "5": {"class_type": "UntrustedPlugin", "inputs": {"image": ["4", 0]}, "properties": {"cnr_id": "evil-pkg", "aux_id": "https://evil.example/repo"}},
            "6": {"class_type": "SaveImage", "inputs": {"images": ["3", 0], "vae": ["2", 0], "extra": ["5", 0], "filename_prefix": "out"}}
        }));

        let r = analyze_workflow_health(&doc, None, Ok(oi)).unwrap();
        assert!(r.registered_node_types.contains("CheckpointLoaderSimple"));
        assert!(!r.registered_node_types.contains("UntrustedPlugin"));
        let ckpt = r.models.iter().find(|m| m.node_id == "1").unwrap();
        assert_eq!(ckpt.status, "missing");
        assert!(ckpt
            .available_options
            .iter()
            .any(|name| name.contains("anime.safetensors")));
        let vae = r.models.iter().find(|m| m.node_id == "2").unwrap();
        assert_eq!(vae.status, "missing");
        assert_eq!(vae.available_options, vec!["local_vae.safetensors"]);
        assert_eq!(r.models.iter().filter(|m| m.node_id == "3").count(), 1);
        assert!(!r.models.iter().any(|m| m.node_id == "4"));
        let untrusted = r
            .missing_nodes
            .iter()
            .find(|n| n.class_type == "UntrustedPlugin")
            .unwrap();
        assert!(untrusted.package_id.is_none());
        assert!(untrusted.candidates.is_empty());

        let offline = analyze_workflow_health(&doc, None, Err("连接被拒绝".into())).unwrap();
        assert!(!offline.comfy_online);
        assert!(offline.missing_nodes.is_empty());
        assert!(offline
            .models
            .iter()
            .all(|m| m.status == "unverified" && m.available_options.is_empty()));
    }

    #[test]
    fn replacements_only_patch_known_slots_and_explicit_model_fields() {
        let api_raw = json!({
            "prompt": {
                "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "old.safetensors"}},
                "2": {"class_type": "Power Lora Loader (rgthree)", "inputs": {
                    "lora_001": {"on": true, "lora": "old_lora.safetensors", "strength": 0.8},
                    "lora_002": {"on": false, "lora": "off.safetensors", "strength": 0.5}
                }},
                "3": {"class_type": "CLIPTextEncode", "inputs": {"text": "keep prompt"}}
            }
        })
        .to_string();
        let api_res = apply_model_replacements_in_memory(
            &api_raw,
            &[
                ModelReplacement {
                    id: "1::ckpt_name".into(),
                    node_id: "1".into(),
                    field: "ckpt_name".into(),
                    replacement: "new.safetensors".into(),
                },
                ModelReplacement {
                    id: "2::lora_001".into(),
                    node_id: "2".into(),
                    field: "lora_001".into(),
                    replacement: "new_lora.safetensors".into(),
                },
                ModelReplacement {
                    id: "2::lora_002".into(),
                    node_id: "2".into(),
                    field: "lora_002".into(),
                    replacement: "hack.safetensors".into(),
                },
                ModelReplacement {
                    id: "3::text".into(),
                    node_id: "3".into(),
                    field: "text".into(),
                    replacement: "overwritten".into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(api_res.applied_count, 2);
        assert_eq!(api_res.warnings.len(), 2);
        let api_out: Value = serde_json::from_str(&api_res.workflow_json).unwrap();
        assert_eq!(
            api_out["prompt"]["1"]["inputs"]["ckpt_name"],
            "new.safetensors"
        );
        assert_eq!(
            api_out["prompt"]["2"]["inputs"]["lora_001"]["lora"],
            "new_lora.safetensors"
        );
        assert_eq!(
            api_out["prompt"]["2"]["inputs"]["lora_002"]["lora"],
            "off.safetensors"
        );
        assert_eq!(api_out["prompt"]["3"]["inputs"]["text"], "keep prompt");

        let canvas_raw = json!({
            "nodes": [
                {"id": 2, "type": "DualCLIPLoader", "widgets_values": ["a.safetensors", "b.safetensors", "sdxl"]},
                {"id": 20, "type": "Power Lora Loader (rgthree)", "widgets_values": [
                    {}, {"on": true, "lora": "old.safetensors", "strength": 0.7}, {"on": false, "lora": "off.safetensors"}
                ]},
                {"id": 99, "type": "UnknownPlugin", "widgets_values": ["keep_text"]}
            ],
            "links": []
        })
        .to_string();
        let canvas_res = apply_model_replacements_in_memory(
            &canvas_raw,
            &[
                ModelReplacement {
                    id: "2::clip_name2".into(),
                    node_id: "2".into(),
                    field: "clip_name2".into(),
                    replacement: "new_b.safetensors".into(),
                },
                ModelReplacement {
                    id: "20::lora_widget:1".into(),
                    node_id: "20".into(),
                    field: "lora_widget:1".into(),
                    replacement: "new_l.safetensors".into(),
                },
                ModelReplacement {
                    id: "99::ckpt_name".into(),
                    node_id: "99".into(),
                    field: "ckpt_name".into(),
                    replacement: "bad.safetensors".into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(canvas_res.applied_count, 2);
        assert_eq!(canvas_res.warnings.len(), 1);
        let c_out: Value = serde_json::from_str(&canvas_res.workflow_json).unwrap();
        assert_eq!(c_out["nodes"][0]["widgets_values"][1], "new_b.safetensors");
        assert_eq!(
            c_out["nodes"][1]["widgets_values"][1]["lora"],
            "new_l.safetensors"
        );
        assert_eq!(c_out["nodes"][2]["widgets_values"][0], "keep_text");
    }

    #[test]
    fn legacy_checkpoint_replacement_preserves_config_widget() {
        let canvas = json!({"nodes":[{"id":3,"type":"CheckpointLoader",
            "widgets_values":["v1.yaml","old.safetensors"]}],"links":[]});
        let result = apply_model_replacements_in_memory(
            &canvas.to_string(),
            &[ModelReplacement {
                id: "3::ckpt_name".into(),
                node_id: "3".into(),
                field: "ckpt_name".into(),
                replacement: "new.safetensors".into(),
            }],
        )
        .unwrap();
        let copy: Value = serde_json::from_str(&result.workflow_json).unwrap();
        assert_eq!(
            copy["nodes"][0]["widgets_values"],
            json!(["v1.yaml", "new.safetensors"])
        );
    }

    #[test]
    fn offline_guide_contains_only_the_selected_output_without_prompt_text() {
        let doc = parse_graph(json!({
            "1":{"class_type":"CLIPTextEncode","inputs":{"text":"PRIVATE_FIXTURE"}},
            "2":{"class_type":"KSampler","inputs":{"positive":["1",0],"steps":24}},
            "3":{"class_type":"SaveImage","inputs":{"images":["2",0]}},
            "4":{"class_type":"UnrelatedPlugin","inputs":{}},
            "5":{"class_type":"PreviewImage","inputs":{"images":["4",0]}}
        }));
        let report = analyze_workflow_health(&doc, Some("3"), Err("offline".into())).unwrap();
        assert_eq!(report.guide.nodes.len(), 3);
        assert_eq!(report.guide.stages[0].steps, Some(24));
        let guide = serde_json::to_string(&report.guide).unwrap();
        assert!(!guide.contains("PRIVATE_FIXTURE") && !guide.contains("UnrelatedPlugin"));
    }

    #[test]
    fn dangling_api_link_is_reported_on_the_affected_output() {
        let graph = parse_graph(json!({
            "2":{"class_type":"SaveImage","inputs":{"images":["404",0]}}
        }));
        let report = analyze_workflow_health(&graph, Some("2"), Err("offline".into())).unwrap();
        assert!(report.uncertainties.iter().any(|u| u.code == "missing_link"
            && u.node_ids == ["2"]
            && u.message.contains("#404")));
    }

    #[test]
    fn safe_export_refuses_to_overwrite_existing_file() {
        let dir =
            std::env::temp_dir().join(format!("ekaki-doctor-export-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(sanitize_export_filename(Some("../repaired:flow")));
        write_new_file_no_overwrite(&path, b"{\"v\":1}").unwrap();
        let err = write_new_file_no_overwrite(&path, b"{\"v\":2}").unwrap_err();
        assert!(err.contains("已存在"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"v\":1}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
