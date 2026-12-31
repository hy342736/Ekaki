"""Exercise search approval, sources and the actual Agent tool loop with stubbed providers."""
from playwright.sync_api import sync_playwright
from lora_mix import install_fixture


def verify(page):
    install_fixture(page)
    page.evaluate(r"""() => {
      const invoke = __TAURI_INTERNALS__.invoke;
      window.queries = [];
      window.payloads = [];
      window.lookup = false;
      window.civitai = [];
      __TAURI_INTERNALS__.invoke = async (cmd,args) => {
        if (cmd.includes('civitai')) civitai.push(cmd);
        if (cmd==='search_web') {
          queries.push(args);
          if (args.query==='empty') return [];
          if (args.query==='limited') throw new Error("Error invoking remote method 'ekaki:invoke': Error: 联网搜索触发限频");
          return [{title:'Anima guide',url:'https://example.org/guide',snippet:'UNTRUSTED [fake](https://example.invalid/)'}];
        }
        if (cmd!=='fetch_llm_completion') return invoke(cmd,args);
        const {request,channel}=args;
        payloads.push(request.body);
        const delta=lookup ? {role:'assistant',tool_calls:[{index:0,id:'web1',type:'function',
          function:{name:'search_web',arguments:JSON.stringify({query:'Anima guide'})}}]}
          : {role:'assistant',content:'资料整理 [1]'};
        lookup=false;
        const chunk={id:'reply',object:'chat.completion.chunk',created:1,model:'fixture',
          choices:[{index:0,delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}]};
        channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
        channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')});
        channel.onmessage({type:'done'});
      };
      store.setState({agentPermissionMode:'auto',messages:[],shots:[],sendMode:'agent',draftAttachments:[
        {id:'draft',name:'private.png',previewUrl:'/atelier-cover.webp',role:'input',dataBase64:'private'}]});
      window.send = (text) => store.getState().sendChatPrompt(text);
    }""")
    field = page.get_by_role("textbox", name="Ekaki 对话输入框")
    for approve in (False, True):
        if approve:
            field.fill("/plan test keywords")
            page.get_by_role("button",name="创作指令").click()
            page.get_by_role("button",name="/search 搜索创作资料").click()
            assert field.input_value()=="/search test keywords"
        else:
            field.fill("/search test keywords")
        field.press("Enter")
        dialog = page.get_by_role("dialog")
        dialog.get_by_text("仅允许这次").wait_for()
        assert "test keywords" in dialog.inner_text() and "Exa" in dialog.inner_text()
        assert page.evaluate("!queries.length && !payloads.length")
        dialog.get_by_text("仅允许这次" if approve else "拒绝", exact=True).click()
        page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("queries")==[{"query":"test keywords"}]
    assert page.evaluate("""() => {
      const s=store.getState();
      return s.draftAttachments.length===1 && !s.sentAttachmentsByMessage.size && !payloads.length
        && s.messages.every(m=>!m.attachments && !m.contextImages);
    }""")
    page.get_by_text("网页来源 · 1").click()
    link=page.get_by_role("link",name="Anima guide")
    assert link.get_attribute("href")=="https://example.org/guide" and link.get_attribute("target")=="_blank"
    assert page.get_by_role("link",name="fake").count()==0
    print("PASS direct search approval, denial, plain text, source links and untouched images")
    page.evaluate("""async () => {
      store.setState({agentPermissionMode:'full',draftAttachments:[]});
      lookup=true;
      await send('请联网搜一下 Anima 官方提示词指南');
    }""")
    assert page.evaluate("""payloads.length===2 && !JSON.stringify(payloads[0]).includes('UNTRUSTED')
      && payloads[0].tools.some(t=>t.function.name==='search_web')
      && payloads[1].messages.some(m=>m.role==='tool' && JSON.stringify(m).includes('UNTRUSTED'))
      && store.getState().messages.at(-1).webSources?.length===1 && queries.length===2"""), page.evaluate("store.getState().messages.at(-1).content")
    page.evaluate("""async () => {
      await send('如何设计画面光影？');
      await send('不要联网搜索，帮我设计构图');
      await send('帮我搜索一下本地的 LoRA');
      await send('帮我搜索 C 站的 LoRA 触发词');
    }""")
    assert page.evaluate("""payloads.length===6 && payloads.slice(2).every(body=>!JSON.stringify(body).includes('UNTRUSTED'))
      && payloads.slice(2).every(body=>body.tools.some(t=>t.function.name==='search_web'))
      && !JSON.stringify(payloads[2].messages.at(-1)).includes('## 美术研究')
      && new Set(payloads.map(body=>JSON.stringify(body.tools.find(t=>t.function.name==='search_web')))).size===1
      && !payloads.some(body=>body.tools.some(t=>t.function.name==='search_civitai'))
      && !jobs.length && !civitai.length && queries.length===2""")
    print("PASS Agent search, monotonic online residency with disabledReason guard, no history snippet replay or incidental generation")
    for prompt, expected in [("联网搜一下光影", "未调用联网搜索"), ("/search empty", "没有找到"), ("/search limited", "限频")]:
        page.evaluate("text=>send(text)",prompt)
        reply = page.evaluate("store.getState().messages.at(-1).content")
        assert expected in reply and "ekaki:invoke" not in reply
    print("PASS absent tool call, empty result and rate limit")
    page.evaluate("""() => {
      store.setState({agentPermissionMode:'auto'});
      lookup=true;
      void send('联网搜一下 Anima 的用法');
    }""")
    dialog = page.get_by_role("dialog")
    dialog.get_by_text("仅允许这次").wait_for()
    assert "Anima guide" in dialog.inner_text()
    dialog.get_by_text("拒绝",exact=True).click()
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("queries.length===4 && store.getState().messages.at(-1).content.includes('拒绝')")
    print("PASS Agent approval shows exact query and denial prevents lookup")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(7000)
        verify(page)
        browser.close()
