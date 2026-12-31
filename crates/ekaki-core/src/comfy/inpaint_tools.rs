use super::{
    api::{self, ComfyEnvironment, ANIMA_WEIGHT, KREA_WEIGHT},
    output::endpoint_url,
    refinement::InpaintAdapterId as Adapter,
};
use crate::{
    context::CoreContext,
    network::{is_loopback, HttpClientFactory},
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;
use url::Url;

#[derive(Serialize)]
pub struct Inspection {
    env: ComfyEnvironment,
    missing: Vec<String>,
}

pub async fn inspect(endpoint: &str, native: bool) -> Result<Inspection, String> {
    let endpoint = endpoint_url(endpoint)?;
    if !is_loopback(&endpoint) {
        return Err("局部重绘只支持本机 ComfyUI。".into());
    }
    let base = endpoint.as_str().trim_end_matches('/');
    let client = HttpClientFactory::local_shared()?;
    let nodes: &[&str] = if native {
        &[
            "LoadImage",
            "LoadImageMask",
            "LanPaint_KSampler",
            "LanPaint_MaskBlend",
        ]
    } else {
        &[
            "LoadImage",
            "LoadImageMask",
            "VAEEncode",
            "VAEDecode",
            "SetLatentNoiseMask",
            "ImageCompositeMasked",
            "ImageCrop",
            "CropMask",
            "ImageScale",
            "KSampler",
            "SaveImage",
        ]
    };
    let checks = nodes
        .iter()
        .map(|name| api::fetch_node_info(&client, base, name));
    let (env, found) = tokio::try_join!(
        api::inspect_environment(base, 5),
        futures_util::future::try_join_all(checks)
    )?;
    let missing = nodes
        .iter()
        .zip(found)
        .filter_map(|(name, node)| node.is_none().then(|| name.to_string()))
        .collect();
    Ok(Inspection { env, missing })
}

struct Package {
    id: &'static str,
    repo: &'static str,
    revision: &'static str,
    files: &'static [(&'static str, &'static str)],
    model_repo: &'static str,
    folder: &'static str,
    weight: &'static str,
    digest: &'static str,
}

// Only fetch the runtime files and notices from the tested revisions.
fn package(adapter: Adapter) -> Package {
    match adapter {
        Adapter::AnimaLllite => Package {
            id: "anima_lllite",
            repo: "kohya-ss/ComfyUI-Anima-LLLite",
            revision: "b7495bd8eb876e334509976896702484ed19cdbb",
            files: &[
                (
                    "__init__.py",
                    "4c0f96b0f0006df5a559d09d44b8d521a32d7992383223310b5ba2a3f88e3e42",
                ),
                (
                    "nodes.py",
                    "5adffdab1a71d7da463e269d6656b8f9ef0d8720340dd02569793dbaf48383cb",
                ),
                (
                    "control_net_lllite_anima.py",
                    "91611fb108d25f6e402d7552326080bd7d70000cd05733239defb92e3bf4d308",
                ),
                (
                    "LICENSE",
                    "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
                ),
            ],
            model_repo: "kohya-ss/Anima-LLLite",
            folder: "controlnet",
            weight: ANIMA_WEIGHT,
            digest: "5242e677d2be34ee70ca7c97c3b14ff5ee49838c03fc1e60ac4852a180db6ef5",
        },
        Adapter::Krea2Anypaint => Package {
            id: "krea2_anypaint",
            repo: "alexw5702-afk/krea2-anypaint",
            revision: "4a86729a6127600800165f55399587744adab9e1",
            files: &[
                (
                    "__init__.py",
                    "4c0f96b0f0006df5a559d09d44b8d521a32d7992383223310b5ba2a3f88e3e42",
                ),
                (
                    "nodes.py",
                    "2ff09b17fac23c78312b153b10e7ea4340b6e22ee4f64efa4901c5c59cf7e925",
                ),
                (
                    "anypaint_helpers.py",
                    "b1ed902f82e09eb5dcc86caff44072e709ab2b7fe8ee7c3c9319e996a83d1fd4",
                ),
                (
                    "krea2_registered_core.py",
                    "0da66ac85a7b8b0f69b13440577d2e27f014e6a24ccd87a2e012d48958e823c0",
                ),
                (
                    "LICENSE",
                    "7754e27922ab9542f119449d7c5800b688c28a0a62f287dba14b202b05cc0340",
                ),
                (
                    "NOTICE",
                    "390c3fb21020942df9f0a4406fbfb87b6d2333adc0f8623e21e455bbe4a22156",
                ),
            ],
            model_repo: "yijunwang2/krea2-anypaint",
            folder: "loras",
            weight: KREA_WEIGHT,
            digest: "3a7d09f6b27f8ead160d340f2f59c11f4ee635c4a1ee87ffd8b1b9f9ba412f7a",
        },
    }
}

fn install_root(path: &Path, argv: &[String]) -> Result<PathBuf, String> {
    let base = if path.is_file() {
        path.parent().unwrap()
    } else {
        path
    };
    let root = [base.join("ComfyUI"), base.to_owned()]
        .into_iter()
        .find(|root| {
            root.is_absolute()
                && root.join("main.py").is_file()
                && root.join("custom_nodes").is_dir()
                && root.join("models").is_dir()
        })
        .ok_or("请指定这台 ComfyUI 的安装目录或启动脚本，再重试。")?;
    if let Some(main) = argv.first().map(Path::new).filter(|p| p.is_absolute()) {
        if main.canonicalize().ok() != root.join("main.py").canonicalize().ok() {
            return Err("当前连接的 ComfyUI 与设置中的安装目录不一致，请先核对路径。".into());
        }
    }
    // Do not write to a different location than the one approved by the user.
    for (flag, expected) in [
        ("--base-directory", root.clone()),
        ("--models-directory", root.join("models")),
    ] {
        if let Some(dir) = super::output::directory_arg(argv, flag) {
            let path = Path::new(dir);
            if !path.is_absolute() || path.canonicalize().ok() != expected.canonicalize().ok() {
                return Err(format!("ComfyUI 使用了独立目录 {flag} {dir}，与确认的安装位置不同。请在对应目录手动安装后重新检测。"));
            }
        }
    }
    Ok(root)
}

async fn download(
    app: &CoreContext,
    source: &str,
    digest: &str,
    dest: &Path,
) -> Result<(), String> {
    let mut url = Url::parse(source).map_err(|e| e.to_string())?;
    let client = HttpClientFactory::from_settings(app, &url)?;
    let network_error =
        |e: reqwest::Error| format!("下载失败，请检查网络和代理。{}", e.without_url());
    let mut response = client
        .get(url.clone())
        .send()
        .await
        .map_err(network_error)?;
    // Hugging Face redirects public weights to its signed CDN URLs.
    for _ in 0..4 {
        if !response.status().is_redirection() {
            break;
        }
        url = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| url.join(value.to_str().ok()?).ok())
            .filter(|url| {
                url.scheme() == "https"
                    && url.host_str().is_some_and(|h| {
                        h == "huggingface.co"
                            || h.ends_with(".huggingface.co")
                            || h.ends_with(".hf.co")
                    })
            })
            .ok_or("模型下载地址跳转异常。")?;
        response = client
            .get(url.clone())
            .send()
            .await
            .map_err(network_error)?;
    }
    if !response.status().is_success() {
        return Err(format!("下载 {source} 失败，HTTP {}", response.status()));
    }
    let temp =
        tempfile::NamedTempFile::new_in(dest.parent().unwrap()).map_err(|e| e.to_string())?;
    let (file, path) = temp.into_parts();
    let mut file = tokio::fs::File::from_std(file);
    let mut sha = Sha256::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        sha.update(&chunk);
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);
    if format!("{:x}", sha.finalize()) != digest {
        return Err(format!("{} 下载内容校验失败，未安装。", dest.display()));
    }
    path.persist_noclobber(dest)
        .map_err(|e| format!("无法保存 {}：{e}", dest.display()))
}

async fn fetch_package(
    app: &CoreContext,
    root: &Path,
    pkg: &Package,
    nodes: bool,
    weight: bool,
) -> Result<(), String> {
    let plugin = root
        .join("custom_nodes")
        .join(pkg.repo.split_once('/').unwrap().1);
    if nodes && !plugin.exists() {
        let stage = tempfile::tempdir_in(root).map_err(|e| e.to_string())?;
        for &(name, digest) in pkg.files {
            let source = format!(
                "https://raw.githubusercontent.com/{}/{}/{}",
                pkg.repo, pkg.revision, name
            );
            download(app, &source, digest, &stage.path().join(name)).await?;
        }
        tokio::fs::rename(stage.path(), &plugin)
            .await
            .map_err(|e| format!("安装 {} 失败：{e}", plugin.display()))?;
    }
    if weight {
        let folder = root.join("models").join(pkg.folder);
        let dest = folder.join(pkg.weight);
        if !dest.exists() {
            tokio::fs::create_dir_all(&folder)
                .await
                .map_err(|e| e.to_string())?;
            let source = format!(
                "https://huggingface.co/{}/resolve/main/{}",
                pkg.model_repo, pkg.weight
            );
            download(app, &source, pkg.digest, &dest).await?;
        }
    }
    Ok(())
}

pub async fn install(
    app: &CoreContext,
    endpoint: &str,
    install_path: &str,
    adapter: Adapter,
) -> Result<(), String> {
    let endpoint = endpoint_url(endpoint)?;
    if !is_loopback(&endpoint) {
        return Err("只允许为本机 ComfyUI 安装重绘工具。".into());
    }
    let base = endpoint.as_str().trim_end_matches('/');
    let stats = super::read_system_stats(base, 5).await?;
    let root = install_root(Path::new(install_path.trim()), &stats.system.argv)?;
    let pkg = package(adapter);
    let env = api::inspect_environment(base, 5).await?;
    let info = env
        .inpaint_adapters
        .iter()
        .find(|a| a.id == pkg.id)
        .unwrap();
    let nodes = info
        .missing
        .iter()
        .any(|s| s.starts_with("Krea2AnyPaint") || s.starts_with("AnimaLLLite"));
    fetch_package(app, &root, &pkg, nodes, info.asset.is_none()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_portable_and_source_installations_only() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("ComfyUI");
        assert!(install_root(tmp.path(), &[]).is_err());
        std::fs::create_dir_all(root.join("custom_nodes")).unwrap();
        std::fs::create_dir(root.join("models")).unwrap();
        std::fs::write(root.join("main.py"), "").unwrap();
        let launcher = tmp.path().join("run_nvidia_gpu.bat");
        std::fs::write(&launcher, "").unwrap();
        for path in [tmp.path(), &root, &launcher] {
            assert_eq!(install_root(path, &[]).unwrap(), root);
        }
        let args = [format!("--base-directory={}", tmp.path().display())];
        assert!(install_root(&root, &args).is_err());
        let args = [
            "--models-directory".into(),
            root.join("models").display().to_string(),
        ];
        assert_eq!(install_root(&root, &args).unwrap(), root);
    }

    #[tokio::test]
    async fn rejects_remote_installs_and_keeps_existing_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let ctx = CoreContext::new(root.into(), root.into(), root.into());
        assert!(
            install(&ctx, "http://example.org", "", Adapter::AnimaLllite)
                .await
                .unwrap_err()
                .contains("本机")
        );
        for adapter in [Adapter::AnimaLllite, Adapter::Krea2Anypaint] {
            let pkg = package(adapter);
            let plugin = root
                .join("custom_nodes")
                .join(pkg.repo.split_once('/').unwrap().1);
            let model = root.join("models").join(pkg.folder).join(pkg.weight);
            std::fs::create_dir_all(&plugin).unwrap();
            std::fs::create_dir_all(model.parent().unwrap()).unwrap();
            std::fs::write(plugin.join("nodes.py"), "local").unwrap();
            std::fs::write(&model, "owned").unwrap();
            fetch_package(&ctx, root, &pkg, true, true).await.unwrap();
            assert_eq!(
                std::fs::read_to_string(plugin.join("nodes.py")).unwrap(),
                "local"
            );
            assert_eq!(std::fs::read_to_string(model).unwrap(), "owned");
        }
    }
}
