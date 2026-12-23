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

**Ekaki** 采用 **Electron 外壳 + 独立 Rust 核心守护进程** 架构，以亮色系二次元创作工作室为设计语言，专注于打通本地 **ComfyUI** 的对话式创作、自动生图队列、角色卡/画风卡复用与精修体验。

## 核心特性

- **ComfyUI 原生画布协同**：最右侧提供按需展开/收起的隔离原生 `WebContentsView` 画布抽屉（无 `<iframe>`），支持本机 ComfyUI 自动扫描与托管、实时潜空间预览、节点体检与报错人话诊断。
- **白盒对话 Agent 与底模方言编译**：基于 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`，支持多厂商 LLM（OpenAI 兼容 / Anthropic / Gemini / DeepSeek / 本地 Ollama）。Agent 可读取真实工作流拓扑、按底模方言（Anima、Krea 2、Illustrious、NoobAI、SDXL、FLUX 等）编译提示词，并结合本机 `.safetensors` 档案与实跑证据智能搭配 LoRA 组合。
- **自动创作与后台队列**：支持灵感抽卡、主题系列和带前置依赖关系的素材清单（如 Galgame 立绘 / 表情差分 / 事件 CG）。支持计划编辑与确认、单张串行提交、暂停/继续/重启断点恢复，以及运行时最小化到系统托盘与防止系统自动睡眠。
- **便携角色卡 / 画风卡与局部重绘**：支持 PNG `tEXt` 元数据角色卡与画风卡导入导出、结合成图与配方的 AI 视觉画风提取、跨轮视觉上下文，以及轻量涂抹蒙版与局部重绘前检工具。
- **本地与隐私优先**：所有生成原图留在本地 ComfyUI 输出目录，图库索引仅保存文件引用（不存 Base64）；API 密钥通过系统凭据管理器（`keyring`）保存；全部外网请求统一走用户配置的 HTTP/SOCKS5 代理。

## 技术架构

| 层级 | 技术栈 | 职责 |
|---|---|---|
| **桌面外壳** | Electron（融合标题栏 + 原生 `WebContentsView` + 受控 `preload`） | 窗口生命周期、系统托盘、防睡眠、`comfy-output://` 协议代理、隔离画布投影 |
| **前端工作台** | React 19 + TypeScript (Strict) + Vite + Tailwind CSS v4 + `shadcn/ui` + Zustand | 对话流、白盒配方卡、图库筛选、自动创作计划编辑器、蒙版重绘与设置控制台 |
| **Rust 核心守护进程** | `crates/ekaki-core`（Edition 2021 + `axum` + `rusqlite` + `safetensors` + `png` + `nvml-wrapper`） | ComfyUI 托管与 HTTP/WS 通信、纯 Rust 模型头解析、工作流拓扑分析、PNG 卡片编解码、统一代理 `HttpClientFactory`、GPU 显存监控 |
| **Agent 运行时** | `@earendil-works/pi-ai` + `@earendil-works/pi-agent-core` | 多厂商 LLM 流式调用、TypeBox 工具定义、上下文管理与压缩（经 Rust 核心转发，无 Node Sidecar） |

## 快速开始

### 直接下载（推荐）

普通创作者无需安装 Node.js 或 Rust，可直接前往 [GitHub Releases](https://github.com/hy342736/Ekaki/releases/latest) 下载最新 Windows 安装包或免安装便携版：

- **安装版**：`Ekaki Setup 0.1.0.exe`（支持自定义安装路径与桌面快捷方式）
- **便携版**：`Ekaki 0.1.0.exe`（下载即用）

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

# 4. 构建 Windows 安装包 / 便携版（产物输出至 release/）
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
