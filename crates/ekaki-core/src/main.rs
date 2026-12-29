mod cards;
mod coding;
mod comfy;
mod context;
mod hardware;
mod library;
mod llm;
mod logging;
mod models;
mod network;
pub mod providers;
mod rpc;
mod server;
mod settings;
mod setup;
mod updater;
mod web_search;

use context::CoreContext;
use std::{
    io::{self, Write},
    path::PathBuf,
};

fn directories() -> Result<CoreContext, String> {
    let mut data = None;
    let mut config = None;
    let mut logs = None;
    let mut args = std::env::args_os().skip(1);
    while let Some(flag) = args.next() {
        let target = match flag.to_str() {
            Some("--data-dir") => &mut data,
            Some("--config-dir") => &mut config,
            Some("--log-dir") => &mut logs,
            _ => return Err(format!("未知参数：{}", flag.to_string_lossy())),
        };
        *target = Some(PathBuf::from(args.next().ok_or("缺少目录路径")?));
    }
    let name = "dev.ekaki.studio";
    Ok(CoreContext::new(
        data.or_else(|| dirs::data_dir().map(|p| p.join(name)))
            .ok_or("无法定位数据目录")?,
        config
            .or_else(|| dirs::config_dir().map(|p| p.join(name)))
            .ok_or("无法定位配置目录")?,
        logs.or_else(|| dirs::data_local_dir().map(|p| p.join(name).join("logs")))
            .ok_or("无法定位日志目录")?,
    ))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let ctx = directories()?;
    logging::init(&ctx.log_dir)?;
    logging::install_panic_hook();
    let mut token = String::new();
    io::stdin().read_line(&mut token)?;
    let token = token.trim();
    if token.is_empty() {
        return Err("缺少核心访问令牌".into());
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let router = server::router(ctx.clone(), token);
    let shutdown = ctx.shutdown.clone();
    // A dedicated reader lets Ctrl+C exit even while the parent's pipe remains open.
    std::thread::spawn(move || {
        if let Err(e) = io::copy(&mut io::stdin().lock(), &mut io::sink()) {
            eprintln!("stdin: {e}")
        }
        shutdown.notify_one();
    });
    println!(
        "{}",
        serde_json::json!({"port":listener.local_addr()?.port(),"version":1})
    );
    io::stdout().flush()?;
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = ctx.shutdown.notified() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            ctx.terminate_managed();
            logging::record("INFO", "Ekaki 核心退出");
        })
        .await?;
    Ok(())
}
