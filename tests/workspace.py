"""Offline workbench regression. Run against the Vite dev server with Python Playwright."""
import os
import sys
from playwright.sync_api import sync_playwright, expect


def verify(page):
    page.goto(sys.argv[1], wait_until="networkidle")
    page.evaluate("""async () => {
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      window.store = (await import(url)).useStudioStore;
      const s = store.getState();
      const sessionId = window.original = s.activeSessionId;
      const usage = {input:3000,output:12,cacheRead:0,cacheWrite:0,totalTokens:3012,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
      store.setState({
        excludedContext: [],
        freshMix: undefined,
        projects: [{...s.projects[0], memory:'蓝色水手服'}],
        userPreferences: {...s.userPreferences, preferred_style:'水彩', liked_elements:'白百合', system_prompt:'简短回复'},
        avoidRules: [{id:'1', project_id:null, text:'闪光灯'}, {id:'2', project_id:'other',text:'别的项目雷区'}],
        messages:[
          {id:'old',sessionId,role:'user',content:'已压缩的旧消息'},
          {id:'u',sessionId,role:'user',content:'海边的傍晚'},
          {id:'a',sessionId,role:'assistant',content:'用浅蓝色的轮廓光。',
           toolSteps:[{id:'step_queue',status:'done',result:{taskId:'demo-job',artifactId:'demo-image'}}],agentRun:{modelId:'Studio',prompt:'过期工作台指令',
            transcript:[
              {role:'user',content:'[Ekaki 工作台补充要求] 旧指令',timestamp:0},
              {role:'assistant',usage,api:'openai-completions',provider:'openai-compatible',model:'fixture',timestamp:1,
               content:[{type:'toolCall',id:'lookup',name:'list_session_images',arguments:{}},
                        {type:'toolCall',id:'template',name:'inspect_custom_workflow',arguments:{workflowId:'krea.json'}}],stopReason:'toolUse'},
              {role:'toolResult',toolCallId:'lookup',toolName:'list_session_images',timestamp:2,
               content:[{type:'text',text:'查询到海边人像'}],isError:false},
              {role:'toolResult',toolCallId:'template',toolName:'inspect_custom_workflow',timestamp:2,
               content:[{type:'text',text:'{"fields":[{"field":"character","current":"芙宁娜"}]}'}],isError:false},
              {role:'assistant',usage,api:'openai-completions',provider:'openai-compatible',model:'fixture',timestamp:3,
               content:[{type:'text',text:'用浅蓝色的轮廓光。'}],stopReason:'stop'}],
            contextSummary:{text:'保留海边逆光',timestamp:1,beforeMessageId:'u'}}},
          {id:'bad',sessionId,role:'user',content:'未完成的指令'},
          {id:'fail',sessionId,role:'assistant',content:'连接中断',isError:true},
          {id:'msg_user_batch',sessionId,role:'user',content:'自动创作 · 10 张\\n画花火'},
          {id:'msg_auto_batch',sessionId,role:'assistant',content:'自动创作完成 · 10 张',shotIds:Array.from({length:10},(_,i)=>'batch-shot-'+i)},
          {id:'other',sessionId:'elsewhere',role:'user',content:'别的会话'}],
        activeWorkflowTopology:{title:'海边人像',format:'api',nodeCount:4,nodes:[],capabilities:[],stages:[],baseModels:[],loras:[],promptSlots:[],encodersAndVaes:[],markdownDigest:'透视内容\\n- 提示词：正向 #6 芙宁娜\\n旧服饰 / 负向 #7 旧负面词\\n- 能力：二采放大'},
      });
    }""")
    page.get_by_label("Ekaki 对话输入框").fill("改成清晨的光")
    page.locator('input[accept="image/*"][multiple]').set_input_files("public/atelier-cover.webp")
    expect(page.get_by_label("参考用途：")).to_have_value("input")
    expect(page.get_by_label("参考用途：").locator("option")).to_have_count(4)
    page.get_by_label("参考用途：").select_option("character")
    page.get_by_role("button", name="新建创作会话", exact=True).click()
    expect(page.get_by_label("Ekaki 对话输入框")).to_have_value("")
    expect(page.get_by_label("移除参考图")).to_have_count(0)
    page.evaluate("store.getState().selectSession(original)")
    expect(page.get_by_label("Ekaki 对话输入框")).to_have_value("改成清晨的光")
    expect(page.get_by_label("参考用途：")).to_have_value("character")
    page.wait_for_function("store.getState().draftAttachments[0]?.dataBase64")
    context = page.get_by_role("button", name="本轮上下文")
    context.click()
    dialog = page.get_by_role("dialog")
    dialog.locator("summary").filter(has_text="会话历史").click()
    expect(dialog).to_contain_text("保留海边逆光")
    expect(dialog).to_contain_text("demo-image")
    expect(dialog).to_contain_text("查询到海边人像")
    expect(dialog).not_to_contain_text("旧指令")
    expect(dialog).not_to_contain_text("已压缩的旧消息")
    expect(dialog).not_to_contain_text("未完成的指令")
    expect(dialog).not_to_contain_text("别的项目雷区")
    expect(dialog).not_to_contain_text("芙宁娜")
    expect(dialog).to_contain_text("画花火")
    dialog.get_by_role("button", name="编辑项目记忆").click()
    dialog.get_by_label("项目记忆", exact=True).fill("白色水手服")
    dialog.get_by_role("button", name="保存到当前项目").click()
    expect(dialog.get_by_text("高级设置", exact=True)).to_be_visible()
    dialog.get_by_text("高级设置", exact=True).click()
    for name in ["使用会话历史", "使用常用画风与喜好", "使用参考图", "使用当前工作流透视"]:
        dialog.get_by_role("switch", name=name).click()
    dialog.get_by_role("button", name="完成").click()
    expect(context).to_have_accessible_name("本轮上下文，当前自定义")
    page.evaluate(r"""() => {
      window.requests = [];
      window.config = {base_url:'https://example.invalid/v1',model:'fixture',api:'openai-completions',context_window:32768,max_output_tokens:2048};
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd, args) => {
          if (cmd === 'get_llm_settings') return args.role === 'planner' ? {id:'demo',name:'Demo',config} : null;
          if (cmd !== 'fetch_llm_completion') return [];
          const {request,channel} = args;
          requests.push(request.body);
          if (window.pending) await new Promise(resolve => pending.push(resolve));
          const summary = JSON.stringify(request.body.messages[0]).includes('更新 Ekaki 创作会话摘要');
          const text = summary ? '新摘要内容' : '已调整光线';
          const chunk = {id:'response',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:'stop'}]};
          channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')});
          channel.onmessage({type:'done'});
        },
      };
    }""")
    page.get_by_role("button", name="发送创作需求").click()
    page.wait_for_function("store.getState().messages.length>6 && !store.getState().agentControllers.size")
    last = page.evaluate("store.getState().messages.at(-1)")
    assert not last.get("isError"), last
    first = page.evaluate("JSON.stringify(requests[0].messages)")
    assert all(x in first for x in ["白色水手服", "改成清晨的光", "简短回复", "闪光灯"]), first
    assert all(x not in first for x in ["保留海边逆光", "海边的傍晚", "白百合", "透视内容", "image_url", "别的项目雷区", "demo-image", "查询到海边人像", "芙宁娜", "画花火", "batch-shot-9"]), first
    assert page.evaluate("store.getState().excludedContext.length") == 0
    assert page.evaluate("store.getState().draftAttachments.length") == 1
    page.evaluate("store.getState().sendChatPrompt('上一组画的是谁？')")
    second = page.evaluate("JSON.stringify(requests.at(-1).messages)")
    assert all(x in second for x in ["保留海边逆光", "海边的傍晚", "白百合", "透视内容", "image_url", "demo-image", "查询到海边人像"])
    assert all(x in second for x in ["画花火", "自动创作完成 · 10 张", "batch-shot-9", "能力：二采放大"])
    assert all(x not in second for x in ["芙宁娜", "旧服饰", "旧负面词"])
    assert all(x not in second for x in ["过期工作台指令", "未完成的指令", "已压缩的旧消息", "别的会话", "旧指令"])
    assert second.count("本轮工作台状态") == 1
    assert second.count("lookup") == 2  # tool call and result
    assert not page.evaluate("store.getState().draftAttachments.length")
    page.evaluate("""() => {
      const sessionId = original;
      config.compaction_threshold = 12000;
      store.setState(s => ({messages:[...s.messages,
        {id:'long', sessionId, role:'user',content:'旧轮长文本'.repeat(7000)},
        {id:'response', sessionId, role:'assistant',content:'旧轮回答'},
        {id:'recent', sessionId, role:'user',content:'最近一轮'},
        {id:'reply', sessionId, role:'assistant',content:'最近回复'}]}));
      return store.getState().sendChatPrompt('继续创作');
    }""")
    compact = page.evaluate("store.getState().messages.at(-1)")
    assert not compact.get("isError"), compact
    assert compact["agentRun"]["contextSummary"]["beforeMessageId"] == "recent", compact
    replay = page.evaluate("JSON.stringify(requests.at(-1).messages)")
    assert "旧轮长文本" not in replay and "新摘要内容" in replay and "最近回复" in replay
    page.evaluate("store.getState().sendChatPrompt('下一步')")
    assert "旧轮长文本" not in page.evaluate("JSON.stringify(requests.at(-1).messages)")
    assert page.evaluate("store.getState().messages.some(m => m.id === 'long')")
    page.get_by_role('button',name='选择角色或画风',exact=True).click()
    expect(page.get_by_text('内置画风')).to_have_count(0)
    expect(page.get_by_text('尚未保存角色卡或画风卡。')).to_be_visible()
    page.keyboard.press('Escape')
    page.evaluate("""store.setState({characters:[
        {id:'cel',kind:'style',name:'我的赛璐珞',triggerWord:'我的赛璐珞',appearanceTags:['cel shading'],negativeAvoid:[]},
        {id:'wash',kind:'style',name:'湖畔水彩',triggerWord:'湖畔水彩',appearanceTags:['watercolor'],negativeAvoid:[]}]})""")
    page.get_by_label("Ekaki 对话输入框").fill("@画风卡/我的赛璐珞 改画风")
    context.click()
    dialog.locator("summary").filter(has_text="我的赛璐珞").click()
    expect(dialog).to_contain_text("cel shading")
    dialog.get_by_role("switch", name="使用画风卡我的赛璐珞").click()
    dialog.get_by_role("button", name="完成").click()
    page.get_by_role("button", name="发送创作需求").click()
    page.wait_for_function("!store.getState().agentControllers.size")
    mentioned = page.evaluate("JSON.stringify(requests.at(-1).messages)")
    assert "我的赛璐珞" in mentioned and "cel shading" not in mentioned
    page.evaluate("store.getState().sendChatPrompt('@画风卡/我的赛璐珞 改画风')")
    assert "cel shading" in page.evaluate("JSON.stringify(requests.at(-1).messages)")
    page.evaluate("""() => {
      const s = store.getState();
      store.setState({
        sessions: s.sessions.map((item) => item.id === s.activeSessionId
          ? { ...item, carryOver: { sourceSessionId: 'prev', sourceSessionTitle: '上一会话', distilledAt: '2026-12-18T00:00:00Z', autoSummary: '上次画面的樱花树' } }
          : item),
        characters:[...s.characters,{id:'rin',kind:'character',name:'凛月',triggerWord:'rinmoon',appearanceTags:['silver ponytail']}],
        draftAttachments:[{id:'project-photo',shotId:'demo-image',name:'旧画面',previewUrl:'/atelier-cover.webp',role:'style'}],
      });
    }""")
    page.get_by_label("Ekaki 对话输入框").fill("@角色/凛月 @画风卡/我的赛璐珞 在山顶看日出")
    page.locator('input[accept="image/*"][multiple]').set_input_files("public/atelier-cover.webp")
    page.wait_for_function("store.getState().draftAttachments[1]?.dataBase64")
    context.click()
    dialog.get_by_role("button", name="仅保留设定").click()
    expect(dialog.get_by_role("switch", name="使用会话历史")).not_to_be_checked()
    expect(dialog.get_by_role("switch", name="使用项目记忆")).to_be_checked()
    expect(dialog.get_by_role("switch", name="使用项目保留图")).not_to_be_checked()
    expect(dialog.get_by_role("switch", name="使用参考图")).to_be_checked()
    expect(dialog.get_by_role("switch", name="使用当前工作流透视")).not_to_be_visible()
    expect(dialog.get_by_role("img", name="旧画面")).to_be_visible()
    if os.getenv("EKAKI_SCREENSHOT"):
        page.screenshot(path=os.environ["EKAKI_SCREENSHOT"])
    dialog.get_by_role("button", name="完成").click()
    expect(context).to_have_accessible_name("本轮上下文，当前仅保留设定")
    if os.getenv("EKAKI_SCREENSHOT"):
        page.screenshot(path=os.environ["EKAKI_SCREENSHOT"].replace(".png", "-composer.png"))
    page.get_by_role("button", name="发送创作需求").click()
    page.wait_for_function("!store.getState().agentControllers.size")
    kept = page.evaluate("JSON.stringify(requests.at(-1).messages)")
    assert all(x in kept for x in ["白色水手服", "白百合", "silver ponytail", "cel shading", "image_url", "山顶看日出"])
    assert all(x not in kept for x in ["新摘要内容", "透视内容", "旧画面", "上次画面的樱花树"])
    expect(context).to_have_accessible_name("本轮上下文，当前延续创作")
    page.get_by_label("Ekaki 对话输入框").fill("@角色/凛月 @画风卡/我的赛璐珞 森林中的小屋")
    context.click()
    dialog.get_by_role("button", name="全新创作").click()
    dialog.get_by_role("button", name="完成").click()
    expect(context).to_have_accessible_name("本轮上下文，当前全新创作")
    page.get_by_role("button", name="本轮不附加角色卡「凛月」的资料").click()
    expect(context).to_have_accessible_name("本轮上下文，当前自定义")
    context.click()
    expect(dialog.get_by_role("switch", name="使用角色卡凛月")).not_to_be_checked()
    expect(dialog.get_by_role("switch", name="使用画风卡我的赛璐珞")).to_be_checked()
    dialog.get_by_role("button", name="全新创作").click()
    dialog.get_by_role("button", name="完成").click()
    page.get_by_role("button", name="发送创作需求").click()
    page.wait_for_function("!store.getState().agentControllers.size")
    fresh = page.evaluate("JSON.stringify(requests.at(-1))")
    assert all(x in fresh for x in ["森林中的小屋", "silver ponytail", "cel shading"])
    assert all(x not in fresh for x in ["旧画面", "樱花树", "白色水手服", "白百合", "闪光灯", "简短回复", "新摘要内容", "山顶看日出", "透视内容", "list_session_images", "explain_workflow_topology"])
    assert page.evaluate("store.getState().draftAttachments[0].id") == "project-photo"
    page.get_by_label("移除参考图").click()
    page.get_by_label("Ekaki 对话输入框").fill("换成夜晚的湖畔")
    context.click()
    dialog.get_by_role("button", name="仅保留设定").click()
    expect(dialog.get_by_text("凛月 · 上一轮")).to_be_visible()
    expect(dialog.get_by_text("我的赛璐珞 · 上一轮")).to_be_visible()
    dialog.get_by_role("button", name="完成").click()
    page.evaluate("""() => {
      const s=store.getState();
      s.selectSession(s.sessions.find(item=>item.id!==original).id);
    }""")
    expect(context).to_have_accessible_name("本轮上下文，当前新创作")
    assert not page.evaluate("store.getState().inheritedCardIds.length")
    page.evaluate("store.getState().selectSession(original)")
    expect(context).to_have_accessible_name("本轮上下文，当前仅保留设定")
    page.get_by_label("Ekaki 对话输入框").fill("@画风卡/湖畔水彩 换成夜晚的湖畔")
    expect(page.get_by_role("button", name="本轮不附加角色卡「凛月」的资料")).to_be_visible()
    expect(page.get_by_role("button", name="本轮不附加画风卡「我的赛璐珞」的资料")).to_have_count(0)
    page.get_by_role("button", name="发送创作需求").click()
    page.wait_for_function("!store.getState().agentControllers.size")
    inherited = page.evaluate("JSON.stringify(requests.at(-1).messages)")
    assert "silver ponytail" in inherited and "湖畔水彩" in inherited
    assert "cel shading" not in inherited and "森林中的小屋" not in inherited
    assert not page.evaluate("store.getState().inheritedCardIds.length")
    print("PASS continuation, settings only, fresh creation and independent card controls")
    print("PASS draft isolation, context controls, requests, mentions, images, compaction and replay")

    page.evaluate("""() => {
      window.pending = [];
      store.getState().setExcludedContext(['preferences']);
      window.first = store.getState().sendChatPrompt('暂停甲');
    }""")
    page.wait_for_function("pending.length === 1")
    page.evaluate("""() => {
      const s = store.getState();
      window.other = s.sessions.find(item => item.id !== original).id;
      s.selectSession(other);
      window.second = store.getState().sendChatPrompt('继续乙');
    }""")
    page.wait_for_function("pending.length === 2")
    assert page.evaluate("store.getState().agentControllers.size") == 2
    page.evaluate("store.getState().selectSession(original)")
    page.evaluate("store.getState().abortAgentTurn()")
    page.wait_for_function("!store.getState().agentControllers.has(original)")
    assert page.evaluate("store.getState().agentControllers.has(other)")
    assert page.evaluate("store.getState().excludedContext") == ["preferences"]
    page.evaluate("async()=>{pending.forEach(done=>done());await Promise.all([first,second])}")
    assert page.evaluate("store.getState().messages.findLast(m=>m.sessionId===original).isError")
    assert page.evaluate("store.getState().messages.findLast(m=>m.sessionId===other).content") == "已调整光线"
    assert not page.evaluate("store.getState().agentControllers.size")
    count = page.evaluate("requests.length")
    page.evaluate("""() => {
      window.pending = null;
      config.context_window = 4096;
      return store.getState().sendChatPrompt('超长输入'.repeat(5000));
    }""")
    assert page.evaluate("requests.length") == count
    assert "超出可用" in page.evaluate("store.getState().messages.at(-1).content")
    print("PASS concurrent sessions, independent cancellation, exclusions after failure and input budget")


def verify_scroll(page):
    page.reload(wait_until="networkidle")
    page.evaluate("""async () => {
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      window.store = (await import(url)).useStudioStore;
      const sessionId = store.getState().activeSessionId;
      store.setState({messages:Array.from({length:200},(_,i)=>({
        id:String(i), sessionId, role:i%2?'assistant':'user', content:'第 '+i+' 条消息'
      }))});
    }""")
    expect(page.locator("article")).to_have_count(200)
    page.evaluate("window.feed=document.querySelector('article').parentElement.parentElement")
    bottom = "feed.scrollHeight - feed.clientHeight - feed.scrollTop < 2"
    page.wait_for_function(bottom)
    page.evaluate("feed.scrollTop = 200")
    jump = page.get_by_role("button", name="回到最新")
    expect(jump).to_be_visible()
    page.evaluate("""store.setState(s=>({messages:[...s.messages, {
      id:'more',sessionId:s.activeSessionId,role:'assistant',content:'更新'.repeat(200)
    }]}))""")
    expect(page.locator("article")).to_have_count(201)
    assert page.evaluate("feed.scrollTop") == 200
    jump.click()
    page.wait_for_function(bottom)
    page.set_viewport_size({"width": 1024, "height": 680})
    page.keyboard.press("]")
    expect(page.get_by_label("Ekaki 对话输入框")).to_be_in_viewport()
    expect(jump).not_to_be_visible()
    page.get_by_role("button", name="本轮上下文").click()
    expect(page.get_by_role("switch", name="使用会话历史")).to_be_visible()
    page.keyboard.press("Escape")
    print("PASS long chat, scroll position, jump to latest and narrow workspace")

    page.evaluate("""() => {
      const s = store.getState();
      const source = s.activeSessionId;
      window.distillSource = source;
      const project = s.projects[0].id;
      store.setState({shots:[{id:'ref',sessionId:source,status:'kept',likedAs:['构图'],title:'参考',imageUrl:'/atelier-cover.webp',output:{filename:'test.png',subfolder:''}}]});
      s.createCarryOverSession();
      window.carry = store.getState().activeSessionId;
      window.carryModeLen = store.getState().excludedContext.length;
      window.inheritedRole = store.getState().draftAttachments[0].role;
      window.sourceDistilled = Boolean(store.getState().sessions.find(item=>item.id===source)?.distilledAt);
      window.carryDistilled = Boolean(store.getState().sessions.find(item=>item.id===carry)?.distilledAt);
      s.createNewSession(project,'2026-12-12');
      window.dailyCount = store.getState().draftAttachments.length;
      s.createProject('其他项目');
      const destination = store.getState().projects.at(-1).id;
      s.createNewSession(project);
      window.beforeMove = store.getState().draftAttachments.length;
      window.freshModeExcluded = store.getState().excludedContext;
      store.setState(s=>({draftAttachments:[...s.draftAttachments, {id:'local',name:'local',role:'style',previewUrl:'/atelier-cover.webp'}]}));
      s.moveSession(source,destination);
      window.afterMove = store.getState().draftAttachments.map(item=>item.id);
      s.selectSession(carry);
      window.restored = store.getState().draftAttachments.length;
      s.createNewSession(project);
    }""")
    assert page.evaluate("inheritedRole") == "composition"
    assert page.evaluate("[sourceDistilled, carryDistilled, carryModeLen]") == [True, False, 0]
    assert page.evaluate("[dailyCount, beforeMove, afterMove, restored, store.getState().draftAttachments.length]") == [0, 0, ["local"], 0, 0]
    assert sorted(page.evaluate("freshModeExcluded")) == ["history", "loras", "projectImages", "summary"]
    distill_btn = page.get_by_role("button", name="沉淀并开新对话")
    expect(distill_btn).to_be_disabled()
    expect(distill_btn).not_to_contain_text("已沉淀")
    expect(page.get_by_role("button", name="本轮上下文")).to_have_accessible_name("本轮上下文，当前新创作")
    page.evaluate("""() => {
      window.requests = [];
      const config = {base_url:'https://example.invalid/v1',model:'fixture',api:'openai-completions',context_window:32768,max_output_tokens:2048};
      const s = store.getState();
      store.setState({
        userPreferences: {...s.userPreferences, preferred_style: '清透水彩'},
        projects: s.projects.map((p, idx) => idx === 0 ? {...p, memory: '默认主角银发'} : p),
        activeWorkflowTopology: {title:'主用工作流',format:'api',nodeCount:3,nodes:[],capabilities:[],stages:[],baseModels:[],loras:[],promptSlots:[],encodersAndVaes:[],markdownDigest:'保留工作流透视'},
        selectedLoras: [{filename:'old_lora.safetensors',category:'style',weight:0.8,enabled:true}],
        autoLoras: false,
      });
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd, args) => {
          if (cmd === 'get_llm_settings') return args.role === 'planner' ? {id:'demo',name:'Demo',config} : null;
          if (cmd !== 'fetch_llm_completion') return [];
          const {request, channel} = args;
          requests.push(request.body);
          const chunk = {id:'response',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta:{role:'assistant',content:'已为你构思台灯方案'},finish_reason:'stop'}]};
          channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\\n\\ndata: [DONE]\\n\\n')});
          channel.onmessage({type:'done'});
        },
      };
    }""")
    page.get_by_label("Ekaki 对话输入框").fill("画一盏复古黄铜台灯")
    page.get_by_role("button", name="发送创作需求").click()
    page.wait_for_function("!store.getState().agentControllers.size && store.getState().messages.some(m=>m.content.includes('台灯方案'))")
    turn1_payload = page.evaluate("JSON.stringify(requests[0].messages)")
    assert all(x in turn1_payload for x in ["保留工作流透视", "默认主角银发", "清透水彩"]), turn1_payload
    assert all(x not in turn1_payload for x in ["old_lora.safetensors", "跨会话沉淀摘要"]), turn1_payload
    expect(page.get_by_role("button", name="本轮上下文")).to_have_accessible_name("本轮上下文，当前延续创作")
    expect(distill_btn).to_be_enabled()
    expect(distill_btn).not_to_contain_text("已沉淀")
    first_session_id = page.evaluate("store.getState().activeSessionId")
    page.get_by_role("button", name="新建创作会话", exact=True).click()
    expect(page.get_by_role("button", name="本轮上下文")).to_have_accessible_name("本轮上下文，当前新创作")
    expect(distill_btn).to_be_disabled()
    page.get_by_role("button", name="会话操作：画一盏复古黄铜台灯").click()
    page.get_by_role("menuitem", name="沉淀并开新对话").click()
    expect(page.get_by_role("button", name="本轮上下文")).to_have_accessible_name("本轮上下文，当前延续创作")
    expect(page.locator("article").last).to_contain_text("已为你从「画一盏复古黄铜台灯」提炼核心设定")
    page.keyboard.press("]")
    expect(page.get_by_text("承接自「画一盏复古黄铜台灯」")).to_be_visible()
    assert page.evaluate("id => Boolean(store.getState().sessions.find(s=>s.id===id)?.distilledAt) && !store.getState().sessions.find(s=>s.id===store.getState().activeSessionId)?.distilledAt", first_session_id)
    page.get_by_role("button", name="新建创作会话", exact=True).click()
    expect(page.get_by_role("button", name="本轮上下文")).to_have_accessible_name("本轮上下文，当前新创作")
    expect(distill_btn).to_be_disabled()
    expect(distill_btn).not_to_contain_text("已沉淀")
    page.evaluate("""() => {
      const p = store.getState().projects[0].id;
      store.setState({
        sessions: [
          {id:'legacy_blank', projectId:p, title:'旧空白会话', updatedLabel:'昨天'},
          {id:'legacy_chat', projectId:p, title:'旧活跃会话', updatedLabel:'三天前'},
        ],
        messages: [{id:'m_leg', sessionId:'legacy_chat', role:'user', content:'测试', timestamp:'12:00'}],
        shots: [],
        activeSessionId: 'legacy_blank',
      });
    }""")
    session_rows = page.locator("#left-sidebar section button[title^='旧']")
    expect(session_rows.first).to_have_text("旧活跃会话")
    page.evaluate("store.getState().selectSession('legacy_blank')")
    page.get_by_label("Ekaki 对话输入框").fill("刚发的消息")
    page.get_by_role("button", name="发送创作需求").click()
    page.wait_for_function("!store.getState().agentControllers.size && store.getState().sessions[0].id === 'legacy_blank'")
    expect(session_rows.first).to_have_text("旧空白会话")
    print("PASS daily session, moved session, session-scoped distill, default new-creation flow and live newest-first sorting")


def verify_burst_streaming(page):
    result = page.evaluate("""async () => {
      const sid = store.getState().activeSessionId;
      let streamMode = 'ok';
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd, args) => {
          if (cmd === 'get_llm_settings') return args.role === 'planner'
            ? {id:'burst',name:'Burst',config:{base_url:'https://example.invalid/v1',model:'gpt-6.3-astra',api:'openai-completions',context_window:32768,max_output_tokens:4096}}
            : null;
          if (cmd !== 'fetch_llm_completion') return [];
          const { channel } = args;
          channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          let sse = '';
          const total = streamMode === 'ok' ? 120 : 60;
          for (let i = 0; i < total; i++) {
            const chunk = {id:'b',object:'chat.completion.chunk',created:1,model:'gpt-6.3-astra',
              choices:[{index:0,delta:{role:'assistant',content:'字'+i+'\\n'},finish_reason:null}]};
            sse += 'data: ' + JSON.stringify(chunk) + '\\n\\n';
          }
          if (streamMode === 'ok') {
            const end = {id:'b',object:'chat.completion.chunk',created:1,model:'gpt-6.3-astra',
              choices:[{index:0,delta:{},finish_reason:'stop'}]};
            sse += 'data: ' + JSON.stringify(end) + '\\n\\ndata: [DONE]\\n\\n';
            channel.onmessage({type:'chunk',bytes:new TextEncoder().encode(sse)});
            channel.onmessage({type:'done'});
          } else {
            const err = {error:{message:'simulated stream failure'}};
            sse += 'data: ' + JSON.stringify(err) + '\\n\\n';
            channel.onmessage({type:'chunk',bytes:new TextEncoder().encode(sse)});
            channel.onmessage({type:'done'});
          }
        },
      };
      const msgs = [];
      for (let i = 0; i < 4; i++) {
        msgs.push({id:'bu'+i,sessionId:sid,role:'user',content:'历史'+i+'\\n'.repeat(10),timestamp:'16:00'});
        msgs.push({id:'ba'+i,sessionId:sid,role:'assistant',content:'回复'+i+'\\n'.repeat(10),timestamp:'16:00'});
      }
      store.setState({messages: msgs, excludedContext: [], navSection: 'workspace', sessionTab: 'chat'});
      await store.getState().sendChatPrompt('测试突发流式输出');
      const okMsg = store.getState().messages.at(-1);

      streamMode = 'error';
      await store.getState().sendChatPrompt('测试突发流中断');
      await new Promise(resolve => setTimeout(resolve, 50));
      const errMsg = store.getState().messages.at(-1);

      return {
        okIsError: Boolean(okMsg?.isError),
        okStarts: okMsg?.content?.startsWith('字0\\n'),
        okEnds: okMsg?.content?.endsWith('字119\\n'),
        errIsError: Boolean(errMsg?.isError),
        errContent: errMsg?.content || '',
      };
    }""")
    assert not result["okIsError"] and result["okStarts"] and result["okEnds"], result
    assert result["errIsError"] and "字0" not in result["errContent"], result
    print("PASS burst SSE streaming (120 tokens) avoids React #185 and abrupt error is not overwritten")


def verify_thinking_and_slash(page):
    unit = page.evaluate("""async () => {
      const { stripThinkingText } = await import('/src/lib/thinkingText.ts');
      return {
        think: stripThinkingText('<think>internal</think>\\n正式答复'),
        thinking: stripThinkingText('<thinking>plan here</thinking>最终输出'),
        malformedClosed: stripThinkingText('<thinkingWe need answer. User says x</thinking>正式回复'),
        malformedUnclosed: stripThinkingText('<thinkingWe need answer. No close tag'),
        orphan: stripThinkingText('scratch reasoning\\n</think>\\n保留的正文'),
        partialStream: stripThinkingText('<think', { streaming: true }),
        codeFence: stripThinkingText('说明\\n```xml\\n<think>keep</think>\\n```\\n完毕'),
      };
    }""")
    assert unit["think"] == "正式答复", unit
    assert unit["thinking"] == "最终输出", unit
    assert unit["malformedClosed"] == "正式回复", unit
    assert unit["malformedUnclosed"] == "", unit
    assert unit["orphan"] == "保留的正文", unit
    assert unit["partialStream"] == "", unit
    assert "<think>keep</think>" in unit["codeFence"], unit

    dom = page.evaluate("""() => {
      const sid = store.getState().activeSessionId;
      store.setState({
        messages: [{
          id: 'msg_think_slash',
          sessionId: sid,
          role: 'assistant',
          timestamp: '21:32',
          content: '<thinkingWe need answer. User says x</thinking>正式回复：face/body、warm/cool、hard/soft，支持 /gen 与 /comfy start',
        }],
        navSection: 'workspace',
        sessionTab: 'chat',
      });
      return true;
    }""")
    assert dom
    turn = page.locator("article").last
    expect(turn).to_contain_text("正式回复")
    expect(turn).not_to_contain_text("<thinking")
    expect(turn).not_to_contain_text("We need answer")
    pills = turn.locator("span.bg-primary-soft").all_text_contents()
    assert pills == ["/gen", "/comfy"], pills
    print("PASS thinking-tag stripping (including malformed <thinking...) and strict slash command pills")


def verify_at_mention_autocomplete(page):
    page.evaluate("""() => {
      store.setState({
        navSection: 'workspace',
        sessionTab: 'chat',
        sendMode: 'agent',
        composerDraft: '',
        characters: [
          {
            id: 'card_char_rinyue',
            kind: 'character',
            name: '凛月',
            triggerWord: 'rinyue_char',
            avatarUrl: '/atelier-cover.webp',
            loraName: 'rinyue.safetensors',
            loraReady: true,
            defaultWeight: 0.8,
            appearanceTags: ['silver hair'],
            negativeAvoid: [],
            recommendedProfile: 'illustrious_xl',
          },
          {
            id: 'card_style_lake',
            kind: 'style',
            name: '湖畔水彩',
            triggerWord: '',
            avatarUrl: '/atelier-cover.webp',
            loraName: 'lake_watercolor.safetensors',
            loraReady: true,
            defaultWeight: 0.7,
            appearanceTags: ['watercolor'],
            negativeAvoid: [],
            recommendedProfile: 'illustrious_xl',
          },
        ],
      });
    }""")
    box = page.get_by_label("Ekaki 对话输入框")
    dialog = page.get_by_role("dialog", name="选择角色卡或画风卡")
    before_count = page.evaluate("store.getState().messages.length")

    box.click()
    box.fill("")
    box.press_sequentially("为@")
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text("凛月")
    expect(dialog).to_contain_text("湖畔水彩")
    assert page.evaluate("document.activeElement?.tagName") == "TEXTAREA"

    box.press_sequentially("水彩")
    expect(dialog).to_contain_text("湖畔水彩")
    expect(dialog).not_to_contain_text("凛月")

    box.press("Enter")
    expect(dialog).to_be_hidden()
    assert page.evaluate("store.getState().messages.length") == before_count
    expect(box).to_have_value("为 @画风卡/湖畔水彩 ")

    box.press_sequentially("去设计")
    expect(box).to_have_value("为 @画风卡/湖畔水彩 去设计")

    box.fill("")
    box.press_sequentially("@")
    expect(dialog).to_be_visible()
    box.press("ArrowDown")
    box.press("Enter")
    expect(dialog).to_be_hidden()
    expect(box).to_have_value("@画风卡/湖畔水彩 ")

    box.fill("")
    box.press_sequentially("test@example.com")
    expect(dialog).to_be_hidden()

    box.fill("")
    box.press_sequentially("@")
    expect(dialog).to_be_visible()
    box.press("Escape")
    expect(dialog).to_be_hidden()
    print("PASS @ mention auto-popup, mid-sentence CJK trigger, filtering, keyboard nav, email guard and Escape")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True, channel=os.getenv("PLAYWRIGHT_CHANNEL"))
    page = browser.new_page(viewport={"width": 1280, "height": 800}, reduced_motion="reduce")
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(8000)
    try:
        verify(page)
        verify_scroll(page)
        verify_burst_streaming(page)
        verify_thinking_and_slash(page)
        verify_at_mention_autocomplete(page)
        assert not errors, errors
    finally:
        if errors: print(errors)
        browser.close()
