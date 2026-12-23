use crate::context::CoreContext;
use crate::network::HttpClientFactory;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use url::Url;

pub(super) async fn fetch_json(app: &CoreContext, url: Url) -> Result<Value, String> {
    let response = HttpClientFactory::from_settings(app, &url)?
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("查询 Civitai 失败：{}", error.without_url()))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("Civitai 未找到对应的资源。".into());
    }
    response
        .error_for_status()
        .map_err(|error| format!("查询 Civitai 失败：{}", error.without_url()))?
        .json()
        .await
        .map_err(|error| format!("Civitai 返回无效数据：{error}"))
}

#[derive(Serialize)]
pub(crate) struct CivitaiSample {
    pub data: String,
    pub mime_type: String,
}

fn public_images(version: &Value, include_pg13: bool) -> impl Iterator<Item = &str> {
    version["images"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(move |image| {
            let level = image["nsfwLevel"].as_u64();
            image["type"] == "image" && (level == Some(1) || (include_pg13 && level == Some(2)))
        })
        .filter_map(|image| image["url"].as_str())
}

fn cdn_url(url: &Url) -> bool {
    url.scheme() == "https"
        && matches!(
            url.host_str(),
            Some("image.civitai.com" | "blobs-b2.civitai.com")
        )
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn resized_image(path: &str, width: u32) -> Option<Url> {
    let mut url = Url::parse(path).ok()?;
    if !cdn_url(&url) || url.host_str() != Some("image.civitai.com") {
        return None;
    }
    let mut segments: Vec<_> = url.path().split('/').collect();
    if segments.len() != 5 {
        return None;
    }
    let transform = format!("width={width}");
    segments[3] = &transform;
    let path = segments.join("/");
    url.set_path(&path);
    Some(url)
}

pub(super) async fn fetch_sample(
    app: &CoreContext,
    version: &Value,
) -> Result<Option<CivitaiSample>, String> {
    match public_images(version, false).find_map(|path| resized_image(path, 512)) {
        Some(url) => fetch_image(app, url).await.map(Some),
        None => Ok(None),
    }
}

async fn fetch_image(app: &CoreContext, url: Url) -> Result<CivitaiSample, String> {
    let client = HttpClientFactory::from_settings(app, &url)?;
    let request = |url| client.get(url).timeout(Duration::from_secs(15)).send();
    let image_error =
        |error: reqwest::Error| format!("读取 Civitai 示例图失败：{}", error.without_url());
    let mut response = request(url.clone()).await.map_err(image_error)?;
    if response.status().is_redirection() {
        let target = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|location| url.join(location.to_str().ok()?).ok())
            .filter(cdn_url)
            .ok_or("Civitai 示例图跳转地址无效。")?;
        response = request(target).await.map_err(image_error)?;
    }
    if !response.status().is_success() {
        return Err(format!(
            "读取 Civitai 示例图失败：HTTP {}",
            response.status().as_u16()
        ));
    }
    let mime_type = match response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    {
        Some("image/jpeg") => "image/jpeg",
        Some("image/png") => "image/png",
        Some("image/webp") => "image/webp",
        _ => return Err("Civitai 示例图格式不受支持。".into()),
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| error.without_url().to_string())?
    {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("Civitai 示例图超过 2 MiB。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(CivitaiSample {
        data: STANDARD.encode(bytes),
        mime_type: mime_type.into(),
    })
}

pub(crate) async fn read_civitai_preview(
    app: CoreContext,
    image_url: String,
    detail: bool,
) -> Result<CivitaiSample, String> {
    let width = if detail { 768 } else { 384 };
    let url = resized_image(&image_url, width).ok_or("Civitai 示例图地址无效。")?;
    fetch_image(&app, url).await
}

#[derive(Deserialize)]
pub(crate) enum ResourceKind {
    #[serde(rename = "LORA")]
    Lora,
    #[serde(rename = "Checkpoint")]
    Checkpoint,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ResourceSort {
    #[default]
    Relevant,
    MostDownloaded,
    HighestRated,
    Newest,
}

#[derive(Serialize)]
struct Resource {
    id: u64,
    name: String,
    creator: Option<String>,
    description: String,
    downloads: Option<u64>,
    likes: Option<u64>,
    tags: Vec<String>,
    versions: Vec<ResourceVersion>,
}

#[derive(Serialize)]
struct ResourceVersion {
    id: u64,
    name: String,
    base_model: String,
    description: String,
    published_at: Option<String>,
    trigger_words: Vec<String>,
    prompt_examples: Vec<String>,
    preview_urls: Vec<String>,
    files: Vec<ResourceFile>,
}

#[derive(Serialize)]
struct ResourceFile {
    id: u64,
    name: String,
    size_kb: Option<f64>,
    format: Option<String>,
    precision: Option<String>,
    primary: bool,
}

#[derive(Serialize)]
pub(crate) struct ResourcePage {
    items: Vec<Resource>,
    next_cursor: Option<String>,
}

pub(crate) async fn search_civitai_resources(
    app: CoreContext,
    query: String,
    kind: ResourceKind,
    base_model: String,
    sort: Option<ResourceSort>,
    cursor: Option<String>,
    limit: u32,
) -> Result<ResourcePage, String> {
    let url = catalog_url(
        &query,
        kind,
        &base_model,
        sort.unwrap_or_default(),
        cursor.as_deref(),
        limit,
    );
    let data = fetch_json(&app, url).await?;
    parse_catalog_page(&data, &base_model)
}

fn catalog_url(
    query: &str,
    kind: ResourceKind,
    base_model: &str,
    sort: ResourceSort,
    cursor: Option<&str>,
    limit: u32,
) -> Url {
    let query = query.trim();
    let mut url = Url::parse("https://civitai.com/api/v1/models").expect("static Civitai URL");
    {
        let mut params = url.query_pairs_mut();
        params
            .append_pair(
                "types",
                match kind {
                    ResourceKind::Lora => "LORA",
                    ResourceKind::Checkpoint => "Checkpoint",
                },
            )
            .append_pair("limit", &limit.clamp(1, 24).to_string())
            // PG-only search also drops non-adult models whose previews start at PG-13.
            // Search the full index, then filter models and images separately.
            .append_pair("nsfw", if query.is_empty() { "false" } else { "true" });
        if !query.is_empty() {
            params.append_pair("query", query);
        }
        if !base_model.is_empty() {
            params.append_pair("baseModels", base_model);
        }
        let sort = match sort {
            ResourceSort::Relevant => None,
            ResourceSort::MostDownloaded => Some("Most Downloaded"),
            ResourceSort::HighestRated => Some("Highest Rated"),
            ResourceSort::Newest => Some("Newest"),
        };
        if let Some(sort) = sort {
            params.append_pair("sort", sort);
        }
        if let Some(cursor) = cursor {
            params.append_pair("cursor", cursor);
        }
    }
    url
}

fn parse_catalog_page(data: &Value, base_model: &str) -> Result<ResourcePage, String> {
    let items = data["items"]
        .as_array()
        .ok_or("Civitai 未返回资源列表。")?
        .iter()
        .filter(|model| model["nsfw"] == false)
        .filter_map(|model| {
            let versions = model["modelVersions"]
                .as_array()?
                .iter()
                .filter(|version| base_model.is_empty() || version["baseModel"] == base_model)
                .filter_map(parse_version)
                .collect::<Vec<_>>();
            if versions.is_empty() {
                return None;
            }
            Some(Resource {
                id: model["id"].as_u64()?,
                name: model["name"].as_str()?.into(),
                creator: model["creator"]["username"].as_str().map(str::to_owned),
                description: description(&model["description"]),
                downloads: model["stats"]["downloadCount"].as_u64(),
                likes: model["stats"]["thumbsUpCount"].as_u64(),
                tags: string_items(&model["tags"]),
                versions,
            })
        })
        .collect();
    Ok(ResourcePage {
        items,
        next_cursor: data["metadata"]["nextCursor"].as_str().map(str::to_owned),
    })
}

fn description(value: &Value) -> String {
    value
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(12_000)
        .collect()
}

fn string_items(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

pub(super) fn trained_words(version: &Value) -> (Vec<String>, Vec<String>) {
    // Some authors paste a whole example prompt into a single trainedWords entry.
    string_items(&version["trainedWords"])
        .into_iter()
        .partition(|word| {
            !word.contains(['\n', '\r'])
                && word.split([',', '，']).count() <= 5
                && word.split_whitespace().count() <= 12
                && word.chars().count() <= 80
        })
}

fn parse_version(version: &Value) -> Option<ResourceVersion> {
    let files = version["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|file| matches!(file["type"].as_str(), Some("Model" | "Pruned Model")))
        .filter_map(|file| {
            let metadata = &file["metadata"];
            Some(ResourceFile {
                id: file["id"].as_u64()?,
                name: file["name"].as_str()?.to_owned(),
                size_kb: file["sizeKB"].as_f64(),
                format: metadata["format"].as_str().map(str::to_owned),
                precision: metadata["fp"].as_str().map(str::to_owned),
                primary: file["primary"].as_bool() == Some(true),
            })
        })
        .collect();
    let (trigger_words, prompt_examples) = trained_words(version);
    Some(ResourceVersion {
        id: version["id"].as_u64()?,
        name: version["name"].as_str()?.into(),
        base_model: version["baseModel"].as_str()?.into(),
        description: description(&version["description"]),
        published_at: version["publishedAt"].as_str().map(str::to_owned),
        trigger_words,
        prompt_examples,
        preview_urls: public_images(version, true)
            .take(3)
            .map(str::to_owned)
            .collect(),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn author_prompt_is_not_injected_as_a_trigger() {
        let example = "Hsin， 1girl, solo long flowing silver-blue white hair, fox-like ears, ornate gold hair accessories, red eyes";
        let data = serde_json::json!({"trainedWords": ["soft watercolor", example, "ink, wash"]});
        let (words, examples) = trained_words(&data);
        assert_eq!(words, ["soft watercolor", "ink, wash"]);
        assert_eq!(examples, [example]);
    }

    #[test]
    fn keyword_search_keeps_pg13_models_in_relevance_order_and_filters_previews() {
        let url = catalog_url(
            " 心月狐 ",
            ResourceKind::Lora,
            "",
            ResourceSort::Relevant,
            None,
            15,
        );
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(params["query"], "心月狐");
        assert_eq!(params["nsfw"], "true");
        assert!(!params.contains_key("sort"));
        let model = |id, name, nsfw| {
            serde_json::json!({
                "id": id, "name": name, "nsfw": nsfw, "modelVersions": [{
                    "id": id, "name": "v1", "baseModel": "Anima",
                    "images": [
                        { "type": "image", "nsfwLevel": 4, "url": "restricted" },
                        { "type": "image", "nsfwLevel": 2, "url": "pg13" },
                        { "type": "image", "url": "unrated" }
                    ]
                }]
            })
        };
        let data = serde_json::json!({
            "items": [model(1, "心月狐", true), model(3, "心月狐/hsin", false),
                model(2, "心月狐（鸣潮）", false), model(4, "心华", false)],
            "metadata": { "nextCursor": "5" }
        });
        let page = parse_catalog_page(&data, "Anima").unwrap();
        assert_eq!(
            page.items.iter().map(|m| m.id).collect::<Vec<_>>(),
            [3, 2, 4]
        );
        assert_eq!(page.items[0].versions[0].preview_urls, ["pg13"]);
        assert_eq!(page.next_cursor.as_deref(), Some("5"));
        assert!(parse_catalog_page(&data, "Pony").unwrap().items.is_empty());
    }

    #[test]
    fn browsing_preserves_filters_order_and_cursor() {
        let url = catalog_url(
            "",
            ResourceKind::Checkpoint,
            "SDXL 1.0",
            ResourceSort::MostDownloaded,
            Some("12|34"),
            12,
        );
        let params: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert!(!params.contains_key("query"));
        assert_eq!(params["nsfw"], "false");
        assert_eq!(params["types"], "Checkpoint");
        assert_eq!(params["baseModels"], "SDXL 1.0");
        assert_eq!(params["cursor"], "12|34");
        assert_eq!(params["sort"], "Most Downloaded");
    }

    #[test]
    fn accepts_civitai_cdn_and_preserves_the_file_path_when_resizing() {
        let image = "https://image.civitai.com/source/id/original=true/image.jpeg";
        assert_eq!(
            resized_image(image, 384).unwrap().path(),
            "/source/id/width=384/image.jpeg"
        );
        assert!(resized_image(
            "https://image.civitai.com.example.org/source/id/original=true/image.jpeg",
            384
        )
        .is_none());
        assert!(resized_image(
            "http://image.civitai.com/source/id/original=true/image.jpeg",
            384
        )
        .is_none());
    }

    #[test]
    fn catalog_version_keeps_distinct_files_with_identical_formats() {
        let version = serde_json::json!({
            "id": 20, "name": "v2", "baseModel": "Krea 2", "trainedWords": ["look"],
            "images": [
                { "type": "video", "nsfwLevel": 1, "url": "video" },
                { "type": "image", "nsfwLevel": 4, "url": "restricted" },
                { "type": "image", "nsfwLevel": 1, "url": "preview" }
            ],
            "files": [
                { "id": 9, "name": "r64.safetensors", "type": "Model", "sizeKB": 2048, "primary": true, "metadata": { "format": "SafeTensor", "fp": "bf16" } },
                { "id": 10, "name": "r32.safetensors", "type": "Model", "sizeKB": 1024, "metadata": { "format": "SafeTensor", "fp": "bf16" } },
                { "id": 11, "name": "training.zip", "type": "Training Data" }
            ]
        });
        let version = parse_version(&version).unwrap();
        assert_eq!(version.preview_urls, ["preview"]);
        assert_eq!(version.trigger_words, ["look"]);
        assert_eq!(version.files.len(), 2);
        assert!(version.files[0].primary);
        assert_eq!(version.files[1].id, 10);
        assert_eq!(version.files[1].size_kb, Some(1024.0));
        assert_eq!(version.files[1].precision.as_deref(), Some("bf16"));
        assert_eq!(
            resource_link(7, version.id, Some(version.files[1].id)),
            "https://civitai.com/api/download/models/20?fileId=10"
        );
        assert_eq!(
            resource_link(7, version.id, None),
            "https://civitai.com/models/7?modelVersionId=20"
        );
    }
}

pub(super) fn version_page(model_id: u64, version_id: u64) -> String {
    format!("https://civitai.com/models/{model_id}?modelVersionId={version_id}")
}

fn resource_link(model_id: u64, version_id: u64, file_id: Option<u64>) -> String {
    match file_id {
        Some(id) => format!("https://civitai.com/api/download/models/{version_id}?fileId={id}"),
        None => version_page(model_id, version_id),
    }
}

pub(crate) fn open_civitai_resource(
    model_id: u64,
    version_id: u64,
    file_id: Option<u64>,
) -> Result<(), String> {
    let url = resource_link(model_id, version_id, file_id);
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
        let wide: Vec<_> = url.encode_utf16().chain(Some(0)).collect();
        // The URL is built from numeric IDs and ShellExecute opens it in the registered browser.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                std::ptr::null(),
                wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if result as isize <= 32 {
            return Err("无法打开系统默认浏览器。".into());
        }
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(opener)
            .arg(url)
            .spawn()
            .map_err(|error| format!("无法打开系统默认浏览器：{error}"))?;
    }
    Ok(())
}
