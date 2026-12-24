"""Offline multi-turn cache and workbench replay through the real Responses adapter."""
import json
from playwright.sync_api import sync_playwright
from lora_mix import install_fixture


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
          ? {type:'function_call',name:'list_compatible_loras',arguments:'{}',id:'fc_'+n,call_id:'call_'+n,status:'completed'}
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
        assert call['name'] == 'list_compatible_loras' and call['call_id'] == result['call_id']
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


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for model in ('fixture', 'gpt-6.3-astra'):
            verify(browser.new_page(), model)
        browser.close()
