import { featureValueLabel, normalizeSlotValue } from '@/lib/tasteVocab';
import type { AutoCreationLedgerEntry, AutoCreationRun, SeriesBible, SeriesBibleAct } from '@/types/autoCreation';
import type { CharacterCard, ShotItem } from '@/types/studio';
import type { FeatureKey, SlotSourceKind } from '@/types/taste';

export interface AllocatedSlot {
  slotIndex: number;
  slots: Partial<Record<FeatureKey, string>>;
  labels: Partial<Record<FeatureKey, string>>;
  slotSource: Partial<Record<FeatureKey, SlotSourceKind>>;
}

const EXPLORE_AXES: Array<{ key: FeatureKey; values: string[] }> = [
  { key: 'camera_angle', values: ['overhead', 'high', 'low', 'eye', 'dutch', 'behind'] },
  { key: 'shot_size', values: ['wide_env', 'full_body', 'cowboy', 'closeup', 'upper_body'] },
  { key: 'layout', values: ['diagonal', 'frame_in_frame', 'negative_space', 'center', 'symmetry', 'thirds', 'dynamic'] },
  { key: 'time_of_day', values: ['day', 'golden', 'blue_hour', 'night', 'indoor'] },
];

/**
 * Largest-remainder orthogonal slot allocator with hard share caps (explore: <= 35%, series: <= 50%).
 * Forbids consecutive same value on any axis and prevents repeating (camera_angle, shot_size) within last 4 shots.
 */
export function allocateExploreSlots(
  ledger: AutoCreationLedgerEntry[],
  count: number,
  options?: {
    mode?: 'explore' | 'series';
    priors?: Partial<Record<FeatureKey, Record<string, number>>>;
    lambda?: number;
    maxShare?: number;
  },
): AllocatedSlot[] {
  const mode = options?.mode ?? 'explore';
  const lambda = options?.lambda ?? (mode === 'series' ? 0.5 : 0.3);
  const maxShare = options?.maxShare ?? (mode === 'series' ? 0.5 : 0.35);
  const priors = options?.priors ?? {};

  const counts = new Map<FeatureKey, Map<string, number>>();
  const lastValue = new Map<FeatureKey, string>();
  const recentPairs: string[] = [];

  for (const { key, values } of EXPLORE_AXES) {
    const map = new Map<string, number>();
    for (const v of values) map.set(v, 0);
    counts.set(key, map);
  }

  for (const entry of ledger) {
    const ca = normalizeSlotValue('camera_angle', entry.concept.cameraAngle);
    const ss = normalizeSlotValue('shot_size', entry.concept.shotSize);
    const ly = normalizeSlotValue('layout', entry.concept.layout);
    const td = normalizeSlotValue('time_of_day', entry.concept.timeOfDay);
    const pairs: Array<[FeatureKey, string | undefined]> = [
      ['camera_angle', ca],
      ['shot_size', ss],
      ['layout', ly],
      ['time_of_day', td],
    ];
    for (const [k, v] of pairs) {
      if (!v) continue;
      const m = counts.get(k)!;
      m.set(v, (m.get(v) ?? 0) + 1);
      lastValue.set(k, v);
    }
    if (ca && ss) recentPairs.push(`${ca}:${ss}`);
  }

  const targetDist = (key: FeatureKey, values: string[]): Map<string, number> => {
    const base = 1 / values.length;
    const rawPrior = priors[key] ?? {};
    const exp = values.map((v) => Math.exp(Math.max(-1.2, Math.min(1.2, rawPrior[v] ?? 0))));
    const expSum = exp.reduce((a, b) => a + b, 0) || 1;
    const dist = values.map((v, idx) => {
      const priorProb = exp[idx] / expSum;
      // Explore mode caps priors strongly so no single value ever dominates (48/50 wide bug fix).
      const blended = (1 - lambda) * base + lambda * priorProb;
      return [v, Math.min(maxShare, blended)] as const;
    });
    const total = dist.reduce((acc, [, p]) => acc + p, 0) || 1;
    const out = new Map<string, number>();
    for (const [v, p] of dist) out.set(v, p / total);
    return out;
  };

  const results: AllocatedSlot[] = [];
  let totalSeen = ledger.length;

  for (let i = 0; i < count; i++) {
    const slots: Partial<Record<FeatureKey, string>> = {};
    const labels: Partial<Record<FeatureKey, string>> = {};
    const slotSource: Partial<Record<FeatureKey, SlotSourceKind>> = {};
    const kNext = totalSeen + 1;

    for (const { key, values } of EXPLORE_AXES) {
      const m = counts.get(key)!;
      const t = targetDist(key, values);
      const prev = lastValue.get(key);
      const eligible = values.filter((v) => {
        if (v === prev) return false;
        if (kNext >= 6) {
          const shareIfPicked = ((m.get(v) ?? 0) + 1) / kNext;
          if (shareIfPicked > maxShare + 0.05) return false;
        }
        if (key === 'shot_size' && slots.camera_angle) {
          const pair = `${slots.camera_angle}:${v}`;
          if (recentPairs.slice(-4).includes(pair)) return false;
        }
        return true;
      });
      const pool = eligible.length ? eligible : values.filter((v) => v !== prev);
      const picked = pool.sort((a, b) => {
        const deficitA = (t.get(a) ?? 0) * kNext - (m.get(a) ?? 0);
        const deficitB = (t.get(b) ?? 0) * kNext - (m.get(b) ?? 0);
        return deficitB - deficitA;
      })[0] ?? values[0];

      m.set(picked, (m.get(picked) ?? 0) + 1);
      lastValue.set(key, picked);
      slots[key] = picked;
      labels[key] = featureValueLabel(key, picked);
      slotSource[key] = priors[key]?.[picked] ? 'tilted' : 'forced';
    }
    if (slots.camera_angle && slots.shot_size) {
      recentPairs.push(`${slots.camera_angle}:${slots.shot_size}`);
    }
    totalSeen += 1;
    results.push({ slotIndex: i + 1, slots, labels, slotSource });
  }

  return results;
}

function tokenizeMotif(text: string): Set<string> {
  const tokens = new Set<string>();
  const cleaned = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
  for (const word of cleaned.split(/\s+/)) {
    if (word.length >= 2) tokens.add(word);
  }
  // CJK 2-grams for Chinese scene/action deduplication
  const cjk = text.replace(/[^\u4e00-\u9fff]+/g, '');
  for (let i = 0; i < cjk.length - 1; i++) tokens.add(cjk.slice(i, i + 2));
  return tokens;
}

export function isDuplicateMotif(
  candidate: { scene: string; action: string; props?: string[] },
  ledger: AutoCreationLedgerEntry[],
): string | undefined {
  const candTokens = tokenizeMotif([candidate.scene, candidate.action, ...(candidate.props ?? [])].join(' '));
  if (candTokens.size < 2) return undefined;
  for (const entry of ledger.slice(-30)) {
    const prevTokens = tokenizeMotif([entry.concept.scene, entry.concept.actionProp].join(' '));
    if (prevTokens.size < 2) continue;
    let inter = 0;
    for (const tok of candTokens) if (prevTokens.has(tok)) inter += 1;
    const jaccard = inter / (candTokens.size + prevTokens.size - inter);
    if (jaccard > 0.5) return `#${entry.index} ${entry.concept.title || entry.concept.scene}`;
  }
  return undefined;
}

export function shouldEarlyAbortBatch(run: AutoCreationRun, shots: ShotItem[]): boolean {
  if (!run.microBatchSeeds?.length) return false;
  const recent = run.shotIds
    .slice(-2)
    .map((id) => shots.find((s) => s.id === id))
    .filter((s): s is ShotItem => Boolean(s));
  if (!recent.length) return false;
  const latest = recent[recent.length - 1];
  if (latest.rating !== undefined && latest.rating <= 2 && latest.issues?.includes('构图')) {
    return true;
  }
  if (recent.length >= 2 && recent.every((s) => s.status === 'dropped' || (s.rating !== undefined && s.rating <= 2))) {
    return true;
  }
  return false;
}

export function validateAdjacentActs(acts: SeriesBibleAct[]): SeriesBibleAct[] {
  const angles = ['overhead', 'low', 'behind', 'high', 'dutch', 'eye'];
  const sizes = ['wide_env', 'full_body', 'cowboy', 'closeup', 'upper_body'];
  const times = ['golden', 'blue_hour', 'night', 'day', 'indoor'];
  return acts.map((act, idx) => {
    if (idx === 0) return { ...act, index: idx + 1 };
    const prev = acts[idx - 1];
    let diff = 0;
    if (act.location !== prev.location) diff += 1;
    if (act.cameraAngle !== prev.cameraAngle) diff += 1;
    if (act.shotSize !== prev.shotSize) diff += 1;
    if (act.timeOfDay !== prev.timeOfDay) diff += 1;
    const next = { ...act, index: idx + 1 };
    if (diff < 3 && next.cameraAngle === prev.cameraAngle) {
      next.cameraAngle = angles[(idx + 1) % angles.length];
      diff += 1;
    }
    if (diff < 3 && next.shotSize === prev.shotSize) {
      next.shotSize = sizes[(idx + 1) % sizes.length];
      diff += 1;
    }
    if (diff < 3 && next.timeOfDay === prev.timeOfDay) {
      next.timeOfDay = times[(idx + 1) % times.length];
    }
    return next;
  });
}

export function buildSeriesBibleFallback(
  request: string,
  cards: ReadonlyArray<Pick<CharacterCard, 'name' | 'kind' | 'triggerWord' | 'appearanceTags'>>,
  lockedLoras: Array<{ filename: string; weight: number }>,
  count: number,
): SeriesBible {
  const charCard = cards.find((c) => c.kind === 'character');
  const styleCard = cards.find((c) => c.kind === 'style');
  const plateCount = Math.min(12, Math.max(4, count));
  const rawActs: SeriesBibleAct[] = [
    { index: 1, name: '序幕建立', beat: '展现世界观与氛围', location: '开阔主场景', cameraAngle: 'overhead', shotSize: 'wide_env', timeOfDay: 'golden' },
    { index: 2, name: '初遇互动', beat: '主角进入场景与物件互动', location: '走廊或街道', cameraAngle: 'low', shotSize: 'full_body', timeOfDay: 'blue_hour' },
    { index: 3, name: '细节情绪', beat: '聚焦神情与关键道具', location: '窗边或檐下', cameraAngle: 'behind', shotSize: 'closeup', timeOfDay: 'indoor' },
    { index: 4, name: '高潮张力', beat: '情绪与动作达到顶点', location: '高处露台', cameraAngle: 'dutch', shotSize: 'cowboy', timeOfDay: 'night' },
    { index: 5, name: '余韵收束', beat: '安静回望与留白', location: '水岸或远丘', cameraAngle: 'high', shotSize: 'wide_env', timeOfDay: 'day' },
  ];
  const acts: SeriesBibleAct[] = [];
  for (let i = 0; i < plateCount; i++) {
    const base = rawActs[i % rawActs.length];
    acts.push({ ...base, index: i + 1, name: `${base.name} ${i >= rawActs.length ? Math.floor(i / rawActs.length) + 1 : ''}`.trim() });
  }
  return {
    title: request.slice(0, 20),
    worldSetting: request.slice(0, 120),
    characterAnchor: charCard ? [charCard.triggerWord, ...charCard.appearanceTags.slice(0, 4)].filter(Boolean).join(', ') : '',
    outfitAnchor: '',
    palette: styleCard ? styleCard.appearanceTags.slice(0, 2).join(', ') : '',
    lightingFamily: '统一主色调与自然光层次',
    medium: styleCard ? styleCard.name : '统一画风',
    locations: ['开阔主场景', '走廊或街道', '窗边或檐下', '高处露台', '水岸或远丘'],
    acts: validateAdjacentActs(acts),
    lockedLoras,
  };
}

/**
 * Deterministic verbatim slot assembly for Series Bible so LLM never rewrites core identity anchors.
 * Also returns auto anti-crop negative cues for full-body / wide shots.
 */
export function assembleSeriesPrompt(
  bible: SeriesBible | undefined,
  actPositive: string,
  shotSize?: string,
): { positive: string; extraNegative: string } {
  if (!bible) return { positive: actPositive, extraNegative: '' };
  const anchors = [bible.characterAnchor, bible.outfitAnchor]
    .map((s) => s.trim())
    .filter((s) => s && !actPositive.toLowerCase().includes(s.toLowerCase()));
  const styleTail = [bible.palette]
    .map((s) => s.trim())
    .filter((s) => s && !actPositive.toLowerCase().includes(s.toLowerCase()));
  const positive = [...anchors, actPositive.trim(), ...styleTail].filter(Boolean).join(', ');
  const extraNegative = shotSize === 'full_body' || shotSize === 'wide_env'
    ? 'upper body crop, cropped feet, portrait crop, out of frame'
    : '';
  return { positive, extraNegative };
}
