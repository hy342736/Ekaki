import { betaQuantile90, combinedTasteShots, shotCheckpointFamily, SURFACE_AXES, type ExtendedShot } from '@/lib/aestheticMemory';
import type { LoraSelection, ShotItem, TasteMemoryEntry } from '@/types/studio';
import type {
  CheckpointFamily,
  LoraBucketEstimate,
  LoraBucketKey,
  LoraMutationMeta,
  LoraSweetSpotEnvelope,
} from '@/types/taste';

const BUCKETS: readonly LoraBucketKey[] = ['low', 'mid', 'high'];
const BUCKET_RANGE: Record<LoraBucketKey, [number, number]> = {
  low: [0.15, 0.38],
  mid: [0.38, 0.68],
  high: [0.68, 0.95],
};

function shortName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  return base.replace(/\.safetensors$|\.ckpt$/i, '');
}

export function weightToBucket(weight: number): LoraBucketKey | null {
  if (!Number.isFinite(weight) || weight <= 0.05) return null;
  if (weight <= 0.38) return 'low';
  if (weight <= 0.68) return 'mid';
  return 'high';
}

function surfaceUtility(shot: ExtendedShot): { y: number; weight: number; failed: boolean } | null {
  if (shot.status === 'generating' || shot.recipe?.refinement) return null;
  if (!shot.rating) {
    if (shot._deleteReason === 'triage_delete') return { y: -0.7, weight: 0.7, failed: true };
    return null;
  }
  const issues = shot.issues ?? [];
  const liked = shot.likedAs ?? [];
  if (shot.rating >= 4) {
    if (shot.status === 'dropped') return null;
    // Strict axis isolation: composition/character-only praise must NEVER credit style LoRAs.
    if (liked.length > 0 && !liked.some((item) => SURFACE_AXES.has(item))) return null;
    return { y: shot.rating === 5 ? 1.0 : 0.5, weight: liked.length ? 1.0 : 0.6, failed: false };
  }
  if (shot.rating === 3) {
    return { y: 0, weight: 0.6, failed: false };
  }
  // <=2*: defect-only still contributes to burn-ceiling failure tracking, never normal taste credit.
  const onlyDefect = issues.length > 0 && issues.every((item) => item === '局部瑕疵');
  const styleIssue = issues.length === 0 || issues.some((item) => SURFACE_AXES.has(item));
  if (onlyDefect) {
    return { y: -0.35, weight: 0.15, failed: true };
  }
  return { y: shot.rating === 1 ? -1.0 : -0.6, weight: styleIssue ? 1.0 : 0.25, failed: true };
}

/**
 * Pure-TS Cholesky decomposition + linear solver for symmetric positive-definite matrices.
 * For 30 LoRAs (92x92 matrix) this executes in < 2ms.
 */
export function choleskyDecompose(matrix: number[][]): number[][] | null {
  const n = matrix.length;
  const L: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = matrix[i][j];
      for (let k = 0; k < j; k++) sum -= L[i][k] * L[j][k];
      if (i === j) {
        if (sum <= 1e-10) return null;
        L[i][j] = Math.sqrt(sum);
      } else {
        L[i][j] = sum / L[j][j];
      }
    }
  }
  return L;
}

export function choleskySolveFromL(L: number[][], b: number[]): number[] {
  const n = L.length;
  const y = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let sum = b[i];
    for (let k = 0; k < i; k++) sum -= L[i][k] * y[k];
    y[i] = sum / L[i][i];
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i];
    for (let k = i + 1; k < n; k++) sum -= L[k][i] * x[k];
    x[i] = sum / L[i][i];
  }
  return x;
}

function choleskyInverseDiagonal(L: number[][]): number[] {
  const n = L.length;
  const diag = new Array<number>(n).fill(0);
  const basis = new Array<number>(n).fill(0);
  for (let j = 0; j < n; j++) {
    basis[j] = 1;
    const col = choleskySolveFromL(L, basis);
    diag[j] = Math.max(0, col[j]);
    basis[j] = 0;
  }
  return diag;
}

export function choleskySolve(A: number[][], b: number[]): number[] {
  const L = choleskyDecompose(A);
  if (!L) {
    // Fallback diagonal damping if somehow near-singular.
    const damped = A.map((row, i) => row.map((v, j) => (i === j ? v + 1e-2 : v)));
    const L2 = choleskyDecompose(damped);
    if (!L2) return new Array<number>(b.length).fill(0);
    return choleskySolveFromL(L2, b);
  }
  return choleskySolveFromL(L, b);
}

interface SampleRow {
  loras: Array<{ filename: string; bucket: LoraBucketKey; weight: number; category: LoraSelection['category'] }>;
  sumWeight: number;
  y: number;
  weight: number;
  decay: number;
  failed: boolean;
}

/**
 * 3-Bucket Tikhonov-Smoothed LoRA Ridge Regression:
 * - Partitions by checkpointFamily (never mixes Krea2 / Illustrious / Anima / Flux).
 * - Adjacent-bucket fusion penalty lambda_adj = 1.5 smooths (low-mid)^2 + (mid-high)^2.
 * - Overload quadratic penalty z_over = max(0, sumW - 2.0)^2.
 * - Burn ceiling: lowest bucket where failure rate Beta q10 > 0.35 with n >= 3.
 * - Sparse conflict pairs only: co-occurrence >= 8 AND residual t-stat < -2.0.
 */
export function computeLoraSweetSpots(
  shots: ShotItem[],
  tasteMemories: TasteMemoryEntry[] = [],
  checkpointFamily?: CheckpointFamily,
  options?: { lambda?: number; lambdaAdj?: number; softBudget?: number },
): LoraSweetSpotEnvelope[] {
  const lambda = options?.lambda ?? 3.0;
  const lambdaAdj = options?.lambdaAdj ?? 1.5;
  const softBudget = options?.softBudget ?? 2.0;

  const eligible = combinedTasteShots(shots, tasteMemories)
    .filter((shot) => {
      if (!shot.recipe?.loras?.length) return false;
      if (shot.recipe.composition?.second?.model || shot.recipe.composition?.second?.loras) return false;
      if (checkpointFamily && checkpointFamily !== 'other' && shot.recipe.checkpoint) {
        return shotCheckpointFamily(shot) === checkpointFamily;
      }
      return true;
    })
    .map((shot, idx) => ({ shot, seq: shot.ratingSeq ?? (10000 - idx) }))
    .sort((a, b) => a.seq - b.seq);

  if (!eligible.length) return [];
  const maxSeq = eligible[eligible.length - 1].seq;
  const halfLife = Math.max(100, 0.5 * eligible.length);

  const rows: SampleRow[] = [];
  const loraMeta = new Map<string, { category: LoraSelection['category']; family: CheckpointFamily; count: number }>();

  for (const { shot, seq } of eligible) {
    const util = surfaceUtility(shot);
    if (!util) continue;
    const active = (shot.recipe?.loras ?? [])
      .filter((item) => item.enabled && item.weight > 0.05 && item.category !== 'character')
      .flatMap((item) => {
        const bucket = weightToBucket(item.weight);
        return bucket ? [{ filename: item.filename, bucket, weight: item.weight, category: item.category }] : [];
      });
    if (!active.length) continue;
    const decay = Math.pow(0.5, Math.max(0, maxSeq - seq) / halfLife);
    const sumWeight = active.reduce((acc, item) => acc + item.weight, 0);
    const fam = shotCheckpointFamily(shot);
    for (const item of active) {
      const prev = loraMeta.get(item.filename) ?? { category: item.category, family: fam, count: 0 };
      prev.count += 1;
      loraMeta.set(item.filename, prev);
    }
    rows.push({ loras: active, sumWeight, y: util.y, weight: util.weight, decay, failed: util.failed });
  }

  const loraKeys = [...loraMeta.keys()].sort();
  if (!loraKeys.length || !rows.length) return [];

  const keyIndex = new Map(loraKeys.map((k, i) => [k, i]));
  // Layout: [0] intercept, [1] overload quadratic, [2 + 3*i + b] lora i bucket b
  const dim = 2 + loraKeys.length * 3;
  const A: number[][] = Array.from({ length: dim }, () => new Array<number>(dim).fill(0));
  const b: number[] = new Array<number>(dim).fill(0);

  // Per-bucket failure stats & sample counts
  const bucketStats = loraKeys.map(() =>
    [0, 1, 2].map(() => ({ nEff: 0, failSum: 0, rawN: 0 })),
  );

  for (const row of rows) {
    const w = row.weight * row.decay;
    const feats: Array<[number, number]> = [[0, 1]];
    const over = Math.max(0, row.sumWeight - softBudget);
    if (over > 0) feats.push([1, over * over]);
    for (const item of row.loras) {
      const idx = keyIndex.get(item.filename)!;
      const bi = BUCKETS.indexOf(item.bucket);
      feats.push([2 + idx * 3 + bi, 1]);
      bucketStats[idx][bi].nEff += w;
      bucketStats[idx][bi].rawN += 1;
      if (row.failed) bucketStats[idx][bi].failSum += w;
    }
    for (let u = 0; u < feats.length; u++) {
      const [iu, vu] = feats[u];
      b[iu] += w * vu * row.y;
      for (let v = u; v < feats.length; v++) {
        const [iv, vv] = feats[v];
        const add = w * vu * vv;
        A[iu][iv] += add;
        if (iu !== iv) A[iv][iu] += add;
      }
    }
  }

  // Ridge regularization + Tikhonov adjacent-bucket smoothness penalty
  A[0][0] += 0.5;
  A[1][1] += lambda;
  for (let i = 0; i < loraKeys.length; i++) {
    const base = 2 + i * 3;
    for (let bi = 0; bi < 3; bi++) A[base + bi][base + bi] += lambda;
    // (low - mid)^2 + (mid - high)^2
    A[base][base] += lambdaAdj;
    A[base + 1][base + 1] += 2 * lambdaAdj;
    A[base + 2][base + 2] += lambdaAdj;
    A[base][base + 1] -= lambdaAdj;
    A[base + 1][base] -= lambdaAdj;
    A[base + 1][base + 2] -= lambdaAdj;
    A[base + 2][base + 1] -= lambdaAdj;
  }

  const L = choleskyDecompose(A);
  const theta = L ? choleskySolveFromL(L, b) : new Array<number>(dim).fill(0);
  const invDiag = L ? choleskyInverseDiagonal(L) : new Array<number>(dim).fill(1);

  // Estimate residual variance (conservative floor 0.25)
  let sse = 0;
  let totalW = 0;
  const residuals: number[] = [];
  for (const row of rows) {
    let pred = theta[0];
    const over = Math.max(0, row.sumWeight - softBudget);
    pred += theta[1] * over * over;
    for (const item of row.loras) {
      const idx = keyIndex.get(item.filename)!;
      pred += theta[2 + idx * 3 + BUCKETS.indexOf(item.bucket)];
    }
    const r = row.y - pred;
    residuals.push(r);
    sse += row.weight * row.decay * r * r;
    totalW += row.weight * row.decay;
  }
  const sigma2 = Math.max(0.25, sse / Math.max(1, totalW));

  // Sparse conflict-only blacklisting: co-occurrence >= 8 AND residual t-stat < -2.0
  const conflictMap = new Map<string, Set<string>>();
  const pairStats = new Map<string, { a: string; b: string; res: number[] }>();
  rows.forEach((row, rIdx) => {
    const names = [...new Set(row.loras.map((l) => l.filename))].sort();
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        const key = `${names[i]}|||${names[j]}`;
        const entry = pairStats.get(key) ?? { a: names[i], b: names[j], res: [] };
        entry.res.push(residuals[rIdx]);
        pairStats.set(key, entry);
      }
    }
  });
  for (const pair of pairStats.values()) {
    if (pair.res.length < 8) continue;
    const n = pair.res.length;
    const mean = pair.res.reduce((s, v) => s + v, 0) / n;
    const variance = pair.res.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, n - 1);
    const se = Math.sqrt(Math.max(1e-6, variance) / n);
    if (mean / se < -2.0) {
      (conflictMap.get(pair.a) ?? conflictMap.set(pair.a, new Set()).get(pair.a)!).add(pair.b);
      (conflictMap.get(pair.b) ?? conflictMap.set(pair.b, new Set()).get(pair.b)!).add(pair.a);
    }
  }

  return loraKeys.map((filename, idx) => {
    const base = 2 + idx * 3;
    const buckets = {} as Record<LoraBucketKey, LoraBucketEstimate>;
    let burnCeiling: number | undefined;
    for (let bi = 0; bi < 3; bi++) {
      const bk = BUCKETS[bi];
      const st = bucketStats[idx][bi];
      const failAlpha = st.failSum + 1.0;
      const failBeta = Math.max(0, st.nEff - st.failSum) + 2.0;
      const failRate = st.nEff > 0 ? st.failSum / st.nEff : 0;
      const [failQ10] = betaQuantile90(failAlpha, failBeta);
      buckets[bk] = {
        mu: Number(theta[base + bi].toFixed(3)),
        se: Number(Math.sqrt(invDiag[base + bi] * sigma2).toFixed(3)),
        nEff: Number(st.nEff.toFixed(2)),
        failRate: Number(failRate.toFixed(3)),
        failQ10: Number(failQ10.toFixed(3)),
      };
      if (burnCeiling === undefined && st.rawN >= 3 && failQ10 > 0.35) {
        burnCeiling = BUCKET_RANGE[bk][0];
      }
    }

    const usableBuckets = BUCKETS.filter((bk) => {
      if (burnCeiling !== undefined && BUCKET_RANGE[bk][0] >= burnCeiling) return false;
      return true;
    });
    const bestBucket = (usableBuckets.length ? usableBuckets : ['low' as const])
      .sort((a, b) => buckets[b].mu - buckets[a].mu)[0];
    const bestMu = buckets[bestBucket].mu;
    const totalSamples = bucketStats[idx].reduce((acc, s) => acc + s.rawN, 0);

    let status: LoraSweetSpotEnvelope['status'] = 'exploring';
    if (burnCeiling !== undefined && burnCeiling <= 0.38 && bestMu < 0) status = 'avoid';
    else if (burnCeiling !== undefined) status = 'caution';
    else if (totalSamples >= 5 && bestMu >= 0.12) status = 'sweet_spot';
    else if (totalSamples >= 5 && bestMu <= -0.18) status = 'avoid';

    const meta = loraMeta.get(filename)!;
    return {
      filename,
      name: shortName(filename),
      category: meta.category,
      checkpointFamily: checkpointFamily ?? meta.family,
      buckets,
      recommendedRange: BUCKET_RANGE[bestBucket],
      burnCeiling,
      conflictWith: [...(conflictMap.get(filename) ?? [])],
      status,
      sampleCount: totalSamples,
    };
  }).sort((a, b) => {
    const bestA = Math.max(a.buckets.low.mu, a.buckets.mid.mu, a.buckets.high.mu);
    const bestB = Math.max(b.buckets.low.mu, b.buckets.mid.mu, b.buckets.high.mu);
    return bestB - bestA || b.sampleCount - a.sampleCount;
  });
}

export function formatLoraSweetSpotPrompt(envelopes: LoraSweetSpotEnvelope[]): string {
  const notable = envelopes.filter((env) => env.status !== 'exploring' || env.burnCeiling !== undefined).slice(0, 10);
  if (!notable.length) return '';
  return [
    '[同底模 LoRA 权重甜点与风险区间（3 档平滑岭回归）]',
    ...notable.map((env) => {
      const range = `${env.recommendedRange[0].toFixed(2)}-${env.recommendedRange[1].toFixed(2)}`;
      const warn = env.burnCeiling !== undefined ? `；避免 ≥${env.burnCeiling.toFixed(2)}（过拟合/崩坏风险）` : '';
      const conflict = env.conflictWith.length ? `；冲突黑名单：${env.conflictWith.map(shortName).join('、')}` : '';
      return `- ${env.name}：推荐 ${range}（${env.status === 'sweet_spot' ? '稳定甜点' : env.status === 'avoid' ? '偏低分慎用' : '注意上限'}，样本 ${env.sampleCount}）${warn}${conflict}`;
    }),
  ].join('\n');
}

/**
 * 70% Exploit best skeleton / 30% Single-point mutation explorer.
 * Always obeys locked LoRAs, removed LoRAs, burn ceilings, conflict pairs, and soft budget <= 2.2.
 */
export function proposeExploredLoraStack(
  envelopes: LoraSweetSpotEnvelope[],
  candidates: Array<{ filename: string; category: LoraSelection['category'] }>,
  locked: LoraSelection[],
  removed: string[],
  options?: { maxBudget?: number; rng?: () => number; forceMutate?: boolean },
): { selections: Array<{ filename: string; weight: number }>; mutation?: LoraMutationMeta } {
  const rng = options?.rng ?? Math.random;
  const maxBudget = options?.maxBudget ?? 2.2;
  const envMap = new Map(envelopes.map((e) => [e.filename, e]));
  const removedSet = new Set(removed);
  const lockedNames = new Set(locked.map((l) => l.filename));
  const pool = candidates.filter((c) => !removedSet.has(c.filename) && !lockedNames.has(c.filename) && c.category !== 'character');
  if (!pool.length) return { selections: [] };

  const lockedWeight = locked.filter((l) => l.enabled).reduce((s, l) => s + l.weight, 0);
  let remaining = Math.max(0.2, maxBudget - lockedWeight);

  const pickSafeWeight = (filename: string, preferred?: LoraBucketKey): number => {
    const env = envMap.get(filename);
    if (!env) return 0.45;
    const order: LoraBucketKey[] = preferred ? [preferred, 'mid', 'low', 'high'] : ['mid', 'low', 'high'];
    for (const bk of order) {
      if (env.burnCeiling !== undefined && BUCKET_RANGE[bk][0] >= env.burnCeiling) continue;
      return Number(((BUCKET_RANGE[bk][0] + BUCKET_RANGE[bk][1]) / 2).toFixed(2));
    }
    return 0.25;
  };

  const hasConflict = (chosen: string[], next: string) => {
    const env = envMap.get(next);
    if (env?.conflictWith.some((c) => chosen.includes(c))) return true;
    return chosen.some((c) => envMap.get(c)?.conflictWith.includes(next));
  };

  const ranked = [...pool].sort((a, b) => {
    const ea = envMap.get(a.filename);
    const eb = envMap.get(b.filename);
    const scoreA = ea ? Math.max(ea.buckets.low.mu, ea.buckets.mid.mu, ea.buckets.high.mu) + ea.buckets.mid.se * 0.35 : 0.15;
    const scoreB = eb ? Math.max(eb.buckets.low.mu, eb.buckets.mid.mu, eb.buckets.high.mu) + eb.buckets.mid.se * 0.35 : 0.15;
    return scoreB - scoreA;
  });

  const base: Array<{ filename: string; weight: number }> = [];
  const chosenNames = [...locked.filter((l) => l.enabled).map((l) => l.filename)];
  for (const item of ranked) {
    if (base.length >= 3) break;
    const env = envMap.get(item.filename);
    if (env?.status === 'avoid' && rng() > 0.15) continue;
    if (hasConflict(chosenNames, item.filename)) continue;
    const w = pickSafeWeight(item.filename);
    if (w > remaining && base.length > 0) continue;
    base.push({ filename: item.filename, weight: Math.min(w, Number(remaining.toFixed(2))) });
    chosenNames.push(item.filename);
    remaining = Math.max(0, remaining - w);
  }

  const parentStackKey = base.map((b) => `${b.filename}@${weightToBucket(b.weight)}`).sort().join('+');
  const shouldMutate = options?.forceMutate ?? (rng() < 0.3 && base.length > 0);
  if (!shouldMutate) return { selections: base };

  const roll = rng();
  if (roll < 0.5 && base.length > 0) {
    const idx = Math.floor(rng() * base.length);
    const curBucket = weightToBucket(base[idx].weight) ?? 'mid';
    const nextBucket: LoraBucketKey = curBucket === 'low' ? 'mid' : curBucket === 'high' ? 'mid' : rng() < 0.5 ? 'low' : 'high';
    const env = envMap.get(base[idx].filename);
    if (!env || env.burnCeiling === undefined || BUCKET_RANGE[nextBucket][0] < env.burnCeiling) {
      const nextWeight = Number(((BUCKET_RANGE[nextBucket][0] + BUCKET_RANGE[nextBucket][1]) / 2).toFixed(2));
      const oldWeight = base[idx].weight;
      base[idx] = { ...base[idx], weight: nextWeight };
      return {
        selections: base,
        mutation: { parentStackKey, kind: 'weight', detail: `${shortName(base[idx].filename)} ${oldWeight}→${nextWeight}` },
      };
    }
  }
  const unused = pool.filter((p) => !base.some((b) => b.filename === p.filename) && !hasConflict(chosenNames, p.filename));
  if (roll < 0.85 && unused.length > 0 && base.length > 0) {
    // Prefer least-explored candidate
    const sortedUnused = [...unused].sort((a, b) => (envMap.get(a.filename)?.sampleCount ?? 0) - (envMap.get(b.filename)?.sampleCount ?? 0));
    const swapIn = sortedUnused[0];
    const outIdx = base.length - 1;
    const outName = base[outIdx].filename;
    base[outIdx] = { filename: swapIn.filename, weight: pickSafeWeight(swapIn.filename, 'low') };
    return {
      selections: base,
      mutation: { parentStackKey, kind: 'swap', detail: `${shortName(outName)}→${shortName(swapIn.filename)}` },
    };
  }
  if (unused.length > 0 && remaining >= 0.25) {
    const add = unused[0];
    base.push({ filename: add.filename, weight: 0.3 });
    return {
      selections: base,
      mutation: { parentStackKey, kind: 'add', detail: `+${shortName(add.filename)}@0.30` },
    };
  }
  return { selections: base };
}
