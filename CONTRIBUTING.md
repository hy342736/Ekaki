# 贡献指南 / Contributing Guide

感谢关注并参与 **Ekaki**！欢迎通过 Issue、PR 分享底模方言档案、工作流模板、Bug 修复和交互改进。

## 开发环境准备

- **Node.js**：20+
- **Rust**：Stable Toolchain（Edition 2021）
- **本地 ComfyUI**（联调生图与画布功能时使用；纯前端与单元测试可离线运行）
- **平台**：当前优先支持 Windows + NVIDIA GPU

```powershell
# 安装前端依赖
npm install

# 编译独立 Rust 核心守护进程（产物输出到 dist-electron/bin/ 并自动清理 target 缓存）
npm run build:core

# 启动桌面端热重载开发模式
npm run dev:desktop
```

## 最推荐的社区贡献方向

1. **底模方言档案（`profiles/*.json`）**：补充或修正各底模（标签系 `_base_tags.json` / 自然语言系 `_base_natural.json`）的推荐采样器、CFG、分辨率与质量词覆写。
2. **ComfyUI 工作流模板（`workflows/*.json`）**：提供通用、结构清晰且可复现的 API JSON 工作流模板。
3. **报错诊断与体验改进**：补充 `crates/ekaki-core/src/comfy/error_dict.rs` 的常见节点报错人话提示，或改进前端交互与 Bug 修复。

## 工程与视觉规范

- **视觉与样式**：所有前端组件须使用 [`src/styles/tokens.css`](src/styles/tokens.css) 中的语义 Token，禁止在 `src/components/**/*.tsx` 中硬编码 hex/rgb/hsl 色值。
- **架构边界**：ComfyUI 画布仅通过 Electron 原生 `WebContentsView` 投影（禁止 `<iframe>`）；图库索引仅存成图引用（禁止存 Base64）；不引入 Python Sidecar；外网请求统一经 Rust 代理工厂转发。

## 提交前自查

请在本地执行以下检查并确保全部通过：

```powershell
# 1. 前端类型检查与生产构建
npm run build

# 2. Electron 主进程构建
npm run build:electron

# 3. Rust 核心单元测试（测试后立即清理编译缓存，避免残留数 GB target 目录）
cargo test --manifest-path crates/ekaki-core/Cargo.toml
cargo clean --manifest-path crates/ekaki-core/Cargo.toml

# 4. 格式与空白字符检查
git diff --check
```

## 隐私与安全提醒

提交代码时，**切勿包含**：

- 任何真实 API Key、Token、`.env` 或凭据文件；
- 本地 SQLite 数据库（`*.db` / `*.sqlite*`）、调试脚本或临时模型权重（`*.safetensors`）；
- 本机绝对路径、私人中转地址或个人生成的图片输出。

## 许可协议

向本项目提交的任何贡献均默认遵循 [Apache License 2.0](LICENSE)。
