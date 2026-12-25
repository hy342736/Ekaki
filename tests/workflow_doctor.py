"""S11 workflow import and repair. Run against Vite with a simulated Tauri bridge."""
import json
import os
import sys
from playwright.sync_api import expect, sync_playwright


def verify(page):
    page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
    page.goto(sys.argv[1], wait_until="networkidle")
    page.evaluate("""async () => {
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      const store = (await import(url)).useStudioStore;
      window.calls = [];
      const listeners = new Map();
      const callbacks = [];
      window.emitTrial = (name, payload) => callbacks[listeners.get('comfy:' + name)]({payload});
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener: () => {}};
      window.__TAURI_INTERNALS__ = {
        transformCallback: cb => callbacks.push(cb) - 1,
        invoke: async (cmd, args) => {
          calls.push({cmd,args});
          if (cmd === 'plugin:event|listen') {
            listeners.set(args.event, args.handler);
            return args.handler;
          }
          if (cmd === 'list_llm_services') return {services:[],active_id:null};
          if (cmd === 'receive_bridge_workflow') {
            if (!window.snapshot) throw '没有待接收的画布';
            return window.snapshot;
          }
          if (cmd === 'list_comfy_workflows') return window.localWorkflows ?? [];
          if (cmd === 'read_comfy_workflow_json') return window.localPayload;
          if (cmd === 'list_custom_workflows') return window.savedCopy
            ? [{id:'custom:demo',name:'bind',outputId:'149',bindings:{}}] : [];
          if (cmd === 'search_civitai_resources' && !args.cursor) return {items:[],next_cursor:'more'};
          if (cmd === 'search_civitai_resources') return {items:[{id:11,name:'Ink',versions:[
            {id:22,name:'v2',base_model:'SDXL',files:[{id:30,name:'ink.ckpt'},{id:31,name:'other.safetensors'},{id:32,name:'ink.safetensors',size_kb:1024}]}
          ]}]};
          if (cmd === 'inspect_workflow_topology') return {
            title:'bind',format:'api',nodeCount:151,baseModels:[],encodersAndVaes:[],stages:[],loras:[],promptSlots:[],capabilities:[]
          };
          if (cmd === 'get_llm_settings') return {id:'demo',name:'Demo',config:{
            base_url:'https://example.invalid/v1',model:'fixture',api:'openai-completions',context_window:32768,max_output_tokens:2048,
          }};
          if (cmd === 'fetch_llm_completion') {
            const {channel} = args;
            const chunk = {id:'answer',object:'chat.completion.chunk',created:1,model:'fixture',
              choices:[{index:0,delta:{role:'assistant',content:'先检查当前输出所需依赖'},finish_reason:'stop'}]};
            if (args.request.body.tools?.[0]?.function?.name === 'propose_workflow_patch') {
              chunk.choices[0] = {index:0,finish_reason:'tool_calls',delta:{role:'assistant',tool_calls:[{
                index:0,id:'patch1',type:'function',function:{name:'propose_workflow_patch',arguments:window.patchReply ?? '{"scale":1.5,"denoise":0.25}'}
              }]}};
            }
            channel.onmessage({type:'headers',status:200,content_type:'text/event-stream'});
            channel.onmessage({type:'chunk',bytes:new TextEncoder().encode('data: '+JSON.stringify(chunk)+'\\n\\ndata: [DONE]\\n\\n')});
            channel.onmessage({type:'done'});
          }
          const pack = {packageId:'comfyui-impact-pack',title:'ComfyUI Impact Pack',sourceKind:'registry',nodeTypes:['FaceDetailer']};
          if (cmd === 'inspect_workflow_health') {
            if (window.failCheck) throw '测试重检失败';
            const fixed = args.workflowJson.includes('local.safetensors');
            const other = args.outputId === '151';
            const outputs = [149,151].map(id=>({nodeId:String(id),title:'SaveImage',classType:'SaveImage',mode:0,canBind:false}));
            return {
              guide:{stages:window.supported && !other ? [{nodeId:'7'},{nodeId:'11'}] : [],loras:[],nodes:[
                ...(window.supported && !other ? [
                  {id:'7',classType:'KSampler',inputs:[],mode:0},
                  {id:'11',classType:'KSampler',inputs:[['latent_image','7']],mode:0}
                ] : []),
                {id:other?'150':'12',classType:other?'UltimateSDUpscale':'FaceDetailer',inputs:[],mode:0},
                {id:other?'151':'149',classType:'SaveImage',inputs:[['images',other?'150':'12']],mode:0},
              ]},
              format:'ui', title:'测试画布', convertibleToApi:!!window.supported,conversionError:window.supported?null:'未知画布挂件，请导出 API 格式 JSON。',
              comfyOnline:!window.offline,comfyError:null,selectedOutputId:other?'151':'149',outputs,
              registeredNodeTypes:window.installed && !window.offline?['FaceDetailer']:[],
              summary:{totalNodes:151,activeUpstreamNodes:other?2:149,unrelatedBranchNodes:other?149:2,
                mutedNodes:0,bypassedNodes:0,virtualNodes:0,subgraphInstances:0},
              missingNodes: other ? [{classType:'UltimateSDUpscale',nodeIds:['150'],titles:[],inSubgraph:false,
                resolutionStatus:'ambiguous',packageId:null,packageTitle:null,sourceKind:'unknown',candidates:[],reason:'有多个来源，请手动确认'}]
                : (window.installed?[]:[{classType:'FaceDetailer',nodeIds:['12','83'],titles:[],inSubgraph:false,resolutionStatus:'installable',
                    packageId:pack.packageId,packageTitle:pack.title,sourceKind:'registry',candidates:[],reason:null}]),
              models: other || fixed ? [] : window.ink ? [{id:'4::lora_name',nodeId:'4',nodeTitle:'LoraLoader',classType:'LoraLoader',
                field:'lora_name',modelType:'lora',filename:'private/styles/ink.safetensors',status:'missing',
                availableOptions:window.ink,replaceable:true,reason:null,inSubgraph:false}] : [{id:'1:unet_name',nodeId:'1',nodeTitle:'UNETLoader',classType:'UNETLoader',field:'unet_name',
                modelType:'unet',filename:'missing.safetensors',status:'missing',availableOptions:['local.safetensors'],replaceable:true,reason:null,inSubgraph:false}],
              uncertainties:[],manager:{available:true,apiVersion:'v2',canInstall:true,installDisabledReason:null,error:null,
                resolutions:[],installablePackages:other || window.installed?[]:[pack]}
            };
          }
          if (cmd === 'inspect_custom_workflow') {
            if (!window.supported) throw '未知画布挂件，请导出 API 格式 JSON。';
            const draft = args.workflowJson ? JSON.parse(args.workflowJson) : {};
            const values = draft.values || {};
            const item = (id,input,current,classType='KSampler') => ({
              nodeId:String(id),input,classType,title:classType,current:values[id+'.'+input] ?? current
            });
            const empty = Object.fromEntries(['positive','character','style','negative','seed','steps','cfg','width','height'].map(k=>[k,[]]));
            return [{nodeId:'149',title:'SaveImage',fields:{...empty,
              positive:[item(4,'text','watercolor, mountain lake','CLIPTextEncode')],
              width:[item(6,'width','512','EmptyLatentImage')],height:[item(6,'height','704','EmptyLatentImage')],
              seed:[item(7,'seed','18446744073709551615'),...(draft.patched?.denoise ? [item(14,'seed','12')] : [])],
              steps:[item(7,'steps','20'),item(11,'steps','8')],
              cfg:[item(7,'cfg','4'),item(11,'cfg','3.5')]},
              extras:[item(7,'denoise','1'),item(11,'denoise','0.3'),item(3,'strength_model','0.8','LoraLoader')]},
              {nodeId:'151',title:'SaveImage',fields:empty,extras:[]}];
          }
          if (cmd === 'apply_workflow_parameters') {
            const draft = JSON.parse(args.workflowJson);
            draft.values ??= {};
            for (const e of args.edits) {
              if (e.input === 'denoise' && Number(e.value)>1) throw '#11.denoise 请输入 0 到 1 之间的数值。';
              draft.values[e.nodeId+'.'+e.input] = e.value;
            }
            const workflowJson = JSON.stringify(draft);
            return {workflowJson,outputs:await window.__TAURI_INTERNALS__.invoke('inspect_custom_workflow',{workflowJson})};
          }
          if (cmd === 'save_custom_workflow') return {...args.input,id:'custom:demo'};
          if (cmd === 'read_custom_workflow_for_edit') return {workflowJson:window.savedCopy,
            summary:{id:'custom:demo',name:'bind',outputId:'149',bindings:{}},
            outputs:await window.__TAURI_INTERNALS__.invoke('inspect_custom_workflow',{})};
          if (cmd === 'preview_workflow_patch') return {
            workflowJson:JSON.stringify({...JSON.parse(args.workflowJson),patched:args.patch}),
            changes:['#152 Lanczos 放大 ' + args.patch.scale + ' 倍','保存节点 #149 的图像来源从 #12 改为 #152'],
            outputs:await window.__TAURI_INTERNALS__.invoke('inspect_custom_workflow',{
              workflowJson:JSON.stringify({...JSON.parse(args.workflowJson),patched:args.patch})
            })
          };
          if (cmd === 'queue_workflow_trial') {
            if (window.failTrial) throw '节点 #12 缺少依赖';
            return 'trial-id';
          }
          if (cmd === 'apply_workflow_model_replacements') return {
            workflowJson:args.workflowJson.replace('missing.safetensors',args.replacements[0].replacement),appliedCount:1,warnings:[]
          };
          if (cmd === 'export_repaired_workflow') return 'copy.json';
          if (cmd === 'install_comfy_manager_packages') {
            if (window.deny) throw 'Manager 拒绝了请求';
            return {status:'queued',apiVersion:'v2',queueStarted:true,outcomes:[{...pack,taskId:'ekaki-test',queued:true,error:null}],
              message:'已提交安装队列',restartRequired:true,nextSteps:['完成后重启 ComfyUI 并重新检查']};
          }
          if (cmd === 'get_comfy_manager_queue_status') return {available:true,apiVersion:'v2',totalCount:0,doneCount:9,inProgressCount:0,isProcessing:false,error:null,
            tasks:window.unknown?{}:{'ekaki-test':{success:!window.failed,message:window.failed?'依赖安装失败':'success'}}};
          return [];
        }
      };
      store.setState({navSection: 'profiles', comfyConnected: true, comfyEndpoint:'http://127.0.0.1:8188'});
    }""")
    expect(page.get_by_role("button", name="导入工作流", exact=True)).to_be_enabled()

    upload = page.locator('input[type=file][accept^=".json"]').first
    raw = json.dumps({"nodes":[{"id":1,"type":"UNETLoader","widgets_values":["missing.safetensors"]}], "extra":{"preserve":True}})
    upload.set_input_files({"name":"test.json","mimeType":"application/json","buffer":raw.encode()})
    panel = page.locator('section').filter(has_text="自定义工作流").first
    expect(panel).to_contain_text("FaceDetailer")

    def button(name):
        return panel.get_by_role("button", name=name, exact=True)

    def requests(command):
        return page.evaluate("cmd => calls.filter(c => c.cmd === cmd).map(c => c.args)", command)

    installs = 'install_comfy_manager_packages'
    panel.get_by_text('读懂这条工作流', exact=True).click()
    button('先修什么').click()
    answer = panel.get_by_text('先检查当前输出所需依赖', exact=True)
    expect(answer).to_be_visible()
    request = requests('fetch_llm_completion')[-1]['request']['body']
    payload = json.dumps(request, ensure_ascii=False)
    assert not request.get('tools') and 'UltimateSDUpscale' not in payload
    assert 'FaceDetailer' in payload and 'comfyui-impact-pack' in payload and 'unet' in payload
    assert 'missing.safetensors' not in payload and 'local.safetensors' not in payload
    assert not requests('save_custom_workflow') and not requests(installs)
    button('安装').click()
    confirm = page.get_by_role("region", name="确认安装第三方插件")
    expect(confirm).to_contain_text('comfyui-impact-pack')
    confirm.get_by_role("button", name="取消").click()
    assert not requests(installs)
    button('安装').click()
    page.get_by_label('体检目标输出', exact=True).select_option('151')
    expect(panel).to_contain_text('UltimateSDUpscale')
    expect(confirm).to_have_count(0)
    expect(answer).to_have_count(0)
    expect(button('安装')).to_have_count(0)
    assert not requests(installs)
    page.get_by_label('体检目标输出', exact=True).select_option('149')
    page.set_viewport_size({"width":760,"height":760})
    expect(panel).to_contain_text('FaceDetailer')
    assert panel.evaluate('el => el.scrollWidth <= el.clientWidth')
    page.evaluate('window.deny = true')
    button('安装').click()
    button('确认安装').click()
    expect(panel).to_contain_text('Manager 拒绝了请求')
    page.evaluate('window.deny = false')
    button('安装').click()
    button('确认安装').click()
    expect(panel).to_contain_text('已提交安装队列')
    expect(panel).to_contain_text('重启 ComfyUI')
    assert len(requests(installs)) == 2
    assert requests(installs)[-1]['packageIds'] == ['comfyui-impact-pack']
    page.evaluate('window.unknown = true')
    button('查看队列').click()
    expect(panel).to_contain_text('安装结果待核实')
    assert requests('get_comfy_manager_queue_status')[-1]['taskIds'] == ['ekaki-test']
    page.evaluate('window.unknown = false; window.failed = true')
    button('查看队列').click()
    expect(panel).to_contain_text('依赖安装失败')
    button('重新安装').click()
    expect(confirm).to_be_visible()
    assert len(requests(installs)) == 2
    page.evaluate('window.failed = false')
    button('确认安装').click()
    expect(panel).to_contain_text('安装完成，请手动重启')
    expect(panel).not_to_contain_text('节点已生效')
    page.evaluate('window.offline = true')
    button('重新体检').click()
    expect(panel).to_contain_text('等待 ComfyUI 上线')
    expect(panel).not_to_contain_text('节点已生效')
    page.evaluate('window.offline = false')
    button('重新体检').click()
    expect(panel).to_contain_text('仍缺 FaceDetailer')
    page.evaluate('window.installed = true')
    button('重新体检').click()
    expect(panel).to_contain_text('节点已生效（FaceDetailer）')
    expect(button('重新安装')).to_have_count(0)
    assert len(requests(installs)) == 3
    print("PASS ambiguous sources, output isolation, explicit consent, rejection, recheck and narrow layout")
    panel.locator('select').filter(has_text='local.safetensors').select_option('local.safetensors')
    button('替换').click()
    expect(panel).not_to_contain_text('missing.safetensors')
    button('导出修复副本').click()
    data = json.loads(requests('export_repaired_workflow')[-1]['workflowJson'])
    assert data['nodes'][0]['widgets_values'] == ['local.safetensors'] and data['extra']['preserve']
    button('撤销全部替换').click()
    expect(panel).to_contain_text('missing.safetensors')
    assert requests('inspect_workflow_health')[-1]['workflowJson'] == raw
    assert not requests('save_custom_workflow')
    print("PASS replace, export copy, restore original and no implicit save")
    page.evaluate("window.ink = ['my/INK.safetensors', 'alt.safetensors']")
    button('重新体检').click()
    local = page.get_by_label('为节点 #4 的 private/styles/ink.safetensors 选择替代模型')
    expect(local).to_have_value('my/INK.safetensors')
    page.evaluate("window.ink.push('another/ink.safetensors')")
    button('重新体检').click()
    expect(local).to_have_value('')
    expect(button('替换')).to_be_disabled()
    assert len(requests('apply_workflow_model_replacements')) == 1
    panel.get_by_text('在 Civitai 查找', exact=True).click()
    search = page.get_by_label('Civitai 搜索词')
    expect(search).to_have_value('ink')
    assert not requests('search_civitai_resources')
    search.press('Enter')
    button('本页无匹配文件，继续查找').click()
    assert requests('search_civitai_resources')[-1]['cursor'] == 'more'
    expect(panel).to_contain_text('找到同名文件')
    assert requests('search_civitai_resources')[-1]['query'] == 'ink'
    assert requests('search_civitai_resources')[-1]['kind'] == 'LORA'
    assert not requests('open_civitai_resource')
    button('浏览器下载').click()
    assert requests('open_civitai_resource')[-1] == {'modelId':11,'versionId':22,'fileId':32}
    assert not requests('save_custom_workflow')
    print("PASS local basename match, ambiguity, opt-in Civitai query and exact file download")
    button('取消').click()
    page.evaluate('window.ink = null; window.supported = true')
    checks = len(requests('inspect_workflow_health'))
    upload.set_input_files({"name":"bind.json","mimeType":"application/json","buffer":raw.encode()})
    output = panel.get_by_role('combobox', name='最终成图输出')
    expect(output).to_have_value('')
    expect(button('保存并选用')).to_be_disabled()
    assert len(requests('inspect_workflow_health')) == checks
    output.select_option('151')
    expect(panel).to_contain_text('UltimateSDUpscale')
    expect(panel.get_by_label('步数 #7')).to_have_count(0)
    expect(page.get_by_label('体检目标输出', exact=True)).to_have_count(0)
    output.select_option('149')
    expect(panel).not_to_contain_text('已提交安装队列')
    panel.get_by_label('步数 #7').fill('22')
    button('应用参数').click()
    expect(button('撤销调参')).to_be_visible()
    panel.locator('select').filter(has_text='local.safetensors').select_option('local.safetensors')
    button('替换').click()
    expect(button('撤销全部替换')).to_be_visible()
    expect(button('撤销调参')).to_have_count(0)
    button('撤销全部替换').click()
    expect(panel.get_by_label('步数 #7')).to_have_value('22')
    button('撤销调参').click()
    expect(panel.get_by_label('步数 #7')).to_have_value('20')
    panel.locator('select').filter(has_text='local.safetensors').select_option('local.safetensors')
    button('替换').click()
    expect(panel).to_contain_text('未发现缺失节点或模型')
    expect(output).to_have_value('149')
    expect(panel.get_by_label('种子 #7')).to_have_value('18446744073709551615')
    expect(button('保存并选用')).to_be_disabled()
    panel.get_by_role('combobox', name='步数 · 请选择').select_option(index=2)
    panel.get_by_role('combobox', name='CFG · 请选择').select_option(value='closed')
    expect(button('保存并选用')).to_be_enabled()
    expect(panel).to_contain_text('二采 #11')
    panel.get_by_label('画幅预设 #6').select_option('2')
    expect(panel.get_by_label('宽度 #6')).to_have_value('1024')
    expect(output).to_be_disabled()
    button('放弃修改').click()
    expect(panel.get_by_label('宽度 #6')).to_have_value('512')
    panel.get_by_label('重绘强度 #11').fill('1.4')
    button('应用参数').click()
    expect(panel).to_contain_text('请输入 0 到 1')
    panel.get_by_label('重绘强度 #11').fill('0.35')
    button('应用参数').click()
    expect(panel.get_by_label('重绘强度 #11')).to_have_value('0.35')
    button('撤销调参').click()
    expect(panel.get_by_label('重绘强度 #11')).to_have_value('0.3')
    panel.get_by_text('改造与试跑', exact=True).click()
    panel.get_by_label('二采强度', exact=True).check()
    button('预览改动').click()
    button('应用到副本').click()
    expect(button('保存副本并选用')).to_be_disabled()
    expect(panel.get_by_role('combobox', name='Seed · 请选择')).to_be_visible()
    button('暂不开放待选项').click()
    expect(button('保存副本并选用')).to_be_enabled()
    button('撤销改造').click()
    expect(button('保存并选用')).to_be_enabled()
    assert panel.evaluate('el => el.scrollWidth <= el.clientWidth')
    panel.get_by_text('读懂这条工作流', exact=True).click()
    question = panel.get_by_label('工作流问题')
    question.fill('这条线怎么出图？')
    question.press('Enter')
    expect(answer).to_be_visible()
    assert not requests('save_custom_workflow')
    assert '这条线怎么出图' in json.dumps(requests('fetch_llm_completion')[-1]['request']['body'], ensure_ascii=False)
    button('保存并选用').click()
    saved = requests('save_custom_workflow')[-1]['input']
    assert saved['outputId'] == '149' and saved['name'] == 'bind'
    assert saved['bindings']['steps']['nodeId'] == '7' and 'cfg' not in saved['bindings']
    assert json.loads(saved['workflowJson']) == data
    print("PASS explicit output selection, recheck and saving a repaired workflow")
    page.evaluate("""async raw => {
      window.savedCopy = raw;
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      (await import(url)).useStudioStore.setState({navSection:'profiles'});
    }""", saved['workflowJson'])
    page.evaluate('window.offline = true')
    button('编辑参数与映射').click()
    expect(panel).to_contain_text('对话可调项 · 0 项已开放')
    panel.get_by_text('改造与试跑', exact=True).click()
    expect(button('试跑一张')).to_be_disabled()
    page.evaluate('window.offline = false')
    button('重新体检').click()
    panel.get_by_text('改造与试跑', exact=True).click()
    panel.get_by_label('改造需求').fill('放大一点后再二采')
    previous_previews = requests('preview_workflow_patch')
    for reply, error in [({}, '未提出可预览的改动'), ({'unsupported':'不支持这个顺序'}, '不支持这个顺序')]:
        page.evaluate('reply => window.patchReply=JSON.stringify(reply)', reply)
        button('AI 拟方案').click()
        expect(page.get_by_text(error,exact=False).first).to_be_visible()
        assert requests('preview_workflow_patch') == previous_previews
    page.evaluate('window.patchReply=undefined')
    button('AI 拟方案').click()
    expect(button('应用到副本')).to_be_visible()
    plan = requests('preview_workflow_patch')[-1]
    assert plan['patch'] == {'scale':1.5,'denoise':0.25} and plan['outputId'] == '149'
    assert 'local.safetensors' not in json.dumps(requests('fetch_llm_completion')[-1]['request']['body'])
    assert not requests('queue_workflow_trial')
    assert len(requests('save_custom_workflow')) == 1
    button('应用到副本').click()
    expect(button('撤销改造')).to_be_visible()
    assert json.loads(requests('inspect_workflow_health')[-1]['workflowJson'])['patched'] == plan['patch']
    expect(output).to_be_disabled()
    page.evaluate('window.failCheck = true')
    button('重新体检').click()
    expect(panel).to_contain_text('测试重检失败')
    page.evaluate('window.failCheck = false')
    button('撤销改造').click()
    expect(output).to_be_enabled()
    expect(panel.get_by_text('改造与试跑', exact=True)).to_be_visible()
    assert json.loads(requests('inspect_workflow_health')[-1]['workflowJson']) == data
    panel.get_by_text('改造与试跑', exact=True).click()
    panel.get_by_label('放大倍率', exact=True).check()
    expect(button('试跑一张')).to_have_count(0)
    expect(button('保存修改')).to_be_disabled()
    button('预览改动').click()
    button('应用到副本').click()
    panel.get_by_label('步数 #11').fill('9')
    panel.get_by_label('步数 #11').press('Enter')
    panel.get_by_label('模型权重 #3').fill('-0.2')
    panel.get_by_label('种子 #7').fill('18446744073709551614')
    expect(button('试跑一张')).to_be_disabled()
    expect(button('保存副本并选用')).to_be_disabled()
    button('应用参数').click()
    expect(panel.get_by_label('步数 #7')).to_have_value('20')
    expect(panel.get_by_label('步数 #11')).to_have_value('9')
    page.evaluate('window.failTrial = true')
    button('试跑一张').click()
    expect(panel).to_contain_text('节点 #12 缺少依赖')
    page.evaluate('window.failTrial = false')
    button('试跑一张').click()
    expect(button('停止试跑')).to_be_visible()
    expect(button('重新体检')).to_be_disabled()
    expect(button('撤销调参')).to_be_disabled()
    job = requests('queue_workflow_trial')[-1]
    assert json.loads(job['workflowJson'])['values'] == {'11.steps':'9','3.strength_model':'-0.2','7.seed':'18446744073709551614'}
    assert job['outputId'] == '149' and json.loads(job['workflowJson'])['patched'] == {'scale':1.5}
    page.evaluate("""id => {
      emitTrial('progress',{shot_id:id,value:2,max:8});
      emitTrial('completed',{shot_id:'other',image_url:'wrong'});
    }""", job['shotId'])
    expect(panel).to_contain_text('采样 2 / 8')
    page.evaluate("""id => emitTrial('completed',{shot_id:id,image_url:'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='})""",job['shotId'])
    expect(panel.get_by_alt_text('试跑成图')).to_be_visible()
    assert not requests('queue_txt2img')
    button('保存副本并选用').click()
    copy = requests('save_custom_workflow')[-1]['input']
    assert not copy.get('id') and copy['workflowJson'] == job['workflowJson']
    assert copy['bindings'] == {}
    print("PASS parameter presets, independent sampler and LoRA edits, 64-bit seed, undo and binding choices")
    print("PASS AI proposal, manual plan, undo, offline gate, recheck, single-output trial and save as copy")
    page.evaluate("""async () => {
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      (await import(url)).useStudioStore.setState({navSection:'profiles'});
    }""")
    button('接收本机画布').click()
    expect(panel).to_contain_text('没有待接收的画布')
    page.evaluate("""async sourceCanvasJson => {
      const workflowJson = JSON.stringify({model:'local.safetensors'});
      const outputs = await window.__TAURI_INTERNALS__.invoke('inspect_custom_workflow',{workflowJson});
      window.snapshot = {sourceCanvasJson,workflowJson,outputs:[outputs[0]]};
    }""", raw)
    button('接收本机画布').click()
    expect(button('接收本机画布')).to_be_disabled()
    expect(panel).to_contain_text('未发现缺失节点或模型')
    assert json.loads(requests('inspect_workflow_health')[-1]['workflowJson']) == {'model':'local.safetensors'}
    assert len(requests('save_custom_workflow')) == 2
    button('暂不开放待选项').click()
    panel.get_by_label('步数 #7').fill('17')
    button('应用参数').click()
    button('导出原画布').click()
    assert requests('export_repaired_workflow')[-1]['workflowJson'] == raw
    button('保存副本并选用').click()
    bridge = requests('save_custom_workflow')[-1]['input']
    assert bridge['sourceCanvasJson'] == raw and not bridge.get('id')
    assert json.loads(bridge['workflowJson'])['values']['7.steps'] == '17'
    print("PASS Bridge empty inbox, scoped health check, adjustment, canvas export and independent save")

    page.evaluate("""async sourceCanvasJson => {
      window.localWorkflows = ['krea工作流.json', '内置：Anima 文生图'];
      window.localPayload = {workflowJson: JSON.stringify({model:'local.safetensors'}), sourceCanvasJson};
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
      (await import(url)).useStudioStore.setState({navSection:'profiles', comfyConnected:true});
    }""", raw)
    expect(panel.get_by_text('krea工作流.json')).to_be_visible()
    expect(panel.get_by_text('内置：Anima 文生图')).to_have_count(0)
    button('一键导入并开放参数').click()
    expect(panel).to_contain_text('已自动识别输出 #149')
    expect(panel).to_contain_text('另有 2 项存在多个候选节点')
    button('暂不开放待选项').click()
    button('保存并选用').click()
    quick = requests('save_custom_workflow')[-1]['input']
    assert quick['name'] == 'krea工作流' and quick['sourceCanvasJson'] == raw and quick['outputId'] == '149'
    assert quick['bindings']['width']['nodeId'] == '6' and quick['bindings']['height']['nodeId'] == '6'
    print("PASS local ComfyUI workflow list and one-click import with auto-opened bindings")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True, channel=os.getenv("PLAYWRIGHT_CHANNEL"))
    page = browser.new_page(viewport={"width": 1200, "height": 850}, reduced_motion="reduce")
    page.set_default_timeout(6000)
    errors = []
    page.on("pageerror", lambda error: errors.append(error.stack))
    try:
        verify(page)
        assert not errors, errors
    finally:
        browser.close()
