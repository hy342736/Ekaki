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
    page.keyboard.press('Escape')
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


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(8000)
        verify(page)
        browser.close()
