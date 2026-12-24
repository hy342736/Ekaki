use crate::{context::CoreContext, network::HttpClientFactory};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use reqwest::{header::ACCEPT, StatusCode};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::HashSet, net::Ipv4Addr, time::Duration};
use url::{Host, Url};
use uuid::Uuid;

const EXA_SEARCH_ENDPOINT: &str = "https://mcp.exa.ai/mcp?tools=web_search_exa";
const EXA_FETCH_ENDPOINT: &str = "https://mcp.exa.ai/mcp?tools=web_fetch_exa";
const OPENVERSE_SEARCH_ENDPOINT: &str = "https://api.openverse.org/v1/images/";
const MAX_RESULTS: usize = 4;
const MAX_IMAGES: usize = 2;
const MAX_URL_CHARS: usize = 2048;
const MAX_TITLE_CHARS: usize = 120;
const MAX_SNIPPET_CHARS: usize = 420;
const MAX_FETCH_CHARS: usize = 3000;
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
const MAX_THUMB_BYTES: usize = 512 * 1024;
const PARSE_ERR: &str = "联网搜索返回了无法解析的数据。";
const RATE_LIMIT_ERR: &str = "联网搜索触发限频，请稍后重试。";
const INVALID_URL_ERR: &str = "仅支持读取无凭据的公网 HTTP/HTTPS 网页地址。";
const EMPTY_PAGE_ERR: &str = "未获取到网页正文内容。";

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct WebSearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ImageSearchResult {
    pub title: String,
    pub url: String,
    pub creator: String,
    pub license: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
}

struct ImageCandidate {
    id: Uuid,
    result: ImageSearchResult,
}

fn validate_query(query: &str) -> Result<&str, String> {
    let query = query.trim();
    if !(1..=240).contains(&query.chars().count()) {
        return Err("搜索关键词长度需在 1 至 240 个字符之间。".into());
    }
    Ok(query)
}

pub async fn search_web(ctx: CoreContext, query: String) -> Result<Vec<WebSearchResult>, String> {
    let query = validate_query(&query)?;
    let body = call_exa_mcp(
        &ctx,
        EXA_SEARCH_ENDPOINT,
        "web_search_exa",
        json!({ "query": query, "numResults": MAX_RESULTS }),
    )
    .await?;
    parse_mcp_response(&body)
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Orientation {
    Landscape,
    Portrait,
    Square,
}

#[derive(Serialize)]
pub struct PromptExample {
    orientation: Orientation,
    title: String,
    url: String,
    creator: String,
    prompt: String,
    thumbnail: String,
}

fn pixai_page(url: &str) -> Option<String> {
    let page = Url::parse(url).ok()?;
    if page.host_str() != Some("pixai.art") {
        return None;
    }
    let (_, id) = page.path().trim_end_matches('/').rsplit_once("/artwork/")?;
    Some(format!(
        "https://pixai.art/artwork/{}",
        id.parse::<u64>().ok()?
    ))
}

// Only read the visible positive prompt and the matching public ImageObject.
// Never follow an arbitrary URL from a search snippet or HTML document.
fn pixai_example(page: &str, html: &str) -> Option<(PromptExample, String)> {
    let (_, json) = html.split_once(r#"<script type="application/ld+json">"#)?;
    let graph: Value = serde_json::from_str(json.split_once("</script>")?.0).ok()?;
    let art = graph["@graph"]
        .as_array()?
        .iter()
        .find(|item| item["@type"] == "ImageObject" && item["url"] == page)?;
    let path = art["contentUrl"]
        .as_str()?
        .strip_prefix("https://images-ng.pixai.art/")?;
    let (bucket, id) = path.split_once("/orig/")?;
    if !matches!(bucket, "images" | "gi" | "ji") {
        return None;
    }
    let id = Uuid::parse_str(id).ok()?;
    let thumb = format!("https://images-ng.pixai.art/{bucket}/thumb/{id}");
    if !html.contains(&thumb) {
        return None;
    }
    let (_, panel) = html.split_once(">Prompts<")?;
    let (_, panel) = panel.split_once(">copy<")?;
    let (_, block) = panel.split_once(r#"<div translate="no""#)?;
    let (_, block) = block.split_once('>')?;
    let prompt = block
        .split_once("</div>")?
        .0
        .strip_prefix("<span>")?
        .replace("</span><span>", "")
        .replace("</span>", "")
        .replace("<!-- -->", "");
    if prompt.contains('<') || prompt.trim().is_empty() {
        return None;
    }
    let prompt = prompt
        .replace("&#x27;", "'")
        .replace("&quot;", "\"")
        .replace("&amp;", "&");
    Some((
        PromptExample {
            orientation: match art["width"].as_u64()?.cmp(&art["height"].as_u64()?) {
                std::cmp::Ordering::Greater => Orientation::Landscape,
                std::cmp::Ordering::Less => Orientation::Portrait,
                std::cmp::Ordering::Equal => Orientation::Square,
            },
            title: clean_text(art["name"].as_str()?, MAX_TITLE_CHARS),
            url: page.into(),
            creator: clean_text(art["creator"]["name"].as_str()?, MAX_TITLE_CHARS),
            prompt: if prompt.chars().count() > 950 {
                let tail = prompt.chars().rev().take(500).collect::<Vec<_>>();
                format!(
                    "{} … {}",
                    clean_text(&prompt, 440),
                    clean_text(&tail.iter().rev().collect::<String>(), 500)
                )
            } else {
                clean_text(&prompt, 950)
            },
            thumbnail: String::new(),
        },
        thumb,
    ))
}

pub async fn search_prompt_examples(
    ctx: CoreContext,
    query: String,
    orientation: Option<Orientation>,
) -> Result<Vec<PromptExample>, String> {
    let query = validate_query(&query)?;
    let framing = match orientation {
        Some(Orientation::Landscape) => " wide composition",
        Some(Orientation::Portrait) => " vertical composition",
        Some(Orientation::Square) => " square composition",
        None => "",
    };
    let results = search_web(
        ctx.clone(),
        format!("site:pixai.art/artwork {query}{framing}"),
    )
    .await?;
    let client = HttpClientFactory::from_settings(&ctx, &Url::parse("https://pixai.art").unwrap())?;
    let mut seen = HashSet::new();
    let pages = results
        .iter()
        .filter_map(|r| pixai_page(&r.url))
        .filter(|url| seen.insert(url.clone()))
        .map(|url| {
            let client = &client;
            async move {
                let html = request_text(client.get(&url)).await?;
                pixai_example(&url, &html)
                    .ok_or_else(|| "作品未提供可配对的公开提示词和预览。".to_owned())
            }
        });
    let mut candidates = futures_util::future::join_all(pages).await;
    if let Some(preferred) = orientation {
        candidates
            .sort_by_key(|pair| !matches!(pair, Ok((item, _)) if item.orientation == preferred));
    }
    let mut downloads = Vec::new();
    let mut failure = None;
    for result in candidates {
        let (mut item, thumb) = match result {
            Ok(value) => value,
            Err(reason) => {
                failure = Some(reason);
                continue;
            }
        };
        let client = &client;
        downloads.push(async move {
            let response = client
                .get(thumb)
                .timeout(Duration::from_secs(10))
                .send()
                .await
                .map_err(|_| "无法读取 PixAI 预览。")?;
            if !response.status().is_success() {
                return Err(status_error(response.status()).to_owned());
            }
            let bytes = read_bytes_limited(response, MAX_THUMB_BYTES).await?;
            if !bytes.starts_with(b"RIFF") || bytes.get(8..12) != Some(b"WEBP") {
                return Err("PixAI 预览格式不可用。".to_owned());
            }
            item.thumbnail = BASE64_STANDARD.encode(bytes);
            Ok(item)
        });
        if downloads.len() == MAX_IMAGES {
            break;
        }
    }
    let mut examples = Vec::new();
    for result in futures_util::future::join_all(downloads).await {
        match result {
            Ok(example) => examples.push(example),
            Err(reason) => failure = Some(reason),
        }
    }
    if examples.is_empty() {
        if let Some(reason) = failure {
            return Err(reason);
        }
    }
    Ok(examples)
}

pub async fn search_images(
    ctx: CoreContext,
    query: String,
) -> Result<Vec<ImageSearchResult>, String> {
    let query = validate_query(&query)?;
    let mut endpoint = Url::parse(OPENVERSE_SEARCH_ENDPOINT).expect("Openverse URL");
    endpoint
        .query_pairs_mut()
        .append_pair("q", query)
        .append_pair("page_size", "3")
        .append_pair("mature", "false");
    let client = HttpClientFactory::from_settings(&ctx, &endpoint)?;
    let body = request_text(client.get(endpoint).header(ACCEPT, "application/json")).await?;
    let downloads = parse_openverse_response(&body)?
        .into_iter()
        .map(|candidate| {
            let client = &client;
            async move {
                let mut item = candidate.result;
                item.thumbnail = fetch_openverse_thumb(client, candidate.id).await;
                item
            }
        });
    Ok(futures_util::future::join_all(downloads).await)
}

pub async fn read_webpage(ctx: CoreContext, url: String) -> Result<String, String> {
    let url = valid_public_url(&url).ok_or_else(|| INVALID_URL_ERR.to_owned())?;
    let body = call_exa_mcp(
        &ctx,
        EXA_FETCH_ENDPOINT,
        "web_fetch_exa",
        json!({ "urls": [url], "maxCharacters": MAX_FETCH_CHARS }),
    )
    .await?;
    parse_fetch_response(&body)
}

async fn call_exa_mcp(
    ctx: &CoreContext,
    endpoint_url: &str,
    tool_name: &str,
    arguments: Value,
) -> Result<String, String> {
    let endpoint = Url::parse(endpoint_url).expect("Exa URL");
    let client = HttpClientFactory::from_settings(ctx, &endpoint)?;
    let payload = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": tool_name, "arguments": arguments }
    });
    request_text(
        client
            .post(endpoint)
            .header(ACCEPT, "application/json, text/event-stream")
            .json(&payload),
    )
    .await
}

async fn request_text(request: reqwest::RequestBuilder) -> Result<String, String> {
    let response = request
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "联网搜索超时，请稍后重试。"
            } else {
                "联网搜索连接失败，请检查网络或代理设置。"
            }
            .to_owned()
        })?;
    if !response.status().is_success() {
        return Err(status_error(response.status()).into());
    }
    let bytes = read_bytes_limited(response, MAX_RESPONSE_BYTES).await?;
    String::from_utf8(bytes).map_err(|_| PARSE_ERR.to_owned())
}

async fn read_bytes_limited(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| {
        if e.is_timeout() {
            "联网搜索超时，请稍后重试。"
        } else {
            "读取联网搜索结果失败。"
        }
        .to_owned()
    })? {
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            return Err("联网搜索响应体积超过限制。".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn openverse_thumb_url(id: Uuid) -> Url {
    Url::parse(&format!("{OPENVERSE_SEARCH_ENDPOINT}{id}/thumb/")).expect("Openverse thumb URL")
}

async fn fetch_openverse_thumb(client: &reqwest::Client, id: Uuid) -> Option<String> {
    let response = client
        .get(openverse_thumb_url(id))
        .header(ACCEPT, "image/jpeg")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .ok()?;
    if !response.status().is_success()
        || response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)?
            .to_str()
            .ok()?
            .split(';')
            .next()?
            != "image/jpeg"
    {
        return None;
    }
    let bytes = read_bytes_limited(response, MAX_THUMB_BYTES).await.ok()?;
    encode_jpeg_thumbnail(&bytes)
}

fn encode_jpeg_thumbnail(bytes: &[u8]) -> Option<String> {
    (bytes.len() <= MAX_THUMB_BYTES && bytes.starts_with(&[0xff, 0xd8, 0xff]))
        .then(|| BASE64_STANDARD.encode(bytes))
}

fn parse_openverse_response(body: &str) -> Result<Vec<ImageCandidate>, String> {
    let payload: Value = serde_json::from_str(body.trim()).map_err(|_| PARSE_ERR.to_owned())?;
    let items = payload
        .get("results")
        .and_then(Value::as_array)
        .ok_or(PARSE_ERR)?;
    let (mut results, mut seen) = (Vec::new(), HashSet::new());
    for item in items {
        if item.get("mature").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(id) = item
            .get("id")
            .and_then(Value::as_str)
            .and_then(|s| Uuid::parse_str(s.trim()).ok())
        else {
            continue;
        };
        let Some(url) = item
            .get("foreign_landing_url")
            .and_then(Value::as_str)
            .and_then(valid_public_url)
        else {
            continue;
        };
        if !seen.insert(url.clone()) {
            continue;
        }
        let field = |key: &str| {
            item.get(key)
                .and_then(Value::as_str)
                .map(|v| clean_text(v, MAX_TITLE_CHARS))
                .unwrap_or_default()
        };
        let title = field("title");
        let creator = field("creator");
        let license = {
            let base = field("license");
            let version = field("license_version");
            if !base.is_empty() && !version.is_empty() {
                clean_text(&format!("{base} {version}"), MAX_TITLE_CHARS)
            } else {
                base
            }
        };
        results.push(ImageCandidate {
            id,
            result: ImageSearchResult {
                title: if title.is_empty() {
                    clean_text(&url, MAX_TITLE_CHARS)
                } else {
                    title
                },
                url,
                creator,
                license,
                thumbnail: None,
            },
        });
        if results.len() == MAX_IMAGES {
            break;
        }
    }
    Ok(results)
}

fn status_error(status: StatusCode) -> &'static str {
    match status.as_u16() {
        429 => RATE_LIMIT_ERR,
        401 | 403 => "联网搜索服务拒绝请求，请稍后重试。",
        500..=599 => "联网搜索服务暂不可用，请稍后重试。",
        _ => "联网搜索请求失败，请稍后重试。",
    }
}

fn provider_err(text: &str, force_rate_limit: bool) -> String {
    let lower = text.to_ascii_lowercase();
    let limited = force_rate_limit
        || ["rate limit", "too many requests", "429", "quota", "throttl"]
            .iter()
            .any(|m| lower.contains(m));
    if limited {
        RATE_LIMIT_ERR
    } else {
        "联网搜索服务返回错误，请稍后重试。"
    }
    .into()
}

fn extract_mcp_texts(body: &str) -> Result<Vec<String>, String> {
    let trimmed = body.trim();
    let raw = if trimmed.starts_with('{') {
        trimmed
    } else {
        trimmed
            .lines()
            .find_map(|l| l.strip_prefix("data:").map(str::trim))
            .ok_or(PARSE_ERR)?
    };
    let payload: Value = serde_json::from_str(raw).map_err(|_| PARSE_ERR.to_owned())?;
    if let Some(err) = payload.get("error") {
        let code = err.get("code").and_then(Value::as_i64);
        let msg = err.get("message").and_then(Value::as_str).unwrap_or("");
        return Err(provider_err(msg, code == Some(429)));
    }
    let result = payload
        .get("result")
        .and_then(Value::as_object)
        .ok_or(PARSE_ERR)?;
    let content = result
        .get("content")
        .and_then(Value::as_array)
        .ok_or(PARSE_ERR)?;
    let texts: Vec<String> = content
        .iter()
        .filter(|i| i.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|i| i.get("text").and_then(Value::as_str).map(str::to_owned))
        .collect();
    if result.get("isError").and_then(Value::as_bool) == Some(true) {
        return Err(provider_err(&texts.join("\n"), false));
    }
    Ok(texts)
}

fn parse_mcp_response(body: &str) -> Result<Vec<WebSearchResult>, String> {
    let texts = extract_mcp_texts(body)?;
    let (mut results, mut seen) = (Vec::new(), HashSet::new());
    for text in texts {
        for item in parse_exa_text(&text)? {
            if seen.insert(item.url.clone()) {
                results.push(item);
                if results.len() == MAX_RESULTS {
                    return Ok(results);
                }
            }
        }
    }
    Ok(results)
}

fn parse_fetch_response(body: &str) -> Result<String, String> {
    let texts = extract_mcp_texts(body)?;
    let joined = texts
        .iter()
        .map(|text| text.trim())
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let cleaned = clean_webpage_text(&joined, MAX_FETCH_CHARS);
    if cleaned.is_empty() {
        return Err(EMPTY_PAGE_ERR.into());
    }
    Ok(cleaned)
}

fn parse_exa_text(text: &str) -> Result<Vec<WebSearchResult>, String> {
    let normalized = text.trim().replace("\r\n", "\n");
    if normalized.is_empty() {
        return Ok(Vec::new());
    }
    let (mut results, mut saw_block) = (Vec::new(), false);
    for block in normalized.split("\n\n---\n\n") {
        let (meta, snippet) = block.split_once("\nHighlights:").unwrap_or((block, ""));
        let (mut title, mut url) = (None, None);
        for line in meta.lines() {
            title = title.or_else(|| line.strip_prefix("Title:"));
            url = url.or_else(|| line.strip_prefix("URL:"));
        }
        if title.is_none() && url.is_none() {
            continue;
        }
        saw_block = true;
        let Some(url) = url.and_then(valid_url) else {
            continue;
        };
        let title = clean_text(&title.unwrap_or("").replace("<br />", " "), MAX_TITLE_CHARS);
        results.push(WebSearchResult {
            title: if title.is_empty() {
                clean_text(&url, MAX_TITLE_CHARS)
            } else {
                title
            },
            url,
            snippet: clean_text(snippet, MAX_SNIPPET_CHARS),
        });
    }
    if !saw_block {
        let lower = normalized.to_ascii_lowercase();
        if !lower.contains("no results") && !lower.contains("no search results") {
            return Err(PARSE_ERR.into());
        }
    }
    Ok(results)
}

fn parse_valid_url(raw: &str) -> Option<Url> {
    let parsed = Url::parse(raw.trim()).ok()?;
    let ok = matches!(parsed.scheme(), "http" | "https")
        && parsed.has_host()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.as_str().len() <= MAX_URL_CHARS;
    ok.then_some(parsed)
}

fn valid_url(raw: &str) -> Option<String> {
    parse_valid_url(raw).map(|parsed| parsed.to_string())
}

fn valid_public_url(raw: &str) -> Option<String> {
    let parsed = parse_valid_url(raw)?;
    let public = match parsed.host()? {
        Host::Ipv4(ip) => is_public_ipv4(ip),
        Host::Ipv6(ip) => {
            let [first, second, ..] = ip.segments();
            (0x2000..=0x3fff).contains(&first)
                && first != 0x2002
                && !(first == 0x2001 && (second < 0x200 || second == 0xdb8))
        }
        Host::Domain(domain) => {
            let host = domain.trim_end_matches('.').to_ascii_lowercase();
            !host.is_empty()
                && host.contains('.')
                && host != "localhost"
                && !host.ends_with(".localhost")
                && !host.ends_with(".local")
                && !host.ends_with(".internal")
                && !host.ends_with(".home.arpa")
        }
    };
    public.then(|| parsed.to_string())
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || (a == 100 && (64..=127).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (18..=19).contains(&b))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

fn clean_text(text: &str, max_chars: usize) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn clean_webpage_text(text: &str, max_chars: usize) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines = Vec::new();
    let mut blank_run = 0usize;
    for line in normalized.lines() {
        let trimmed = line.trim_end();
        if trimmed.trim().is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !lines.is_empty() {
                lines.push("");
            }
        } else {
            blank_run = 0;
            lines.push(trimmed);
        }
    }
    while lines.last() == Some(&"") {
        lines.pop();
    }
    lines.join("\n").chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pixai_pairs_only_the_public_prompt_with_the_same_artwork_thumbnail() {
        let page = "https://pixai.art/artwork/123";
        assert_eq!(
            pixai_page("https://pixai.art/ja/artwork/123?a=1").as_deref(),
            Some(page)
        );
        assert!(pixai_page("https://pixai.art.example/artwork/123").is_none());
        assert!(pixai_page("https://pixai.art/artwork/123/more").is_none());
        let html = r#"<script type="application/ld+json">{"@graph":[{"@type":"ImageObject","url":"https://pixai.art/artwork/123","name":"Moon","width":1280,"height":720,"creator":{"name":"Author"},"contentUrl":"https://images-ng.pixai.art/gi/orig/0cf8209a-59b7-47e4-9dd5-3caaa4dc0673"}]}</script>
        <img src="https://images-ng.pixai.art/gi/thumb/0cf8209a-59b7-47e4-9dd5-3caaa4dc0673">
        <span>Prompts</span><span>copy</span><div translate="no"><span>night<!-- -->,</span><span> <!-- -->blue &amp; gold</span></div><dt>Negative</dt>unwanted"#;
        let (item, thumb) = pixai_example(page, html).unwrap();
        assert_eq!(item.prompt, "night, blue & gold");
        assert_eq!(item.creator, "Author");
        assert!(item.orientation == Orientation::Landscape);
        assert!(html.contains(&thumb));
        assert!(pixai_example("https://pixai.art/artwork/124", html).is_none());
        for removed in [">Prompts<", ">copy<", "/thumb/", "images-ng.pixai.art"] {
            assert!(pixai_example(page, &html.replace(removed, "hidden")).is_none());
        }
    }

    #[test]
    fn parses_real_sse_and_direct_json_with_limits() {
        let long_url = format!("https://example.com/{}", "a".repeat(MAX_URL_CHARS));
        let text = format!(
            "Title: 标题<br />文字\nURL: https://example.com/a\nPublished: 2026-01-01\nAuthor: 作者\nHighlights:\n正文1\n正文2\n\n---\n\n\
             Title: 重复\nURL: https://example.com/a\nHighlights:\n忽略\n\n---\n\n\
             Title: 非法\nURL: javascript:alert(1)\nHighlights:\n忽略\n\n---\n\n\
             Title: 超长\nURL: {long_url}\nHighlights:\n忽略\n\n---\n\n\
             Title: 凭据\nURL: https://u:p@example.com/x\nHighlights:\n忽略\n\n---\n\n\
             Title: 第二条\nURL: http://example.com/b\nPublished: N/A\nAuthor: N/A\nHighlights:\n正文B"
        );
        let sse = format!(
            "event: message\r\ndata: {}\r\n\r\n",
            json!({ "jsonrpc": "2.0", "id": 1, "result": { "content": [{ "type": "text", "text": text }] } })
        );
        assert_eq!(
            parse_mcp_response(&sse).unwrap(),
            vec![
                WebSearchResult {
                    title: "标题 文字".into(),
                    url: "https://example.com/a".into(),
                    snippet: "正文1 正文2".into()
                },
                WebSearchResult {
                    title: "第二条".into(),
                    url: "http://example.com/b".into(),
                    snippet: "正文B".into()
                },
            ]
        );
        let (t, s) = ("标".repeat(140), "摘".repeat(450));
        let six = (1..=6)
            .map(|i| format!("Title: {i}-{t}\nURL: https://example.com/{i}\nHighlights:\n{s}"))
            .collect::<Vec<_>>()
            .join("\n\n---\n\n");
        let direct =
            json!({ "result": { "content": [{ "type": "text", "text": six }] } }).to_string();
        let capped = parse_mcp_response(&direct).unwrap();
        assert_eq!(capped.len(), MAX_RESULTS);
        assert_eq!(capped[0].title.chars().count(), MAX_TITLE_CHARS);
        assert!(!capped[0].title.ends_with('…'));
        assert_eq!(capped[0].snippet.chars().count(), MAX_SNIPPET_CHARS);
        assert!(!capped[0].snippet.ends_with('…'));
    }

    #[test]
    fn handles_empty_errors_and_invalid_formats() {
        let empty = json!({ "result": { "content": [] } }).to_string();
        let no_hits = json!({ "result": { "content": [{ "type": "text", "text": "No search results found." }] } }).to_string();
        assert_eq!(parse_mcp_response(&empty).unwrap(), vec![]);
        assert_eq!(parse_mcp_response(&no_hits).unwrap(), vec![]);

        let rate =
            "event: message\ndata: {\"error\":{\"code\":429,\"message\":\"secret quota\"}}\n\n";
        assert_eq!(parse_mcp_response(rate).unwrap_err(), RATE_LIMIT_ERR);
        let rpc_err = json!({ "error": { "code": -32000, "message": "raw trace" } }).to_string();
        assert!(!parse_mcp_response(&rpc_err)
            .unwrap_err()
            .contains("raw trace"));
        let tool_err = json!({ "result": { "isError": true, "content": [{ "type": "text", "text": "rate limit" }] } }).to_string();
        assert_eq!(parse_mcp_response(&tool_err).unwrap_err(), RATE_LIMIT_ERR);

        let bad_text =
            json!({ "result": { "content": [{ "type": "text", "text": "unexpected format" }] } })
                .to_string();
        for bad in [
            "",
            "<html>502</html>",
            "{bad",
            "{\"jsonrpc\":\"2.0\"}",
            "{\"result\":{}}",
            &bad_text,
        ] {
            assert_eq!(parse_mcp_response(bad).unwrap_err(), PARSE_ERR);
        }
        assert_eq!(status_error(StatusCode::TOO_MANY_REQUESTS), RATE_LIMIT_ERR);
        assert_eq!(
            status_error(StatusCode::BAD_GATEWAY),
            "联网搜索服务暂不可用，请稍后重试。"
        );
    }

    #[test]
    fn validates_public_urls_and_rejects_private_or_credentialed() {
        for allowed in [
            "https://example.com/path?a=1",
            " http://docs.rs/tokio ",
            "https://example.com./page",
            "https://1.1.1.1/",
            "http://100.128.0.1/",
            "http://172.15.255.254/",
            "http://172.32.0.1/",
            "https://[2606:4700:4700::1111]/",
            "https://[2001:4860:4860::8888]/",
        ] {
            assert!(
                valid_public_url(allowed).is_some(),
                "should allow {allowed}"
            );
        }

        let long_url = format!("https://example.com/{}", "a".repeat(MAX_URL_CHARS));
        for blocked in [
            "",
            "not-a-url",
            "ftp://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:pass@example.com",
            "https://user@example.com",
            "https://:pass@example.com",
            "http://localhost",
            "http://localhost:8188/api",
            "http://localhost./",
            "http://sub.localhost/a",
            "http://printer.local/",
            "http://metadata.google.internal/",
            "http://router.home.arpa/",
            "http://intranet/",
            "http://0.0.0.0/",
            "http://127.0.0.1/",
            "http://127.0.0.2:8080/",
            "http://127.1/",
            "http://2130706433/",
            "http://0x7f000001/",
            "http://10.0.0.1/",
            "http://100.64.0.1/",
            "http://100.100.100.200/",
            "http://169.254.169.254/latest/meta-data/",
            "http://172.16.0.1/",
            "http://172.31.255.254/",
            "http://192.168.1.1/",
            "http://192.0.2.1/",
            "http://198.18.0.1/",
            "http://198.51.100.1/",
            "http://203.0.113.1/",
            "http://224.0.0.1/",
            "http://255.255.255.255/",
            "http://[::]/",
            "http://[::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://[::ffff:169.254.169.254]/",
            "http://[::ffff:192.168.1.1]/",
            "http://[64:ff9b::127.0.0.1]/",
            "http://[64:ff9b:1::1]/",
            "http://[100::1]/",
            "http://[2001::1]/",
            "http://[2001:db8::1]/",
            "http://[2002:c0a8:0101::]/",
            "http://[fc00::1]/",
            "http://[fd00::1]/",
            "http://[fe80::1]/",
            "http://[fec0::1]/",
            "http://[ff02::1]/",
            long_url.as_str(),
        ] {
            assert!(
                valid_public_url(blocked).is_none(),
                "should block {blocked}"
            );
        }
    }

    #[test]
    fn parses_fetch_sse_direct_json_and_errors() {
        let sse = format!(
            "event: message\r\ndata: {}\r\n\r\n",
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": {
                    "content": [{
                        "type": "text",
                        "text": "\r\n\r\nTitle: 页面标题\r\nURL: https://example.com/a\r\n\r\n\r\n第一段\r\n    缩进行\r\n\r\n第二段   \r\n\r\n"
                    }]
                }
            })
        );
        assert_eq!(
            parse_fetch_response(&sse).unwrap(),
            "Title: 页面标题\nURL: https://example.com/a\n\n第一段\n    缩进行\n\n第二段"
        );

        let multi = json!({
            "result": {
                "content": [
                    { "type": "text", "text": "  第一部分  " },
                    { "type": "text", "text": "   " },
                    { "type": "image", "data": "ignored" },
                    { "type": "text", "text": "第二部分" }
                ]
            }
        })
        .to_string();
        assert_eq!(
            parse_fetch_response(&multi).unwrap(),
            "第一部分\n\n第二部分"
        );

        let long_page = json!({
            "result": { "content": [{ "type": "text", "text": "文".repeat(3500) }] }
        })
        .to_string();
        assert_eq!(
            parse_fetch_response(&long_page).unwrap().chars().count(),
            MAX_FETCH_CHARS
        );

        let empty = json!({ "result": { "content": [] } }).to_string();
        let blank =
            json!({ "result": { "content": [{ "type": "text", "text": " \n\t " }] } }).to_string();
        let image_only =
            json!({ "result": { "content": [{ "type": "image", "data": "abc" }] } }).to_string();
        for body in [empty, blank, image_only] {
            assert_eq!(parse_fetch_response(&body).unwrap_err(), EMPTY_PAGE_ERR);
        }

        let rate =
            "event: message\ndata: {\"error\":{\"code\":429,\"message\":\"secret quota\"}}\n\n";
        assert_eq!(parse_fetch_response(rate).unwrap_err(), RATE_LIMIT_ERR);
        let tool_rate = json!({ "result": { "isError": true, "content": [{ "type": "text", "text": "Too many requests" }] } }).to_string();
        assert_eq!(
            parse_fetch_response(&tool_rate).unwrap_err(),
            RATE_LIMIT_ERR
        );
        let tool_err = json!({ "result": { "isError": true, "content": [{ "type": "text", "text": "internal trace" }] } }).to_string();
        assert!(!parse_fetch_response(&tool_err)
            .unwrap_err()
            .contains("internal trace"));

        for bad in ["", "<html>502</html>", "{bad", "{\"result\":{}}"] {
            assert_eq!(parse_fetch_response(bad).unwrap_err(), PARSE_ERR);
        }
    }

    #[test]
    fn parses_openverse_results_and_encodes_jpeg_thumbnails() {
        let id1 = "550e8400-e29b-41d4-a716-446655440000";
        let id2 = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
        let id3 = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
        let body = json!({
            "results": [
                {
                    "id": "../bad-id",
                    "foreign_landing_url": "https://example.org/skip-id",
                    "title": "Bad UUID"
                },
                {
                    "id": id1,
                    "foreign_landing_url": "http://127.0.0.1/private",
                    "title": "Private URL"
                },
                {
                    "id": id1,
                    "title": "  Great   Wave  ",
                    "foreign_landing_url": "https://example.org/wave",
                    "thumbnail": "https://evil.example/track.jpg",
                    "creator": "Hokusai",
                    "license": "cc0",
                    "license_version": "1.0"
                },
                {
                    "id": id2,
                    "title": "Duplicate",
                    "foreign_landing_url": "https://example.org/wave"
                },
                {
                    "id": id2,
                    "foreign_landing_url": "https://example.org/fuji",
                    "license": "pdm"
                },
                {
                    "id": id3,
                    "title": "Third",
                    "foreign_landing_url": "https://example.org/third"
                }
            ]
        })
        .to_string();

        let parsed = parse_openverse_response(&body).unwrap();
        assert_eq!(parsed.len(), MAX_IMAGES);
        assert_eq!(
            openverse_thumb_url(parsed[0].id).as_str(),
            format!("https://api.openverse.org/v1/images/{id1}/thumb/")
        );
        assert_eq!(
            parsed[0].result,
            ImageSearchResult {
                title: "Great Wave".into(),
                url: "https://example.org/wave".into(),
                creator: "Hokusai".into(),
                license: "cc0 1.0".into(),
                thumbnail: None,
            }
        );
        assert_eq!(
            parsed[1].result,
            ImageSearchResult {
                title: "https://example.org/fuji".into(),
                url: "https://example.org/fuji".into(),
                creator: String::new(),
                license: "pdm".into(),
                thumbnail: None,
            }
        );
        assert!(serde_json::to_value(&parsed[0].result)
            .unwrap()
            .get("thumbnail")
            .is_none());

        let jpeg = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];
        let encoded = encode_jpeg_thumbnail(&jpeg).unwrap();
        assert!(!encoded.starts_with("data:"));
        assert_eq!(encoded, BASE64_STANDARD.encode(jpeg));
        assert!(encode_jpeg_thumbnail(b"\x89PNG\r\n\x1a\n").is_none());
        assert!(encode_jpeg_thumbnail(b"").is_none());
        let mut oversized = vec![0xff, 0xd8, 0xff];
        oversized.resize(MAX_THUMB_BYTES + 1, 0);
        assert!(encode_jpeg_thumbnail(&oversized).is_none());

        for bad in ["", "{bad", "{\"items\":[]}"] {
            assert_eq!(
                parse_openverse_response(bad).err().as_deref(),
                Some(PARSE_ERR)
            );
        }
    }
}
