"""Exercise the paged gallery tool through Vite with local fixtures only."""
import sys
from playwright.sync_api import sync_playwright
from lora_mix import install_fixture

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page()
    install_fixture(page)
    pages = page.evaluate("""async () => {
      const {createComfyCapability} = await import('/src/stores/comfyCapability.ts');
      const {resolveMentions} = await import('/src/lib/mentions.ts');
      const s=store.getState();
      const shot = (id, patch={}) => ({id, sessionId:s.activeSessionId, status:'kept', recipe:{}, output:{},
        rating:5, likedAs:['光影'], issues:['构图'], comfyEndpoint:'http://127.0.0.1:8188', ...patch});
      const shots = Array.from({length:26}, (_,i)=>shot('shot-'+i));
      store.setState({ shots:[shot('foreign',{sessionId:'other'}),shot('pending',{status:'generating'}),
        shot('empty',{output:null}),shot('missing',{recipe:null}),...shots],
        heroShotId:'shot-23', draftAttachments:[{id:'outside'},{shotId:'shot-21',revision:true}],
        excludedContext:[] });
      const list = async (offset, excludedContext=[]) => {
        const state = {...store.getState(),excludedContext};
        const capability=createComfyCapability({state,get:store.getState,set:store.setState,
          sessionId:state.activeSessionId,promptBody:'查看图片',mentions:resolveMentions('查看图片',[]),updateMessage:()=>{}});
        const {tool}=capability.agentTools(null).tools.find(({tool})=>tool.name==='list_session_images');
        const result = await tool.execute('read',{offset});
        return JSON.parse(result.content[0].text);
      };
      const first=await list(), second=await list(first.at(-1).nextOffset);
      const third=await list(second.at(-1).nextOffset), hidden=await list(0,['preferences']);
      store.setState({shots:shots.slice(0,12),heroShotId:'shot-11'});
      return [first,second,third,hidden,await list()];
    }""")
    first, second, third, hidden, small = pages
    assert [len(p) for p in pages] == [12,12,2,12,12]
    assert first[0]['imageNumber'] == 2 and first[0]['revision'] and first[0]['canInpaint']
    assert first[1]['selected'] and first[1]['rating'] == 5
    assert [s['nextOffset'] for s in first+second+third if 'nextOffset' in s] == [12,24]
    assert {s['artifactId'] for s in first+second+third} == {f'shot-{i}' for i in range(26)}
    assert not any({'rating','liked_as','issues'} & s.keys() for s in hidden)
    assert [s['artifactId'] for s in small] == [f'shot-{i}' for i in range(12)] and 'nextOffset' not in small[-1]
    browser.close()
    print('PASS gallery pages, attachments, selection, session filtering and preference opt-out')
