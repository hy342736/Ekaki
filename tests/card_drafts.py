"""Save, share and reuse cards at the UI / Tauri boundary. Pass the Vite URL."""
import os
import sys
from playwright.sync_api import expect, sync_playwright

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel=os.getenv("PLAYWRIGHT_CHANNEL"), headless=True)
    page = browser.new_page(viewport={"width": 1200, "height": 820})
    page.set_default_timeout(12000)
    page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
    page.goto(sys.argv[1], wait_until="networkidle")
    page.evaluate("""async () => {
      const url = performance.getEntriesByType('resource').find(e=>e.name.includes('/src/stores/studioStore.ts')).name;
      window.store = (await import(url)).useStudioStore;
      window.saved = [];
      window.__TAURI_INTERNALS__ = {transformCallback:()=>1,invoke:async(cmd,args)=>{
        if(cmd==='save_card_from_shot'||cmd==='save_card_from_image'){
          if(window.failSave) throw new Error('测试保存失败');
          const card=cmd==='save_card_from_shot'?args.request.card:args.card;
          saved.push(card);
          return {card,cover_base64:'YQ=='};
        }
        if(cmd==='read_shot_reference')return (await fetch('/atelier-cover.webp')).arrayBuffer();
        if(cmd==='write_card_png'){window.exported=args.card;return new Uint8Array([1,2]).buffer}
        if(cmd==='get_llm_settings')return window.ai ? {id:'demo',name:'Demo',config:{
          base_url:'https://example.invalid/v1',model:'fixture',api:'openai-completions',context_window:32768,max_output_tokens:2048}} : null;
        if(cmd==='fetch_llm_completion'){
          const {request,channel}=args;
          window.aiRequest=request.body;
          if(window.hold)await new Promise(resolve=>window.release=resolve);
          const result=window.bad ? {} : {name:'暮色绢光',medium:['iridescent glazing'],linework:[],color:[],lighting:[],rendering:['diffuse edges'],texture:[],
            exclude:['other.safetensors','invented.safetensors','hero.safetensors']};
          const delta={role:'assistant',tool_calls:[{index:0,id:'call',type:'function',
            function:{name:'extract_style_card',arguments:JSON.stringify(result)}}]};
          const chunk={id:'response',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason:'tool_calls'}]};
          channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\\n\\ndata: [DONE]\\n\\n')});
          channel.onmessage({type:'done'});
          return;
        }
        if(cmd==='list_llm_services')return {services:[],active_id:null};
        return [];
      }};
      const sessionId=store.getState().activeSessionId;
      const loras=['character','style','lighting','other'].map((category,i)=>({
        filename:category+'.safetensors',weight:[0.9,0.6,0.35,0.4][i],enabled:true,category}));
      loras.push({filename:'disabled',category:'style',weight:1,enabled:false});
      const recipe={id:'r',title:'海边的凛月',profileLabel:'Anima',dialect:'tag_based',sampler:'euler',
        steps:20,cfg:4,width:512,height:704,seed:23,pipelineMode:'single_pass',loras,
        positive:'rin, 1girl, solo, blue eyes, silver hair, dress, hat, beach, sky, birds, sand, standing, watercolor, soft lighting, 薄涂',
        negative:'old project rule', loraName:'character.safetensors',loraWeight:0.9};
      const shot={id:'shot',sessionId,recipe,title:'rin, blue eyes',modelShort:'Anima',output:{filename:'test.png',subfolder:''},
        status:'kept',imageUrl:'/atelier-cover.webp',durationSec:1,width:512,height:704,round:1};
      const proposal={...recipe,editableFields:{positive:{},character:{},style:{}},style:'1girl, solo, red ribbon, dry brush, sepia, black hair',character:'rin, silver hair',rationale:'保留笔触'};
      store.setState({characters:[{id:'old',kind:'style',name:'watercolor',appearanceTags:['old ink'],negativeAvoid:[]}],shots:[shot],heroShotId:'shot',messages:[
        {id:'u',sessionId,role:'user',content:'反推',attachments:[{id:'one',role:'style',name:'海边',previewUrl:shot.imageUrl}]},
        {id:'m',sessionId,role:'assistant',content:'方案',proposals:[proposal]}]});
      store.getState().openLightbox('shot');
    }""")

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def weight(name):
        return page.get_by_label("LoRA 权重：" + name + ".safetensors", exact=True)

    prompt = page.get_by_role("textbox",name="设定或提示词", exact=True)
    button("存为卡片").click()
    expect(prompt).to_be_in_viewport()
    expect(page.get_by_placeholder("触发词（留空默认同名称）")).to_have_count(0)
    expect(page.get_by_placeholder("卡片名称（用于 @ 引用）")).to_have_value("watercolor 2")
    expect(prompt).to_have_value("watercolor, soft lighting, 薄涂")
    page.get_by_text("从原提示词补充").click()
    button("beach").click()
    expect(prompt).to_have_value("watercolor, soft lighting, 薄涂, beach")
    expect(weight("style")).to_have_value("0.6")
    expect(weight("lighting")).to_have_value("0.35")
    expect(weight("character")).to_have_count(0)
    expect(weight("other")).to_have_value("0.4")
    button("移除 LoRA：other.safetensors").click()
    assert "disabled" not in page.get_by_label("添加本机 LoRA").inner_text()
    prompt.fill("watercolor, blue ink")
    weight("style").fill("0.48")
    button("移除 LoRA：lighting.safetensors").click()
    page.get_by_label("添加本机 LoRA").select_option("other.safetensors")
    expect(weight("other")).to_have_value("0.4")
    button("存为卡片").click()
    expect(prompt).to_have_count(0)
    button("存为卡片").click()
    expect(prompt).to_have_value("watercolor, blue ink")
    expect(weight("style")).to_have_value("0.48")
    button("角色卡").click()
    expect(page.get_by_placeholder("触发词（留空默认同名称）")).to_be_visible()
    expect(weight("character")).to_have_value("0.9")
    expect(weight("style")).to_have_count(0)
    assert "silver hair" in prompt.input_value() and "watercolor" not in prompt.input_value()
    button("画风卡").click()
    expect(prompt).to_have_value("watercolor, blue ink")
    expect(weight("style")).to_have_value("0.48")
    page.evaluate("window.failSave=true")
    button("存入卡库").click()
    expect(page.get_by_text("测试保存失败",exact=False)).to_be_visible()
    expect(prompt).to_have_value("watercolor, blue ink")
    page.evaluate("window.failSave=false")
    button("预览并导出").click()
    with page.expect_download():
        button("导出卡片 PNG").click()
    button("存入卡库").click()
    page.wait_for_function("saved.length===1")
    result=page.evaluate("saved[0]")
    assert result["appearance_tags"] == ["watercolor","blue ink"]
    assert [(l["filename"],l["default_weight"]) for l in result["loras"]] == [
        ("style.safetensors",0.48),("other.safetensors",0.4)]
    assert not result["negative_avoid"] and "rin" not in result["trigger_word"]
    assert page.evaluate("exported.loras") == result["loras"]
    assert page.evaluate("exported.appearance_tags") == result["appearance_tags"]
    assert page.evaluate("""async () => {
      const {resolveMentions}=await import('/src/lib/mentions.ts');
      const {cards, references}=resolveMentions('@画风卡/watercolor 2 cat',store.getState().characters);
      return cards.length===1 && cards[0].id===saved[0].id && !references[0].detail.includes('触发词');
    }""")
    page.evaluate("""() => {
      store.getState().closeLightbox();
      store.setState({navSection:'cards'});
    }""")
    page.get_by_role("button", name="查看卡片：watercolor 2").click()
    card_dialog = page.get_by_role("dialog")
    expect(card_dialog.get_by_text("对话引用", exact=True)).to_be_visible()
    expect(card_dialog.get_by_text("@画风卡/watercolor 2", exact=True)).to_be_visible()
    expect(card_dialog.get_by_text("触发词", exact=True)).to_have_count(0)
    card_dialog.get_by_role("button", name="关闭").click()
    page.evaluate("store.setState({navSection:'workspace'}); store.getState().openLightbox('shot')")
    print("PASS late style terms, separate drafts, manual weights, failure recovery, export match and no style trigger UI")
    page.evaluate("store.getState().closeLightbox()")
    button("存为画风卡").click()
    expect(prompt).to_have_value("dry brush, sepia")
    expect(weight("style")).to_have_value("0.6")
    expect(weight("character")).to_have_count(0)
    prompt.fill("ink, paper")
    page.get_by_role("combobox",name="类型",exact=True).select_option("character")
    expect(prompt).to_have_value("rin, silver hair")
    expect(weight("character")).to_have_value("0.9")
    expect(weight("style")).to_have_count(0)
    page.get_by_role("combobox",name="类型",exact=True).select_option("style")
    expect(prompt).to_have_value("ink, paper")
    button("保存卡片").click()
    page.wait_for_function("saved.length===2")
    assert page.evaluate("saved[1].negative_avoid") == []
    assert page.evaluate("saved[1].loras.map(l=>l.filename)") == ["style.safetensors","lighting.safetensors","other.safetensors"]
    print("PASS proposal uses independent fields and never silently inherits project negatives")
    page.evaluate("""() => {
      const s=store.getState(), shot=s.shots[0];
      const loras=['kieed','si_(woupp)','z3zz4','极光旧梦','light_krea2','hero'].map((name,i)=>({
        filename:name+'.safetensors',category:'other',enabled:true,weight:[0.30,0.25,0.20,1.20,0.50,0.9][i],
        reason:i===5?'角色身份':'笔触'}));
      const copy={...shot,id:'copy',recipe:{...shot.recipe,loras,loraName:'无',positive:'A wash of cold dawn light over a city.'}};
      store.setState({shots:[shot,copy]});
      s.setNavSection('workspace');s.openLightbox('copy');
    }""")
    button("存为卡片").click()
    expect(page.get_by_text("未配置对话模型，已保留原配方")).to_be_visible()
    expect(weight("极光旧梦")).to_have_value("1.2")
    page.evaluate("window.ai=true; window.bad=true")
    button("重新提取画风").click()
    expect(page.get_by_text("模型未返回有效的画风卡")).to_be_visible()
    expect(weight("极光旧梦")).to_have_value("1.2")
    page.evaluate("window.bad=false")
    button("重新提取画风").click()
    expect(prompt).to_have_value("iridescent glazing, diffuse edges")
    assert page.evaluate("""JSON.stringify(aiRequest).includes('data:image/') &&
        JSON.stringify(aiRequest).includes('styleTerms') && !JSON.stringify(aiRequest).includes('cold dawn') &&
        !JSON.stringify(aiRequest).includes('silver hair') && !JSON.stringify(aiRequest).includes('character.safetensors')""")
    expect(weight("hero")).to_have_count(0)
    expect(page.get_by_placeholder("卡片名称（用于 @ 引用）")).to_have_value("暮色绢光")
    button("预览并导出").click()
    with page.expect_download():
        button("导出卡片 PNG").click()
    button("存入卡库").click()
    page.wait_for_function("saved.length===3")
    assert page.evaluate("saved[2].loras.map(l=>l.default_weight)") == [0.3,0.25,0.2,1.2,0.5]
    assert page.evaluate("exported.loras") == page.evaluate("saved[2].loras")
    print("PASS missing model, invalid reply, retry, vision extraction, original five weights and export")
    page.evaluate("window.hold=true")
    button("存为卡片").click()
    page.wait_for_function("!!window.release")
    expect(page.get_by_text("AI 正在提取画风与 LoRA 搭配…")).to_be_visible()
    expect(button("存入卡库")).to_be_disabled()
    expect(button("预览并导出")).to_be_disabled()
    button("停止提取").click()
    expect(button("存入卡库")).to_be_enabled()
    expect(button("预览并导出")).to_be_enabled()
    before = prompt.input_value()
    page.evaluate("release(); window.release=null")
    expect(prompt).to_have_value(before)
    expect(weight("hero")).to_have_value("0.9")
    button("取消").click()
    button("存为卡片").click()
    page.wait_for_function("!!window.release")
    prompt.fill("my own ink")
    weight("极光旧梦").fill("1.35")
    page.evaluate("release();window.release=null")
    expect(page.get_by_placeholder("卡片名称（用于 @ 引用）")).to_have_value("暮色绢光 2")
    expect(prompt).to_have_value("my own ink")
    expect(weight("极光旧梦")).to_have_value("1.35")
    button("角色卡").click()
    button("画风卡").click()
    expect(prompt).to_have_value("my own ink")
    button("取消").click()
    button("存为卡片").click()
    page.wait_for_function("!!window.release")
    page.evaluate("store.getState().openLightbox('shot')")
    expect(prompt).to_have_count(0)
    page.evaluate("release(); window.release=null")
    button("存为卡片").click()
    page.wait_for_function("!!window.release")
    button("角色卡").click()
    page.evaluate("release();window.release=null;window.hold=false")
    expect(weight("character")).to_have_value("0.9")
    assert "silver hair" in prompt.input_value()
    page.evaluate("store.getState().closeLightbox();store.getState().setNavSection('workspace')")
    button("存为画风卡").click()
    expect(prompt).to_have_value("iridescent glazing, diffuse edges")
    expect(weight("other")).to_have_count(0)
    expect(weight("style")).to_have_value("0.6")
    print("PASS late response preserves edits, kind switch and automatic proposal extraction")
    browser.close()
