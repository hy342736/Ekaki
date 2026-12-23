use crate::context::CoreContext;
use crate::llm::{image_connection, ImageConnection};
use crate::network::{is_loopback, HttpClientFactory};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::io::Cursor;
use url::Url;
use uuid::Uuid;

const IMAGE_DIRECTORY: &str = "image-output";
const MAX_RESPONSE_SIZE: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
struct ImageResponse {
    data: Vec<ImageData>,
}

#[derive(Deserialize)]
struct ImageData {
    b64_json: Option<String>,
    url: Option<String>,
}

#[derive(Deserialize)]
pub struct ImageApiRequest {
    service_id: String,
    model: String,
    prompt: String,
    #[serde(rename = "proxy")]
    _proxy: Option<String>,
}

#[derive(Serialize)]
pub struct ImageApiOutput {
    filename: String,
    width: u32,
    height: u32,
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "图片 API 请求超时".into()
    } else {
        "无法完成图片 API 网络请求".into()
    }
}

async fn response_bytes(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    let status = response.status();
    if !status.is_success() {
        let hint = match status.as_u16() {
            401 | 403 => "，请检查 API Key 或模型权限",
            404 => "，请检查 Base URL 和模型 ID",
            429 => "，请检查额度或稍后重试",
            _ => "",
        };
        return Err(format!("图片 API 请求失败（HTTP {status}）{hint}"));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if bytes.len() + chunk.len() > MAX_RESPONSE_SIZE {
            return Err("图片 API 响应超过 32 MiB".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn request_image(
    connection: ImageConnection,
    prompt: &str,
    client_for: impl Fn(&Url) -> Result<reqwest::Client, String>,
) -> Result<Vec<u8>, String> {
    let client = client_for(&connection.endpoint)?;
    let url = format!(
        "{}/images/generations",
        connection.endpoint.as_str().trim_end_matches('/')
    );
    let mut request = client.post(url).json(&json!({
        "model": connection.model,
        "prompt": prompt,
        "n": 1,
    }));
    if let Some(key) = connection.key {
        request = request.bearer_auth(key);
    }
    let bytes = response_bytes(request.send().await.map_err(network_error)?).await?;
    let response: ImageResponse = serde_json::from_slice(&bytes)
        .map_err(|_| "图片 API 未返回有效的 images/generations 响应")?;
    let image = response
        .data
        .into_iter()
        .next()
        .ok_or("图片 API 未返回图片")?;
    if let Some(encoded) = image.b64_json {
        return STANDARD
            .decode(encoded)
            .map_err(|_| "图片 API 返回的 Base64 图片无效".into());
    }
    let url = Url::parse(&image.url.ok_or("图片 API 未提供图片数据或下载地址")?)
        .map_err(|_| "图片 API 返回的下载地址无效")?;
    let same_local_origin = is_loopback(&url) && url.origin() == connection.endpoint.origin();
    if url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || !(same_local_origin || (url.scheme() == "https" && !is_loopback(&url)))
    {
        return Err("图片 API 返回的下载地址不受支持".into());
    }
    let download_client = client_for(&url)?;
    response_bytes(
        download_client
            .get(url)
            .send()
            .await
            .map_err(network_error)?,
    )
    .await
}

fn save_png(directory: &std::path::Path, bytes: &[u8]) -> Result<ImageApiOutput, String> {
    let invalid = |_| "图片 API 需返回有效的 PNG 图片";
    let mut reader = png::Decoder::new(Cursor::new(bytes))
        .read_info()
        .map_err(invalid)?;
    reader.finish().map_err(invalid)?;
    let info = reader.info();
    let filename = format!("{}.png", Uuid::new_v4());
    fs::create_dir_all(directory).map_err(|error| format!("无法创建图片输出目录：{error}"))?;
    fs::write(directory.join(&filename), bytes)
        .map_err(|error| format!("无法保存图片：{error}"))?;
    Ok(ImageApiOutput {
        filename,
        width: info.width,
        height: info.height,
    })
}

pub async fn generate_image_api(
    app: CoreContext,
    request: ImageApiRequest,
) -> Result<ImageApiOutput, String> {
    let prompt = request.prompt.trim();
    if prompt.is_empty() {
        return Err("请输入生图提示词".into());
    }
    let directory = app.data_dir.join(IMAGE_DIRECTORY);
    let connection = image_connection(&app, request.service_id, request.model).await?;
    let bytes = request_image(connection, prompt, |url| {
        HttpClientFactory::from_settings(&app, url)
    })
    .await
    .inspect_err(|_| crate::logging::command_error("generate_image_api"))?;
    tokio::task::spawn_blocking(move || save_png(&directory, &bytes))
        .await
        .map_err(|error| error.to_string())?
}

pub async fn serve_image(
    axum::extract::State(app): axum::extract::State<CoreContext>,
    axum::extract::Path(filename): axum::extract::Path<String>,
) -> Result<impl axum::response::IntoResponse, axum::http::StatusCode> {
    use axum::http::StatusCode;
    let id = filename
        .strip_suffix(".png")
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or(StatusCode::NOT_FOUND)?;
    if filename != format!("{id}.png") {
        return Err(StatusCode::NOT_FOUND);
    }
    let path = app.data_dir.join(IMAGE_DIRECTORY).join(filename);
    let bytes = tokio::fs::read(path).await.map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    })?;
    Ok((
        [
            ("content-type", "image/png"),
            ("x-content-type-options", "nosniff"),
        ],
        bytes,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    #[tokio::test]
    async fn openai_image_api_accepts_base64_and_download_url() {
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, 1, 1);
        encoder.set_color(png::ColorType::Rgb);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&[30, 100, 200])
            .unwrap();
        let directory = std::env::temp_dir().join(format!("ekaki-images-{}", Uuid::new_v4()));

        for return_url in [false, true] {
            let server = TcpListener::bind("127.0.0.1:0").unwrap();
            let origin = format!("http://{}", server.local_addr().unwrap());
            let response = if return_url {
                json!({"data": [{"url": format!("{origin}/output.png")}]})
            } else {
                json!({"data": [{"b64_json": STANDARD.encode(&png)}]})
            };
            let image = png.clone();
            let worker = thread::spawn(move || {
                let requests = if return_url { 2 } else { 1 };
                for (index, connection) in server.incoming().take(requests).enumerate() {
                    let stream = connection.unwrap();
                    let mut reader = BufReader::new(stream);
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    let request_line = line.trim().to_owned();
                    let mut headers = Vec::new();
                    loop {
                        line.clear();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" {
                            break;
                        }
                        headers.push(line.trim().to_ascii_lowercase());
                    }
                    let bytes = if index == 0 {
                        assert_eq!(request_line, "POST /v1/images/generations HTTP/1.1");
                        assert!(headers
                            .iter()
                            .any(|header| header == "authorization: bearer fixture"));
                        let length = headers
                            .iter()
                            .find_map(|line| line.strip_prefix("content-length: "))
                            .unwrap()
                            .parse()
                            .unwrap();
                        let mut body = vec![0; length];
                        reader.read_exact(&mut body).unwrap();
                        assert_eq!(
                            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                            json!({"model": "anime", "prompt": "white lilies", "n": 1})
                        );
                        response.to_string().into_bytes()
                    } else {
                        assert_eq!(request_line, "GET /output.png HTTP/1.1");
                        assert!(!headers
                            .iter()
                            .any(|header| header.starts_with("authorization:")));
                        image.clone()
                    };
                    let mut stream = reader.into_inner();
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bytes.len()
                    )
                    .unwrap();
                    stream.write_all(&bytes).unwrap();
                }
            });
            let connection = ImageConnection {
                endpoint: Url::parse(&format!("{origin}/v1")).unwrap(),
                model: "anime".into(),
                key: Some("fixture".into()),
            };
            let bytes = request_image(connection, "white lilies", |url| {
                HttpClientFactory::for_endpoint(url, &crate::network::NetworkSettings::default())
            })
            .await
            .unwrap();
            worker.join().unwrap();
            let output = save_png(&directory, &bytes).unwrap();
            let file = directory.join(output.filename);
            assert_eq!((output.width, output.height), (1, 1));
            assert_eq!(fs::read(&file).unwrap(), png);
            fs::remove_file(&file).unwrap();
        }
        assert!(save_png(&directory, b"invalid PNG").is_err());
        fs::remove_dir(directory).unwrap();
    }
}
