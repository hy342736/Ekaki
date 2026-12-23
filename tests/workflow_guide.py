"""Offline workflow guide regression. Pass the Vite URL as argv[1]."""
import json
import os
import sys
from playwright.sync_api import expect, sync_playwright


def verify(page):
    page.goto(sys.argv[1], wait_until="networkidle")
    page.evaluate(r"""async () => {
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      window.store = (await import(url)).useStudioStore;
      const config = {base_url:'https://example.invalid/v1',model:'fixture',api:'openai-completions',context_window:32768,max_output_tokens:2048};
      window.requests = [];
      window.commands = [];
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (cmd, args) => {
          commands.push(cmd);
          if (cmd === 'list_llm_services') return {services:[],active_id:null};
          if (cmd === 'get_llm_settings') return {id:'demo',name:'Demo',config};
          if (cmd === 'workflow_node_info') return {module:'custom_nodes.example', description:'示例修复节点', inputs:['image'],outputs:['IMAGE']};
          if (cmd !== 'fetch_llm_completion') return [];
          const {request,channel} = args;
          requests.push(request.body);
          const chunk = {id:'response',object:'chat.completion.chunk',created:1,model:'fixture',
            choices:[{index:0,delta:{role:'assistant',content:'离线讲解回复'},finish_reason:'stop'}]};
          channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')});
          channel.onmessage({type:'done'});
        },
      };
      store.setState({activeWorkflowTopology:{
        title:'海边人像',format:'api',nodeCount:5,capabilities:[],stages:[],baseModels:[],loras:[],encodersAndVaes:[],
        promptSlots:[{nodeId:'1',title:'PRIVATE_FIXTURE 槽位',role:'positive',preview:'PRIVATE_FIXTURE'}],
        markdownDigest:'透视内容 PRIVATE_FIXTURE',
        nodes:[
          {id:'1',classType:'KSampler',inputs:[]},
          {id:'2',classType:'FaceDetailer',inputs:[['image','1']]},
          {id:'3',classType:'SaveImage',inputs:[['images','2']]},
          {id:'4',classType:'SaveImage',inputs:[['images','1']]},
          {id:'99',classType:'SecretPlugin',inputs:[]},
        ],
      }});
    }""")

    page.get_by_label("工作流透视", exact=True).first.click()
    guide = page.get_by_role("button", name="AI 讲解", exact=True)
    reply = page.get_by_text("离线讲解回复").first

    def explain():
        page.evaluate("requests.length = 0")
        guide.click()
        page.wait_for_function("requests.length > 0")
        expect(reply).to_be_visible()
        body = page.evaluate("requests.at(-1)")
        assert body and body.get("messages"), body
        assert not body.get("tools"), body
        payload = json.dumps(body, ensure_ascii=False)
        assert "PRIVATE_FIXTURE" not in payload, payload
        assert "SecretPlugin" not in payload, payload
        assert "queue_txt2img" not in page.evaluate("commands")
        return payload

    page.get_by_label("查看节点与插件").select_option("FaceDetailer")
    page.get_by_role("button", name="查节点定义").click()
    expect(page.get_by_text("示例修复节点")).to_be_visible()
    payload = explain()
    assert "FaceDetailer" in payload and "示例修复节点" in payload
    page.get_by_label("工作流问题").fill("为什么这里要修脸？")
    assert "为什么这里要修脸" in explain()
    page.get_by_label("查看输出", exact=True).select_option(value="4")
    expect(reply).not_to_be_visible()
    scoped = explain()
    assert "FaceDetailer" not in scoped, scoped
    page.evaluate("""() => {
      const original = store.getState().activeWorkflowTopology;
      store.setState({activeWorkflowTopology: {...original, title:'采样组合', nodes:[
        {id:'1',classType:'KSampler',inputs:[],mode:0},
        {id:'2',classType:'LatentUpscale',inputs:[['samples','1']],mode:0},
        {id:'3',classType:'KSampler',inputs:[['latent_image','2']],mode:0},
        {id:'4',classType:'KSampler',inputs:[['positive','1']],mode:0},
        {id:'5',classType:'SetLatentNoiseMask',inputs:[['samples','3']],mode:0},
        {id:'6',classType:'KSampler',inputs:[['latent_image','5']],mode:0},
        {id:'7',classType:'SaveImage',inputs:[['images','6'],['other','4']],mode:0},
      ],stages:[1,3,4,6].map(id=>({nodeId:String(id),steps:id,baseModel:id===1?'PRIVATE_FIXTURE-first':'PRIVATE_FIXTURE-other'}))}});
    }""")
    expect(page.get_by_text('后续采样', exact=True)).to_have_count(1)
    expect(page.get_by_text('接 #1 · 期间调整尺寸 · 切换底模', exact=False)).to_be_visible()
    expect(page.get_by_text('局部重绘', exact=True)).to_be_visible()
    expect(page.get_by_text('接 #3 · 底模相同', exact=False)).to_be_visible()
    assert '采样衔接' in explain()
    print("PASS serial sampling, model change, mask and independent branch")
    page.evaluate("""() => {
      const original = store.getState().activeWorkflowTopology;
      store.setState({ inspectWorkflowFromFile: async () => ({
        ...original, title:'preview.json',canvasWarning:'示例画布无法转换',
        nodes:[{id:'6',classType:'group',inputs:[]},{id:'7',classType:'SaveImage',inputs:[['images','6']]}],
        subgraphs:{group:['inner','KSampler'],inner:['PreviewOnlyPlugin']},
      }) });
    }""")
    page.locator('input[accept*=".json"][accept*=".png"]').first.set_input_files(
        {"name": "preview.json", "mimeType": "application/json", "buffer": b"{}"})
    expect(page.get_by_text("预览 · preview.json")).to_be_visible()
    assert "PreviewOnlyPlugin" in explain()
    assert page.evaluate("store.getState().activeWorkflowTopology.title") == "采样组合"
    page.keyboard.press("Escape")
    page.get_by_role("button", name="工作流透视").click()
    expect(page.get_by_text("预览 · preview.json")).not_to_be_visible()
    expect(reply).not_to_be_visible()
    page.set_viewport_size({"width": 480, "height": 640})
    page.evaluate("""() => {
      const topology = store.getState().activeWorkflowTopology;
      const nodes = Array.from({length:150}, (_,i) => ({
        id:String(i),classType:i===149?'SaveImage':i===0?'LoadImage':'Filter'+i,
        inputs:i ? [['image',String(i-1)]] : [],mode:0
      }));
      store.setState({activeWorkflowTopology:{...topology,title:'长链测试',nodeCount:nodes.length,nodes}});
    }""")
    expect(page.get_by_text("输出 #149")).to_be_visible()
    assert "Filter148" in explain()
    dialog = page.get_by_role("dialog", name="工作流透视")
    assert dialog.evaluate("el => el.scrollWidth <= el.clientWidth")
    print("PASS 150-node chain and narrow layout")
    print("PASS preview stays isolated and nested plugin types reach the guide")
    print("PASS guide reply visible, tool-free request, no private digest or orphan node, no generation")
    print("PASS switching output node drops stale reply and scopes the next guide request")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True, channel=os.getenv("PLAYWRIGHT_CHANNEL"))
    page = browser.new_page(viewport={"width": 1280, "height": 800}, reduced_motion="reduce")
    page.set_default_timeout(8000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    try:
        verify(page)
        assert not errors, errors
    finally:
        if errors:
            print(errors)
        browser.close()
