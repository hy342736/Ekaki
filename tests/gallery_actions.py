"""Run with a Vite URL. Only Tauri commands are simulated."""
import os
import sys
from playwright.sync_api import expect, sync_playwright


with sync_playwright() as pw:
    browser = pw.chromium.launch(channel=os.getenv('PLAYWRIGHT_CHANNEL'), headless=True)
    page = browser.new_page(viewport={'width': 1280, 'height': 800})
    page.route('https://fonts.googleapis.com/**', lambda r: r.abort())
    page.goto(sys.argv[1], wait_until='networkidle')
    page.set_default_timeout(5000)
    page.evaluate("""async () => {
      const url = performance.getEntriesByType('resource').find(e=>e.name.includes('/src/stores/studioStore.ts')).name;
      window.store = (await import(url)).useStudioStore;
      window.state = store.getState;
      window.calls = [];
      window.__TAURI_INTERNALS__ = {invoke: async (cmd, args) => {
        calls.push({cmd,args});
        if(cmd==='list_llm_services') return {services:[],active_id:null};
        if(cmd==='get_llm_settings') return null;
        if(cmd==='delete_avoid_rule' && window.rejectDelete) throw new Error('测试删除失败');
        if(cmd==='queue_txt2img') return {prompt_id:'test-job',workflow_json:'{}'};
        if(cmd==='read_shot_reference') return (await fetch('/atelier-cover.webp')).arrayBuffer();
        return [];
      }};
      const session = state().sessions.find(s=>s.id===state().activeSessionId);
      const shot = {id:'a',sessionId:session.id,imageUrl:'/atelier-cover.webp',title:'海岸',modelShort:'Anima',
        comfyEndpoint:'http://127.0.0.1:8188',
        recipe:{positive:'coast',negative:'',steps:20,cfg:4,loras:[],width:512,height:704,
          checkpoint:'anima.safetensors',supportsNegative:false},
        status:'neutral',round:1,durationSec:1,width:512,height:704,output:{filename:'a.png',subfolder:''}};
      store.setState({sessions:[session,{...session,id:'old',title:'山水'}],sessionTab:'gallery',
        messages:[{id:'m',sessionId:'old',role:'assistant',content:'已出图',shotIds:['b']}],
        shots:[shot,{...shot,id:'b',sessionId:'old',messageId:'m',recipe:{...shot.recipe,positive:'snow'},title:'雪山',output:{filename:'b.png',subfolder:''}}],
        heroShotId:'a',outputView:'grid',avoidRules:[]});
    }""")

    def statuses():
        return page.evaluate('state().shots.map(x=>x.status)')

    page.get_by_text('全部图库', exact=True).click()
    mountain = page.get_by_alt_text('雪山')
    stars = page.get_by_role('group', name='成图评分').last
    stars.get_by_role('button', name='5 分', exact=True).click()
    assert page.evaluate('state().shots.map(s=>s.rating)') == [None,5]
    assert statuses() == ['neutral','neutral']
    mountain.click()
    dialog = page.get_by_role('dialog',name='成图详情灯箱')
    expect(dialog.get_by_role('button', name='5 分', exact=True)).to_have_attribute('aria-pressed','true')
    expect(dialog.get_by_text('无 LoRA 均分 5.0 · 1 张', exact=True)).to_be_visible()
    dialog.get_by_role('button', name='2 分', exact=True).click()
    expect(dialog.get_by_text('无 LoRA 均分 2.0 · 1 张', exact=True)).to_be_visible()
    page.evaluate('''() => {
      const b=state().shots[1];
      const second={model:'checkpoint::detail',loras:[{filename:'detail.safetensors',enabled:true,weight:0.7}]};
      store.setState({shots:[...state().shots,{...b,id:'second',rating:4,recipe:{...b.recipe,composition:{second}}}]});
    }''')
    expect(dialog.get_by_text('无 LoRA 均分 2.0 · 1 张', exact=True)).to_be_visible()
    page.evaluate("state().openLightbox('second')")
    expect(dialog.get_by_text('组合均分 4.0 · 1 张', exact=True)).to_be_visible()
    page.evaluate("store.setState({shots:state().shots.slice(0,2)})")
    page.evaluate('state().closeLightbox()')
    expect(stars.get_by_role('button', name='2 分', exact=True)).to_have_attribute('aria-pressed','true')
    stars.get_by_role('button', name='2 分', exact=True).click()
    assert page.evaluate('state().shots.map(s=>s.rating)') == [None,None]
    print('PASS individual ratings, changing in detail and clearing without affecting keep status')
    mountain.hover()
    page.keyboard.press('k')
    assert statuses() == ['neutral', 'kept'], statuses()
    search = page.get_by_label('搜索成图提示词或底模')
    search.fill('不存在')
    search.press('Tab')
    page.keyboard.press('k')
    assert statuses() == ['neutral', 'kept']
    search.fill('雪山')
    search.press('Tab')
    page.keyboard.press('k')
    assert statuses() == ['neutral', 'neutral']
    print('PASS gallery targets filtered work across sessions and ignores empty results')
    mountain.hover()
    page.keyboard.press('x')
    assert statuses() == ['neutral', 'dropped']
    assert page.evaluate("!calls.some(c=>c.cmd==='add_avoid_rule') && !state().avoidRules.length")
    page.evaluate("""() => store.setState({avoidRules:[
        {id:'linked',source:'rejected_shot',shot_id:'b',text:'silver hair'},
        {id:'manual',source:'manual',text:'fog'},
        {id:'other',source:'rejected_shot',shot_id:'a',text:'rain'}]})""")
    page.evaluate("window.rejectDelete=true")
    page.keyboard.press('k')
    expect(page.get_by_text('无法移除这张图的旧雷区',exact=False)).to_be_visible()
    assert statuses() == ['neutral', 'dropped'] and page.evaluate('state().avoidRules.length===3')
    page.evaluate("window.rejectDelete=false;calls.length=0")
    page.keyboard.press('k')
    page.wait_for_function("state().shots[1].status==='kept'")
    assert page.evaluate("state().avoidRules.map(x=>x.id)") == ['manual','other']
    assert page.evaluate("calls.filter(c=>c.cmd==='delete_avoid_rule').map(c=>c.args.id)") == ['linked']
    print('PASS discard creates no rule, keeping clears only the matching old rule')
    search.fill('')
    page.mouse.move(2,2)
    page.locator('[data-gallery-shot="b"] button[aria-label="同配方重抽"]').first.focus()
    page.keyboard.press('e')
    assert page.evaluate("state().inpaintShotId") == 'b'
    page.evaluate("state().closeInpaint();store.setState({comfyConnected:true})")
    mountain.hover()
    page.keyboard.press('r')
    page.wait_for_function("calls.some(c=>c.cmd==='queue_txt2img')")
    assert page.evaluate("state().shots[0].sessionId==='old' && state().shots[0].recipe.positive==='snow'")
    print('PASS keyboard focus and hover target the correct sessions for inpaint and reroll')
    page.evaluate("""() => {
        calls.length=0;
        state().toggleKeepShot('b');
        window.home=state().activeSessionId;
        store.setState({composerDraft:'未完成草稿',sendMode:'comfy'});
        state().openLightbox('b');
    }""")
    revise = page.get_by_role('button',name='带入对话续改',exact=True)
    revise.click()
    assert page.evaluate("[state().activeSessionId,state().sessionTab,state().sendMode]") == ['old','chat','agent']
    composer = page.get_by_label('Ekaki 对话输入框')
    expect(composer).to_have_value('')
    page.evaluate("state().openLightbox('b')")
    revise.click()
    assert page.evaluate("state().draftAttachments.map(i=>i.shotId)") == ['b']
    page.evaluate("state().selectSession(home)")
    expect(composer).to_have_value('未完成草稿')
    assert page.evaluate("!state().draftAttachments.length")
    page.evaluate("state().selectSession('old')")
    assert page.evaluate("state().draftAttachments.map(i=>i.shotId)") == ['b']
    composer.fill('给山顶加上白云')
    composer.press('Enter')
    page.wait_for_function("state().messages.at(-1).isError")
    assert page.evaluate("state().messages.at(-2).content") == '给山顶加上白云'
    assert page.evaluate("calls.filter(c=>c.cmd==='read_shot_reference').map(c=>c.args.filename)") == ['b.png']
    assert page.evaluate("!calls.some(c=>c.cmd==='queue_txt2img')")
    print('PASS cross-session revision attaches the selected original once, preserves drafts and exits direct mode')
    page.evaluate("""() => {
      const api={...state().shots.at(-1),id:'api',output:{source:'image-api',filename:'api.png',subfolder:''}};
      store.setState({shots:[api,...state().shots]});
      state().openLightbox('api');
    }""")
    expect(revise).to_be_disabled()
    page.close()

    page = browser.new_page()
    page.route('https://fonts.googleapis.com/**', lambda r: r.abort())
    page.add_init_script("""window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      convertFileSrc: () => '/atelier-cover.webp',
      invoke: async (cmd, args) => {
        if (cmd === 'get_setup_state') return {skipped:true,completed:false};
        if (cmd === 'get_network_settings') return {proxy_enabled:false,proxy_url:null};
        if (cmd === 'list_llm_services') return {services:[],active_id:null};
        if (cmd === 'load_studio_library') return JSON.parse(sessionStorage.library || 'null');
        if (cmd === 'save_studio_library') {
          const {library,galleryUnchanged}=args;
          if (galleryUnchanged) library.gallery=JSON.parse(sessionStorage.library || '{}').gallery;
          sessionStorage.library=JSON.stringify(library);
        }
        return [];
      }
    }""")
    page.goto(sys.argv[1], wait_until='networkidle')
    page.evaluate("""async () => {
      const url=performance.getEntriesByType('resource').find(e=>e.name.includes('/src/stores/studioStore.ts')).name;
      const store=(await import(url)).useStudioStore;
      const sessionId=store.getState().activeSessionId;
      store.setState({visualProfile:'横屏偏好柔光',messages:[{id:'msg',sessionId,role:'assistant',content:'已出图',shotIds:['rated']}],
        shots:[{id:'rated',messageId:'msg',sessionId,title:'海岸',modelShort:'Anima',imageUrl:'/atelier-cover.webp',
          comfyEndpoint:'http://127.0.0.1:18317',output:{filename:'test.png',subfolder:''},
          status:'neutral',round:1,durationSec:1,width:512,height:704}]});
    }""")
    score = page.get_by_role('group', name='成图评分').get_by_role('button', name='4 分', exact=True)
    score.click(timeout=5000)
    assert page.evaluate("JSON.parse(sessionStorage.library).gallery[0].rating===4 && !sessionStorage.library.includes('imageUrl')")
    page.reload(wait_until='networkidle')
    expect(score).to_have_attribute('aria-pressed','true')
    studio_store = """async () => {
      const url=performance.getEntriesByType('resource').find(e=>e.name.includes('/src/stores/studioStore.ts')).name;
      window.store=(await import(url)).useStudioStore;
      return store.getState().visualProfile;
    }"""
    assert page.evaluate(studio_store) == '横屏偏好柔光'
    page.evaluate("store.setState({visualProfile:undefined})")
    page.wait_for_function("!JSON.parse(sessionStorage.library).preferences.visualProfile")
    low = page.get_by_role('group', name='成图评分').get_by_role('button', name='2 分', exact=True)
    low.click()
    defect = page.get_by_role('group', name='不满意的地方').get_by_role('button', name='局部瑕疵')
    defect.click()
    page.wait_for_function("JSON.parse(sessionStorage.library).gallery[0].issues?.includes('局部瑕疵')")
    page.reload(wait_until='networkidle')
    expect(defect).to_have_attribute('aria-pressed','true')
    assert page.evaluate(studio_store) is None
    print('PASS saving and clearing the visual profile survive a reload independently of ratings')
    low.click()
    page.wait_for_function("!JSON.parse(sessionStorage.library).gallery[0].issues && !JSON.parse(sessionStorage.library).gallery[0].rating")
    page.reload(wait_until='networkidle')
    expect(low).to_have_attribute('aria-pressed','false')
    print('PASS workspace save and reload preserve the rating and its removal without image data')
    browser.close()
