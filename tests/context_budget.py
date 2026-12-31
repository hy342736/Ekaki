"""Run against Vite. Simulate tool calls through the actual Pi loop, without a provider."""
import sys

from playwright.sync_api import sync_playwright


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page()
    page.goto(sys.argv[1], wait_until="networkidle")
    page.evaluate(r"""async () => {
      const {runStudioAgent} = await import('/src/lib/studioAgent.ts');
      window.run = async (old, sizes, reported=0) => {
        const requests=[], usage=[], summaries=[], steps=[];
        let n=0, error, transcript;
        window.__TAURI_INTERNALS__ = {transformCallback:()=>1,invoke: async (cmd,{request,channel})=>{
          const body=request.body;
          requests.push(body.messages);
          const summary=!body.tools;
          const call=!summary && n<sizes.length;
          const delta=call ? {role:'assistant',tool_calls:[{index:0,id:'read'+n++,type:'function',
            function:{name:'list_resources',arguments:'{"kind":"models"}'}}]} : {role:'assistant',content:summary?'摘要保留画风':'完成'};
          const chunk={id:'reply',object:'chat.completion.chunk',created:1,model:'fixture',
            choices:[{index:0,delta,finish_reason:call?'tool_calls':'stop'}]};
          if(reported) chunk.usage={prompt_tokens:reported,total_tokens:reported+10,completion_tokens:10};
          channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
          channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n')});
          channel.onmessage({type:'done'});
        }};
        const noop=()=>{};
        try {
          await runStudioAgent({route:{id:'test',config:{api:'openai-completions',model:'fixture',
            base_url:'https://example.invalid/v1',context_window:12000,max_output_tokens:2000}},
            sessionId:'session',userMessageId:'current',instructions:'创作',prompt:'保持 1920×1080',
            history:[].concat(old).filter(Boolean).map((size,i)=>({id:'old'+i,
              messages:[{role:'user',content:'past'.repeat(size),timestamp:0}]})),
            tools:[{name:'list_resources',description:'read',label:'read',parameters:{type:'object',properties:{}},
              execute:async()=>({content:[{type:'text',text:'item'+n+'x'.repeat(sizes[n-1])}]})}],
            beforeToolCall:noop,onContextUsage:u=>usage.push(u.estimatedTokens),onToolStep:s=>steps.push(s),onText:noop,
            onContextSummary:s=>summaries.push(s.beforeMessageId),onTranscript:t=>{transcript=t}});
        } catch(e) { error=e.message }
        return {requests,usage,summaries,error,transcript,steps};
      };
    }""")
    result = page.evaluate("run(0,[200])")
    assert len(result["requests"]) == 2 and not result["summaries"] and not result["error"]
    result = page.evaluate("run(6860,[9500])")
    assert 7800 < result["usage"][0] < 8000
    assert result["summaries"] == ["current"] and len(result["requests"]) >= 3
    assert all("新增记录" in str(request) for request in result["requests"][1:-1])
    last = str(result["requests"][-1])
    assert "past" not in last and "摘要保留画风" in last and "1920×1080" in last
    assert last.count("read0") == 2 and "item1" in last and result["usage"][-1] < 8000
    result = page.evaluate("run([3600,3600],[16000])")
    assert result["summaries"] == ["old1", "current"] and not result["error"]
    steps = [s for s in result["steps"] if s["name"] == "compact_context"]
    assert [s["status"] for s in steps] == ["running", "done"] * 2
    assert steps[0]["id"] == steps[1]["id"] != steps[2]["id"] == steps[3]["id"]
    result = page.evaluate("run(0,[19500,17000])")
    assert len(result["requests"]) == 3 and not result["summaries"]
    last = str(result["requests"][-1])
    assert "item1" not in last and "item2" in last and "item1" in str(result["transcript"])
    assert last.count("read0") == last.count("read1") == 2
    result = page.evaluate("run(0,[36000])")
    assert len(result["requests"]) == 1 and "工具" in result["error"]
    result = page.evaluate("run(0,[8000],7900)")
    assert len(result["requests"]) == 1 and "超出" in result["error"]
    result = page.evaluate("run(50,[8000],7900)")
    assert len(result["requests"]) == 1 and "超出" in result["error"]
    result = page.evaluate("run(1000,[8000],7900)")
    assert result["summaries"] == ["current"] and 9000 < result["usage"][-1] < 10000
    assert "完成" in str(result["transcript"])
    browser.close()
    print("PASS mid-turn compaction, paired read results, limits and reported usage")
