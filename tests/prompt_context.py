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
      const inspect=tools.find(t=>t.tool.name==='inspect_workflow').tool;
      for (const args of [{view:'fields'},{workflowId,view:'fields'},{workflowId,view:'topology',source:'saved'}]) {
        const result=await inspect.execute('test',args);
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
    print("PASS inspect_workflow field/topology views, stable system/tools/history, dynamic skills and workflow at end")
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
      const {aestheticAdvice, computeTasteFeatureStats, aestheticTasteSignals}=await import('/src/lib/aestheticMemory.ts');
      const {extractAllVocabFeatures}=await import('/src/lib/tasteVocab.ts');
      const {conversationHistory}=await import('/src/lib/conversationHistory.ts');
      const transcript=[
        {role:'toolResult',toolName:'list_resources',content:[{type:'text',text:'{"kept_runs":"old-ratings"}'}]},
        {role:'toolResult',toolName:'find_images',content:[{type:'text',text:'[{"artifactId":"old-image","attached":true,"imageNumber":1,"selected":true,"nextOffset":12,"rating":1,"issues":["old-ratings"]}]'}]},
      ];
      const replay=conversationHistory([{role:'assistant',id:'past',agentRun:{transcript}}],'model');
      const imageList=replay.history[0].messages[1].content[0].text;
      if(JSON.stringify(replay).includes('old-ratings') || imageList!=='[{"artifactId":"old-image"}]') throw Error('stale feedback in transcript');
      const sample={rating:4,imageRequest:{prompt:'非对称构图，没有逆光，去掉柔光，no_rim_light，非常细腻线条'}};
      if(aestheticAdvice([sample]).length !== 0) throw Error('cold start emitted premature advice');
      const sampleFeats=extractAllVocabFeatures(sample.imageRequest.prompt).map(f=>f.zh);
      if(!sampleFeats.includes('线稿感') || sampleFeats.some(t=>/逆光|柔光|对称构图/.test(t))) throw Error(sampleFeats.join(','));
      const lightingFeats=extractAllVocabFeatures('eye-level, dutch angle, hard lighting, silhouettes').map(f=>f.zh);
      if(!['平视','倾斜构图','硬光/烈日','剪影'].every(t=>lightingFeats.includes(t))) throw Error(lightingFeats.join(','));
      const {creativeMemoryInstructions,BLANK_SLATE_EXCLUDED}=await import('/src/lib/creativeMemory.ts');
      const {preferredStyleMixes,loraFeedback}=await import('/src/lib/loraEvidence.ts');
      const s=store.getState();
      const recipe={checkpoint:'anima.safetensors',positive:'oldSubject, castle, (low_angle:1.2), rim lighting, film grain, 暖色调, without backlighting',
        style:'watercolor, watercolor',negative:'pixel art',injectedTriggers:['oldSubject'],
        loras:['rin','wash','sun'].map((name,i)=>({filename:name+'.safetensors',category:['character','style','lighting'][i],enabled:true,weight:[1,.8,1.2][i]}))};
      const warmPos = Array.from({length: 12}, (_, i) => ({
        id:'wp_'+i, sessionId:'s', rating:5, status:'kept', width:512, height:768, round:i, durationSec:1, title:'', modelShort:'Anima', recipe,
      }));
      const warmBase = Array.from({length: 20}, (_, i) => ({
        id:'wb_'+i, sessionId:'s', rating:3, status:'neutral', width:512, height:768, round:20+i, durationSec:1, title:'', modelShort:'Anima',
        recipe:{...recipe, style:'', positive:'eye level, cool tones'},
      }));
      const warmAdv = aestheticAdvice([...warmPos, ...warmBase]).join(' ');
      if(!['仰视/仰拍','逆光/轮廓光','暖色调','水彩','胶片颗粒'].every(t=>warmAdv.includes(t))
        || !warmAdv.includes('偏好') || !warmAdv.includes('平视') || !warmAdv.includes('易平庸/少用')
        || /像素画|oldSubject|castle/.test(warmAdv)) throw Error('warm EB-Lift mismatch: ' + warmAdv);
      window.old={id:'rated',sessionId:'other',rating:5,status:'neutral',output:{filename:'old.png',subfolder:''},
        imageUrl:'/atelier-cover.webp',width:512,height:768,round:1,durationSec:1,title:'旧图',modelShort:'Anima',comfyEndpoint:s.comfyEndpoint,recipe};
      const low={...old,id:'low',rating:1,issues:['局部瑕疵']};
      store.setState({shots:[old,low],messages:[],excludedContext:[],autoLoras:true,removedLoras:[],selectedLoras:[]});
      window.advice=()=>aestheticAdvice(store.getState().shots).join(' ');
      window.stats=()=>computeTasteFeatureStats(store.getState().shots).stats;
      window.signals=()=>aestheticTasteSignals(store.getState().shots);
      window.memory=(excluded=[])=>creativeMemoryInstructions(store.getState(),null,excluded).join(' ');
      window.blank=BLANK_SLATE_EXCLUDED;
      window.mixes=(overrides={})=>preferredStyleMixes(loraFeedback({...store.getState(),...overrides}),s.comfyEndpoint,'checkpoint::anima.safetensors',recipe.loras);
      window.extra={...old,id:'extra',rating:4,recipe:{...recipe,loras:recipe.loras.map(item=>({...item,weight:.5}))}};
      mode='chat'; payloads.length=0;
      await store.getState().sendChatPrompt('帮我设计一张新图');
    }""")
    assert page.evaluate("""advice()===''
      && ['仰视/仰拍','逆光/轮廓光','暖色调','水彩','胶片颗粒'].every(t=>stats().some(st=>st.zh===t && st.kPos>0))
      && !stats().some(st=>/像素画|oldSubject|castle/.test(st.zh))
      && !memory(['preferences']).includes('个人审美建议') && !memory(blank).includes('个人审美建议')
      && !memory(['history']).includes('个人审美建议')
      && memory(['history']).length > 0
      && !JSON.stringify(payloads.at(-1)).includes('oldSubject')
      && mixes().length===1 && mixes()[0].count===1 && mixes()[0].loras.length===2
      && mixes({shots:[old,extra]}).length===2 && mixes({excludedContext:['loras']}).length===0
      && mixes({excludedContext:['preferences']}).length===0""")
    page.evaluate("store.getState().openLightbox('low')")
    dialog = page.get_by_role("dialog", name="成图详情灯箱")
    issues = dialog.get_by_role('group', name='不满意的地方')
    issues.get_by_role('button', name='局部瑕疵').click()
    issues.get_by_role('button', name='光影').click()
    assert page.evaluate("advice()==='' && stats().some(st=>st.key==='light_type' && st.value==='backlight_rim' && st.kBase>0) && !mixes().length")
    dialog.get_by_role("button", name="4 分", exact=True).click()
    dialog.get_by_role("group", name="喜欢的地方").get_by_role("button", name="构图").click()
    assert page.evaluate("!store.getState().shots[1].issues && stats().find(st=>st.key==='camera_angle' && st.value==='low').kPos > 2")
    dialog.get_by_role("button", name="4 分", exact=True).click()
    assert page.evaluate("!store.getState().shots[1].likedAs")
    page.evaluate("store.getState().closeLightbox(); store.getState().openSettingsAt('memory')")
    page.get_by_role('region',name='个人审美建议').wait_for()
    page.get_by_role('heading',name='审美基因卡').wait_for()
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
        ...Array.from({length: 20}, (_, i) => ({
          ...base, id:'base_'+i, rating:3, status:'neutral',
          recipe:{...base.recipe, style:'', positive:'cool tones'},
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
    assert page.evaluate("""payloads.length===2 && payloads.every(p=>JSON.stringify(p).includes('蓝紫调的散射光'))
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

    # Test #11a: 5-star weighting, 5-star LoRA ranking, preferred aspect, sample priority, and batch planning.
    assert page.evaluate("""async () => {
      const {
        aestheticAdvice, aestheticTasteSignals, selectVisualProfileSamples, planFiveStarLearningBatches,
      } = await import('/src/lib/aestheticMemory.ts');
      const base = beforePicking[0];
      const mkShot = (id, patch) => ({
        ...base, id, status: 'neutral', sessionId: patch.sessionId || 's_'+id,
        width: patch.width || 1920, height: patch.height || 1080, round: patch.round || 1,
        recipe: {
          ...base.recipe,
          positive: patch.positive || '',
          loras: patch.lora ? [{ filename: patch.lora, category: 'style', enabled: true, weight: 0.7 }] : [],
        },
        ...patch,
      });
      // 3 five-star portrait shots vs 4 four-star landscape shots -> preferredAspect follows 5-star portrait!
      // lora_five has 2 five-star (avg 5.0); lora_four has 3 four-star (avg 4.0) -> lora_five ranks first!
      const setShots = [
        mkShot('f1', { rating: 5, width: 832, height: 1216, round: 10, positive: 'impasto', lora: 'lora_five.safetensors' }),
        mkShot('f2', { rating: 5, width: 832, height: 1216, round: 11, positive: 'impasto', lora: 'lora_five.safetensors' }),
        mkShot('f3', { rating: 5, width: 832, height: 1216, round: 12, positive: 'impasto' }),
        mkShot('f4', { rating: 5, width: 1920, height: 1080, round: 13 }),
        mkShot('f5', { rating: 5, width: 1920, height: 1080, round: 14 }),
        mkShot('f6', { rating: 5, width: 1920, height: 1080, round: 15 }),
        mkShot('f7', { rating: 5, width: 1920, height: 1080, round: 16 }),
        mkShot('f8', { rating: 5, width: 1920, height: 1080, round: 17 }),
        mkShot('g1', { rating: 4, width: 1920, height: 1080, round: 1, positive: 'cel shading', lora: 'lora_four.safetensors' }),
        mkShot('g2', { rating: 4, width: 1920, height: 1080, round: 2, positive: 'cel shading', lora: 'lora_four.safetensors' }),
        mkShot('g3', { rating: 4, width: 1920, height: 1080, round: 3, positive: 'cel shading', lora: 'lora_four.safetensors' }),
        mkShot('g4', { rating: 4, width: 1920, height: 1080, round: 4, positive: 'cel shading' }),
        mkShot('n1', { rating: 1, width: 1920, height: 1080, round: 20, issues: ['画风'], positive: 'sketch' }),
        mkShot('n2', { rating: 2, width: 832, height: 1216, round: 21, issues: ['光影'], positive: 'sketch' }),
        mkShot('n3', { rating: 2, width: 1024, height: 1024, round: 22, issues: ['构图'], positive: 'sketch' }),
      ];
      // Make 5-star majority portrait (5 portrait vs 3 landscape) while adding enough 4-star landscape to test aspect rule.
      const aspectTest = [
        mkShot('a1', { rating: 5, width: 832, height: 1216, positive: 'impasto', lora: 'lora_five.safetensors' }),
        mkShot('a2', { rating: 5, width: 832, height: 1216, positive: 'impasto', lora: 'lora_five.safetensors' }),
        mkShot('a3', { rating: 5, width: 832, height: 1216, positive: 'impasto' }),
        mkShot('a4', { rating: 4, width: 1920, height: 1080, positive: 'cel shading', lora: 'lora_four.safetensors' }),
        mkShot('a5', { rating: 4, width: 1920, height: 1080, positive: 'cel shading', lora: 'lora_four.safetensors' }),
        mkShot('a6', { rating: 4, width: 1920, height: 1080, positive: 'cel shading', lora: 'lora_four.safetensors' }),
        mkShot('a7', { rating: 4, width: 1920, height: 1080, positive: 'cel shading' }),
      ];
      const sig = aestheticTasteSignals(aspectTest);
      const adv = aestheticAdvice(aspectTest).join(' ');
      const picked = selectVisualProfileSamples(setShots, 8);
      const batches = planFiveStarLearningBatches(setShots, 6);
      const thick = sig.featureStats.find(s => s.key === 'render' && s.value === 'thick_paint');
      const cel = sig.featureStats.find(s => s.key === 'render' && s.value === 'cel');
      return sig.fiveStarCount === 3
        && sig.fiveStarLiveCount === 3
        && sig.preferredAspect?.label === '竖屏'
        && sig.topStyleLoras[0]?.name === 'lora_five'
        && sig.topStyleLoras[0]?.fiveStarCount === 2
        && thick && cel && thick.kPos > cel.kPos
        && picked.length === 8
        && picked.filter(s => s.rating === 5).length === 6
        && picked.filter(s => s.rating <= 2).length === 2
        && batches.length === 2
        && batches[0].filter(s => s.rating === 5).length === 6
        && batches[0].filter(s => s.rating <= 2).length === 2
        && batches[1].length === 2
        && batches[1].every(s => s.rating === 5);
    }""")
    print("PASS #11a 5-star weighting, LoRA/aspect priority, contrast sampling, and batch planning")

    # Test #11b: cross-session five_star / gallery queries, archived tasteMemories, view cap (8), and opt-out.
    assert page.evaluate("""async () => {
      const { createComfyCapability } = await import('/src/stores/comfyCapability.ts');
      const { resolveMentions } = await import('/src/lib/mentions.ts');
      const curSid = store.getState().activeSessionId;
      const base = beforePicking[0];
      const crossShots = Array.from({ length: 9 }, (_, i) => ({
        ...base, id: 'star_' + i, sessionId: 'other_sess', title: '五星图' + i,
        rating: 5, status: 'kept', round: 10 + i, likedAs: ['光影'],
        output: { filename: 'star_' + i + '.png', subfolder: '' },
        recipe: { ...base.recipe, positive: 'golden hour ' + i },
      }));
      const lowShot = {
        ...base, id: 'low_cross', sessionId: 'other_sess', title: '三星对照',
        rating: 3, status: 'neutral', round: 5,
        output: { filename: 'low_cross.png', subfolder: '' },
        recipe: { ...base.recipe, positive: 'flat light' },
      };
      const droppedFive = {
        ...base, id: 'drop_five', sessionId: 'other_sess', title: '弃用五星',
        rating: 5, status: 'dropped', round: 30,
        output: { filename: 'drop_five.png', subfolder: '' },
        recipe: { ...base.recipe, positive: 'ignored' },
      };
      const archived = [{
        id: 'arch_star', recordedAt: '2026-12-27T00:00:00Z', status: 'kept', rating: 5,
        likedAs: ['画风'], width: 1024, height: 1024, checkpoint: 'krea2.safetensors',
        positiveSnippet: 'archived masterpiece', loras: [{ filename: 'arch_style.safetensors', weight: 0.6, category: 'style', enabled: true }],
      }];
      store.setState({
        sessions: [...store.getState().sessions.filter(s => s.id === curSid), { id: 'other_sess', projectId: 'default', title: '历史会话甲', updatedLabel: '昨天' }],
        shots: [...crossShots, lowShot, droppedFive],
        tasteMemories: archived,
        excludedContext: [],
        comfyEndpoint: 'http://127.0.0.1:8188',
      });
      const makeTools = () => createComfyCapability({
        state: store.getState(), get: store.getState, set: store.setState, sessionId: curSid,
        activeProjectId: 'default', promptBody: '学习五星', mentions: resolveMentions('学习五星', []), updateMessage: () => {},
      }).agentTools(null).tools;
      const tools = makeTools();
      const call = (list, name, args) => list.find(t => t.tool.name === name).tool.execute('t', args);

      const fiveList = JSON.parse((await call(tools, 'find_images', { scope: 'five_star' })).content[0].text);
      const lowList = JSON.parse((await call(tools, 'find_images', { scope: 'gallery', maxRating: 3 })).content[0].text);
      const archRecipe = JSON.parse((await call(tools, 'read_image', { id: 'arch_star', includePixels: false })).content[0].text);
      const archView = (await call(tools, 'read_image', { id: 'arch_star', includePixels: true })).content[0].text;
      let viewed = 0;
      for (let i = 0; i < 8; i++) {
        const res = await call(tools, 'read_image', { id: 'star_' + i, includePixels: true });
        if (res.content.some(p => p.type === 'image')) viewed += 1;
      }
      const ninth = (await call(tools, 'read_image', { id: 'star_8', includePixels: true })).content[0].text;

      // Opt-out checks
      store.setState({ excludedContext: ['preferences'] });
      const noPrefTools = makeTools();
      store.setState({ excludedContext: ['outputs'] });
      const noOutTools = makeTools();
      store.setState({ excludedContext: ['history', 'preferences'] });
      const blankTools = makeTools();
      store.setState({ excludedContext: [] });

      const reasonOf = (list, name) => {
        const entry = list.find(t => t.tool.name === name);
        if (!entry) return 'missing';
        const value = typeof entry.disabledReason === 'function' ? entry.disabledReason(undefined) : entry.disabledReason;
        return value ?? null;
      };
      let noOutBlocked = '';
      try {
        await call(noOutTools, 'read_image', { id: 'star_0', includePixels: true });
      } catch (error) {
        noOutBlocked = String(error.message ?? error);
      }

      return fiveList.length === 10
        && fiveList[0].total === 10
        && fiveList.every(x => x.artifactId !== 'drop_five')
        && fiveList.some(x => x.artifactId === 'arch_star' && x.hasImage === false && x.archived === true)
        && fiveList.some(x => x.artifactId === 'star_0' && x.sessionTitle === '历史会话甲' && x.hasImage === true)
        && lowList.length === 1 && lowList[0].artifactId === 'low_cross'
        && archRecipe.archived === true && archRecipe.positive === 'archived masterpiece'
        && archView.includes('read_image(includePixels=false)')
        && viewed === 8 && ninth.includes('单轮看图上限')
        && Boolean(reasonOf(noPrefTools, 'save_visual_profile'))
        && noOutBlocked.includes('本轮已停用成图查看')
        && Boolean(reasonOf(blankTools, 'find_images')) && Boolean(reasonOf(blankTools, 'save_visual_profile'));
    }""")
    print("PASS #11b cross-session 5-star/contrast tools, archived taste lookup, 8-image cap, and privacy opt-outs")

    # Test #11c: save_visual_profile approval dialog renders readable multi-line Chinese text and persists.
    page.evaluate("""async () => {
      const { approveAgentAction } = await import('/src/lib/agentPermissions.ts');
      const { createComfyCapability } = await import('/src/stores/comfyCapability.ts');
      const { resolveMentions } = await import('/src/lib/mentions.ts');
      const curSid = store.getState().activeSessionId;
      const cap = createComfyCapability({
        state: store.getState(), get: store.getState, set: store.setState, sessionId: curSid,
        activeProjectId: 'default', promptBody: '保存审美档案', mentions: resolveMentions('保存审美档案', []), updateMessage: () => {},
      }).agentTools(null).tools;
      const entry = cap.find(t => t.tool.name === 'save_visual_profile');
      const args = { mode: 'merge', summary: '汇总五星标杆', profile: '- 画风质感\\n偏爱细腻半厚涂与克制轮廓光。' };
      window.profileSavePromise = approveAgentAction('ask', {
        label: entry.tool.label, scope: entry.scope, session: '测试会话', requiresApproval: entry.requiresApproval,
        parameters: entry.approvalParameters(args),
      }).then(async (ok) => {
        if (ok) await entry.tool.execute('save', args);
        return ok;
      });
    }""")
    approval_dialog = page.get_by_role('dialog', name='更新个人审美档案')
    approval_dialog.wait_for()
    pre_text = approval_dialog.locator('pre').inner_text()
    assert '更新方式：整体替换原视觉审美档案' in pre_text and '偏爱细腻半厚涂' in pre_text and '\\n' not in pre_text, pre_text
    approval_dialog.get_by_role('button', name='仅允许这次', exact=True).click()
    assert page.evaluate("window.profileSavePromise") is True
    assert page.evaluate("store.getState().visualProfile.includes('偏爱细腻半厚涂')")
    print("PASS #11c save_visual_profile approval renders readable text and updates profile")

    # Test #11d: VisualProfile "学习全部 5★ 图（8 张）" runs 2 sequential batches with merge on batch 2.
    page.evaluate("""() => {
      mode = 'vision';
      window.batchCalls = [];
      const baseInvoke = __TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'fetch_llm_completion') {
          batchCalls.push(args.request.body);
          const idx = batchCalls.length;
          const text = idx === 1 ? '第一批五星总结：逆光剪影。' : '全量五星总结：逆光剪影与厚涂质感。';
          const chunk = {id:'b'+idx,object:'chat.completion.chunk',created:1,model:args.request.body.model,
            choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'t'+idx,type:'function',
              function:{name:'visual_taste',arguments:JSON.stringify({profile:text})}}]},finish_reason:'tool_calls'}]};
          args.channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          args.channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\\n\\ndata: [DONE]\\n\\n')});
          args.channel.onmessage({type:'done'});
          return;
        }
        return baseInvoke(cmd, args);
      };
      const base = beforePicking[0];
      store.setState({
        visualProfile: undefined,
        shots: Array.from({ length: 8 }, (_, i) => ({
          ...base, id: 'five_' + i, sessionId: 's_' + i, title: '五星' + i,
          rating: 5, status: 'kept', round: 1 + i, likedAs: ['光影'],
          output: { filename: 'five_' + i + '.png', subfolder: '' },
        })),
      });
      store.getState().openSettingsAt('memory');
    }""")
    page.get_by_role('button', name='从评分图分析').click()
    batch_dialog = page.get_by_role('dialog', name='选择评分图（正反对比）')
    batch_dialog.get_by_role('button', name='学习全部 5★ 图（8 张）').click()
    review_area = page.get_by_label('审美档案内容')
    review_area.wait_for()
    assert review_area.input_value() == '全量五星总结：逆光剪影与厚涂质感。'
    assert page.evaluate("""() => batchCalls.length === 2
      && JSON.stringify(batchCalls[0]).includes('第 1/2 批')
      && JSON.stringify(batchCalls[1]).includes('第 2/2 批')
      && JSON.stringify(batchCalls[1]).includes('第一批五星总结：逆光剪影。')""")
    page.get_by_role('button', name='保存档案').click()
    assert page.evaluate("store.getState().visualProfile === '全量五星总结：逆光剪影与厚涂质感。'")
    print("PASS #11d full 5-star multi-batch UI merges batch 1 into batch 2 and saves profile")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(7000)
        verify(page)
        browser.close()
