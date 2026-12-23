import type { WorkflowNode, WorkflowTopology } from '@/types/studio';

export type GuideTopology = Pick<WorkflowTopology, 'nodes' | 'stages' | 'loras' | 'subgraphs' | 'saved' | 'canvasWarning'>;

export function traceOutput(topology: GuideTopology, outputId: string, alreadyScoped = false) {
  const index = new Map(topology.nodes.map((node) => [node.id, node]));
  const pending = outputId && !alreadyScoped ? [outputId] : [...index.keys()];
  const ids = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    const node = index.get(id);
    if (node && node.mode !== 2) pending.push(...node.inputs.map(([, source]) => source));
  }
  const nodes = topology.nodes.filter(({ id }) => ids.has(id));
  const classes = new Map<string, string[]>();
  const groups = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.mode === 2 || node.mode === 4) continue;
    // Nested definitions describe possible operations. Their internal switches are not resolved.
    const todo = [node.classType];
    const seen = new Set<string>();
    while (todo.length) {
      const type = todo.pop()!;
      const children = topology.subgraphs?.[type];
      if (Array.isArray(children)) {
        if (!seen.has(type)) {
          seen.add(type);
          todo.push(...children);
        }
      } else {
        if (seen.size) {
          const members = groups.get(node.id) ?? [];
          if (!members.includes(type)) members.push(type);
          groups.set(node.id, members);
        }
        const owners = classes.get(type) ?? [];
        if (!owners.includes(node.id)) owners.push(node.id);
        classes.set(type, owners);
      }
    }
  }
  const bindings = topology.saved?.outputId === outputId ? topology.saved.bindings : undefined;
  const stages = topology.stages.filter(stage => ids.has(stage.nodeId));
  const loras = topology.loras.filter(lora => ids.has(lora.nodeId));
  return { nodes, classes, groups, stages, loras, bindings };
}

// Follow known image and latent inputs only. A model or conditioning edge
// does not mean that one sampler operates on the other's image.
const imageInputs: Record<string, string> = {
  KSampler: 'latent_image',
  KSamplerAdvanced: 'latent_image',
  SamplerCustom: 'latent_image',
  SamplerCustomAdvanced: 'latent_image',
  LanPaint_KSampler: 'latent_image',
  LatentUpscale: 'samples',
  LatentUpscaleBy: 'samples',
  VAEDecode: 'samples',
  VAEDecodeTiled: 'samples',
  VAEEncode: 'pixels',
  VAEEncodeTiled: 'pixels',
  VAEEncodeForInpaint: 'pixels',
  InpaintModelConditioning: 'pixels',
  SetLatentNoiseMask: 'samples',
  ImageScale: 'image',
  ImageScaleBy: 'image',
  ImageUpscaleWithModel: 'image',
  ImageSharpen: 'image',
  FaceDetailer: 'image',
  FaceDetailerPipe: 'image',
  UltimateSDUpscale: 'image',
  UltimateSDUpscaleNoUpscale: 'image',
};
const maskedInput = new Set(['VAEEncodeForInpaint', 'InpaintModelConditioning', 'SetLatentNoiseMask']);
const resize = new Set(['LatentUpscale', 'LatentUpscaleBy', 'ImageScale', 'ImageScaleBy', 'ImageUpscaleWithModel']);

export function samplingFlow(nodes: WorkflowNode[], stages: WorkflowTopology['stages']) {
  const index = new Map(nodes.map(node => [node.id, node]));
  const samplers = new Map(stages.map(stage => [stage.nodeId, stage]));
  return stages.map(({ nodeId, baseModel }) => {
    let node = index.get(nodeId);
    let previous: string | undefined;
    let masked = node?.classType === 'LanPaint_KSampler';
    let resized = false;
    const seen = new Set([nodeId]);
    while (node && node.mode !== 2 && node.mode !== 4) {
      const input = imageInputs[node.classType];
      const source = node.inputs.find(([field]) => field === input)?.[1];
      if (!source || seen.has(source)) break;
      seen.add(source);
      node = index.get(source);
      if (!node || node.mode === 2 || node.mode === 4) break;
      if (samplers.has(source)) {
        previous = source;
        break;
      }
      masked ||= maskedInput.has(node.classType);
      resized ||= resize.has(node.classType);
    }
    const previousModel = previous ? samplers.get(previous)?.baseModel : undefined;
    return { nodeId, previous, masked, resized, model: baseModel && previousModel
      ? (baseModel === previousModel ? '底模相同' : '切换底模')
      : undefined };
  });
}

export function groupPurpose(types: string[]) {
  const labels = new Set<string>();
  for (const type of types) {
    if (/Upscale/.test(type)) labels.add('放大');
    if (/VAEEncodeForInpaint/.test(type)) labels.add('蒙版重绘');
    if (/ResolutionSelector|EmptyLatent/.test(type)) labels.add('画幅');
    if (/^CLIPTextEncode/.test(type)) labels.add('提示词');
    if (/^(CLIP|VAE|UNET|Checkpoint)Loader/.test(type)) labels.add('模型加载');
    if (/ControlNet|LLLiteApply/.test(type)) labels.add('结构控制');
    if (/FaceDetailer/.test(type)) labels.add('修脸');
  }
  return labels.size ? [...labels].join('、') + ' · 子图' : '子图';
}

export function nodePurpose(node: WorkflowNode) {
  const type = node.classType;
  if (node.mode === 2 || node.mode === 4) return '';
  if (type === 'CheckpointLoaderSimple' || type === 'UNETLoader') return '加载底模';
  if (type.startsWith('CLIPTextEncode')) return '编码提示词';
  if (type === 'LoadImage') return '读取图片';
  if (type === 'LoadImageMask') return '读取蒙版';
  if (type === 'UltimateSDUpscale') return '分块放大与细化';
  if (type === 'UltimateSDUpscaleNoUpscale') return '分块细化';
  if (type === 'LanPaint_KSampler') return '局部重绘';
  if (/^(KSampler|SamplerCustom)(Advanced)?$/.test(type)) return '采样生成';
  if (/^ControlNetApply|^ApplyControlNet/.test(type)) return '结构控制';
  if (type.startsWith('IPAdapter') && !type.includes('Loader')) return '图像参考';
  if (/^FaceDetailer(Pipe)?$/.test(type)) return '人脸细化';
  if (maskedInput.has(type)) return '设置局部重绘蒙版';
  if (type === 'ImageUpscaleWithModel') return '用模型放大';
  if (type === 'ImageSharpen') return '锐化图像';
  if (resize.has(type)) return '调整尺寸';
  if (/^LoraLoader(ModelOnly)?$/.test(type)) return '加载 LoRA';
  if (type === 'VAEDecode' || type === 'VAEDecodeTiled') return '解码为图片';
  if (type === 'SaveImage') return '保存图片';
  if (type === 'PreviewImage') return '预览图片';
  return '';
}
