"""Check provider request prefixes and template isolation through the desktop IPC fixture."""
from playwright.sync_api import sync_playwright
from lora_mix import install_fixture


def verify(page):
    install_fixture(page)
    page.evaluate(r"""async () => {
      const invoke = __TAURI_INTERNALS__.invoke;
      const workflowId = 'krea.json';
      const topology = {title:'Krea', format:'api', nodeCount:4, nodes:[], stages:[], loras:[], baseModels:[],
        encodersAndVaes:[], capabilities:['二采'], promptSlots:[{nodeId:'6',role:'positive',title:'提示词',preview:'芙宁娜'}],
        markdownDigest:'Krea\n- 提示词：正向 #6 芙宁娜\n- 能力：二采'};
      window.payloads = [];
      window.externalSearches = [];
      window.readImages = [];
      window.mode = 'chat';
      __TAURI_INTERNALS__.invoke = async (cmd,args) => {
        if (cmd==='search_web' || cmd.includes('civitai')) externalSearches.push(cmd);
        if (cmd==='read_shot_reference') {
          readImages.push(args.filename);
          return (await fetch('/atelier-cover.webp')).arrayBuffer();
        }
        if (cmd==='get_llm_settings' && mode==='offline') return null;
        if (cmd==='get_preferences') return store.getState().userPreferences;
        if (cmd==='compile_model_recipe' && args.request.profile_override==='krea2') {
          const model=await invoke(cmd,args);
          return {...model,profile:{...model.profile,id:'krea2',prompt_style:'natural_language',
            compiler_rules:'fixture-krea',supports_negative:false}};
        }
        if (cmd==='inspect_workflow_topology') return topology;
        if (cmd==='prepare_custom_workflow') {
          const recipe = await invoke(cmd,{...args,id:'custom:editable'});
          recipe.customWorkflow.bindings.style={nodeId:'8',input:'text',classType:'CLIPTextEncode'};
          return {...recipe,workflowName:workflowId,positive:'芙宁娜',character:'旧角色_Furina',style:'旧画风_Furina',negative:'旧负面_Furina',
            workflowJson:'{"template":"芙宁娜"}',...args.changes};
        }
        if(cmd!=='fetch_llm_completion') return invoke(cmd,args);
        const {request,channel}=args;
        payloads.push(request);
        const delta={role:'assistant',content:'OK'};
        if(mode==='vision') delta.tool_calls=[{index:0,id:'taste',type:'function',function:{
          name:'visual_taste',arguments:JSON.stringify({profile:'横屏壁纸偏好轻柔的散射光。'})}}];
        if(mode==='draw') {
          const params = {positive:'花火',negative:'noise'};
          if(request.body.tools[0].function.parameters.properties.loras) params.loras=[];
          delta.tool_calls=[{index:0,id:'design',type:'function',function:{name:'compiled_prompt',arguments:JSON.stringify(params)}}];
        }
        const usage = {prompt_tokens:1800,completion_tokens:1,total_tokens:1801};
        if(mode==='diagnostic' && request.body.model==='model-a') usage.prompt_cache_hit_tokens=payloads.length===1 ? 0 : 1536;
        const chunk={id:'reply',object:'chat.completion.chunk',created:1,model:request.body.model,usage,
          choices:[{index:0,delta,finish_reason:delta.tool_calls ? 'tool_calls' : 'stop'}]};
        channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
        channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')});
        channel.onmessage({type:'done'});
      };
      store.setState({selectedComfyWorkflow:workflowId,activeWorkflowTopology:topology, messages:[], shots:[],
        selectedLoras:[],excludedContext:[],freshMix:undefined,comfyEndpoint:'http://127.0.0.1:8188'});
      const {createComfyCapability} = await import('/src/stores/comfyCapability.ts');
      const {resolveMentions} = await import('/src/lib/mentions.ts');
      const state=store.getState();
      const capability=createComfyCapability({state,get:store.getState,set:store.setState,sessionId:state.activeSessionId,
        activeProjectId:state.sessions.find(s=>s.id===state.activeSessionId).projectId, promptBody:'检查工作流',
        mentions:resolveMentions('检查工作流',[]),updateMessage:()=>{}});
      const tools=capability.agentTools(null).tools;
      window.inspections=[];
      for (const name of ['inspect_local_workflow','inspect_custom_workflow','explain_workflow_topology']) {
        const result=await tools.find(t=>t.tool.name===name).tool.execute('test',{workflowId});
        inspections.push(JSON.parse(result.content[0].text));
      }
      await state.sendChatPrompt('你好');
      await store.getState().sendChatPrompt('构图可以怎么选');
      store.setState({activeWorkflowTopology:{...topology,markdownDigest:'Krea 新参数\n- 提示词：旧角色_Furina'}});
      await store.getState().sendChatPrompt('来一张花火的横屏壁纸');
    }""")
    assert page.evaluate("""() => {
      const [a,b,c]=payloads.map(p=>p.body);
      const texts=JSON.stringify([inspections,payloads]);
      return !/芙宁娜|旧角色_Furina|旧画风_Furina|旧负面_Furina/.test(texts) && inspections[2].promptSlots[0].nodeId==='6'
        && inspections.slice(0,2).every(t=>t.fields.some(f=>f.field==='steps' && f.current===19))
        && JSON.stringify(a.tools)===JSON.stringify(c.tools)
        && a.messages[0].content===b.messages[0].content && a.messages[0].content===c.messages[0].content
        && !JSON.stringify([a,b]).includes('## 画面构思') && JSON.stringify(c).split('## 画面构思').length===2
        && JSON.stringify(b.messages.slice(0,-1))===JSON.stringify(c.messages.slice(0,b.messages.length-1))
        && JSON.stringify(c.messages.at(-1)).includes('Krea 新参数') && JSON.stringify(c.messages.at(-1)).includes('## 画面设计')
        && !JSON.stringify(store.getState().messages).includes('缓存读取');
    }""")
    print("PASS three inspection tools, stable system/tools/history, dynamic skills and workflow at end")
    page.evaluate("""async () => {
      mode='draw';
      await store.getState().createAutoCreation('设计花火',1);
    }""")
    page.wait_for_function("jobs.length || store.getState().autoCreationRuns.at(-1).error")
    assert page.evaluate("jobs.length===1"), page.evaluate("store.getState().autoCreationRuns.at(-1).error")
    page.evaluate("""async () => {
      store.getState().handleComfyCompleted({shot_id:jobs[0].shot_id,prompt_id:'fake1',image_url:'/atelier-cover.webp',
        folder_type:'output',filename:'1.png',subfolder:'',duration_sec:1});
      await store.getState().sendChatPrompt('每日一抽',{dailyDate:'2026-12-20'});
    }""")
    page.wait_for_function("store.getState().autoCreationRuns.at(-1).status==='completed'")
    assert page.evaluate("""jobs.length===2 && jobs.every(j=>j.positive==='花火' && j.character_prompt==='' &&
      j.style_prompt==='' && j.negative.includes('noise') && !j.negative.includes('旧负面_Furina')) &&
      !/芙宁娜|旧角色_Furina|旧画风_Furina|旧负面_Furina/.test(JSON.stringify(payloads))""")
    assert page.evaluate("""payloads.slice(-2).every(({body})=>{
      const input=JSON.parse((body.messages.length>=3 ? body.messages[1] : body.messages.at(-1)).content);
      return body.messages[0].content.includes('## 画面构思') && !JSON.stringify(body).includes('## Sources')
        && !body.messages[0].content.includes('rationale') && input.方言==='tag_based'
        && input.提示词规则==='fixture-dialect' && input.支持负面词;
    })""")
    print("PASS imported workflow sends its dialect and art direction to daily and automatic design without template text")
    page.evaluate("""async () => {
      store.setState({activeProfileId:'krea2'});
      await store.getState().sendChatPrompt('每日一抽',{dailyDate:'2026-12-21'});
      store.setState({activeProfileId:'auto'});
    }""")
    assert page.evaluate("""() => {
      const input=JSON.parse(payloads.at(-1).body.messages.at(-1).content);
      return input.方言==='natural_language' && input.提示词规则==='fixture-krea'
        && input.支持负面词===false && jobs.length===3 && jobs.at(-1).negative==='';
    }""")
    print("PASS switching profile keeps the imported graph but clears unsupported negative text")
    results = page.evaluate("""async () => {
      mode='diagnostic'; payloads.length=0;
      const {testStudioCache}=await import('/src/lib/studioAgent.ts');
      const test=(model,role)=>testStudioCache({id:model,config:{model,base_url:'https://example.invalid/v1',
        api:'openai-completions',context_window:32768,max_output_tokens:2048}},role);
      return [...await test('model-a','planner'),...await test('model-b','compiler')];
    }""")
    assert [row["cacheRead"] for row in results] == [0, 1536, None, None], results
    assert page.evaluate("""() => {
      const [a,b,c,d]=payloads;
      return payloads.length===4 && payloads.every(p=>p.service_id===p.body.model && p.body.stream_options.include_usage)
        && a.role==='planner' && c.role==='compiler' && c.body.model==='model-b'
        && a.body.messages[0].content===b.body.messages[0].content && c.body.messages[0].content===d.body.messages[0].content
        && a.body.messages[0].content!==c.body.messages[0].content && a.body.messages[1].content===b.body.messages[1].content
        && b.body.messages[2].role==='assistant' && !JSON.stringify(b.body).includes('Focus: table')
        && a.body.messages.at(-1).content.includes('Focus: table') && b.body.messages.at(-1).content.includes('Focus: curtains');
    }""")
    print("PASS cache diagnostic uses selected service, shared prefix per pair, zero vs missing usage")

    page.evaluate("""async () => {
      const {aestheticAdvice}=await import('/src/lib/aestheticMemory.ts');
      const {conversationHistory}=await import('/src/lib/conversationHistory.ts');
      const transcript=[
        {role:'toolResult',toolName:'list_compatible_loras',content:[{type:'text',text:'old-ratings'}]},
        {role:'toolResult',toolName:'list_session_images',content:[{type:'text',text:'[{"artifactId":"old-image","attached":true,"imageNumber":1,"selected":true,"nextOffset":12,"rating":1,"issues":["old-ratings"]}]'}]},
      ];
      const replay=conversationHistory([{role:'assistant',id:'past',agentRun:{transcript}}],'model');
      const imageList=replay.history[0].messages[1].content[0].text;
      if(JSON.stringify(replay).includes('old-ratings') || imageList!=='[{"artifactId":"old-image"}]') throw Error('stale feedback in transcript');
      const sample={rating:4,imageRequest:{prompt:'非对称构图，没有逆光，去掉柔光，no_rim_light，非常细腻线条'}};
      const terms=aestheticAdvice([sample]).join(' ');
      const lighting={rating:5,imageRequest:{prompt:'eye-level, dutch angle, hard lighting, silhouettes'}};
      const learned=aestheticAdvice([lighting,{...lighting,rating:3},{...lighting,status:'dropped'}]).join(' ');
      if(!['平视','倾斜构图','硬光','剪影'].every(t=>learned.includes(t+'（1 张）'))) throw Error(learned);
      if(!terms.includes('偏好 非对称构图（1 张）') || !terms.includes('细腻线条') || /光影|、对称构图/.test(terms)) throw Error(terms);
      if(aestheticAdvice([sample,{...sample,rating:2,issues:['构图']},{...sample,rating:4,likedAs:['构图']}]).join(' ').includes('3 张')) throw Error('mixed counts');
      const {creativeMemoryInstructions,BLANK_SLATE_EXCLUDED}=await import('/src/lib/creativeMemory.ts');
      const {preferredStyleMixes,loraFeedback}=await import('/src/lib/loraEvidence.ts');
      const s=store.getState();
      const recipe={checkpoint:'anima.safetensors',positive:'oldSubject, castle, (low_angle:1.2), rim lighting, film grain, 暖色调, without backlighting',
        style:'watercolor, watercolor',negative:'pixel art',injectedTriggers:['oldSubject'],
        loras:['rin','wash','sun'].map((name,i)=>({filename:name+'.safetensors',category:['character','style','lighting'][i],enabled:true,weight:[1,.8,1.2][i]}))};
      window.old={id:'rated',sessionId:'other',rating:5,status:'neutral',output:{filename:'old.png',subfolder:''},
        imageUrl:'/atelier-cover.webp',width:512,height:768,round:1,durationSec:1,title:'旧图',modelShort:'Anima',comfyEndpoint:s.comfyEndpoint,recipe};
      const low={...old,id:'low',rating:1,issues:['局部瑕疵']};
      store.setState({shots:[old,low],messages:[],excludedContext:[],autoLoras:true,removedLoras:[],selectedLoras:[]});
      window.advice=()=>aestheticAdvice(store.getState().shots).join(' ');
      window.memory=(excluded=[])=>creativeMemoryInstructions(store.getState(),null,excluded).join(' ');
      window.blank=BLANK_SLATE_EXCLUDED;
      window.mixes=(overrides={})=>preferredStyleMixes(loraFeedback({...store.getState(),...overrides}),s.comfyEndpoint,'checkpoint::anima.safetensors',recipe.loras);
      window.extra={...old,id:'extra',rating:4,recipe:{...recipe,loras:recipe.loras.map(item=>({...item,weight:.5}))}};
      mode='chat'; payloads.length=0;
      await store.getState().sendChatPrompt('帮我设计一张新图');
    }""")
    assert page.evaluate("""['水彩（1 张）','仰视','轮廓光','暖色调','胶片颗粒'].every(t=>advice().includes(t))
      && !/像素画|逆光|oldSubject|castle|少用/.test(advice())
      && !memory(['preferences']).includes('个人审美建议') && !memory(blank).includes('个人审美建议')
      && memory(['history']).includes('个人审美建议')
      && JSON.stringify(payloads.at(-1)).includes('轮廓光') && !JSON.stringify(payloads.at(-1)).includes('oldSubject')
      && mixes().length===1 && mixes()[0].count===1 && mixes()[0].loras.length===2
      && mixes({shots:[old,extra]}).length===2 && mixes({excludedContext:['loras']}).length===0
      && mixes({excludedContext:['preferences']}).length===0""")
    page.evaluate("store.getState().openLightbox('low')")
    dialog = page.get_by_role("dialog", name="成图详情灯箱")
    issues = dialog.get_by_role('group', name='不满意的地方')
    issues.get_by_role('button', name='局部瑕疵').click()
    issues.get_by_role('button', name='光影').click()
    assert page.evaluate("advice().includes('少用 轮廓光（1 张）') && advice().includes('偏好 水彩') && !mixes().length")
    dialog.get_by_role("button", name="4 分", exact=True).click()
    dialog.get_by_role("group", name="喜欢的地方").get_by_role("button", name="构图").click()
    assert page.evaluate("!store.getState().shots[1].issues && advice().includes('仰视（2 张）') && advice().includes('水彩（1 张）')")
    dialog.get_by_role("button", name="4 分", exact=True).click()
    assert page.evaluate("advice().includes('仰视（1 张）') && !store.getState().shots[1].likedAs")
    page.evaluate("store.getState().closeLightbox(); store.getState().openSettingsAt('memory')")
    page.get_by_role('region',name='个人审美建议').get_by_text('画风 · 偏好 水彩（1 张）').wait_for()
    print("PASS historical aesthetics, safe terms, context switches, weight combinations, defect isolation, tag changes and settings")
    analyze = page.get_by_role('button', name='从评分图分析')
    page.evaluate("mode='offline'; payloads.length=0")
    analyze.click()
    page.get_by_text('请在「对话 API」中选择支持看图的模型。').wait_for()
    page.keyboard.press("Escape")
    page.evaluate("""() => {
      mode='chat';
      window.beforePicking=store.getState().shots;
      const invalid=[{comfyEndpoint:'https://example.invalid'}, {output:{filename:'shot.txt',subfolder:''}},
        {rating:3}, {rating:2,issues:['局部瑕疵']}, {likedAs:['角色']}, {status:'dropped'},
        {recipe:{refinement:{mode:'inpaint'}}}, {output:{source:'image-api',filename:'api.png'}}];
      store.setState({shots:[old,...invalid.map((patch,i)=>({...old,id:'excluded'+i,...patch}))]});
    }""")
    analyze.click()
    picker = page.get_by_role('dialog',name='选择评分图（正反对比）')
    assert picker.locator('button[aria-pressed]').count() == 1
    picker.get_by_role('button',name='旧图 · 5 星').click()
    assert page.evaluate("!readImages.length && !payloads.length")
    confirm = picker.get_by_role('button',name='确认发送并分析（1）')
    confirm.click()
    picker.get_by_role('alert').wait_for()
    assert page.evaluate("!store.getState().visualProfile")
    page.evaluate("mode='vision'; payloads.length=0;readImages.length=0")
    confirm.click()
    profile = page.get_by_label('审美档案内容')
    assert profile.input_value() == '横屏壁纸偏好轻柔的散射光。'
    assert page.evaluate("""readImages.join(',')==='old.png' && payloads.length===1 &&
      JSON.stringify(payloads).includes('image_url') && JSON.stringify(payloads).includes('5 星') &&
      !JSON.stringify(payloads).includes('oldSubject') && !memory().includes('散射光')""")
    profile.fill('偏好蓝紫调的散射光')
    page.get_by_role('button',name='保存档案').click()
    page.evaluate("store.setState({shots:beforePicking})")
    assert page.evaluate("memory().includes('蓝紫调的散射光') && !memory(['preferences']).includes('散射光')")
    print("PASS consent, no model, invalid result, selected pixels only, editable preview and context opt-out")
    assert page.evaluate("""async () => {
      const { aestheticAdvice, selectVisualProfileSamples } = await import('/src/lib/aestheticMemory.ts');
      const base = beforePicking[0];
      const noisyShots = [
        ...Array.from({length: 10}, (_, i) => ({
          ...base, id:'pos_'+i, rating:5, status:'kept', likedAs:['画风','色彩'],
          recipe:{...base.recipe, positive:'anime, masterpiece, watercolors, ' + (i === 0 ? 'monochrome' : 'warm colors')},
        })),
        ...Array.from({length: 4}, (_, i) => ({
          ...base, id:'neg_'+i, rating:1, status:'dropped', issues:['构图'],
          recipe:{...base.recipe, positive:'anime, wide shot'},
        })),
      ];
      const adv = aestheticAdvice(noisyShots).join(' ');
      const picked = selectVisualProfileSamples(noisyShots, 8);
      return !adv.includes('动漫插画') && !adv.includes('单色') && adv.includes('暖色调')
        && picked.filter(s=>s.rating>=4).length===6 && picked.filter(s=>s.rating<=2).length===2;
    }""")
    page.get_by_role('button',name='增量更新档案').click()
    merge_picker = page.get_by_role('dialog',name='选择评分图（正反对比）')
    assert merge_picker.get_by_role('radio',name='增量更新档案').get_attribute('aria-checked') == 'true'
    merge_picker.get_by_role('button',name='智能选样（正反对比）').click()
    merge_picker.get_by_role('button',name='确认发送并分析（1）').click()
    page.get_by_label('审美档案内容').wait_for()
    assert page.evaluate("JSON.stringify(payloads.at(-1)).includes('原有审美档案') && JSON.stringify(payloads.at(-1)).includes('蓝紫调的散射光')")
    page.get_by_role('button',name='取消').click()
    print("PASS noise filtering, contrast sample selection, and incremental visual profile merge")
    page.evaluate("""async () => {
      store.getState().setNavSection('workspace');
      mode='draw'; jobs.length=0; payloads.length=0;
      const daily=(id,isError)=>({role:'assistant',id,sessionId:id,content:'',isError,toolSteps:[{id:'step_daily',status:'done'}]});
      store.setState({selectedComfyWorkflow:'内置：Anima',messages:[daily('day-1'),daily('day-2'),daily('failed-day',true)]});
      await store.getState().sendChatPrompt('每日一抽',{dailyDate:'2026-12-22'});
      await store.getState().createAutoCreation('新系列',2);
    }""")
    page.wait_for_function("jobs.length===2")
    assert page.evaluate("""payloads.every(({body})=>{
      const input=JSON.parse((body.messages.length>=3 ? body.messages[1] : body.messages.at(-1)).content);
      return body.messages[0].content.includes('## 画面构思') && input.方言==='tag_based'
        && input.提示词规则==='fixture-dialect' && input.支持负面词;
    })""")
    assert page.evaluate("""payloads.length===2 && payloads.every(p=>JSON.stringify(p).includes('轮廓光') && JSON.stringify(p).includes('蓝紫调的散射光'))
      && JSON.parse(payloads[0].body.messages.at(-1).content).创作方向.startsWith('探索变化')
      && !JSON.stringify(payloads).includes('oldSubject')
      && JSON.parse(payloads.at(-1).body.messages.at(-1).content).同底模高分搭配[0].loras[1].weight===1.2""")
    page.evaluate("store.getState().openSettingsAt('memory')")
    page.get_by_role('button',name='编辑档案').click()
    page.get_by_role('button',name='清空内容').click()
    page.get_by_role('button',name='确认清空').click()
    page.evaluate("""() => {
      store.getState().rateShot('rated',undefined);
      store.getState().handleComfyCompleted({shot_id:jobs[1].shot_id,prompt_id:'fake2',image_url:'/atelier-cover.webp',
        folder_type:'output',filename:'2.png',subfolder:'',duration_sec:1});
    }""")
    page.wait_for_function("jobs.length===3")
    assert page.evaluate("""!JSON.stringify(payloads.at(-1)).includes('[个人审美建议]') && !('个人审美建议' in JSON.parse(payloads.at(-1).body.messages.at(-1).content)) &&
      !JSON.parse(payloads.at(-1).body.messages.at(-1).content).同底模高分搭配.length""")
    page.evaluate("store.getState().stopAutoCreation(store.getState().autoCreationRuns.at(-1).id)")
    assert page.evaluate("!externalSearches.length"), page.evaluate("externalSearches")
    print("PASS chat, daily and automatic creation do not query Exa or Civitai")
    print("PASS daily and new automatic tasks use long-term preferences, rescoring updates the next plan")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(7000)
        verify(page)
        browser.close()
