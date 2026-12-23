use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

fn start(root: &Path) -> Child {
    Command::new(env!("CARGO_BIN_EXE_ekaki-core"))
        .arg("--data-dir")
        .arg(root.join("data"))
        .arg("--config-dir")
        .arg(root.join("config"))
        .arg("--log-dir")
        .arg(root.join("logs"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

#[tokio::test]
async fn handshake_and_parent_eof() {
    let root = tempfile::tempdir().unwrap();
    let mut daemon = start(root.path());
    let mut input = daemon.stdin.take().unwrap();
    input.write_all(b" test \n").await.unwrap();
    let mut output = BufReader::new(daemon.stdout.take().unwrap()).lines();
    let line = timeout(Duration::from_secs(5), output.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let hello: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(hello["version"], 1);
    let response = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .post(format!(
            "http://127.0.0.1:{}/rpc/get_log_dir",
            hello["port"]
        ))
        .bearer_auth("test")
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.json::<String>().await.unwrap(),
        root.path().join("logs").to_string_lossy()
    );
    drop(input);
    assert!(timeout(Duration::from_secs(5), daemon.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
    assert!(output.next_line().await.unwrap().is_none());
}

#[tokio::test]
async fn rejects_blank_token() {
    let root = tempfile::tempdir().unwrap();
    let mut daemon = start(root.path());
    daemon
        .stdin
        .take()
        .unwrap()
        .write_all(b" \n")
        .await
        .unwrap();
    let output = daemon.wait_with_output().await.unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(!output.stderr.is_empty());
}
