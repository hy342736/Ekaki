use serde::Serialize;
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize)]
pub struct GpuStats {
    pub available: bool,
    pub name: Option<String>,
    pub vram_used_mb: Option<u64>,
    pub vram_total_mb: Option<u64>,
    pub source: String,
}

impl GpuStats {
    fn unavailable() -> Self {
        Self {
            available: false,
            name: None,
            vram_used_mb: None,
            vram_total_mb: None,
            source: "none".to_string(),
        }
    }
}

/// Read GPU model and VRAM usage via NVML first, falling back to `nvidia-smi`.
pub fn read_gpu_stats() -> GpuStats {
    probe_gpu(read_via_nvml, read_via_nvidia_smi)
}

fn probe_gpu(
    nvml: impl FnOnce() -> Option<GpuStats>,
    nvidia_smi: impl FnOnce() -> Option<GpuStats>,
) -> GpuStats {
    nvml()
        .or_else(nvidia_smi)
        .unwrap_or_else(GpuStats::unavailable)
}

fn read_via_nvml() -> Option<GpuStats> {
    let nvml = nvml_wrapper::Nvml::init().ok()?;
    let device = nvml.device_by_index(0).ok()?;
    let name = device.name().ok();
    let mem = device.memory_info().ok()?;
    Some(GpuStats {
        available: true,
        name,
        vram_used_mb: Some(mem.used / (1024 * 1024)),
        vram_total_mb: Some(mem.total / (1024 * 1024)),
        source: "nvml".to_string(),
    })
}

fn parse_nvidia_smi_line(line: &str) -> Option<GpuStats> {
    let first_line = line.lines().next()?.trim();
    if first_line.is_empty() {
        return None;
    }
    let parts: Vec<&str> = first_line.split(',').map(|s| s.trim()).collect();
    if parts.len() < 3 {
        return None;
    }
    let name = parts[0].to_string();
    let used = parts[1].parse::<u64>().ok()?;
    let total = parts[2].parse::<u64>().ok()?;
    Some(GpuStats {
        available: true,
        name: Some(name),
        vram_used_mb: Some(used),
        vram_total_mb: Some(total),
        source: "nvidia-smi".to_string(),
    })
}

fn read_via_nvidia_smi() -> Option<GpuStats> {
    let mut cmd = Command::new("nvidia-smi");
    cmd.args([
        "--query-gpu=name,memory.used,memory.total",
        "--format=csv,noheader,nounits",
    ]);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_nvidia_smi_line(&stdout)
}

pub async fn get_gpu_stats() -> GpuStats {
    tokio::task::spawn_blocking(read_gpu_stats)
        .await
        .unwrap_or_else(|_| GpuStats::unavailable())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nvml_failure_falls_back_to_smi_or_unavailable() {
        let fallback = probe_gpu(|| None, || parse_nvidia_smi_line("GPU, 1, 2"));
        assert_eq!(fallback.source, "nvidia-smi");
        assert!(!probe_gpu(|| None, || None).available);
    }

    #[test]
    fn parses_nvidia_smi_csv_line() {
        let parsed = parse_nvidia_smi_line("NVIDIA GeForce RTX 4060 Laptop GPU, 1420, 8188\n")
            .expect("should parse valid nvidia-smi output");
        assert!(parsed.available);
        assert_eq!(
            parsed.name.as_deref(),
            Some("NVIDIA GeForce RTX 4060 Laptop GPU")
        );
        assert_eq!(parsed.vram_used_mb, Some(1420));
        assert_eq!(parsed.vram_total_mb, Some(8188));
        assert_eq!(parsed.source, "nvidia-smi");
    }

    #[test]
    fn rejects_empty_or_malformed_smi_line() {
        assert!(parse_nvidia_smi_line("").is_none());
        assert!(parse_nvidia_smi_line("only,two").is_none());
        assert!(parse_nvidia_smi_line("GPU, N/A, 8188").is_none());
    }

    #[test]
    #[ignore = "requires local NVIDIA GPU hardware"]
    fn reads_real_local_gpu_stats() {
        let stats = read_gpu_stats();
        println!("live gpu stats: {:?}", stats);
        assert!(stats.available, "expected local NVIDIA GPU to be detected");
        assert!(stats.vram_total_mb.unwrap_or(0) > 0);
    }
}
