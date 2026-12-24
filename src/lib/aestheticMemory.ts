import { AESTHETIC_AXES, type ChatMessage, type ShotItem } from '@/types/studio';

// Only emit known visual terms. Free-form prompts may also contain names, subjects or instructions.
const vocabulary: Record<typeof AESTHETIC_AXES[number], Record<string, RegExp>> = {
  画风: {
    水彩: /水彩|\bwatercolou?rs?\b/,
    水墨: /水墨|\b(?:ink wash|sumi e)\b/,
    赛璐璐: /赛璐璐|\bcel shad(?:ing|ed)\b/,
    厚涂: /厚涂|\b(?:impasto|thick paint)\b/,
    油画: /油画|\boil painting\b/,
    线稿: /线稿|线描|\bline art\b|\blineart\b/,
    素描: /素描|铅笔画|\b(?:pencil drawing|sketch)\b/,
    像素画: /像素画|\bpixel art\b/,
    平涂: /平涂|\bflat colou?rs?\b/,
    动漫插画: /动漫风|日系插画|二次元|\banime\b/,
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

export function aestheticAdvice(shots: ShotItem[]) {
  const features = new Map<string, { axis: string; score: number; likes: number; dislikes: number }>();
  for (const { rating, status, recipe, imageRequest, likedAs, issues } of shots) {
    if (!rating || rating === 3 || status === 'generating' || recipe?.refinement) continue;
    const positive = rating >= 4;
    if (positive ? status === 'dropped' : !issues?.length) continue;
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
        item.score += (rating - 3) * (axes?.length ? 2 : 1);
        if (positive) item.likes++;
        else item.dislikes++;
        features.set(term, item);
      }
    }
  }
  const ranked = [...features].sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score));
  return AESTHETIC_AXES.flatMap((axis) => {
    const terms = ranked.filter(([, item]) => item.axis === axis && item.score);
    const directions = [true, false].flatMap((positive) => {
      const matches = terms.filter(([, item]) => (item.score > 0) === positive).slice(0, 3);
      const labels = matches.map(([term, item]) => term + '（' + (positive ? item.likes : item.dislikes) + ' 张）');
      return labels.length ? [(positive ? '偏好 ' : '少用 ') + labels.join('、')] : [];
    });
    return directions.length ? [axis + ' · ' + directions.join(' / ')] : [];
  });
}

export function aestheticInstructions(shots: ShotItem[], visualProfile?: string) {
  const advice = aestheticAdvice(shots);
  if (!advice.length && !visualProfile) return [];
  return [[
    '[个人审美建议]',
    '本轮要求、项目设定和手动偏好优先。仅参考符合当前场景的审美特征，单张信号仅供尝试。',
    visualProfile && '用户确认的视觉审美档案（优先于提示词统计）\n' + visualProfile,
    advice.length > 0 && '已评分提示词统计\n' + advice.join('\n'),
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
