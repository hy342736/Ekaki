use super::*;
use crate::comfy::output::endpoint_url;
use crate::network::{is_loopback, HttpClientFactory};

#[derive(Deserialize)]
struct NativeSnapshot {
    workflow: Graph,
    output: Graph,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeDraft {
    workflow_json: String,
    source_canvas_json: String,
    outputs: Vec<WorkflowOutput>,
}

fn decode(bytes: &[u8]) -> Result<BridgeDraft, String> {
    let NativeSnapshot { workflow, output } =
        serde_json::from_slice(bytes).map_err(|e| format!("Bridge 快照格式无效：{e}"))?;
    if !workflow
        .get("nodes")
        .and_then(Value::as_array)
        .is_some_and(|nodes| !nodes.is_empty())
    {
        return Err("Bridge 快照缺少原生画布。".into());
    }
    let outputs = describe_outputs(api_graph(&output)?);
    Ok(BridgeDraft {
        workflow_json: Value::Object(output).to_string(),
        source_canvas_json: Value::Object(workflow).to_string(),
        outputs,
    })
}

async fn receive(endpoint: &str) -> Result<BridgeDraft, String> {
    let url = endpoint_url(endpoint)?;
    if !is_loopback(&url) {
        return Err("Bridge 只接收本机 ComfyUI 画布，请使用 localhost 或回环地址。".into());
    }
    let response = HttpClientFactory::local_shared()?
        .post(format!(
            "{}/ekaki/bridge/receive",
            url.as_str().trim_end_matches('/')
        ))
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("无法连接本机 ComfyUI，请检查服务和地址。{e}"))?;
    match response.status().as_u16() {
        200 => decode(&response.bytes().await.map_err(|e| format!("读取画布失败：{e}"))?),
        204 => Err("没有待接收的画布。请在 ComfyUI 的「文件」菜单选择「发送当前画布到 Ekaki」，5 分钟内接收。".into()),
        404 | 405 => Err("未检测到 Ekaki Bridge。请将 comfyui/ekaki_bridge 放入 ComfyUI 的 custom_nodes 目录，重启 ComfyUI 并刷新画布。".into()),
        status => Err(format!("接收画布失败，Bridge 返回 HTTP {status}。")),
    }
}

pub async fn receive_bridge_workflow(endpoint: String) -> Result<BridgeDraft, String> {
    receive(&endpoint).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_only_and_requires_a_pair_of_valid_graphs() {
        assert!(receive("http://192.0.2.1:8188")
            .await
            .err()
            .unwrap()
            .contains("本机"));
        assert!(decode(br#"{"workflow":{},"output":{}}"#).is_err());
        assert!(decode(
            br#"{"workflow":{"nodes":[]},"output":{"1":{"class_type":"SaveImage","inputs":{}}}}"#
        )
        .is_err());
        assert!(
            decode(br#"{"workflow":{"nodes":[{"id":1}]},"output":{"1":{"inputs":{}}}}"#).is_err()
        );
    }

    #[test]
    fn keeps_native_canvas_separate_from_the_editable_execution_graph() {
        let canvas = json!({"nodes":[{"id":1,"type":"CustomImage","widgets_values":[{"on":true}]},
            {"id":2,"type":"SaveImage","inputs":[{"name":"images","link":1}],"widgets_values":["test"]}],
            "links":[[1,1,0,2,0,"IMAGE"]],"groups":[{"title":"original"}]});
        let output = json!({"1":{"class_type":"CustomImage","inputs":{"seed":u64::MAX}},
            "2":{"class_type":"SaveImage","inputs":{"filename_prefix":"test","images":["1",0]}}});
        let pair = json!({"workflow":canvas,"output":output});
        let draft = decode(&serde_json::to_vec(&pair).unwrap()).unwrap();
        assert!(parse_api_workflow(&draft.source_canvas_json).is_err());
        assert_eq!(draft.outputs[0].node_id, "2");
        let dir = std::env::temp_dir().join(format!("ekaki-bridge-{}", Uuid::new_v4()));
        let saved = save_workflow(
            &dir,
            SaveInput {
                template: None,
                id: None,
                name: "Bridge".into(),
                workflow_json: draft.workflow_json,
                source_canvas_json: Some(draft.source_canvas_json),
                output_id: "2".into(),
                bindings: Bindings::new(),
            },
        )
        .unwrap();
        let edited = read_workflow_for_edit(&dir, &saved.id).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&edited.workflow_json).unwrap(),
            output
        );
        assert_eq!(
            serde_json::from_str::<Value>(&edited.source_canvas_json.unwrap()).unwrap(),
            canvas
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
