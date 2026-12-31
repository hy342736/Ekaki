import {
  checkComfyHealth,
  freeComfyVram,
  getGpuStats,
  inspectComfyEnvironment,
  isTauriRuntime,
  launchComfy,
  listCardPngs,
  scanLocalComfyPaths,
} from '@/lib/tauri-ipc';
import { studioCard } from '@/stores/comfyWorkflowResolver';
import type { HardwareSlice, StudioSliceCreator } from '@/stores/types';

const inFlightHealthPolls = new Map<string, Promise<void>>();

export const createHardwareSlice: StudioSliceCreator<HardwareSlice> = (set, get) => ({
  comfyEndpoint: 'http://127.0.0.1:8188',
  comfyInstallPath: '',
  detectedComfyPaths: [],
  comfyConnected: false,
  comfyManagedByEkaki: false,
  comfyLaunching: false,
  comfyVersion: null,
  comfyEnv: null,
  envInspecting: false,
  gpuName: null,
  vramUsedGb: null,
  vramTotalGb: null,

  setComfyEndpoint: (comfyEndpoint) =>
    set((s) => s.comfyEndpoint === comfyEndpoint ? s : {
      comfyEndpoint,
      selectedComfyWorkflow: '',
      composition: undefined,
      activeWorkflowTopology: null,
      comfyConnected: false,
      comfyManagedByEkaki: false,
      comfyLaunching: false,
      comfyVersion: null,
      comfyEnv: null,
      envInspecting: false,
    }),

  setComfyInstallPath: (comfyInstallPath) => set({ comfyInstallPath }),

  initLocalComfyDiscovery: async () => {
    if (!isTauriRuntime()) return;
    void listCardPngs().then(
      (cards) => set({ characters: cards.map(studioCard) }),
      (error: unknown) => get().showToast(String(error), 'warn'),
    );
    const paths = await scanLocalComfyPaths().catch(() => []);
    if (paths.length === 0) return;
    set((s) => ({
      detectedComfyPaths: paths,
      comfyInstallPath: s.comfyInstallPath || paths[0],
    }));
  },

  pollHardwareAndComfy: async () => {
    if (!isTauriRuntime()) return;
    const endpoint = get().comfyEndpoint;
    const existing = inFlightHealthPolls.get(endpoint);
    if (existing) return existing;
    const task = (async () => {
      const wasConnected = get().comfyConnected;
      const [gpu, health] = await Promise.all([
        getGpuStats().catch(() => null),
        checkComfyHealth(endpoint).catch(() => null),
      ]);
      if (get().comfyEndpoint !== endpoint) return;

      let didConnect = false;
      set((s) => {
        const nextConnected = health ? health.connected : s.comfyConnected;
        didConnect = nextConnected && !s.comfyConnected;
        const updatedMessages = nextConnected && s.messages.some((message) =>
          message.toolSteps?.some((step) => step.name === 'launch_comfy' && step.status === 'running'))
          ? s.messages.map((m) =>
              m.toolSteps?.some(
                (st) => st.name === 'launch_comfy' && st.status === 'running',
              )
                ? {
                    ...m,
                    toolSteps: m.toolSteps.map((st) =>
                      st.name === 'launch_comfy' && st.status === 'running'
                        ? {
                            ...st,
                            status: 'done' as const,
                            summary: `已在 ${health?.endpoint ?? s.comfyEndpoint} 就绪`,
                          }
                        : st,
                    ),
                  }
                : m,
            )
          : s.messages;

        const useComfyGpu = Boolean(
          health?.connected &&
          health.vram_total_mb &&
          health.vram_total_mb > 0 &&
          (
            (health.remote_os && health.remote_os !== 'nt') ||
            !gpu?.available ||
            (health.gpu_name && gpu.name &&
              !gpu.name.toLowerCase().includes(health.gpu_name.toLowerCase()) &&
              !health.gpu_name.toLowerCase().includes(gpu.name.toLowerCase()))
          ),
        );
        return {
          gpuName: useComfyGpu ? (health?.gpu_name ?? s.gpuName) : (gpu?.available ? gpu.name : s.gpuName),
          vramUsedGb: useComfyGpu
            ? (health?.vram_used_mb != null ? Number((health.vram_used_mb / 1024).toFixed(1)) : s.vramUsedGb)
            : (gpu?.available && gpu.vram_used_mb !== null ? Number((gpu.vram_used_mb / 1024).toFixed(1)) : s.vramUsedGb),
          vramTotalGb: useComfyGpu
            ? Number((health!.vram_total_mb! / 1024).toFixed(1))
            : (gpu?.available && gpu.vram_total_mb !== null ? Number((gpu.vram_total_mb / 1024).toFixed(1)) : s.vramTotalGb),
          comfyConnected: nextConnected,
          comfyManagedByEkaki: health
            ? health.managed_by_ekaki
            : s.comfyManagedByEkaki,
          comfyVersion: health?.comfy_version ?? s.comfyVersion,
          comfyLaunching: health?.connected ? false : s.comfyLaunching,
          comfyEnv: health && !health.connected ? null : s.comfyEnv,
          messages: updatedMessages,
        };
      });

      if (didConnect) {
        get().bumpEndpointShotsReload(endpoint);
      }

      if (
        health?.connected &&
        (!wasConnected || get().comfyEnv === null) &&
        !get().envInspecting
      ) {
        void get().refreshComfyEnvironment();
      }
      if (health?.connected && (didConnect || get().activeWorkflowTopology === null) && !get().topologyLoading) {
        void get().refreshActiveWorkflowTopology(true);
      }
    })().finally(() => {
      if (inFlightHealthPolls.get(endpoint) === task) {
        inFlightHealthPolls.delete(endpoint);
      }
    });
    inFlightHealthPolls.set(endpoint, task);
    return task;
  },

  refreshComfyEnvironment: async () => {
    if (!isTauriRuntime()) return null;
    const endpoint = get().comfyEndpoint;
    set({ envInspecting: true });
    try {
      const env = await inspectComfyEnvironment(endpoint);
      if (get().comfyEndpoint !== endpoint) return null;
      set((s) => ({
        comfyEnv: env,
        selectedCheckpoint: (
          s.selectedModelKind === 'checkpoint'
            ? env.checkpoints
            : env.diffusion_models
        ).includes(s.selectedCheckpoint)
          ? s.selectedCheckpoint
          : '',
        selectedClip: env.text_encoders.includes(s.selectedClip)
          ? s.selectedClip
          : '',
        selectedVae: env.vaes.includes(s.selectedVae) ? s.selectedVae : '',
      }));
      return env;
    } catch {
      return null;
    } finally {
      if (get().comfyEndpoint === endpoint) set({ envInspecting: false });
    }
  },

  scanComfyPaths: async () => {
    if (!isTauriRuntime()) {
      get().showToast(
        '当前为浏览器预览模式；扫描本机路径需在 Tauri 桌面端运行',
        'info',
      );
      return [];
    }
    const paths = await scanLocalComfyPaths();
    set((s) => ({
      detectedComfyPaths: paths,
      comfyInstallPath: s.comfyInstallPath || paths[0] || '',
    }));
    get().showToast(
      paths.length > 0
        ? `扫描到 ${paths.length} 个本机 ComfyUI 安装`
        : '未自动发现常见安装目录，请手动填写启动脚本或 ComfyUI.exe 路径',
      paths.length > 0 ? 'keep' : 'warn',
    );
    return paths;
  },

  launchLocalComfy: async () => {
    if (!isTauriRuntime()) {
      get().showToast(
        '当前为浏览器预览模式；请通过 `npm run tauri dev` 在桌面端拉起本地 ComfyUI',
        'warn',
      );
      return;
    }
    set({ comfyLaunching: true });
    try {
      const msg = await launchComfy(
        get().comfyInstallPath || null,
        get().comfyEndpoint,
      );
      get().showToast(msg, 'keep');
      await get().pollHardwareAndComfy();
    } catch (err) {
      set({ comfyLaunching: false });
      get().showToast(err instanceof Error ? err.message : String(err), 'warn');
    }
  },

  freeComfyMemory: async () => {
    if (!isTauriRuntime()) return;
    try {
      await freeComfyVram(get().comfyEndpoint);
      get().showToast('已卸载 ComfyUI 模型并释放显存', 'keep');
      await get().pollHardwareAndComfy();
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), 'warn');
    }
  },
});
