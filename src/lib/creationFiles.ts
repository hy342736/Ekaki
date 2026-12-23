import Type from 'typebox';
import { Check } from 'typebox/value';
import { invokeDesktop as invoke } from '@/lib/desktop-ipc';
import type { PortableCard, RecipeData } from '@/types/studio';

const text = Type.String();
const number = Type.Number();
const flag = Type.Boolean();
const opt = Type.Optional;
const terms = Type.Array(text);
const loras = Type.Array(Type.Object({
  filename: text, weight: number, enabled: flag, clipWeight: opt(number),
  category: Type.Union([Type.Literal('character'), Type.Literal('style'), Type.Literal('lighting'), Type.Literal('other')]),
  triggers: opt(terms), reason: opt(text), locked: opt(flag),
}));
const composition = Type.Object({
  upscaleLast: flag,
  upscale: opt(Type.Object({ scale: number, model: opt(text) })),
  second: opt(Type.Object({ denoise: number, model: opt(text), loras: opt(loras),
    steps: opt(number), cfg: opt(number), sampler: opt(text), scheduler: opt(text) })),
});
const field = Type.Union([Type.Literal('positive'), Type.Literal('negative'), Type.Literal('character'),
  Type.Literal('style'), Type.Literal('seed'), Type.Literal('steps'), Type.Literal('cfg'), Type.Literal('width'), Type.Literal('height')]);
const binding = Type.Object({ nodeId: text, input: text, classType: text });
const recipeFile = Type.Object({
  id: text, profileLabel: text, dialect: Type.Union([Type.Literal('tag_based'), Type.Literal('natural_language')]),
  checkpoint: opt(text), modelKind: opt(Type.Union([Type.Literal('checkpoint'), Type.Literal('unet')])),
  clipName: opt(text), vaeName: opt(text), sampler: text, scheduler: opt(text),
  steps: Type.Integer({ minimum: 0 }), cfg: number, width: Type.Integer({ minimum: 0 }), height: Type.Integer({ minimum: 0 }),
  loraName: text, loraWeight: number, loras: opt(loras), workflowName: opt(text),
  replacedFromCheckpoint: opt(text), checkpointReplacementReason: opt(Type.Union([Type.Literal('missing'), Type.Literal('requested')])),
  seed: Type.Union([Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), Type.String({ pattern: '^[0-9]+$' })]),
  positive: text, negative: text, character: opt(text), style: opt(text), supportsNegative: opt(flag),
  injectedAvoidTerms: opt(terms), injectedTriggers: opt(terms), workflowJson: opt(text),
  ipAdapter: opt(Type.Object({ image: text, preset: text, weight: number })),
  composition: opt(composition), template: opt(Type.Object({ composition: opt(composition), targetSize: opt(Type.Tuple([Type.Integer(), Type.Integer()])) })),
  pipelineMode: opt(Type.Union([Type.Literal('single_pass'), Type.Literal('two_stage_hires')])),
  finalSize: opt(flag), hiresScale: opt(number), hiresDenoise: opt(number), canEditLoras: opt(flag),
  refinement: opt(Type.Object({ mode: Type.Union([Type.Literal('inpaint'), Type.Literal('upscale')]), denoise: number, maskPath: opt(text) })),
  customWorkflow: opt(Type.Object({ outputId: text, bindings: Type.Partial(Type.Record(field, binding)), changedFields: Type.Array(field) })),
});

const executionGraph = Type.Record(Type.String(), Type.Object({
  class_type: Type.String({ minLength: 1 }), inputs: Type.Object({}),
}), { minProperties: 1 });

export interface CreationFile {
  file: File;
  recipe?: RecipeData;
  workflowJson?: string | null;
  card?: PortableCard | null;
  existingName?: string | null;
  image?: boolean;
}

export async function readCreationFile(file: File): Promise<CreationFile> {
  if (file.type === 'image/png' || /\.png$/i.test(file.name)) {
    const info = await invoke<Pick<CreationFile, 'workflowJson' | 'card' | 'existingName'>>('inspect_creation_png', {
      pngBytes: Array.from(new Uint8Array(await file.arrayBuffer())),
    });
    return { file, image: true, ...info };
  }
  if (file.type.startsWith('image/')) return { file, image: true };
  const raw = await file.text();
  let doc: unknown;
  try {
    // Keep the source token of legacy numeric seeds outside JS's safe integer range.
    doc = JSON.parse(raw, (key: string, value: unknown, context?: { source?: string }) =>
      key === 'seed' && typeof value === 'number' && !Number.isSafeInteger(value) && context?.source
        ? context.source : value ?? undefined);
  } catch {
    throw new Error('无法读取 JSON，请选择完整的配方、工作流或图片。');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('无法识别这个创作文件。');
  if ('profileLabel' in doc || 'workflowJson' in doc || 'dialect' in doc) {
    if (!Check(recipeFile, doc)) throw new Error('配方缺少必要参数或格式错误，未导入。');
    if (!doc.customWorkflow && (!doc.steps || !doc.width || !doc.height)) throw new Error('配方缺少有效的尺寸或采样步数。');
    if (doc.customWorkflow && !doc.workflowJson) throw new Error('自定义配方缺少执行图，请重新导出。');
    if (doc.workflowJson !== undefined) {
      let graph: unknown;
      try {
        graph = JSON.parse(doc.workflowJson);
      } catch {
        throw new Error('配方内的工作流 JSON 已损坏，未导入。');
      }
      if (!Check(executionGraph, graph) || (doc.customWorkflow && !Object.hasOwn(graph, doc.customWorkflow.outputId))) {
        throw new Error('配方内的执行图无效或缺少指定输出，未导入。');
      }
    }
    return { file, recipe: doc, workflowJson: doc.workflowJson };
  }
  return { file, workflowJson: raw };
}
