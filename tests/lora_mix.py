"""Offline agent, composer and ComfyUI request regression. Pass the Vite URL as argv[1]."""
import os
import sys
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

RESIDENT_TOOLS = ['list_resources', 'inspect_workflow', 'find_images', 'read_image', 'draw',
                  'revise_image_prompt', 'adjust_lora_weights', 'open_inpaint', 'creation_plan',
                  'save_visual_profile', 'load_toolkit']
WORKFLOW_KIT_TOOLS = ['query_comfy_nodes', 'read_workflow_json', 'diagnose_workflow', 'save_workflow']
READ_ONLY_BLOCKED = ('draw', 'revise_image_prompt', 'adjust_lora_weights', 'open_inpaint',
                     'creation_plan', 'save_visual_profile')


def exercise_templates(page, button):
    page.evaluate("""() => {
      const ipc = window.__TAURI_INTERNALS__, invoke = ipc.invoke;
      const env = store.getState().comfyEnv;
      Object.assign(env, {samplers:['euler'], schedulers:['simple'], upscale_models:['4x-AnimeSharp.pth']});
      window.templates = [];
      ipc.invoke = async (cmd,args) => {
        if (cmd==='inspect_workflow_topology') return {baseModels:[],encodersAndVaes:[],stages:[],loras:[],promptSlots:[],capabilities:[],title:'Anima'};
        if (cmd==='save_custom_workflow') {
          const item = {...args.input,id:'custom:copy',bindings:{positive:{},seed:{},width:{},height:{}}};
          templates.push(item);
          return item;
        }
        if (cmd==='list_custom_workflows') return templates;
        const result = await invoke(cmd,args);
        if (cmd==='prepare_custom_workflow' && args.id==='custom:copy') {
          result.template = templates[0].template;
          result.canEditLoras = true;
          result.customWorkflow.bindings = templates[0].bindings;
        }
        if (cmd==='queue_txt2img') result.custom_workflow = args.request.custom_workflow;
        return result;
      };
    }""")
    button("组合工作流").click()
    page.get_by_role("checkbox", name="二次采样").check()
    page.get_by_label("二采底模").select_option(index=1)
    page.get_by_label("添加二采 LoRA").select_option("wash.safetensors")
    page.get_by_label("添加二采 LoRA").select_option("sun.safetensors")
    page.get_by_text("采样参数", exact=True).click()
    page.get_by_label("二采步数").fill("11")
    page.get_by_role("checkbox", name="放大", exact=True).check()
    page.get_by_label("放大模型").select_option("4x-AnimeSharp.pth")
    button("调换顺序").click()
    if os.getenv("EKAKI_SCREEN"):
        page.screenshot(path=os.getenv("EKAKI_SCREEN") + "-composition.png")
    button("应用组合").click()
    page.evaluate("async () => await store.getState().sendChatPrompt('teapot', {direct:true})")
    plan = page.evaluate("jobs.at(-1).composition")
    assert plan["second"]["steps"] == 11 and len(plan["second"]["loras"]) == 2
    assert plan["upscaleLast"] and plan["upscale"]["model"] == "4x-AnimeSharp.pth"
    page.evaluate("""() => {
      store.getState().handleComfyCompleted({shot_id:jobs.at(-1).shot_id,prompt_id:'fake1',image_url:'/atelier-cover.webp',
          folder_type:'output', filename:'done.png', subfolder:'', duration_sec:1.2});
      store.getState().setComposition(null);
    }""")
    button("另存为模板").first.click()
    page.get_by_label("模板名称").fill("我的精修模板")
    button("保存模板").click()
    menu = page.get_by_label("本机工作流", exact=True)
    page.get_by_label("画幅尺寸", exact=True).select_option("1024×1024")
    menu.select_option("custom:copy")
    expect(button("组合工作流")).to_contain_text("二采 → 放大")
    assert page.evaluate("jobs.length===1 && !templates[0].positive && templates[0].workflowJson.includes('task')")
    page.evaluate("async () => await store.getState().sendChatPrompt('mountain', {direct:true})")
    assert page.evaluate("jobs.at(-1).composition") == plan
    assert page.evaluate("jobs.length===2 && jobs.at(-1).positive==='mountain' && Number(jobs.at(-1).seed)>0")
    assert page.evaluate("jobs.at(-1).loras[0].weight===0.35 && !store.getState().projects[0].pinnedContext.dimensions")
    button("组合工作流").click()
    button("仅用原工作流").click()
    page.evaluate("async () => await store.getState().sendChatPrompt('forest', {direct:true})")
    assert page.evaluate("!jobs.at(-1).composition && templates[0].template.composition.upscaleLast")
    menu.select_option('内置：Anima')
    expect(button("组合工作流")).to_have_text("组合")
    page.evaluate("""() => {
      jobs.length=0;
      store.setState({shots:[],messages:[],pipelineMode:undefined,heroShotId:null});
    }""")
    print("PASS ordered composition, independent LoRAs, save actual result, apply template to new prompt")


def install_fixture(page):
    page.goto(sys.argv[1], wait_until="networkidle", timeout=25000)
    page.evaluate(r"""async () => {
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      window.store = (await import(url)).useStudioStore;
      const model = 'anima.safetensors';
      const model_id = 'checkpoint::' + model;
      const groups = {character:[], style:[], lighting:[], other:[]};
      window.picks = ['rin','wash','sun'].map((name,i) => {
        const category = Object.keys(groups)[i];
        const filename = name+'.safetensors';
        groups[category].push({filename,category,detected_trigger_words:'tr_'+name,detected_effect:'文件描述'+name,
          profile:{trigger_words:'',effect:'',model_notes:'',aliases:'',source_detail:'',recommended_weights:{[model_id]:0.8}}});
        return {filename, weight:[0.2,0.55,0.4][i], reason:['角色特征','轻铺水彩','补足逆光'][i]};
      });
      const env = {checkpoints:[model],diffusion_models:[],loras:picks.map(p=>p.filename),text_encoders:[],vaes:[]};
      const workflow = {checkpoint:model, model_kind:'checkpoint', width:832,height:1216,steps:25,cfg:5,
        lora_name:picks[0].filename,lora_weight:0.7, assets:{text_encoders:[],vaes:[],additional_loras:[]},
        sampler:'euler',scheduler:'normal',supports_negative:true,workflow_json:'{}'};
      const config = {base_url:'https://example.invalid/v1',model:'fixture',api:'openai-completions',context_window:32768,max_output_tokens:2048};
      window.jobs = [];
      window.calls = [];
      window.turnStep = 0;
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd,args) => {
          if (cmd === 'list_llm_services') return {services:[],active_id:null};
          if (cmd === 'get_llm_settings') return args.role === 'planner' ? {id:'demo',name:'Demo',config} : null;
          if (cmd === 'resolve_card_lora') {
            const binding=args.bindings[0];
            return args.available.includes(binding.filename)?{filename:binding.filename,weight:binding.default_weight}:null;
          }
          if (cmd === 'list_comfy_loras') return {model_id,groups,pending:[],other_models:[]};
          if (cmd === 'list_comfy_workflows') return ['内置：Anima'];
          if (cmd === 'read_comfy_workflow' || cmd === 'sync_latest_comfy_workflow') return workflow;
          if (cmd === 'inspect_comfy_environment') return window.noModels ? {...env,checkpoints:[]} : env;
          if (cmd === 'list_avoid_rules') return [{project_id:null,text:'watermark'}];
          if (cmd === 'compile_model_recipe') return {profile:{id:'anima',compiler_rules:'fixture-dialect',recommended_params:{steps:35},display_name:'Anima',prompt_style:'tag_based',supports_negative:true},
              prompt:{positive:"quality, "+args.request.positive,negative:args.request.negative}};
          if (cmd === 'prepare_custom_workflow') {
            const editable = args.id === 'custom:editable';
            const bindings = {positive:{},negative:{},...(editable ? {character:{},width:{},height:{},steps:{},cfg:{}} : {})};
            return {checkpoint:model,modelKind:'checkpoint',workflowName:args.id,workflowJson:'{}',sourceRevision:'r1',
              canEditLoras:editable,canChangePipeline:editable,pipelineMode:args.pipelineMode || 'single_pass',
              positive:'original',negative:'',width:768,height:1024,steps:19,cfg:3, ...args.changes,
            customWorkflow:{outputId:'9',bindings},sampler:'euler',dialect:'natural_language',supportsNegative:true,
              loras:args.loras || [{filename:'rin.safetensors',category:'character',enabled:true,weight:0.35}]};
          }
          if (cmd === 'queue_txt2img') {
            if (window.rejectAfter === jobs.length) throw new Error('测试队列拒绝');
            jobs.push(args.request);
            return {prompt_id:'fake'+jobs.length,workflow_json:JSON.stringify({task:jobs.length})};
          }
          if (cmd !== 'fetch_llm_completion') return [];
          const {request,channel} = args;
          calls.push(request.body);
          const step = window.viewId ? (turnStep++ === 0 ? 1 : 2) : window.noPlan ? 2 : window.adjust || window.revise ? (turnStep++ % 2 === 0 ? 1 : 2) : turnStep++ % 3;
          const proposal = !window.viewId && !window.skipCustomLookup && !window.revise && !window.adjust && step !== 0;
          const name = window.viewId ? 'read_image' : window.skipCustomLookup ? 'draw' : window.revise ? 'revise_image_prompt' : window.adjust ? 'adjust_lora_weights' : step === 0 ? 'list_resources' : 'draw';
          const params = window.viewId ? {id:window.viewId,includePixels:true} : window.skipCustomLookup ? {variants:[{title:'日落直出',positive:'sunset',loras:[]}]} : window.revise ? {artifactId:savedId,find:'ocean',text:'coast at sunset'} : window.adjust ? {changes:[{filename:picks[0].filename,weight:0.95}]} : step === 0 ? {kind:'loras'} : {variants:[{title:'金色海岸',rationale:'角色与水彩',positive:window.scene || 'ocean',character:'old character',loras:picks.map(p=>({id:p.filename,weight:p.weight,reason:p.reason})),steps:32,cfg:4}]};
          if (window.skipCustomLookup) window.noPlan=true;
          if (step===0 && window.explicitModel) params.modelId=model_id;
          if (proposal) {
            const settings = window.modelSettings || {};
            params.variants[0].style = 'soft highlights';
            for (const key of ['width','height','steps','cfg','seed','batchCount']) if (settings[key] !== undefined) params.variants[0][key] = settings[key];
            if (window.styleVariants) {
              params.variants = Array.from({length:styleVariants}, (_,i) =>
                ({title:'画风'+i,rationale:'线条与光色'+i,positive:'lighthouse '+i,loras:[],steps:32,cfg:4}));
            }
          }
          const cut = step === 1 && window.cuts > 0;
          if (cut) { window.cuts--; turnStep--; }
          const delta = step === 2 ? {role:'assistant',content:'配方已就绪'} :
            {role:'assistant',tool_calls:[{index:0,id:'tool'+turnStep,type:'function',function:{name,arguments:JSON.stringify(params)}}]};
          const chunk = {id:'response',object:'chat.completion.chunk',created:1,model:'fixture',
            choices:[{index:0,delta,finish_reason:cut?'length':step===2?'stop':'tool_calls'}]};
          channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')});
          channel.onmessage({type:'done'});
        }
      };
      store.setState({characters:[{id:'rin',kind:'character',name:'凛月',appearanceTags:['blue eyes'],triggerWord:'rin',negativeAvoid:['red eyes']}],comfyConnected:true,comfyEnv:env,selectedComfyWorkflow:'内置：Anima',agentPermissionMode:'full'});
    }""")
def verify_truncation(page):
    install_fixture(page)
    for cuts in [1, 3]:
        page.evaluate('''async cuts => {
          window.cuts=cuts; turnStep=0; calls.length=0;
          await store.getState().sendChatPrompt('设计一版海岸插画', {intent:'plan'});
        }''', cuts)
        message = page.evaluate("store.getState().messages.at(-1)")
        assert page.evaluate("jobs.length===0 && calls.length===4"), page.evaluate("calls.length")
        if cuts == 1:
            assert len(message['proposals'])==1 and not message.get('isError'), message
            assert 'was not executed' not in str(message)
        else:
            assert message.get('isError') and '最大输出' in message['content'] and not message.get('proposals'), message
    print("PASS truncated proposals recover once, stop after two retries, never enqueue partial calls")


def verify(page):
    install_fixture(page)
    button = lambda name: page.get_by_role("button", name=name, exact=True)
    exercise_templates(page, button)
    def send(command):
        composer = page.get_by_label("Ekaki 对话输入框")
        composer.fill(f"{command} {composer.input_value()}")
        button("发送创作需求").click()

    def run(command):
        page.get_by_label("Ekaki 对话输入框").fill("@角色/凛月 画海边的凛月，温柔的水彩")
        send(command)
        page.wait_for_function("store.getState().messages.length && !store.getState().agentControllers.size")
        message = page.evaluate("store.getState().messages.at(-1)")
        assert not message.get("isError") and message.get("proposals"), message
        return message["proposals"][0]
    page.get_by_label("画幅尺寸", exact=True).select_option("1024×1024")
    page.get_by_role("switch", name="二采", exact=True).click()
    button("LoRA 组合").click()
    button("添加 LoRA").click()
    page.get_by_role("checkbox", name="rin.safetensors").check()
    page.get_by_role("checkbox", name="sun.safetensors").check()
    page.get_by_role("button", name="已选组合").click()
    button("移除 sun.safetensors").click()
    page.keyboard.press("Escape")
    plan = run("/plan")
    assert page.evaluate("jobs.length") == 0
    assert [(x["filename"], x["weight"]) for x in plan["loras"]] == [("rin.safetensors", .8), ("wash.safetensors", .55)], plan
    assert "tr_sun" not in plan["positive"] and "tr_rin" in plan["positive"]
    assert "old character, ocean, soft highlights" in plan["positive"]
    assert page.evaluate("store.getState().removedLoras.length") == 0
    button("LoRA 组合").click()
    button("固定 wash.safetensors").click()
    button("解锁 wash.safetensors").click()
    page.get_by_role("slider", name="wash.safetensors 权重").press("ArrowRight")
    expect(button("解锁 wash.safetensors")).to_be_visible()
    button("保存为新预设").click()
    page.get_by_label("新预设名称").fill("海边水彩")
    button("保存预设").click()
    button("清空组合").click()
    page.get_by_label("选择 LoRA 预设").select_option("")
    page.get_by_label("选择 LoRA 预设").select_option("海边水彩")
    expect(button("解锁 wash.safetensors")).to_be_visible()
    if os.getenv("EKAKI_SCREEN"):
        page.screenshot(path=os.getenv("EKAKI_SCREEN") + "-mix.png")
    page.keyboard.press("Escape")
    second = run("/gen")
    assert len(second["loras"]) == 3, second
    assert "red eyes" in second["negative"] and "blue eyes" in second["positive"]
    job = page.evaluate("jobs.at(-1)")
    assert (job["width"], job["height"], job["pipeline_mode"]) == (1024, 1024, "two_stage_hires"), job
    assert job["lora_weight"] == .8 and [l["weight"] for l in job["loras"]] == [.6, .4], job
    assert job["positive"] == second["positive"] and job["steps"] == 32 and job["cfg"] == 4
    assert job["positive"].count("quality") == 1 and "watermark" in second["negative"] == job["negative"]
    assert page.evaluate("store.getState().messages.at(-1).recipe.workflowJson") == '{"task":1}'
    assert second["loras"][-1]["reason"] == "补足逆光"
    assert page.evaluate("store.getState().messages.at(-1).toolSteps.at(-1).status") == "running"
    page.evaluate("""() => {
      store.getState().handleComfyError({shot_id:jobs[0].shot_id,
        error:{title:'模拟失败',detail:'采样出错',suggestion:'检查节点'}});
      window.adjust=true; turnStep=0;
    }""")
    for action, expected in [("拒绝", .8), ("仅允许这次", .95)]:
        page.get_by_label("Ekaki 对话输入框").fill("角色强度调到 0.95")
        button("发送创作需求").click()
        expect(page.get_by_role("dialog")).to_contain_text("调整已固定")
        button(action).click()
        page.wait_for_function("!store.getState().agentControllers.size")
        assert page.evaluate("store.getState().selectedLoras[0].weight") == expected
    assert page.evaluate("JSON.stringify(calls.at(-1)).includes('最近的生图任务失败')")
    assert page.evaluate("jobs.length") == 1
    page.evaluate("window.adjust=false; turnStep=0")
    button("LoRA 组合").click()
    page.get_by_role("switch", name="AI 自动补充").click()
    button("清空组合").click()
    page.keyboard.press("Escape")
    third = run("/gen")
    assert third["loras"] == []
    assert page.evaluate("jobs.at(-1).lora_weight===0 && !jobs.at(-1).loras.length")
    page.evaluate("window.noPlan=true; store.setState({removedLoras:['sun.safetensors']})")
    page.locator('input[accept="image/*"][multiple]').set_input_files("public/atelier-cover.webp")
    page.wait_for_function("store.getState().draftAttachments[0]?.dataBase64")
    page.get_by_label("参考用途：").select_option("character")
    send("/gen")
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("store.getState().messages.at(-2).content.includes('保留角色')")
    assert page.evaluate("jobs.length===2 && store.getState().messages.at(-1).isError")
    assert page.evaluate("store.getState().draftAttachments.length===0 && store.getState().removedLoras.length===1")
    page.evaluate("store.getState().restoreMessageToComposer(store.getState().messages.at(-1).id)")
    expect(page.get_by_label("参考用途：")).to_have_value("character")
    page.evaluate("""() => {
      window.noPlan=false; turnStep=0;
      store.setState({selectedComfyWorkflow:'custom:fixed',agentPermissionMode:'auto',autoLoras:true});
    }""")
    expect(page.get_by_role("switch", name="二采")).to_be_disabled()
    expect(page.get_by_label("画幅尺寸", exact=True)).to_be_disabled()
    page.get_by_label("Ekaki 对话输入框").fill("按参考图设计")
    send("/gen")
    expect(page.get_by_role("dialog")).to_contain_text("提交生图")
    button("拒绝").click()
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("jobs.length===2 && store.getState().draftAttachments.length===0")
    page.evaluate("store.setState({agentPermissionMode:'full'})")
    frozen = run("/gen")
    assert frozen["width"] == 768 and frozen["steps"] == 19 and frozen["pipelineMode"] == "single_pass"
    assert frozen["loras"][0]["weight"] == .35 and len(frozen["loras"]) == 1
    assert page.evaluate("jobs.length===3 && jobs.at(-1).loras===undefined")
    page.evaluate("store.setState({selectedComfyWorkflow:'custom:editable'})")
    expect(page.get_by_role("switch", name="二采")).to_be_enabled()
    page.get_by_label("画幅尺寸", exact=True).select_option("1216×704")
    custom = run("/gen")
    assert custom["character"] == "old character" and "old character" not in custom["positive"]
    assert "soft highlights" in custom["positive"]
    assert custom["width"] == 1216 and custom["steps"] == 32 and custom["pipelineMode"] == "two_stage_hires"
    assert page.evaluate("jobs.at(-1).loras.length===3 && jobs.at(-1).width===1216")
    page.evaluate("""() => {
      window.original = store.getState().activeSessionId;
      store.setState({selectedComfyWorkflow:'内置：Anima'});
    }""")
    page.get_by_label("生成数量", exact=True).select_option("2")
    before = page.evaluate("jobs.length")
    batch = run("/plan")
    assert batch["batchCount"] == 2 and page.evaluate("jobs.length") == before
    page.get_by_role("button", name="一键生图：金色海岸", exact=True).last.click()
    page.wait_for_function("n => jobs.length===n+2", arg=before)
    assert page.evaluate("jobs.at(-1).seed!==jobs.at(-2).seed")
    page.evaluate("store.getState().createProject('第二个项目')")
    assert page.evaluate("!store.getState().selectedLoras.length && store.getState().autoLoras")
    page.evaluate("store.getState().selectSession(original)")
    assert page.evaluate("store.getState().selectedLoras.length === 3")
    expect(page.get_by_label("画幅尺寸",exact=True)).to_have_value("1216×704")
    page.evaluate("""() => {
      const {shots, setLoraMix} = store.getState();
      window.originalMix = [{filename:'pinned-old.safetensors',weight:1.2,category:'style',enabled:true,locked:true}];
      setLoraMix(originalMix, false);
      const shot = {...shots[0], status:'neutral', output:{filename:'example.png',subfolder:''},
        imageUrl:'/atelier-cover.webp', recipe:{...shots[0].recipe,loras:shots[0].recipe.loras.slice(1).map(
          l => l.category==='lighting' ? {...l,weight:1.2} : l)}};
      window.savedId = shot.id;
      store.setState({shots:[shot,...shots.slice(1)]});
      store.getState().toggleKeepShot(savedId);
    }""")
    page.get_by_role("group", name="成图评分").first.get_by_role("button",name="5 分",exact=True).click()
    page.evaluate("""() => {
      const s=store.getState().shots.find(s=>s.id===savedId);
      const other={...s,id:'other-rated',status:'neutral',rating:1,
        recipe:{...s.recipe,loras:s.recipe.loras.map(l=>({...l,weight:0.1})).reverse().concat({filename:'off',enabled:false,weight:1})}};
      store.setState({shots:[...store.getState().shots,other,
        {...other,id:'uninstalled',recipe:{...other.recipe,loras:[{filename:'gone.safetensors',enabled:true,weight:1}]}},
        {...other,id:'different-pass',recipe:{...other.recipe,composition:{second:{model:'checkpoint::detail',loras:[]}}}},
        {...other,id:'elsewhere',comfyEndpoint:'http://localhost:5988'},
        {...other,id:'second-model',recipe:{...other.recipe,checkpoint:'elsewhere'}}]});
      store.getState().openLightbox(savedId);
    }""")
    expect(page.get_by_text("组合均分 3.0 · 2 张",exact=True)).to_be_visible()
    page.get_by_role("dialog", name="成图详情灯箱").get_by_role("button",name="4 分",exact=True).click()
    expect(page.get_by_text("组合均分 2.5 · 2 张",exact=True)).to_be_visible()
    page.evaluate("store.getState().closeLightbox()")
    likes = page.get_by_role("group", name="喜欢的地方").first
    for name in ("构图", "光影"):
        option = likes.get_by_role("button", name=name, exact=True)
        option.click()
        expect(option).to_have_attribute("aria-pressed", "true")
    if os.getenv("EKAKI_SCREEN"):
        page.screenshot(path=os.getenv("EKAKI_SCREEN") + "-likes.png")
    page.get_by_role("button", name="本轮上下文").click()
    button("全新创作").click()
    button("完成").click()
    page.evaluate("calls.length=0")
    fresh = run("/plan")
    assert [l["weight"] for l in fresh["loras"]] == [.2,.55,.4]
    assert fresh["width"] == 1216 and fresh["pipelineMode"] == "two_stage_hires"
    assert page.evaluate("!JSON.stringify(calls).includes('pinned-old') && !JSON.stringify(calls).includes(savedId) && !JSON.stringify(calls).includes('2.5')")
    assert page.evaluate("store.getState().selectedLoras === originalMix && !store.getState().autoLoras && !store.getState().freshMix")
    page.evaluate("store.getState().setLoraMix([],true); calls.length=0")
    before = page.evaluate("jobs.length")
    page.get_by_label("Ekaki 对话输入框").fill("先别生图，给我看一下方案")
    send("/gen")
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("jobs.length") == before
    assert page.evaluate("JSON.stringify(calls).includes(savedId) && JSON.stringify(calls).includes('liked_as')")
    assert page.evaluate("!JSON.stringify(calls).includes('gone.safetensors')")
    inventory = page.evaluate("""() => {
      const tool = calls.at(-1).messages.findLast(m => m.role==='tool' && m.content.includes('rated_mixes'));
      return JSON.parse(tool.content);
    }""")
    id_map = {item['id']: item['filename'] for entries in inventory['groups'].values() for item in entries}
    assert set(id_map.values()) == {'rin.safetensors', 'wash.safetensors', 'sun.safetensors'}, inventory['groups']
    assert all('kept_runs' not in item for entries in inventory['groups'].values() for item in entries)
    assert '.safetensors' not in str({k: inventory[k] for k in ('kept_runs', 'rated_mixes', 'preferred_style_mixes')})
    assert len(inventory['kept_runs']) == 1, inventory['kept_runs']
    kept = inventory['kept_runs'][0]
    assert kept['shot_id'] == page.evaluate("savedId") and kept['rating'] == 4 and len(kept['liked_as']) == 2
    assert [(id_map[l['id']], l['weight']) for l in kept['loras']] == [
        ('rin.safetensors', 0.2), ('wash.safetensors', 0.55), ('sun.safetensors', 1.2)
    ], kept
    mix = inventory['rated_mixes'][0]
    assert mix['average'] == 2.5 and mix['count'] == 2
    assert set(id_map[i] for i in mix['lora_ids']) == {'rin.safetensors', 'wash.safetensors', 'sun.safetensors'}
    assert mix['high_rated_example'] == {'shot_id': kept['shot_id']}
    style_mix = inventory['preferred_style_mixes'][0]
    assert style_mix['count'] == 1 and style_mix['average'] == 4
    assert [(id_map[l['id']], l['weight']) for l in style_mix['loras']] == [
        ('wash.safetensors', 0.55), ('sun.safetensors', 1.2)
    ]
    page.get_by_role("button", name="就地编辑").last.click()
    button("移除 LoRA wash").last.click()
    positive = page.get_by_role("textbox", name="正向提示词", exact=True).last
    assert "tr_wash" not in positive.input_value()
    page.get_by_label("新增 LoRA：金色海岸").last.select_option("wash.safetensors")
    assert positive.input_value().count("tr_wash") == 1
    button("一键生图：金色海岸").last.click()
    page.wait_for_function("n => jobs.length===n+1", arg=before)
    assert page.evaluate("jobs.at(-1).positive") == positive.input_value()
    page.evaluate("store.getState().setNavSection('loras')")
    page.get_by_role("button", name="rin.safetensors").first.click()
    evidence = page.get_by_role("region", name="同底模保留图")
    expect(evidence).to_contain_text("喜欢构图、光影")
    expect(page.get_by_role("region", name="组合评分")).to_contain_text("2.5 分 · 2 张")
    expect(evidence).to_contain_text("wash.safetensors")
    if os.getenv("EKAKI_SCREEN"):
        page.screenshot(path=os.getenv("EKAKI_SCREEN") + "-evidence.png")
    page.evaluate("store.getState().toggleKeepShot(savedId)")
    expect(evidence).to_have_count(0)
    assert page.evaluate("store.getState().shots.find(s=>s.id===savedId).likedAs") == ["构图", "光影"]
    page.evaluate("store.getState().setNavSection('workspace')")
    page.get_by_label("生成数量", exact=True).select_option("2")
    run("/gen")
    for position, status in [(-2, "running"), (-1, "done")]:
        page.evaluate("""n => store.getState().handleComfyCompleted({
          shot_id:jobs.at(n).shot_id, prompt_id:'fake'+(jobs.length+n+1), image_url:'/atelier-cover.webp',
          folder_type:'output', filename:'done.png', subfolder:'', duration_sec:1.2})""",position)
        assert page.evaluate("store.getState().messages.at(-1).toolSteps.at(-1).status") == status
    page.evaluate("window.rejectAfter=jobs.length+1")
    page.get_by_label("生成数量", exact=True).select_option("2")
    page.get_by_label("Ekaki 对话输入框").fill("画两张不同的山景")
    send("/gen")
    page.wait_for_function("!store.getState().agentControllers.size")
    failed = page.evaluate("store.getState().messages.at(-1)")
    assert failed["isError"] and "已提交 1 张" in failed["content"] and failed["toolSteps"][-1]["status"] == "error"
    page.evaluate("""() => {
      window.rejectAfter=undefined;
      store.getState().setLoraMix(originalMix, false);
      store.getState().setExcludedContext(['history','loras']);
      store.getState().setSendMode('comfy');
    }""")
    await_direct = page.evaluate("async () => await store.getState().sendChatPrompt('ocean', {direct:true})")
    assert 'promptId' in await_direct and page.evaluate("!store.getState().freshMix && store.getState().selectedLoras === originalMix")
    assert page.evaluate("!jobs.at(-1).loras.length && jobs.at(-1).lora_weight===0")
    page.evaluate("store.getState().setSendMode('agent')")
    page.evaluate("window.noPlan=true; store.setState({messages:[],draftAttachments:[]})")
    composer = page.get_by_label("Ekaki 对话输入框")
    composer.fill("旧请求灯塔")
    send("/plan")
    expect(button("重试本轮")).to_be_visible()
    page.evaluate("window.noPlan=false; turnStep=0; calls.length=0")
    composer.fill("新草稿雪山")
    page.locator('input[accept="image/*"][multiple]').set_input_files("public/atelier-cover.webp")
    page.wait_for_function("store.getState().draftAttachments[0]?.dataBase64")
    button("重试本轮").click()
    page.wait_for_function("calls.length && !store.getState().agentControllers.size")
    assert page.evaluate("!JSON.stringify(calls).includes('atelier-cover.webp') && !JSON.stringify(calls).includes('image_url')")
    expect(composer).to_have_value("新草稿雪山")
    assert page.evaluate("store.getState().draftAttachments.length===1")
    print("PASS retry uses the failed turn, leaves new text and image in draft")
    page.evaluate("window.noPlan=true; store.setState({messages:[]})")
    page.get_by_label("参考用途：").select_option("character")
    send("/plan")
    expect(button("重试本轮")).to_be_visible()
    expect(page.get_by_label("参考用途：")).to_have_count(0)
    page.locator('input[accept="image/*"][multiple]').set_input_files({
        "name":"new.webp", "mimeType":"image/webp", "buffer":Path("public/atelier-cover.webp").read_bytes()})
    page.wait_for_function("store.getState().draftAttachments[0]?.dataBase64")
    page.evaluate("calls.length=0; store.getState().setExcludedContext(['images'])")
    button("重试本轮").click()
    expect(page.get_by_text("原参考图已移除",exact=False)).to_be_visible()
    assert page.evaluate("!calls.length")
    page.evaluate("window.noPlan=false; turnStep=0; store.getState().setExcludedContext([])")
    button("重试本轮").click()
    page.wait_for_function("calls.length && !store.getState().agentControllers.size")
    assert page.evaluate("""() => {
      const request = JSON.stringify(calls[0]);
      return request.includes('角色外貌与服装参考') && request.includes('image_url') && !request.includes('new.webp')
        && store.getState().draftAttachments.map(a=>a.name).join() === 'new.webp';
    }""")
    print("PASS retry reuses sent image and role, respects exclusions and keeps the new draft")
    page.evaluate("""async () => {
      window.picks=[picks.find(p=>p.filename==='wash.safetensors')];
      window.noPlan=false; turnStep=0;
      store.setState({messages:[],draftAttachments:[],removedLoras:[],excludedContext:[],selectedLoras:[],autoLoras:true,
        selectedComfyWorkflow:'内置：Anima',characters:[{id:'water',kind:'style',name:'水彩',triggerWord:'水彩',
          negativeAvoid:[],appearanceTags:['watercolor'],portable:{loras:[{filename:'wash.safetensors',default_weight:0.48}]}}]});
      await store.getState().sendChatPrompt('@画风卡/水彩 画一座灯塔',{intent:'plan'});
    }""")
    assert page.evaluate("store.getState().messages.at(-1).proposals[0].loras[0].weight") == 0.48
    page.evaluate("""async () => {
      const item=store.getState().selectedLoras[0];
      store.getState().setLoraMix([{...item,locked:true,weight:0.32}],true);
      turnStep=0;
      await store.getState().sendChatPrompt('@画风卡/水彩 换个场景',{intent:'plan'});
    }""")
    assert page.evaluate("store.getState().messages.at(-1).proposals[0].loras[0].weight") == 0.32
    print("PASS explicit card weight overrides AI guess but respects manual weight lock")
    page.evaluate("""async () => {
      store.getState().setLoraMix([],true);
      await store.getState().sendChatPrompt('@画风卡/水彩 orange cat',{direct:true});
    }""")
    assert page.evaluate("jobs.at(-1).loras.map(l=>[l.filename,l.weight])") == [["wash.safetensors",0.48]]
    assert page.evaluate("jobs.at(-1).positive.split('tr_wash').length===2")
    assert page.evaluate("jobs.at(-1).positive.includes('watercolor') && !jobs.at(-1).positive.includes('rin')")
    page.evaluate("""async () => {
      store.setState({removedLoras:['wash.safetensors']});
      await store.getState().sendChatPrompt('@画风卡/水彩 orange cat',{direct:true});
    }""")
    assert page.evaluate("!jobs.at(-1).loras.length && !jobs.at(-1).positive.includes('tr_wash')")
    page.evaluate("""async () => {
      store.setState({removedLoras:[]});
      store.getState().setLoraMix([],false);
      await store.getState().sendChatPrompt('@画风卡/水彩 orange cat',{direct:true});
    }""")
    assert page.evaluate("!jobs.at(-1).loras.length")
    before = page.evaluate("""() => {
      const s=store.getState();
      s.setLoraMix([],true);
      const card=s.characters[0];
      store.setState({characters:[{...card,portable:{loras:[...card.portable.loras,{filename:'missing.safetensors',default_weight:0.7}]}}]});
      window.submitCard=()=>{window.pendingCard=store.getState().sendChatPrompt('@画风卡/水彩 orange cat',{direct:true})};
      submitCard();
      return jobs.length;
    }""")
    expect(page.get_by_role("dialog")).to_contain_text("missing.safetensors")
    assert page.evaluate("jobs.length") == before
    button("取消").click()
    assert "error" in page.evaluate("pendingCard")
    assert page.evaluate("jobs.length") == before
    page.evaluate("submitCard()")
    button("仅本次跳过").click()
    assert "promptId" in page.evaluate("pendingCard")
    assert page.evaluate("jobs.at(-1).loras.map(l=>l.filename)") == ["wash.safetensors"]
    page.evaluate("""() => {store.setState({removedLoras:['missing.safetensors']});submitCard()}""")
    assert "promptId" in page.evaluate("pendingCard")
    before = page.evaluate("jobs.length")
    page.evaluate("() => {store.setState({selectedComfyWorkflow:'custom:fixed'});submitCard()}")
    expect(page.get_by_role("dialog")).to_contain_text("wash.safetensors")
    button("取消").click()
    assert "error" in page.evaluate("pendingCard")
    assert page.evaluate("jobs.length") == before
    page.evaluate("() => {store.setState({selectedComfyWorkflow:'内置：Anima'});window.noModels=true}")
    result = page.evaluate("store.getState().sendChatPrompt('forest',{direct:true})")
    assert "底模" in result["error"] and page.evaluate("jobs.length") == before, result
    page.evaluate("window.noModels=false")
    print("PASS missing card LoRA pauses, cancel prevents queue, explicit skip, fixed workflows, required model and exclusions")
    before = page.evaluate("""() => {
      const s=store.getState(), saved=s.shots.find(i=>i.id===savedId);
      window.revise=true;
      store.setState({agentPermissionMode:'auto',shots:s.shots.map(i=>i===saved?{...i,
        sessionId:s.activeSessionId,recipe:{...i.recipe,positive:'watercolor, ocean',seed:'987654321012345678',steps:26,cfg:4}}:i)});
      window.askEdit=()=>{turnStep=0;window.pendingEdit=store.getState().sendChatPrompt('原图只把海面改成日落')};
      askEdit();
      return jobs.length;
    }""")
    approval = page.get_by_role("dialog",name="从历史配方修改提示词")
    expect(approval).to_contain_text("987654321012345678")
    expect(approval).to_contain_text("ocean")
    expect(approval).to_contain_text("coast at sunset")
    button("拒绝").click()
    page.evaluate("pendingEdit")
    assert page.evaluate("jobs.length") == before
    page.evaluate("askEdit()")
    approval.get_by_label("调整采样参数").check()
    approval.get_by_label("步数",exact=True).fill("32")
    expect(approval).to_contain_text("26 → 32")
    approval.get_by_label("调整采样参数").uncheck()
    button("仅允许这次").click()
    page.evaluate("pendingEdit")
    assert page.evaluate("jobs.length") == before + 1
    assert page.evaluate("jobs.at(-1).positive==='watercolor, coast at sunset' && jobs.at(-1).seed==='987654321012345678' && jobs.at(-1).steps===26")
    page.evaluate("askEdit()")
    approval.get_by_label("调整采样参数").check()
    approval.get_by_label("步数",exact=True).fill("32")
    button("仅允许这次").click()
    page.evaluate("pendingEdit")
    assert page.evaluate("jobs.at(-1).steps===32 && store.getState().shots.find(i=>i.id===savedId).recipe.steps===26")
    page.evaluate("""() => {
      store.setState({shots:store.getState().shots.map(i=>i.id===savedId?{...i,recipe:{...i.recipe,
        customWorkflow:{bindings:{positive:{}}},width:0,height:0,steps:0,cfg:0,seed:'0'}}:i)});
      askEdit();
    }""")
    expect(approval).to_be_visible()
    for label in ("调整采样参数", "Seed 0", "0 × 0", "步数 0", "CFG 0"):
        expect(approval).not_to_contain_text(label)
    button("拒绝").click()
    page.evaluate("pendingEdit")
    print("PASS revision preview, cancellation, re-lock, custom bindings, exact seed and original preserved")
    print("PASS direct mode applies explicit card bindings only when manual-only mode is off")
    print("PASS queue completion, failure replay, partial batch rejection, one-turn direct mode")
    print("PASS compiled preview, editable triggers, plan-only guard, fresh mix isolation, likes and retained primary evidence")
    print("PASS preview batch size, different seeds, project dimensions and mix isolation")
    print("PASS rejected generation, fixed workflow and editable custom workflow")
    print("PASS natural-language weight change confirmation and rejection, card avoids, failed design restores attachments")
    print("PASS AI mix, fixed and excluded LoRAs, manual weight lock, presets, plan and queue, primary loader, manual empty")
    if os.getenv("EKAKI_SCREEN"):
        page.screenshot(path=os.getenv("EKAKI_SCREEN") + "-main.png")
        page.set_viewport_size({"width": 770, "height": 680})
        page.screenshot(path=os.getenv("EKAKI_SCREEN") + "-small.png")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def verify_skills(page):
    before = page.evaluate("""() => {
      window.revise=false; window.adjust=false; window.noPlan=true;
      store.setState({messages:[], shots:[], draftAttachments:[], freshMix:undefined, excludedContext:[],
        autoLoras:true, selectedLoras:[], removedLoras:[], comfyConnected:true, agentPermissionMode:'full',
        selectedComfyWorkflow:'内置：Anima', pipelineMode:'two_stage_hires'});
      window.askSkill = async text => {
        calls.length=0; turnStep=0; store.setState({messages:[]});
        return await store.getState().sendChatPrompt(text);
      };
      return jobs.length;
    }""")
    page.evaluate("askSkill('帮我设计一个先放大再二采的工作流，不要生图')")
    tools = page.evaluate("calls[0].tools.map(t=>t.function.name)")
    assert tools == RESIDENT_TOOLS + WORKFLOW_KIT_TOOLS, tools
    assert page.evaluate("JSON.stringify(calls[0]).includes('工作流设计与预检')")
    for question in ('这个工作流为什么不能直接出图？', '帮我搭一个二采工作流'):
        page.evaluate('question => askSkill(question)', question)
        assert page.evaluate("calls[0].tools.map(t=>t.function.name)") == tools
    page.evaluate("store.setState({excludedContext:['workflow']}); askSkill('这个工作流怎么调整？')")
    assert page.evaluate("calls.length && calls[0].tools.map(t=>t.function.name)") == tools
    page.evaluate("store.setState({excludedContext:[]}); askSkill('用当前工作流设计一张海报')")
    assert page.evaluate("calls[0].tools.map(t=>t.function.name)") == tools
    assert not page.evaluate("JSON.stringify(calls[0]).includes('## 参考图分工')")
    guard = page.evaluate(r"""async () => {
      const {createComfyCapability} = await import('/src/stores/comfyCapability.ts');
      const {createComfyWorkflowCapability} = await import('/src/lib/comfyWorkflowTools.ts');
      const {resolveMentions} = await import('/src/lib/mentions.ts');
      const base = store.getState();
      const build = (workflowAdvice, excludedContext, promptBody) => {
        const entries = createComfyCapability({
          workflowAdvice, state: {...base, excludedContext}, get: store.getState, set: store.setState,
          sessionId: base.activeSessionId,
          activeProjectId: base.sessions.find(s => s.id === base.activeSessionId)?.projectId ?? null,
          promptBody, mentions: resolveMentions(promptBody, []), updateMessage: () => {},
        }).agentTools(null).tools;
        const reason = name => {
          const entry = entries.find(item => item.tool.name === name);
          if (!entry) return 'missing';
          const value = typeof entry.disabledReason === 'function' ? entry.disabledReason(undefined) : entry.disabledReason;
          return value ?? null;
        };
        const save = createComfyWorkflowCapability({getState: store.getState, endpoint: base.comfyEndpoint, readOnlyOnly: workflowAdvice})
          .tools.find(item => item.tool.name === 'save_workflow').disabledReason;
        return {
          draw: reason('draw'), revise_image_prompt: reason('revise_image_prompt'),
          adjust_lora_weights: reason('adjust_lora_weights'), open_inpaint: reason('open_inpaint'),
          creation_plan: reason('creation_plan'), save_visual_profile: reason('save_visual_profile'),
          inspect_workflow: reason('inspect_workflow'),
          save_workflow_write: save({dryRun:false}) ?? null,
          save_workflow_dry_run: save({dryRun:true}) ?? null,
        };
      };
      return {
        advice: build(true, [], '帮我设计一个先放大再二采的工作流，不要生图'),
        open: build(false, [], '用当前工作流设计一张海报'),
        excluded: build(true, ['workflow'], '这个工作流怎么调整？'),
      };
    }""")
    assert all(guard['advice'][name] for name in READ_ONLY_BLOCKED), guard['advice']
    assert guard['advice']['inspect_workflow'] is None, guard['advice']
    assert guard['advice']['save_workflow_write'] and not guard['advice']['save_workflow_dry_run'], guard['advice']
    assert guard['excluded']['inspect_workflow'], guard['excluded']
    assert guard['open']['draw'] is None and guard['open']['inspect_workflow'] is None, guard['open']
    page.evaluate("askSkill('如何反推画风？')")
    assert page.evaluate("calls.length") > 0
    assert page.evaluate("askSkill('/plan 请反推 3 版画风方案')") is False
    assert not page.evaluate("calls.length")
    page.evaluate("""() => {
      window.noPlan=false; window.styleVariants=2;
      store.setState({draftAttachments:['character','composition','style'].map((role,i) =>
        ({id:'ref'+i,name:'ref'+i,dataBase64:'YQ==',mimeType:'image/png',previewUrl:'/atelier-cover.webp',role}))});
      return askSkill('/plan 请反推 3 版画风方案');
    }""")
    assert page.evaluate("store.getState().messages.at(-1).isError && !store.getState().messages.at(-1).proposals")
    assert page.evaluate("store.getState().draftAttachments.length") == 0
    page.evaluate("store.getState().restoreMessageToComposer(store.getState().messages.at(-1).id)")
    assert page.evaluate("store.getState().draftAttachments.length") == 3
    page.evaluate("window.styleVariants=3; askSkill('/plan 请反推画风，第一版突出线条，一共三版方案')")
    variants = page.evaluate("store.getState().messages.at(-1).proposals")
    assert variants and len({v['positive'] for v in variants}) == 3, variants
    assert all(v['pipelineMode']=='two_stage_hires' for v in variants)
    request = page.evaluate("JSON.stringify(calls[0])")
    for text in ('## 画面设计','## LoRA 选配','## 参考图分工','## 画风反推',
                 '图 1（ref0 · 角色外貌与服装参考','图 2（ref1 · 构图与姿势参考','图 3（ref2 · 画风与光影质感参考'):
        assert text in request, text
    assert '## Sources' not in request and '## 工作流改造预览' not in request
    assert page.evaluate("JSON.stringify(calls[1]).includes('fixture-dialect')")
    page.evaluate("""() => {
      window.styleVariants=1;
      store.setState({autoLoras:false,selectedLoras:[{filename:'wash.safetensors',weight:0.61,enabled:true,category:'style'}]});
      return askSkill('/plan 海边的灯塔');
    }""")
    assert '## LoRA 选配' not in page.evaluate("JSON.stringify(calls[0])")
    assert page.evaluate("store.getState().messages.at(-1).proposals[0].loras[0].weight") == 0.61
    page.evaluate("""() => {
      window.noPlan=true;
      store.setState({draftAttachments:[{id:'s',name:'s',role:'style',dataBase64:'YQ==',mimeType:'image/png',previewUrl:'/atelier-cover.webp'}]});
      return askSkill('反推这张图的画风，只分析，不要方案');
    }""")
    assert page.evaluate("calls.length && !calls[0].tools?.length && !store.getState().messages.at(-1).isError")
    page.evaluate("""() => {
      window.noPlan=false; window.explicitModel=true;
      store.setState({autoLoras:true,selectedLoras:[],selectedComfyWorkflow:''});
      return askSkill('/plan 画一张海边的灯塔');
    }""")
    assert page.evaluate("JSON.stringify(calls[1]).includes('fixture-dialect')")
    page.evaluate("""() => {
      window.explicitModel=false; window.skipCustomLookup=true;
      store.setState({selectedComfyWorkflow:'custom:editable'});
      return askSkill('直接生成一张日落');
    }""")
    assert page.evaluate("""calls.at(-1).messages.some(m => String(m.content || '').includes('list_resources(kind="loras")'))""")
    assert page.evaluate("jobs.length") == before
    print("PASS skill routing, read-only workflow advice, attachment roles, dialect, exact style count and manual LoRA")


def verify_card_conflicts(page):
    before = page.evaluate("""() => {
      window.skipCustomLookup=false; window.noPlan=false; window.styleVariants=0;
      window.picks=[{filename:'rin.safetensors',weight:0.9},{filename:'wash.safetensors',weight:0.45}];
      const character={id:'silver',kind:'character',name:'小岚',triggerWord:'silver_identity',
        appearanceTags:['silver hair, blue eyes','school_uniform','navy blue blazer','red necktie','pleated skirt'],
        negativeAvoid:['brown eyes'],portable:{loras:[{filename:'rin.safetensors',default_weight:0.68}]}};
      const style={id:'paint',kind:'style',name:'水彩',triggerWord:'',appearanceTags:['transparent watercolor'],negativeAvoid:[]};
      store.setState({characters:[character,style],selectedComfyWorkflow:'内置：Anima',autoLoras:true,selectedLoras:[]});
      window.cardPlan=async (text,scene) => {
        window.scene=scene;
        store.setState({inheritedCardIds:['card:silver','card:paint'],excludedContext:['history']});
        await askSkill('/plan '+text);
        return store.getState().messages.at(-1).proposals[0];
      };
      return jobs.length;
    }""")
    rain = page.evaluate("cardPlan('保留人物，校服换成黄色雨衣，站在雨中的车站','yellow raincoat')")
    for term in ('silver hair','blue eyes','silver_identity','yellow raincoat','transparent watercolor'):
        assert term in rain['positive'], rain
    for old in ('school_uniform','blazer','necktie','pleated skirt'):
        assert old not in rain['positive'] and old not in page.evaluate("JSON.stringify(calls[0])"), old
    assert rain['loras'][0]['weight'] == 0.68
    assert 'brown eyes' in rain['negative']
    short = page.evaluate("cardPlan('校服换雨衣','raincoat')")
    assert 'school_uniform' not in short['positive'] and 'silver hair' in short['positive']
    landscape = page.evaluate("cardPlan('画一片无人的雪山','snowy mountains')")
    assert 'silver_identity' not in landscape['positive']
    street = page.evaluate("cardPlan('小岚走在无人的街道上','empty street')")
    assert 'silver_identity' in street['positive']
    snow = page.evaluate("cardPlan('只画无人的雪山，不要人物','snowy mountains')")
    assert [item['filename'] for item in snow['loras']] == ['wash.safetensors'], snow
    assert not any(term in snow['positive'] for term in ('silver','blue eyes','tr_rin','blazer','old character'))
    assert 'brown eyes' not in snow['negative'] and 'transparent watercolor' in snow['positive']
    assert not page.evaluate("JSON.stringify(calls).includes('silver_identity') || JSON.stringify(calls[1]).includes('rin.safetensors')")
    normal = page.evaluate("cardPlan('不要换装，背景换成无人机展厅','drone exhibition')")
    assert 'school_uniform' in normal['positive'] and 'pleated skirt' in normal['positive']
    assert page.evaluate("store.getState().characters[0].appearanceTags[0]") == 'silver hair, blue eyes'
    page.evaluate("""() => {
      const [character,style]=store.getState().characters;
      store.setState({selectedComfyWorkflow:'custom:editable',characters:[character,{...style,portable:character.portable}]});
    }""")
    custom = page.evaluate("cardPlan('只画无人雪山','snowy mountains')")
    assert custom['compiled']['dialect'] == 'tag_based'
    assert custom['character'] == '' and [item['category'] for item in custom['loras']] == ['style']
    page.evaluate("store.setState({selectedComfyWorkflow:'内置：Anima',selectedLoras:[{filename:'rin.safetensors',category:'character',enabled:true,locked:true,weight:0.32}]})")
    locked = page.evaluate("cardPlan('只画无人雪山','snow mountain')")
    assert locked['loras'][0]['weight'] == 0.32
    page.evaluate("store.getState().setLoraMix([{filename:'rin.safetensors',category:'character',enabled:true,weight:0.46}],false)")
    manual = page.evaluate("cardPlan('纯风景，不要人物','landscape')")
    assert [(item['filename'],item['weight']) for item in manual['loras']] == [('rin.safetensors',0.46)]
    assert page.evaluate("jobs.length") == before
    print("PASS outfit overrides, no-person scene, preserved identity/style, original card, locked and manual weights")


def verify_compact_lora_evidence(page):
    install_fixture(page)
    char_lora = 'Anima/character/Very_Long_Character_Rin_v3.safetensors'
    style_lora = 'Anima/style/Very_Long_Watercolor_Brush_v2.safetensors'
    light_lora = 'Anima/lighting/Very_Long_Rim_Sunlight_v1.safetensors'
    extra_lora = 'Anima/style/Very_Long_Ink_Lineart_v1.safetensors'
    page.evaluate("""([charLora, styleLora, lightLora, extraLora]) => {
      const model = 'anima.safetensors';
      const model_id = 'checkpoint::' + model;
      const groups = {
        character: [{
          filename: charLora, category: 'character', detected_trigger_words: 'tr_rin', detected_effect: '默认角色',
          profile: { aliases: '凛月', effect: '角色蓝瞳银发', trigger_words: 'tr_rin', model_notes: 'Anima 实跑 0.8',
            source_detail: '', recommended_weights: { [model_id]: 0.8 } },
        }],
        style: [
          {
            filename: styleLora, category: 'style', detected_trigger_words: 'tr_wash', detected_effect: '默认水彩',
            profile: { aliases: '', effect: '通透水彩', trigger_words: 'tr_wash', model_notes: '水彩叠层',
              source_detail: '', recommended_weights: { [model_id]: 0.65 } },
          },
          {
            filename: extraLora, category: 'style', detected_trigger_words: 'tr_ink', detected_effect: '默认线稿',
            profile: { aliases: '', effect: '细墨线稿', trigger_words: 'tr_ink', model_notes: '线稿细节',
              source_detail: '', recommended_weights: { [model_id]: 0.5 } },
          },
        ],
        lighting: [{
          filename: lightLora, category: 'lighting', detected_trigger_words: 'tr_sun', detected_effect: '默认逆光',
          profile: { aliases: '', effect: '柔和逆光', trigger_words: 'tr_sun', model_notes: '逆光氛围',
            source_detail: '', recommended_weights: { [model_id]: 1.1 } },
        }],
        other: [],
      };
      const ipc = window.__TAURI_INTERNALS__, prev = ipc.invoke;
      const allLoras = [charLora, styleLora, extraLora, lightLora];
      ipc.invoke = async (cmd, args) => {
        if (cmd === 'list_comfy_loras') return { model_id, groups, pending: [], other_models: [] };
        if (cmd === 'inspect_comfy_environment') {
          const base = await prev(cmd, args);
          return { ...base, loras: [...base.loras, ...allLoras] };
        }
        return prev(cmd, args);
      };
      const endpoint = store.getState().comfyEndpoint;
      const makeShot = (id, status, rating, loras, extra = {}) => ({
        id, sessionId: store.getState().activeSessionId, comfyEndpoint: endpoint, round: 1, title: id,
        imageUrl: '/atelier-cover.webp', output: { filename: id + '.png', subfolder: '' },
        modelShort: 'anima', width: 832, height: 1216, durationSec: 1, status, rating, ...extra,
        recipe: {
          id: 'rec_' + id, profileLabel: 'Anima', dialect: 'tag_based', checkpoint: model, modelKind: 'checkpoint',
          sampler: 'euler', steps: 25, cfg: 5, width: 832, height: 1216, loraName: '无', loraWeight: 0,
          seed: 1, positive: 'scene', negative: '', loras,
        },
      });
      window.picks = [
        { filename: charLora, weight: 0.8, reason: '角色特征' },
        { filename: styleLora, weight: 0.6, reason: '通透水彩' },
        { filename: lightLora, weight: 1.2, reason: '逆光氛围' },
      ];
      store.setState({
        characters: [], selectedLoras: [], removedLoras: [], excludedContext: [], autoLoras: true,
        comfyEnv: { ...store.getState().comfyEnv, loras: [...store.getState().comfyEnv.loras, ...allLoras] },
        shots: [
          makeShot('shot_kept_1', 'kept', 5, [
            { filename: charLora, category: 'character', enabled: true, weight: 0.8, clipWeight: 0.7 },
            { filename: styleLora, category: 'style', enabled: true, weight: 0.6 },
            { filename: lightLora, category: 'lighting', enabled: true, weight: 1.2 },
          ], { likedAs: ['画风', '光影'] }),
          makeShot('shot_unkept_hi', 'neutral', 4, [
            { filename: styleLora, category: 'style', enabled: true, weight: 0.75 },
            { filename: extraLora, category: 'style', enabled: true, weight: 0.45 },
          ], { likedAs: ['色彩'] }),
          makeShot('shot_low_1', 'dropped', 1, [
            { filename: lightLora, category: 'lighting', enabled: true, weight: 1.4 },
            { filename: extraLora, category: 'style', enabled: true, weight: 0.9 },
          ], { issues: ['画风'] }),
          makeShot('shot_low_2', 'neutral', 2, [
            { filename: lightLora, category: 'lighting', enabled: true, weight: 1.1 },
            { filename: extraLora, category: 'style', enabled: true, weight: 0.7 },
          ], { issues: ['色彩'] }),
          makeShot('shot_nolora', 'neutral', 3, []),
        ],
      });
    }""", [char_lora, style_lora, light_lora, extra_lora])

    def run_inventory(prompt):
        page.evaluate("""async prompt => {
          calls.length = 0; turnStep = 0; store.setState({ messages: [] });
          await store.getState().sendChatPrompt(prompt, { intent: 'plan' });
        }""", prompt)
        return page.evaluate("""() => {
          const tool = calls.at(-1).messages.findLast(m => m.role==='tool' && m.content.includes('rated_mixes'));
          return { inventory: JSON.parse(tool.content), proposal: store.getState().messages.at(-1).proposals[0] };
        }""")

    full = run_inventory('按我的习惯画一张海边插画')
    inv = full['inventory']
    id_map = {item['id']: item['filename'] for entries in inv['groups'].values() for item in entries}
    assert set(id_map.values()) == {char_lora, style_lora, light_lora, extra_lora}
    assert len(id_map) == 4
    char_entry = inv['groups']['character'][0]
    assert char_entry['aliases'] == '凛月' and char_entry['effect'] == '角色蓝瞳银发'
    assert char_entry['trigger_words'] == 'tr_rin' and char_entry['model_notes'] == 'Anima 实跑 0.8'
    assert char_entry['recommended_weight'] == 0.8 and 'kept_runs' not in char_entry
    assert '.safetensors' not in str({k: inv[k] for k in ('kept_runs', 'rated_mixes', 'preferred_style_mixes')})
    assert len(inv['kept_runs']) == 1
    kept = inv['kept_runs'][0]
    assert kept['shot_id'] == 'shot_kept_1' and kept['rating'] == 5 and kept['liked_as'] == ['画风', '光影']
    assert [(id_map[l['id']], l['weight'], l.get('clip_weight')) for l in kept['loras']] == [
        (char_lora, 0.8, 0.7), (style_lora, 0.6, None), (light_lora, 1.2, None)
    ]
    by_set = {frozenset(id_map[i] for i in m['lora_ids']): m for m in inv['rated_mixes']}
    assert len(by_set) == 4
    assert by_set[frozenset({char_lora, style_lora, light_lora})]['high_rated_example'] == {'shot_id': 'shot_kept_1'}
    unkept_ex = by_set[frozenset({style_lora, extra_lora})]['high_rated_example']
    assert unkept_ex['rating'] == 4 and unkept_ex['liked_as'] == ['色彩']
    assert [(id_map[l['id']], l['weight']) for l in unkept_ex['loras']] == [(style_lora, 0.75), (extra_lora, 0.45)]
    low_mix = by_set[frozenset({light_lora, extra_lora})]
    assert low_mix['count'] == 2 and low_mix['average'] == 1.5 and 'high_rated_example' not in low_mix
    assert by_set[frozenset()] == {'lora_ids': [], 'count': 1, 'average': 3}
    prefs = [([(id_map[l['id']], l['weight']) for l in m['loras']], m['count'], m['average']) for m in inv['preferred_style_mixes']]
    assert prefs == [
        ([(style_lora, 0.6), (light_lora, 1.2)], 1, 5),
        ([(style_lora, 0.75), (extra_lora, 0.45)], 1, 4),
    ], prefs
    assert [(l['filename'], l['weight']) for l in full['proposal']['loras']] == [
        (char_lora, 0.8), (style_lora, 0.6), (light_lora, 1.2)
    ]

    directions = page.evaluate("""async () => {
      const s=store.getState(), first=s.messages.at(-1);
      store.setState({messages:[...s.messages, {...first,id:'failed',isError:true},
        {...first,id:'foreign',sessionId:'other'}, {...first,id:'chat',proposals:undefined}]});
      const directions=[];
      for(const excluded of [[],[],['preferences']]){
        store.getState().setExcludedContext(excluded);
        calls.length=0; turnStep=0;
        await store.getState().sendChatPrompt('先别生图，先给我方案，设计一张新壁纸',{intent:'plan'});
        const text=calls[0].messages.at(-1).content;
        directions.push([text.includes('结合经基线检验的偏好'),text.includes('探索变化：')]);
        if(!store.getState().messages.at(-1).proposals)throw Error('方案缺失');
      }
      store.getState().setExcludedContext([]);
      return directions;
    }""")
    assert directions == [[True, False], [False, True], [False, False]], directions
    print("PASS chat design rotation ignores failed, casual and foreign turns and respects opt-out")

    page.evaluate("extraLora => store.setState({ removedLoras: [extraLora] })", extra_lora)
    excluded = run_inventory('按我的习惯画一张海边插画')['inventory']
    ex_map = {item['id']: item['filename'] for entries in excluded['groups'].values() for item in entries}
    assert extra_lora not in ex_map.values() and extra_lora not in str(excluded)
    assert all(l['id'] in ex_map for run in excluded['kept_runs'] for l in run['loras'])
    assert all(i in ex_map for m in excluded['rated_mixes'] for i in m['lora_ids'])
    assert len(excluded['preferred_style_mixes']) == 1

    page.evaluate("""([styleLora, lightLora]) => {
      window.picks = [
        { filename: styleLora, weight: 0.6, reason: '通透水彩' },
        { filename: lightLora, weight: 1.2, reason: '逆光氛围' },
      ];
      store.setState({ selectedLoras: [], removedLoras: [] });
    }""", [style_lora, light_lora])
    no_people = run_inventory('只画无人的雪山，不要人物')
    np_inv = no_people['inventory']
    np_map = {item['id']: item['filename'] for entries in np_inv['groups'].values() for item in entries}
    assert np_inv['groups']['character'] == [] and char_lora not in str(np_inv)
    assert np_inv['kept_runs'] == []
    assert all(i in np_map for m in np_inv['rated_mixes'] for i in m['lora_ids'])
    assert [(np_map[l['id']], l['weight']) for l in np_inv['preferred_style_mixes'][0]['loras']] == [
        (style_lora, 0.6), (light_lora, 1.2)
    ]
    assert [(l['filename'], l['weight']) for l in no_people['proposal']['loras']] == [
        (style_lora, 0.6), (light_lora, 1.2)
    ]
    # Mistyped subfolder & short ID (L#) resolution preserves canonical filename and reason.
    light_short_id = next(item['id'] for entries in np_inv['groups'].values() for item in entries if item['filename'] == light_lora)
    wrong_subdir_style = 'wrong_dir/' + style_lora.split('/')[-1]
    page.evaluate("""([wrongStyle, lightId]) => {
      window.picks = [
        { filename: wrongStyle, weight: 0.55, reason: '目录容错水彩' },
        { filename: lightId, weight: 1.15, reason: '短编号逆光' },
      ];
      store.setState({ selectedLoras: [], removedLoras: [] });
    }""", [wrong_subdir_style, light_short_id])
    tolerant = run_inventory('只画无人的海岸线，不要人物')
    assert [(l['filename'], l['weight'], l.get('reason')) for l in tolerant['proposal']['loras']] == [
        (style_lora, 0.55, '目录容错水彩'),
        (light_lora, 1.15, '短编号逆光'),
    ], tolerant['proposal']['loras']
    card = page.get_by_role("region", name="创作方案").last
    expect(card).to_contain_text("× 0.55")
    expect(card).to_contain_text("× 1.15")
    expect(card).to_contain_text("目录容错水彩")
    expect(card).not_to_contain_text("柔和逆光")
    print("PASS compact list_resources(kind=loras) IDs, single-entry kept runs, inline/ref high-rated examples, negative mixes, exclusions, no-people constraints and subfolder/short-ID tolerance")


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, channel=os.getenv("PLAYWRIGHT_CHANNEL"))
        page = browser.new_page(viewport={"width": 1280, "height": 800}, reduced_motion="reduce")
        page.set_default_timeout(4500)
        errors = []
        page.on("pageerror", lambda error: errors.append(error.stack))
        try:
            verify(page)
            verify_skills(page)
            verify_card_conflicts(page)
            verify_compact_lora_evidence(page)
            verify_truncation(page)
            assert not errors, errors
        finally:
            if errors:
                print(errors)
            browser.close()
