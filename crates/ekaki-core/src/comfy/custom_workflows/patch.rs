use super::*;
use crate::comfy::{normalize_endpoint, ws, ComfyState};
use crate::network::HttpClientFactory;
use std::sync::Mutex;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowPatch {
    scale: Option<f64>,
    denoise: Option<f64>,
    sharpen: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchPreview {
    workflow_json: String,
    outputs: Vec<WorkflowOutput>,
    changes: Vec<String>,
}

fn output_graph(raw: &str, output: &str) -> Result<Graph, String> {
    let graph = parse_api_workflow(raw)?;
    let save = graph
        .get(output)
        .filter(|n| n["class_type"] == "SaveImage" && n["inputs"]["filename_prefix"].is_string())
        .ok_or("请选择有效的保存图片节点。")?;
    if link(&save["inputs"]["images"]).is_none() {
        return Err(format!("保存节点 #{output} 没有图像连线。"));
    }
    for (id, node) in upstream(&graph, (output, 0), false) {
        for (field, value) in node["inputs"].as_object().unwrap() {
            if let Some((source, _)) = link(value) {
                if !graph.contains_key(source) {
                    return Err(format!(
                        "节点 #{id} 的 {field} 指向不存在的节点 #{source}。"
                    ));
                }
            }
        }
    }
    Ok(graph)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParameterEdit {
    node_id: String,
    input: String,
    value: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunedWorkflow {
    workflow_json: String,
    outputs: Vec<WorkflowOutput>,
}

fn tune(raw: &str, output: &str, edits: Vec<ParameterEdit>) -> Result<TunedWorkflow, String> {
    let mut graph = output_graph(raw, output)?;
    let selected = describe_outputs(&graph)
        .into_iter()
        .find(|item| item.node_id == output)
        .unwrap();
    let mut editable: HashSet<_> = selected
        .fields
        .values()
        .flatten()
        .chain(&selected.extras)
        .map(|c| (&c.binding.node_id, &c.binding.input))
        .collect();
    for ParameterEdit {
        node_id,
        input,
        value,
    } in &edits
    {
        let label = format!("#{node_id}.{input}");
        if !editable.remove(&(node_id, input)) {
            return Err(format!("{label} 不在当前输出的可调项中，或被重复修改。"));
        }
        let target = &mut graph.get_mut(node_id).unwrap()["inputs"][input];
        let integer = |min, max| {
            value
                .parse::<u64>()
                .ok()
                .filter(|n| (min..=max).contains(n))
                .map(Value::from)
                .ok_or_else(|| format!("{label} 请输入 {min} 到 {max} 之间的整数。"))
        };
        let decimal = |min, max| {
            value
                .parse::<f64>()
                .ok()
                .filter(|n| (min..=max).contains(n))
                .map(Value::from)
                .ok_or_else(|| format!("{label} 请输入 {min} 到 {max} 之间的数值。"))
        };
        *target = match input.as_str() {
            "seed" | "noise_seed" => integer(0, u64::MAX)?,
            "steps" => integer(1, 10000)?,
            "width" | "height" => integer(16, 16384)?,
            "cfg" => decimal(0., 100.)?,
            "denoise" => decimal(0., 1.)?,
            "scale_by" => decimal(0.01, 8.)?,
            "alpha" => decimal(0., 5.)?,
            "strength_model" | "strength_clip" => decimal(-100., 100.)?,
            _ => Value::String(value.clone()),
        };
    }
    Ok(TunedWorkflow {
        workflow_json: serde_json::to_string(&graph).map_err(|e| e.to_string())?,
        outputs: describe_outputs(&graph),
    })
}

pub async fn apply_workflow_parameters(
    workflow_json: String,
    output_id: String,
    edits: Vec<ParameterEdit>,
) -> Result<TunedWorkflow, String> {
    tune(&workflow_json, &output_id, edits)
}

fn preview(raw: &str, output: &str, patch: WorkflowPatch) -> Result<PatchPreview, String> {
    let mut graph = output_graph(raw, output)?;
    let mut image = graph[output]["inputs"]["images"].clone();
    let source = image[0].as_str().unwrap().to_owned();
    let mut changes = Vec::new();
    let mut next = 1;
    let mut add = |graph: &mut Graph, class: &str, inputs: Value, description: String| {
        while graph.contains_key(&next.to_string()) {
            next += 1;
        }
        let id = next.to_string();
        changes.push(format!("#{id} {description}"));
        graph.insert(id.clone(), json!({"class_type":class,"inputs":inputs}));
        json!([id, 0])
    };
    if let Some(scale) = patch.scale {
        if !(1.01..=2.0).contains(&scale) {
            return Err("放大倍率须在 1.01 到 2 之间。".into());
        }
        image = add(
            &mut graph,
            "ImageScaleBy",
            json!({
                "image":image,"upscale_method":"lanczos","scale_by":scale
            }),
            format!("Lanczos 放大 {scale} 倍"),
        );
    }
    if let Some(denoise) = patch.denoise {
        if !(0.01..=1.0).contains(&denoise) {
            return Err("重绘强度须在 0.01 到 1 之间。".into());
        }
        let decode = &graph[&source];
        let hint = "追加二采需要保存节点直接连接 VAEDecode，且上游为 KSampler。请改选输出或只使用放大、锐化。";
        if decode["class_type"] != "VAEDecode" || link(&decode["inputs"]["vae"]).is_none() {
            return Err(hint.into());
        }
        let (sampler_id, sampler) = linked_to(&graph, decode, "samples")?;
        if sampler["class_type"] != "KSampler" {
            return Err(hint.into());
        }
        let mut inputs = sampler["inputs"].clone();
        let vae = decode["inputs"]["vae"].clone();
        let description = format!("沿用 #{sampler_id} 追加采样，重绘强度 {denoise}");
        inputs["latent_image"] = add(
            &mut graph,
            "VAEEncode",
            json!({"pixels":image,"vae":vae}),
            "重新编码图像".into(),
        );
        inputs["denoise"] = json!(denoise);
        let sampled = add(&mut graph, "KSampler", inputs, description);
        image = add(
            &mut graph,
            "VAEDecode",
            json!({"samples":sampled,"vae":vae}),
            "解码二采结果".into(),
        );
    }
    if let Some(alpha) = patch.sharpen {
        if !(0.01..=2.0).contains(&alpha) {
            return Err("锐化强度须在 0.01 到 2 之间。".into());
        }
        image = add(
            &mut graph,
            "ImageSharpen",
            json!({
                "image":image,"sharpen_radius":1,"sigma":1.0,"alpha":alpha
            }),
            format!("锐化，强度 {alpha}"),
        );
    }
    if changes.is_empty() {
        return Err("请至少选择一种改动。".into());
    }
    changes.push(format!(
        "保存节点 #{output} 的图像来源从 #{source} 改为 #{}",
        image[0].as_str().unwrap()
    ));
    graph.get_mut(output).unwrap()["inputs"]["images"] = image;
    Ok(PatchPreview {
        outputs: describe_outputs(&graph),
        workflow_json: serde_json::to_string(&graph).map_err(|e| e.to_string())?,
        changes,
    })
}

pub async fn preview_workflow_patch(
    workflow_json: String,
    output_id: String,
    patch: WorkflowPatch,
) -> Result<PatchPreview, String> {
    preview(&workflow_json, &output_id, patch)
}

fn trial_graph(raw: &str, output: &str) -> Result<Value, String> {
    let mut graph = Value::Object(output_graph(raw, output)?);
    prepare_single_image(&mut graph, Some(output))?;
    graph[output]["inputs"]["filename_prefix"] = json!(format!("ekaki/trials/{}", Uuid::new_v4()));
    Ok(graph)
}

pub async fn queue_workflow_trial(
    app: CoreContext,
    state: &Mutex<ComfyState>,
    endpoint: String,
    workflow_json: String,
    output_id: String,
    shot_id: String,
) -> Result<String, String> {
    let endpoint = normalize_endpoint(&endpoint);
    let client = HttpClientFactory::local_shared()?;
    let graph = trial_graph(&workflow_json, &output_id)?;
    preflight(&client, &endpoint, &graph, &output_id).await?;
    let queued = ws::submit_graph(
        app,
        state,
        client,
        endpoint,
        shot_id,
        graph,
        Some(output_id),
        None,
        None,
    )
    .await?;
    Ok(queued.prompt_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    const ANIMA: &str = include_str!("../../../../../workflows/anima_txt2img.json");

    fn edit(node: &str, input: &str, value: &str) -> ParameterEdit {
        ParameterEdit {
            node_id: node.into(),
            input: input.into(),
            value: value.into(),
        }
    }

    #[test]
    fn tunes_individual_passes_without_touching_links_or_other_outputs() {
        let mut graph = parse_api_workflow(ANIMA).unwrap();
        graph.insert("other".into(), graph["9"].clone());
        graph.insert("ink".into(), json!({"class_type":"LoraLoader","inputs":{
            "model":["1",0],"lora_name":"ink.safetensors","strength_model":0.9,"strength_clip":["weight",0]
        }}));
        graph.insert(
            "weight".into(),
            json!({"class_type":"PrimitiveFloat","inputs":{"value":0.7}}),
        );
        graph.get_mut("7").unwrap()["inputs"]["model"] = json!(["ink", 0]);
        let raw = preview(
            &serde_json::to_string(&graph).unwrap(),
            "9",
            WorkflowPatch {
                scale: Some(1.5),
                denoise: Some(0.25),
                sharpen: Some(0.4),
            },
        )
        .unwrap()
        .workflow_json;
        let copy = tune(
            &raw,
            "9",
            vec![
                edit("4", "text", "sunset"),
                edit("6", "width", "768"),
                edit("7", "seed", &u64::MAX.to_string()),
                edit("12", "steps", "9"),
                edit("12", "denoise", "0.35"),
                edit("ink", "strength_model", "-0.25"),
                edit("10", "scale_by", "1.25"),
                edit("14", "alpha", "0.55"),
            ],
        )
        .unwrap();
        let trial = trial_graph(&copy.workflow_json, "9").unwrap();
        let output = copy.outputs.iter().find(|o| o.node_id == "9").unwrap();
        assert_eq!(
            output.fields[&Field::Seed]
                .iter()
                .find(|c| c.binding.node_id == "7")
                .unwrap()
                .current,
            u64::MAX.to_string()
        );
        assert_eq!(trial["4"]["inputs"]["text"], "sunset");
        assert_eq!(trial["6"]["inputs"]["width"], 768);
        assert_eq!(trial["7"]["inputs"]["steps"], 20);
        assert_eq!(trial["7"]["inputs"]["seed"], u64::MAX);
        assert_eq!(trial["12"]["inputs"]["seed"], 1);
        assert_eq!(trial["12"]["inputs"]["steps"], 9);
        assert_eq!(trial["12"]["inputs"]["denoise"], 0.35);
        assert_eq!(trial["10"]["inputs"]["scale_by"], 1.25);
        assert_eq!(trial["14"]["inputs"]["alpha"], 0.55);
        assert_eq!(trial["ink"]["inputs"]["strength_model"], -0.25);
        assert_eq!(
            trial["ink"]["inputs"]["strength_clip"],
            json!(["weight", 0])
        );
        let directory = std::env::temp_dir().join(format!("ekaki-tuned-{}", Uuid::new_v4()));
        let saved = save_workflow(
            &directory,
            SaveInput {
                source_canvas_json: None,
                id: None,
                template: None,
                name: "调参副本".into(),
                workflow_json: copy.workflow_json.clone(),
                output_id: "9".into(),
                bindings: Bindings::new(),
            },
        )
        .unwrap();
        let restored = read_workflow_for_edit(&directory, &saved.id).unwrap();
        assert_eq!(restored.workflow_json, copy.workflow_json);
        fs::remove_dir_all(directory).unwrap();
        assert!(tune(&raw, "other", vec![edit("12", "steps", "4")]).is_err());
        for invalid in [
            edit("ink", "strength_clip", "1"),
            edit("7", "seed", "18446744073709551616"),
            edit("7", "cfg", "NaN"),
            edit("7", "steps", "2.5"),
            edit("6", "width", "15"),
            edit("12", "denoise", "1.1"),
            edit("9", "filename_prefix", "other"),
        ] {
            assert!(tune(&raw, "9", vec![invalid]).is_err());
        }
        assert!(tune(
            &raw,
            "9",
            vec![edit("7", "steps", "3"), edit("7", "steps", "5")]
        )
        .is_err());
    }

    #[test]
    fn patch_is_local_to_the_selected_save_and_trial_only_limits_its_copy() {
        let mut original = parse_api_workflow(ANIMA).unwrap();
        original.insert("10".into(), original["9"].clone());
        original.get_mut("6").unwrap()["inputs"]["batch_size"] = json!(4);
        original.get_mut("7").unwrap()["inputs"]["seed"] = json!(u64::MAX);
        let raw = serde_json::to_string(&original).unwrap();
        let plan = WorkflowPatch {
            scale: Some(1.5),
            denoise: Some(0.3),
            sharpen: Some(0.5),
        };
        let result = preview(&raw, "9", plan).unwrap();
        let copy = parse_api_workflow(&result.workflow_json).unwrap();
        assert_eq!(result.outputs.len(), 2);
        for (id, node) in &original {
            if id != "9" {
                assert_eq!(copy[id], *node);
            }
        }
        assert_eq!(copy["11"]["inputs"]["image"], json!(["8", 0]));
        assert_eq!(copy["13"]["inputs"]["seed"], u64::MAX);
        assert_eq!(copy["13"]["inputs"]["denoise"], 0.3);
        assert_eq!(copy["9"]["inputs"]["images"], json!(["15", 0]));
        let trial = trial_graph(&result.workflow_json, "9").unwrap();
        assert_eq!(trial["6"]["inputs"]["batch_size"], 1);
        assert_eq!(trial["16"]["class_type"], "ImageFromBatch");
        assert_eq!(copy["6"]["inputs"]["batch_size"], 4);
        assert_eq!(parse_api_workflow(&raw).unwrap(), original);
    }

    #[test]
    fn refuses_unsupported_or_broken_edits() {
        let plan = || WorkflowPatch {
            scale: None,
            denoise: Some(0.3),
            sharpen: None,
        };
        assert!(preview(ANIMA, "8", plan()).is_err());
        assert!(preview(
            ANIMA,
            "9",
            WorkflowPatch {
                scale: Some(8.0),
                ..plan()
            }
        )
        .is_err());
        assert!(preview(&ANIMA.replace("VAEDecode", "CustomDecode"), "9", plan()).is_err());
        assert!(preview(
            &ANIMA
                .replace("UNETLoader", "CustomLoader")
                .replace("[\"1\", 0]", "[\"99\", 0]"),
            "9",
            plan()
        )
        .is_err());
        assert!(
            serde_json::from_value::<WorkflowPatch>(json!({"class_type":"CustomNode"})).is_err()
        );
    }
}
