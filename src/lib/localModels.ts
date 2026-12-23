import type { ComfyEnvironment, ImportedRecipe } from '@/lib/tauri-ipc';

export function listLocalModels(env: ComfyEnvironment) {
  return [
    ...env.checkpoints.map((name) => ({ id: `checkpoint::${name}`, name, kind: 'checkpoint' as const })),
    ...env.diffusion_models.map((name) => ({ id: `unet::${name}`, name, kind: 'unet' as const })),
  ];
}

export function selectLocalModel(env: ComfyEnvironment, preferredId?: string, requestedId?: string) {
  const models = listLocalModels(env);
  if (!models.length) throw new Error('当前 ComfyUI 未列出本地底模，请检查连接的实例。');
  const id = preferredId ?? requestedId;
  const model = id === undefined ? models[0] : models.find((entry) => entry.id === id);
  if (!model) throw new Error(`当前 ComfyUI 未列出所选底模：${id}，请刷新模型清单后重新选择。`);
  return model;
}

export function missingWorkflowAssets(env: ComfyEnvironment, workflow: ImportedRecipe, loraName: string | null) {
  const { text_encoders, vaes, additional_loras } = workflow.assets;
  const groups = [
    { label: '文本编码器', required: text_encoders, available: env.text_encoders },
    { label: 'VAE', required: vaes, available: env.vaes },
    { label: 'LoRA', required: [...new Set(loraName ? [loraName, ...additional_loras] : additional_loras)], available: env.loras },
  ];
  return groups.flatMap(({ label, required, available }) =>
    required.filter((file) => !available.includes(file)).map((file) => `${label} ${file}`));
}

