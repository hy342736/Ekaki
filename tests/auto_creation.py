"""Offline automatic creation and image transport regression. Pass a running Vite URL."""
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from lora_mix import install_fixture


def verify(page):
    page.route("http://comfy-output.localhost/**", lambda route: route.fulfill(path=Path("public/atelier-cover.webp")))
    install_fixture(page)
    button = lambda name: page.get_by_role("button", name=name, exact=True)
    page.evaluate("""() => {
      window.noPlan = true;
      window.originalFetch = window.fetch;
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (/^(?:blob|file):/i.test(url)) return Promise.reject(new TypeError('Failed to fetch'));
        return window.originalFetch.call(window, input, init);
      };
      const s = store.getState();
      store.setState({excludedContext:[],freshMix:undefined, characters:[{...s.characters[0],avatarUrl:'/atelier-cover.webp'}]});
      window.originalInvoke = __TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke = async (command,args) => {
        if(command==='fetch_llm_completion') await new Promise(resolve => window.release=resolve);
        return originalInvoke(command,args);
      };
    }""")
    page.locator('input[accept="image/*"][multiple]').set_input_files("public/atelier-cover.webp")
    page.wait_for_function("store.getState().draftAttachments[0]?.dataBase64")
    page.get_by_label("参考用途：").select_option("composition")
    page.get_by_label("Ekaki 对话输入框").fill("@角色/凛月 描述参考图")
    button("发送创作需求").click()
    page.wait_for_function("!!window.release")
    expect(page.get_by_label("移除参考图")).to_have_count(0)
    assert page.evaluate("store.getState().messages.at(-2).attachments.length===2")
    page.evaluate("release(); __TAURI_INTERNALS__.invoke=originalInvoke")
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("""() => {
      const text=JSON.stringify(calls[0]);
      return text.includes('角色卡封面图 2') && text.split('data:image/').length===3;
    }""")
    page.evaluate("store.getState().sendChatPrompt('你看懂刚刚那张图的效果了吗？')")
    assert page.evaluate("""() => {
      const pixels = body => JSON.stringify(body).match(/data:image[^"]+/g);
      return pixels(calls[0])?.length===2 && JSON.stringify(pixels(calls[0]))===JSON.stringify(pixels(calls.at(-1)))
        && !store.getState().messages.at(-2).attachments && !store.getState().draftAttachments.length;
    }"""), "Follow-up lost image content"
    page.evaluate("""async () => {
      let failOnce = true;
      __TAURI_INTERNALS__.invoke = async (command, args) => {
        if (command === 'fetch_llm_completion' && failOnce) {
          failOnce = false;
          throw new Error('simulated network blip');
        }
        return originalInvoke(command, args);
      };
      await store.getState().sendChatPrompt('再追问一次质感');
      const failed = store.getState().messages.at(-1);
      if (!failed?.isError || !failed.retryDraft) throw new Error('expected retryable error message');
      store.getState().retryFailedMessage(failed.id);
    }""")
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("""async () => {
      __TAURI_INTERNALS__.invoke = originalInvoke;
      window.fetch = window.originalFetch;
      const pixels = body => JSON.stringify(body).match(/data:image[^"]+/g);
      if (JSON.stringify(pixels(calls[0])) !== JSON.stringify(pixels(calls.at(-1)))) {
        throw new Error('Retried follow-up lost cached reference image pixels');
      }
      const { withImageRetryNonce } = await import('/src/lib/comfyOutput.ts');
      const retried = withImageRetryNonce('comfy-output://view?filename=a.png&_retry=1', 2);
      return retried === 'comfy-output://view?filename=a.png&_retry=2';
    }"""), "Failed retry or retry URL nonce check"
    page.get_by_role("button", name="本轮上下文，当前延续创作").click()
    previous = page.get_by_role("switch", name="使用上轮参考图")
    expect(previous).to_be_checked()
    expect(page.locator("[data-conversation-context] img")).to_have_count(2)
    previous.click()
    button("完成").click()
    page.evaluate("store.getState().sendChatPrompt('只看文字')")
    assert page.evaluate("!JSON.stringify(calls.at(-1)).includes('data:image/')")
    page.evaluate("store.getState().sendChatPrompt('再继续')")
    assert page.evaluate("!JSON.stringify(calls.at(-1)).includes('data:image/')")
    page.evaluate("""async () => {
      const s=store.getState();
      window.firstSession=s.activeSessionId;
      await s.sendChatPrompt('@角色/凛月 看看封面');
      s.createProject('独立工作区');
      s.setExcludedContext([]);
      await s.sendChatPrompt('看看有没有图');
    }""")
    assert page.evaluate("!JSON.stringify(calls.at(-1)).includes('data:image/')")
    page.evaluate("store.getState().selectSession(firstSession)")
    page.locator('input[accept="image/*"][multiple]').set_input_files("public/atelier-cover.webp")
    page.wait_for_function("store.getState().draftAttachments[0]?.dataBase64")
    page.evaluate("store.getState().sendChatPrompt('我换了一张图')")
    assert page.evaluate("JSON.stringify(calls.at(-1)).split('data:image/').length===2")
    page.evaluate("store.getState().sendChatPrompt('继续聊聊')")
    assert page.evaluate("!JSON.stringify(calls.at(-1)).includes('data:image/')")
    page.evaluate("store.getState().setExcludedContext(['history']);store.getState().sendChatPrompt('换主题')")
    assert page.evaluate("!JSON.stringify(calls.at(-1)).includes('data:image/')")
    print("PASS follow-up pixels, context preview, exclusion, new session and replacement")
    page.evaluate("""async () => {
      store.setState({messages:[],excludedContext:['card:rin']});
      await store.getState().sendChatPrompt('@角色/凛月 你好');
    }""")
    assert page.evaluate("!JSON.stringify(calls.at(-1)).includes('data:image/')")
    print("PASS sent image leaves composer before reply, model receives numbered card and attachment, excluded cover omitted")

    page.evaluate("""async () => {
      const s=store.getState();
      const shot={id:'current',sessionId:s.activeSessionId,title:'测试',round:1,modelShort:'fixture',status:'neutral',
        width:512,height:512,imageUrl:'/atelier-cover.webp',output:{filename:'result.png',subfolder:''},recipe:{positive:'landscape'}};
      store.setState({shots:[shot,{...shot,id:'foreign',sessionId:'other'}],excludedContext:[],messages:[]});
      window.reads=0;
      __TAURI_INTERNALS__.invoke=async (cmd,args)=>{
        if(cmd==='read_shot_reference'){reads++;return (await fetch('/atelier-cover.webp')).arrayBuffer()}
        return originalInvoke(cmd,args);
      };
      window.noPlan=false;window.viewId='current';window.turnStep=0;
      await s.sendChatPrompt('/gen 对比你生成的图，不要出图');
    }""")
    assert page.evaluate("""() => {
      const m=store.getState().messages.at(-1);
      return reads===1 && !jobs.length && !m.proposals && !m.isError &&
        JSON.stringify(calls.at(-1)).includes('data:image/') &&
        !JSON.stringify(m.agentRun.transcript).includes('"type":"image"');
    }""")
    page.evaluate("""async () => {
      window.viewId='foreign'; window.turnStep=0;
      await store.getState().sendChatPrompt('再看看图');
    }""")
    assert page.evaluate("reads===1 && store.getState().messages.at(-1).isError")
    page.evaluate(r"""() => {
      window.excludedPrevInvoke = __TAURI_INTERNALS__.invoke;
      window.excludedLlmCount = 0;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd !== 'fetch_llm_completion') return window.excludedPrevInvoke(cmd, args);
        const { request, channel } = args;
        calls.push(request.body);
        const n = ++window.excludedLlmCount;
        const delta = n % 2 === 1
          ? { role: 'assistant', tool_calls: [{ index: 0, id: 'excluded-read', type: 'function', function: { name: 'read_image', arguments: JSON.stringify({ id: 'current', includePixels: true }) } }] }
          : { role: 'assistant', content: '图片上下文已停用。' };
        const chunk = { id: 'excluded', object: 'chat.completion.chunk', created: 1, model: 'fixture',
          choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
        channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
        channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n') });
        channel.onmessage({ type: 'done' });
      };
    }""")
    for excluded, detail in ((["outputs"], "本轮已停用成图查看"), (["history", "preferences"], "本轮已停用图片与配方读取。")):
        page.evaluate("""async (excluded) => {
          window.viewId=null;window.noPlan=true;window.excludedLlmCount=0;store.setState({excludedContext:excluded});
          await store.getState().sendChatPrompt('这张图是什么？');
        }""", excluded)
        assert page.evaluate("""(detail) => {
          const m=store.getState().messages.at(-1);
          return calls.at(-1).tools.some(t=>t.function.name==='read_image') && reads===1
            && m.isError && m.content.includes(detail)
            && m.toolSteps?.some(s=>s.name==='read_image' && s.status==='error' && s.detail.includes(detail));
        }""", detail)
    page.evaluate("__TAURI_INTERNALS__.invoke = window.excludedPrevInvoke")
    page.evaluate("""async () => {
      window.viewId='current';window.turnStep=0;window.noPlan=false;store.setState({excludedContext:['history']});
      await store.getState().sendChatPrompt('再看看当前图');
    }""")
    assert page.evaluate("reads===1 && store.getState().messages.at(-1).isError")
    page.evaluate("window.viewId=null;window.noPlan=true;store.setState({shots:[],messages:[]})")
    print("PASS generated image pixels, no transcript image, cross-session rejection and context switches")

    page.evaluate(r"""() => {
      window.lastRun = () => store.getState().autoCreationRuns.at(-1);
      window.finish = () => store.getState().handleComfyCompleted({shot_id:lastRun().currentShotId,
        prompt_id:'fake'+jobs.length,image_url:'/atelier-cover.webp',folder_type:'output',filename:jobs.length+'.png',subfolder:'',duration_sec:1});
      window.fail = () => store.getState().handleComfyError({shot_id:lastRun().currentShotId,
        error:{title:'模拟失败',detail:'test',suggestion:'retry'}});
      window.plans = [];
      const s=store.getState();
      store.setState({selectedLoras:[{filename:'rin.safetensors',weight:0.72,locked:true,enabled:true,category:'character'}],
        messages:[{role:'user',id:'prev',sessionId:s.activeSessionId,content:'统一画风为极光旧梦',timestamp:'00:00'}],
        autoLoras:true,excludedContext:[],freshMix:undefined,comfyEndpoint:'http://127.0.0.1:8188',pipelineMode:'single_pass'});
      __TAURI_INTERNALS__.invoke=async (cmd,args)=>{
        if(cmd==='list_avoid_rules' && window.hold) await new Promise(resolve => window.resumeRules=resolve);
        if(cmd!=='fetch_llm_completion') return originalInvoke(cmd,args);
        const {channel,request}=args;
        plans.push(request.body);
        if (window.failuresLeft > 0) {
          window.failuresLeft--;
          throw new Error('模拟请求中断');
        }
        const dynText = request.body.messages.at(-1)?.content || '';
        const isMicroBatch = request.body.tools.some(t => t.function.name === 'micro_batch_seeds') && dynText.includes('"任务阶段":"plan_microbatch"');
        const name = isMicroBatch ? 'micro_batch_seeds' : request.body.tools[0].function.name;
        const params=name==='creation_checklist' ? {items:[
          {title:'角色立绘',promptDraft:'blue coat',fixedConstraints:'silver hair',variableNotes:'pose'},
          {title:'表情差分',promptDraft:'smile',dependsOnIndex:0,fixedConstraints:'silver hair',variableNotes:'emotion'}
        ]} : name==='series_bible' ? {
          title:'极光山景系列',worldSetting:'雪山与极光',characterAnchor:'silver hair, blue eyes',outfitAnchor:'blue coat',
          palette:'ice blue, midnight, warm gold',lightingFamily:'aurora rim light',medium:'anime illustration',
          locations:['山脊','冰湖','木屋','钟楼'],
          acts:[
            {index:1,name:'序幕',beat:'建立',location:'山脊',cameraAngle:'overhead',shotSize:'wide_env',timeOfDay:'golden'},
            {index:2,name:'推进',beat:'前行',location:'冰湖',cameraAngle:'low',shotSize:'full_body',timeOfDay:'blue_hour'},
            {index:3,name:'特写',beat:'凝望',location:'木屋',cameraAngle:'behind',shotSize:'closeup',timeOfDay:'indoor'},
            {index:4,name:'余韵',beat:'回眸',location:'钟楼',cameraAngle:'dutch',shotSize:'cowboy',timeOfDay:'night'},
          ]
        } : name==='micro_batch_seeds' ? {
          seeds: [1,2,3,4,5].map(slotIndex => ({slotIndex, scene:'场景'+slotIndex, action:'动作'+slotIndex, props:['道具'+slotIndex], mood:'轻快', hook:'钩子'+slotIndex, diffFrom:'不同'}))
        } : {positive:'mountain scene '+jobs.length,negative:'noise',steps:24,cfg:4,loras:[picks[jobs.length%2+1],{filename:'unknown'}],
          concept:{title:'山景'+jobs.length,scene:'mountain '+jobs.length,cameraAngle:'overhead',shotSize:'wide_env',actionProp:'walk '+jobs.length,lighting:'rim',timeOfDay:'golden'},
          ...(window.mixedSizeTask && (jobs.length%2===0 ? {width:1920,height:1080} : {width:1080,height:1920}) )};
        const delta={role:'assistant',tool_calls:[{index:0,id:'call',type:'function',function:{name,arguments:JSON.stringify(params)}}]};
        const chunk={id:'response',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason:'tool_calls'}]};
        channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
        channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')});
        channel.onmessage({type:'done'});
      };
    }""")
    button("自动创作").click()
    page.get_by_label("画幅尺寸", exact=True).select_option("1216×704")
    page.get_by_role("switch", name="二采").click()
    mode = page.get_by_label("自动创作方式")
    mode.select_option("series")
    page.get_by_label("导入创作清单文件").set_input_files({
        "name": "素材清单.md",
        "mimeType": "text/markdown",
        "buffer": "角色立绘\n表情差分\n事件 CG".encode(),
    })
    expect(page.get_by_label("Ekaki 对话输入框")).to_have_value("")
    expect(page.locator('[data-document-card="素材清单.md"]')).to_be_visible()
    expect(mode).to_have_value("checklist")
    page.evaluate("store.setState({ agentPermissionMode: 'auto' })")
    button("开始自动创作").click()
    approval_dialog = page.get_by_role("dialog", name="开始自动创作")
    expect(approval_dialog).to_be_visible()
    expect(approval_dialog.get_by_text("素材清单.md")).to_be_visible()
    assert page.evaluate("!document.querySelector('[role=\"dialog\"]')?.textContent?.includes('表情差分')")
    approval_dialog.get_by_role("button", name="仅允许这次", exact=True).click()
    page.wait_for_function("lastRun()?.status === 'awaiting_confirmation' || lastRun()?.error")
    assert page.evaluate("""() => {
      const run = lastRun();
      const userMsg = store.getState().messages.find(m => m.id === 'msg_user_' + run.id);
      const sentPayload = JSON.parse(plans.at(-1).messages.at(-1).content);
      return run.checklistFile?.name === '素材清单.md'
        && !userMsg.content.includes('表情差分')
        && userMsg.documents?.[0]?.name === '素材清单.md'
        && sentPayload.checklistFile?.content === '角色立绘\\n表情差分\\n事件 CG';
    }"""), page.evaluate("[lastRun()?.error, lastRun()?.status]")
    expect(page.locator('[data-user-document-card="素材清单.md"]')).to_be_visible()
    page.evaluate("""async () => {
      const run = lastRun();
      await store.getState().stopAutoCreation(run.id);
      store.getState().deleteAutoCreationRun(run.id);
      plans.length = 0;
      store.setState({ agentPermissionMode: 'full', autoCreationOpen: true });
    }""")
    mode.select_option("series")
    print("PASS importing a UTF-8 material checklist as a file card without pasting raw text")

    def start(request, count):
        page.get_by_label("Ekaki 对话输入框").fill(request)
        if count != "checklist":
            if count in (10, 50, "continuous"):
                page.get_by_label("自动创作数量").select_option(str(count))
            else:
                page.get_by_label("自动创作数量").select_option("custom")
                page.get_by_label("自定义生成数量").fill(str(count))
        button("开始自动创作").click()

    def queued():
        page.wait_for_function("lastRun().currentShotId || lastRun().error")
        assert page.evaluate("!!lastRun().currentShotId"), page.evaluate("lastRun().error")

    start("设计不同山景", 10)
    for index in range(10):
        queued()
        assert page.evaluate("jobs.length") == index + 1
        if index == 0:
            page.evaluate("store.setState({selectedLoras:[],pipelineMode:'single_pass',selectedComfyWorkflow:''})")
        page.evaluate("finish()")
        page.wait_for_function("i=>lastRun().completedCount===i", arg=index+1)
    assert page.evaluate("""lastRun().status==='completed' && new Set(lastRun().shotIds).size===10 &&
      jobs.every(j=>j.width===1216 && j.height===704 && j.single_image && j.steps===24 && j.cfg===4 &&
        j.pipeline_mode==='two_stage_hires' && j.lora_weight===0.72 && j.loras.length===1) &&
      new Set(jobs.map(j=>j.loras[0].filename)).size===2 && plans.every(p=>JSON.stringify(p).includes('极光旧梦')) &&
      lastRun().mode==='series' && !!lastRun().seriesBible && lastRun().conceptLedger.length===10 && JSON.stringify(plans.filter(p=>p.tools[0].function.name==='compiled_prompt')[0]).includes('主题系列')"""), page.evaluate("jobs[0]")
    print("PASS ten serial images, series bible, concept ledger, fixed settings, changing compatible LoRAs")
    assert page.evaluate("""() => {
      const compilePlans = plans.filter(p => {
        const dyn = p.messages.at(-1)?.content || '';
        return p.tools[0].function.name === 'compiled_prompt' && !dyn.includes('"任务阶段":"plan_microbatch"');
      });
      const staticInputs = compilePlans.map(p=>p.messages[1].content);
      const dynamicInputs = compilePlans.map(p=>p.messages.at(-1).content);
      const latest = dynamicInputs[9];
      const parsed = JSON.parse(latest);
      const shots = store.getState().shots;
      const prompts = lastRun().shotIds.slice(0, 9).map(id => shots.find(s=>s.id===id).recipe.positive.slice(0, 120));
      return compilePlans.length === 10
        && compilePlans.every(p=>p.messages[0].content===compilePlans[0].messages[0].content && JSON.stringify(p.tools)===JSON.stringify(compilePlans[0].tools))
        && staticInputs.every(s=>s===staticInputs[0] && s.includes('候选LoRA') && s.includes('系列总设') && !s.includes('已完成张数'))
        && dynamicInputs.every((s,i)=>JSON.parse(s).已完成张数===i)
        && dynamicInputs.every(s=>JSON.parse(s).创作方向.includes('系列总设'))
        && parsed.概念账本.length===9
        && parsed.近期已生成画面.length===0 && parsed.近期反馈.length===9
        && parsed.近期反馈.every(item => item.loras?.some(l=>l.filename==='rin.safetensors' && l.weight===0.72));
    }""")

    button("自动创作").click()
    page.evaluate("window.mixedSizeTask=true")
    start("城市壁纸横屏 1920x1080 与竖屏 1080x1920 各一张", 2)
    for index, expected in enumerate(((1920, 1080), (1080, 1920))):
        queued()
        assert page.evaluate("dims=>{const j=jobs.at(-1);return j.width===dims[0] && j.height===dims[1]}", arg=list(expected))
        page.evaluate("finish()")
        page.wait_for_function("i=>lastRun().completedCount===i", arg=index+1)
    assert page.evaluate("lastRun().status==='completed' && jobs[10].width===1920 && jobs[10].height===1080 && jobs[11].width===1080 && jobs[11].height===1920")
    assert page.evaluate("""plans.slice(-2).every(p=>{
      const staticText=p.messages[1].content;
      return staticText.includes('用户指定可选成图尺寸') && staticText.includes('候选LoRA');
    })""")
    page.evaluate("window.mixedSizeTask=false")
    print("PASS typed explicit pixels choose from the requested per-image sizes")

    button("自动创作").click()
    start("夜晚的城市", 50)
    queued()
    button("创作任务").click()
    button("暂停创作任务").click()
    page.evaluate("finish()")
    page.wait_for_function("lastRun().completedCount===1 && lastRun().status==='paused'")
    assert page.evaluate("jobs.length===13")
    button("调整后续创作").click()
    page.get_by_label("后续创作方向").fill("继续设计夜晚城市横屏壁纸，加入雨后霓虹反光")
    page.get_by_label("后续工作流").select_option("内置：Anima")
    page.get_by_label("后续最终宽度").fill("1920")
    page.get_by_label("后续最终高度").fill("1080")
    button("应用到后续").click()
    button("继续创作任务").click()
    queued()
    assert page.evaluate("jobs.at(-1).width===1920 && jobs.at(-1).height===1080 && lastRun().settings.workflowId==='内置：Anima' && JSON.stringify(plans.at(-1)).includes('雨后霓虹反光')"), page.evaluate("jobs.at(-1)")
    button("停止创作任务").click()
    page.wait_for_function("lastRun().status==='stopped'")
    button("创作任务").click()
    page.get_by_label("搜索创作任务").wait_for()
    page.get_by_role("button", name="展开成图").first.click()
    expect(page.get_by_role("button", name="收起成图").first).to_be_visible()
    page.get_by_role("button", name="在图库中查看").first.click()
    expect(page.get_by_text("本次任务 · 继续设计夜晚城市横屏壁纸，加入雨后霓虹反光")).to_be_visible()
    expect(page.locator('[aria-label="成图筛选"] button').first).to_have_text("全部1")
    button("本会话").click()
    assert page.evaluate("!store.getState().galleryRunId")
    button("创作任务").click()
    page.get_by_label("搜索创作任务").fill("不可能命中的任务")
    expect(page.get_by_text("没有找到符合条件的任务")).to_be_visible()
    page.get_by_label("搜索创作任务").fill("雨后霓虹反光")
    expect(page.get_by_role("button", name="展开成图")).to_have_count(1)
    assert page.evaluate("store.getState().autoCreationRuns.length===3")
    page.evaluate("window.shotCountBeforeDelete=store.getState().shots.length")
    page.once("dialog", lambda dialog: dialog.accept())
    page.get_by_role("button", name="删除任务记录：继续设计夜晚城市横屏壁纸，加入雨后霓虹反光").click()
    assert page.evaluate("store.getState().autoCreationRuns.length===2 && store.getState().shots.length===shotCountBeforeDelete")
    print("PASS task manager search, collapsed gallery, task gallery scope and record deletion while preserving images")
    button("新建任务").click()

    page.get_by_label("自动创作数量").select_option("custom")
    page.get_by_label("自定义生成数量").fill("18")
    page.get_by_label("Ekaki 对话输入框").fill("自定义数量测试，生成不同构图的城市夜景")
    button("开始自动创作").click()
    queued()
    assert page.evaluate("lastRun().count===18")
    button("创作任务").click()
    button("停止创作任务").click()
    page.wait_for_function("lastRun().status==='stopped'")
    page.once("dialog", lambda dialog: dialog.accept())
    page.get_by_role("button", name="删除任务记录：自定义数量测试，生成不同构图的城市夜景").click()
    assert page.evaluate("store.getState().autoCreationRuns.length===2")
    print("PASS custom count of 18 reaches the run queue")
    button("新建任务").click()

    mode.select_option("checklist")
    expect(page.get_by_text("按清单完成", exact=True)).to_be_visible()
    expect(page.get_by_label("自动创作数量")).to_have_count(0)
    page.evaluate("window.failuresLeft=5; window.beforeChecklist=plans.length; window.jobsBeforeChecklist=jobs.length")
    start("Galgame 素材表，统一银色背景", "checklist")
    page.wait_for_function("lastRun().status==='paused'",timeout=25000)
    assert page.evaluate("!lastRun().plan && plans.length===beforeChecklist+5 && jobs.length===jobsBeforeChecklist")
    button("继续").last.click()
    page.wait_for_function("lastRun().status==='awaiting_confirmation'")
    assert page.evaluate("plans.length===beforeChecklist+6 && jobs.length===jobsBeforeChecklist")
    print("PASS checklist pauses after five interrupted requests, resume still requires confirmation")
    assert page.evaluate("lastRun().count==='checklist' && !('targetCount' in JSON.parse(plans.at(-1).messages.at(-1).content))")
    button("创作任务").click()
    page.get_by_text("素材清单计划 · 2 项").click()
    page.get_by_label("提示词草稿").first.fill("blue coat in winter")
    assert page.evaluate("lastRun().status==='awaiting_confirmation' && jobs.length===jobsBeforeChecklist")
    button("确认计划").click()
    assert page.evaluate("lastRun().count===2")
    queued()
    assert page.evaluate("JSON.stringify(plans.at(-1)).includes('统一银色背景') && JSON.stringify(plans.at(-1)).includes('in winter')")
    page.evaluate("fail()")
    page.wait_for_function("lastRun().status==='paused' && lastRun().plan[0].status==='failed'")
    page.get_by_label("提示词草稿").nth(1).fill("blue coat in winter, rainy window light")
    assert page.evaluate("lastRun().plan[0].status==='failed' && lastRun().plan[1].promptDraft.includes('rainy window light')"), page.evaluate("lastRun().plan")
    button("重试").click()
    queued()
    assert page.evaluate("lastRun().currentPlanItemId==='item-1'")
    page.evaluate("finish()")
    page.wait_for_function("lastRun().currentPlanItemId==='item-2' && lastRun().currentShotId")
    assert page.evaluate("""async () => {
      const { stripCardPrefixes } = await import('/src/lib/tasteVocab.ts');
      const content = plans.at(-1).messages.at(-1).content;
      const parsed = JSON.parse(content);
      const shot = store.getState().shots.find(s=>s.id===lastRun().plan[0].shotId);
      const prompt = stripCardPrefixes(shot.recipe.positive, [], shot.recipe.injectedTriggers).slice(0, 350);
      return !parsed.创作方向 && parsed.已完成前置条目.length===1 && parsed.已完成前置条目[0].title==='角色立绘'
        && parsed.已完成前置条目[0].prompt===prompt && !prompt.includes('tr_rin') && parsed.近期已生成画面.length===0
        && parsed.近期反馈.length===1 && parsed.近期反馈[0].prompt==='同已完成前置条目#1'
        && content.split(prompt).length===2;
    }""")
    page.evaluate("fail()")
    button("跳过").click()
    page.wait_for_function("lastRun().status==='completed'")
    assert page.evaluate("lastRun().plan[1].status==='skipped' && lastRun().completedCount===1 && lastRun().count===2")
    page.get_by_role("button", name="展开成图").first.click()
    page.get_by_role("button",name="计划条目").click()
    expect(page.get_by_text("角色立绘",exact=True).last).to_be_visible()
    button("新建任务").click()
    mode.select_option("explore")
    print("PASS checklist auto-count, complete-plan stop, editable constraints, dependencies, retry and skip")

    page.evaluate("""() => {
      const s = store.getState();
      const shot = s.shots.find(x=>x.recipe);
      store.setState({shots:[
        {...shot,id:'foreign',sessionId:'other',recipe:{...shot.recipe,style:'别的会话的画风'}},
        {...shot,id:'local',status:'kept',recipe:{...shot.recipe,style:'本会话的画风',loras:[{filename:'style-note',category:'style',enabled:true,weight:1.2}]}},
        ...s.shots]});
      window.baseJobs=jobs.length; window.baseCalls=plans.length; window.failuresLeft=4;
    }""")
    mode.select_option("series")
    start("延续画风测试", "continuous")
    page.wait_for_function("!!lastRun().currentShotId",timeout=23000)
    assert page.evaluate("""plans.length===baseCalls+5 && jobs.length===baseJobs+1 &&
      JSON.stringify(plans.at(-1)).includes('本会话的画风') && JSON.stringify(plans.at(-1)).includes('style-note') &&
      !JSON.stringify(plans.at(-1)).includes('别的会话的画风')""")
    page.evaluate("window.failuresLeft=5; finish()")
    page.wait_for_function("lastRun().status==='paused'",timeout=23000)
    assert page.evaluate("lastRun().completedCount===1 && plans.length===baseCalls+10 && jobs.length===baseJobs+1 && lastRun().error.includes('连续 5 次')")
    page.evaluate("window.failuresLeft=1; void store.getState().resumeAutoCreation(lastRun().id)")
    page.wait_for_function("plans.length===baseCalls+11")
    page.evaluate("store.getState().pauseAutoCreation(lastRun().id)")
    page.wait_for_timeout(1200)
    assert page.evaluate("plans.length===baseCalls+11 && jobs.length===baseJobs+1")
    page.evaluate("store.getState().stopAutoCreation(lastRun().id)")
    print("PASS four failures recover, success resets, five pause, abort backoff and session style isolation")
    button("自动创作").click()
    mode.select_option("explore")
    page.evaluate("store.getState().setExcludedContext(['loras']); window.hold=true")
    start("不同的日出", "continuous")
    page.wait_for_function("!!window.resumeRules")
    n=page.evaluate("jobs.length")
    button("创作任务").click()
    button("暂停创作任务").click()
    page.evaluate("hold=false; resumeRules()")
    page.wait_for_timeout(250)
    assert page.evaluate("jobs.length") == n
    button("继续创作任务").click()
    queued()
    page.evaluate("finish()")
    page.wait_for_function("lastRun().completedCount===1 && lastRun().currentShotId")
    assert page.evaluate("JSON.parse(plans.at(-1).messages.at(-1).content).近期反馈.length===1 && JSON.parse(plans.at(-1).messages.at(-1).content).近期反馈.every(f=>!f.loras)")
    button("停止创作任务").click()
    assert page.evaluate("lastRun().status==='stopped'")
    page.evaluate("""async () => {
      const run=lastRun(), shot=store.getState().shots.find(s=>s.id===run.shotIds[0]);
      const settings={...run.settings,memoryInstructions:['[项目设定]\\n自选画风\\n[项目常驻画风预设]\\n画风预设：旧预设\\n标签系提示词：old','[长期喜好]\\n柔光']};
      store.getState().restoreAutoCreationRuns([{...run,settings,id:'restored',status:'running',completedCount:0,shotIds:[],currentShotId:shot.id}]);
      store.setState({comfyEndpoint:'https://example.invalid'});
      await store.getState().createAutoCreation('禁止远端提交',10);
    }""")
    page.wait_for_function("lastRun().completedCount===1")
    assert page.evaluate("lastRun().settings.memoryInstructions") == ['[项目设定]\n自选画风','[长期喜好]\n柔光']
    assert page.evaluate("lastRun().id==='restored' && lastRun().status==='paused' && !lastRun().currentShotId && lastRun().pausedByRestart")
    assert page.evaluate("jobs.length") == n+2
    print("PASS continuous mode, pause before submit, restart reconciliation and remote rejection")

    page.evaluate("""() => {
      store.getState().setExcludedContext([]);
      store.setState({
        comfyEndpoint: 'http://127.0.0.1:8188',
        selectedComfyWorkflow: '内置：Anima',
        selectedLoras: [{filename:'rin.safetensors',weight:0.72,locked:true,enabled:true,category:'character'}],
        autoLoras: true,
        visualProfile: undefined,
      });
    }""")
    page.evaluate("store.getState().createAutoCreation('光影层次丰富的街景', 3)")
    queued()
    page.evaluate("""() => {
      const id = lastRun().currentShotId;
      window.firstAestheticShotId = id;
      finish();
      store.getState().rateShot(id, 5);
      store.getState().toggleShotFeedback(id, '光影');
      store.setState({ visualProfile: '偏爱清透柔光' });
    }""")
    page.wait_for_function("lastRun().completedCount===1 && lastRun().currentShotId")
    assert page.evaluate("""async () => {
      const { stripCardPrefixes } = await import('/src/lib/tasteVocab.ts');
      const firstRequest = plans.at(-2);
      const request = plans.at(-1);
      const content = request.messages.at(-1).content;
      const parsed = JSON.parse(content);
      const shot1 = store.getState().shots.find(s=>s.id===firstAestheticShotId);
      const prompt1 = stripCardPrefixes(shot1.recipe.positive, [], shot1.recipe.injectedTriggers).slice(0, 350);
      const item = parsed.近期反馈?.[0];
      return request.messages[0].content === firstRequest.messages[0].content
        && request.messages[1].content === firstRequest.messages[1].content
        && JSON.stringify(request.tools) === JSON.stringify(firstRequest.tools)
        && !request.messages[0].content.includes('偏爱清透柔光')
        && JSON.stringify(parsed.个人审美建议 ?? []).includes('偏爱清透柔光')
        && parsed.近期已生成画面.length===0 && parsed.近期反馈.length===1
        && item.rating===5 && item.likedAs?.includes('光影') && item.prompt===prompt1 && !prompt1.includes('tr_rin')
        && item.loras?.some(l=>l.filename==='rin.safetensors' && l.weight===0.72)
        && content.split(prompt1).length===2;
    }""")
    page.evaluate("""() => {
      const id = lastRun().currentShotId;
      window.secondAestheticShotId = id;
      finish();
      store.getState().rateShot(id, 1);
      store.getState().toggleShotFeedback(id, '构图');
    }""")
    page.wait_for_function("lastRun().completedCount===2 && lastRun().currentShotId")
    assert page.evaluate("""async () => {
      const { stripCardPrefixes } = await import('/src/lib/tasteVocab.ts');
      const content = plans.at(-1).messages.at(-1).content;
      const parsed = JSON.parse(content);
      const shots = store.getState().shots;
      const s1 = shots.find(s=>s.id===firstAestheticShotId);
      const s2 = shots.find(s=>s.id===secondAestheticShotId);
      const prompt1 = stripCardPrefixes(s1.recipe.positive, [], s1.recipe.injectedTriggers).slice(0, 350);
      const prompt2 = stripCardPrefixes(s2.recipe.positive, [], s2.recipe.injectedTriggers).slice(0, 350);
      const [second, first] = parsed.近期反馈;
      return parsed.创作方向.includes('灵感抽卡') && parsed.近期已生成画面.length===0 && parsed.近期反馈.length===2
        && second.rating===1 && second.issues?.includes('构图') && second.prompt===prompt2 && !prompt2.includes('tr_rin')
        && first.rating===5 && first.likedAs?.includes('光影') && first.prompt===prompt1 && !prompt1.includes('tr_rin')
        && second.loras?.length>=1 && first.loras?.length>=1
        && content.split(prompt1).length===2 && content.split(prompt2).length===2;
    }""")
    page.evaluate("store.getState().stopAutoCreation(lastRun().id)")
    page.wait_for_function("lastRun().status==='stopped'")

    page.evaluate("store.getState().setExcludedContext(['preferences'])")
    page.evaluate("store.getState().createAutoCreation('无偏好去重测试', 2)")
    queued()
    page.evaluate("window.noPrefShotId = lastRun().currentShotId; finish()")
    page.wait_for_function("lastRun().completedCount===1 && lastRun().currentShotId")
    assert page.evaluate("""async () => {
      const { stripCardPrefixes } = await import('/src/lib/tasteVocab.ts');
      const request = plans.at(-1);
      const content = request.messages.at(-1).content;
      const parsed = JSON.parse(content);
      const shot = store.getState().shots.find(s=>s.id===noPrefShotId);
      const prompt = stripCardPrefixes(shot.recipe.positive, [], shot.recipe.injectedTriggers).slice(0, 350);
      return !request.messages[0].content.includes('偏爱清透柔光')
        && !('个人审美建议' in parsed)
        && !('近期反馈' in parsed) && !('创作方向' in parsed)
        && parsed.近期已生成画面.length===1 && parsed.近期已生成画面[0]===prompt && !prompt.includes('tr_rin')
        && content.split(prompt).length===2;
    }""")
    page.evaluate("store.getState().stopAutoCreation(lastRun().id)")
    page.wait_for_function("lastRun().status==='stopped'")

    page.evaluate("store.getState().createAutoCreation('无偏好素材清单', 'checklist', { mode: 'checklist' })")
    page.wait_for_function("lastRun().status==='awaiting_confirmation'")
    page.evaluate("store.getState().confirmAutoCreationPlan(lastRun().id)")
    queued()
    page.evaluate("finish()")
    page.wait_for_function("lastRun().currentPlanItemId==='item-2' && lastRun().currentShotId")
    assert page.evaluate("""async () => {
      const { stripCardPrefixes } = await import('/src/lib/tasteVocab.ts');
      const content = plans.at(-1).messages.at(-1).content;
      const parsed = JSON.parse(content);
      const shot = store.getState().shots.find(s=>s.id===lastRun().plan[0].shotId);
      const prompt = stripCardPrefixes(shot.recipe.positive, [], shot.recipe.injectedTriggers).slice(0, 350);
      return !('近期反馈' in parsed)
        && parsed.已完成前置条目.length===1 && parsed.已完成前置条目[0].prompt===prompt && !prompt.includes('tr_rin')
        && parsed.近期已生成画面.length===0
        && content.split(prompt).length===2;
    }""")
    page.evaluate("store.getState().stopAutoCreation(lastRun().id)")
    page.wait_for_function("lastRun().status==='stopped'")
    print("PASS deduplicated recent context, live aesthetics, ratings/issues/weights, and no-preferences dedup history")

    # Verify starting auto-creation from NEW_CREATION_EXCLUDED clears it and retains prior auto-creation request in recentRequests.
    page.evaluate("""async () => {
      const { NEW_CREATION_EXCLUDED } = await import('/src/lib/creativeMemory.ts');
      store.setState({ excludedContext: [...NEW_CREATION_EXCLUDED], inheritedCardIds: [], freshMix: undefined });
      await store.getState().createAutoCreation('云端持续创作第一轮', 2);
    }""")
    queued()
    assert page.evaluate("store.getState().excludedContext.length === 0"), page.evaluate("store.getState().excludedContext")
    page.evaluate("store.getState().stopAutoCreation(lastRun().id)")
    page.wait_for_function("lastRun().status==='stopped'")
    page.evaluate("""() => store.getState().createAutoCreation('接着上一轮加多种 LoRA', 1)""")
    queued()
    assert page.evaluate("""(() => {
      const reqs = lastRun().settings?.recentRequests ?? [];
      return reqs.some((r) => r.includes('云端持续创作第一轮'));
    })()"""), page.evaluate("lastRun().settings?.recentRequests")
    page.evaluate("store.getState().stopAutoCreation(lastRun().id)")
    page.wait_for_function("lastRun().status==='stopped'")
    print("PASS auto-creation exits NEW_CREATION_EXCLUDED and retains prior auto-creation request")

    # Verify gpt-6.3-astra Responses cache breakpoint & cross-shot turn_state reuse during auto-creation.
    page.evaluate(r"""() => {
      window.respRequests = [];
      window.prevInvoke = __TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'get_llm_settings' && args.role === 'planner') {
          const r = await prevInvoke(cmd, args);
          return {...r, config: {...r.config, api: 'openai-responses', model: 'gpt-6.3-astra', context_window: 128000}};
        }
        if (cmd !== 'fetch_llm_completion') return prevInvoke(cmd, args);
        const {request: q, channel: c} = args;
        respRequests.push(q);
        const n = respRequests.length;
        const item = {type:'function_call',name:'compiled_prompt',arguments:JSON.stringify({positive:'cache test '+n,negative:'',steps:20,cfg:4,loras:[]}),id:'fc_'+n,call_id:'call_'+n,status:'completed'};
        const response = {id:'resp_'+n,model:'gpt-6.3-astra',status:'completed',output:[item],usage:{input_tokens:1000,output_tokens:20,total_tokens:1020}};
        const events = [
          {type:'response.created',response:{...response,output:[],status:'in_progress'}},
          {type:'response.output_item.added',item:{...item,arguments:''}},
          {type:'response.output_item.done',item},{type:'response.completed',response},
        ];
        c.onmessage({type:'headers',status:200,content_type:'text/event-stream',turn_state:'auto-route-'+n});
        c.onmessage({type:'chunk',bytes:new TextEncoder().encode(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''))});
        c.onmessage({type:'done'});
      };
      store.setState({excludedContext:[], visualProfile:'旧档案'});
    }""")
    page.evaluate("store.getState().createAutoCreation('缓存断点测试', 2)")
    queued()
    page.evaluate("finish(); store.setState({ visualProfile: '新档案' })")
    page.wait_for_function("lastRun().completedCount===1 && lastRun().currentShotId")
    page.evaluate("finish()")
    page.wait_for_function("lastRun().status==='completed'")
    page.evaluate("""() => {
      const req = plans.filter(p => p.tools[0].function.name === 'compiled_prompt');
      window.respOnlyCheck = req.length;
    }""")
    page.evaluate("""() => {
      const c = respRequests.filter(r => r.body.tools?.[0]?.name === 'compiled_prompt');
      window.__respCompile = c;
    }""")
    assert page.evaluate("""() => {
      const c = window.__respCompile;
      if (c.length < 2) return false;
      const [r1, r2] = [c.at(-2), c.at(-1)];
      const static1 = r1.body.input.at(-2), dynamic1 = r1.body.input.at(-1);
      const static2 = r2.body.input.at(-2), dynamic2 = r2.body.input.at(-1);
      return r1.turn_state === null && r2.turn_state === 'auto-route-1'
        && static1.content[0].prompt_cache_breakpoint?.mode === 'explicit'
        && static2.content[0].prompt_cache_breakpoint?.mode === 'explicit'
        && static1.content[0].text === static2.content[0].text
        && !dynamic1.content[0].text.includes('新档案')
        && dynamic2.content[0].text.includes('新档案');
    }"""), page.evaluate("respRequests")
    page.evaluate("__TAURI_INTERNALS__.invoke = prevInvoke")
    print("PASS auto-creation explicit cache breakpoint, frozen static prefix across live ratings, and turn_state reuse")

    # Verify missing card LoRA approval only prompts once per auto-creation run.
    page.evaluate(r"""() => {
      window.missingCardPrompts = 0;
      const s = store.getState();
      const missingCard = {
        ...s.characters[0], id:'style-missing', kind:'style', name:'缺失卡片', triggerWord:'缺失卡片',
        portable:{schema_version:'1.0',type:'style',id:'style-missing',name:'缺失卡片',trigger_word:'缺失卡片',
          appearance_tags:[],negative_avoid:[],reference_images:[],
          loras:[{filename:'missing/nonexistent.safetensors',default_weight:0.5}]},
      };
      store.setState({
        characters:[missingCard], inheritedCardIds:[], excludedContext:[], agentPermissionMode:'ask',
        selectedLoras:[], autoLoras:true,
      });
    }""")
    page.evaluate("void store.getState().createAutoCreation('@画风卡/缺失卡片 连抽测试', 2)")
    page.get_by_role("button", name="仅允许这次").click()
    page.get_by_role("button", name="仅本次跳过").click()
    queued()
    page.evaluate("finish()")
    page.wait_for_function("lastRun().completedCount===1 && lastRun().currentShotId", timeout=8000)
    assert page.get_by_role("button", name="仅本次跳过").count() == 0
    page.evaluate("finish()")
    page.wait_for_function("lastRun().status==='completed'", timeout=8000)
    print("PASS auto-creation remembers skipped missing card LoRAs for the whole run")

    # Regression check for #17: creation_plan draft -> inline card -> userEdited lock -> zero-LLM pure confirm -> finite 2-item stop + frozen static prefix.
    page.evaluate(r"""() => {
      window.chatScript = [];
      window.chatPlanBodies = [];
      window.compileBodies = [];
      window.loraSearchHits = 0;
      window.exaCalls = 0;
      store.getState().createNewSession();
      localStorage.setItem('ekaki.webSearchMode', 'auto');
      window.dispatchEvent(new StorageEvent('storage', { key: 'ekaki.webSearchMode', newValue: 'auto' }));
      store.setState({
        comfyEndpoint: 'http://127.0.0.1:8188',
        comfyConnected: true,
        selectedComfyWorkflow: '内置：Anima',
        excludedContext: [],
        freshMix: undefined,
        agentPermissionMode: 'full',
      });
      window.jobsBeforeChatPlan = jobs.length;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'search_web') { exaCalls++; return []; }
        if (cmd === 'search_civitai_resources') {
          loraSearchHits++;
          return {
            items: [{
              id: 9012, name: 'Anime Wash', creator: 'artist_a', description: '<p>Anime wash</p>',
              downloads: 1200, likes: 340, tags: ['style'],
              versions: [{
                id: 4567, name: 'v1.0', base_model: 'Anima', description: '',
                trigger_words: ['anime_wash'], prompt_examples: [], published_at: '2026-10-01T00:00:00Z',
                preview_urls: [],
                files: [{ id: 8899, name: 'anime_wash.safetensors', size_kb: 51200, format: 'SafeTensor', precision: 'fp16', primary: true }],
              }],
            }],
            next_cursor: null,
          };
        }
        if (cmd !== 'fetch_llm_completion') return originalInvoke(cmd, args);
        const { channel, request } = args;
        const body = request.body;
        const isChecklist = body.tools?.some(t => t.function?.name === 'creation_checklist');
        const isCompile = body.tools?.some(t => t.function?.name === 'compiled_prompt');
        if (isCompile) {
          compileBodies.push(body);
          const idx = compileBodies.length;
          const params = { positive: 'scene ' + idx, negative: 'bad', steps: 20, cfg: 4, loras: [] };
          const chunk = { id: 'c' + idx, object: 'chat.completion.chunk', created: 1, model: 'fixture',
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc' + idx, type: 'function', function: { name: 'compiled_prompt', arguments: JSON.stringify(params) } }] }, finish_reason: 'tool_calls' }] };
          channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
          channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n') });
          channel.onmessage({ type: 'done' });
          return;
        }
        if (isChecklist) {
          const params = { items: [
            { title: '第1页', promptDraft: 'morning town', fixedConstraints: 'watercolor', variableNotes: 'wide' },
            { title: '第2页', promptDraft: 'sunset hill', dependsOnIndex: 0, fixedConstraints: 'watercolor', variableNotes: 'close' },
          ] };
          const chunk = { id: 'cl', object: 'chat.completion.chunk', created: 1, model: 'fixture',
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tcl', type: 'function', function: { name: 'creation_checklist', arguments: JSON.stringify(params) } }] }, finish_reason: 'tool_calls' }] };
          channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
          channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n') });
          channel.onmessage({ type: 'done' });
          return;
        }
        chatPlanBodies.push(body);
        const next = chatScript.shift() || { text: 'done' };
        const delta = next.tool
          ? { role: 'assistant', tool_calls: [{ index: 0, id: 'ct_' + chatPlanBodies.length, type: 'function', function: { name: next.tool, arguments: JSON.stringify(next.args) } }] }
          : { role: 'assistant', content: next.text };
        const chunk = { id: 'ch_' + chatPlanBodies.length, object: 'chat.completion.chunk', created: 1, model: 'fixture',
          choices: [{ index: 0, delta, finish_reason: next.tool ? 'tool_calls' : 'stop' }] };
        channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
        channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n') });
        channel.onmessage({ type: 'done' });
      };
      chatScript.push(
        { tool: 'creation_plan', args: { op: 'draft', brief: '2 页小漫画', count: 2 } },
        { text: '已生成 2 页小漫画清单卡。' },
      );
    }""")
    page.evaluate("store.getState().sendChatPrompt('帮我整理一份 2 页小漫画清单')")
    page.wait_for_function("!store.getState().agentControllers.size && lastRun().origin === 'chat'")
    run_id = page.evaluate("lastRun().id")
    inline_card = page.locator(f'[data-inline-plan-card="{run_id}"]')
    expect(inline_card).to_be_visible()
    inline_card.get_by_label("提示词草稿").first.fill("user edited morning town")
    assert page.evaluate("lastRun().plan[0].userEdited === true && lastRun().revision === 2")

    page.evaluate("""() => {
      chatScript.push(
        { tool: 'creation_plan', args: { op: 'revise', patch: [{ op: 'update', key: 'item-1', promptDraft: 'ai overwrite' }] } },
        { text: '无法覆盖你手改过的第 1 页。' },
      );
    }""")
    page.evaluate("store.getState().sendChatPrompt('把第 1 页改成雪夜')")
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("""() => {
      const m = store.getState().messages.at(-1);
      const errStep = m.toolSteps?.find(s => s.name === 'creation_plan' && s.status === 'error');
      return !!errStep && errStep.detail.includes('手改') && lastRun().plan[0].promptDraft === 'user edited morning town';
    }""")

    # Pure confirm bypasses LLM completely and finishes finitely after exactly 2 shots.
    page.evaluate("window.chatCallsBeforeConfirm = chatPlanBodies.length;")
    page.evaluate("store.getState().sendChatPrompt('确认')")
    assert page.evaluate("chatPlanBodies.length === chatCallsBeforeConfirm && lastRun().status === 'running' && lastRun().count === 2")
    queued()
    page.evaluate("finish()")
    page.wait_for_function("lastRun().completedCount === 1 && lastRun().currentShotId")
    page.evaluate("finish()")
    page.wait_for_function("lastRun().status === 'completed'")
    assert page.locator(f'[data-inline-plan-card="{run_id}"]').count() == 1
    assert page.evaluate("""(runId) => {
      const msgs = store.getState().messages;
      const planMsg = msgs.find(m => m.planRunId === runId);
      const execMsg = msgs.find(m => m.id === 'msg_auto_' + runId);
      return jobs.length === jobsBeforeChatPlan + 2
        && compileBodies.length === 2
        && compileBodies[0].messages[1].content === compileBodies[1].messages[1].content
        && planMsg?.content === '已生成 2 页小漫画清单卡。'
        && (execMsg?.shotIds?.length ?? 0) === 2;
    }""", run_id), page.evaluate("(runId) => [jobs.length, jobsBeforeChatPlan, compileBodies.length, store.getState().messages.find(m => m.planRunId === runId)?.content, store.getState().messages.find(m => m.id === 'msg_auto_' + runId)?.shotIds?.length]", run_id)
    print("PASS #17 inline creation_plan card, userEdited lock, zero-LLM pure confirm, finite 2-item stop & frozen checklist static prefix")

    # Regression check for #17: search_loras satisfies needsSources when user asks for LoRA web search.
    page.evaluate("""() => {
      window.exaCalls = 0;
      window.loraSearchHits = 0;
      chatScript.push(
        { tool: 'search_loras', args: { query: 'anime illustration', baseModel: 'Anima' } },
        { tool: 'list_resources', args: { kind: 'loras' } },
        { tool: 'draw', args: { variants: [{ title: '日系插画', rationale: 'test', positive: 'anime girl', loras: [] }] } },
        { text: '已联网检索 LoRA 并给出方案。' },
      );
    }""")
    page.evaluate("store.getState().sendChatPrompt('重新设计一套 lora 配方，请你联网搜索')")
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("""() => {
      const m = store.getState().messages.at(-1);
      return !m.isError && loraSearchHits === 1 && exaCalls === 0 && m.proposals?.length === 1;
    }"""), page.evaluate("store.getState().messages.at(-1)")
    print("PASS #17 search_loras satisfies LoRA web search requirement without hitting Exa")

    # Regression check for #18: unattended auto-creation retries transient errors up to 5 times, recovers, and pauses on exhaustion.
    page.evaluate(r"""() => {
      store.getState().createNewSession();
      store.setState({
        comfyEndpoint: 'http://127.0.0.1:8188',
        comfyConnected: true,
        selectedComfyWorkflow: '内置：Anima',
        excludedContext: [],
        freshMix: undefined,
        agentPermissionMode: 'full',
      });
      window.transientAutoFailures = 2;
      window.transientAutoHits = 0;
      window.jobsBeforeRetryTest = jobs.length;
      const prevInvoke = __TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'check_comfy_health') {
          return { connected: true, endpoint: 'http://127.0.0.1:8188', managed_by_ekaki: false, comfy_version: '0.3.0' };
        }
        if (cmd === 'inspect_workflow_topology') {
          throw new Error('mock topology unavailable');
        }
        if (cmd === 'compile_model_recipe' && window.transientAutoFailures > 0) {
          window.transientAutoFailures--;
          window.transientAutoHits++;
          throw new Error('读取 ComfyUI 工作流 krea工作流.json 失败：error decoding response body');
        }
        return prevInvoke(cmd, args);
      };
    }""")
    page.evaluate("void store.getState().createAutoCreation('海边暮色测试', 3)")
    page.wait_for_function("lastRun().status === 'running' && !!lastRun().currentShotId", timeout=15000)
    assert page.evaluate("transientAutoHits === 2 && jobs.length === jobsBeforeRetryTest + 1"), page.evaluate("[transientAutoHits, jobs.length, jobsBeforeRetryTest, lastRun()]")
    page.evaluate("finish()")
    page.wait_for_function("lastRun().completedCount === 1 && !!lastRun().currentShotId", timeout=8000)
    page.evaluate("window.transientAutoFailures = 6; window.transientAutoHits = 0; finish()")
    page.wait_for_function("lastRun().status === 'paused'", timeout=38000)
    assert page.evaluate("""() => {
      const run = lastRun();
      return transientAutoHits === 6
        && run.completedCount === 2
        && (run.error ?? '').includes('自动重试 5 次')
        && !run.currentShotId;
    }"""), page.evaluate("[transientAutoHits, lastRun().status, lastRun().completedCount, lastRun().error]")
    page.evaluate("window.transientAutoFailures = 0; void store.getState().resumeAutoCreation(lastRun().id)")
    page.wait_for_function("lastRun().status === 'running' && !!lastRun().currentShotId", timeout=8000)
    page.evaluate("finish()")
    page.wait_for_function("lastRun().status === 'completed' && lastRun().completedCount === 3", timeout=8000)
    print("PASS #18 auto-creation retries transient decoding errors 5x, recovers, pauses on exhaust and resumes cleanly")

    # Regression check for #19 (Scheme A): auto-creation accepts reference images, analyzes ONCE via reference_visual_brief,
    # freezes referenceBrief identically across shots in staticRequest without resending image bytes or storing base64 in settings.
    page.evaluate(r"""() => {
      store.getState().createNewSession();
      store.setState({
        comfyEndpoint: 'http://127.0.0.1:8188',
        comfyConnected: true,
        selectedComfyWorkflow: '内置：Anima',
        excludedContext: [],
        freshMix: undefined,
        agentPermissionMode: 'full',
        autoCreationOpen: true,
      });
      window.refBriefCalls = [];
      window.refCompileCalls = [];
      const prevInvoke = __TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'check_comfy_health') {
          return { connected: true, endpoint: 'http://127.0.0.1:8188', managed_by_ekaki: false, comfy_version: '0.3.0' };
        }
        if (cmd === 'inspect_workflow_topology') {
          throw new Error('mock topology unavailable');
        }
        if (cmd !== 'fetch_llm_completion') return prevInvoke(cmd, args);
        const { channel, request } = args;
        const body = request.body;
        const isRefBrief = body.tools?.some(t => t.function?.name === 'reference_visual_brief');
        if (isRefBrief) {
          refBriefCalls.push(body);
          const params = {
            styleCues: 'expressive dry brushwork, rough teal-pink rim light, textured paper grain',
            compositionGuardrails: '严禁照抄参考图机位、姿势与背景构图，每张必须更换新视角和场景。',
            summary: '已提取粗笔触与冷暖边缘光，排除原图构图。',
          };
          const chunk = { id: 'rb1', object: 'chat.completion.chunk', created: 1, model: 'fixture',
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'trb1', type: 'function', function: { name: 'reference_visual_brief', arguments: JSON.stringify(params) } }] }, finish_reason: 'tool_calls' }] };
          channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
          channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n') });
          channel.onmessage({ type: 'done' });
          return;
        }
        if (body.tools?.some(t => t.function?.name === 'compiled_prompt')) {
          refCompileCalls.push(body);
          const idx = refCompileCalls.length;
          const params = { positive: 'fresh scene ' + idx + ', expressive dry brushwork', negative: 'bad', steps: 20, cfg: 4, loras: [] };
          const chunk = { id: 'rc' + idx, object: 'chat.completion.chunk', created: 1, model: 'fixture',
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'trc' + idx, type: 'function', function: { name: 'compiled_prompt', arguments: JSON.stringify(params) } }] }, finish_reason: 'tool_calls' }] };
          channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
          channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n') });
          channel.onmessage({ type: 'done' });
          return;
        }
        return prevInvoke(cmd, args);
      };
    }""")
    page.locator('input[accept="image/*"][multiple]').set_input_files("public/atelier-cover.webp")
    page.wait_for_function("store.getState().draftAttachments[0]?.dataBase64")
    mode.select_option("explore")
    page.get_by_label("自动创作数量").select_option("custom")
    page.get_by_label("自定义生成数量").fill("2")
    page.get_by_label("Ekaki 对话输入框").fill("重点还原这种笔触，不要和原图构图一样")
    page.get_by_role("button", name="开始自动创作", exact=True).click()
    page.wait_for_function("lastRun()?.status === 'running' && !!lastRun().currentShotId", timeout=10000)
    page.evaluate("finish()")
    page.wait_for_function("lastRun().completedCount === 1 && !!lastRun().currentShotId", timeout=10000)
    page.evaluate("finish()")
    page.wait_for_function("lastRun().status === 'completed'", timeout=10000)
    assert page.evaluate("""() => {
      const run = lastRun();
      const userMsg = store.getState().messages.find(m => m.id === 'msg_user_' + run.id);
      const refHasImage = JSON.stringify(refBriefCalls[0] ?? '').includes('data:image/');
      const compileHasNoImage = refCompileCalls.every(c => !JSON.stringify(c).includes('data:image/'));
      const sameStaticPrefix = refCompileCalls.length >= 2 && refCompileCalls.every(c => c.messages[1].content === refCompileCalls[0].messages[1].content);
      const briefInStatic = refCompileCalls[0]?.messages[1]?.content.includes('expressive dry brushwork');
      const noBase64InSettings = !JSON.stringify(run.settings).includes('dataBase64') && !JSON.stringify(run.settings).includes('data:image/');
      return refBriefCalls.length === 1
        && refHasImage
        && compileHasNoImage
        && sameStaticPrefix
        && briefInStatic
        && noBase64InSettings
        && (userMsg?.attachments?.length ?? 0) === 1
        && !userMsg?.attachments?.[0]?.dataBase64
        && store.getState().draftAttachments.length === 0;
    }"""), page.evaluate("[refBriefCalls.length, refCompileCalls.length, lastRun().settings?.referenceBrief]")
    print("PASS #19 auto-creation Scheme A reference image: one-time VLM brief, frozen static prefix, zero image resend & no base64 stored")


if __name__ == "__main__":
    with sync_playwright() as p:
        browser=p.chromium.launch()
        page=browser.new_page(viewport={"width":1280,"height":800})
        page.set_default_timeout(6500)
        errors=[]
        page.on("pageerror", lambda error: errors.append(error.stack))
        try:
            verify(page)
            assert not errors, errors
        except Exception:
            print(errors, page.locator("body").inner_text()[:700])
            raise
        finally:
            browser.close()
