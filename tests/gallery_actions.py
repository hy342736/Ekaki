"""Run with a Vite URL. Only Tauri commands are simulated."""
import os
import re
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

    # Regression checks for #2 (grid card figcaption overlap), #3 (opaque top toast), #4 (Orca message navigator), #5 (share export reveal).
    page.set_viewport_size({'width': 1360, 'height': 860})
    page.evaluate(studio_store)
    page.evaluate("""() => {
      const s = store.getState();
      const sid = s.activeSessionId;
      const base = s.shots[0];
      const shots = Array.from({length: 6}, (_, i) => ({
        ...base, id: 'grid_'+i, sessionId: sid, status: 'neutral', rating: i === 2 ? 4 : undefined,
        likedAs: i === 2 ? ['构图'] : undefined, width: 1920, height: 1080, seed: 1924647400 + i,
        modelShort: 'krea2_turbo_fp8_scaled',
        recipe: {positive: 'cinematic anime wallpaper '+i, negative: '', steps: 8, cfg: 1, width: 1920, height: 1080, loras: [], checkpoint: 'krea2_turbo_fp8_scaled.safetensors', supportsNegative: false, workflowJson: '{}'},
      }));
      store.setState({shots, sessionTab: 'gallery', outputView: 'grid'});
    }""")
    page.wait_for_selector('[data-gallery-shot="grid_0"]')
    assert page.evaluate("""() => {
      const card = document.querySelector('[data-gallery-shot="grid_0"] figcaption');
      const meta = card.children[0].getBoundingClientRect();
      const controls = card.children[1].getBoundingClientRect();
      return meta.bottom <= controls.top + 1 && meta.height < 60 && meta.width > 120;
    }"""), 'grid card metadata overlapped rating row'
    print('PASS #2 grid card metadata stays on its own row without overlapping rating stars')

    page.evaluate("store.getState().showToast('已将 3 版方案全部提交队列', 'keep')")
    toast = page.get_by_role('status').first
    expect(toast).to_be_visible()
    assert page.evaluate("""() => {
      const el = document.querySelector('[role="status"]');
      const rect = el.getBoundingClientRect();
      const bg = getComputedStyle(el).backgroundColor;
      return rect.top < 120 && !bg.includes('rgba(');
    }"""), 'toast must sit at top with opaque backing'
    print('PASS #3 global toast sits near top with opaque backing')

    page.evaluate("store.getState().openLightbox('grid_0')")
    dialog = page.get_by_role('dialog', name='成图详情灯箱')
    share_btn = dialog.get_by_role('button', name='分享导出', exact=True)
    share_btn.click()
    expect(share_btn).to_have_attribute('aria-expanded', 'true')
    expect(share_btn).to_have_class(re.compile(r'\bborder-primary\b'))
    expect(dialog.get_by_text('选择要带走的内容', exact=True)).to_be_in_viewport()
    page.evaluate("store.getState().closeLightbox()")
    print('PASS #5 share export button highlights and scrolls subpanel into view')

    page.evaluate("""() => {
      const sid = store.getState().activeSessionId;
      const msgs = [];
      for (let i = 1; i <= 10; i++) {
        msgs.push({id: 'u_'+i, sessionId: sid, role: 'user', content: (i === 2 ? '目标历史句：海边黄昏' : '第 '+i+' 条测试消息 ') + '补充内容 '.repeat(25), timestamp: '22:0'+Math.min(i,9)});
        msgs.push({id: 'a_'+i, sessionId: sid, role: 'assistant', content: '回复内容 '.repeat(45), timestamp: '22:0'+Math.min(i,9)});
      }
      store.setState({sessionTab: 'chat', messages: msgs});
    }""")
    nav = page.get_by_test_id('chat-message-navigator')
    expect(nav).to_be_visible()
    nav.hover()
    search = nav.get_by_label('筛选你的消息')
    expect(search).to_be_visible()
    search.fill('海边黄昏')
    target_row = nav.get_by_role('dialog').get_by_role('button', name='目标历史句：海边黄昏', exact=False)
    expect(target_row).to_be_visible()
    target_row.click()
    page.wait_for_timeout(300)
    assert page.evaluate("""() => {
      const el = document.querySelector('[data-user-message-id="u_2"] > div');
      return !!el && el.className.includes('ring-2');
    }""")
    print('PASS #4 chat message navigator displays, filters, jumps and highlights target user bubble')

    # Regression check for #9: one-click dropped cleanup (default delete local files) & batch removal (default keep local files).
    page.evaluate("""() => {
      window.deletedPayloads = [];
      const origInvoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'delete_shot_files') {
          window.deletedPayloads.push(args.targets);
          return { deleted: args.targets.length, missing: 0, skipped_remote_or_unknown: 0, failed: 0 };
        }
        return origInvoke(cmd, args);
      };
      const s = store.getState();
      const sid = s.activeSessionId;
      const base = s.shots[0];
      store.setState({
        sessionTab: 'gallery',
        outputView: 'grid',
        shots: [
          { ...base, id: 'keep_1', sessionId: sid, status: 'kept', output: { filename: 'keep_1.png', subfolder: 'ekaki' } },
          { ...base, id: 'drop_1', sessionId: sid, status: 'dropped', output: { filename: 'drop_1.png', subfolder: 'ekaki' } },
          { ...base, id: 'drop_2', sessionId: sid, status: 'dropped', output: { filename: 'drop_2.png', subfolder: 'ekaki' } },
          { ...base, id: 'shared_drop', sessionId: sid, status: 'dropped', output: { filename: 'keep_1.png', subfolder: 'ekaki' } },
        ],
      });
    }""")
    cleanup_btn = page.get_by_role('button', name='清理已弃用 (3)', exact=True)
    expect(cleanup_btn).to_be_visible()
    cleanup_btn.click()
    cleanup_dialog = page.get_by_role('dialog', name='清理已弃用成图')
    chk = cleanup_dialog.get_by_role('checkbox')
    expect(chk).to_be_checked()
    cleanup_dialog.get_by_role('button', name='确认清理并删原图', exact=True).click()
    page.wait_for_function("store.getState().shots.length === 1")
    assert page.evaluate("""() => {
      const files = (deletedPayloads[0] || []).map(x => x.filename).sort();
      return store.getState().shots[0].id === 'keep_1'
        && files.length === 2
        && files[0] === 'drop_1.png' && files[1] === 'drop_2.png';
    }"""), page.evaluate("deletedPayloads")
    expect(page.get_by_role('button', name='清理已弃用', exact=False)).to_have_count(0)

    page.get_by_role('button', name='批量管理', exact=True).click()
    page.get_by_role('button', name='选中成图', exact=True).click()
    page.get_by_role('button', name='移出 (1)', exact=True).click()
    batch_dialog = page.get_by_role('dialog', name='移出选中成图')
    expect(batch_dialog.get_by_role('checkbox')).not_to_be_checked()
    batch_dialog.get_by_role('button', name='仅移出图库记录', exact=True).click()
    page.wait_for_function("store.getState().shots.length === 0")
    assert page.evaluate("deletedPayloads.length === 1")
    print('PASS #9 one-click dropped cleanup deletes unreferenced local files and batch remove defaults to keeping files')

    # Regression check for #10: deleting rated shots archives lightweight tasteMemories across reload.
    page.evaluate("""() => {
      store.setState({
        tasteMemories: [],
        shots: [
          {
            id: 'arch_pos', sessionId: store.getState().activeSessionId, title: '高分删图',
            modelShort: 'krea2', width: 1920, height: 1080, round: 1, durationSec: 1,
            imageUrl: '/atelier-cover.webp', comfyEndpoint: 'http://127.0.0.1:8188',
            status: 'kept', rating: 5, likedAs: ['光影'],
            output: { filename: 'arch_pos.png', subfolder: 'ekaki' },
            recipe: {
              id: 'rp', checkpoint: 'krea2.safetensors', modelKind: 'unet',
              positive: 'cinematic rim lighting night harbor', negative: '', steps: 8, cfg: 1,
              sampler: 'euler', width: 1920, height: 1080, seed: 1, loraName: '', loraWeight: 0,
              loras: [{ filename: 'krea2/good_style.safetensors', weight: 0.7, category: 'style', enabled: true }],
            },
          },
          {
            id: 'arch_neg', sessionId: store.getState().activeSessionId, title: '低分删图',
            modelShort: 'krea2', width: 1920, height: 1080, round: 2, durationSec: 1,
            imageUrl: '/atelier-cover.webp', comfyEndpoint: 'http://127.0.0.1:8188',
            status: 'dropped', rating: 1, issues: ['画风'],
            output: { filename: 'arch_neg.png', subfolder: 'ekaki' },
            recipe: {
              id: 'rn', checkpoint: 'krea2.safetensors', modelKind: 'unet',
              positive: 'flat muted lighting', negative: '', steps: 8, cfg: 1,
              sampler: 'euler', width: 1920, height: 1080, seed: 2, loraName: '', loraWeight: 0,
              loras: [{ filename: 'krea2/bad_style.safetensors', weight: 0.8, category: 'style', enabled: true }],
            },
          },
        ],
      });
    }""")
    page.evaluate("store.getState().removeShots(['arch_pos', 'arch_neg'], { deleteLocalFiles: false })")
    page.wait_for_function("store.getState().shots.length === 0 && store.getState().tasteMemories.length === 2")
    page.reload(wait_until='networkidle')
    page.evaluate(studio_store)
    assert page.evaluate("""async () => {
      const { aestheticAdvice, aestheticTasteSignals } = await import('/src/lib/aestheticMemory.ts');
      const { loraFeedback, preferredStyleMixes } = await import('/src/lib/loraEvidence.ts');
      const s = store.getState();
      const advice = aestheticAdvice(s.shots, s.tasteMemories).join(' ');
      const signals = aestheticTasteSignals(s.shots, s.tasteMemories);
      const mixes = preferredStyleMixes(loraFeedback(s), 'http://127.0.0.1:8188', 'unet::krea2.safetensors', [
        { filename: 'krea2/good_style.safetensors', category: 'style' },
      ]);
      return s.shots.length === 0
        && s.tasteMemories.length === 2
        && !JSON.stringify(s.tasteMemories).includes('imageUrl')
        && advice.length === 0
        && signals.featureStats.some(st => st.key === 'light_type' && st.value === 'backlight_rim' && st.kPos > 0)
        && signals.archivedCount === 2
        && signals.topStyleLoras.some(x => x.name === 'good_style')
        && signals.avoidStyleLoras.some(x => x.name === 'bad_style')
        && mixes.length === 1;
    }"""), page.evaluate("store.getState().tasteMemories")
    page.evaluate("store.getState().openSettingsAt('memory')")
    region = page.get_by_role('region', name='个人审美建议')
    expect(region.get_by_text('已删图长期记忆 2 条')).to_be_visible()
    expect(region.get_by_text('低分避坑搭配')).to_be_visible()
    region.get_by_role('button', name='清空已删图记忆', exact=True).click()
    page.get_by_role('dialog', name='清空已删图的长期审美记忆？').get_by_role('button', name='确认清空', exact=True).click()
    page.wait_for_function("store.getState().tasteMemories.length === 0")
    expect(region.get_by_text('已删图长期记忆 0 条')).to_be_visible()
    print('PASS #10 deleted rated shots persist in tasteMemories, feed aesthetics/LoRA evidence, and can be cleared')

    # Regression check for #11: gallery "5 星" filter shows only non-dropped 5-star shots.
    page.evaluate("""() => {
      const sid = store.getState().activeSessionId;
      const base = {
        sessionId: sid, modelShort: 'krea2', width: 1024, height: 1024, durationSec: 1,
        imageUrl: '/atelier-cover.webp', comfyEndpoint: 'http://127.0.0.1:8188',
        recipe: { positive: 'test', negative: '', steps: 8, cfg: 1, width: 1024, height: 1024, loras: [], checkpoint: 'krea2.safetensors', supportsNegative: false },
      };
      store.setState({
        navSection: 'workspace', sessionTab: 'gallery', outputView: 'grid', outputFilter: 'all',
        shots: [
          { ...base, id: 'five_ok', title: '五星佳作', round: 1, status: 'neutral', rating: 5, output: { filename: 'f1.png', subfolder: '' } },
          { ...base, id: 'five_drop', title: '五星已弃用', round: 2, status: 'dropped', rating: 5, output: { filename: 'f2.png', subfolder: '' } },
          { ...base, id: 'four_keep', title: '四星保留', round: 3, status: 'kept', rating: 4, output: { filename: 'f3.png', subfolder: '' } },
        ],
      });
    }""")
    five_btn = page.get_by_role('button', name='5 星 1', exact=True)
    expect(five_btn).to_be_visible()
    five_btn.click()
    expect(page.locator('[data-gallery-shot]')).to_have_count(1)
    expect(page.locator('[data-gallery-shot="five_ok"]')).to_be_visible()
    print('PASS #11 gallery 5-star filter isolates non-dropped 5-star shots')

    browser.close()
