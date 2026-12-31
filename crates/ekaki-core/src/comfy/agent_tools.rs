use super::api::extract_combo_options;
use super::custom_workflows::{describe_outputs_for_agent, parse_api_workflow, save_workflow_from_agent};
use super::error_dict::translate_comfy_error;
use super::output::endpoint_url;
use super::recipe_sync::Graph;
use crate::context::CoreContext;
use crate::network::HttpClientFactory;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

async fn fetch_json(url: url::Url, timeout_secs: u64) -> Result<Value, String> {
    let _permit = super::request_gate()
        .acquire()
        .await
        .map_err(|_| "ComfyUI 请求队列已关闭".to_string())?;
    let client = HttpClientFactory::local_shared()?;
    let resp = client
        .get(url)
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .send()
        .await
        .map_err(|e| format!("无法连接 ComfyUI：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("ComfyUI 返回 HTTP {}", resp.status().as_u16()));
    }
    resp.json::<Value>()
        .await
        .map_err(|e| format!("解析 ComfyUI JSON 响应失败：{e}"))
}

fn compact_input_spec(spec: &Value, max_combo: usize) -> Value {
    let Some(arr) = spec.as_array() else {
        return spec.clone();
    };
    let Some(first) = arr.first() else {
        return json!(null);
    };
    if first.is_array() {
        let options = extract_combo_options(spec);
        if options.len() > max_combo {
            let mut head: Vec<Value> = options[..max_combo].iter().map(|s| json!(s)).collect();
            head.push(json!(format!("...(+{} more)", options.len() - max_combo)));
            return json!({ "type": "COMBO", "options": head, "total": options.len() });
        }
        return json!({ "type": "COMBO", "options": options });
    }
    let meta = arr.get(1).and_then(Value::as_object);
    let mut obj = Map::new();
    obj.insert("type".into(), first.clone());
    if let Some(m) = meta {
        for key in ["default", "min", "max", "step", "tooltip"] {
            if let Some(val) = m.get(key) {
                obj.insert(key.into(), val.clone());
            }
        }
    }
    Value::Object(obj)
}

fn compact_node_info(class_type: &str, def: &Value, max_combo: usize) -> Value {
    let compact_group = |section: &Value| -> Map<String, Value> {
        let mut out = Map::new();
        if let Some(map) = section.as_object() {
            for (name, spec) in map {
                out.insert(name.clone(), compact_input_spec(spec, max_combo));
            }
        }
        out
    };
    json!({
        "class_type": class_type,
        "display_name": def["display_name"].as_str().unwrap_or(class_type),
        "category": def["category"].as_str().unwrap_or(""),
        "description": def["description"].as_str().unwrap_or(""),
        "required_inputs": compact_group(&def["input"]["required"]),
        "optional_inputs": compact_group(&def["input"]["optional"]),
        "outputs": def["output"].clone(),
        "output_name": def["output_name"].clone(),
    })
}

pub async fn query_comfy_nodes(
    endpoint: String,
    query: Option<String>,
    class_types: Option<Vec<String>>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let base = endpoint_url(&endpoint)?;
    let requested: Vec<String> = class_types
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let needle = query.unwrap_or_default().trim().to_ascii_lowercase();
    let cap = limit.unwrap_or(25).clamp(1, 50);

    if !requested.is_empty() && requested.len() <= 5 && needle.is_empty() {
        let mut nodes = Vec::new();
        for name in &requested {
            let mut url = base.clone();
            if let Ok(mut segs) = url.path_segments_mut() {
                segs.pop_if_empty().push("object_info").push(name);
            }
            if let Ok(body) = fetch_json(url, 8).await {
                if let Some(def) = body.get(name) {
                    nodes.push(compact_node_info(name, def, 80));
                }
            }
        }
        return Ok(json!({
            "total_registered": null,
            "matched": nodes.len(),
            "nodes": nodes,
        }));
    }

    let mut url = base;
    if let Ok(mut segs) = url.path_segments_mut() {
        segs.pop_if_empty().push("object_info");
    }
    let body = fetch_json(url, 12).await?;
    let Some(map) = body.as_object() else {
        return Err("ComfyUI /object_info 返回格式无效".into());
    };
    let mut keys: Vec<&String> = map.keys().collect();
    keys.sort();
    let total_registered = keys.len();
    let mut nodes = Vec::new();
    let mut matched = 0usize;
    let exact_set: std::collections::HashSet<&str> =
        requested.iter().map(String::as_str).collect();
    for key in keys {
        let def = &map[key];
        let matches = if !exact_set.is_empty() {
            exact_set.contains(key.as_str())
        } else if needle.is_empty() {
            true
        } else {
            key.to_ascii_lowercase().contains(&needle)
                || def["display_name"]
                    .as_str()
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .contains(&needle)
                || def["category"]
                    .as_str()
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .contains(&needle)
                || def["description"]
                    .as_str()
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .contains(&needle)
        };
        if !matches {
            continue;
        }
        matched += 1;
        if nodes.len() < cap {
            nodes.push(compact_node_info(key, def, if exact_set.is_empty() { 25 } else { 80 }));
        }
    }
    Ok(json!({
        "total_registered": total_registered,
        "matched": matched,
        "nodes": nodes,
    }))
}

pub async fn inspect_comfy_history(
    endpoint: String,
    prompt_id: Option<String>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let mut url = endpoint_url(&endpoint)?;
    let pid = prompt_id.unwrap_or_default().trim().to_owned();
    if !pid.is_empty() {
        if let Ok(mut segs) = url.path_segments_mut() {
            segs.pop_if_empty().push("history").push(&pid);
        }
    } else {
        if let Ok(mut segs) = url.path_segments_mut() {
            segs.pop_if_empty().push("history");
        }
        let max_items = limit.unwrap_or(5).clamp(1, 20);
        url.set_query(Some(&format!("max_items={max_items}")));
    }
    let body = fetch_json(url, 8).await?;
    let Some(map) = body.as_object() else {
        return Ok(json!({ "items": [] }));
    };
    let mut items = Vec::new();
    for (id, entry) in map {
        let status = &entry["status"];
        let mut execution_error = Value::Null;
        if let Some(messages) = status["messages"].as_array() {
            for msg in messages {
                if msg.get(0).and_then(Value::as_str) == Some("execution_error") {
                    if let Some(data) = msg.get(1) {
                        let node_type = data["node_type"].as_str().unwrap_or("UnknownNode");
                        let exc_type = data["exception_type"].as_str().unwrap_or("ExecutionError");
                        let exc_msg = data["exception_message"].as_str().unwrap_or("");
                        let tb: Vec<String> = data["traceback"]
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .rev()
                                    .take(20)
                                    .collect::<Vec<_>>()
                                    .into_iter()
                                    .rev()
                                    .map(str::to_owned)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let friendly = translate_comfy_error(&format!(
                            "[{node_type}] {exc_type}: {exc_msg}"
                        ));
                        execution_error = json!({
                            "node_id": data["node_id"].clone(),
                            "node_type": node_type,
                            "exception_type": exc_type,
                            "exception_message": exc_msg,
                            "traceback": tb,
                            "friendly": friendly,
                        });
                    }
                }
            }
        }
        let mut outputs = Map::new();
        if let Some(out_map) = entry["outputs"].as_object() {
            for (nid, out_val) in out_map {
                let files: Vec<String> = out_val["images"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|img| img["filename"].as_str().map(str::to_owned))
                    .collect();
                if !files.is_empty() {
                    outputs.insert(nid.clone(), json!(files));
                }
            }
        }
        items.push(json!({
            "prompt_id": id,
            "status_str": status["status_str"].clone(),
            "completed": status["completed"].as_bool().unwrap_or(false),
            "execution_error": execution_error,
            "outputs": outputs,
        }));
    }
    Ok(json!({ "items": items }))
}

fn validate_graph_against_object_info(
    graph: &Graph,
    object_info: Option<&Map<String, Value>>,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut missing_nodes = Vec::new();

    for (nid, node) in graph {
        let Some(class_type) = node["class_type"].as_str().filter(|s| !s.is_empty()) else {
            errors.push(format!("节点 #{nid} 缺少有效的 class_type。"));
            continue;
        };
        let Some(inputs) = node["inputs"].as_object() else {
            errors.push(format!("节点 #{nid} ({class_type}) 缺少 inputs 对象。"));
            continue;
        };
        for (input_name, val) in inputs {
            if let Some(arr) = val.as_array() {
                if arr.len() == 2 && arr[0].is_string() && arr[1].is_u64() {
                    let src_id = arr[0].as_str().unwrap();
                    let slot = arr[1].as_u64().unwrap() as usize;
                    let Some(src_node) = graph.get(src_id) else {
                        errors.push(format!(
                            "节点 #{nid}.{input_name} 指向不存在的上游节点 #{src_id}。"
                        ));
                        continue;
                    };
                    if let Some(info) = object_info {
                        if let Some(src_class) = src_node["class_type"].as_str() {
                            if let Some(src_def) = info.get(src_class) {
                                let out_count = src_def["output"].as_array().map_or(0, Vec::len);
                                if out_count > 0 && slot >= out_count {
                                    errors.push(format!(
                                        "节点 #{nid}.{input_name} 连接了 #{src_id} ({src_class}) 越界的输出槽 {slot}（有效 0..{}）。",
                                        out_count - 1
                                    ));
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(info) = object_info {
            let Some(def) = info.get(class_type) else {
                if !missing_nodes.contains(&class_type.to_owned()) {
                    missing_nodes.push(class_type.to_owned());
                }
                errors.push(format!("节点 #{nid} 使用了当前 ComfyUI 未安装的节点类型：{class_type}。"));
                continue;
            };
            if let Some(required) = def["input"]["required"].as_object() {
                for (req_name, spec) in required {
                    match inputs.get(req_name) {
                        None => {
                            errors.push(format!(
                                "节点 #{nid} ({class_type}) 缺少必填输入：{req_name}。"
                            ));
                        }
                        Some(val) if val.is_string() => {
                            let options = extract_combo_options(spec);
                            if !options.is_empty() {
                                let chosen = val.as_str().unwrap();
                                if !options.iter().any(|opt| opt == chosen) {
                                    let sample: Vec<&str> =
                                        options.iter().take(12).map(String::as_str).collect();
                                    errors.push(format!(
                                        "节点 #{nid} ({class_type}).{req_name} 的值「{chosen}」不在可选项中。示例有效值：{}",
                                        sample.join("、")
                                    ));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    if object_info.is_none() {
        warnings.push("当前未连上目标 ComfyUI /object_info，仅执行了离线图结构校验。".into());
    }
    (errors, warnings, missing_nodes)
}

pub async fn validate_and_save_workflow(
    app: CoreContext,
    endpoint: String,
    id: Option<String>,
    name: String,
    workflow_json: String,
    output_id: Option<String>,
    bindings: Option<Value>,
    validate_only: Option<bool>,
) -> Result<Value, String> {
    let graph = match parse_api_workflow(&workflow_json) {
        Ok(g) => g,
        Err(err) => {
            return Ok(json!({
                "valid": false,
                "saved": Value::Null,
                "comfy_online": false,
                "errors": [err],
                "warnings": [],
                "missing_nodes": [],
                "detected_output_id": Value::Null,
                "detected_bindings": {},
            }));
        }
    };

    let object_info_resp = match endpoint_url(&endpoint) {
        Ok(mut url) => {
            if let Ok(mut segs) = url.path_segments_mut() {
                segs.pop_if_empty().push("object_info");
            }
            fetch_json(url, 8).await.ok()
        }
        Err(_) => None,
    };
    let object_info = object_info_resp.as_ref().and_then(Value::as_object);
    let comfy_online = object_info.is_some();

    let (mut errors, warnings, missing_nodes) =
        validate_graph_against_object_info(&graph, object_info);

    let outputs = describe_outputs_for_agent(&graph);
    let (detected_output_id, detected_bindings) = if let Some(selected) = output_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .and_then(|oid| outputs.iter().find(|o| o.node_id == oid))
        .or_else(|| outputs.first())
    {
        let mut auto_map: BTreeMap<String, Value> = BTreeMap::new();
        for (field, candidates) in &selected.fields {
            if let [single] = candidates.as_slice() {
                auto_map.insert(field.clone(), json!(single));
            }
        }
        if let Some(extra) = bindings.as_ref().and_then(Value::as_object) {
            for (k, v) in extra {
                auto_map.insert(k.clone(), v.clone());
            }
        }
        (Some(selected.node_id.clone()), Value::Object(auto_map.into_iter().collect()))
    } else {
        if validate_only != Some(true) {
            errors.push("未找到可用的 SaveImage 输出节点，请在工作流中添加 SaveImage 并设置 filename_prefix。".into());
        }
        (None, json!({}))
    };

    if validate_only == Some(true) || !errors.is_empty() {
        return Ok(json!({
            "valid": errors.is_empty(),
            "saved": Value::Null,
            "comfy_online": comfy_online,
            "errors": errors,
            "warnings": warnings,
            "missing_nodes": missing_nodes,
            "detected_output_id": detected_output_id,
            "detected_bindings": detected_bindings,
        }));
    }

    let resolved_out = detected_output_id.clone().unwrap_or_default();
    let saved = save_workflow_from_agent(
        &app,
        id,
        name,
        workflow_json,
        resolved_out.clone(),
        detected_bindings.clone(),
    )?;
    Ok(json!({
        "valid": true,
        "saved": saved,
        "comfy_online": comfy_online,
        "errors": [],
        "warnings": warnings,
        "missing_nodes": [],
        "detected_output_id": resolved_out,
        "detected_bindings": detected_bindings,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_links_slots_required_inputs_and_combos() {
        let info: Map<String, Value> = serde_json::from_value(json!({
            "CheckpointLoaderSimple": {
                "input": { "required": { "ckpt_name": [["a.safetensors", "b.safetensors"]] } },
                "output": ["MODEL", "CLIP", "VAE"]
            },
            "CLIPTextEncode": {
                "input": { "required": { "text": ["STRING"], "clip": ["CLIP"] } },
                "output": ["CONDITIONING"]
            }
        }))
        .unwrap();

        let bad_graph: Graph = serde_json::from_value(json!({
            "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "missing.safetensors" } },
            "2": { "class_type": "CLIPTextEncode", "inputs": { "clip": ["1", 5] } },
            "3": { "class_type": "NoSuchNode", "inputs": { "x": ["99", 0] } }
        }))
        .unwrap();

        let (errors, warnings, missing) = validate_graph_against_object_info(&bad_graph, Some(&info));
        assert!(warnings.is_empty());
        assert_eq!(missing, vec!["NoSuchNode".to_owned()]);
        assert!(errors.iter().any(|e| e.contains("missing.safetensors")));
        assert!(errors.iter().any(|e| e.contains("越界的输出槽 5")));
        assert!(errors.iter().any(|e| e.contains("缺少必填输入：text")));
        assert!(errors.iter().any(|e| e.contains("不存在的上游节点 #99")));

        let good_graph: Graph = serde_json::from_value(json!({
            "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "a.safetensors" } },
            "2": { "class_type": "CLIPTextEncode", "inputs": { "text": "cat", "clip": ["1", 1] } }
        }))
        .unwrap();
        let (ok_errors, _, ok_missing) = validate_graph_against_object_info(&good_graph, Some(&info));
        assert!(ok_errors.is_empty(), "{ok_errors:?}");
        assert!(ok_missing.is_empty());
    }
}
