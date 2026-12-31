"""Local repair regression with simulated ComfyUI and planner IPC. Pass Vite URL as argv[1]."""
import os
import sys
from playwright.sync_api import expect, sync_playwright


def verify(page):
    page.goto(sys.argv[1], wait_until="networkidle")
    page.evaluate(r"""async () => {
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      window.store = (await import(url)).useStudioStore;
      const sessionId = store.getState().activeSessionId;
      const endpoint = 'http://127.0.0.1:8188';
      const recipe = {id:'r',positive:'blue dress',negative:'',checkpoint:'illustrious.safetensors',width:512,height:704,
        seed:42,sampler:'euler',steps:20,cfg:5,workflowJson:'original',supportsNegative:true,
        customWorkflow:{outputId:'19',bindings:{positive:{nodeId:'11',input:'text',classType:'CLIPTextEncode'}},changedFields:[]}};
      const shot = {id:'source',sessionId,imageUrl:'/atelier-cover.webp',title:'海边',modelShort:'illustrious',recipe,durationSec:5,
        comfyEndpoint:endpoint, output:{filename:'source.png',subfolder:'test'},status:'kept',round:1,width:512,height:704};
      store.setState({shots:[shot,{...shot,id:'private',sessionId:'elsewhere'}],heroShotId:shot.id,
        excludedContext:[],freshMix:undefined,
        agentPermissionMode:'auto',comfyEndpoint:endpoint,comfyConnected:true,
        comfyInstallPath:'D:/test/ComfyUI',
        comfyEnv:{checkpoints:[recipe.checkpoint],diffusion_models:['anima-base-v1.0.safetensors'],text_encoders:[],vaes:[],
          loras:['ink.safetensors','color.safetensors'],samplers:[],schedulers:[],has_lanpaint:true,inpaint_adapters:[]}});
      const config = {base_url:'https://example.invalid/v1',model:'fixture',api:'openai-completions',context_window:32768,max_output_tokens:2048};
      window.jobs = [];
      window.calls = [];
      window.installs = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd,args) => {
          if (cmd === 'inspect_inpaint_tools') return {env:window.liveEnv || store.getState().comfyEnv,missing:window.missingCore || []};
          if (cmd === 'compile_model_recipe') {
            window.checkedModel=args.request.model;
            return {detected_profile_id:window.modelProfile || '_base_tags'};
          }
          if (cmd === 'install_comfy_manager_packages') {
            window.managerCount=(window.managerCount || 0)+1;
            window.managerRequest=args;
            return {queueStarted:true};
          }
          if (cmd === 'pick_workspace_folder') return window.chosenFolder;
          if (cmd === 'install_inpaint_tools') {
            installs.push(args);
            if (window.failInstall) throw '下载校验失败';
            if (window.afterInstall) window.liveEnv = window.afterInstall;
            return null;
          }
          if (cmd === 'get_llm_settings') return !window.noModel && args.role === 'planner' ? {id:'demo',name:'Demo',config} : null;
          if (cmd === 'read_shot_reference') return (await fetch('/atelier-cover.webp')).arrayBuffer();
          if (cmd === 'check_comfy_health') return {connected:true,endpoint};
          if (cmd === 'list_custom_workflows') return [{id:'custom:manual',name:'备用重绘'}];
          if (cmd === 'prepare_auto_inpaint') {
            if (args.replacement) return {...recipe,checkpoint:args.replacement.split('::')[1],workflowJson:'independent'};
            if (window.unsupported) throw '自动重绘需要标准 KSampler 连接 VAE 解码。';
            if (args.workflowJson !== 'original' || args.binding.outputId !== '19') throw 'wrong source';
            return {...recipe,workflowJson:'temporary'};
          }
          if (cmd === 'prepare_custom_workflow') return {...recipe,workflowJson:'manual'};
          if (cmd === 'queue_txt2img' || cmd === 'queue_refinement') {
            jobs.push(args.request);
            if (window.delaySubmit) await new Promise(resolve => { window.finishSubmit = resolve; });
            return {prompt_id:'id',workflow_json:'submitted',custom_workflow:recipe.customWorkflow,
              refinement:{mode:'inpaint',width:512,height:704,denoise:args.request.denoise,mask_path:'mask.png'}};
          }
          if (cmd !== 'fetch_llm_completion') return [];
          const {request,channel} = args;
          const step = calls.length;
          calls.push(request.body);
          const name = step === 0 ? 'find_images' : 'open_inpaint';
          const params = step === 0 ? {} : {artifactId:'source',region:'hand'};
          const rewrite = request.body.tools?.some(t => t.function.name === 'compiled_prompt');
          if (rewrite && window.delayRewrite) await new Promise(resolve => { window.finishRewrite = resolve; });
          if (rewrite && window.failRewrite) throw new Error('当前对话模型无法看图');
          const probe = window.excludedProbe && step === window.excludedProbe.step;
          const delta = probe ? {role:'assistant',tool_calls:[{index:0,id:'probe',type:'function',function:{
            name:'open_inpaint',arguments:JSON.stringify({artifactId:'source',region:'hand'})}}]} :
            rewrite ? {role:'assistant',tool_calls:[{index:0,id:'repair',type:'function',function:{
              name:'compiled_prompt',arguments:JSON.stringify({positive:window.completion || 'warm sunlight across an empty ivory windowsill'})}}]} :
            step >= 2 ? {role:'assistant',content:'请涂抹手部。'} :
            {role:'assistant',tool_calls:[{index:0,id:'tool'+step,type:'function',function:{name,arguments:JSON.stringify(params)}}]};
          const chunk = {id:'response',object:'chat.completion.chunk',created:1,model:'fixture',
            choices:[{index:0,delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]};
          channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')});
          channel.onmessage({type:'done'});
        }
      };
      document.querySelector('[aria-label="Ekaki 对话输入框"]').focus();
      await store.getState().sendChatPrompt('帮我重绘这张图里拿笔的手');
    }""")
    dialog = page.get_by_role("dialog", name="局部重绘")
    check = page.get_by_role("dialog", name="检查重绘工具")
    confirm = page.get_by_role("dialog", name="安装重绘工具")
    install = confirm.get_by_role("button", name="是，安装")
    retry = check.get_by_role("button", name="重新检测")
    submit = dialog.get_by_role("button", name="提交重绘")
    detail = dialog.get_by_label("局部重绘修改描述")
    canvas = dialog.get_by_label("重绘蒙版画布")
    workflow = dialog.get_by_label("重绘工作流")
    auto = dialog.get_by_role("checkbox", name="AI 补全")
    ai = dialog.get_by_role("button", name="补全提示词", exact=True)
    preview = dialog.get_by_role("textbox", name="重绘提示词", exact=True)
    expect(dialog).to_be_visible()
    expect(detail).to_have_value("帮我重绘这张图里拿笔的手")
    assert dialog.evaluate("el => el.contains(document.activeElement)")
    expect(dialog.get_by_text("重绘强度 0.75")).to_be_visible()
    expect(workflow).to_contain_text("自动沿用原图配方")
    expect(ai).to_be_disabled()
    expect(submit).to_have_count(0)
    assert page.evaluate("jobs.length === 0 && !JSON.stringify(calls[1]).includes('private') && store.getState().overlayCount > 0")
    zoom = dialog.get_by_label("切换画布缩放")
    width = canvas.bounding_box()["width"]
    zoom.click()
    expect(zoom).to_have_text("2×")
    page.wait_for_function("width => document.querySelector('dialog canvas').clientWidth > width * 1.9", arg=width)
    assert abs(canvas.bounding_box()["width"] - 2 * width) < 1, (canvas.bounding_box(), width)
    canvas.click()
    expect(ai).to_be_enabled()
    dialog.get_by_role("button", name="撤销").click()
    expect(ai).to_be_disabled()
    zoom.click()
    zoom.click()
    expect(zoom).to_have_text("1×")
    page.wait_for_function("width => document.querySelector('dialog canvas').clientWidth <= width + 1", arg=width)
    rect = canvas.bounding_box()
    canvas.click(position={"x": rect["width"] * 0.68, "y": rect["height"] * 0.76})
    assert page.evaluate("jobs.length === 0")
    if os.getenv("EKAKI_INPAINT_SCREENSHOT"):
        page.screenshot(path=os.environ["EKAKI_INPAINT_SCREENSHOT"])
    expect(auto).to_be_checked()
    page.evaluate("window.delaySubmit = true; window.completion = 'a visible thumb opposing four fingers around a pen'")
    ai.click()
    expect(preview).to_have_value("a visible thumb opposing four fingers around a pen")
    expect(submit).to_be_in_viewport()
    expect(detail).to_have_value("帮我重绘这张图里拿笔的手")
    assert page.evaluate("jobs.length === 0 && JSON.stringify(calls.at(-1).messages).includes('帮我重绘这张图里拿笔的手')")
    if os.getenv("EKAKI_PREVIEW_SCREENSHOT"):
        page.screenshot(path=os.environ["EKAKI_PREVIEW_SCREENSHOT"])
    submit.click()
    page.wait_for_function("!!window.finishSubmit")
    page.keyboard.press("Escape")
    expect(dialog).to_be_visible()
    page.evaluate("window.delaySubmit = false; finishSubmit()")
    expect(dialog).not_to_be_visible()
    expect(page.get_by_label("Ekaki 对话输入框")).to_be_focused()
    assert page.evaluate("""() => {
      const [child, original] = store.getState().shots;
      const job = jobs[0];
      return jobs.length === 1 && job.mode === 'inpaint' && job.workflow_json === 'temporary'
        && job.source_filename === 'source.png' && job.prompt === window.completion
        && calls.filter(c=>c.tools?.some(t=>t.function.name==='compiled_prompt')).length===1
        && job.denoise === 0.75 && job.options.lanpaint && job.options.crop_size === 768
        && job.options.loras === undefined && job.mask_png.startsWith('iVBOR') && child.sourceShotId === 'source'
        && child.recipe.workflowJson === 'submitted' && original.recipe.workflowJson === 'original'
        && !JSON.stringify(child).includes(job.mask_png) && !store.getState().inpaintSuggestion;
    }""")
    assert page.evaluate("""async () => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + jobs[0].mask_png;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image,0,0);
      const pixels = ctx.getImageData(0,0,image.width,image.height).data;
      let soft = false, solid = false;
      for(let i=0;i<pixels.length;i+=4) {
        if(pixels[i+1] > pixels[i]) return false;
        if(pixels[i] > pixels[i+1]) soft = true;
        if(pixels[i] === 255) solid = true;
      }
      return soft && solid;
    }""")
    print("PASS main chat opens a region draft, undo, confirmation, derived recipe and original")
    page.evaluate("window.completion = ''; window.missingCore = ['LoadImageMask']; document.activeElement.blur(); store.setState({heroShotId:'source'})")
    page.keyboard.press("e")
    expect(check).to_contain_text("LoadImageMask")
    expect(dialog).to_have_count(0)
    page.evaluate("window.missingCore = []")
    retry.click()
    expect(detail).to_have_value("")
    dialog.get_by_role("button", name="眼睛").click()
    expect(dialog.get_by_text("重绘强度 0.35")).to_be_visible()
    detail.fill("keep the character's smile")
    dialog.get_by_role("button", name="脸部").click()
    expect(detail).not_to_have_value("keep the character's smile")
    dialog.get_by_role("button", name="眼睛").click()
    expect(detail).to_have_value("keep the character's smile")
    dialog.get_by_role("button", name="脸部").click()
    expect(dialog.get_by_text("重绘强度 0.45")).to_be_visible()
    expect(detail).to_have_value("")
    auto.uncheck()
    page.set_viewport_size({"width": 480, "height": 740})
    assert dialog.evaluate("el => el.firstElementChild.scrollWidth <= el.firstElementChild.clientWidth")
    dialog.get_by_text("精修设置", exact=False).first.click()
    dialog.get_by_label("重绘底模").select_option("unet::anima-base-v1.0.safetensors")
    dialog.get_by_label("重绘方式").select_option("standard")
    dialog.get_by_label("局部分辨率").select_option("512")
    dialog.get_by_label("步数").fill("14")
    dialog.get_by_label("CFG").fill("3.5")
    dialog.get_by_label("重绘 LoRA", exact=True).select_option("custom")
    dialog.get_by_label("添加重绘 LoRA").select_option("ink.safetensors")
    dialog.get_by_label("添加重绘 LoRA").select_option("color.safetensors")
    dialog.get_by_label("ink.safetensors 权重").press("ArrowRight")
    assert dialog.evaluate("el => el.firstElementChild.scrollWidth <= el.firstElementChild.clientWidth")
    if os.getenv("EKAKI_DETAIL_SCREENSHOT"):
        page.screenshot(path=os.environ["EKAKI_DETAIL_SCREENSHOT"])
    canvas.click()
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("""() => {
      const [child,,source] = store.getState().shots;
      const job = jobs[1];
      return job.workflow_json === 'independent' && !job.options.lanpaint && job.options.crop_size === 512
        && job.options.loras.length === 2 && job.options.loras[0].weight === 0.85
        && child.recipe.checkpoint === 'anima-base-v1.0.safetensors' && child.recipe.steps === 14 && child.recipe.cfg === 3.5
        && child.recipe.loras.length === 2 && source.recipe.checkpoint === 'illustrious.safetensors'
        && !source.recipe.loras && !store.getState().selectedLoras.length;
    }""")
    print("PASS independent model, two weighted LoRAs, steps and CFG isolated from original and composer")
    page.evaluate("window.unsupported = true; store.setState({heroShotId:'source'})")
    page.evaluate("window.noModel = true")
    page.evaluate("document.activeElement.blur()")
    page.keyboard.press("e")
    expect(dialog.get_by_role("alert")).to_contain_text("标准 KSampler")
    canvas.click()
    expect(submit).to_be_disabled()
    workflow.select_option("custom:manual")
    expect(auto).to_have_count(0)
    canvas.click()
    expect(submit).to_be_disabled()
    detail.fill("sunlit sleeve")
    expect(submit).to_be_enabled()
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("jobs.length === 3 && jobs[2].workflow_json === 'manual' && !jobs[2].options && store.getState().overlayCount === 0")
    page.evaluate("window.noModel = false; window.priorCalls = calls.length; window.excludedProbe = {step: calls.length}; store.setState({excludedContext:['history']}); store.getState().sendChatPrompt('怎么重绘？')")
    page.wait_for_function("!store.getState().agentControllers.size && calls.length >= window.excludedProbe.step + 2")
    assert page.evaluate("""() => {
      const m = store.getState().messages.at(-1);
      return calls.at(-1).tools.some(t => t.function.name === 'open_inpaint')
        && m.isError && m.content.includes('本轮无法打开局部重绘。')
        && !store.getState().overlayCount && !store.getState().inpaintShotId;
    }""")
    page.evaluate("window.excludedProbe = null")
    print("PASS E shortcut, presets, narrow layout, unsupported graph, explicit workflow and excluded history")
    page.wait_for_function("!store.getState().agentControllers.size")
    page.evaluate("""async () => {
      calls.length=0;
      const source=store.getState().shots.find(s=>s.id==='source');
      const other={...source,id:'same-title',output:{filename:'other.png',subfolder:'test'}};
      store.setState({shots:[other,source],excludedContext:[],messages:[],draftAttachments:[]});
      store.getState().continueFromShot(other);
      store.getState().continueFromShot(source);
      await store.getState().sendChatPrompt('帮我重绘第二张图里拿笔的手');
    }""")
    assert page.evaluate("""() => {
      const input=calls[0].messages.at(-1).content;
      const images=JSON.parse(calls[1].messages.at(-1).content);
      return input.filter(item=>item.type==='image_url').length===2
        && images[0].imageNumber===1 && images[1].imageNumber===2 && images[1].revision
        && images[1].artifactId==='source' && store.getState().inpaintShotId==='source';
    }""")
    print("PASS two same-title revision images map to the correct attachment numbers")
    dialog.get_by_label("关闭重绘弹窗").click()
    page.set_viewport_size({"width": 1280, "height": 850})
    page.evaluate("""() => {
      window.unsupported = false;
      const shot = store.getState().shots.find(s=>s.id==='source');
      const loras = ['character','style','lighting','other'].map((category,i) =>
        ({category, filename:category+'.safetensors', weight:i===1?1.2:0.9,enabled:true,locked:i===3}));
      const recipe = {...shot.recipe, customWorkflow:undefined, modelKind:'unet',
        checkpoint:'krea2_turbo_fp8_scaled.safetensors',loras,positive:'pxoc, full face, blue dress'};
      store.setState({shots:[{...shot,recipe}],comfyEnv:{...store.getState().comfyEnv,
        diffusion_models:[recipe.checkpoint],text_encoders:['qwen3vl_4b_fp8_scaled.safetensors'],vaes:['qwen_image_vae.safetensors'],
        inpaint_adapters:[{id:'krea2_anypaint',asset:'krea2_anypaint_rank32.safetensors',missing:[]}]}});
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (cmd,args) => cmd==='prepare_auto_inpaint' ? null : invoke(cmd,args);
      store.getState().openInpaint('source');
    }""")
    expect(ai).to_be_disabled()
    dialog.get_by_role("button", name="删除多余部分").click()
    dialog.get_by_text("精修设置", exact=False).first.click()
    dialog.get_by_label("重绘方式").select_option("standard")
    expect(dialog.get_by_text("重绘强度 1.00")).to_be_visible()
    expect(dialog.get_by_label("局部分辨率")).to_have_value("512")
    expect(dialog.get_by_label("重绘方式")).to_contain_text("Krea 2")
    lora_mode = dialog.get_by_label("重绘 LoRA", exact=True)
    expect(lora_mode).to_have_value("inherit")
    lora_mode.select_option("auto")
    character = dialog.get_by_label("启用 character.safetensors")
    expect(character).not_to_be_checked()
    expect(dialog.get_by_label("启用 other.safetensors")).to_be_checked()
    expect(dialog.get_by_label("style.safetensors 权重")).to_have_value("1.2")
    dialog.get_by_role("button", name="脸部").click()
    expect(character).to_be_checked()
    dialog.get_by_role("button", name="固定 character.safetensors").click()
    dialog.get_by_role("button", name="重构整手").click()
    expect(character).to_be_checked()
    dialog.get_by_role("button", name="解锁 character.safetensors").click()
    expect(character).not_to_be_checked()
    dialog.get_by_label("重绘强度").press("ArrowLeft")
    dialog.get_by_role("button", name="手部微调").click()
    expect(dialog.get_by_text("重绘强度 0.70")).to_be_visible()
    dialog.get_by_role("button", name="恢复推荐").click()
    expect(dialog.get_by_text("重绘强度 0.40")).to_be_visible()
    dialog.get_by_role("button", name="删除多余部分").click()
    dialog.get_by_text("精修设置", exact=False).first.click()
    canvas.click(position={"x":5,"y":7})
    detail.fill("去掉多余手指")
    page.evaluate("window.failRewrite = true")
    ai.click()
    expect(dialog.get_by_role("alert")).to_contain_text("AI 补全失败")
    expect(detail).to_have_value("去掉多余手指")
    expect(ai).to_be_enabled()
    expect(submit).to_have_count(0)
    page.evaluate("window.failRewrite = false; window.delayRewrite = true")
    ai.click()
    page.wait_for_function("!!window.finishRewrite")
    dialog.get_by_role("button", name="正在补全 · 取消").click()
    page.evaluate("window.delayRewrite = false; finishRewrite()")
    expect(detail).to_have_value("去掉多余手指")
    assert page.evaluate("jobs.length === 3")
    ai.click()
    expect(preview).to_have_value("warm sunlight across an empty ivory windowsill")
    expect(detail).to_have_value("去掉多余手指")
    expect(auto).to_be_checked()
    page.evaluate("window.priorCalls = calls.length")
    assert page.evaluate("""async () => {
      const req = calls.at(-1);
      const parts = req.messages.at(-1).content;
      const image = new Image();
      image.src = parts.find(p=>p.type==='image_url').image_url.url;
      await image.decode();
      const source = document.querySelector('dialog canvas');
      return image.width < source.width && image.height < source.height && jobs.length===3
        && !JSON.stringify(req).includes('pxoc') && parts[0].text.includes('去掉多余手指');
    }""")
    preview.fill("ivory windowsill in warm light")
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("""() => {
      const job=jobs[3], stack=job.options.loras;
      return jobs.length===4 && calls.length===window.priorCalls && job.prompt==='ivory windowsill in warm light' && job.denoise===1
        && !job.options.lanpaint && job.options.context===2.5 && job.options.crop_size===512
        && !stack[0].enabled && stack[1].weight===1.2 && stack[2].enabled && stack[3].locked
        && store.getState().shots[1].recipe.loras[0].enabled;
    }""")
    print("PASS AI failure and cancellation preserve the draft, editable preview skips a second AI call")
    assert page.evaluate("""async () => {
      const {recommendSampler,inpaintFamily} = await import('/src/lib/inpaint.ts');
      if (inpaintFamily('animagineXL40_v4Opt.safetensors') || inpaintFamily('anima-base.safetensors') !== 'anima_lllite') return false;
      return ['anima-base','SDXL','illustrious','Krea2_turbo','unknown'].every((name,i) =>
        !recommendSampler(name,false,1).lanpaint && !recommendSampler(name,true,0.4).lanpaint
        && recommendSampler(name,true,0.75).lanpaint === (i<3));
    }""")
    page.evaluate("""() => {
      const [child, source] = store.getState().shots;
      const recipe = {...child.recipe, character:'unused character', loras:child.recipe.loras.filter(l=>l.enabled)};
      const raw = recipe.loras.map(l=>({...l,category:'other',locked:undefined}));
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (cmd,args) => cmd==='prepare_auto_inpaint'
        ? {...recipe, loras:raw, workflowJson:'temporary'} : invoke(cmd,args);
      store.setState({shots:[{...child,recipe,status:'neutral',output:source.output,imageUrl:source.imageUrl},source]});
      store.getState().openInpaint(child.id);
    }""")
    dialog.get_by_role("button", name="重构整手").click()
    expect(workflow).to_contain_text("自动沿用原图配方")
    dialog.get_by_text("精修设置", exact=False).first.click()
    dialog.get_by_label("重绘方式").select_option("standard")
    auto.uncheck()
    canvas.click()
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("""() => {
      const recipe=store.getState().shots[0].recipe;
      return jobs.length===5 && jobs[4].options.loras===undefined && !recipe.character
        && recipe.loras[0].category==='style' && recipe.loras[0].weight===1.2
        && recipe.loras[1].category==='lighting' && recipe.loras[2].locked;
    }""")
    print("PASS sampler recommendations and repeated repair without overwriting existing loaders")
    page.evaluate("""() => {
      const source=store.getState().shots.find(s=>s.id==='source');
      const recipe={...source.recipe,checkpoint:'anima-base-v1.0.safetensors',modelKind:'unet',
        clipName:'qwen_3_06b_base.safetensors',vaeName:'qwen_image_vae.safetensors'};
      const invoke=window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke=async (cmd,args) => cmd==='prepare_auto_inpaint' ? null : invoke(cmd,args);
      store.setState({shots:[{...source,recipe}],comfyEnv:{...store.getState().comfyEnv,diffusion_models:[recipe.checkpoint],
        text_encoders:['qwen/qwen_3_06b_base.safetensors'],vaes:['vae/qwen_image_vae.safetensors'],
        inpaint_adapters:[{id:'anima_lllite',missing:[],asset:'Anima/anima-lllite-inpainting-v2.safetensors'}]}});
      window.afterInstall=store.getState().comfyEnv;
      window.liveEnv={...afterInstall,inpaint_adapters:[{id:'anima_lllite',missing:['anima-lllite-inpainting-v2.safetensors'],asset:null}]};
      store.getState().openInpaint('source');
    }""")
    expect(confirm).to_contain_text("anima-lllite-inpainting-v2.safetensors")
    expect(confirm).to_contain_text("63 MiB")
    expect(dialog).to_have_count(0)
    install.click()
    expect(dialog).to_be_visible()
    assert page.evaluate("installs.length===1 && installs[0].adapter==='anima_lllite'")
    page.evaluate("window.liveEnv=window.afterInstall=null")
    dialog.get_by_text("精修设置", exact=False).first.click()
    expect(workflow).to_contain_text("自动沿用原图配方")
    method = dialog.get_by_label("重绘方式")
    expect(method).to_contain_text("Anima LLLite")
    method.select_option("anima_lllite")
    detail.fill("把手部重绘成自然放松的握笔姿势")
    canvas.click()
    ai.click()
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("""() => {
      const options=jobs[5].options;
      return jobs.length===6 && options.adapter.id==='anima_lllite'
        && options.adapter.asset==='Anima/anima-lllite-inpainting-v2.safetensors'
        && options.lanpaint===false && options.crop_size===768;
    }""")
    print("PASS hand-selected model-compatible Anima LLLite is sent with its installed weight")

    page.evaluate("""() => {
      const source=store.getState().shots.find(s=>s.id==='source');
      const recipe={...source.recipe,checkpoint:'krea2_turbo_fp8_scaled.safetensors',
        clipName:'qwen3vl_4b_fp8_scaled.safetensors'};
      window.setAnyPaint = missing => store.setState({comfyEnv:{...store.getState().comfyEnv,
        diffusion_models:[recipe.checkpoint],text_encoders:[recipe.clipName],
        inpaint_adapters:[{id:'krea2_anypaint',asset:'tools/krea2_anypaint_rank32.safetensors',missing}]}});
      store.setState({shots:[{...source,recipe,modelShort:'krea2_turbo_fp8_scaled'},{...source,id:'other'}],
        selectedCheckpoint:'anima-base-v1.0.safetensors'});
      setAnyPaint(['Krea2AnyPaintEncode']);
      store.getState().openLightbox('source');
    }""")
    page.get_by_role("button", name="局部重绘 · E", exact=True).click()
    expect(confirm).to_contain_text("Krea2AnyPaintEncode")
    expect(confirm).to_contain_text("沿用已有重绘权重")
    expect(confirm).to_contain_text("krea2_turbo_fp8_scaled.safetensors")
    expect(dialog).to_have_count(0)
    expect(canvas).to_have_count(0)
    page.keyboard.press("ArrowRight")
    assert page.evaluate("store.getState().lightboxShotId==='source'")
    if os.getenv("EKAKI_TOOLS_SCREENSHOT"):
        page.screenshot(path=os.environ["EKAKI_TOOLS_SCREENSHOT"])
    confirm.get_by_role("button", name="否").click()
    expect(confirm).to_have_count(0)
    assert page.evaluate("store.getState().inpaintShotId===null && store.getState().lightboxShotId==='source' && installs.length===1 && jobs.length===6")
    page.evaluate("window.failInstall=true; store.setState({comfyInstallPath:''}); store.getState().openInpaint('source')")
    expect(confirm).to_contain_text("请选择本机 ComfyUI 安装目录")
    install.click()
    expect(install).to_be_visible()
    assert page.evaluate("installs.length===1")
    page.evaluate("window.chosenFolder='D:/test/ComfyUI'")
    install.click()
    expect(confirm.get_by_role("alert")).to_contain_text("下载校验失败")
    expect(dialog).to_have_count(0)
    page.evaluate("window.failInstall=false")
    install.click()
    expect(check).to_contain_text("重启 ComfyUI")
    expect(dialog).to_have_count(0)
    assert page.evaluate("""installs.length===3 && installs[2].adapter==='krea2_anypaint'
      && installs[2].endpoint==='http://127.0.0.1:8188' && installs[2].installPath==='D:/test/ComfyUI'""")
    page.evaluate("setAnyPaint([])")
    retry.click()
    expect(dialog).to_be_visible()
    assert page.evaluate("store.getState().lightboxShotId===null && jobs.length===6 && installs.length===3")
    print("PASS decline preserves lightbox, failed install retries, only verified tools open the editor")
    dialog.locator("summary").filter(has_text="精修设置").click()
    expect(dialog.locator("summary").filter(has_text="精修设置")).to_contain_text("Krea 2 AnyPaint")
    expect(dialog.get_by_label("局部分辨率")).not_to_be_visible()
    method.select_option("standard")
    expect(dialog.get_by_label("局部分辨率")).to_be_visible()
    detail.fill("correct the painted area")
    auto.uncheck()
    canvas.click()
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("!jobs[6].options.adapter && !jobs[6].options.lanpaint")
    page.evaluate("store.getState().openInpaint('source')")
    expect(dialog.locator("summary").filter(has_text="精修设置")).to_contain_text("Krea 2 AnyPaint")
    dialog.get_by_role("button", name="重构整手").click()
    expect(lora_mode).to_have_value("inherit")
    canvas.click()
    detail.fill("   ")
    expect(ai).to_be_disabled()
    detail.fill("只修指尖，拇指仍藏在袖子里")
    page.evaluate("window.completion = 'fingertips in soft light, the sleeve covers the thumb'")
    ai.click()
    expect(preview).to_have_value("fingertips in soft light, the sleeve covers the thumb")
    assert page.evaluate("""() => {
      const messages = calls.at(-1).messages;
      const input = JSON.parse(messages.at(-1).content[0].text);
      return input.detail === '只修指尖，拇指仍藏在袖子里' && input.target === '重构整手'
        && JSON.stringify(messages).includes('优先于部位预设') && jobs.length === 7;
    }""")
    dialog.get_by_role("button", name="放弃补全").click()
    expect(detail).to_have_value("只修指尖，拇指仍藏在袖子里")
    expect(submit).to_have_count(0)
    ai.click()
    expect(preview).to_be_visible()
    canvas.click(position={"x": 6, "y": 6})
    expect(preview).to_have_count(0)
    ai.click()
    expect(preview).to_be_visible()
    assert page.evaluate("calls.at(-1).messages.at(-1).content.filter(p=>p.type==='image_url').length===1")
    dialog.get_by_role("button", name="撤销").click()
    expect(preview).to_have_count(0)
    ai.click()
    expect(preview).to_be_visible()
    page.evaluate("window.completion = 'the sleeve fully conceals the thumb'")
    dialog.get_by_role("button", name="重新补全").click()
    expect(preview).to_have_value("the sleeve fully conceals the thumb")
    expect(detail).to_have_value("只修指尖，拇指仍藏在袖子里")
    assert page.evaluate("jobs.length === 7")
    detail.fill("画出清晰的拇指和虎口")
    expect(submit).to_have_count(0)
    page.evaluate("window.completion = 'a visible short thumb opposing four curved fingers'; window.priorCalls = calls.length")
    ai.click()
    expect(preview).to_have_value("a visible short thumb opposing four curved fingers")
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("""() => {
      const job=jobs[7], recipe=store.getState().shots[0].recipe;
      return job.options.adapter.id==='krea2_anypaint' && !job.options.lanpaint
        && calls.length===window.priorCalls+1 && job.prompt===window.completion
        && calls.at(-1).messages.at(-1).content.filter(p=>p.type==='image_url').length===2
        && JSON.stringify(calls.at(-1).messages).includes('画出清晰的拇指和虎口')
        && JSON.stringify(calls.at(-1).messages).includes('虎口分开拇指与食指')
        && JSON.stringify(job.options.loras)===JSON.stringify(store.getState().shots.find(s=>s.id==='source').recipe.loras)
        && !job.options.crop_size && job.denoise===1 && recipe.steps===8
        && recipe.cfg===1 && recipe.sampler==='euler' && recipe.scheduler==='simple';
    }""")
    print("PASS AnyPaint sees full image and selection, inherits source LoRAs, completes the thumb prompt once")
    page.evaluate("""() => {
      const source=store.getState().shots.find(s=>s.id==='source');
      const recipe={...source.recipe,customWorkflow:{outputId:'99',bindings:{positive:{}},changedFields:[]},
        seed:'18446744073709551615',vaeName:'qwen_image_vae.safetensors',workflowJson:'old face prompt',loras:[{filename:'ink.safetensors',enabled:true,category:'style',weight:1.2}]};
      const ipc=window.__TAURI_INTERNALS__, invoke=ipc.invoke;
      ipc.invoke=async(cmd,args)=>cmd==='prepare_auto_inpaint' ? {...recipe,workflowJson:'join old face prompt'} : invoke(cmd,args);
      store.setState({shots:[{...source,recipe}]});
      store.getState().openInpaint('source');
    }""")
    expect(dialog.locator("summary").filter(has_text="精修设置")).to_contain_text("Krea 2 AnyPaint")
    expect(dialog.get_by_text("fixture · 整图与选区")).to_be_visible()
    auto.uncheck()
    dialog.locator("summary").filter(has_text="精修设置").click()
    lora_mode.select_option("custom")
    dialog.get_by_label("ink.safetensors 权重").press("ArrowLeft")
    expect(dialog.get_by_label("ink.safetensors 权重")).not_to_have_value("1.2")
    lora_mode.select_option("inherit")
    detail.fill("hand holding a comb")
    canvas.click()
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("""() => {
      const job=jobs[8];
      return job.options.adapter.id==='krea2_anypaint' && !job.workflow_binding && job.workflow_json.includes('"seed":18446744073709551615')
        && !job.workflow_json.includes('old face prompt') && job.prompt==='hand holding a comb'
        && job.options.loras[0].weight===1.2 && job.options.loras[0].enabled;
    }""")
    print("PASS imported Krea recipe uses a clean adapter graph, exact 64-bit seed and style weight")
    page.evaluate("""() => {
      const ipc=window.__TAURI_INTERNALS__, invoke=ipc.invoke;
      ipc.invoke=async(cmd,args)=>{
        if (cmd!=='prepare_auto_inpaint') return invoke(cmd,args);
        const recipe=await invoke(cmd,args);
        return args.replacement ? {...recipe,loras:[],seed:'1'} : window.repaired ? recipe : {...recipe,clipName:'unrelated.safetensors'};
      };
      store.getState().openInpaint('source');
    }""")
    expect(check).to_contain_text("原图配套文本编码器")
    expect(dialog).to_have_count(0)
    page.evaluate("window.repaired=true")
    retry.click()
    dialog.locator("summary").filter(has_text="精修设置").click()
    dialog.get_by_label("重绘底模").select_option("unet::krea2_turbo_fp8_scaled.safetensors")
    expect(dialog.locator("summary").filter(has_text="精修设置")).to_contain_text("Krea 2 AnyPaint")
    detail.fill("")
    canvas.click()
    expect(ai).to_be_disabled()
    expect(submit).to_have_count(0)
    detail.fill("补上拇指")
    ai.click()
    submit.click()
    expect(dialog).not_to_be_visible()
    assert page.evaluate("jobs[9].options.adapter.id==='krea2_anypaint' && !jobs[9].workflow_binding && jobs[9].options.loras.length===0 && jobs[9].prompt===window.completion && JSON.stringify(calls.at(-1).messages).includes('补上拇指')")
    print("PASS incompatible encoder blocks entry, independent Krea base uses matching components")
    page.evaluate("""() => {
      const ipc=window.__TAURI_INTERNALS__, invoke=ipc.invoke;
      ipc.invoke=async(cmd,args)=>cmd==='prepare_auto_inpaint' ? null : invoke(cmd,args);
    }""")
    page.evaluate("""() => {
      const source=store.getState().shots.find(s=>s.id==='source');
      store.setState({comfyEnv:{...store.getState().comfyEnv,diffusion_models:[]}});
      store.getState().openInpaint('source');
    }""")
    expect(check).to_contain_text("原图底模")
    expect(dialog).to_have_count(0)
    print("PASS missing source model assets explain why submission is blocked")
    check.get_by_role("button", name="取消").click()
    page.evaluate("""() => {
      const shot=store.getState().shots.find(s=>s.id==='source');
      const recipe={...shot.recipe,checkpoint:'animagineXL40_v4Opt.safetensors',modelKind:'checkpoint'};
      const ipc=window.__TAURI_INTERNALS__, invoke=ipc.invoke;
      ipc.invoke=async(cmd,args)=>cmd==='prepare_auto_inpaint' ? {...recipe,nativeInpaint:window.native} : invoke(cmd,args);
      store.setState({comfyEnv:{...store.getState().comfyEnv,checkpoints:[recipe.checkpoint]}});
      store.getState().openInpaint('source');
    }""")
    expect(dialog).to_be_visible()
    dialog.get_by_label("关闭重绘弹窗").click()
    page.evaluate("window.native=true; window.missingCore=['LanPaint_KSampler']; store.getState().openInpaint('source')")
    expect(confirm).to_contain_text("animagineXL40_v4Opt.safetensors")
    expect(confirm).to_contain_text("LanPaint_KSampler")
    install.click()
    expect(check).to_contain_text("ComfyUI-Manager")
    assert page.evaluate("managerRequest.packageIds[0]==='LanPaint' && managerRequest.nodeTypes[0]==='LanPaint_KSampler' && installs.length===3")
    page.evaluate("window.missingCore=[]")
    retry.click()
    expect(dialog).to_be_visible()
    print("PASS final sampler overrides source metadata, Animagine avoids Anima tools, native LanPaint rechecks after Manager")
    dialog.get_by_label("关闭重绘弹窗").click()
    page.evaluate("""() => {
      const ipc=window.__TAURI_INTERNALS__, invoke=ipc.invoke;
      ipc.invoke=async(cmd,args)=>cmd==='prepare_auto_inpaint'
        ? {...await invoke(cmd,args),checkpoint:window.originalModel,nativeInpaint:false} : invoke(cmd,args);
      window.useCheckpoint=(name,installed,profile)=>{
        window.originalModel=name;
        window.modelProfile=profile;
        window.liveEnv={...store.getState().comfyEnv,checkpoints:[name],has_lanpaint:installed};
        store.getState().openInpaint('source');
      };
      useCheckpoint('XL/WAI-Ills-v12.safetensors',false);
    }""")
    expect(confirm).to_contain_text("XL/WAI-Ills-v12.safetensors")
    expect(confirm).to_contain_text("无需下载重绘权重")
    expect(confirm).to_contain_text("LanPaint_KSampler")
    expect(dialog).to_have_count(0)
    page.keyboard.press("Escape")
    expect(confirm).to_have_count(0)
    assert page.evaluate("managerCount===1 && installs.length===3 && store.getState().inpaintShotId===null")
    page.evaluate("useCheckpoint('我的底模.safetensors', false, 'sdxl_base')")
    expect(confirm).to_contain_text("我的底模.safetensors")
    assert page.evaluate("checkedModel===originalModel && managerCount===1")
    install.click()
    expect(check).to_contain_text("重启 ComfyUI")
    assert page.evaluate("managerCount===2 && managerRequest.packageIds.join()==='LanPaint' && managerRequest.nodeTypes.join()==='LanPaint_KSampler' && installs.length===3")
    page.evaluate("window.liveEnv.has_lanpaint=true")
    retry.click()
    expect(dialog.locator("summary").filter(has_text="精修设置")).to_contain_text("LanPaint")
    dialog.get_by_role("button", name="眼睛").click()
    expect(dialog.locator("summary").filter(has_text="精修设置")).to_contain_text("标准重绘")
    dialog.get_by_label("关闭重绘弹窗").click()
    for name in ["我的底模", "光辉", "IL_v2", "PonyV6", "ponyDiffusionV6XL", "NoobAI_XL"]:
        page.evaluate("name=>useCheckpoint(name+'.safetensors',true,name==='我的底模'?'sdxl_base':undefined)",name)
        expect(dialog.locator("summary").filter(has_text="精修设置")).to_contain_text("LanPaint")
        dialog.get_by_label("关闭重绘弹窗").click()
    page.evaluate("useCheckpoint('SDXL/hills.safetensors',false)")
    expect(dialog.locator("summary").filter(has_text="精修设置")).to_contain_text("标准重绘")
    assert page.evaluate("managerCount===2 && installs.length===3 && jobs.length===10")
    print("PASS Ills and renamed SDXL share one opt-in LanPaint install, Esc, restart, reuse and unknown model")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True, channel=os.getenv("PLAYWRIGHT_CHANNEL"))
    page = browser.new_page(viewport={"width": 1280, "height": 800}, reduced_motion="reduce")
    page.set_default_timeout(6000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    try:
        verify(page)
        assert not errors, errors
    finally:
        if errors:
            print(errors)
        browser.close()
