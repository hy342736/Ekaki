"""Real composer and proposal interactions with deterministic model and queue responses."""
from playwright.sync_api import expect, sync_playwright
from lora_mix import install_fixture


def verify(page):
    page.on('pageerror', lambda error: print(error.stack[:500]))
    install_fixture(page)
    page.evaluate("""() => {
      window.modelSettings = {width:896,height:512,pipelineMode:'two_stage_hires'};
      window.cancels = [];
      window.prepared = [];
      const invoke = __TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke = async (cmd,args) => {
        if(cmd==='inspect_workflow_topology') throw Error('fixture topology unavailable');
        if(cmd==='list_comfy_workflows') return ['内置：Anima','krea工作流.json','partial.json'];
        if(cmd==='prepare_custom_workflow' && args.id==='partial.json'){
          const recipe=await invoke(cmd,{...args,id:'custom:editable'});
          delete recipe.customWorkflow.bindings.height;
          return recipe;
        }
        if(cmd==='prepare_custom_workflow' && args.id==='krea工作流.json'){
          prepared.push(args);
          const recipe=await invoke(cmd,{...args,id:'custom:editable'});
          return {...recipe,width:1920,height:1080,hiresScale:2,...args.changes};
        }
        if(cmd==='interrupt_comfy'){
          cancels.push(args);
          if(window.rejectCancel) throw Error('暂时无法中断');
          return;
        }
        if(cmd==='queue_txt2img' && window.holdQueue) await new Promise(resolve=>window.releaseQueue=resolve);
        return invoke(cmd,args);
      };
      store.setState({comfyEndpoint:'http://127.0.0.1:8188',pipelineMode:'single_pass', messages:[], shots:[]});
      window.dispatchEvent(new Event('ekaki-template-saved'));
      window.cancelled = id => store.getState().handleComfyError({shot_id:id,error:{code:'INTERRUPTED', title:'已中断生成'}});
    }""")
    workflow = page.get_by_label('本机工作流', exact=True)
    size = page.get_by_label('画幅尺寸', exact=True)
    stage = page.get_by_role('switch', name='二采', exact=True)
    button = lambda name: page.get_by_role('button', name=name, exact=True)

    def send(text):
        before = page.evaluate('store.getState().messages.length')
        page.get_by_label('Ekaki 对话输入框').fill(text)
        button('发送创作需求').click()
        page.wait_for_function('n=>store.getState().messages.length>n && !store.getState().agentControllers.size', arg=before)
        return page.evaluate('store.getState().messages.at(-1).proposals[0]')

    workflow.select_option('krea工作流.json')
    expect(stage).to_be_enabled()
    expect(stage).to_have_attribute('aria-checked','false')
    expect(size.locator('option:checked')).to_have_text('工作流尺寸')
    plan = send('/plan 重新设计横屏壁纸')
    assert (plan['workflowId'],plan['width'],plan['height'],plan['pipelineMode']) == ('krea工作流.json',1920,1080,'single_pass'), plan
    assert not plan.get('finalSize')
    expect(page.get_by_role('region', name='创作方案')).to_contain_text('工作流尺寸')
    button('一键生图：金色海岸').click()
    page.wait_for_function('jobs.length===1')
    assert page.evaluate("prepared.at(-1).id==='krea工作流.json' && prepared.at(-1).pipelineMode==='single_pass' && jobs[0].width===1920 && jobs[0].height===1080")
    size.select_option('1216×704')
    plan = send('/gen 设计另一版')
    assert (plan['width'],plan['height'],plan['pipelineMode']) == (1216,704,'single_pass')
    assert page.evaluate('jobs[1].final_size && jobs[1].width===1216 && jobs[1].height===704')
    workflow.select_option('内置：Anima')
    size.select_option('1920×1080')
    stage.click()
    stage.click()
    plan = send('/gen 再画一张')
    assert page.evaluate("jobs[2].width===1920 && jobs[2].height===1080 && jobs[2].pipeline_mode==='single_pass'")
    print('PASS custom workflow defaults, manual size, single pass and queue match despite conflicting AI proposal')

    cancel = button('取消生成')
    expect(cancel).to_have_count(3)
    page.evaluate('window.rejectCancel=true')
    cancel.last.click()
    expect(cancel.last).to_be_enabled()
    page.evaluate('rejectCancel=false')
    cancel.last.click()
    expect(button('取消中')).to_be_disabled()
    assert page.evaluate("cancels.length===2 && cancels.every(c=>c.shotId===jobs[2].shot_id && c.promptId==='fake3' && c.endpoint===jobs[2].endpoint)")
    page.evaluate('cancelled(jobs[2].shot_id)')
    expect(cancel).to_have_count(2)
    assert page.evaluate('store.getState().shots.length===2 && !store.getState().messages.some(m=>m.isError)')
    page.evaluate('window.holdQueue=true')
    button('一键生图：金色海岸').last.click()
    page.wait_for_function('!!window.releaseQueue')
    cancel.last.click()
    assert page.evaluate('cancels.length===2')
    page.evaluate('releaseQueue()')
    page.wait_for_function('cancels.length===3')
    assert page.evaluate("cancels[2].shotId===jobs[3].shot_id && cancels[2].promptId==='fake4'")
    page.evaluate('cancelled(jobs[3].shot_id); store.setState({sessionTab:"gallery"})')
    expect(cancel.first).to_be_visible()
    cancel.first.click()
    page.wait_for_function('cancels.length===4')
    assert page.evaluate('cancels[3].shotId===jobs[1].shot_id')
    print('PASS per-image cancellation, retry on IPC error, early click and gallery targeting')
    assert page.evaluate('''() => {
      const s=store.getState(), [first, second]=s.shots;
      const step={name:'queue_txt2img',status:'running',result:{taskId:first.promptId,artifactId:first.id}};
      store.setState({shots:s.shots.map(shot=>({...shot,messageId:'batch'})),
        messages:[{id:'batch',sessionId:s.activeSessionId,role:'assistant',content:'',shotIds:[first.id,second.id],toolSteps:[step]}]});
      cancelled(first.id);
      if(store.getState().messages[0].toolSteps[0].result) return false;
      s.handleComfyCompleted({shot_id:second.id,prompt_id:second.promptId,duration_sec:1,filename:'second.png',folder_type:'output',subfolder:''});
      const updated=store.getState().messages[0].toolSteps[0];
      return updated.status==='done' && updated.result.artifactId===second.id;
    }''')
    print('PASS batch history retains only surviving output')

    page.evaluate("store.setState({sessionTab:'chat',messages:[],shots:[]}); jobs.length=0; holdQueue=false")
    size.select_option('custom')
    width = page.get_by_label('宽度', exact=True)
    height = page.get_by_label('高度', exact=True)
    width.fill('16385')
    expect(width).to_have_attribute('aria-invalid','true')
    width.fill('2560')
    height.fill('1440')
    expect(width).to_have_attribute('aria-invalid','false')
    page.keyboard.press('Escape')
    stage.click()
    plan = send('/plan 高分辨率壁纸')
    assert (plan['width'],plan['height'],plan['finalSize']) == (2560,1440,True)
    button('一键生图：金色海岸').click()
    page.wait_for_function('jobs.length===1')
    assert page.evaluate("jobs[0].final_size && jobs[0].width===2560 && jobs[0].height===1440 && jobs[0].pipeline_mode==='two_stage_hires'")
    page.get_by_role('button',name='就地编辑').last.click()
    page.get_by_label('成图宽度',exact=True).fill('1366')
    page.get_by_label('成图高度',exact=True).fill('769')
    button('一键生图：金色海岸').click()
    page.wait_for_function('jobs.length===2')
    assert page.evaluate('jobs[1].final_size && jobs[1].width===1366 && jobs[1].height===769')
    size.select_option('3840×2160')
    stage.click()
    send('/gen 画一张 4K 壁纸')
    assert page.evaluate("jobs[2].final_size && jobs[2].width===3840 && jobs[2].height===2160 && jobs[2].pipeline_mode==='single_pass'")
    print('PASS 2560x1440 hires, exact proposal edits, 4K single pass and ComfyUI limit')

    workflow.select_option('partial.json')
    expect(stage).to_be_enabled()
    expect(size).to_be_disabled()
    expect(size.locator('option:checked')).to_have_text('固定 768×1024')
    assert '开放 width/height 绑定' in (size.get_attribute('title') or '')
    plan = send('/gen 使用工作流尺寸')
    assert (plan['width'],plan['height'],plan['finalSize']) == (768,1024,False)
    assert page.evaluate('jobs.at(-1).width===768 && jobs.at(-1).height===1024 && !jobs.at(-1).final_size')
    workflow.select_option('krea工作流.json')
    expect(size).to_be_enabled()
    size.select_option('')
    stage.click()
    expect(size).to_have_value('')
    size.select_option('1920×1080')
    send('/gen 按相同宽高二采')
    assert page.evaluate("jobs.at(-1).width===1920 && jobs.at(-1).height===1080 && jobs.at(-1).final_size && prepared.at(-1).pipelineMode==='two_stage_hires'")
    print('PASS partial binding ignores project overrides and matching preset locks final pixels')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={'width':1280,'height':850}, reduced_motion='reduce')
        page.set_default_timeout(5500)
        verify(page)
        browser.close()
