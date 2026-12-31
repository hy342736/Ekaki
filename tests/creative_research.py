"""Offline search, visual references, routing and automatic creation. Pass the Vite URL."""
from playwright.sync_api import sync_playwright
from lora_mix import install_fixture


def verify(page):
    install_fixture(page)
    page.evaluate(r"""async () => {
      const ipc = __TAURI_INTERNALS__, invoke = ipc.invoke;
      window.mode = await import(performance.getEntriesByType('resource').find(e=>e.name.includes('/src/lib/webSearchMode.ts')).name);
      window.requestsSeen = [];
      window.steps = [];
      window.llm = [];
      window.native = [];
      const thumb = document.createElement('canvas').toDataURL('image/jpeg').split(',')[1];
      ipc.invoke = async (cmd,args) => {
        if (['search_web','search_images','search_prompt_examples','read_webpage'].includes(cmd)) {
          requestsSeen.push({cmd,...args});
          if(args.query==='empty') return [];
          if(args.query==='limited') throw new Error('限频');
          if(args.query==='pending') await new Promise(resolve=>window.releaseSearch=resolve);
          if(cmd==='read_webpage') return 'PAGE_PRIVATE_EXCERPT';
          if(cmd==='search_prompt_examples') return [{title:'Lanterns',creator:'demo',url:'https://pixai.art/artwork/123',
            prompt:'PAIRED_EXCERPT',orientation:'portrait',thumbnail:document.createElement('canvas').toDataURL('image/webp').split(',')[1]}];
          if(cmd==='search_images') return [{title:'Night',creator:'demo',license:'CC0',url:'https://example.org/art',thumbnail:thumb}];
          return [{title:'Light',url:'https://example.org/light',snippet:'WEB_PRIVATE_EXCERPT'}];
        }
        if(cmd!=='fetch_llm_completion') return invoke(cmd,args);
        const {channel,request}=args, body=request.body;
        const send = (text,type) => {
          channel.onmessage({type:'headers',status:200,content_type:type});
          channel.onmessage({type:'chunk',bytes:new TextEncoder().encode(text)});
          channel.onmessage({type:'done'});
        };
        if(body.tools?.[0]?.type==='web_search') {
          native.push(request);
          return send(JSON.stringify({output:[{type:'web_search_call',status:'completed'},
            {type:'message',content:[{type:'output_text',text:'blue shadows [1]\nwarm light [2]',annotations:[
              {type:'url_citation',title:'Blue',url:'https://example.org/blue',start_index:13},
              {type:'url_citation',title:'Warm',url:'https://example.org/warm',start_index:28},
              {type:'url_citation',title:'Bad',url:'javascript:void(0)'}]}]}]}),'application/json');
        }
        llm.push(body);
        const name=body.tools?.[0]?.function.name;
        const step=name==='compiled_prompt' ? [name,{positive:'warm edge light '+jobs.length,loras:[],steps:24,cfg:4}] : steps.shift();
        const delta=step ? {role:'assistant',tool_calls:[{index:0,id:'call'+llm.length,type:'function',
          function:{name:step[0],arguments:JSON.stringify(step[1])}}]} : {role:'assistant',content:'暖色侧逆光映在发梢 [1]'};
        const chunk={id:'reply',object:'chat.completion.chunk',created:1,model:'fixture',
          choices:[{index:0,delta,finish_reason:step?'tool_calls':'stop'}]};
        send('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n','text/event-stream');
      };
      store.setState({agentPermissionMode:'full',messages:[],shots:[],excludedContext:[],freshMix:undefined,
        selectedLoras:[{filename:'rin.safetensors',weight:0.72,locked:true,enabled:true,category:'character'}],
        comfyEndpoint:'http://127.0.0.1:8188',pipelineMode:'single_pass'});
      window.send = (text) => store.getState().sendChatPrompt(text);
      window.last = () => store.getState().messages.at(-1);
      window.run = () => store.getState().autoCreationRuns.at(-1);
      window.finish = () => store.getState().handleComfyCompleted({shot_id:run().currentShotId,
        prompt_id:'fake'+jobs.length,image_url:'/atelier-cover.webp',folder_type:'output',filename:jobs.length+'.png',subfolder:'',duration_sec:1});
    }""")
    page.get_by_role('button',name='联网模式：自动').click()
    page.get_by_role('menuitemradio',name='关闭').click()
    assert page.evaluate("""async () => localStorage.getItem('ekaki.webSearchMode')==='off'
      && await send('/search lighting')===false && await send('请联网搜一下构图')===false && !requestsSeen.length""")
    page.get_by_role('button',name='联网模式：关闭').click()
    page.get_by_role('menuitemradio',name='自动').click()
    assert page.evaluate("mode.getWebSearchMode()==='auto'"), page.evaluate("[mode.getWebSearchMode(),localStorage.getItem('ekaki.webSearchMode')]")
    assert page.evaluate("""() => {
      const d=mode.webSearchDecision;
      window.dispatchEvent(new StorageEvent('storage',{key:'ekaki.webSearchMode',newValue:'always'}));
      return mode.getWebSearchMode()==='auto' && d('设计一张海报',true)==='optional' &&
        d('不清楚再联网搜索服饰细节')==='optional' && d('请联网查官方原画')==='required' &&
        d('我不清楚，请帮我联网查官方原画')==='required' &&
        d('不要联网，画一张海报',true)==='none' &&
        ['不用上网','不要在网上查','不需要网络搜索','只用本地 LoRA','查找我的图库','no web search','搜索C站'].every(t=>d(t)==='none');
    }""")
    assert page.evaluate("""() => {
      mode.setWebSearchMode('auto');
      const d=mode.webSearchDecision;
      return d('找几张摄影参考图')==='optional' && d('最近流行的视觉设计')==='optional'
        && d('找些法典社区的提示词案例')==='optional' && d('画一张街景')==='none' && d('联网查画风，再搭配本地 LoRA')==='required';
    }""")
    assert page.evaluate("""async () => {
      const count=llm.length;
      await send('帮我画一张雷电影的侧逆光壁纸，按已有构图和技能设计。');
      const body=JSON.stringify(llm.at(-1));
      return llm.length===count+1 && !requestsSeen.length && !last().isError && !last().webSources
        && body.includes('load_toolkit') && !body.includes('search_images')
        && !body.includes('资料足够就直接回答或设计') && !body.includes('本轮用户明确要求联网检索');
    }"""), page.evaluate('last().content')
    print('PASS mode migration, opt-out, optional research without a preflight or mandatory sources')
    assert page.evaluate(r"""async () => {
      await send('/search rin portrait');
      await send('/search D:\\private\\picture.png');
      await send('/search 凛月');
      return !requestsSeen.length && last().isError;
    }""")
    for _ in range(2):
        page.evaluate("""async () => {
          steps.push(['search_web',{query:'light study'}],['read_webpage',{id:1}],['search_web',{query:'city night',type:'images'}]);
          await send('请联网查询城市灯光，找参考图');
        }""")
        assert page.evaluate("last().webSources?.length===2 && !last().isError"), page.evaluate("last().content")
    assert page.evaluate("""requestsSeen.length===3 && requestsSeen[1].url==='https://example.org/light'
      && JSON.stringify(llm.at(-1)).includes('PAGE_PRIVATE_EXCERPT')
      && JSON.stringify(llm.at(-1)).includes('data:image/jpeg')
      && !JSON.stringify(store.getState().messages).includes('/9j/') && !store.getState().shots.length""")
    page.get_by_text('网页来源 · 2').last.click()
    assert page.locator('details[open] img').last.evaluate('img=>img.naturalWidth>0')
    page.evaluate("send('怎么设计街景？')")
    assert page.evaluate("!/(PRIVATE_EXCERPT|data:image)/.test(JSON.stringify(llm.at(-1)))")
    assert page.evaluate("""async () => {
      steps.push(['search_web',{query:'historical costume museum'}]);
      await send('如不清楚再联网搜索，按博物馆记录核实服饰年代');
      return requestsSeen.at(-1).query==='historical costume museum' && last().webSources?.length===1 && !last().isError;
    }"""), page.evaluate('last().content')
    print('PASS optional missing fact lookup, public query guard, source numbers, cache, visual payload, preview and replay isolation')
    for _ in range(2):
        page.evaluate("""async () => {
          steps.push(['search_web',{query:'city night',type:'images',source:'pixai'}]);
          await store.getState().sendChatPrompt('请联网找些有成图的提示词案例',{generationOverrides:{width:1920,height:1080}});
        }""")
        assert page.evaluate("""last().webSources?.[0]?.url==='https://pixai.art/artwork/123'
          && requestsSeen.at(-1).orientation==='landscape' && JSON.stringify(llm.at(-1)).includes('画幅不同')
          && /PAIRED_EXCERPT/.test(JSON.stringify(llm.at(-1))) && JSON.stringify(llm.at(-1)).includes('data:image/jpeg')
          && requestsSeen.filter(r=>r.cmd==='search_prompt_examples').length===1
          && !JSON.stringify(last()).includes('data:image')"""), page.evaluate("last().content")
    page.evaluate("send('简单归纳一下')")
    assert page.evaluate("!/(PAIRED_EXCERPT|data:image)/.test(JSON.stringify(llm.at(-1)))")
    assert page.evaluate("""async () => {
      steps.push(['search_web',{query:'rin portrait',type:'images',source:'pixai'}]);
      await send('请联网找法典案例');
      return last().isError && requestsSeen.filter(r=>r.cmd==='search_prompt_examples').length===1;
    }""")
    print('PASS same-query source isolation, paired prompt and preview, privacy guard, no visual replay')
    assert page.evaluate("""async () => {
      const {supportsNativeSearch,nativeWebSearch}=await import('/src/lib/nativeWebSearch.ts');
      const config={api:'openai-responses',model:'gpt-4.1',base_url:'https://api.openai.com/v1'};
      if(!supportsNativeSearch({config}) || supportsNativeSearch({config:{...config,base_url:'https://relay.example/v1'}})) return false;
      const refs=await nativeWebSearch({id:'demo',config},'lighting');
      return refs.length===2 && refs[0].snippet==='blue shadows [1]' && refs[1].snippet==='warm light [2]'
        && native[0].body.input==='lighting' && !native[0].body.store && native[0].body.max_tool_calls===1;
    }""")
    assert page.evaluate("""async () => {
      const {researchTaste}=await import('/src/lib/aestheticMemory.ts');
      const messages=[{id:'x',webSources:[{title:'web'}]}];
      const makeShot=(id,rating,status,positive,issues)=>({id,messageId:'x',rating,status,issues,recipe:{positive}});
      // Single rated shot must stay empty under EB-Lift minimum sample threshold (nEff >= 6).
      if(researchTaste([makeShot('one',5,'kept','backlight, film grain')],messages)) return false;
      const preferShots=[
        ...Array.from({length:8},(_,i)=>makeShot('p'+i,5,'kept','backlight, film grain')),
        ...Array.from({length:8},(_,i)=>makeShot('b'+i,2,'dropped','flat light')),
      ];
      if(!researchTaste(preferShots,messages).includes('逆光')) return false;
      const avoidShots=[
        ...Array.from({length:8},(_,i)=>makeShot('a'+i,1,'kept','backlight, film grain',['质感'])),
        ...Array.from({length:8},(_,i)=>makeShot('g'+i,5,'kept','flat light')),
      ];
      if(!researchTaste(avoidShots,messages).includes('少用')) return false;
      const defectOnly=Array.from({length:8},(_,i)=>makeShot('d'+i,1,'kept','backlight',['局部瑕疵']));
      return !researchTaste(defectOnly,messages);
    }""")
    print('PASS simulated native search routing, line citations and live rating changes')
    page.evaluate("""async () => {
      steps.push(['search_web',{query:'empty'}]);
      await send('请联网搜一下海报');
    }""")
    assert page.evaluate("last().isError && last().content.includes('未找到') && !jobs.length")
    page.evaluate("""async () => {
      steps.push(['search_web',{query:'lighting for portraits'}]);
      await store.getState().createAutoCreation('联网查找逆光技法，画两张人像',2,{mode:'series',width:1216,height:704,pipelineMode:'single_pass'});
    }""")
    page.wait_for_function("run().currentShotId || run().error")
    assert page.evaluate("run().currentShotId && run().settings.researchBrief.includes('侧逆光')"), page.evaluate("run()")
    page.evaluate("finish()")
    page.wait_for_function("jobs.length===2 && run().currentShotId===jobs[1].shot_id")
    assert page.evaluate("""llm.slice(-2).every(body=>JSON.stringify(body).includes('暖色侧逆光映在发梢'))
      && requestsSeen.filter(r=>r.query==='lighting for portraits').length===1
      && jobs.every(job=>job.width===1216 && job.height===704 && job.lora_weight===0.72 && job.lora_name==='rin.safetensors' && job.pipeline_mode==='single_pass')"""), page.evaluate("jobs")
    page.evaluate("finish()")
    page.wait_for_function("run().status==='completed'")
    page.evaluate("""async () => {
      steps.push(['search_web',{query:'limited'}]);
      await store.getState().createAutoCreation('联网查找配色后绘制',2);
    }""")
    assert page.evaluate("run().status==='failed' && jobs.length===2")
    print('PASS empty mandatory search, one brief for two designs, locked size/LoRA, failure before submission')
    page.evaluate("""async () => {
      store.setState({autoLoras:false});
      steps.push(['draw',{variants:[{title:'premature',positive:'premature'}]}]);
      await send('联网查找光影，然后直接生成');
    }""")
    assert page.evaluate("jobs.length===2 && last().isError && last().content.includes('先查')")
    page.evaluate("""async () => {
      steps.push(['search_web',{query:'limited',type:'images'}]);
      await store.getState().createAutoCreation('找几张构图参考图，画山林',1);
    }""")
    page.wait_for_function("run().currentShotId || run().error")
    assert page.evaluate("jobs.length===3 && !run().settings.researchBrief && run().currentShotId")
    page.evaluate('finish()')
    page.wait_for_function("run().status==='completed'")
    page.evaluate("""() => {
      steps.push(['search_web',{query:'pending'}]);
      window.pendingRun=store.getState().createAutoCreation('联网查找晨雾技法，设计风景',2);
    }""")
    page.wait_for_function("!!window.releaseSearch")
    page.evaluate("""async () => {
      await store.getState().stopAutoCreation(run().id);
      releaseSearch();
      await pendingRun;
    }""")
    assert page.evaluate("run().status==='stopped' && !last().webSources && jobs.length===3")
    page.evaluate("""async () => {
      window.beforeLocal = [llm.length,requestsSeen.length];
      await store.getState().createAutoCreation('雷电影，夜樱与灯笼，按现有画风设计一张横屏壁纸',1);
    }""")
    page.wait_for_function("run().currentShotId || run().error")
    assert page.evaluate("jobs.length===4 && llm.length===beforeLocal[0]+1 && requestsSeen.length===beforeLocal[1] && !run().settings.researchBrief")
    page.evaluate("finish()")
    page.wait_for_function("run().status==='completed'")
    print('PASS no research calls for a routine batch, premature submission rejected, rate limit and cancellation')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(9000)
        verify(page)
        browser.close()
