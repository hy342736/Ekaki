import kreaWorkflow from '../../workflows/krea2_turbo_txt2img.json';
import animaWorkflow from '../../workflows/anima_txt2img.json';
import { readShotReference, type ComfyEnvironment, type InpaintAdapterId } from '@/lib/tauri-ipc';
import type { InpaintSuggestion } from '@/stores/types';
import type { LoraSelection, RecipeData, ShotItem } from '@/types/studio';

export const repairTargets = [
  { id: 'remove', label: '删除多余部分', hint: '只涂多余部分，避开要保留的轮廓', brush: 12, strength: 1, context: 2.5, feather: 2,
    detail: 'seamless continuation of the surrounding background, matching adjacent textures, edges, lighting and shadows' },
  { id: 'hand', label: '重构整手', hint: '涂满手掌和全部手指，保留手腕作为衔接', brush: 26, strength: 0.75, context: 2, feather: 5,
    detail: 'one natural hand connected to the wrist, four fingers and a clearly visible shorter thumb emerging from the side of the palm, a distinct web between the thumb and index finger, matching the original gesture, skin tone and light' },
  { id: 'hand-detail', label: '手部微调', hint: '只涂要修的指尖、指节或指甲', brush: 12, strength: 0.4, context: 3, feather: 2,
    detail: 'natural finger contours and joints, delicate nails, consistent gesture, skin tone and shadows' },
  { id: 'face', label: '脸部', hint: '涂抹需要调整的面部区域', brush: 32, strength: 0.45, context: 2, feather: 4,
    detail: 'consistent facial features, natural expression, delicate facial contours, matching light and shadows' },
  { id: 'eyes', label: '眼睛', hint: '涂抹需要调整的眼睛', brush: 12, strength: 0.35, context: 2, feather: 4,
    detail: 'detailed irises, matching eye color, consistent gaze, delicate eyelashes' },
] as const;

export function isSdxlCheckpoint(checkpoint: string, profile?: string) {
  if (profile && profile !== '_base_tags') return ['sdxl_base', 'illustrious_xl', 'noobai_xl'].includes(profile);
  const name = checkpoint.split(/[\\/]/).pop()!;
  return /sd[ _-]?xl|illustrious|noob[ _-]?ai|animagine|光辉|(?:^|[._ -])(?:il|ills?|pony(?:diffusion)?)(?=$|[._ -]|xl|v?\d)/i.test(name);
}

export function recommendSampler(checkpoint: string, installed: boolean, strength: number, sdxl = isSdxlCheckpoint(checkpoint)) {
  if (!installed) return { lanpaint: false, reason: '未检测到 LanPaint' };
  if (!sdxl && /krea[ _-]?2/i.test(checkpoint)) return { lanpaint: false, reason: 'Krea 2 优先使用标准采样' };
  if (!sdxl && inpaintFamily(checkpoint) !== 'anima_lllite')
    return { lanpaint: false, reason: '未识别底模系列' };
  return strength >= 0.6
    ? { lanpaint: true, reason: '适配该底模的高强度重绘' }
    : { lanpaint: false, reason: '低强度微调' };
}

export function inpaintLoras(recipe: Pick<RecipeData, 'loras' | 'loraName' | 'loraWeight'>, original?: RecipeData) {
  // A transient graph records loader weights but loses the library categories and locks.
  const stack = (recipe.loras ?? []).map((item) => {
    const saved = original?.loras?.find((entry) => entry.filename === item.filename);
    return saved ? { ...item, category: saved.category, locked: saved.locked } : item;
  });
  if (recipe.loraName && recipe.loraName !== '无' && !stack.some((item) => item.filename === recipe.loraName))
    stack.unshift({ filename: recipe.loraName, weight: recipe.loraWeight, enabled: true, category: 'other' });
  return stack;
}

export function selectRepairLoras(stack: LoraSelection[], region: InpaintSuggestion['region']) {
  const identity = region === 'face' || region === 'eyes';
  return stack.map((item) => {
    if (item.locked || !item.enabled || item.category === 'style' || item.category === 'lighting') return item;
    if (identity && item.category === 'character') return item;
    return { ...item, enabled: false };
  });
}

export const adapterLabels = { anima_lllite: 'Anima LLLite v2', krea2_anypaint: 'Krea 2 AnyPaint', lanpaint: 'LanPaint' };

export function inpaintFamily(checkpoint: string) {
  const base = checkpoint.split(/[\\/]/).pop()!;
  return /krea2.*turbo/i.test(base) ? 'krea2_anypaint' : /anima(?!gine|tion)/i.test(base) ? 'anima_lllite' : undefined;
}

export function adapterAssets(env: ComfyEnvironment, recipe: Omit<RecipeData, 'id'>, family: InpaintAdapterId) {
  const base = (name: string) => name.split(/[\\/]/).pop()!.toLowerCase();
  const installed = (names: string[], name: string) => names.includes(name) ? name : names.find((item) => base(item) === base(name));
  const anima = family === 'anima_lllite';
  const unet = installed(env.diffusion_models, recipe.checkpoint ?? '');
  const clip = installed(env.text_encoders, recipe.clipName || (anima ? 'qwen_3_06b_base.safetensors' : 'qwen3vl_4b_fp8_scaled.safetensors'));
  const vae = installed(env.vaes, recipe.vaeName || 'qwen_image_vae.safetensors');
  const missing: string[] = [];
  if (!unet) missing.push('原图底模');
  if (!clip || !base(clip).includes(anima ? 'qwen_3_06b' : 'qwen3vl_4b')) missing.push('原图配套文本编码器');
  if (!vae || !base(vae).includes('qwen_image_vae')) missing.push('原图配套 VAE');
  return { unet, clip, vae, missing };
}

// Use a fresh graph so imported prompt joins and other generation stages cannot run during repair.
export function adapterRecipe(recipe: Omit<RecipeData, 'id'>, checkpoint: string, clipName: string, vaeName: string, family: InpaintAdapterId): Omit<RecipeData, 'id'> {
  const anima = family === 'anima_lllite';
  const graph = structuredClone(anima ? animaWorkflow : kreaWorkflow);
  graph['1'].inputs.unet_name = checkpoint;
  graph['2'].inputs.clip_name = clipName;
  graph['3'].inputs.vae_name = vaeName;
  const sampler = graph['7'].inputs;
  if (anima) {
    sampler.sampler_name = recipe.sampler;
    sampler.scheduler = recipe.scheduler ?? sampler.scheduler;
    sampler.steps = recipe.steps;
    sampler.cfg = recipe.cfg;
    Object.assign(graph['5'].inputs, { text: recipe.negative });
  }
  // ComfyUI needs a numeric JSON token, including seeds above Number.MAX_SAFE_INTEGER.
  const workflowJson = JSON.stringify(graph).replace(/"seed":\d+/, `"seed":${BigInt(recipe.seed)}`);
  return {
    checkpoint, clipName, vaeName, modelKind: 'unet', workflowName: adapterLabels[family],
    profileLabel: anima ? 'Anima' : 'Krea 2 Turbo', dialect: 'natural_language', pipelineMode: 'single_pass',
    width: recipe.width, height: recipe.height, seed: recipe.seed,
    sampler: sampler.sampler_name, scheduler: sampler.scheduler, steps: sampler.steps, cfg: sampler.cfg,
    positive: '', negative: anima ? recipe.negative : '', supportsNegative: anima,
    loraName: '', loraWeight: 0, workflowJson,
  };
}

export async function markedRepairImages(shot: ShotItem, mask: HTMLCanvasElement, context: number, wholeImage: boolean) {
  if (!shot.output) throw new Error('找不到原图。');
  const { width, height } = mask;
  const pixels = mask.getContext('2d')!.getImageData(0, 0, width, height).data;
  let left = width, top = height, right = 0, bottom = 0;
  for (let i = 3; i < pixels.length; i += 4) {
    if (!pixels[i]) continue;
    const x = (i >> 2) % width, y = Math.floor((i >> 2) / width);
    left = Math.min(x, left);
    top = Math.min(y, top);
    right = Math.max(x + 1, right);
    bottom = Math.max(y + 1, bottom);
  }
  // Match Rect::padded in refinement.rs, including masks touching an image edge.
  const side = Math.max(64, Math.ceil(Math.max(right - left, bottom - top) * context));
  const w = Math.min(width, side), h = Math.min(height, side);
  const x = Math.min(width - w, Math.max(0, Math.ceil((left + right - w) / 2)));
  const y = Math.min(height - h, Math.max(0, Math.ceil((top + bottom - h) / 2)));
  const bytes = await readShotReference({ endpoint: shot.comfyEndpoint, filename: shot.output.filename, subfolder: shot.output.subfolder });
  const image = await createImageBitmap(new Blob([bytes]));
  const render = (left: number, top: number, width: number, height: number) => {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 768 / Math.max(width, height));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, left, top, width, height, 0, 0, canvas.width, canvas.height);
    ctx.globalAlpha = 0.32;
    ctx.drawImage(mask, left, top, width, height, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  };
  const images = [render(x, y, w, h)];
  if (wholeImage && (w < width || h < height)) images.unshift(render(0, 0, width, height));
  image.close();
  return images;
}
