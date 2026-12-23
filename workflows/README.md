# 内置工作流说明

本目录存放 Ekaki 的 **3 个最小底模底座模板**（ComfyUI API JSON 格式）：

| 文件 | 用途 |
|---|---|
| `txt2img_basic.json` | 通用一体式 Checkpoint 底座（SDXL / Illustrious / NoobAI 等） |
| `anima_txt2img.json` | Anima 分体加载（UNET / CLIP / VAE）底座 |
| `krea2_turbo_txt2img.json` | Krea 2 Turbo 分体加载 + `ConditioningZeroOut` 底座 |

## 原子工作流在哪里？

Ekaki 没有把所有组合穷举成静态 `.json` 文件，而是在 Rust 核心 [`crates/ekaki-core/src/comfy/`](../crates/ekaki-core/src/comfy/) 中按用户参数与本机环境**动态拼装原子管线**：

- **多 LoRA 串联、单采 / 双采高清与 IPAdapter**：`workflow.rs`
- **可自由排序的原子后处理组合**（放大模型 + 换底模 / 换 LoRA 二采，支持先放大再二采或先二采再放大）：`composition.rs`
- **局部重绘与精修模块**（标准 VAE 蒙版、裁剪回贴、LanPaint、Anima LLLite、Krea 2 AnyPaint、高清放大）：`refinement.rs`、`inpaint_tools.rs`
- **自定义工作流解析与局部改造补丁**（在副本中按需插入放大、二采、锐化）：`custom_workflows.rs`、`custom_workflows/patch.rs`

用户在桌面端导入或「另存为模板」的工作流保存在本机应用数据目录，不会写入仓库。
