"""WO-3D toolset consolidation regression. Pass the Vite URL as argv[1]."""
import json
import os
import sys

from playwright.sync_api import expect, sync_playwright

from lora_mix import install_fixture


PERMANENT = [
    "list_resources",
    "inspect_workflow",
    "find_images",
    "read_image",
    "draw",
    "revise_image_prompt",
    "adjust_lora_weights",
    "open_inpaint",
    "creation_plan",
    "save_visual_profile",
    "load_toolkit",
]
CODING = ["read_local", "search_local", "write_local_file", "edit_local_file", "run_command"]
WORKFLOW = ["query_comfy_nodes", "read_workflow_json", "diagnose_workflow", "save_workflow"]
ONLINE = ["search_web", "read_webpage", "search_loras", "download_lora"]
FULL_LORA = "Anima/character/Very_Long_Character_Rin_v3.safetensors"
WORKFLOW_JSON = '{"9":{"class_type":"SaveImage","inputs":{"filename_prefix":"ekaki"}}}'


def install_scripted_fixture(page):
    page.evaluate(r"""() => {
      const baseInvoke = __TAURI_INTERNALS__.invoke;
      const fullLora = 'Anima/character/Very_Long_Character_Rin_v3.safetensors';
      window.llmCalls = [];
      window.scriptedTurns = [];
      window.scriptedTurnSeq = 0;
      window.civitaiCalls = [];
      window.webCalls = [];
      window.workflowValidCalls = [];
      window.savedWorkflows = [];
      window.queueCalls = [];
      window.codingCalls = { read: 0, list: 0 };
      window.dialogOpenEvents = 0;
      window.dialogWasOpen = false;

      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'list_comfy_loras') {
          const inventory = await baseInvoke(cmd, args);
          return {
            ...inventory,
            groups: {
              ...inventory.groups,
              character: [{ ...inventory.groups.character[0], filename: fullLora }],
            },
          };
        }
        if (cmd === 'inspect_comfy_environment') {
          const env = await baseInvoke(cmd, args);
          return { ...env, loras: env.loras.map(name => name === 'rin.safetensors' ? fullLora : name) };
        }
        if (cmd === 'read_comfy_workflow' || cmd === 'sync_latest_comfy_workflow') {
          const wf = await baseInvoke(cmd, args);
          return { ...wf, lora_name: wf.lora_name === 'rin.safetensors' ? fullLora : wf.lora_name };
        }
        if (cmd === 'validate_and_save_workflow') {
          workflowValidCalls.push(args);
          const saved = args.validateOnly ? null : {
            id: 'custom:wo3d-saved', name: args.name, outputId: '9', bindings: {},
          };
          if (saved) savedWorkflows.push(saved);
          return {
            valid: true, saved, comfy_online: true, errors: [], warnings: [], missing_nodes: [],
            detected_output_id: '9', detected_bindings: {},
          };
        }
        if (cmd === 'search_civitai_resources') {
          civitaiCalls.push(args);
          return {
            items: [{
              id: 9012, name: 'Watercolor Wash', creator: 'wo3d_artist',
              description: '<p>Soft anime watercolor brushwork.</p>', downloads: 1200, likes: 340,
              tags: ['style', 'watercolor'],
              versions: [{
                id: 4567, name: 'v1.0', base_model: args.baseModel || 'Anima',
                description: '<p>Best at 0.7.</p>', published_at: '2026-12-01T00:00:00Z',
                trigger_words: ['soft_wash'], prompt_examples: ['watercolor, soft light'], preview_urls: [],
                files: [{
                  id: 8899, name: 'very_long_watercolor_wash_v2.safetensors', size_kb: 225280,
                  format: 'SafeTensor', precision: 'fp16', primary: true,
                }],
              }],
            }],
            next_cursor: null,
          };
        }
        if (cmd === 'search_web') {
          webCalls.push(args);
          return [{ title: 'WO-3D Exa should not run', url: 'https://example.invalid/', snippet: 'unexpected' }];
        }
        if (cmd === 'coding_read_file') {
          codingCalls.read++;
          if (args.path.replace(/[\\/]+$/, '') === 'D:\\Ekaki') {
            throw new Error('目标不是普通文件，无法读取文本。');
          }
          return {
            path: args.path, totalLines: 2, startLine: 1, endLine: 2, truncated: false,
            content: '1: alpha = 1\n2: beta = 2\n',
          };
        }
        if (cmd === 'coding_list_dir') {
          codingCalls.list++;
          return {
            root: args.path,
            entries: [
              { relPath: 'src', kind: 'dir', sizeBytes: 0 },
              { relPath: 'package.json', kind: 'file', sizeBytes: 2048 },
            ],
            truncated: false,
          };
        }
        if (cmd === 'queue_txt2img') {
          queueCalls.push(args.request);
          return baseInvoke(cmd, args);
        }
        if (cmd !== 'fetch_llm_completion') return baseInvoke(cmd, args);

        const { request, channel } = args;
        llmCalls.push(request.body);
        const next = scriptedTurns.shift() || { text: 'done' };
        const callId = 'wo3d_call_' + (++scriptedTurnSeq);
        const delta = next.tool
          ? {
              role: 'assistant',
              tool_calls: [{
                index: 0, id: callId, type: 'function',
                function: { name: next.tool, arguments: JSON.stringify(next.args || {}) },
              }],
            }
          : { role: 'assistant', content: next.text || 'done' };
        const chunk = {
          id: 'wo3d_response', object: 'chat.completion.chunk', created: 1, model: 'fixture',
          choices: [{ index: 0, delta, finish_reason: next.tool ? 'tool_calls' : 'stop' }],
        };
        channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
        channel.onmessage({
          type: 'chunk',
          bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n'),
        });
        channel.onmessage({ type: 'done' });
      };

      window.__toolNames = body => (body.tools || []).map(tool => tool.function.name);
      window.__systemPrompt = body => {
        if (typeof body.systemPrompt === 'string') return body.systemPrompt;
        const system = (body.messages || []).find(message => message.role === 'system');
        if (typeof system?.content === 'string') return system.content;
        return system?.content === undefined ? '' : JSON.stringify(system.content);
      };
      window.__sameSystemPrompt = (left, right) => __systemPrompt(left) === __systemPrompt(right);
      window.__toolResultText = result => result.content
        .map(part => part.type === 'text' ? part.text : '')
        .join('\n');
      window.__transcriptResults = () => {
        const message = store.getState().messages.at(-1);
        return (message?.agentRun?.transcript || []).filter(entry => entry.role === 'toolResult');
      };
      window.__resetTurnTracking = () => {
        scriptedTurns.length = 0;
        dialogOpenEvents = 0;
        dialogWasOpen = false;
      };

      new MutationObserver(() => {
        const open = [...document.querySelectorAll('[role="dialog"]')].some(element =>
          !element.hidden && element.getAttribute('aria-hidden') !== 'true');
        if (open && !dialogWasOpen) dialogOpenEvents++;
        dialogWasOpen = open;
      }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-hidden'] });

      store.setState({
        comfyEnv: {
          ...store.getState().comfyEnv,
          loras: store.getState().comfyEnv.loras.map(name => name === 'rin.safetensors' ? fullLora : name),
        },
      });
    }""")


def reset_state(page, web_mode="auto", permission="full"):
    return page.evaluate(r"""async ({ mode, permission }) => {
      const { setWebSearchMode } = await import('/src/lib/webSearchMode.ts');
      setWebSearchMode(mode);
      __resetTurnTracking();
      civitaiCalls.length = 0;
      webCalls.length = 0;
      workflowValidCalls.length = 0;
      savedWorkflows.length = 0;
      queueCalls.length = 0;
      codingCalls.read = 0;
      codingCalls.list = 0;
      store.getState().createNewSession();
      store.setState({
        agentPermissionMode: permission,
        excludedContext: [], freshMix: undefined, autoLoras: true, selectedLoras: [], removedLoras: [],
        draftAttachments: [], selectedComfyWorkflow: '内置：Anima', pipelineMode: undefined,
        characters: [{
          id: 'rin', kind: 'character', name: '凛月', appearanceTags: ['blue eyes'],
          triggerWord: 'rin', negativeAvoid: ['red eyes'],
        }],
      });
      return store.getState().activeSessionId;
    }""", {"mode": web_mode, "permission": permission})


def queue_turns(page, turns):
    page.evaluate("turns => { scriptedTurns.push(...turns); }", turns)


def send_and_wait(page, prompt, intent=None):
    start = page.evaluate("llmCalls.length")
    page.evaluate(
        "async ({ prompt, intent, start }) => { await store.getState().sendChatPrompt(prompt, intent ? { intent } : undefined); window.__turnRequests = llmCalls.slice(start); }",
        {"prompt": prompt, "intent": intent, "start": start},
    )
    page.wait_for_function("!store.getState().agentControllers.size")
    return page.evaluate("__turnRequests")


def send_ui_and_wait(page, prompt):
    start = page.evaluate("llmCalls.length")
    page.get_by_label("Ekaki 对话输入框").fill(prompt)
    page.get_by_role("button", name="发送创作需求", exact=True).click()
    page.wait_for_function("start => llmCalls.length > start && !store.getState().agentControllers.size", arg=start)
    return page.evaluate("start => llmCalls.slice(start)", start)


def names(request):
    return [tool["function"]["name"] for tool in request.get("tools", [])]


def verify_permanent_toolsets(page):
    sid = reset_state(page)
    queue_turns(page, [{"text": "你好，我们可以先聊构图。"}])
    requests = send_and_wait(page, "你好，先聊聊构图")
    assert len(requests) == 1
    assert names(requests[0]) == PERMANENT, names(requests[0])
    assert page.evaluate("() => __systemPrompt(llmCalls[0]).length > 0")
    stats = page.evaluate(
        "() => ({ permanentCount: __toolNames(llmCalls[0]).length, schemaBytes: new TextEncoder().encode(JSON.stringify(llmCalls[0].tools)).length })"
    )
    assert stats["permanentCount"] == 11
    print("TOOLSET_STATS: " + json.dumps(stats, ensure_ascii=False, separators=(",", ":")))
    assert page.evaluate("sid => (store.getState().sessions.find(session => session.id === sid).loadedToolkits ?? [])", sid) == []
    print("PASS 11 permanent tools, exact order, and TOOLSET_STATS schemaBytes")


def verify_same_turn_coding(page):
    sid = reset_state(page)
    queue_turns(page, [
        {"tool": "load_toolkit", "args": {"kit": "coding", "reason": "读取脚本"}},
        {"tool": "read_local", "args": {"path": r"D:\Ekaki"}},
        {"tool": "read_local", "args": {"path": r"D:\Ekaki\a.txt", "startLine": 1, "maxDepth": 2}},
        {"text": "目录已读取，混合参数已拒绝。"},
    ])
    first = send_and_wait(page, "开始处理这个任务")
    assert len(first) == 4, len(first)
    assert names(first[0]) == PERMANENT
    for request in first[1:]:
        assert names(request) == PERMANENT + CODING, names(request)
    assert page.evaluate(
        "requests => JSON.stringify(requests[0].tools.slice(0, 11)) === JSON.stringify(requests[1].tools.slice(0, 11)) && requests.slice(1).every(request => JSON.stringify(request.tools.slice(11)) === JSON.stringify(requests[1].tools.slice(11)))",
        first,
    )
    assert page.evaluate("requests => requests.every(request => __sameSystemPrompt(request, requests[0]))", first)

    results = page.evaluate("__transcriptResults")
    reads = [result for result in results if result["toolName"] == "read_local"]
    assert len(reads) == 2, results
    directory = json.loads(reads[0]["content"][0]["text"])
    assert reads[0]["isError"] is False and directory["kind"] == "directory" and directory["root"] == r"D:\Ekaki"
    assert reads[1]["isError"] is True
    assert "不能同时传入" in reads[1]["content"][0]["text"]
    assert page.evaluate("codingCalls.read === 1 && codingCalls.list === 1")
    assert page.evaluate("sid => store.getState().sessions.find(session => session.id === sid).loadedToolkits", sid) == ["coding"]

    queue_turns(page, [{"text": "本轮工具已保留。"}])
    second = send_and_wait(page, "继续这个任务")
    assert len(second) == 1 and names(second[0]) == PERMANENT + CODING
    assert page.evaluate(
        "args => JSON.stringify(args.second[0].tools) === JSON.stringify(args.first.at(-1).tools) && __sameSystemPrompt(args.second[0], args.first[0])",
        {"first": first, "second": second},
    )
    print("PASS same-turn coding mount, tail append, stable system prompt, directory fallback, mixed-parameter error, and frozen Turn 2 tools")


def verify_workflow_approval(page):
    sid = reset_state(page, permission="auto")
    page.evaluate("""() => {
      const session = store.getState().sessions.find(item => item.id === store.getState().activeSessionId);
      store.getState().markSessionToolkitLoaded(session.id, 'coding');
    }""")
    queue_turns(page, [
        {"tool": "load_toolkit", "args": {"kit": "workflow", "reason": "校验工作流"}},
        {"tool": "save_workflow", "args": {"dryRun": True, "workflowJson": WORKFLOW_JSON}},
        {"tool": "save_workflow", "args": {"dryRun": False, "name": "测试流程", "workflowJson": WORKFLOW_JSON}},
        {"text": "工作流已校验并保存。"},
    ])
    page.evaluate("""() => {
      window.__dialogDuringDryRun = null;
      window.__workflowRequestStart = llmCalls.length;
      const prevInvoke = __TAURI_INTERNALS__.invoke;
      window.__origWorkflowInvoke = prevInvoke;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'validate_and_save_workflow' && args.validateOnly === true) {
          window.__dialogDuringDryRun = document.querySelectorAll('[role="dialog"]').length;
        }
        return prevInvoke(cmd, args);
      };
      window.__pendingWorkflow = store.getState().sendChatPrompt('继续处理刚才的任务');
    }""")
    page.wait_for_function("workflowValidCalls.length === 1")
    assert page.evaluate("window.__dialogDuringDryRun") == 0
    assert page.evaluate("workflowValidCalls[0].validateOnly === true")
    dialog = page.get_by_role("dialog", name="校验并保存工作流")
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text("新建工作流 · 测试流程")
    expect(dialog).to_contain_text("#9 SaveImage")
    assert page.evaluate("workflowValidCalls.length === 1")
    dialog.get_by_role("button", name="仅允许这次", exact=True).click()
    page.evaluate("__pendingWorkflow")
    page.evaluate("__TAURI_INTERNALS__.invoke = window.__origWorkflowInvoke")
    page.wait_for_function("!store.getState().agentControllers.size")
    requests = page.evaluate("start => llmCalls.slice(start)", page.evaluate("__workflowRequestStart"))
    expected = PERMANENT + CODING + WORKFLOW
    assert len(requests) == 4, len(requests)
    assert names(requests[0]) == PERMANENT + CODING
    for request in requests[1:]:
        assert names(request) == expected, names(request)
    assert page.evaluate(
        "requests => JSON.stringify(requests[1].tools.slice(0, 16)) === JSON.stringify(requests[0].tools) && requests.slice(1).every(request => JSON.stringify(request.tools.slice(16)) === JSON.stringify(requests[1].tools.slice(16)))",
        requests,
    )
    assert page.evaluate("requests => requests.every(request => __sameSystemPrompt(request, requests[0]))", requests)
    assert page.evaluate("workflowValidCalls.map(call => call.validateOnly)") == [True, False]
    workflow_results = page.evaluate("__transcriptResults")
    dry_run_result = next(result for result in workflow_results if result["toolName"] == "save_workflow")
    assert dry_run_result["isError"] is False
    assert json.loads(dry_run_result["content"][0]["text"])["valid"] is True
    assert page.evaluate("savedWorkflows.length === 1 && savedWorkflows[0].name === '测试流程'")
    assert page.evaluate("sid => store.getState().sessions.find(session => session.id === sid).loadedToolkits", sid) == ["coding", "workflow"]
    assert page.evaluate("dialogOpenEvents === 1")
    print("PASS workflow toolkit same-turn mount, dryRun without approval, save approval, and validateOnly false")


def verify_online_and_offline(page):
    sid = reset_state(page, web_mode="auto")
    queue_turns(page, [
        {"tool": "search_loras", "args": {"query": "watercolor", "source": "civitai"}},
        {"tool": "search_web", "args": {"query": "watercolor"}},
        {"text": "已找到水彩 LoRA。"},
    ])
    online = send_and_wait(page, "去 Civitai 找一个水彩 LoRA")
    assert len(online) == 3, len(online)
    for request in online:
        assert names(request) == PERMANENT + ONLINE, names(request)
    assert page.evaluate("requests => requests.every(request => __sameSystemPrompt(request, requests[0]))", online)
    assert page.evaluate("sid => store.getState().sessions.find(session => session.id === sid).loadedToolkits", sid) == ["online"]
    results = page.evaluate("__transcriptResults")
    search = next(result for result in results if result["toolName"] == "search_loras")
    web = next(result for result in results if result["toolName"] == "search_web")
    assert search["isError"] is False
    assert json.loads(search["content"][0]["text"])["candidates"][0]["fileName"] == "very_long_watercolor_wash_v2.safetensors"
    assert web["isError"] is True and "本轮已停用网页搜索" in web["content"][0]["text"]
    assert page.evaluate("civitaiCalls.length === 1 && civitaiCalls[0].kind === 'LORA'")
    assert page.evaluate("webCalls.length === 0")

    page.evaluate("""async () => {
      const { setWebSearchMode } = await import('/src/lib/webSearchMode.ts');
      setWebSearchMode('off');
      __resetTurnTracking();
    }""")
    queue_turns(page, [
        {"tool": "search_loras", "args": {"query": "ink", "source": "civitai"}},
        {"text": "联网已关闭。"},
    ])
    offline = send_and_wait(page, "继续刚才的任务")
    assert len(offline) == 2
    for request in offline:
        assert names(request) == PERMANENT + ONLINE
    assert page.evaluate(
        "args => args.offline.every(request => JSON.stringify(request.tools) === JSON.stringify(args.online[0].tools))",
        {"online": online, "offline": offline},
    )
    blocked = page.evaluate("__transcriptResults")
    assert blocked[0]["toolName"] == "search_loras" and blocked[0]["isError"] is True
    assert "联网已关闭" in blocked[0]["content"][0]["text"]
    assert page.evaluate("civitaiCalls.length === 1 && webCalls.length === 0")

    reset_state(page, web_mode="off")
    queue_turns(page, [
        {"tool": "load_toolkit", "args": {"kit": "online", "reason": "测试"}},
        {"text": "在线工具包未加载。"},
    ])
    rejected = send_and_wait(page, "继续处理刚才的任务")
    assert len(rejected) == 2
    assert names(rejected[0]) == PERMANENT and names(rejected[1]) == PERMANENT
    rejected_result = page.evaluate("__transcriptResults")[0]
    assert rejected_result["toolName"] == "load_toolkit" and rejected_result["isError"] is True
    assert "联网已关闭" in rejected_result["content"][0]["text"]
    assert page.evaluate("(store.getState().sessions.find(session => session.id === store.getState().activeSessionId).loadedToolkits ?? [])") == []
    assert page.evaluate("civitaiCalls.length === 0 && webCalls.length === 0")
    print("PASS online preload, Civitai-only routing, Exa disabledReason, frozen offline schemas, zero offline Civitai calls, and offline loader rejection")


def verify_draw_and_queue(page):
    reset_state(page, web_mode="auto", permission="auto")
    queue_turns(page, [
        {"tool": "list_resources", "args": {"kind": "loras"}},
        {"tool": "draw", "args": {"variants": [
            {
                "title": "星空方案一", "rationale": "清透夜色", "positive": "starry sky, soft light",
                "loras": [{"id": "L1", "weight": 0.7, "reason": "角色氛围"}],
                "width": 832, "height": 1216, "steps": 28, "cfg": 5,
            },
            {
                "title": "星空方案二", "rationale": "层叠星云", "positive": "starry sky, blue nebula",
                "loras": [{"id": "L1", "weight": 0.55, "reason": "柔和轮廓"}],
                "width": 832, "height": 1216, "steps": 30, "cfg": 5.5,
            },
        ]}},
        {"text": "已给出两版星空方案。"},
    ])
    plan_requests = send_ui_and_wait(page, "/plan 给两版方案")
    assert len(plan_requests) == 3, len(plan_requests)
    assert page.evaluate("dialogOpenEvents === 0 && document.querySelectorAll('[role=\"dialog\"]').length === 0")
    message = page.evaluate("store.getState().messages.at(-1)")
    assert not message.get("isError"), message
    assert len(message["proposals"]) == 2, message
    assert [proposal["loras"][0]["filename"] for proposal in message["proposals"]] == [FULL_LORA, FULL_LORA]
    assert [proposal["loras"][0]["weight"] for proposal in message["proposals"]] == [0.7, 0.55]
    inventory_result = next(result for result in message["agentRun"]["transcript"] if result["role"] == "toolResult" and result["toolName"] == "list_resources")
    inventory = json.loads(inventory_result["content"][0]["text"])
    assert inventory["groups"]["character"][0]["id"] == "L1"
    assert inventory["groups"]["character"][0]["filename"] == FULL_LORA
    tool_order = [
        part["name"]
        for entry in message["agentRun"]["transcript"]
        if entry["role"] == "assistant"
        for part in entry.get("content", [])
        if part.get("type") == "toolCall"
    ]
    assert tool_order == ["list_resources", "draw"], tool_order
    proposal_region = page.get_by_role("region", name="多版创作提案")
    expect(proposal_region).to_have_count(1)
    expect(proposal_region).to_be_visible()
    expect(proposal_region.get_by_role("button", name="一键生图：星空方案一", exact=True)).to_be_visible()
    expect(proposal_region.get_by_role("button", name="一键生图：星空方案二", exact=True)).to_be_visible()

    reset_state(page, web_mode="auto", permission="auto")
    queue_turns(page, [
        {"tool": "list_resources", "args": {"kind": "loras"}},
        {"tool": "draw", "args": {"variants": [{
            "title": "星空", "rationale": "静谧夜空", "positive": "starry sky, blue night",
            "loras": [], "width": 832, "height": 1216, "steps": 28, "cfg": 5,
        }]}},
        {"text": "星空方案已准备好。"},
    ])
    page.get_by_label("Ekaki 对话输入框").fill("/gen 画一张星空")
    page.get_by_role("button", name="发送创作需求", exact=True).click()
    dialog = page.get_by_role("dialog", name="提交生图 · 星空")
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text("1 张")
    assert page.evaluate("dialogOpenEvents === 1 && queueCalls.length === 0")
    dialog.get_by_role("button", name="仅允许这次", exact=True).click()
    page.wait_for_function("queueCalls.length === 1 && !store.getState().agentControllers.size")
    generated_message = page.evaluate("store.getState().messages.at(-1)")
    generated_draw = next(result for result in generated_message["agentRun"]["transcript"] if result["role"] == "toolResult" and result["toolName"] == "draw")
    assert generated_draw["isError"] is False
    assert "已显示 1 版方案" in generated_draw["content"][0]["text"]
    assert page.evaluate("dialogOpenEvents === 1")
    assert len(page.evaluate("queueCalls")) == 1
    queued = page.evaluate("queueCalls[0]")
    assert "starry sky" in queued["positive"] and queued["width"] == 832 and queued["height"] == 1216
    assert page.evaluate("jobs.length === 1")
    print("PASS draw four-in-one proposals, L1 full-filename resolution, two cards without approval, and exactly one /gen queue approval/submission")


def verify_history_compatibility(page):
    result = page.evaluate(r"""async () => {
      const { conversationHistory } = await import('/src/lib/conversationHistory.ts');
      const text = value => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
      const toolResult = (toolCallId, toolName, value, isError = false) => ({
        role: 'toolResult', toolCallId, toolName, timestamp: 2, isError, content: text(value),
      });
      const toolCall = (id, name) => ({
        role: 'assistant', timestamp: 1, content: [{ type: 'toolCall', id, name, arguments: {} }], stopReason: 'toolUse',
      });
      const oldLora = { groups: {}, kept_runs: [{ shot_id: 'old-lora-secret' }] };
      const oldDirectory = { entries: [{ relPath: 'old-dir-secret' }] };
      const oldWorkflow = { prompt: 'old-workflow-secret' };
      const oldImages = [{
        artifactId: 'old-image', title: '旧图', round: 1, rating: 5,
        attached: true, issues: ['old-gallery-secret'],
      }];
      const newInventory = {
        groups: { style: [{ id: 'L1', filename: 'wash.safetensors' }] },
        kept_runs: [{ shot_id: 'new-inventory-secret' }], rated_mixes: [], preferred_style_mixes: [],
      };
      const newLocal = { kind: 'directory', entries: [{ relPath: 'new-local-secret' }] };
      const newWorkflow = { nodes: [{ id: '9', secret: 'new-workflow-secret' }] };
      const newImages = [{
        artifactId: 'new-array', title: '数组图', round: 2, rating: 5, secret: 'new-array-secret',
      }];
      const referenceObject = {
        scope: 'references', items: [{
          artifactId: 'new-ref', title: '参考图', round: 3, rating: 4, secret: 'new-ref-secret',
        }],
      };
      const transcript = [
        { role: 'user', content: 'steering-secret', timestamp: 0 },
        toolCall('old-lora', 'list_compatible_loras'), toolResult('old-lora', 'list_compatible_loras', oldLora),
        toolCall('old-dir', 'list_local_dir'), toolResult('old-dir', 'list_local_dir', oldDirectory),
        toolCall('old-workflow', 'inspect_custom_workflow'), toolResult('old-workflow', 'inspect_custom_workflow', oldWorkflow),
        toolCall('old-images', 'list_session_images'), toolResult('old-images', 'list_session_images', oldImages),
        toolCall('new-inventory', 'list_resources'), toolResult('new-inventory', 'list_resources', newInventory),
        toolCall('new-local', 'read_local'), toolResult('new-local', 'read_local', newLocal),
        toolCall('new-workflow', 'inspect_workflow'), toolResult('new-workflow', 'inspect_workflow', newWorkflow),
        toolCall('new-images-array', 'find_images'), toolResult('new-images-array', 'find_images', newImages),
        toolCall('new-images-refs', 'find_images'), toolResult('new-images-refs', 'find_images', referenceObject),
        { role: 'assistant', timestamp: 3, content: [{ type: 'text', text: '历史兼容。' }], stopReason: 'stop' },
      ];
      const replay = conversationHistory([{
        id: 'past', sessionId: 'session', role: 'assistant', content: '历史兼容。',
        agentRun: { transcript },
      }], 'fixture');
      const results = replay.history[0].messages.filter(entry => entry.role === 'toolResult');
      const byName = name => results.filter(entry => entry.toolName === name);
      const resultText = entry => entry.content.map(part => part.type === 'text' ? part.text : '').join('\n');
      return {
        serialized: JSON.stringify(replay),
        userCount: replay.history[0].messages.filter(entry => entry.role === 'user').length,
        oldLora: resultText(byName('list_compatible_loras')[0]),
        oldDirectory: resultText(byName('list_local_dir')[0]),
        oldWorkflow: resultText(byName('inspect_custom_workflow')[0]),
        oldImages: JSON.parse(resultText(byName('list_session_images')[0])),
        newInventory: resultText(byName('list_resources')[0]),
        newLocal: resultText(byName('read_local')[0]),
        newWorkflow: resultText(byName('inspect_workflow')[0]),
        newImages: JSON.parse(resultText(byName('find_images')[0])),
        referenceObject: JSON.parse(resultText(byName('find_images')[1])),
      };
    }""")
    assert result["userCount"] == 0
    assert result["oldLora"] == "历史 LoRA 清单已省略，按需重新查询当前清单与评分。"
    assert result["newInventory"] == "历史 LoRA 清单已省略，按需重新查询当前清单与评分。"
    assert result["oldDirectory"] == "历史本机文件/命令输出已省略，按需重新读取或执行。"
    assert result["newLocal"] == "历史本机文件/命令输出已省略，按需重新读取或执行。"
    assert result["oldWorkflow"] == "上次工作流检查结果已省略，按需重新读取。"
    assert result["newWorkflow"] == "上次工作流检查结果已省略，按需重新读取。"
    assert result["oldImages"] == [{"artifactId": "old-image", "title": "旧图", "round": 1}]
    assert result["newImages"] == [{"artifactId": "new-array", "title": "数组图", "round": 2}]
    assert result["referenceObject"] == {
        "scope": "references",
        "items": [{"artifactId": "new-ref", "title": "参考图", "round": 3, "rating": 4, "secret": "new-ref-secret"}],
    }
    for secret in ("steering-secret", "old-lora-secret", "old-dir-secret", "old-workflow-secret", "old-gallery-secret", "new-inventory-secret", "new-local-secret", "new-workflow-secret", "new-array-secret"):
        assert secret not in result["serialized"], secret
    assert "new-ref-secret" in result["serialized"]
    print("PASS legacy/new transcript trimming, gallery field reduction, inventory/workflow/local omission, and references-object preservation")


def verify_composer_toolkit_entry(page):
    reset_state(page, web_mode="auto", permission="full")
    page.locator('button[aria-label="创作设置"]').click()
    popover = page.get_by_role("dialog", name="创作设置")
    expect(popover).to_contain_text("扩展工具包（会话内按需加载）")
    for label in ("联网检索", "工作流工程", "本机文件与终端"):
        expect(popover.get_by_role("button", name=label, exact=True)).to_be_visible()
    coding = popover.get_by_role("button", name="本机文件与终端", exact=True)
    expect(coding).to_have_attribute("aria-pressed", "false")
    coding.click()
    loaded = popover.get_by_role("button", name="本机文件与终端 · 已加载", exact=True)
    expect(loaded).to_have_attribute("aria-pressed", "true")
    expect(loaded).to_contain_text("已加载")
    assert page.evaluate("store.getState().sessions.find(session => session.id === store.getState().activeSessionId).loadedToolkits") == ["coding"]
    print("PASS composer toolkit entry, three options, coding pressed state, loaded label, and session persistence")


def verify(page):
    install_fixture(page)
    install_scripted_fixture(page)
    verify_permanent_toolsets(page)
    verify_same_turn_coding(page)
    verify_workflow_approval(page)
    verify_online_and_offline(page)
    verify_draw_and_queue(page)
    verify_history_compatibility(page)
    verify_composer_toolkit_entry(page)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: python tests/toolset_consolidation.py <VITE_URL>")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, channel=os.getenv("PLAYWRIGHT_CHANNEL"))
        page = browser.new_page(viewport={"width": 1280, "height": 840}, reduced_motion="reduce")
        page.set_default_timeout(10000)
        errors = []
        page.on("pageerror", lambda error: errors.append(error.stack))
        try:
            verify(page)
            assert not errors, errors
        except Exception:
            print("PAGE_ERRORS:", errors)
            raise
        finally:
            browser.close()
