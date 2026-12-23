# Ekaki Bridge

把本机 ComfyUI 当前画布发送到 Ekaki，保留可编辑的原画布和同一次原生转换生成的执行图。发送不会排队出图。

## 安装和使用

1. 复制整个 `ekaki_bridge` 文件夹到 `ComfyUI/custom_nodes/`，确保 `custom_nodes/ekaki_bridge/__init__.py` 和 `web/bridge.js` 都在。重启 ComfyUI，刷新原生页面。
2. 在 ComfyUI 打开工作流，用插件自己的界面选好角色、提示词和 LoRA。在「文件」菜单选择「发送当前画布到 Ekaki」。
3. Ekaki 连接同一本机实例，在「底模方言与工作流 → 自定义工作流」点击「接收本机画布」。选择最终的 SaveImage 输出，检查体检结果，按需调参、试跑或保存。
4. 需要继续编辑插件时，用「导出原画布」取得发送时的 JSON，拖回 ComfyUI。已保存的条目先打开「编辑参数与映射」。Ekaki 中的调参和修复仅修改执行图，原画布不含这些改动。

卸载时关闭 ComfyUI，将 `ekaki_bridge` 移出 `custom_nodes`，重启并刷新。原有 JSON 文件导入不依赖 Bridge。

## 范围

- 仅供本机单用户使用。每个 ComfyUI 实例在内存中仅留最近一次发送，5 分钟后失效，接收一次即清除。多个标签页共用这一份数据。请勿通过反向代理或多人共享服务开放。画布和执行图合计上限 16 MiB。
- 依赖 ComfyUI 前端的扩展菜单和 `graphToPrompt()`。执行图使用插件在发送时提供的值。依赖排队前回调、私有服务或临时文件的插件仍需实测。Bridge 不复制模型、插件、角色库或图片文件。
- 如果原生转换失败，先在 ComfyUI 检查缺失节点。也可以把原画布 JSON 直接导入 Ekaki 做体检。

## 回归测试

仅在独立测试实例运行，测试会使用该实例的临时收件位置。安装 Bridge、Comfyui-Anima-Tools、weilin-comfyui-tools、ComfyUI-Impact-Pack 和 rgthree-comfy。启动本机 ComfyUI 后，在有 Playwright 和 Chromium 的环境中从 Ekaki 仓库根目录执行以下命令，端口按实际调整。

```powershell
python tests/bridge_native.py http://127.0.0.1:18319
python tests/bridge_native.py http://127.0.0.1:18319 --large
```

普通测试回载 13 节点画布。大图测试增加 100 个锐化节点和两个虚拟 LoRA 条目，核对开关和权重。两项均比较完整原画布和执行图，检查空画布、重复接收以及队列和历史，均不提交生成任务。
