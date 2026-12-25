"""Round trip the UI's actual downloads. Use a local Vite URL as argv[1]."""
import json
import os
import sys
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

graph = json.loads((Path(__file__).parents[1] / 'workflows/anima_txt2img.json').read_bytes())
seed = 9007199254740993
graph['7']['inputs']['seed'] = seed
raw = json.dumps(graph)
recipe = dict(id='rec_a', profileLabel='Anima', dialect='natural_language', sampler='euler', steps=10,
              width=512, height=384, cfg=4, seed=seed, positive='lake', negative='fog', loraName='',
              loraWeight=0, workflowJson=raw, character=None, scheduler=None, template=None,
              customWorkflow=dict(outputId='9', bindings={}, changedFields=[]))
card = dict(id='a', name='旧版卡', trigger_word='lake', type='style', schema_version='1.0',
            appearance_tags=['watercolor'], negative_avoid=['fog'], reference_images=['private'],
            loras=[dict(filename='A.safetensors', default_weight=0.6)])

with sync_playwright() as p:
    browser = p.chromium.launch(channel=os.getenv('PLAYWRIGHT_CHANNEL'), headless=True)
    page = browser.new_page(viewport={'width': 1200, 'height': 820})
    page.set_default_timeout(7000)
    page.route('https://fonts.googleapis.com/**', lambda r: r.abort())
    page.goto(sys.argv[1], wait_until='networkidle', timeout=30000)
    page.evaluate("""async ({card,raw}) => {
      const url = performance.getEntriesByType('resource').find(e=>e.name.includes('/src/stores/studioStore.ts')).name;
      window.store=(await import(url)).useStudioStore;
      window.calls=[];
      window.__TAURI_INTERNALS__ = {invoke: async (cmd,args)=>{
        calls.push({cmd,args});
        if(cmd==='inspect_creation_png')return {card,existingName:'本机修改',workflowJson:raw};
        if(cmd==='save_card_from_image')return {card:args.card,cover_base64:'YQ=='};
        if(cmd==='export_shot_image')return {image_path:'shot.png',workflow_path:args.request.workflow_json?'shot.workflow.json':null};
        if(cmd==='read_shot_reference')return new Uint8Array([1,2]).buffer;
        if(cmd==='write_card_png')return new Uint8Array([1,2]).buffer;
        if(cmd==='inspect_custom_workflow')return [{nodeId:'9',title:'SaveImage',extras:[],
          fields:{positive:[],negative:[],style:[],character:[],width:[],height:[],seed:[],steps:[],cfg:[]}}];
        if(cmd==='inspect_workflow_health')throw '本机离线，未核验';
        if(cmd==='inspect_workflow_topology')return {format:'api',title:'demo',nodeCount:9,
          baseModels:[],encodersAndVaes:[],stages:[],loras:[],capabilities:[],promptSlots:[],markdownDigest:'demo',
          nodes:[{id:'9',classType:'SaveImage',inputs:[]}]};
        if(cmd==='list_llm_services')return {services:[],active_id:null};
        return [];
      }};
      store.setState({messages:[],recipePresets:[],characters:[{id:'a',name:'本机修改',kind:'style',
        appearanceTags:[],negativeAvoid:[],avatarUrl:'data:image/png;base64,YQ=='}],
        selectedLoras:[{filename:'locked',locked:true,category:'style',weight:0.7,enabled:true}]});
    }""", dict(card=card, raw=raw))

    def button(name):
        return page.get_by_role('button', name=name, exact=True)

    def calls(cmd):
        return page.evaluate('cmd=>calls.filter(c=>c.cmd===cmd).map(c=>c.args)', cmd)

    def pick(filename, data):
        with page.expect_file_chooser() as picker:
            button('打开创作文件').click()
        picker.value.set_files(dict(name=filename, mimeType='application/json', buffer=data))

    custom = dict(recipe, width=0, height=0, steps=0)
    drop = page.evaluate_handle("""json => {
        const dt = new DataTransfer();
        dt.items.add(new File([json], 'custom.json', {type:'application/json'}));
        return dt;
    }""", json.dumps(custom))
    page.locator('textarea:visible').first.dispatch_event('drop', {'dataTransfer': drop})
    expect(button('另存为项目预设')).to_be_visible()
    expect(page.get_by_text('0 × 0', exact=False)).to_have_count(0)
    button('取消').click()
    assert page.evaluate('store.getState().recipePresets.length') == 0
    pick('demo.json', json.dumps(recipe).encode())
    expect(page.get_by_text('Seed ' + str(seed), exact=True)).to_be_visible()
    button('另存为项目预设').click()
    assert page.evaluate('store.getState().messages.length') == 0
    button('载入配方 demo').click()
    page.get_by_role('button', name='创作配方', exact=False).first.click()
    button('更多配方操作').click()
    with page.expect_download() as item:
        page.get_by_role('menuitem', name='导出已执行的工作流').click()
    assert item.value.path().read_text(encoding='utf8') == raw
    button('更多配方操作').click()
    page.get_by_role('menuitem', name='保存完整配方').click()
    with page.expect_download() as item:
        button('导出配方 JSON').click()
    data = item.value.path().read_bytes()
    assert json.loads(data)['workflowJson'] == raw
    pick('copy.json', data)
    button('导入工作流并体检').click()
    expect(page.get_by_text('本机离线，未核验', exact=False).first).to_be_visible()
    assert calls('inspect_workflow_health')[-1]['workflowJson'] == raw
    assert not calls('save_custom_workflow')
    print('PASS exported JSON, exact seed and workflow, preset and offline health check')

    page.evaluate("store.setState({navSection:'workspace',sessionTab:'chat'})")
    partial = {k:v for k,v in recipe.items() if k not in ('workflowJson','customWorkflow')}
    pick('parameters.json', json.dumps(partial).encode())
    expect(button('导入工作流并体检')).to_have_count(0)
    button('另存为项目预设').click()
    expect(button('载入配方 parameters')).to_be_visible()
    pick('broken.json', b'{"profileLabel":"bad"}')
    expect(page.get_by_text('配方缺少必要参数或格式错误', exact=False).first).to_be_visible()
    pick('broken-graph.json', json.dumps(dict(recipe, workflowJson='{')).encode())
    expect(page.get_by_text('工作流 JSON 已损坏', exact=False).first).to_be_visible()
    pick('wrong-output.json', json.dumps(dict(recipe, customWorkflow=dict(recipe['customWorkflow'],outputId='404'))).encode())
    expect(page.get_by_text('执行图无效或缺少指定输出', exact=False).first).to_be_visible()
    assert page.evaluate('store.getState().recipePresets.length') == 2
    button('工作流透视').click()
    with page.expect_file_chooser() as picker:
        button('打开文件预览').click()
    picker.value.set_files(dict(name='demo.json',mimeType='application/json',buffer=raw.encode()))
    button('导入工作流并体检').click()
    expect(page.get_by_text('本机离线，未核验',exact=False).first).to_be_visible()
    assert len(calls('inspect_workflow_health')) == 2
    print('PASS parameters without graph, invalid recipe rejection and preview to workflow')

    page.evaluate("store.setState({navSection:'cards'})")
    title = page.get_by_role('group',name='卡片分类')
    expect(title.get_by_role('button')).to_have_count(2)
    expect(page.get_by_text('内置美学画风配方',exact=False)).to_have_count(0)
    title.get_by_role('button',name='角色卡').click()
    expect(page.get_by_text('还没有角色卡')).to_be_visible()
    dt = page.evaluate_handle("""()=>{const d=new DataTransfer();d.items.add(new File(['a'],'legacy.png',{type:'image/png'}));return d}""")
    title.dispatch_event('drop', {'dataTransfer':dt})
    expect(button('导入工作流并体检')).to_be_visible()
    button('取消').click()
    assert not calls('save_card_from_image')
    title.dispatch_event('drop', {'dataTransfer':dt})
    button('保留两份').click()
    expect(page.get_by_text('旧版卡 · 副本',exact=True).first).to_be_visible()
    assert page.evaluate('store.getState().characters.map(c=>c.name)') == ['旧版卡 · 副本','本机修改']
    assert calls('save_card_from_image')[-1]['card']['id'] != 'a'
    button('分享卡片').first.click()
    page.get_by_label('包含卡片提示词').uncheck()
    page.get_by_label('包含 LoRA 搭配').uncheck()
    with page.expect_download():
        button('导出卡片 PNG').click()
    shared = calls('write_card_png')[-1]['card']
    assert not any(shared[k] for k in ['appearance_tags','negative_avoid','loras','reference_images'])
    title.dispatch_event('drop', {'dataTransfer':dt})
    button('替换本地卡片').click()
    expect(button('替换本地卡片')).to_have_count(0)
    expect(page.get_by_text('旧版卡', exact=True).first).to_be_visible()
    assert calls('save_card_from_image')[-1]['card']['id'] == 'a'
    assert page.evaluate("store.getState().selectedLoras[0].locked && store.getState().selectedLoras[0].weight===0.7")
    assert not calls('queue_txt2img')
    print('PASS dual PNG, cancel, keep both, explicit replace, sharing choices, locks and no queue')
    page.evaluate("""recipe=>{
      const shot={id:'src',sessionId:store.getState().activeSessionId,imageUrl:'/atelier-cover.webp',
        title:'湖畔',modelShort:'anima',recipe,output:{filename:'shot.png',subfolder:'test'},
        status:'kept',durationSec:1,round:1,width:512,height:704};
      store.setState({navSection:'workspace',shots:[shot],heroShotId:shot.id});
      store.getState().openLightbox(shot.id);
    }""", dict(recipe, seed=str(seed), loraName='disabled', loras=[]))
    button('分享导出').click()
    button('保存完整配方').click()
    expect(button('导出配方 JSON')).to_be_visible()
    page.keyboard.press('x')
    page.keyboard.press('Escape')
    expect(button('导出配方 JSON')).not_to_be_visible()
    assert page.evaluate("store.getState().lightboxShotId==='src' && store.getState().shots[0].status==='kept'")
    button('原图与工作流（含提示词和执行参数）').click()
    expect(button('复制两个文件路径')).to_be_visible()
    assert calls('export_shot_image')[-1]['request']['workflow_json'] == raw
    button('分享导出').click()
    button('仅保存图片（移除生成信息）').click()
    expect(button('复制图片路径')).to_be_visible()
    assert calls('export_shot_image')[-1]['request']['workflow_json'] is None
    button('分享导出').click()
    button('分享角色或画风').click()
    button('预览并导出').click()
    with page.expect_download():
        button('导出卡片 PNG').click()
    assert not calls('write_card_png')[-1]['card']['loras']
    assert len(calls('save_card_from_image')) == 2
    print('PASS shot exports, shortcut isolation and disabled LoRA stays excluded')
    browser.close()
