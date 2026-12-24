use super::*;
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::{
    net::TcpListener,
    time::{timeout, Duration},
};
use tokio_tungstenite::{connect_async, tungstenite::client::IntoClientRequest};

struct Server {
    base: String,
    client: reqwest::Client,
    ctx: CoreContext,
    _root: tempfile::TempDir,
}

impl Server {
    async fn start() -> Self {
        let root = tempfile::tempdir().unwrap();
        let ctx = CoreContext::new(
            root.path().join("data"),
            root.path().join("config"),
            root.path().join("logs"),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = router(ctx.clone(), "test");
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            ctx,
            base,
            client: reqwest::Client::builder().no_proxy().build().unwrap(),
            _root: root,
        }
    }
    fn post(&self, path: &str) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}{path}", self.base))
            .bearer_auth("test")
    }
    async fn rpc(&self, name: &str, args: Value) -> reqwest::Response {
        self.post(&format!("/rpc/{name}"))
            .json(&args)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
    }
}

#[tokio::test]
async fn health_requires_token() {
    let s = Server::start().await;
    for path in [
        "/events",
        "/media/comfy-output",
        "/media/image-output/a.png",
    ] {
        assert_eq!(
            s.client
                .get(format!("{}{path}", s.base))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
    }
    for path in ["/rpc/get_log_dir", "/stream/llm"] {
        assert_eq!(
            s.client
                .post(format!("{}{path}", s.base))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
    }
    let url = format!("{}/health", s.base);
    assert_eq!(s.client.get(&url).send().await.unwrap().status(), 401);
    assert_eq!(
        s.client
            .get(&url)
            .bearer_auth("wrong")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let response = s.client.get(&url).bearer_auth("test").send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"ok":true,"version":1})
    );
}

#[tokio::test]
async fn rpc_contract() {
    let s = Server::start().await;
    assert_eq!(
        s.post("/rpc/get_log_dir")
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        json!(s.ctx.log_dir)
    );
    let unknown = s.post("/rpc/missing").send().await.unwrap();
    assert_eq!(unknown.status(), 404);
    assert_eq!(
        unknown.json::<Value>().await.unwrap(),
        json!({"error":"未知核心命令：missing"})
    );
    let invalid = s
        .post("/rpc/prepare_custom_workflow")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(invalid.status(), 400);
    assert!(invalid.json::<Value>().await.unwrap()["error"].is_string());
    let compiled=s.rpc("compile_model_recipe",json!({"request":{"model":"anima.safetensors","model_kind":"unet","install_path":"","profile_override":"anima","positive":"sky","negative":""}})).await.json::<Value>().await.unwrap();
    assert_eq!(compiled["profile"]["id"], "anima");
}

#[tokio::test]
async fn gallery_survives_workspace_save() {
    let s = Server::start().await;
    let mut library = json!({"projects":[],"sessions":[],"activeSessionId":"a","preferences":{},"recipes":[],"gallery":[{"id":"shot","sessionId":"a","output":{"filename":"test.png","subfolder":""}}]});
    let saved = s
        .rpc("save_studio_library", json!({"library":library}))
        .await;
    assert_eq!(saved.json::<Value>().await.unwrap(), Value::Null);
    library["gallery"] = json!([]);
    library["activeSessionId"] = json!("b");
    s.rpc(
        "save_studio_library",
        json!({"library":library,"galleryUnchanged":true}),
    )
    .await;
    let loaded = s
        .rpc("load_studio_library", json!({}))
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(loaded["gallery"][0]["id"], "shot");
    assert_eq!(loaded["activeSessionId"], "b");
}

#[tokio::test]
async fn png_response_and_media_paths() {
    let s = Server::start().await;
    let mut png = Vec::new();
    png::Encoder::new(&mut png, 1, 1)
        .write_header()
        .unwrap()
        .write_image_data(&[1])
        .unwrap();
    let response=s.rpc("write_card_png",json!({"pngBytes":png,"card":{"schema_version":"1.0","type":"style","name":"Sky","trigger_word":"blue","id":"1"}})).await;
    assert_eq!(
        response.headers()["content-type"],
        "application/octet-stream"
    );
    assert!(response
        .bytes()
        .await
        .unwrap()
        .starts_with(b"\x89PNG\r\n\x1a\n"));
    let root = s.ctx.data_dir.join("image-output");
    std::fs::create_dir_all(&root).unwrap();
    let name = format!("{}.png", uuid::Uuid::new_v4());
    std::fs::write(root.join(&name), &png).unwrap();
    s.rpc(
        "set_comfy_output_root",
        json!({"endpoint":"http://127.0.0.1:8188","path":root}),
    )
    .await;
    for path in [
        format!("image-output/{name}"),
        format!("comfy-output?filename={name}&endpoint=http://127.0.0.1:8188"),
    ] {
        let response = s
            .client
            .get(format!("{}/media/{path}", s.base))
            .bearer_auth("test")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], "image/png");
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.bytes().await.unwrap(), png);
    }
    for path in [
        "comfy-output?filename=..%2Fsecret.png",
        "image-output/..%2Fsecret.png",
        "comfy-output?filename=test.png&endpoint=https://example.com",
    ] {
        let res = s
            .client
            .get(format!("{}/media/{path}", s.base))
            .bearer_auth("test")
            .send()
            .await
            .unwrap();
        assert!(matches!(res.status().as_u16(), 400 | 404));
    }
}

#[tokio::test]
async fn websocket_delivers_comfy_event() {
    let s = Server::start().await;
    let mut req = format!("{}/events", s.base.replace("http:", "ws:"))
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("authorization", "Bearer test".parse().unwrap());
    let (mut ws, _) = connect_async(req).await.unwrap();
    comfy::ws::emit_interrupted(&s.ctx, "shot", "prompt");
    let frame = timeout(Duration::from_secs(3), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let event: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert_eq!(event["event"], "comfy:error");
    assert_eq!(event["payload"]["shot_id"], "shot");
}

#[tokio::test]
async fn stream_validates_forwards_and_cancels() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let s = Server::start().await;
    let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", upstream.local_addr().unwrap());
    std::fs::create_dir_all(&s.ctx.config_dir).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let catalog = json!({
        "planner":id,
        "llm":[{"id":id,"name":"local","config":{
            "base_url":base,"model":"test","api":"openai-responses"
        }}],
        "images":[]
    });
    std::fs::write(
        s.ctx.config_dir.join("api-services.json"),
        catalog.to_string(),
    )
    .unwrap();
    let request = |model: &str| {
        s.post("/stream/llm")
            .json(&json!({"url":format!("{base}/responses"),"body":{"model":model}}))
    };
    assert_eq!(request("wrong").send().await.unwrap().status(), 400);
    let mock = tokio::spawn(async move {
        let (mut socket, _) = upstream.accept().await.unwrap();
        let mut buf = [0; 4096];
        socket.read(&mut buf).await.unwrap();
        socket.write_all(b"HTTP/1.1 400 Bad Request\r\ncontent-type: text/event-stream\r\nx-codex-turn-state: next\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n").await.unwrap();
        while socket.read(&mut buf).await.is_ok_and(|n| n > 0) {}
    });
    let mut response = request("test")
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["x-upstream-status"], "400");
    assert_eq!(
        response.headers()["x-upstream-content-type"],
        "text/event-stream"
    );
    assert_eq!(response.headers()["x-codex-turn-state"], "next");
    assert_eq!(response.chunk().await.unwrap().unwrap(), "hello");
    drop(response);
    timeout(Duration::from_secs(3), mock)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn update_settings_rpc_contract() {
    let s = Server::start().await;
    let initial = s
        .rpc("get_update_settings", json!({}))
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(initial["auto_check"], true);
    assert!(initial["dismissed_version"].is_null());

    let saved = s
        .rpc(
            "save_update_settings",
            json!({
                "settings": {
                    "auto_check": false,
                    "dismissed_version": "0.1.5",
                    "last_checked_at": null
                }
            }),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(saved["auto_check"], false);
    assert_eq!(saved["dismissed_version"], "0.1.5");

    let dismissed = s
        .rpc("dismiss_update_version", json!({ "version": "v0.2.0" }))
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(dismissed["dismissed_version"], "0.2.0");
    assert_eq!(dismissed["auto_check"], false);
}
