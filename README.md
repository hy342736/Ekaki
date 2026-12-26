<p align="center">
  <img src="public/ekaki.png" alt="Ekaki Logo" width="108" />
</p>

<h1 align="center">Ekaki</h1>

<p align="center">
  <strong>面向本地 ComfyUI 二次元创作者的开源桌面 AI 创作工作台</strong><br />
  <sub>Open-source desktop AI studio for local ComfyUI anime creators</sub>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache--2.0-1B95F2.svg" /></a>
  <a href="https://github.com/hy342736/Ekaki/releases/latest"><img alt="GitHub Release" src="https://img.shields.io/github/v/release/hy342736/Ekaki?color=0EA97A&label=Release" /></a>
  <img alt="Electron + Rust" src="https://img.shields.io/badge/Shell-Electron%20%2B%20Rust-0F203D.svg" />
  <img alt="React 19 + Tailwind v4" src="https://img.shields.io/badge/UI-React%2019%20%2B%20Tailwind%20v4-38C6FF.svg" />
  <img alt="ComfyUI Local-First" src="https://img.shields.io/badge/ComfyUI-Local--First-0EA97A.svg" />
  <img alt="Platform: Windows + NVIDIA" src="https://img.shields.io/badge/Platform-Windows%20%2B%20NVIDIA-7866E0.svg" />
</p>

<p align="center">
  <img src="public/ekaki-showcase.jpg" alt="Ekaki 创作工作台实机预览" width="840" />
</p>

---

**Ekaki** 采用 **Electron 外壳 + 独立 Rust 核心守护进程** 架构，以亮色系二次元创作工作室为设计语言，专为本地 **ComfyUI** 创作者打造：**通过你的打分与反馈持续学习审美偏好**，直接看懂本地工作流与 LoRA 档案自主配词出图，还能最小化到系统托盘**挂机持续抽卡**。

## 核心亮点

- **越画越懂你 · 打分反馈与审美学习**：支持为每张成图 **1–5 星打分**并标注细粒度反馈（喜欢**画风 / 构图 / 光影 / 色彩 / 质感 / 角色**，或区分不满意维度与「局部瑕疵」以免误伤画风与 LoRA 推荐）；自动从历史评分、雷区记忆与同底模实跑证据中沉淀偏好与高分 LoRA 权重配比，并支持挑选样图生成专属「**视觉审美档案**」，后续出图越画越合口味。
- **挂机持续抽卡 · 自动创作与素材清单**：一句话开启 **灵感抽卡 / 主题系列 / 持续生成**（10 张、50 张、自定义数量或无限续抽），结合近期评分与反馈自动避雷、变化构图与非锁定 LoRA；同时支持导入 Galgame 等**带前置依赖的素材清单**（立绘 → 差分 → CG），编辑计划确认后单张串行执行，支持**最小化到系统托盘挂机、自动防睡眠、暂停/继续与重启断点恢复**。
- **真正看懂你的工作流 · 自主配词与多 LoRA 组合**：直接读取本地 ComfyUI 工作流拓扑（无需截屏喂给网页 AI），结合底模方言（Anima、Krea 2、Illustrious、NoobAI、SDXL、FLUX 等）与本机 `.safetensors` 档案，自主选择兼容 LoRA、推荐权重并给出搭配理由；白盒配方卡支持一键就地改参数重跑，多 LoRA、双采高清与后处理管线由 Rust 动态拼装。
- **好图随时沉淀 · 画风卡 / 角色卡与轻量局部重绘**：满意的成图一键「**存为画风卡 / 角色卡**」，AI 自动结合成图与配方提炼可迁移的画风描述与 LoRA 配比并写入便携 PNG，跨会话 `@卡片` 即可复用（自动附带封面视觉上下文）；局部瑕疵可打开轻量涂抹蒙版重绘，支持工具前检与 **LanPaint / Anima LLLite / Krea 2 AnyPaint** 等重绘方案。
- **零侵入原生画布协同 + 本地隐私优先**：右侧按需展开 ComfyUI 原生画布抽屉（无 `<iframe>`，自动扫描托管、实时潜空间预览、节点体检与报错人话诊断）；所有原图仅留本地 ComfyUI 输出目录（图库不存 Base64），API 密钥存系统凭据管理器，外网请求统一走用户 HTTP/SOCKS5 代理。

## 使用自己的工作流

用自定义工作流创作新图时，Ekaki 会清空所选输出中识别到的旧提示词，包括合并进正向词的质量描述，再写入本轮内容。原工作流文件不变。想让一组图共用某些内容，直接告诉助手，例如「这组都用全身远景，保留暖色逆光」。只改采样参数或重跑原配方时沿用原词。

## 搜索创作资料

- 在对话中说「联网搜一下 Anima 的官方提示词写法，结合我的画风卡给两版建议」。Agent 会提炼关键词，用网页摘要整理答复。展开「网页来源」可查看原文链接。
- 只想自己查资料时，输入 `/search 动画背景 空气透视`。指令直接使用你输入的关键词，保留草稿参考图，无需配置对话模型。
- 输入框地球菜单默认「自动」。先用模型知识、创作技能和已有资料。缺少影响结果的事实才按需查证。明确要求联网时先取得来源，离线和本地查询优先。「关闭」也会停用 `/search`。
- 无需部署搜索服务。部分 OpenAI 官方 Responses 模型使用原生搜索，可能产生额外费用。其他线路及 `/search` 使用 [Exa 公共服务](https://exa.ai/docs/get-started/exa-mcp)，需要法典案例时通过 Exa 找 [PixAI](https://pixai.art/) 作品页，配对读取同一作品的公开正向词节选和缩略图。摄影和实物参考来自 [Openverse](https://openverse.org/)。仅有文字时不会当作已看图。公共服务可能限流。默认先确认外发内容，「完全访问」会自动执行。请勿在关键词中填写私人信息。
- 需要查资料的自动创作会在开头研究一次，后续每张沿用提炼出的技法。修改创作方向会清除旧摘要。
- 日常生图和自动创作直接读取本地 LoRA 档案。需要作者资料时，在 LoRA 管理中按哈希补全，或按名称查找并选择具体版本，确认后保存档案。

## 技术架构

| 层级 | 技术栈 | 职责 |
|---|---|---|
| **桌面外壳** | Electron（融合标题栏 + 原生 `WebContentsView` + 受控 `preload`） | 窗口生命周期、系统托盘、防睡眠、`comfy-output://` 协议代理、隔离画布投影 |
| **前端工作台** | React 19 + TypeScript (Strict) + Vite + Tailwind CSS v4 + `shadcn/ui` + Zustand | 对话流、白盒配方卡、图库筛选、自动创作计划编辑器、蒙版重绘与设置控制台 |
| **Rust 核心守护进程** | `crates/ekaki-core`（Edition 2021 + `axum` + `rusqlite` + `safetensors` + `png` + `nvml-wrapper`） | ComfyUI 托管与 HTTP/WS 通信、纯 Rust 模型头解析、工作流拓扑分析、PNG 卡片编解码、统一代理 `HttpClientFactory`、GPU 显存监控 |
| **Agent 运行时** | `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core` | 多厂商 LLM 流式调用、TypeBox 工具定义、上下文管理与压缩（经 Rust 核心转发，无 Node Sidecar） |

## 快速开始

### 直接下载（推荐）

普通创作者无需安装 Node.js 或 Rust，可直接前往 [GitHub Releases](https://github.com/hy342736/Ekaki/releases/latest) 下载最新 Windows 安装包：

- **安装版**：`Ekaki-Setup-0.1.3.exe`（支持自定义安装路径与桌面快捷方式）

### 自动更新与数据安全

- 桌面端内置 **GitHub Releases 更新检查**（走设置中的统一 HTTP/SOCKS5 代理）：启动时静默检查一次新版本，若有新版仅在右下角弹出**一次性更新提示**（忽略该版本后不再打扰），也可在 **设置 → 关于与日志** 中随时手动检查、查看更新日志并一键下载校验安装。
- 覆盖升级仅替换程序文件，**完整保留所有本地数据与记忆**：`%APPDATA%\dev.ekaki.studio`（SQLite 配方历史/评分记忆/偏好/雷区、角色卡与画风卡、自定义工作流）、Windows 凭据管理器中的 API 密钥以及本地 ComfyUI 生成原图均不受影响。

### 环境要求（源码开发）

- **操作系统**：Windows 10 / 11（优先适配 Windows + NVIDIA 生态）
- **开发工具**：Node.js 20+、Rust Stable Toolchain
- **推理后端**：本地已安装的 ComfyUI（桌面版或便携版均可）

### 从源码开发与打包

```powershell
# 1. 克隆仓库并安装前端依赖
git clone https://github.com/hy342736/Ekaki.git
cd Ekaki
npm install

# 2. 编译独立 Rust 核心守护进程（产物输出至 dist-electron/bin/ 并自动清理 target）
npm run build:core

# 3. 启动桌面端热重载开发模式（Vite + Electron）
npm run dev:desktop

# 4. 构建 Windows 安装包（产物输出至 release/）
npm run dist:win
```

## 目录结构

```text
Ekaki/
├── crates/ekaki-core/     # 独立 Rust 核心守护进程（axum 回环服务、ComfyUI/模型/卡片/SQLite）
├── electron/              # Electron 主进程、preload、协议代理、WebContentsView 抽屉与托盘
├── src/                   # React 19 + TypeScript 前端工作台与 Pi Agent 技能/工具层
├── profiles/              # 明文底模方言 JSON（_base_tags / _base_natural 与各底模覆写，欢迎 PR）
├── workflows/             # 内置底模基础工作流模板（更多原子管线由 Rust 核心动态拼装，见 workflows/README.md）
├── comfyui/ekaki_bridge/  # 可选 ComfyUI 桥接扩展
├── tests/                 # 离线 Playwright 回归测试脚本
├── CONTRIBUTING.md        # 贡献指南
└── LICENSE                # Apache-2.0 开源协议
```

## 路线图

- **v0.1（当前主线 · 本地 ComfyUI 核心闭环）**：Electron + Rust 核心架构、原生画布投影、多厂商 Agent 对话与工作流透视、底模方言编译、自动创作与素材清单调度、PNG 角色卡/画风卡与 AI 画风提取、本地图库与离线回看。
- **v0.2（本机精修与图库增强）**：完善轻量局部重绘、FaceDetailer 修脸、VLM 视觉审图、多角色同框模板与 Civitai 断点下载体验。
- **v0.3（本机 LoRA 炼丹工坊）**：素材收集 → VLM 差异化打标 → 训练前显存/耗时红黄绿灯预测 → Kohya / ai-toolkit 无头训练与自动绑卡。
- **v0.4（开源生态）**：开放 `profiles/` 与 `workflows/` 社区贡献规范，推进 macOS / Linux 适配。

## 参与贡献

欢迎提交 Issue 或 PR 完善底模方言档案、工作流模板、节点报错提示或功能修复，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

本项目基于 [Apache License 2.0](LICENSE) 开源。
