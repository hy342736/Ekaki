import { agentApprovalDenied, approveAgentAction } from '@/lib/agentPermissions';
import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { freeComfyVram, isTauriRuntime, launchComfy } from '@/lib/tauri-ipc';
import { patchMessageToolStep } from '@/stores/comfyWorkflowResolver';
import type { StudioState } from '@/stores/types';
import type { ChatMessage } from '@/types/studio';

export function handleSlashCommand(
  command: string,
  sessionId: string,
  ts: string,
  state: StudioState,
  get: () => StudioState,
  set: (
    partial: Partial<StudioState> | ((s: StudioState) => Partial<StudioState>),
  ) => void,
  commitTurn: (assistantMsg: ChatMessage) => void,
): boolean {
  const approveCommand = async (msgId: string, label: string, scope: string, requiresApproval: boolean) => {
    const approved = await approveAgentAction(state.agentPermissionMode, {
      label, scope, requiresApproval,
      session: state.sessions.find((session) => session.id === sessionId)?.title ?? '当前会话',
    });
    const detail = !approved ? agentApprovalDenied
      : get().comfyEndpoint !== state.comfyEndpoint ? 'ComfyUI 端点已更改，请重新发送指令。' : null;
    if (!detail) return true;
    set((s) => ({
      messages: s.messages.map((message) => message.id === msgId ? {
        ...message,
        content: detail,
        isError: true,
        toolSteps: message.toolSteps?.map((step) => ({ ...step, status: 'error', detail })),
      } : message),
    }));
    return false;
  };
  const endpoint = `ComfyUI（${state.comfyEndpoint}）`;
  if (command === '/open-comfy') {
    const msgId = `msg_a_${Date.now() + 1}`;
    const stepId = 'step_drawer';
    commitTurn({
      id: msgId,
      sessionId,
      role: 'assistant',
      content: '正在处理 ComfyUI 画布指令。',
      toolSteps: [
        {
          id: stepId,
          name: 'toggle_comfy_drawer',
          label: '展开最右端 ComfyUI 抽屉',
          status: 'running',
        },
      ],
      timestamp: ts,
    });
    void approveCommand(msgId, '执行 /open-comfy', `打开 ${endpoint} 的画布。`, !isLoopbackEndpoint(state.comfyEndpoint)).then((approved) => {
      if (!approved) return;
      set((s) => ({
        comfyDrawerOpen: true,
        messages: patchMessageToolStep(s.messages, msgId, stepId, { status: 'done' }).map((message) =>
          message.id === msgId ? { ...message, content: '已展开 ComfyUI 画布。' } : message,
        ),
      }));
    });
    return true;
  }

  const isComfyStart =
    /^\/comfy(\s+start)?$/i.test(command) ||
    /^(?:请\s*)?(?:启动|打开|launch)\s*comfy(?:ui)?[。！!.]?$/i.test(command);

  if (isComfyStart) {
    const msgId = `msg_a_${Date.now() + 1}`;
    const stepId = 'step_launch_comfy';
    if (!isTauriRuntime()) {
      commitTurn({
        id: msgId,
        sessionId,
        role: 'assistant',
        isError: true,
        content:
          '当前运行在**浏览器预览模式**，无法直接拉起本机系统进程。\n- 请在终端执行 `npm run tauri dev` 启动桌面端后再发送 `/comfy start`。',
        toolSteps: [
          {
            id: stepId,
            name: 'launch_comfy',
            label: '检查桌面运行时并拉起 ComfyUI',
            status: 'error',
            summary: '当前为浏览器预览模式（无 Tauri IPC）',
          },
        ],
        timestamp: ts,
      });
      return true;
    }

    commitTurn({
      id: msgId,
      sessionId,
      role: 'assistant',
      content: '正在处理 ComfyUI 启动指令。',
      toolSteps: [
        {
          id: stepId,
          name: 'approve_launch_comfy',
          label: '扫描本机路径并启动 ComfyUI',
          status: 'running',
          summary: state.comfyConnected
            ? `已连接 ${state.comfyEndpoint}`
            : state.comfyInstallPath || '自动探测本机安装',
        },
      ],
      timestamp: ts,
    });

    void (async () => {
      if (!await approveCommand(msgId, '执行 /comfy start', `启动或连接 ${endpoint}。`, true)) return;
      const t0 = performance.now();
      set((s) => ({
        comfyLaunching: true,
        messages: patchMessageToolStep(s.messages, msgId, stepId, { name: 'launch_comfy' }),
      }));
      try {
        const launchMsg = await launchComfy(state.comfyInstallPath || null, state.comfyEndpoint);
        await get().pollHardwareAndComfy();
        const elapsed = Math.round(performance.now() - t0);
        set((s) => ({
          messages: patchMessageToolStep(s.messages, msgId, stepId, {
            status: s.comfyConnected ? 'done' : 'running',
            durationMs: elapsed,
            summary: launchMsg,
          }).map((message) => message.id === msgId ? { ...message, content: launchMsg } : message),
        }));
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        set((s) => ({
          comfyLaunching: false,
          messages: patchMessageToolStep(s.messages, msgId, stepId, {
            status: 'error',
            durationMs: Math.round(performance.now() - t0),
            summary: errMsg,
          }),
        }));
        get().showToast(errMsg, 'warn');
      }
    })();
    return true;
  }

  if (/^\/free$/i.test(command)) {
    const msgId = `msg_a_${Date.now() + 1}`;
    if (!isTauriRuntime() || !state.comfyConnected) {
      commitTurn({
        id: msgId,
        sessionId,
        role: 'assistant',
        isError: true,
        content: '当前未连接到运行中的本地 ComfyUI，无法执行 `/free` 释放显存。',
        toolSteps: [
          {
            id: 'step_free',
            name: 'free_comfy_vram',
            label: '调用 ComfyUI /free 卸载显存',
            status: 'error',
            summary: 'ComfyUI 未连接',
          },
        ],
        timestamp: ts,
      });
      return true;
    }

    commitTurn({
      id: msgId,
      sessionId,
      role: 'assistant',
      content: '正在处理 ComfyUI 显存释放指令。',
      toolSteps: [
        {
          id: 'step_free',
          name: 'free_comfy_vram',
          label: 'POST /free 卸载缓存模型',
          status: 'running',
        },
      ],
      timestamp: ts,
    });

    void (async () => {
      if (!await approveCommand(msgId, '执行 /free', `卸载 ${endpoint} 当前加载的模型，释放显存。`, true)) return;
      const t0 = performance.now();
      try {
        await freeComfyVram(state.comfyEndpoint);
        await get().pollHardwareAndComfy();
        set((s) => ({
          messages: s.messages.map((m) =>
            m.id === msgId
              ? {
                  ...m,
                  content: '已卸载 ComfyUI 常驻模型并刷新当前显存读数。',
                  toolSteps: m.toolSteps?.map((st) => ({
                    ...st,
                    status: 'done' as const,
                    durationMs: Math.round(performance.now() - t0),
                    summary: '已释放模型显存',
                  })),
                }
              : m,
          ),
        }));
        get().showToast('已卸载 ComfyUI 模型并释放显存', 'keep');
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        set((s) => ({
          messages: patchMessageToolStep(s.messages, msgId, 'step_free', {
            status: 'error',
            durationMs: Math.round(performance.now() - t0),
            summary: errMsg,
          }),
        }));
      }
    })();
    return true;
  }

  if (/^\/check$/i.test(command)) {
    const msgId = `msg_a_${Date.now() + 1}`;
    if (!isTauriRuntime()) {
      commitTurn({
        id: msgId,
        sessionId,
        role: 'assistant',
        isError: true,
        content:
          '当前运行在**浏览器预览模式**，无法读取本机 NVML 显存或探测本地 ComfyUI。\n\n| 检测项目 | 当前状态 |\n| --- | --- |\n| 运行环境 | 浏览器预览（需 Tauri 桌面端） |\n| 本地 GPU / NVML | 未接入 |\n| ComfyUI 节点探测 | 未接入 |',
        toolSteps: [
          {
            id: 'step_gpu',
            name: 'nvml_gpu_probe',
            label: 'NVML 读取本机显卡显存',
            status: 'error',
            summary: '浏览器模式跳过',
          },
          {
            id: 'step_env',
            name: 'inspect_comfy_environment',
            label: 'ComfyUI 模型与关键节点体检',
            status: 'error',
            summary: '浏览器模式跳过',
          },
        ],
        timestamp: ts,
      });
      return true;
    }

    commitTurn({
      id: msgId,
      sessionId,
      role: 'assistant',
      content: '正在执行本机显卡显存、ComfyUI 端口健康度与模型节点体检…',
      toolSteps: [
        {
          id: 'step_gpu',
          name: 'nvml_gpu_probe',
          label: 'NVML 读取本机 GPU 与显存占用',
          status: 'running',
        },
        {
          id: 'step_health',
          name: 'comfy_health_check',
          label: `探测本地 ComfyUI (${state.comfyEndpoint})`,
          status: 'running',
        },
        {
          id: 'step_env',
          name: 'inspect_comfy_environment',
          label: '扫描底模、Text Encoder、VAE 与关键节点',
          status: 'running',
        },
      ],
      timestamp: ts,
    });

    const t0 = performance.now();
    void (async () => {
      if (!await approveCommand(msgId, '执行 /check', `检查本机显卡和 ${endpoint} 的环境。`, !isLoopbackEndpoint(state.comfyEndpoint))) return;
      await get().pollHardwareAndComfy();
      const tHealth = Math.round(performance.now() - t0);
      const env = get().comfyConnected
        ? await get().refreshComfyEnvironment()
        : null;
      const tTotal = Math.round(performance.now() - t0);
      const latest = get();

      const vramCell =
        latest.vramUsedGb !== null && latest.vramTotalGb !== null
          ? `${latest.vramUsedGb.toFixed(1)} / ${latest.vramTotalGb} GB (${latest.gpuName ?? 'NVIDIA GPU'})`
          : '未检测到 NVIDIA GPU';

      const reportMarkdown = env
        ? [
            '### 本地创作环境体检报告',
            '',
            '| 检查项 | 检测结果 | 说明 |',
            '| --- | --- | --- |',
            `| 本机显卡 / 显存 | ${vramCell} | NVML 实时采集 |`,
            `| ComfyUI 服务 | 在线 (\`${latest.comfyEndpoint}\`) | 版本 ${latest.comfyVersion ?? '已响应'} |`,
            `| 一体底模 Checkpoints | ${env.checkpoints.length} 个 | \`models/checkpoints/\` |`,
            `| 分体底模 UNET | ${env.diffusion_models.length} 个 | \`models/diffusion_models/\` |`,
            `| Text Encoders / VAE | ${env.text_encoders.length} / ${env.vaes.length} | \`CLIPLoader\` / \`VAELoader\` |`,
            `| 本地 LoRA | ${env.loras.length} 个 | \`models/loras/\` |`,
            `| 角色一致性 & 修脸节点 | IPAdapter ${env.has_ipadapter ? '就绪' : '缺失'} · FaceDetailer ${env.has_facedetailer ? '就绪' : '缺失'} | ControlNet ${env.has_controlnet ? '就绪' : '缺失'} |`,
          ].join('\n')
        : [
            '### 本地创作环境体检报告',
            '',
            '| 检查项 | 检测结果 |',
            '| --- | --- |',
            `| 本机显卡 / 显存 | ${vramCell} |`,
            `| ComfyUI 服务 | 未连接（\`${latest.comfyEndpoint}\`） |`,
            '',
            '- 可直接发送 `/comfy start` 拉起本地 ComfyUI，或在设置页检查安装路径。',
          ].join('\n');

      set((s) => ({
        messages: s.messages.map((m) =>
          m.id === msgId
            ? {
                ...m,
                content: reportMarkdown,
                toolSteps: [
                  {
                    id: 'step_gpu',
                    name: 'nvml_gpu_probe',
                    label: 'NVML 读取本机 GPU 与显存占用',
                    status: latest.gpuName ? 'done' : 'error',
                    durationMs: tHealth,
                    summary: vramCell,
                  },
                  {
                    id: 'step_health',
                    name: 'comfy_health_check',
                    label: `探测本地 ComfyUI (${latest.comfyEndpoint})`,
                    status: latest.comfyConnected ? 'done' : 'error',
                    durationMs: tHealth,
                    summary: latest.comfyConnected ? '200 OK 在线' : '端口未响应',
                  },
                  {
                    id: 'step_env',
                    name: 'inspect_comfy_environment',
                    label: '扫描底模、Text Encoder、VAE 与关键节点',
                    status: env ? 'done' : 'error',
                    durationMs: tTotal,
                    summary: env
                      ? `${env.checkpoints.length} Ckpt / ${env.diffusion_models.length} UNET / ${env.loras.length} LoRA`
                      : '跳过（ComfyUI 未连接）',
                  },
                ],
              }
            : m,
        ),
      }));
    })();
    return true;
  }

  return false;
}
