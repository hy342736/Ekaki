// Explicit composer actions and slash commands are handled before natural-language advice.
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
