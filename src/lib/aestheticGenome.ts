import { combinedTasteShots, computeTasteFeatureStats, shotCheckpointFamily, SURFACE_AXES } from '@/lib/aestheticMemory';
import { choleskySolve, computeLoraSweetSpots, formatLoraSweetSpotPrompt } from '@/lib/loraTasteEngine';
import { extractAllVocabFeatures, TASTE_VOCAB } from '@/lib/tasteVocab';
import type { ShotItem, TasteMemoryEntry } from '@/types/studio';
import type {
  AestheticGenome,
  CheckpointFamily,
  GenomeRule,
  RuleTelemetry,
  TasteCluster,
} from '@/types/taste';

export function createEmptyGenome(checkpointFamily: CheckpointFamily = 'other'): AestheticGenome {
  return {
    schemaVersion: 1,
    genomeVersion: 1,
    parentVersion: null,
    checkpointFamily,
    updatedAt: new Date().toISOString(),
    ratedCount: 0,
    triageDeletedCount: 0,
    rules: [],
    clusters: [],
    loraEnvelopes: [],
    changelog: [],
  };
}

/**
 * Syncs deterministic EB-Lift stats + 3-bucket LoRA Ridge envelopes + clusters into the Genome
 * WITHOUT ever overwriting `user_pinned` or `disabled` rules.
 */
export function syncStatsIntoGenome(
  existing: AestheticGenome | undefined,
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
  checkpointFamily: CheckpointFamily = 'other',
): AestheticGenome {
  const base = existing ?? createEmptyGenome(checkpointFamily);
  const summary = computeTasteFeatureStats(shots, tasteMemories, {
    checkpointFamily: checkpointFamily === 'other' ? undefined : checkpointFamily,
  });
  const loraEnvelopes = computeLoraSweetSpots(
    shots,
    tasteMemories,
    checkpointFamily === 'other' ? undefined : checkpointFamily,
  );
  const clusters = detectStyleClusters(shots, tasteMemories, checkpointFamily);
  const manualRules = base.rules.filter(
    (rule) =>
      rule.origin !== 'rust_stats' ||
      rule.status === 'user_pinned' ||
      rule.status === 'disabled' ||
      rule.status === 'archived',
  );
  const protectedIds = new Set(manualRules.map((r) => r.ruleId));

  const statRules: GenomeRule[] = [];
  if (summary.totalRated >= 30) {
    for (const stat of summary.stats) {
      if (stat.verdict === 'unknown') continue;
      const ruleId = `r_stat_${stat.key}_${stat.value}`;
      if (protectedIds.has(ruleId)) continue;
      const isPrefer = stat.verdict === 'prefer';
      const strong = Math.abs(stat.monroeZ) >= 2.2;
      statRules.push({
        ruleId,
        axis: stat.axis,
        kind: isPrefer ? 'prefer' : 'avoid',
        statementZh: isPrefer
          ? `偏好「${stat.zh}」（${stat.ebLift.toFixed(2)}x 基线，样本 ${Math.round(stat.nEff)}）`
          : `「${stat.zh}」易出平庸低分（${stat.ebLift.toFixed(2)}x 基线，样本 ${Math.round(stat.nEff)}）`,
        feature: { key: stat.key, value: stat.value },
        promptTokens: [stat.zh],
        status: strong ? 'stable' : 'tentative',
        origin: 'rust_stats',
        injectionSlot: strong ? 'frozen_prefix' : 'dynamic_tail',
        allowedModes: stat.axis === 'composition' ? ['series', 'chat'] : ['explore', 'series', 'checklist', 'chat'],
        evidence: {
          supportingIds: [],
          contrastIds: [],
          ebLift: stat.ebLift,
          ci90: stat.ci90,
          monroeZ: stat.monroeZ,
          nEff: stat.nEff,
        },
        createdVersion: base.genomeVersion,
        updatedVersion: base.genomeVersion,
      });
    }
  }

  return {
    ...base,
    checkpointFamily: checkpointFamily === 'other' ? base.checkpointFamily : checkpointFamily,
    updatedAt: new Date().toISOString(),
    ratedCount: summary.totalRated,
    triageDeletedCount: summary.triageDeletedCount,
    rules: [...manualRules, ...statRules],
    clusters: clusters.length ? clusters : base.clusters,
    loraEnvelopes,
  };
}

/**
 * Compiles the Aesthetic Genome for a specific creation mode while protecting Prompt Cache:
 * - `stable` + `user_pinned` rules -> `frozenPrefixText` (never mutated during a run).
 * - `tentative` rules -> `dynamicTailText` with silent 20% epsilon-holdout for causal auditing!
 * - `explore` mode NEVER injects prose composition locks.
 */
export function compileGenomeForMode(
  genome: AestheticGenome | undefined,
  mode: 'explore' | 'series' | 'checklist' | 'chat',
  options?: { rng?: () => number; holdoutRate?: number; includeLoraSummary?: boolean },
): {
  frozenPrefixText: string;
  dynamicTailText: string;
  injectedRuleIds: string[];
  heldOutRuleIds: string[];
} {
  if (!genome) {
    return { frozenPrefixText: '', dynamicTailText: '', injectedRuleIds: [], heldOutRuleIds: [] };
  }
  const rng = options?.rng ?? Math.random;
  const holdoutRate = options?.holdoutRate ?? 0.2;
  const eligible = genome.rules.filter((rule) => {
    if (rule.status === 'disabled' || rule.status === 'archived' || rule.status === 'proposed') return false;
    if (!rule.allowedModes.includes(mode)) return false;
    if (mode === 'explore' && rule.axis === 'composition' && rule.kind === 'prefer' && rule.status !== 'user_pinned') {
      return false;
    }
    return true;
  });

  const frozenLines: string[] = [];
  const tailLines: string[] = [];
  const injectedRuleIds: string[] = [];
  const heldOutRuleIds: string[] = [];

  for (const rule of eligible) {
    const isStable = rule.status === 'stable' || rule.status === 'user_pinned' || rule.injectionSlot === 'frozen_prefix';
    if (isStable) {
      frozenLines.push(`- [${rule.kind === 'avoid' ? '避坑' : rule.kind === 'floor' ? '底线' : '偏好'}] ${rule.statementZh}`);
      injectedRuleIds.push(rule.ruleId);
    } else if (rng() < holdoutRate) {
      heldOutRuleIds.push(rule.ruleId);
    } else {
      tailLines.push(`- [试探] ${rule.statementZh}`);
      injectedRuleIds.push(rule.ruleId);
    }
  }

  const loraSummary = options?.includeLoraSummary !== false ? formatLoraSweetSpotPrompt(genome.loraEnvelopes) : '';
  const frozenPrefixText = [
    frozenLines.length ? `[个人审美基因卡 v${genome.genomeVersion}]\n${frozenLines.join('\n')}` : '',
    loraSummary,
  ].filter(Boolean).join('\n');

  const dynamicTailText = tailLines.length ? `[观察中审美试探项]\n${tailLines.join('\n')}` : '';
  return { frozenPrefixText, dynamicTailText, injectedRuleIds, heldOutRuleIds };
}

/**
 * Evaluates injected vs 20% silently held-out tentative rules via Ridge deconvolution
 * to avoid co-occurrence confounding (Misevolution protection).
 */
export function evaluateRuleOutcomes(
  genome: AestheticGenome | undefined,
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
): RuleTelemetry[] {
  if (!genome || !genome.rules.length) return [];
  const combined = combinedTasteShots(shots, tasteMemories).filter(
    (s) => s.rating !== undefined && s.status !== 'generating' && (s.injectedRuleIds?.length || s.heldOutRuleIds?.length),
  );
  const activeRules = genome.rules.filter((r) => r.status !== 'archived' && r.status !== 'disabled');
  if (!activeRules.length || !combined.length) return [];

  const indexMap = new Map(activeRules.map((r, i) => [r.ruleId, i]));
  const dim = 1 + activeRules.length;
  const A: number[][] = Array.from({ length: dim }, () => new Array<number>(dim).fill(0));
  const b = new Array<number>(dim).fill(0);

  const counts = activeRules.map(() => ({ nOn: 0, hOn: 0, nOff: 0, hOff: 0 }));

  for (const shot of combined) {
    const y = (shot.rating ?? 3) >= 4 && shot.status !== 'dropped' ? 1 : 0;
    const feats: Array<[number, number]> = [[0, 1]];
    for (const id of shot.injectedRuleIds ?? []) {
      const idx = indexMap.get(id);
      if (idx === undefined) continue;
      feats.push([1 + idx, 1]);
      counts[idx].nOn += 1;
      counts[idx].hOn += y;
    }
    for (const id of shot.heldOutRuleIds ?? []) {
      const idx = indexMap.get(id);
      if (idx === undefined) continue;
      counts[idx].nOff += 1;
      counts[idx].hOff += y;
    }
    for (let u = 0; u < feats.length; u++) {
      const [iu, vu] = feats[u];
      b[iu] += vu * y;
      for (let v = u; v < feats.length; v++) {
        const [iv, vv] = feats[v];
        A[iu][iv] += vu * vv;
        if (iu !== iv) A[iv][iu] += vu * vv;
      }
    }
  }

  for (let i = 0; i < dim; i++) A[i][i] += i === 0 ? 0.5 : 2.0;
  const theta = choleskySolve(A, b);

  return activeRules.map((rule, idx) => {
    const c = counts[idx];
    const delta = theta[1 + idx];
    const se = Number((1 / Math.sqrt(Math.max(1, c.nOn + c.nOff + 2))).toFixed(3));
    let recommendedAction: RuleTelemetry['recommendedAction'] = 'keep_observing';
    if (c.nOn >= 15 && c.nOff >= 4) {
      if (rule.status === 'tentative' && delta >= 0.12) recommendedAction = 'promote_to_stable';
      else if (rule.status === 'tentative' && delta <= -0.15) recommendedAction = 'auto_archive_tentative';
      else if (rule.status === 'user_pinned' && delta <= -0.15) recommendedAction = 'flag_stale_for_user';
    }
    return {
      ruleId: rule.ruleId,
      axis: rule.axis,
      nInjected: c.nOn,
      nHeldOut: c.nOff,
      naiveHitOn: c.nOn ? Number((c.hOn / c.nOn).toFixed(3)) : 0,
      naiveHitOff: c.nOff ? Number((c.hOff / c.nOff).toFixed(3)) : 0,
      ridgeCausalDelta: Number(delta.toFixed(3)),
      deltaSe: se,
      driftAlert: recommendedAction === 'flag_stale_for_user',
      recommendedAction,
    };
  });
}

/**
 * Deterministic IDF + LoRA(2x) weighted Ruzicka hierarchical clustering for style taste clusters.
 * Strictly excludes composition tags so clusters never lock composition!
 * Gated on stylePositives >= 40, silhouette >= 0.10, min cluster size >= 10, max 4 clusters.
 */
export function detectStyleClusters(
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
  checkpointFamily?: CheckpointFamily,
): TasteCluster[] {
  const positives = combinedTasteShots(shots, tasteMemories).filter((shot) => {
    if (shot.status === 'generating' || shot.status === 'dropped' || shot.recipe?.refinement) return false;
    if ((shot.rating ?? 0) < 4) return false;
    if (checkpointFamily && checkpointFamily !== 'other' && shot.recipe?.checkpoint && shotCheckpointFamily(shot) !== checkpointFamily) return false;
    return !shot.likedAs?.length || shot.likedAs.some((item) => SURFACE_AXES.has(item));
  });
  if (positives.length < 40) return [];

  const df = new Map<string, number>();
  const vectors: Array<Map<string, number>> = positives.map((shot) => {
    const vec = new Map<string, number>();
    for (const lora of shot.recipe?.loras ?? []) {
      if (!lora.enabled || lora.weight <= 0.05 || lora.category === 'character') continue;
      vec.set(`lora:${lora.filename}`, Math.max(vec.get(`lora:${lora.filename}`) ?? 0, lora.weight * 2.0));
    }
    const text = [shot.recipe?.style, shot.recipe?.positive].filter(Boolean).join(', ');
    for (const hit of extractAllVocabFeatures(text, shot.recipe?.injectedTriggers)) {
      if (hit.axis === 'composition') continue;
      vec.set(`tag:${hit.key}=${hit.value}`, 1.0);
    }
    for (const key of vec.keys()) df.set(key, (df.get(key) ?? 0) + 1);
    return vec;
  });

  const n = vectors.length;
  const idf = new Map<string, number>();
  for (const [key, count] of df.entries()) {
    idf.set(key, Math.max(0.05, Math.log((n + 1) / (count + 1))));
  }

  const weighted = vectors.map((vec) => {
    const out = new Map<string, number>();
    for (const [key, val] of vec.entries()) out.set(key, val * (idf.get(key) ?? 0.1));
    return out;
  });

  const ruzickaDist = (a: Map<string, number>, b: Map<string, number>) => {
    let minSum = 0;
    let maxSum = 0;
    const keys = new Set([...a.keys(), ...b.keys()]);
    for (const k of keys) {
      const va = a.get(k) ?? 0;
      const vb = b.get(k) ?? 0;
      minSum += Math.min(va, vb);
      maxSum += Math.max(va, vb);
    }
    return maxSum > 0 ? 1 - minSum / maxSum : 1;
  };

  const dist: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = ruzickaDist(weighted[i], weighted[j]);
      dist[i][j] = d;
      dist[j][i] = d;
    }
  }

  // Average-linkage agglomerative clustering cut at d > 0.65
  let groups: number[][] = Array.from({ length: n }, (_, i) => [i]);
  while (groups.length > 2) {
    let bestI = -1;
    let bestJ = -1;
    let bestD = Infinity;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        let sum = 0;
        for (const a of groups[i]) for (const b of groups[j]) sum += dist[a][b];
        const avg = sum / (groups[i].length * groups[j].length);
        if (avg < bestD) {
          bestD = avg;
          bestI = i;
          bestJ = j;
        }
      }
    }
    if (bestD > 0.65 || bestI === -1) break;
    groups = [
      ...groups.filter((_, idx) => idx !== bestI && idx !== bestJ),
      [...groups[bestI], ...groups[bestJ]],
    ];
  }

  const validGroups = groups.filter((g) => g.length >= 10).sort((a, b) => b.length - a.length).slice(0, 4);
  if (validGroups.length < 2) return [];

  // Silhouette gate >= 0.10
  let silSum = 0;
  let silCount = 0;
  for (let gi = 0; gi < validGroups.length; gi++) {
    const g = validGroups[gi];
    for (const i of g) {
      const a = g.length > 1 ? g.filter((x) => x !== i).reduce((s, x) => s + dist[i][x], 0) / (g.length - 1) : 0;
      let b = Infinity;
      for (let gj = 0; gj < validGroups.length; gj++) {
        if (gi === gj) continue;
        const avg = validGroups[gj].reduce((s, x) => s + dist[i][x], 0) / validGroups[gj].length;
        if (avg < b) b = avg;
      }
      const denom = Math.max(a, b);
      silSum += denom > 0 ? (b - a) / denom : 0;
      silCount += 1;
    }
  }
  if (silCount === 0 || silSum / silCount < 0.1) return [];

  return validGroups.map((members, idx) => {
    const memberIds = members.map((i) => positives[i].id);
    const avgRating = Number((members.reduce((s, i) => s + (positives[i].rating ?? 4), 0) / members.length).toFixed(2));
    const medoids = [...members]
      .sort((a, b) => {
        const da = members.reduce((s, x) => s + dist[a][x], 0);
        const db = members.reduce((s, x) => s + dist[b][x], 0);
        return da - db;
      })
      .slice(0, 3)
      .map((i) => positives[i].id);

    const featTotals = new Map<string, number>();
    for (const i of members) {
      for (const [k, v] of weighted[i].entries()) featTotals.set(k, (featTotals.get(k) ?? 0) + v);
    }
    const anchorLoras = [...featTotals.entries()]
      .filter(([k]) => k.startsWith('lora:'))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => ({ filename: k.slice(5), idfWeight: Number((v / members.length).toFixed(3)) }));
    const anchorTags = [...featTotals.entries()]
      .filter(([k]) => k.startsWith('tag:'))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([k, v]) => {
        const [fk, fv] = k.slice(4).split('=');
        const zh = (TASTE_VOCAB.features as Record<string, { values: Record<string, { zh: string }> }>)[fk]?.values[fv]?.zh ?? fv;
        return { tag: zh, idfWeight: Number((v / members.length).toFixed(3)) };
      });
    const tagSummary = anchorTags.slice(0, 2).map((t) => t.tag).join(' · ') || `风格簇 ${idx + 1}`;
    return {
      clusterId: `cluster_${idx + 1}_${anchorLoras[0]?.filename.slice(0, 8) ?? tagSummary}`,
      name: tagSummary,
      description: `包含 ${members.length} 张高分图（均分 ${avgRating}），可一键存为画风卡复用。`,
      memberIds,
      medoidIds: medoids,
      anchorLoras,
      anchorTags,
      avgRating,
      cardId: null,
    };
  });
}
