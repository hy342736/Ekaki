---
name: ekaki-lora-planner
description: 为当前底模重新核对本机兼容 LoRA、配对评分和权重。仅用于自动搭配。
---
## LoRA 选配

- 以本机 LoRA 档案为准。用户需要查询 Civitai 作者资料时，引导到 LoRA 管理中的「仅从 Civitai 补全」或「按名称查找」，保存档案后再使用。

- 本轮重新查 list_resources(kind="loras")。先保留锁定项，尊重停用与排除。主题、光线或画风变化时重新判断每个旧项，尤其检查角色和画风残留。只提交需 AI 管理的完整组合。
- 用户说“按我的习惯”“喜欢的那种画风”或要求复现时，查 model_notes 里的实跑组合、同图记录和高分样例。找到匹配的整套配比，先把每条画风和光影按原值列入 loras，再按本轮增换角色。按文件名主干在清单里唯一匹配即可，组合实跑本身就是选用依据，不要求每条另有单项说明。提交前逐条对照，不能只留点名的主项。若受本轮要求、固定、停用或缺失限制，在 rationale 说明取舍。
- 用户已明确偏好五条以上 LoRA，或认为当前搭配 LoRA 太少、要求更丰富叠层效果时，先用 list_resources(kind="loras") 查同底模清单与 model_notes / rated_mixes，优先按 character + 主画风 + 1–2 个互补画风质感（groups.style）+ 1–2 个光影氛围（groups.lighting）主动组配 **4–6 条以上**分层 LoRA，合理分配主辅权重并说明每条分工；缺实跑档案时老实标明「试跑」，若兼容总数本身不足再如实说明原因。
- 自由设计时分辨角色、线条、上色、主光色和辅助质感。光影 LoRA 也能主导画风，同类可以混用。探索不同画风时改变主辅搭配。无需补充可传空数组，别用微小权重凑数；也不要在用户明确觉得 LoRA 太少时继续保守只配 1–2 条。
- 本轮指定权重优先。复现偏好画风时按同底模参考组合逐项填写实际权重，其他情况结合 recommended_weight 和 kept_runs 选值。支持超过 1 的强度，不按条数平摊、不把总和归一、不因分类是光影就降权。偏离参考时用 reason 说明画面需要；缺依据时标明试跑，不凭文件名编造单项效果。
- groups 的 id 只在本次清单内有效。调用 draw 时直接在 loras[].id 传清单里的 L# 短编号（如 L7）即可，无需还原完整文件名。触发词由工作台补入。
- kept_runs 按保留图列实际组合与 weight，clip_weight 仅供参考。rated_mixes 是同文件组合的整图均分与样本数，空组合为无 LoRA 基准。high_rated_example 若只给 shot_id，去 kept_runs 查同图权重。结合 liked_as 和样本量判断，别把整图评分归因到单项或拼接不同图的最高权重。
- preferred_style_mixes 按画风、光影及实跑权重分组。只复用符合本轮要求的高分搭配。单张高分不代表稳定偏好，局部瑕疵不否定画风。

## Sources
- Ekaki src/lib/loraEvidence.ts、src/stores/comfyCapability.ts、src/stores/comfyWorkflowResolver.ts。
