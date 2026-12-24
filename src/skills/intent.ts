// Explicit composer actions and slash commands are handled before natural-language advice.
const explicitOnline = /(?:上网|联网|全网|网上|网页)(?:帮我|去)?(?:找|搜|查|检索|看|了解|研究|收集|调研)|(?:用|请|需要|开启)联网/;

export function declinesWebSearchOrLocalOnly(text: string) {
  const compact = text.replace(/\s+/g, '');
  if (/civitai|c站|仅本地|只用本地|离线|(?:别|不要|不用|禁止|无需|不许|不需要|不想|不|关闭|禁用|停止)(?:再|去|用|进行|使用|帮我|任何|在)?(?:联网|上网|网上|网络|网页|外网|搜|查网)|(?:支持|怎么)(?:联网|网页)?搜索/i.test(compact)
    || /\b(?:offline|do not (?:search|browse)|don't (?:search|browse)|no (?:web|internet|search|browsing)|without (?:web|internet|search|browsing))\b/i.test(text)) return true;
  if (explicitOnline.test(compact)) return false;
  return /(?:本地|本机|图库|历史).{0,6}(?:搜索|检索|查找|lora)|(?:搜索?|检索|查|找)(?:一下)?(?:我的|历史|记录|本地|本机|图库|功能|工具|能力)|(?:看|分析|沿用|照着|按)(?:一下)?(?:我发的|我的|这张|上传的)参考图/i.test(compact);
}

const conditionalSearch = /(?:(?:不清楚|不确定|不了解|不熟悉|不知道|缺少资料|资料不足|有必要).{0,8}(?:再|才|就|时|的话|则)|需要时|必要时|(?:仅在|只有).{0,16}(?:才|再))[，,]?(?:去|请|可以)?(?:联网|上网|搜|查资料)/;

export function asksForWebSearch(text: string) {
  if (declinesWebSearchOrLocalOnly(text)) return false;
  const compact = text.replace(/\s+/g, '');
  if (conditionalSearch.test(compact)) return false;
  return explicitOnline.test(compact) || /搜一下|搜一搜|搜搜|帮我搜|^(?:请)?(?:搜索|检索)/.test(compact)
    || /\b(?:web search|search (?:the )?web|look up online)\b/i.test(text);
}

// Conservative research trigger for auto web search: routine draw/edit requests stay local.
export function asksForWebResearch(text: string) {
  if (declinesWebSearchOrLocalOnly(text)) return false;
  const compact = text.replace(/\s+/g, '');
  const recentArtTrend =
    /(?:最近|近期|新近|最新|当下|今年|202\d年?).{0,10}(?:美术|画风|绘画|插画|二次元|风格|配色|构图|题材|审美)(?:趋势|风向|潮流|热点|流行)|(?:最近|近期|当下|今年).{0,3}流行.{0,8}(?:插画|美术|画风|视觉设计|配色)/.test(compact)
    || /(?:美术|画风|绘画|插画|二次元|配色|审美)(?:趋势|风向|潮流|热点)/.test(compact)
    || /\b(?:recent|latest|current|trending)\s+(?:art|anime|illustration|visual|color)\s+(?:trends?|styles?)\b/i.test(text);
  const referenceLookup =
    /(?:找|搜|查|收集|调研|整理|推荐).{0,16}(?:参考图|视觉参考|摄影参考|构图参考|配色参考|氛围参考|原画参考|设定图|美术参考|法典社区|提示词案例|提示词.{0,5}成图|成图.{0,5}提示词)|搜图/.test(compact)
    || /\b(?:find|look\s+for|search\s+for)\s+(?:reference\s+images?|art\s+references?|visual\s+references?)\b/i.test(text);
  const recentModelUsage =
    /(?:最近|近期|最新|新出|新发布|新版).{0,10}(?:模型|底模|工作流|节点|插件|anima|flux|illustrious|noobai|pony|krea|sdxl|comfyui).{0,10}(?:用法|怎么用|教程|指南|参数|文档|推荐|写法|说明|更新|区别|对比|评测)/i.test(compact)
    || /(?:模型|底模|anima|flux|illustrious|noobai|pony|krea|sdxl|comfyui).{0,10}(?:最新|近期|新版本).{0,8}(?:用法|怎么用|教程|指南|参数|文档|写法|说明|更新|区别|对比|评测)/i.test(compact)
    || /(?:官方文档|更新日志|发布说明)/.test(compact)
    || /\b(?:release\s*notes?|changelog|best\s*practices?)\b/i.test(text);
  return recentArtTrend || referenceLookup || recentModelUsage || conditionalSearch.test(compact);
}

export function asksNotToGenerate(text: string) {
  return /(?:不要|别|不用|无需|不需要)(?:直接)?(?:生图|出图|跑图|生成图片)/.test(text);
}

export function asksForWorkflowAdvice(text: string) {
  const topic = /工作流|节点|插件|ComfyUI/i.test(text);
  const question = /怎么|如何|为什么|讲解|分析|解释|诊断|排查|缺少|缺失|改造|接入|能否|能不能/.test(text);
  const design = /(?:设计|搭建|搭个|搭一|加个|添加).{0,24}(?:工作流|节点|插件)|工作流.{0,8}(?:搭建|加个|添加)/.test(text);
  const wantsImage = /(?:直接|立刻|马上|帮我|给我|并|然后)(?:用.{0,16})?(?:生成|画一|生图|出图|跑一)/.test(text);
  return topic && (question || design)
    && (!wantsImage || /(?:不要|别|不能|无法|不想)(?:直接)?(?:生图|出图|生成|跑图)/.test(text));
}

export function asksForStyleReverse(text: string) {
  return /(?:反推|逆推).{0,20}(?:画风|风格)|提取.{0,8}图.{0,6}(?:画风|风格)|(?:画风|风格).{0,12}(?:反推|逆推)/.test(text)
    && !/(?:怎么|如何|什么是|怎样).{0,8}(?:反推|逆推|提取)|(?:反推|逆推).{0,12}(?:原理|怎么用|是什么)/.test(text);
}
