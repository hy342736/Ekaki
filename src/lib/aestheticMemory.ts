import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import {
  extractAllVocabFeatures,
  featureValueLabel,
  inferCheckpointFamily,
  TASTE_VOCAB,
} from '@/lib/tasteVocab';
import { AESTHETIC_AXES, type ChatMessage, type ShotItem, type TasteMemoryEntry } from '@/types/studio';
import type { CheckpointFamily, FeatureKey, TasteAxis, VocabAxis } from '@/types/taste';

export interface TasteFeatureStat {
  token: string;
  key: FeatureKey;
  value: string;
  axis: VocabAxis;
  zh: string;
  kPos: number;
  kBase: number;
  nEff: number;
  p0: number;
  pEb: number;
  ebLift: number;
  ci90: [number, number];
  monroeZ: number;
  verdict: 'prefer' | 'avoid' | 'unknown';
  recentRate?: number;
  recentN: number;
  driftAlert: boolean;
}

export interface TasteFeatureSummary {
  stats: TasteFeatureStat[];
  byAxis: Record<VocabAxis, { prefer: TasteFeatureStat[]; avoid: TasteFeatureStat[] }>;
  totalRated: number;
  posCount: number;
  baseCount: number;
  globalPosRate: number;
  triageDeletedCount: number;
  driftAlerts: TasteFeatureStat[];
}

export interface AestheticTasteSignals {
  promptTrends: string[];
  topStyleLoras: Array<{ name: string; count: number; fiveStarCount: number; avgRating: number }>;
  avoidStyleLoras: Array<{ name: string; count: number; avgRating: number }>;
  preferredAspect?: { label: '横屏' | '竖屏' | '方图'; count: number; ratio: number };
  ratedCount: number;
  liveRatedCount: number;
  archivedCount: number;
  fiveStarCount: number;
  fiveStarLiveCount: number;
  driftAlerts: TasteFeatureStat[];
  featureStats: TasteFeatureStat[];
  warmedUp: boolean;
}

export const SURFACE_AXES = new Set<string>(['画风', '光影', '色彩', '质感']);
const VOCAB_AXIS_TO_ZH: Record<VocabAxis, (typeof AESTHETIC_AXES)[number]> = {
  composition: '构图',
  lighting: '光影',
  color: '色彩',
  texture: '质感',
};

function shortLoraName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  return base.replace(/\.safetensors$|\.ckpt$/i, '');
}

export function aspectLabel(width: number, height: number): '横屏' | '竖屏' | '方图' {
  if (!width || !height) return '方图';
  if (width >= height * 1.15) return '横屏';
  if (height >= width * 1.15) return '竖屏';
  return '方图';
}

export function shotCheckpointFamily(shot: Pick<ShotItem, 'recipe'>): CheckpointFamily {
  return inferCheckpointFamily(shot.recipe?.checkpoint);
}

function isSurfaceRelevant(shot: ShotItem): boolean {
  if (!shot.rating || shot.rating === 3 || shot.status === 'generating' || shot.recipe?.refinement) return false;
  if (shot.rating >= 4) {
    if (shot.status === 'dropped') return false;
    return !shot.likedAs?.length || shot.likedAs.some((item) => SURFACE_AXES.has(item));
  }
  if (!shot.issues?.length) return true;
  return shot.issues.some((item) => SURFACE_AXES.has(item));
}

function isCompositionRelevant(shot: ShotItem): boolean {
  if (!shot.rating || shot.rating === 3 || shot.status === 'generating' || shot.recipe?.refinement) return false;
  if (shot.rating >= 4) {
    if (shot.status === 'dropped') return false;
    return !shot.likedAs?.length || shot.likedAs.some((item) => item === '构图' || item === '角色');
  }
  if (!shot.issues?.length) return true;
  return shot.issues.some((item) => item === '构图');
}

export function isCompositionOnlyPositive(shot: ShotItem): boolean {
  if ((shot.rating ?? 0) < 4) return false;
  const liked = shot.likedAs ?? [];
  return liked.includes('构图') && !liked.some((item) => SURFACE_AXES.has(item));
}

function hasReadableVisualSource(shot: ShotItem, archivedThumb?: string): boolean {
  if (archivedThumb) return true;
  return Boolean(
    shot.output &&
    !shot.output.source &&
    /\.(?:png|webp|jpe?g)$/i.test(shot.output.filename) &&
    shot.comfyEndpoint &&
    isLoopbackEndpoint(shot.comfyEndpoint),
  );
}

export function visualProfileCandidates(shots: ShotItem[]): ShotItem[] {
  return shots.filter((shot) => {
    if (!shot.rating || shot.rating === 3 || shot.status === 'generating' || shot.recipe?.refinement) return false;
    if (!hasReadableVisualSource(shot)) return false;
    if (shot.rating >= 4) {
      if (shot.status === 'dropped') return false;
      return !shot.likedAs?.length || shot.likedAs.some((x) => x !== '角色');
    }
    return Boolean(shot.issues?.some((x) => x !== '局部瑕疵'));
  });
}

export function fiveStarVisualCandidates(shots: ShotItem[]): ShotItem[] {
  return visualProfileCandidates(shots)
    .filter((shot) => shot.rating === 5)
    .sort((a, b) => (b.ratingSeq ?? b.round) - (a.ratingSeq ?? a.round));
}

function pickDiverseShots(pool: ShotItem[], maxCount: number): ShotItem[] {
  const chosen: ShotItem[] = [];
  const seenSessions = new Set<string>();
  const seenAspects = new Set<string>();
  for (const pass of [0, 1]) {
    for (const shot of pool) {
      if (chosen.length >= maxCount || chosen.includes(shot)) continue;
      const aspect = aspectLabel(shot.width, shot.height);
      if (pass === 0 && seenSessions.has(shot.sessionId) && seenAspects.has(aspect)) continue;
      chosen.push(shot);
      seenSessions.add(shot.sessionId);
      seenAspects.add(aspect);
    }
  }
  return chosen;
}

export function planFiveStarLearningBatches(shots: ShotItem[], batchSize = 6): ShotItem[][] {
  const size = Math.max(1, Math.floor(batchSize));
  const fiveStars = fiveStarVisualCandidates(shots);
  if (!fiveStars.length) return [];
  const negatives = visualProfileCandidates(shots)
    .filter((shot) => (shot.rating ?? 0) <= 2)
    .sort((a, b) => (a.rating ?? 5) - (b.rating ?? 5) || b.round - a.round);
  const contrastNegs = pickDiverseShots(negatives, Math.min(2, negatives.length));
  const batches: ShotItem[][] = [];
  for (let i = 0; i < fiveStars.length; i += size) {
    batches.push(fiveStars.slice(i, i + size));
  }
  if (contrastNegs.length) {
    batches[0] = [...batches[0], ...contrastNegs];
  }
  return batches;
}

export function selectVisualProfileSamples(shots: ShotItem[], limit = 8): ShotItem[] {
  const candidates = visualProfileCandidates(shots);
  const fiveStars = candidates.filter((shot) => shot.rating === 5).sort((a, b) => b.round - a.round);
  const fourStars = candidates.filter((shot) => shot.rating === 4).sort((a, b) => b.round - a.round);
  const negatives = candidates.filter((shot) => (shot.rating ?? 0) <= 2).sort((a, b) => (a.rating ?? 5) - (b.rating ?? 5) || b.round - a.round);
  const maxNeg = Math.min(2, negatives.length, Math.max(0, limit - 1));
  const posQuota = limit - maxNeg;
  const pickedFive = pickDiverseShots(fiveStars, posQuota);
  const pickedFour = pickedFive.length < posQuota ? pickDiverseShots(fourStars, posQuota - pickedFive.length) : [];
  const pickedPos = [...pickedFive, ...pickedFour];
  const pickedNeg = pickDiverseShots(negatives, limit - pickedPos.length);
  return [...pickedPos, ...pickedNeg].slice(0, limit);
}

export interface ContrastiveSampleRef {
  id: string;
  shot?: ShotItem;
  thumbPath?: string;
  role: 'pos' | 'baseline' | 'neg';
  rating: number;
  aspect: '横屏' | '竖屏' | '方图';
  likedAs?: ShotItem['likedAs'];
  issues?: ShotItem['issues'];
  note?: string;
  checkpoint?: string;
  loraNames: string[];
  forceGrayscale: boolean;
}

function similarityScore(a: ShotItem, b: ShotItem): number {
  let score = 0;
  if (shotCheckpointFamily(a) === shotCheckpointFamily(b)) score += 2;
  const aLoras = new Set((a.recipe?.loras ?? []).filter((l) => l.enabled && l.category !== 'character').map((l) => l.filename));
  const bLoras = new Set((b.recipe?.loras ?? []).filter((l) => l.enabled && l.category !== 'character').map((l) => l.filename));
  if (aLoras.size && bLoras.size) {
    let inter = 0;
    for (const f of aLoras) if (bLoras.has(f)) inter += 1;
    score += (inter / (aLoras.size + bLoras.size - inter)) * 4;
  }
  if (aspectLabel(a.width, a.height) === aspectLabel(b.width, b.height)) score += 1;
  return score;
}

/**
 * Matched-pair contrastive sampler with physical pathway separation.
 * - `surface`: style/lighting/color/texture only; physically omits composition-only shots.
 * - `composition`: composition/character only; marks composition-only shots `forceGrayscale: true`.
 */
export function selectMatchedContrastiveSamples(
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
  pathway: 'surface' | 'composition',
  maxSamples = 8,
): ContrastiveSampleRef[] {
  const thumbs = new Map(tasteMemories.filter((e) => e.thumbPath).map((e) => [e.id, e.thumbPath!]));
  const combined = combinedTasteShots(shots, tasteMemories);
  const eligible = combined.filter((shot) => {
    if (!shot.rating || shot.status === 'generating' || shot.recipe?.refinement) return false;
    return hasReadableVisualSource(shot, thumbs.get(shot.id));
  });
  const positives = eligible
    .filter((shot) => pathway === 'surface'
      ? shot.rating! >= 4 && isSurfaceRelevant(shot)
      : shot.rating! >= 4 && isCompositionRelevant(shot))
    .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || (b.ratingSeq ?? b.round) - (a.ratingSeq ?? a.round));
  const baselines = eligible.filter((shot) => shot.rating === 3);
  const negatives = eligible.filter((shot) => {
    if (shot.rating! > 2) return false;
    if (shot.issues?.length && shot.issues.every((item) => item === '局部瑕疵')) return false;
    return pathway === 'surface' ? isSurfaceRelevant(shot) : isCompositionRelevant(shot);
  });

  const maxPos = Math.min(4, Math.max(1, Math.floor(maxSamples / 2)));
  const pickedPos = pickDiverseShots(positives, maxPos);
  if (!pickedPos.length) return [];
  const used = new Set(pickedPos.map((s) => s.id));
  const pickMatched = (pool: ShotItem[], limit: number) => {
    const out: ShotItem[] = [];
    for (const anchor of pickedPos) {
      if (out.length >= limit) break;
      const best = pool
        .filter((cand) => !used.has(cand.id))
        .sort((a, b) => similarityScore(anchor, b) - similarityScore(anchor, a))[0];
      if (best) {
        used.add(best.id);
        out.push(best);
      }
    }
    return out;
  };
  const remaining = Math.max(0, maxSamples - pickedPos.length);
  const pickedBase = pickMatched(baselines, Math.min(2, Math.ceil(remaining / 2)));
  const pickedNeg = pickMatched(negatives, remaining - pickedBase.length);

  const toRef = (shot: ShotItem, role: ContrastiveSampleRef['role']): ContrastiveSampleRef => {
    const isCompOnly = pathway === 'composition' && (isCompositionOnlyPositive(shot) || (role !== 'pos' && shot.issues?.includes('构图') && !shot.issues.some((i) => SURFACE_AXES.has(i))));
    return {
      id: shot.id,
      shot: shot.sessionId === '__taste_memory__' ? undefined : shot,
      thumbPath: thumbs.get(shot.id),
      role,
      rating: shot.rating ?? 3,
      aspect: aspectLabel(shot.width, shot.height),
      likedAs: pathway === 'composition' ? shot.likedAs?.filter((x) => x === '构图' || x === '角色') : shot.likedAs?.filter((x) => SURFACE_AXES.has(x)),
      issues: pathway === 'composition' ? shot.issues?.filter((x) => x === '构图') : shot.issues?.filter((x) => SURFACE_AXES.has(x)),
      note: shot.note,
      checkpoint: pathway === 'surface' ? shot.recipe?.checkpoint : undefined,
      loraNames: pathway === 'surface'
        ? (shot.recipe?.loras ?? []).filter((l) => l.enabled && l.weight !== 0 && l.category !== 'character').map((l) => shortLoraName(l.filename))
        : [],
      forceGrayscale: Boolean(isCompOnly),
    };
  };

  return [
    ...pickedPos.map((s) => toRef(s, 'pos')),
    ...pickedBase.map((s) => toRef(s, 'baseline')),
    ...pickedNeg.map((s) => toRef(s, 'neg')),
  ];
}

export interface ExtendedShot extends ShotItem {
  _deleteReason?: TasteMemoryEntry['deleteReason'];
  _axesMode?: TasteMemoryEntry['axesMode'];
  _renderedTags?: TasteMemoryEntry['renderedTags'];
  _intended?: TasteMemoryEntry['intended'];
}

function memoryToShot(entry: TasteMemoryEntry): ExtendedShot {
  return {
    id: entry.id,
    sessionId: '__taste_memory__',
    round: entry.ratingSeq ?? 0,
    ratingSeq: entry.ratingSeq,
    createdAt: entry.recordedAt,
    note: entry.note,
    title: '',
    imageUrl: '',
    comfyEndpoint: entry.comfyEndpoint,
    modelShort: '',
    width: entry.width,
    height: entry.height,
    durationSec: 0,
    status: entry.status,
    rating: entry.rating,
    likedAs: entry.likedAs,
    issues: entry.issues,
    slotSource: entry.slotSource,
    injectedRuleIds: entry.injectedRuleIds,
    heldOutRuleIds: entry.heldOutRuleIds,
    _deleteReason: entry.deleteReason,
    _axesMode: entry.axesMode,
    _renderedTags: entry.renderedTags,
    _intended: entry.intended,
    output: entry.source === 'image-api'
      ? { filename: '', subfolder: '', source: 'image-api' }
      : { filename: `${entry.id}.png`, subfolder: '' },
    recipe: entry.checkpoint || entry.positiveSnippet || entry.stylePrompt || entry.loras?.length
      ? {
          id: entry.id,
          checkpoint: entry.checkpoint ?? '',
          profileLabel: '',
          dialect: 'natural_language',
          modelKind: entry.modelKind,
          positive: entry.positiveSnippet ?? '',
          style: entry.stylePrompt,
          negative: '',
          steps: 1,
          cfg: 1,
          sampler: '',
          width: entry.width,
          height: entry.height,
          seed: 0,
          loraName: '',
          loraWeight: 0,
          injectedTriggers: entry.injectedTriggers,
          loras: entry.loras,
          composition: entry.secondPass ? { upscaleLast: false, second: { model: 'archived', denoise: 0 } } : undefined,
        }
      : undefined,
  };
}

export function combinedTasteShots(shots: ShotItem[], tasteMemories: TasteMemoryEntry[] = []): ExtendedShot[] {
  if (!tasteMemories.length) return shots;
  const liveIds = new Set(shots.map((shot) => shot.id));
  const archived = tasteMemories
    .filter((entry) => !liveIds.has(entry.id))
    .map(memoryToShot);
  return archived.length ? [...shots, ...archived] : shots;
}

/**
 * Axis-weighted credit assignment:
 * - explicit subset on >=4*: 1.5 (5*) / 1.2 (4*) if axis matches, excluded otherwise.
 * - unselected global on >=4*: 1.1 (5*) / 0.75 (4*).
 * - 3*: baseline denominator (y=0, w=0.75).
 * - <=2*: defect-only => null on all taste axes; matching axis => 1.2; other non-defect axis => 0.2; unselected => 0.8.
 * - unrated triage_delete => soft negative (y=0, w=0.7); cleanup => null.
 */
export function axisWeightForShot(
  shot: ExtendedShot,
  axis: VocabAxis | 'style' | 'character',
): { y: 0 | 1; weight: number } | null {
  if (shot.status === 'generating' || shot.recipe?.refinement) return null;
  if (!shot.rating) {
    if (shot._deleteReason === 'triage_delete') return { y: 0, weight: 0.7 };
    return null;
  }
  const axisZh = axis === 'style' ? '画风' : axis === 'character' ? '角色' : VOCAB_AXIS_TO_ZH[axis];
  if (shot.rating >= 4) {
    if (shot.status === 'dropped') return null;
    const liked = shot.likedAs ?? [];
    const hasExplicit = liked.length > 0 || shot._axesMode === 'explicit_subset';
    if (!hasExplicit) {
      return { y: 1, weight: shot.rating === 5 ? 1.1 : 0.75 };
    }
    if (liked.includes(axisZh)) {
      return { y: 1, weight: shot.rating === 5 ? 1.5 : 1.2 };
    }
    return null;
  }
  if (shot.rating === 3) {
    return { y: 0, weight: 0.75 };
  }
  const issues = shot.issues ?? [];
  if (!issues.length) {
    return { y: 0, weight: 0.8 };
  }
  if (issues.every((item) => item === '局部瑕疵')) {
    return null;
  }
  if (axisZh !== '角色' && issues.includes(axisZh)) {
    return { y: 0, weight: 1.2 };
  }
  if (issues.some((item) => item !== '局部瑕疵')) {
    return { y: 0, weight: 0.2 };
  }
  return null;
}

/** Approximate normal quantile for Beta(a, b) credible interval bounds (pure TS, zero deps). */
export function betaQuantile90(alpha: number, beta: number): [number, number] {
  const a = Math.max(0.05, alpha);
  const b = Math.max(0.05, beta);
  const sum = a + b;
  const mean = a / sum;
  const variance = (a * b) / (sum * sum * (sum + 1));
  const sd = Math.sqrt(Math.max(0, variance));
  // 10% and 90% quantiles (z = 1.28155)
  const z = 1.28155;
  return [
    Math.max(0, Math.min(1, mean - z * sd)),
    Math.max(0, Math.min(1, mean + z * sd)),
  ];
}

function collectShotFeatures(shot: ExtendedShot): Array<{ key: FeatureKey; axis: VocabAxis; value: string; zh: string }> {
  const seen = new Set<string>();
  const out: Array<{ key: FeatureKey; axis: VocabAxis; value: string; zh: string }> = [];
  const push = (key: FeatureKey, value: string) => {
    const def = TASTE_VOCAB.features[key];
    if (!def || !(value in def.values)) return;
    const token = `${key}=${value}`;
    if (seen.has(token)) return;
    seen.add(token);
    out.push({ key, axis: def.axis, value, zh: featureValueLabel(key, value) });
  };
  if (shot._renderedTags) {
    for (const [k, v] of Object.entries(shot._renderedTags)) {
      if (v) push(k as FeatureKey, v);
    }
  }
  if (shot._intended) {
    for (const [k, v] of Object.entries(shot._intended)) {
      if (v) push(k as FeatureKey, v);
    }
  }
  if (shot.concept) {
    const fromConcept = [
      shot.concept.cameraAngle,
      shot.concept.shotSize,
      shot.concept.layout,
      shot.concept.lighting,
      shot.concept.timeOfDay,
    ].filter(Boolean).join(', ');
    for (const hit of extractAllVocabFeatures(fromConcept)) {
      push(hit.key, hit.value);
    }
  }
  const text = [shot.recipe?.style, shot.recipe?.positive ?? shot.imageRequest?.prompt].filter(Boolean).join(', ');
  for (const hit of extractAllVocabFeatures(text, shot.recipe?.injectedTriggers)) {
    push(hit.key, hit.value);
  }
  return out;
}

/**
 * Core statistical engine: Empirical Bayes Beta-Binomial shrinkage (EB-Lift)
 * + 90% Beta credible interval + Monroe informative Dirichlet log-odds Z-score
 * + Ordinal-index EWMA decay + recent 100-rating drift probe.
 */
export function computeTasteFeatureStats(
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
  options?: { checkpointFamily?: CheckpointFamily; useDecay?: boolean; priorStrength?: number },
): TasteFeatureSummary {
  const familyFilter = options?.checkpointFamily;
  const raw = combinedTasteShots(shots, tasteMemories)
    .filter((shot) => {
      if (shot.status === 'generating' || shot.recipe?.refinement) return false;
      if (familyFilter && familyFilter !== 'other' && shot.recipe?.checkpoint) {
        return shotCheckpointFamily(shot) === familyFilter;
      }
      return Boolean(shot.rating || shot._deleteReason === 'triage_delete');
    });

  // Sort chronologically oldest -> newest: legacy shots (by createdAt/id ms/index) before ratingSeq shots.
  const shotTimeMs = (shot: ExtendedShot, fallback: number): number => {
    if (shot.createdAt) {
      const parsed = Date.parse(shot.createdAt);
      if (Number.isFinite(parsed)) return parsed;
    }
    const idMatch = /^shot_(\d+)_/.exec(shot.id);
    if (idMatch) {
      const ms = Number(idMatch[1]);
      if (Number.isFinite(ms)) return ms;
    }
    return fallback;
  };
  const ordered = raw
    .map((shot, idx) => ({
      shot,
      hasSeq: shot.ratingSeq !== undefined,
      key: shot.ratingSeq !== undefined ? shot.ratingSeq : shotTimeMs(shot, raw.length - idx),
      idx,
    }))
    .sort((a, b) => {
      if (a.hasSeq !== b.hasSeq) return a.hasSeq ? 1 : -1;
      if (a.key !== b.key) return a.key - b.key;
      return b.idx - a.idx;
    });

  const totalRated = ordered.filter(({ shot }) => Boolean(shot.rating)).length;
  const triageDeletedCount = ordered.filter(({ shot }) => !shot.rating && shot._deleteReason === 'triage_delete').length;
  const halfLife = Math.max(100, 0.5 * Math.max(totalRated, 1));
  const useDecay = options?.useDecay ?? true;
  const priorM = options?.priorStrength ?? (totalRated < 30 ? 12 : totalRated < 150 ? 8 : 5);
  const monroeAlpha = 20;

  let globalPosW = 0;
  let globalBaseW = 0;
  const axisTotals: Record<VocabAxis, { posW: number; baseW: number }> = {
    composition: { posW: 0, baseW: 0 },
    lighting: { posW: 0, baseW: 0 },
    color: { posW: 0, baseW: 0 },
    texture: { posW: 0, baseW: 0 },
  };
  const recentStart = Math.max(0, ordered.length - 100);
  const tokenMap = new Map<string, {
    key: FeatureKey;
    value: string;
    axis: VocabAxis;
    zh: string;
    kPos: number;
    kBase: number;
    rPos: number;
    rBase: number;
  }>();

  ordered.forEach(({ shot }, index) => {
    const decay = useDecay ? Math.pow(0.5, Math.max(0, ordered.length - 1 - index) / halfLife) : 1;
    const isRecent = index >= recentStart;
    const features = collectShotFeatures(shot);
    const touchedAxes = new Set<VocabAxis>();

    // Global baseline across all evaluated items (uses un-gated rating signal for MNAR awareness).
    if (shot.rating) {
      if (shot.rating >= 4 && shot.status !== 'dropped') {
        globalPosW += (shot.rating === 5 ? 1.5 : 1.0) * decay;
      } else if (shot.rating <= 3) {
        globalBaseW += decay;
      }
    } else if (shot._deleteReason === 'triage_delete') {
      globalBaseW += 0.7 * decay;
    }

    for (const axis of ['composition', 'lighting', 'color', 'texture'] as const) {
      const credit = axisWeightForShot(shot, axis);
      if (!credit) continue;
      touchedAxes.add(axis);
      const w = credit.weight * decay;
      if (credit.y === 1) axisTotals[axis].posW += w;
      else axisTotals[axis].baseW += w;
    }

    for (const feat of features) {
      if (!touchedAxes.has(feat.axis)) continue;
      const credit = axisWeightForShot(shot, feat.axis);
      if (!credit) continue;
      const token = `${feat.key}=${feat.value}`;
      const entry = tokenMap.get(token) ?? {
        key: feat.key,
        value: feat.value,
        axis: feat.axis,
        zh: feat.zh,
        kPos: 0,
        kBase: 0,
        rPos: 0,
        rBase: 0,
      };
      const w = credit.weight * decay;
      if (credit.y === 1) {
        entry.kPos += w;
        if (isRecent) entry.rPos += credit.weight;
      } else {
        entry.kBase += w;
        if (isRecent) entry.rBase += credit.weight;
      }
      tokenMap.set(token, entry);
    }
  });

  const globalPosRate = globalPosW + globalBaseW > 0 ? globalPosW / (globalPosW + globalBaseW) : 0.5;
  const stats: TasteFeatureStat[] = [];

  for (const [token, entry] of tokenMap.entries()) {
    const nEff = entry.kPos + entry.kBase;
    if (nEff <= 0) continue;
    const axisTot = axisTotals[entry.axis];
    const axisSum = axisTot.posW + axisTot.baseW;
    const p0 = axisSum > 0 ? Math.min(0.95, Math.max(0.05, axisTot.posW / axisSum)) : Math.min(0.95, Math.max(0.05, globalPosRate));
    const alphaPost = entry.kPos + priorM * p0;
    const betaPost = entry.kBase + priorM * (1 - p0);
    const pEb = alphaPost / (alphaPost + betaPost);
    const ebLift = pEb / p0;
    const [pLo, pHi] = betaQuantile90(alphaPost, betaPost);
    const ci90: [number, number] = [Number((pLo / p0).toFixed(3)), Number((pHi / p0).toFixed(3))];

    // Monroe informative Dirichlet log-odds Z-score
    const freq = nEff / Math.max(axisSum, 1);
    const priorToken = Math.max(0.25, monroeAlpha * freq);
    const y1 = entry.kPos + priorToken;
    const n1 = Math.max(y1 + 0.25, axisTot.posW + monroeAlpha);
    const y2 = entry.kBase + priorToken;
    const n2 = Math.max(y2 + 0.25, axisTot.baseW + monroeAlpha);
    const delta = Math.log(y1 / Math.max(0.05, n1 - y1)) - Math.log(y2 / Math.max(0.05, n2 - y2));
    const variance = 1 / y1 + 1 / Math.max(0.05, n1 - y1) + 1 / y2 + 1 / Math.max(0.05, n2 - y2);
    const monroeZ = delta / Math.sqrt(Math.max(1e-6, variance));

    let verdict: TasteFeatureStat['verdict'] = 'unknown';
    if (nEff >= 6 && pLo > p0 && monroeZ >= 1.65) verdict = 'prefer';
    else if (nEff >= 6 && pHi < p0 && monroeZ <= -1.65) verdict = 'avoid';

    const recentN = entry.rPos + entry.rBase;
    const recentRate = recentN >= 6 ? entry.rPos / recentN : undefined;
    const driftAlert =
      recentRate !== undefined &&
      nEff >= 12 &&
      Math.abs(recentRate - pEb) > 0.25;

    stats.push({
      token,
      key: entry.key,
      value: entry.value,
      axis: entry.axis,
      zh: entry.zh,
      kPos: Number(entry.kPos.toFixed(2)),
      kBase: Number(entry.kBase.toFixed(2)),
      nEff: Number(nEff.toFixed(2)),
      p0: Number(p0.toFixed(3)),
      pEb: Number(pEb.toFixed(3)),
      ebLift: Number(ebLift.toFixed(3)),
      ci90,
      monroeZ: Number(monroeZ.toFixed(2)),
      verdict,
      recentRate: recentRate !== undefined ? Number(recentRate.toFixed(3)) : undefined,
      recentN: Number(recentN.toFixed(1)),
      driftAlert,
    });
  }

  stats.sort((a, b) => Math.abs(b.monroeZ) - Math.abs(a.monroeZ) || b.nEff - a.nEff);

  const byAxis: TasteFeatureSummary['byAxis'] = {
    composition: { prefer: [], avoid: [] },
    lighting: { prefer: [], avoid: [] },
    color: { prefer: [], avoid: [] },
    texture: { prefer: [], avoid: [] },
  };
  for (const stat of stats) {
    if (stat.verdict === 'prefer') byAxis[stat.axis].prefer.push(stat);
    if (stat.verdict === 'avoid') byAxis[stat.axis].avoid.push(stat);
  }
  for (const axis of ['composition', 'lighting', 'color', 'texture'] as const) {
    byAxis[axis].prefer.sort((a, b) => b.ebLift - a.ebLift || b.monroeZ - a.monroeZ);
    byAxis[axis].avoid.sort((a, b) => a.ebLift - b.ebLift || a.monroeZ - b.monroeZ);
  }

  return {
    stats,
    byAxis,
    totalRated,
    posCount: raw.filter((s) => (s.rating ?? 0) >= 4 && s.status !== 'dropped').length,
    baseCount: raw.filter((s) => (s.rating !== undefined && s.rating <= 3) || (!s.rating && s._deleteReason === 'triage_delete')).length,
    globalPosRate: Number(globalPosRate.toFixed(3)),
    triageDeletedCount,
    driftAlerts: stats.filter((s) => s.driftAlert),
  };
}

/** Formats EB-Lift verdicts into concise, non-misleading Chinese lines (never emits raw counts without baseline!). */
export function aestheticAdvice(
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
  options?: { checkpointFamily?: CheckpointFamily; excludeComposition?: boolean },
): string[] {
  const summary = computeTasteFeatureStats(shots, tasteMemories, options);
  const axes: VocabAxis[] = options?.excludeComposition
    ? ['lighting', 'color', 'texture']
    : ['composition', 'lighting', 'color', 'texture'];
  return axes.flatMap((axis) => {
    const label = VOCAB_AXIS_TO_ZH[axis];
    const prefer = summary.byAxis[axis].prefer.slice(0, 3)
      .map((s) => `${s.zh}（${s.ebLift.toFixed(2)}x，n=${Math.round(s.nEff)}）`);
    const avoid = summary.byAxis[axis].avoid.slice(0, 3)
      .map((s) => `${s.zh}（${s.ebLift.toFixed(2)}x，n=${Math.round(s.nEff)}）`);
    const parts: string[] = [];
    if (prefer.length) parts.push(`偏好 ${prefer.join('、')}`);
    if (avoid.length) parts.push(`易平庸/少用 ${avoid.join('、')}`);
    return parts.length ? [`${label} · ${parts.join(' / ')}`] : [];
  });
}

/**
 * Returns per-slot-value logit deltas derived from EB-Lift stats for the auto-creation quota allocator.
 * Only activates when totalRated >= 30 (cold-start safety).
 */
export function computeSlotPreferencePriors(
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
  checkpointFamily?: CheckpointFamily,
): Partial<Record<FeatureKey, Record<string, number>>> {
  const summary = computeTasteFeatureStats(shots, tasteMemories, { checkpointFamily });
  if (summary.totalRated < 30) return {};
  const priors: Partial<Record<FeatureKey, Record<string, number>>> = {};
  for (const stat of summary.stats) {
    if (stat.verdict === 'unknown') continue;
    const bucket = priors[stat.key] ?? {};
    const delta = Math.max(-1.2, Math.min(1.2, Math.log(Math.max(0.25, stat.ebLift)) * 2.0));
    bucket[stat.value] = Number(delta.toFixed(3));
    priors[stat.key] = bucket;
  }
  return priors;
}

export function aestheticTasteSignals(
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
  checkpointFamily?: CheckpointFamily,
): AestheticTasteSignals {
  const liveIds = new Set(shots.map((shot) => shot.id));
  const archivedCount = tasteMemories.filter((entry) => !liveIds.has(entry.id)).length;
  const combined = combinedTasteShots(shots, tasteMemories);
  const summary = computeTasteFeatureStats(shots, tasteMemories, { checkpointFamily });
  const promptTrends = aestheticAdvice(shots, tasteMemories, { checkpointFamily });
  const loraStats = new Map<string, { name: string; count: number; fiveStarCount: number; ratingSum: number; lowCount: number; lowSum: number; highCount: number }>();
  const aspectCounts = new Map<'横屏' | '竖屏' | '方图', number>();
  const fiveStarAspectCounts = new Map<'横屏' | '竖屏' | '方图', number>();
  let positiveTotal = 0;
  let fiveStarCount = 0;
  let fiveStarLiveCount = 0;
  let fiveStarAspectTotal = 0;
  let ratedCount = 0;
  let liveRatedCount = 0;

  for (const shot of combined) {
    if (!shot.rating || shot.status === 'generating' || shot.recipe?.refinement) continue;
    ratedCount += 1;
    if (shot.sessionId !== '__taste_memory__') liveRatedCount += 1;
    const isFiveStar = shot.rating === 5 && shot.status !== 'dropped';
    if (isFiveStar) {
      fiveStarCount += 1;
      if (shot.sessionId !== '__taste_memory__') fiveStarLiveCount += 1;
      fiveStarAspectTotal += 1;
      const aspect = aspectLabel(shot.width, shot.height);
      fiveStarAspectCounts.set(aspect, (fiveStarAspectCounts.get(aspect) ?? 0) + 1);
    }
    const isPositive = shot.rating >= 4 && shot.status !== 'dropped';
    if (isPositive) {
      positiveTotal += 1;
      const aspect = aspectLabel(shot.width, shot.height);
      aspectCounts.set(aspect, (aspectCounts.get(aspect) ?? 0) + 1);
    }
    // Strict axis isolation: never credit/blame style LoRAs from composition/character-only or defect-only ratings.
    const surfacePositive = isPositive && (!shot.likedAs?.length || shot.likedAs.some((item) => SURFACE_AXES.has(item)));
    const surfaceNegative = shot.rating <= 2 && (!shot.issues?.length || shot.issues.some((item) => SURFACE_AXES.has(item)));
    if (!surfacePositive && !surfaceNegative) continue;
    for (const lora of shot.recipe?.loras ?? []) {
      if (!lora.enabled || lora.weight === 0 || lora.category === 'character') continue;
      const name = shortLoraName(lora.filename);
      const prev = loraStats.get(name) ?? { name, count: 0, fiveStarCount: 0, ratingSum: 0, lowCount: 0, lowSum: 0, highCount: 0 };
      if (surfacePositive) {
        prev.count += 1;
        prev.ratingSum += shot.rating;
        prev.highCount += 1;
        if (isFiveStar) prev.fiveStarCount += 1;
      } else {
        prev.lowCount += 1;
        prev.lowSum += shot.rating;
      }
      loraStats.set(name, prev);
    }
  }

  const topStyleLoras = [...loraStats.values()]
    .filter((entry) => entry.count > 0 && (positiveTotal >= 6 ? entry.count >= 2 : entry.count >= 1))
    .map((entry) => ({
      name: entry.name,
      count: entry.count,
      fiveStarCount: entry.fiveStarCount,
      avgRating: Math.round((entry.ratingSum / entry.count) * 10) / 10,
    }))
    .sort((a, b) => b.fiveStarCount - a.fiveStarCount || b.avgRating - a.avgRating || b.count - a.count)
    .slice(0, 5);

  const avoidStyleLoras = [...loraStats.values()]
    .filter((entry) => entry.lowCount >= 2 || (entry.lowCount >= 1 && entry.highCount === 0))
    .map((entry) => {
      const avg = Math.round((entry.lowSum / entry.lowCount) * 10) / 10;
      return { name: entry.name, count: entry.lowCount, avgRating: avg };
    })
    .filter((entry) => entry.avgRating <= 2.2)
    .sort((a, b) => b.count - a.count || a.avgRating - b.avgRating)
    .slice(0, 5);

  let preferredAspect: AestheticTasteSignals['preferredAspect'];
  const aspectSource = fiveStarAspectTotal >= 3
    ? { counts: fiveStarAspectCounts, total: fiveStarAspectTotal }
    : { counts: aspectCounts, total: positiveTotal };
  if (aspectSource.total >= 3) {
    const top = [...aspectSource.counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] / aspectSource.total >= 0.6) {
      preferredAspect = {
        label: top[0],
        count: top[1],
        ratio: Math.round((top[1] / aspectSource.total) * 100),
      };
    }
  }

  return {
    promptTrends,
    topStyleLoras,
    avoidStyleLoras,
    preferredAspect,
    ratedCount,
    liveRatedCount,
    archivedCount,
    fiveStarCount,
    fiveStarLiveCount,
    driftAlerts: summary.driftAlerts,
    featureStats: summary.stats,
    warmedUp: summary.totalRated >= 30,
  };
}

export function aestheticInstructions(
  shots: ShotItem[],
  visualProfile?: string,
  tasteMemories: TasteMemoryEntry[] = [],
  options?: { checkpointFamily?: CheckpointFamily; excludeComposition?: boolean; mode?: 'explore' | 'series' | 'checklist' | 'chat' },
): string[] {
  const signals = aestheticTasteSignals(shots, tasteMemories, options?.checkpointFamily);
  const excludeComp = options?.excludeComposition || options?.mode === 'explore';
  const advice = signals.warmedUp
    ? aestheticAdvice(shots, tasteMemories, { checkpointFamily: options?.checkpointFamily, excludeComposition: excludeComp })
    : [];
  if (!advice.length && !signals.avoidStyleLoras.length && !visualProfile) return [];
  const header = options?.mode === 'explore'
    ? '[个人审美底线（灵感抽卡模式：仅用作质量与避坑参考，禁止锁定单一构图或画风）]'
    : '[个人审美建议]';
  return [[
    header,
    '本轮要求、项目设定和手动偏好优先。仅采纳经过基线收缩检验（EB-Lift）的偏好信号；低于基线（< 1.0x）的项切勿当作用户喜欢。',
    visualProfile && '用户确认的视觉审美档案\n' + visualProfile,
    advice.length > 0 && 'EB-Lift 相对基线统计（1.0x 为个人平均线）\n' + advice.join('\n'),
    signals.avoidStyleLoras.length > 0 &&
      '低分需避坑风格搭配\n' + signals.avoidStyleLoras.map((item) => `${item.name}（低分 ${item.count} 张，均分 ${item.avgRating}）`).join('、'),
  ].filter(Boolean).join('\n')];
}

export function researchTaste(shots: ShotItem[], messages: ChatMessage[]): string {
  const messageIds = new Set<string>();
  const shotIds = new Set<string>();
  for (const message of messages) {
    if (!message.webSources?.length) continue;
    messageIds.add(message.id);
    for (const id of message.shotIds ?? []) shotIds.add(id);
  }
  if (!messageIds.size && !shotIds.size) return '';
  const researchedShots = shots.filter(
    (shot) => (shot.messageId ? messageIds.has(shot.messageId) : false) || shotIds.has(shot.id),
  );
  const advice = aestheticAdvice(researchedShots);
  return advice.length ? `曾参考公开资料的成图评分（与整体统计有重叠，不重复加权）：${advice.join('；')}` : '';
}

/**
 * Mode-aware creative direction.
 * Explore mode NO LONGER pulls 7/10 shots back toward high-probability default composition!
 */
export function aestheticDirection(completed: number, autoLoras: boolean, mode: 'explore' | 'series' | 'daily' = 'daily') {
  if (mode === 'explore') {
    return '灵感抽卡：按用户需求从宽广的机位/景别/层次/光影谱系自由导演构图，参考槽位仅作防偏科与去重启发，避开近期已抽套路；' +
      (autoLoras ? '未锁定 LoRA 优先干净克制的 1–4 层互补搭配，避免无效粉尘权重与过拟合高权重。' : '保持手动 LoRA 设定。');
  }
  if (mode === 'series') {
    return '主题系列：严格锚定系列总设中的角色外貌、核心服设、色调与主画风 LoRA，本幕在景别、机位、地点与情绪节拍上推进变化。';
  }
  const slot = completed % 10;
  const direction = slot === 2 || slot === 5 || slot === 8
    ? '探索变化：尝试近期未用的构图、光影或未锁定 LoRA 搭配。'
    : '结合经基线检验的偏好与本轮明确要求设计画面，避免照搬旧图或默认值。';
  return direction + '本轮明确要求、指定风格、角色、手选项与雷区绝对优先。';
}

export function tasteAxisFromZh(zh: string): TasteAxis {
  switch (zh) {
    case '构图': return 'composition';
    case '光影': return 'lighting';
    case '色彩': return 'color';
    case '画风': return 'style';
    case '质感': return 'texture';
    case '角色': return 'character';
    default: return 'quality';
  }
}
