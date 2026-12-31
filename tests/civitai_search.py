"""Exercise the Civitai search panel against a filtered, paginated catalog."""
import sys
from playwright.sync_api import expect, sync_playwright
from lora_mix import install_fixture


def verify(page):
    install_fixture(page)
    page.evaluate("""() => {
      const invoke=__TAURI_INTERNALS__.invoke;
      window.searchCalls=[];
      window.downloads=[];
      const names=['心月狐/hsin 角色Character anima','心月狐（鸣潮）/xin','心月狐（waiIllustriousSDXL）'];
      const model=id=>({id,name:names[id-1] || '模型 '+id,tags:[],versions:[{
        id:100+id,name:'v1',base_model:'Anima',preview_urls:[],trigger_words:[],prompt_examples:['Hsin， 1girl, solo long flowing silver-blue white hair, fox-like ears, ornate gold hair accessories, red eyes'],
        files:[{id:200+id,name:'fox.safetensors',primary:true}]
      }]});
      __TAURI_INTERNALS__.invoke=async (cmd,args)=>{
        if(cmd==='open_civitai_resource') { downloads.push(args); return; }
        if(cmd==='get_civitai_token_status') return false;
        if(cmd==='download_civitai_resource') {
          window.directDownloads=(window.directDownloads||[]).concat([args.request]);
          return {
            saved_path:'D:\\\\ComfyUI\\\\models\\\\loras\\\\anima\\\\角色\\\\fox.safetensors',
            relative_filename:'anima/角色/fox.safetensors',
            target_dir:'D:\\\\ComfyUI\\\\models\\\\loras\\\\anima\\\\角色',
            category:'character',
            profile_saved:true,
            profile:{trigger_words:'fox_girl',effect:'Fox character',model_notes:'Anima · v1',aliases:'',source:'civitai',source_detail:'https://civitai.com/models/1?modelVersionId=101',recommended_weights:{},reference_shot_id:null}
          };
        }
        if(cmd!=='search_civitai_resources') return invoke(cmd,args);
        searchCalls.push(args);
        if(args.baseModel) return {items:[],next_cursor:null};
        if(!args.cursor) return {items:[model(1),model(2)],next_cursor:'filtered'};
        const start=args.cursor==='filtered'?3:30;
        return {items:Array.from({length:args.limit},(_,i)=>model(start+i)),
          next_cursor:start===3?'more':null};
      };
      store.setState({navSection:'loras'});
    }""")
    button = lambda name: page.get_by_role('button', name=name, exact=True)
    button('浏览 Civitai 资源').click()
    query = page.get_by_label('搜索 Civitai 资源')
    query.fill(' 心月狐 ')
    expect(page.get_by_label('排序', exact=True).locator('option:checked')).to_have_text('相关性优先')
    query.press('Enter')
    rows = page.get_by_label('资源搜索结果').get_by_role('listitem')
    expect(rows.nth(2)).to_contain_text('心月狐（waiIllustriousSDXL）')
    assert page.evaluate("searchCalls.length===2 && searchCalls.every(c=>c.query==='心月狐' && c.sort==='relevant' && c.kind==='LORA')")
    rows.first.get_by_role('button').first.click()
    page.get_by_text('作者提示词示例', exact=True).click()
    expect(page.get_by_text('Hsin， 1girl, solo long flowing silver-blue white hair, fox-like ears, ornate gold hair accessories, red eyes', exact=True)).to_be_visible()
    expect(button('复制触发词')).to_have_count(0)
    button('在浏览器下载所选文件').click()
    assert page.evaluate('downloads') == [dict(modelId=1,versionId=101,fileId=201)]
    button('下载并整理到本机').click()
    expect(page.get_by_text('anima/角色/fox.safetensors', exact=True)).to_be_visible()
    expect(page.get_by_text('已自动填入 LoRA 触发词、简介、底模与来源链接。', exact=True)).to_be_visible()
    assert page.evaluate('directDownloads.length===1 && directDownloads[0].file_id===201 && directDownloads[0].category==="character"')
    button('关闭弹窗').click()
    expect(page.get_by_role('dialog')).to_have_count(0)
    n = rows.count()
    query.fill('新搜索')
    button('加载更多').click()
    expect(rows).to_have_count(2*n)
    assert page.evaluate("searchCalls.at(-1).cursor==='more' && searchCalls.at(-1).query==='心月狐'")
    page.get_by_label('兼容底模').select_option('Anima')
    page.get_by_label('排序', exact=True).select_option('newest')
    button('搜索').click()
    expect(page.get_by_text('暂无匹配结果。')).to_be_visible()
    assert page.evaluate("searchCalls.at(-1).baseModel==='Anima' && searchCalls.at(-1).sort==='newest' && !searchCalls.at(-1).cursor")
    print('PASS Civitai keyword, filtered pages, download file IDs, paging and changing filters')
    button('本地 LoRA').click()
    page.evaluate("""() => {
      const invoke=__TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke=async (cmd,args)=>{
        if(cmd==='lookup_lora_civitai') return {
          trigger_words:'',prompt_examples:['Hsin， 1girl, solo long flowing silver-blue white hair, fox-like ears, ornate gold hair accessories, red eyes'],
          base_model:'Krea 2',url:'https://civitai.com/models/2887364',effect:''
        };
        if(cmd==='save_lora_profile') { window.savedProfile=args.profile; return; }
        return invoke(cmd,args);
      };
    }""")
    page.get_by_text('rin.safetensors', exact=True).click()
    words = page.get_by_label('触发词', exact=True)
    words.fill('my_custom_word')
    button('仅从 Civitai 补全').click()
    expect(page.get_by_text('作者提示词示例', exact=True)).to_be_visible()
    expect(words).to_have_value('my_custom_word')
    button('采用文件触发词 · tr_rin').click()
    expect(words).to_have_value('tr_rin')
    words.fill('')
    button('仅从 Civitai 补全').click()
    expect(words).to_have_value('tr_rin')
    button('保存档案').click()
    expect(words).to_have_count(0)
    assert page.evaluate('savedProfile.trigger_words') == 'tr_rin'
    print('PASS file trigger, manual override, author example and explicit save')

    page.evaluate("""() => {
      const invoke=__TAURI_INTERNALS__.invoke;
      window.nameSearchCalls=[];
      window.nameSaves=[];
      const nestedEntry={
        filename:'styles/nested/my.wash_v2.safetensors',
        category:'style',
        needs_category_confirmation:false,
        detected_trigger_words:'',
        detected_effect:'',
        declared_base_model:'',
        profile:{trigger_words:'',effect:'',model_notes:'',aliases:'',source:null,source_detail:'',recommended_weights:{'checkpoint::anima.safetensors':0.8},reference_shot_id:null}
      };
      __TAURI_INTERNALS__.invoke=async (cmd,args)=>{
        if(cmd==='list_comfy_loras') {
          const inv = await invoke(cmd,args);
          return {...inv, groups:{...inv.groups, style:[...inv.groups.style, nestedEntry]}};
        }
        if(cmd==='lookup_lora_civitai') throw new Error('哈希未命中');
        if(cmd==='search_civitai_resources') {
          nameSearchCalls.push(args);
          return {
            items:[
              {
                id:10, name:'Wash Style', creator:'alice', description:'<p>Model description</p>', tags:[],
                versions:[
                  {
                    id:101, name:'v1.0', base_model:'Anima', description:'<p>Version 1 notes</p>', published_at:null,
                    trigger_words:['wash_v1'], prompt_examples:['v1 example only'], preview_urls:[],
                    files:[{id:1001,name:'my.wash_v2.safetensors',size_kb:1024,format:'SafeTensor',precision:'fp16',primary:true}]
                  },
                  {
                    id:102, name:'v2.0', base_model:'Illustrious', description:'<p>Soft watercolor wash</p>', published_at:null,
                    trigger_words:['wash_v2','watercolor'], prompt_examples:['long author prompt example do not copy'], preview_urls:[],
                    files:[{id:1002,name:'wash_v2.safetensors',size_kb:2048,format:'SafeTensor',precision:'fp16',primary:true}]
                  }
                ]
              },
              {
                id:11, name:'Wash Empty', creator:'bob', description:'', tags:[],
                versions:[
                  {
                    id:111, name:'v1', base_model:'NoobAI', description:'', published_at:null,
                    trigger_words:[], prompt_examples:['prompt_only_not_trigger'], preview_urls:[],
                    files:[{id:1101,name:'other.safetensors',size_kb:512,format:'SafeTensor',precision:'fp16',primary:true}]
                  }
                ]
              }
            ],
            next_cursor:null
          };
        }
        if(cmd==='save_lora_profile') { nameSaves.push(args); return; }
        return invoke(cmd,args);
      };
    }""")
    page.get_by_role('button', name='重新读取 LoRA 清单', exact=True).click()
    page.get_by_text('my.wash_v2.safetensors', exact=True).click()
    assert page.evaluate('nameSearchCalls.length === 0')
    button('仅从 Civitai 补全').click()
    expect(page.get_by_role('alert')).to_contain_text('哈希未命中')
    assert page.evaluate('nameSearchCalls.length === 0')
    button('按名称查找').click()
    expect(page.get_by_role('alert')).to_have_count(0)
    assert page.evaluate('nameSearchCalls.length === 0')
    name_query = page.get_by_label('按名称查找关键词', exact=True)
    expect(name_query).to_have_value('my.wash_v2')
    lookup_panel = page.get_by_role('region', name='按名称查找')
    lookup_panel.get_by_role('button', name='搜索', exact=True).click()
    expect(page.get_by_role('list', name='按名称查找结果')).to_contain_text('Wash Style')
    assert page.evaluate("""nameSearchCalls.length === 1
      && nameSearchCalls[0].query === 'my.wash_v2'
      && nameSearchCalls[0].kind === 'LORA'
      && nameSearchCalls[0].baseModel === ''
      && nameSearchCalls[0].sort === 'relevant'
      && nameSearchCalls[0].cursor === null""")
    expect(page.get_by_role('region', name='版本预览')).to_have_count(0)
    assert page.evaluate('nameSaves.length === 0')

    profile_form = page.get_by_role('form', name='LoRA 档案')
    expect(profile_form).to_be_visible()
    scroll_check = page.evaluate("""() => {
      const form = document.querySelector('form[aria-label="LoRA 档案"]');
      const trapped = [form, ...form.children].some(
        el => getComputedStyle(el).overscrollBehaviorY === 'contain' && getComputedStyle(el).overflowY === 'auto'
      );
      let scroller = form.parentElement;
      while (scroller && scroller !== document.body) {
        if (/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight) {
          break;
        }
        scroller = scroller.parentElement;
      }
      window.__loraScrollEl = scroller;
      return { trapped, before: scroller ? scroller.scrollTop : -1, scrollable: !!scroller };
    }""")
    assert not scroll_check['trapped'], scroll_check
    assert scroll_check['scrollable'], scroll_check
    box = profile_form.bounding_box()
    page.mouse.move(box['x'] + box['width'] / 2, min(box['y'] + 120, 650))
    page.mouse.wheel(0, 320)
    page.wait_for_function("b => window.__loraScrollEl.scrollTop > b", arg=scroll_check['before'])
    page.evaluate("b => { window.__loraScrollEl.scrollTop = b; }", scroll_check['before'])
    model_notes = profile_form.get_by_role('textbox', name='适配模型与说明', exact=True)
    triggers = profile_form.get_by_role('textbox', name='触发词', exact=True)
    effect = profile_form.get_by_role('textbox', name='效果', exact=True)
    source_detail = profile_form.get_by_role('textbox', name='来源说明或链接', exact=True)
    weight_input = profile_form.get_by_role('spinbutton', name='当前底模推荐权重', exact=True)
    model_notes.fill('手动适配说明')

    lookup_panel.get_by_role('button', name='v2.0').click()
    preview_panel = page.get_by_role('region', name='版本预览')
    expect(preview_panel).to_contain_text('Illustrious')
    expect(preview_panel).to_contain_text('wash_v2, watercolor')
    expect(preview_panel.get_by_role('link', name='https://civitai.com/models/10?modelVersionId=102')).to_have_attribute(
        'href', 'https://civitai.com/models/10?modelVersionId=102'
    )
    preview_panel.get_by_text('作者提示词示例', exact=True).click()
    expect(preview_panel).to_contain_text('long author prompt example do not copy')
    expect(triggers).to_have_value('')
    expect(source_detail).to_have_value('')
    assert page.evaluate('nameSaves.length === 0')

    preview_panel.get_by_role('button', name='采用到空白字段', exact=True).click()
    expect(model_notes).to_have_value('手动适配说明')
    expect(triggers).to_have_value('wash_v2, watercolor')
    expect(effect).to_have_value('Soft watercolor wash')
    expect(source_detail).to_have_value('https://civitai.com/models/10?modelVersionId=102')
    expect(weight_input).to_have_value('0.8')
    expect(profile_form.get_by_role('combobox', name='来源', exact=True)).to_have_value('civitai')
    expect(page.get_by_role('alert')).to_have_count(0)
    assert page.evaluate('nameSaves.length === 0')

    triggers.fill('')
    lookup_panel.get_by_role('button', name='NoobAI').click()
    expect(preview_panel).to_contain_text('https://civitai.com/models/11?modelVersionId=111')
    expect(preview_panel.get_by_role('button', name='采用到空白字段', exact=True)).to_be_disabled()
    expect(triggers).to_have_value('')
    expect(source_detail).to_have_value('https://civitai.com/models/10?modelVersionId=102')
    assert page.evaluate('nameSaves.length === 0')

    button('保存档案').click()
    expect(triggers).to_have_count(0)
    assert page.evaluate("""nameSaves.length === 1
      && nameSaves[0].filename === 'styles/nested/my.wash_v2.safetensors'
      && nameSaves[0].profile.model_notes === '手动适配说明'
      && nameSaves[0].profile.effect === 'Soft watercolor wash'
      && nameSaves[0].profile.trigger_words === ''
      && nameSaves[0].profile.source === 'civitai'
      && nameSaves[0].profile.source_detail === 'https://civitai.com/models/10?modelVersionId=102'
      && nameSaves[0].profile.recommended_weights['checkpoint::anima.safetensors'] === 0.8""")
    print('PASS manual name lookup, default stem query, preview before apply, blank-only fill, no author example trigger, no weight guess, explicit save')

    # Verify AI research sends multiple Civitai samples and concise style-card instructions.
    page.evaluate("""() => {
      const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      window.researchRequests = [];
      const invoke = __TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'get_llm_settings') return {
          id: 'research-fixture', name: 'Research',
          config: { base_url: 'https://example.invalid/v1', model: 'fixture', api: 'openai-completions', context_window: 32768, max_output_tokens: 2048 }
        };
        if (cmd === 'lookup_lora_civitai') return {
          title: 'Wash Style', base_model: 'Illustrious', trigger_words: 'wash_v2',
          prompt_examples: [], url: 'https://civitai.com/models/10?modelVersionId=102',
          effect: '<p>Soft watercolor wash</p>', model_effect: '', notes: [],
          sample: { data: tinyPng, mime_type: 'image/png' },
          samples: [{ data: tinyPng, mime_type: 'image/png' }, { data: tinyPng, mime_type: 'image/png' }],
        };
        if (cmd === 'fetch_llm_completion') {
          researchRequests.push(args.request.body);
          const { channel } = args;
          const callArgs = JSON.stringify({ effect: '清透水彩平涂｜细彩线勾勒；轻薄水彩晕染；低饱和暖粉亮边' });
          const c1 = { id: 'r1', object: 'chat.completion.chunk', created: 1, model: 'fixture',
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'draft_lora_profile', arguments: callArgs } }] }, finish_reason: 'tool_calls' }] };
          channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
          channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(c1) + '\\n\\ndata: [DONE]\\n\\n') });
          channel.onmessage({ type: 'done' });
          return;
        }
        return invoke(cmd, args);
      };
    }""")
    page.get_by_text('my.wash_v2.safetensors', exact=True).click()
    button('AI 搜集并整理').click()
    expect(page.get_by_role('region', name='档案建议')).to_be_visible()
    expect(page.get_by_role('region', name='档案建议')).to_contain_text('清透水彩平涂｜')
    research_check = page.evaluate("""() => {
      const body = researchRequests[0];
      const sys = body.messages.find(m => m.role === 'system')?.content || '';
      const usr = body.messages.find(m => m.role === 'user')?.content || [];
      const imgs = Array.isArray(usr) ? usr.filter(p => p.type === 'image_url').length : 0;
      return { imgs, hasFormat: sys.includes('核心画风定位｜'), hasForbid: sys.includes('严禁') };
    }""")
    assert research_check == {'imgs': 2, 'hasFormat': True, 'hasForbid': True}, research_check
    print('PASS AI LoRA research sends multi-sample images and style-card prompt')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(8000)
        verify(page)
        browser.close()
