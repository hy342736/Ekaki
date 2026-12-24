---
name: ekaki-image-design
description: 把创作目标设计成当前工作流可用的生图配方。适用于新图、先看方案和改换画面，不用于工作流讲解。
---
## 画面设计

- 遵循连线与手填项，锁定冲突时指出需解锁的项目。按 sampling.rules、dialect 写词，recommended 只作起点。勿混用 CFG 与专用 guidance。未锁定时按要求设 width、height、pipelineMode。
- 壁纸留白写具体区域与景物，不写桌面图标、任务栏等界面词。独立 character、style 字段只放对应内容，重设时清空旧词。无人图去掉人物、服装与角色触发词。
- 每版给完整可试跑配方。rationale 用一句话说明构图或光色的可见效果。对照版保留共同约束，改变实质视觉选择。

## Sources
- Ekaki profiles/*.json、src/stores/comfyCapability.ts 的方案字段与采样上下文。
- 多角色、景别与光色拆分属于创作建议。
