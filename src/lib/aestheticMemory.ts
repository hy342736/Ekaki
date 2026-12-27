import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { AESTHETIC_AXES, type ChatMessage, type ShotItem, type TasteMemoryEntry } from '@/types/studio';

// Only emit known visual terms with real discriminative value. Avoid ubiquitous template tokens like "anime".
const vocabulary: Record<typeof AESTHETIC_AXES[number], Record<string, RegExp>> = {
  画风: {
    '2.5D': /\b2\.5\s*d\b|2\.5d|厚涂半写实/,
    水彩: /水彩|\bwatercolou?rs?\b/,
    水墨: /水墨|\b(?:ink wash|sumi e)\b/,
    赛璐璐: /赛璐璐|\bcel shad(?:ing|ed)\b/,
    厚涂: /厚涂|\b(?:impasto|thick paint)\b/,
    油画: /油画|\boil painting\b/,
    线稿: /线稿|线描|\bline art\b|\blineart\b/,
    素描: /素描|铅笔画|\b(?:pencil drawing|sketch)\b/,
    像素画: /像素画|\bpixel art\b/,
    平涂: /平涂|\bflat colou?rs?\b/,
    半写实: /半写实|\bsemi ?realistic\b/,
    摄影写实: /摄影写实|\bphotorealis(?:m|tic)\b/,
  },
  构图: {
    三分构图: /三分(?:法|构图)|\brule of thirds\b/,
    居中构图: /居中构图|主体居中|\bcent(?:er|re)(?:d)? composition\b/,
    对称构图: /(?<!非|不)对称构图|\bsymmetr(?:ic|ical) composition\b/,
    非对称构图: /[非不]对称构图|\basymmetr(?:ic|ical) composition\b/,
    动态构图: /动态构图|\bdynamic composition\b/,
    对角线构图: /对角线构图|\bdiagonal composition\b/,
    留白: /留白|\bnegative space\b/,
    俯视: /俯视|俯拍|鸟瞰|\b(?:from above|high angle|bird.s eye|overhead view)\b/,
    仰视: /仰视|仰拍|\b(?:from below|low angle|worm.s eye)\b/,
    平视: /平视机位|平视视角|\beye level\b/,
    倾斜构图: /倾斜构图|荷兰角|\bdutch (?:angle|tilt)\b/,
    全身: /全身|\bfull body\b/,
    半身: /半身|\b(?:upper body|waist up|medium shot)\b/,
    特写: /特写|\bclose ?up\b/,
    远景: /远景|大远景|\b(?:wide shot|long shot|extreme wide shot)\b/,
    广角: /广角|\bwide angle\b/,
    浅景深: /浅景深|背景虚化|\b(?:shallow depth of field|bokeh)\b/,
  },
  光影: {
    逆光: /逆光|\b(?:backlit|back ?light(?:ing)?)\b/,
    轮廓光: /轮廓光|边缘光|\brim light(?:ing)?\b/,
    柔光: /柔光|柔和的?光|\bsoft (?:diffused )?light(?:ing)?\b/,
    侧光: /侧光|\bside light(?:ing)?\b/,
    硬光: /硬光|\bhard light(?:ing)?\b/,
    剪影: /剪影|\bsilhouettes?\b/,
    暗调氛围: /暗调|\b(?:low key|moody light(?:ing)?|dramatic shadow)\b/,
    星夜微光: /星夜|星空|萤火|微光|\b(?:starlit|starry night|moonlit|glowing embers)\b/,
    体积光: /体积光|丁达尔|\b(?:volumetric light(?:ing)?|god rays)\b/,
    电影感光影: /电影(?:感|级)?(?:光影|布光)|\bcinematic light(?:ing)?\b/,
    黄金时刻: /黄金时刻|\bgolden hour\b/,
    明暗对照: /明暗对照|强烈明暗|\bchiaroscuro\b/,
    霓虹光: /霓虹光|\bneon light(?:s|ing)?\b/,
  },
  色彩: {
    低饱和: /低饱和|\b(?:muted colou?rs?|muted palette|desaturated|low saturation)\b/,
    高饱和: /高饱和|\b(?:vibrant colou?rs?|high saturation|highly saturated)\b/,
    冷暖对比: /冷暖对比|冷暖撞色|\b(?:warm and cool|cool and warm|teal and orange)\b/,
    粉彩色调: /粉彩色|马卡龙色|\bpastel (?:colou?rs?|palette|tones?)\b/,
    冷色调: /冷色调|\bcool (?:tones?|palette|colou?rs?)\b/,
    暖色调: /暖色调|\bwarm (?:tones?|palette|colou?rs?)\b/,
    单色: /单色调|黑白画|\bmonochrome\b/,
  },
  质感: {
    胶片颗粒: /胶片颗粒|\bfilm grain\b/,
    纸张纹理: /纸张?纹理|纸质感|\b(?:paper texture|textured paper)\b/,
    可见笔触: /明显笔触|笔触感|\b(?:visible|expressive|textured) brush ?strokes?\b/,
    细腻线条: /细腻线条|精细线条|\b(?:fine|delicate|thin) (?:line ?art|lines?|outlines?)\b/,
    柔焦: /柔焦|\bsoft focus\b/,
  },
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

export function visualProfileCandidates(shots: ShotItem[]): ShotItem[] {
  return shots.filter((shot) => {
    if (!shot.rating || shot.rating === 3 || shot.status === 'generating' || shot.recipe?.refinement) return false;
    if (!shot.output || shot.output.source || !/\.(?:png|webp|jpe?g)$/i.test(shot.output.filename) ||
        !shot.comfyEndpoint || !isLoopbackEndpoint(shot.comfyEndpoint)) return false;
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
    .sort((a, b) => b.round - a.round);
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
  const fiveStars = candidates
    .filter((shot) => shot.rating === 5)
    .sort((a, b) => b.round - a.round);
  const fourStars = candidates
    .filter((shot) => shot.rating === 4)
    .sort((a, b) => b.round - a.round);
  const negatives = candidates
    .filter((shot) => (shot.rating ?? 0) <= 2)
    .sort((a, b) => (a.rating ?? 5) - (b.rating ?? 5) || b.round - a.round);

  const maxNeg = Math.min(2, negatives.length, Math.max(0, limit - 1));
  const posQuota = limit - maxNeg;
  const pickedFive = pickDiverseShots(fiveStars, posQuota);
  const pickedFour = pickedFive.length < posQuota ? pickDiverseShots(fourStars, posQuota - pickedFive.length) : [];
  const pickedPos = [...pickedFive, ...pickedFour];
  const pickedNeg = pickDiverseShots(negatives, limit - pickedPos.length);
  return [...pickedPos, ...pickedNeg].slice(0, limit);
}

function memoryToShot(entry: TasteMemoryEntry): ShotItem {
  return {
    id: entry.id,
    sessionId: '__taste_memory__',
    round: 0,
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

export function combinedTasteShots(shots: ShotItem[], tasteMemories: TasteMemoryEntry[] = []): ShotItem[] {
  if (!tasteMemories.length) return shots;
  const liveIds = new Set(shots.map((shot) => shot.id));
  const archived = tasteMemories
    .filter((entry) => !liveIds.has(entry.id))
    .map(memoryToShot);
  return archived.length ? [...shots, ...archived] : shots;
}

export function aestheticAdvice(shots: ShotItem[], tasteMemories: TasteMemoryEntry[] = []) {
  const combined = combinedTasteShots(shots, tasteMemories);
  const features = new Map<string, { axis: string; score: number; likes: number; dislikes: number }>();
  let posTotal = 0;
  let negTotal = 0;
  for (const { rating, status, recipe, imageRequest, likedAs, issues } of combined) {
    if (!rating || rating === 3 || status === 'generating' || recipe?.refinement) continue;
    const positive = rating >= 4;
    if (positive ? status === 'dropped' : !issues?.some((issue) => issue !== '局部瑕疵')) continue;
    if (positive) posTotal += 1;
    else negTotal += 1;
    const axes = positive ? likedAs : issues;
    const triggers = new Set(recipe?.injectedTriggers?.map((word) => word.toLowerCase()));
    const prompt = [recipe?.style, recipe?.positive ?? imageRequest?.prompt].join(',').toLowerCase()
      .split(/[,，。！!;；\n]/).filter((part) => !triggers.has(part.trim()))
      .map((part) => part.replace(/[_-]/g, ' ').split(/\b(?:no|not|without|avoid|exclude|non)\b|不要|避免|排除|拒绝|没有|去掉|不用|不含|不是|不需要|不喜欢|无|非(?!对称|常)/)[0])
      .join(',');
    for (const axis of AESTHETIC_AXES) {
      if (axes?.length && !axes.includes(axis)) continue;
      for (const [term, pattern] of Object.entries(vocabulary[axis])) {
        if (!pattern.test(prompt)) continue;
        const item = features.get(term) ?? { axis, score: 0, likes: 0, dislikes: 0 };
        const ratingWeight = rating === 5 ? 3 : rating === 4 ? 1 : rating - 3;
        item.score += ratingWeight * (axes?.length ? 2 : 1);
        if (positive) item.likes++;
        else item.dislikes++;
        features.set(term, item);
      }
    }
  }
  const totalRated = posTotal + negTotal;
  const minPos = posTotal >= 6 ? Math.max(2, Math.ceil(posTotal * 0.08)) : 1;
  const minNeg = negTotal >= 6 ? Math.max(2, Math.ceil(negTotal * 0.1)) : 1;
  const minPosRatio = totalRated >= 6 ? 0.65 : 0.55;
  const minNegRatio = totalRated >= 6 ? 0.55 : 0.5;
  const qualified = [...features].filter(([, item]) => {
    if (posTotal >= 10 && negTotal >= 3 && item.likes / posTotal > 0.8 && item.dislikes / negTotal > 0.8) {
      return false;
    }
    return true;
  });
  const ranked = qualified.sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score));
  return AESTHETIC_AXES.flatMap((axis) => {
    const terms = ranked.filter(([, item]) => item.axis === axis && item.score);
    const directions = [true, false].flatMap((positive) => {
      const matches = terms.filter(([, item]) => {
        const total = item.likes + item.dislikes;
        if (!total) return false;
        if (positive) {
          return item.score > 0 && item.likes >= minPos && item.likes / total >= minPosRatio;
        }
        return item.score < 0 && item.dislikes >= minNeg && item.dislikes / total >= minNegRatio;
      }).slice(0, 3);
      const labels = matches.map(([term, item]) => term + '（' + (positive ? item.likes : item.dislikes) + ' 张）');
      return labels.length ? [(positive ? '偏好 ' : '少用 ') + labels.join('、')] : [];
    });
    return directions.length ? [axis + ' · ' + directions.join(' / ')] : [];
  });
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
}

export function aestheticTasteSignals(shots: ShotItem[], tasteMemories: TasteMemoryEntry[] = []): AestheticTasteSignals {
  const liveIds = new Set(shots.map((shot) => shot.id));
  const archivedCount = tasteMemories.filter((entry) => !liveIds.has(entry.id)).length;
  const combined = combinedTasteShots(shots, tasteMemories);
  const promptTrends = aestheticAdvice(shots, tasteMemories);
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
    const isNegative = shot.rating <= 2 && Boolean(shot.issues?.some((issue) => issue !== '局部瑕疵' && issue !== '构图'));
    const isPositive = shot.rating >= 4 && shot.status !== 'dropped';
    const isFiveStar = shot.rating === 5 && shot.status !== 'dropped';
    if (isFiveStar) {
      fiveStarCount += 1;
      if (shot.sessionId !== '__taste_memory__') fiveStarLiveCount += 1;
      fiveStarAspectTotal += 1;
      const aspect = aspectLabel(shot.width, shot.height);
      fiveStarAspectCounts.set(aspect, (fiveStarAspectCounts.get(aspect) ?? 0) + 1);
    }
    if (isPositive) {
      positiveTotal += 1;
      const aspect = aspectLabel(shot.width, shot.height);
      aspectCounts.set(aspect, (aspectCounts.get(aspect) ?? 0) + 1);
    }
    if (!isPositive && !isNegative) continue;
    for (const lora of shot.recipe?.loras ?? []) {
      if (!lora.enabled || lora.weight === 0 || lora.category === 'character') continue;
      const name = shortLoraName(lora.filename);
      const prev = loraStats.get(name) ?? { name, count: 0, fiveStarCount: 0, ratingSum: 0, lowCount: 0, lowSum: 0, highCount: 0 };
      if (isPositive) {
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
  };
}

export function aestheticInstructions(
  shots: ShotItem[],
  visualProfile?: string,
  tasteMemories: TasteMemoryEntry[] = [],
) {
  const signals = aestheticTasteSignals(shots, tasteMemories);
  const advice = signals.promptTrends;
  if (!advice.length && !signals.avoidStyleLoras.length && !visualProfile) return [];
  return [[
    '[个人审美建议]',
    '本轮要求、项目设定和手动偏好优先。优先以 5 星作品的画风、构图、光影与质感作为质量标杆，仅参考符合当前场景的特征，单张信号仅供尝试。',
    visualProfile && '用户确认的视觉审美档案（优先于提示词统计）\n' + visualProfile,
    advice.length > 0 && '高区分度评分特征统计\n' + advice.join('\n'),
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

// Use completed designs so retries keep the same direction and chat messages don't advance it.
export function aestheticDirection(completed: number, autoLoras: boolean, series = false) {
  const slot = completed % 10;
  const options = series ? '镜头、动作或场景，保持角色和核心画风'
    : '画风、光影或构图' + (autoLoras ? '，也可探索未锁定的 LoRA 搭配' : '');
  const direction = slot === 2 || slot === 5 || slot === 8
    ? `探索变化：有相关偏好时保留一项，尝试近期未用的${options}。`
    : '延续偏好：参考相关高分特征，变换构图、动作或光线，避免照搬旧图。';
  return direction + '仅用于自由设计。本轮明确要求、指定风格、角色、系列一致性、清单约束、手选项与雷区优先，只在允许的维度变化。';
}
