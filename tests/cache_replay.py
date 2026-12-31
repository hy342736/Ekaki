"""Offline multi-turn cache and workbench replay through the real Responses adapter."""
import json
from playwright.sync_api import sync_playwright
from lora_mix import install_fixture, RESIDENT_TOOLS

ONLINE_KIT_TOOLS = ['search_web', 'read_webpage', 'search_loras', 'download_lora']


def verify(page, model):
    install_fixture(page)
    prompts = ['帮我画一张海岸插画', '帮我画一张城堡插画', '帮我画一张星空插画', '帮我画一张草原插画']
    sizes = [[896, 1152], [1024, 1024], [1216, 704], [1152, 832]]
    requests = page.evaluate(r"""async ({model,prompts,sizes}) => {
      const orig=__TAURI_INTERNALS__.invoke, captured=[];
      let turn=0;
      __TAURI_INTERNALS__.invoke=async(cmd,args)=>{
        if(cmd==='get_llm_settings' && args.role==='planner'){
          const r=await orig(cmd,args);
          return {...r,config:{...r.config,api:'openai-responses',model,context_window:128000}};
        }
        if(cmd==='list_comfy_loras'){
          const r=structuredClone(await orig(cmd,args));
          r.groups.style[0].detected_effect='inventory-'+turn;
          return r;
        }
        if(cmd!=='fetch_llm_completion')return orig(cmd,args);
        const {request:q,channel:c}=args;
        captured.push(q);
        const n=captured.length, call=n%2===1;
        const item=call
          ? {type:'function_call',name:'list_resources',arguments:'{"kind":"loras"}',id:'fc_'+n,call_id:'call_'+n,status:'completed'}
          : {type:'message',role:'assistant',id:'msg_'+n,content:[{type:'output_text',text:'OK',annotations:[]}],status:'completed'};
        const response={id:'resp_'+n,model,status:'completed',output:[item],usage:{input_tokens:1000,output_tokens:17,total_tokens:1017}};
        const events=[
          {type:'response.created',response:{...response,output:[],status:'in_progress'}},
          {type:'response.output_item.added',item:{...item,...(call?{arguments:''}:{content:[]})}},
          {type:'response.output_item.done',item},{type:'response.completed',response}
        ];
        c.onmessage({type:'headers',status:200,content_type:'text/event-stream',turn_state:'route'+n});
        c.onmessage({type:'chunk',bytes:new TextEncoder().encode(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''))});
        c.onmessage({type:'done'});
      };
      store.setState({messages:[],shots:[],selectedLoras:[],excludedContext:[],freshMix:undefined,autoLoras:true,
        selectedComfyWorkflow:'内置：Anima',comfyEndpoint:'http://127.0.0.1:8188',agentPermissionMode:'full'});
      for(const [width,height] of sizes){
        store.setState({pipelineMode:turn===1?'two_stage_hires':'single_pass',
          activeWorkflowTopology:{title:'Anima',nodes:[],capabilities:[],markdownDigest:'digest-'+turn},
          draftAttachments:turn===2?[{id:'ref',name:'ref.png',role:'input',mimeType:'image/png',previewUrl:'/atelier-cover.webp',
            dataBase64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8Q8AAAAASUVORK5CYII='}]:[]});
        await store.getState().sendChatPrompt(prompts[turn],{generationOverrides:{width,height,steps:23+turn}});
        const answer=store.getState().messages.at(-1);
        if(answer.isError) throw Error(answer.content);
        turn++;
      }
      return captured;
    }""", dict(model=model, prompts=prompts, sizes=sizes))
    assert len(requests) == 8, len(requests)
    session = requests[0]['session_id']
    assert session and requests[0]['body']['tools']
    assert [t['name'] for t in requests[0]['body']['tools']] == RESIDENT_TOOLS
    for req in requests:
        assert req['session_id'] == req['thread_id'] == req['client_request_id'] == session
        assert req['body']['prompt_cache_key'] == session[:64]
        assert req['body']['tools'] == requests[0]['body']['tools']
    prefix = []
    for i, prompt in enumerate(prompts):
        first, follow = requests[2*i:2*i+2]
        assert first['turn_state'] is None and follow['turn_state'] == f'route{2*i+1}'
        items, continued = first['body']['input'], follow['body']['input']
        assert continued[:len(items)] == items and items[:len(prefix)] == prefix
        call, result = continued[len(items):]
        assert call['name'] == 'list_resources' and call['call_id'] == result['call_id']
        assert f'inventory-{i}' in result['output']
        raw = json.dumps(items, ensure_ascii=False)
        assert raw.count('[本轮工作台状态]') == 1 and 'inventory-' not in raw
        assert raw.count('digest-') == 1 and f'digest-{i}' in raw
        assert raw.count('data:image/') == int(i == 2)
        user, state = items[-2:]
        assert user['role'] == state['role'] == 'user' and user['content'][0]['text'] == prompt
        current = state['content'][0]['text']
        assert all(str(n) in current for n in sizes[i]) and f'"steps":{23+i}' in current
        assert ('双采直出' if i == 1 else '单采直出') in current
        explicit = model == 'gpt-6.3-astra'
        assert raw.count('prompt_cache_breakpoint') == int(explicit)
        if explicit:
            assert user['content'][0].pop('prompt_cache_breakpoint') == {'mode':'explicit'}
        prefix = items[:-1]
    print('PASS', model, 'four turns, tool append, cache boundary, current settings and image isolation')


def verify_completions_intent_switch(page):
    """Ensure system prompt, tool schema, and session affinity headers stay frozen across intent switches on openai-completions."""
    install_fixture(page)
    result = page.evaluate(r"""async () => {
      const orig = __TAURI_INTERNALS__.invoke, captured = [], turnOf = [];
      let turn = 0, drawTried = false;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'get_llm_settings' && args.role === 'planner') {
          const r = await orig(cmd, args);
          return {...r, config: {...r.config, api: 'openai-completions', model: 'deepseek-flash', context_window: 128000}};
        }
        if (cmd === 'search_web') return [{title: 'Guide', url: 'https://example.org/g', snippet: 'ok'}];
        if (cmd !== 'fetch_llm_completion') return orig(cmd, args);
        const {request: q, channel: c} = args;
        captured.push(q);
        turnOf.push(turn);
        const seq = captured.length - 1;
        // Turn 4 asks not to generate: attempt a single-variant direct draw to confirm beforeToolCall blocks it.
        const tryForbidden = turn === 3 && !drawTried;
        if (tryForbidden) drawTried = true;
        const delta = tryForbidden
          ? {role: 'assistant', tool_calls: [{index: 0, id: 'blk_' + seq, type: 'function', function: {name: 'draw', arguments: JSON.stringify({variants: [{title: '直出一张', positive: 'x', negative: '', cfg: 5, steps: 20, width: 1024, height: 1024}]})}}]}
          : {role: 'assistant', content: 'OK'};
        const chunk = {id: 'c_' + seq, object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
          usage: {prompt_tokens: 1200, completion_tokens: 8, total_tokens: 1208},
          choices: [{index: 0, delta, finish_reason: tryForbidden ? 'tool_calls' : 'stop'}]};
        c.onmessage({type: 'headers', status: 200, content_type: 'text/event-stream'});
        c.onmessage({type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')});
        c.onmessage({type: 'done'});
      };
      const sid = store.getState().activeSessionId;
      store.setState({
        messages: [], shots: [], selectedLoras: [], excludedContext: [], freshMix: undefined,
        autoLoras: true, selectedComfyWorkflow: '内置：Anima', comfyEndpoint: 'http://127.0.0.1:8188',
        agentPermissionMode: 'full',
      });
      await store.getState().sendChatPrompt('你好，先聊聊构图');
      turn = 1;
      // Add a finished shot + selected LoRA before turn 2 (/plan).
      store.setState({
        shots: [{id: 'shot_1', sessionId: sid, title: '第一张', round: 1, width: 1024, height: 1024,
          durationSec: 1, modelShort: 'Anima', status: 'neutral', comfyEndpoint: 'http://127.0.0.1:8188',
          imageUrl: '/atelier-cover.webp', output: {filename: '1.png', subfolder: ''},
          recipe: {id: 'r1', positive: 'sky', negative: '', checkpoint: 'a.safetensors', steps: 20, cfg: 5, width: 1024, height: 1024, seed: 1, loras: []}}],
        selectedLoras: [{filename: 'style.safetensors', category: 'style', weight: 0.7, enabled: true, locked: false}],
      });
      await store.getState().sendChatPrompt('/plan 给一版方案');
      turn = 2;
      await store.getState().sendChatPrompt('请联网搜一下二次元逆光技法');
      turn = 3;
      await store.getState().sendChatPrompt('先别生图，回答光影问题');
      return {
        captured,
        turnOf,
        blockedTool: store.getState().messages.flatMap(m => m.toolSteps ?? []).some(s => s.name === 'draw' && s.status === 'error' && (s.detail ?? '').includes('不要生图')),
      };
    }""")
    reqs = result['captured']
    assert len(reqs) >= 4, len(reqs)
    sess = reqs[0]['session_id']
    assert sess
    sys0 = reqs[0]['body']['messages'][0]['content']
    assert [t['function']['name'] for t in reqs[0]['body']['tools']] == RESIDENT_TOOLS
    by_turn = {}
    for req, index in zip(reqs, result['turnOf']):
        by_turn.setdefault(index, []).append(req)
    assert set(by_turn) == {0, 1, 2, 3}, sorted(by_turn)
    for index in (0, 1):
        for req in by_turn[index]:
            assert [t['function']['name'] for t in req['body']['tools']] == RESIDENT_TOOLS
    for index in (2, 3):
        for req in by_turn[index]:
            names = [t['function']['name'] for t in req['body']['tools']]
            assert names[:len(RESIDENT_TOOLS)] == RESIDENT_TOOLS, names
            assert names[len(RESIDENT_TOOLS):] == ONLINE_KIT_TOOLS, names
    for req in reqs:
        assert req['session_id'] == req['relay_session_id'] == req['session_affinity'] == req['thread_id'] == req['client_request_id'] == sess
        assert req['body']['messages'][0]['content'] == sys0
    assert result['blockedTool'], 'expected single-variant draw to be blocked on the no-generation turn'
    print('PASS openai-completions frozen systemPrompt across intent switches, resident + online tool kits, session affinity headers, and beforeToolCall guard')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for model in ('fixture', 'gpt-6.3-astra'):
            verify(browser.new_page(), model)
        verify_completions_intent_switch(browser.new_page())
        browser.close()
