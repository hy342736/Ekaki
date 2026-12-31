"""Regression suite for:
1. Persistent session reference images & full-session recall (find_images references / read_image recall / deleteSession cleanup)
2. ComfyUI workflow builder & self-healing tools (query_comfy_nodes, diagnose_workflow history, save_workflow dry-run & approval)
3. General coding agent tools (load_toolkit, read-only auto-run vs forced approval diff/command previews & abort kill)
"""
from playwright.sync_api import expect, sync_playwright
from lora_mix import install_fixture


def verify(page):
    install_fixture(page)
    page.evaluate(r"""() => {
      window.savedRefs = {};
      window.readRefCalls = [];
      window.deletedRefSessions = [];
      window.workflowValidCalls = [];
      window.savedWorkflows = [];
      window.codingCalls = { list: 0, read: 0, search: 0, write: 0, edit: 0, run: 0, kill: [] };
      window.llmCalls = [];
      window.scriptedTurns = [];
      window.prevInvoke = __TAURI_INTERNALS__.invoke;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'save_session_ref') {
          const rel = `${args.sessionId}/${args.refId}.${args.ext}`;
          savedRefs[rel] = new Uint8Array(args.bytes).slice();
          return rel;
        }
        if (cmd === 'read_session_ref') {
          readRefCalls.push(args.relPath);
          const data = savedRefs[args.relPath];
          if (!data) throw new Error('missing ref ' + args.relPath);
          return data.buffer.slice(0);
        }
        if (cmd === 'delete_session_refs') {
          deletedRefSessions.push(args.sessionId);
          return 2;
        }
        if (cmd === 'inspect_workflow_topology') {
          return {
            nodes: [{ id: '9', classType: 'SaveImage', inputs: [], mode: 0 }],
            format: 'api',
            title: '测试自建流程',
            nodeCount: 1,
            baseModels: [],
            encodersAndVaes: [],
            loras: [],
            stages: [],
            capabilities: [],
            promptSlots: [],
            markdownDigest: '# 测试自建流程',
          };
        }
        if (cmd === 'query_comfy_nodes') {
          return { total_registered: 120, matched: 1, nodes: [{ class_type: 'KSampler', required_inputs: { steps: { type: 'INT' } }, outputs: ['LATENT'] }] };
        }
        if (cmd === 'inspect_comfy_history') {
          return { items: [{ prompt_id: 'p1', status_str: 'error', completed: false, execution_error: { node_id: '3', node_type: 'KSampler', exception_type: 'RuntimeError', exception_message: 'CUDA OOM', traceback: ['line 1', 'line 2'] } }] };
        }
        if (cmd === 'validate_and_save_workflow') {
          workflowValidCalls.push(args);
          if (args.workflowJson.includes('bad_ckpt')) {
            return { valid: false, saved: null, comfy_online: true, errors: ['ckpt_name missing'], warnings: [], missing_nodes: [], detected_output_id: null, detected_bindings: {} };
          }
          if (!args.validateOnly) {
            const rec = { id: 'custom:new-1', name: args.name, outputId: '9', bindings: {} };
            savedWorkflows.push(rec);
            return { valid: true, saved: rec, comfy_online: true, errors: [], warnings: [], missing_nodes: [], detected_output_id: '9', detected_bindings: {} };
          }
          return { valid: true, saved: null, comfy_online: true, errors: [], warnings: [], missing_nodes: [], detected_output_id: '9', detected_bindings: {} };
        }
        if (cmd === 'coding_list_dir') { codingCalls.list++; return { root: args.path, entries: [{ relPath: 'main.py', kind: 'file', sizeBytes: 120 }], truncated: false }; }
        if (cmd === 'coding_read_file') {
          codingCalls.read++;
          if (!/\.[^\\/]+$/.test(args.path)) throw new Error('目标不是普通文件');
          return { path: args.path, totalLines: 2, startLine: 1, endLine: 2, truncated: false, content: '1: alpha = 1\n2: beta = 2\n' };
        }
        if (cmd === 'coding_search_files') { codingCalls.search++; return { root: args.root, pattern: args.pattern, matches: [{ path: 'main.py', line: 2, text: 'beta = 2' }], truncated: false }; }
        if (cmd === 'coding_write_file') { codingCalls.write++; return { path: args.path, bytesWritten: args.content.length, created: true }; }
        if (cmd === 'coding_edit_file') { codingCalls.edit++; return { path: args.path, replacements: args.edits.length, diffPreview: '- beta = 2\n+ beta = 42\n' }; }
        if (cmd === 'coding_run_command') {
          codingCalls.run++;
          if (args.command.includes('HANG_FOREVER')) {
            return await new Promise(resolve => {
              window.releaseHang = () => resolve({ exitCode: null, timedOut: false, cancelled: true, durationMs: 50, stdout: '', stderr: '', cwd: args.cwd || '' });
            });
          }
          return { exitCode: 0, timedOut: false, cancelled: false, durationMs: 12, stdout: 'ekaki-cmd-ok', stderr: '', cwd: args.cwd || 'D:\\Ekaki' };
        }
        if (cmd === 'coding_kill_command') {
          codingCalls.kill.push(args.runId);
          window.releaseHang?.();
          return true;
        }
        if (cmd !== 'fetch_llm_completion') return prevInvoke(cmd, args);
        const { request, channel } = args;
        llmCalls.push(request.body);
        const next = scriptedTurns.shift();
        const delta = next
          ? { role: 'assistant', ...(next.text ? { content: next.text } : {}), ...(next.tool ? { tool_calls: [{ index: 0, id: 'tc_' + llmCalls.length, type: 'function', function: { name: next.tool, arguments: JSON.stringify(next.args) } }] } : {}) }
          : { role: 'assistant', content: 'done' };
        const chunk = { id: 'c_' + llmCalls.length, object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: next?.tool ? 'tool_calls' : 'stop' }] };
        channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
        channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n') });
        channel.onmessage({ type: 'done' });
      };
      store.setState({ excludedContext: [], freshMix: undefined, agentPermissionMode: 'auto', comfyEndpoint: 'http://127.0.0.1:8188' });
    }""")

    # ── Module 1: Persistent session references & recall ────────────────────────
    page.locator('input[accept="image/*"][multiple]').set_input_files([
        {"name": "桑多涅.png", "mimeType": "image/png", "buffer": open("public/atelier-cover.webp", "rb").read()},
        {"name": "哥伦比亚.png", "mimeType": "image/png", "buffer": open("public/atelier-cover.webp", "rb").read()},
    ])
    page.wait_for_function("store.getState().draftAttachments.length === 2 && store.getState().draftAttachments.every(a => !!a.dataBase64)")
    page.evaluate("""() => {
      const s = store.getState();
      window.refId1 = s.draftAttachments[0].id;
      window.refId2 = s.draftAttachments[1].id;
      window.refSessionId = s.activeSessionId;
      scriptedTurns.push({ text: '已记住桑多涅和哥伦比亚。' });
    }""")
    page.get_by_label("Ekaki 对话输入框").fill("记住这两位角色")
    page.get_by_role("button", name="发送创作需求", exact=True).click()
    page.wait_for_function("!store.getState().agentControllers.size && Object.keys(savedRefs).length === 2")
    assert page.evaluate("""() => {
      const msg = store.getState().messages.find(m => m.role === 'user');
      return msg.attachments.length === 2
        && msg.attachments.every(a => !!a.persistedRefPath && !a.dataBase64);
    }""")

    # Turn 2: attach a style card so Turn 1 images are NOT inline in Turn 2!
    page.evaluate("""() => {
      const s = store.getState();
      store.setState({
        characters: [{ ...s.characters[0], id: 'style-wc', kind: 'style', name: '水彩', avatarUrl: '/atelier-cover.webp' }],
      });
      scriptedTurns.push({ text: '已切换水彩画风。' });
    }""")
    page.evaluate("store.getState().sendChatPrompt('@画风卡/水彩 换成水彩风格')")
    page.wait_for_function("!store.getState().agentControllers.size")
    turn2_ok = page.evaluate("""() => {
      const req = llmCalls.at(-1);
      const lastMsg = JSON.stringify(req.messages.at(-1));
      return lastMsg.includes('本会话较早上传的参考图')
        && lastMsg.includes('桑多涅.png')
        && lastMsg.includes('哥伦比亚.png')
        && lastMsg.includes('ref:' + refId1)
        && lastMsg.includes('ref:' + refId2);
    }""")
    assert turn2_ok, "Turn 2 missing earlier reference index!"

    # Turn 3: simulate restart (evict in-memory base64 cache + clear previewUrl) and recall BOTH images via tools!
    page.evaluate("""async () => {
      const { evictEncodedAttachment } = await import('/src/lib/imageEncoding.ts');
      evictEncodedAttachment(refId1);
      evictEncodedAttachment(refId2);
      store.setState(s => ({
        messages: s.messages.map(m => ({
          ...m,
          attachments: m.attachments?.map(a => a.id.startsWith('card:') ? a : { ...a, previewUrl: '' }),
          contextImages: m.contextImages?.map(a => a.id.startsWith('card:') ? a : { ...a, previewUrl: '' }),
        })),
      }));
      scriptedTurns.push(
        { tool: 'find_images', args: { scope: 'references' } },
        { tool: 'read_image', args: { id: refId1, includePixels: true } },
        { tool: 'read_image', args: { id: refId2, includePixels: true } },
        { text: '已重新查看桑多涅与哥伦比亚原图细节。' },
      );
      await store.getState().sendChatPrompt('对照原图反推服装', { intent: undefined });
    }""")
    recall_ok = page.evaluate("""() => {
      const msgs = llmCalls.at(-1).messages;
      const serialized = JSON.stringify(msgs);
      const imageBlocks = serialized.match(/data:image\\//g) || [];
      return readRefCalls.length === 2
        && serialized.includes('桑多涅.png')
        && serialized.includes('哥伦比亚.png')
        && imageBlocks.length >= 2;
    }""")
    assert recall_ok, page.evaluate("readRefCalls")
    print("PASS Module 1: session reference persistence, turn-index reminder, restart-safe find_images & read_image recall")

    # ── Module 2: ComfyUI Workflow Builder & Self-Healing ───────────────────────
    page.evaluate("""() => {
      scriptedTurns.push(
        { tool: 'query_comfy_nodes', args: { query: 'KSampler' } },
        { tool: 'diagnose_workflow', args: { mode: 'history', promptId: 'p1' } },
        { tool: 'save_workflow', args: { dryRun: true, name: 'bad', workflowJson: '{"1":{"class_type":"CheckpointLoaderSimple","inputs":{"ckpt_name":"bad_ckpt"}}}' } },
        { tool: 'save_workflow', args: { dryRun: true, name: 'good', workflowJson: '{"9":{"class_type":"SaveImage","inputs":{"filename_prefix":"ekaki"}}}' } },
        { tool: 'save_workflow', args: { dryRun: false, name: '测试自建流程', workflowJson: '{"9":{"class_type":"SaveImage","inputs":{"filename_prefix":"ekaki"}}}', selectAfterSave: true } },
        { text: '工作流已校验并保存。' },
      );
    }""")
    page.evaluate("void store.getState().sendChatPrompt('帮我新建并保存一个简单工作流，查看 p1 报错')")
    dialog = page.get_by_role("dialog", name="校验并保存工作流")
    expect(dialog).to_be_visible()
    expect(dialog.get_by_text("新建工作流 · 测试自建流程")).to_be_visible()
    expect(dialog.get_by_text("#9 SaveImage")).to_be_visible()
    dialog.get_by_role("button", name="仅允许这次", exact=True).click()
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("workflowValidCalls.length === 3 && savedWorkflows.length === 1 && store.getState().selectedComfyWorkflow === 'custom:new-1'")
    print("PASS Module 2: query_comfy_nodes, diagnose_workflow history, save_workflow dry-run self-fix loop & approval preview")

    # ── Module 3: General Coding Agent + Approval Dialog + Abort Kill ───────────
    page.evaluate("""() => {
      scriptedTurns.push(
        { tool: 'load_toolkit', args: { kit: 'coding', reason: '排查 main.py' } },
        { tool: 'read_local', args: { path: 'D:\\\\Ekaki' } },
        { tool: 'read_local', args: { path: 'D:\\\\Ekaki\\\\main.py', startLine: 1, endLine: 10 } },
        { tool: 'search_local', args: { root: 'D:\\\\Ekaki', pattern: 'beta' } },
        { tool: 'edit_local_file', args: { path: 'D:\\\\Ekaki\\\\main.py', edits: [{ target: 'beta = 2', replacement: 'beta = 42' }] } },
        { tool: 'run_command', args: { command: 'Write-Output ekaki-cmd-ok', cwd: 'D:\\\\Ekaki', timeoutSec: 30 } },
        { text: '已修改文件并验证命令成功。' },
      );
    }""")
    page.evaluate("void store.getState().sendChatPrompt('排查并修复 main.py')")
    edit_dialog = page.get_by_role("dialog", name="编辑本机文件")
    expect(edit_dialog).to_be_visible()
    expect(edit_dialog.get_by_text("D:\\Ekaki\\main.py")).to_be_visible()
    expect(edit_dialog.get_by_text("- beta = 2")).to_be_visible()
    expect(edit_dialog.get_by_text("+ beta = 42")).to_be_visible()
    # Read-only calls ran automatically in `auto` mode without popup! read_local probes the directory path as a file first.
    assert page.evaluate("codingCalls.list === 1 && codingCalls.read === 2 && codingCalls.search === 1 && codingCalls.edit === 0")
    edit_dialog.get_by_role("button", name="仅允许这次", exact=True).click()

    cmd_dialog = page.get_by_role("dialog", name="执行本机终端命令")
    expect(cmd_dialog).to_be_visible()
    expect(cmd_dialog.get_by_text("Write-Output ekaki-cmd-ok")).to_be_visible()
    expect(cmd_dialog.get_by_text("超时 30s")).to_be_visible()
    cmd_dialog.get_by_role("button", name="仅允许这次", exact=True).click()
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("codingCalls.edit === 1 && codingCalls.run === 1")

    # Test refusal blocks write_local_file cleanly.
    page.evaluate("""() => {
      scriptedTurns.push({ tool: 'write_local_file', args: { path: 'D:\\\\Ekaki\\\\nope.txt', content: 'secret' } });
    }""")
    page.evaluate("void store.getState().sendChatPrompt('新建 nope.txt')")
    write_dialog = page.get_by_role("dialog", name="写入本机文件")
    expect(write_dialog).to_be_visible()
    expect(write_dialog.get_by_text("+ secret")).to_be_visible()
    write_dialog.get_by_role("button", name="拒绝", exact=True).click()
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("codingCalls.write === 0")

    # Test aborting running command calls coding_kill_command.
    page.evaluate("""() => {
      scriptedTurns.push({ tool: 'run_command', args: { command: 'HANG_FOREVER', cwd: 'D:\\\\Ekaki' } });
    }""")
    page.evaluate("void store.getState().sendChatPrompt('运行长时间命令')")
    hang_dialog = page.get_by_role("dialog", name="执行本机终端命令")
    expect(hang_dialog).to_be_visible()
    hang_dialog.get_by_role("button", name="仅允许这次", exact=True).click()
    page.wait_for_function("codingCalls.run === 2")
    page.evaluate("store.getState().abortAgentTurn()")
    page.wait_for_function("codingCalls.kill.length === 1 && !store.getState().agentControllers.size")

    # Test auto mode STILL shows approval with high-risk + remote warnings for run_command.
    page.evaluate("""() => {
      store.setState({ agentPermissionMode: 'auto', comfyEndpoint: 'http://198.51.100.2:8188' });
      scriptedTurns.push({ tool: 'run_command', args: { command: 'Remove-Item -Recurse C:\\\\temp\\\\foo', cwd: 'D:\\\\Ekaki' } });
    }""")
    page.evaluate("void store.getState().sendChatPrompt('删除临时目录')")
    auto_cmd_dialog = page.get_by_role("dialog", name="执行本机终端命令")
    expect(auto_cmd_dialog).to_be_visible()
    expect(auto_cmd_dialog.get_by_text("当前 ComfyUI 为远端地址")).to_be_visible()
    expect(auto_cmd_dialog.get_by_text("检测到高危或不可逆删除")).to_be_visible()
    auto_cmd_dialog.get_by_role("button", name="拒绝", exact=True).click()
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("codingCalls.run === 2")

    # Test full mode executes run_command and write_local_file directly without approval dialogs.
    page.evaluate("""() => {
      store.setState({ agentPermissionMode: 'full', comfyEndpoint: 'http://127.0.0.1:8188' });
      scriptedTurns.push({ tool: 'run_command', args: { command: 'echo ok', cwd: 'D:\\\\Ekaki' } });
    }""")
    page.evaluate("void store.getState().sendChatPrompt('完全访问下执行命令')")
    page.wait_for_function("!store.getState().agentControllers.size && codingCalls.run === 3")
    assert page.get_by_role("dialog").count() == 0

    page.evaluate("""() => {
      scriptedTurns.push({ tool: 'write_local_file', args: { path: 'D:\\\\Ekaki\\\\full_ok.txt', content: 'ok' } });
    }""")
    page.evaluate("void store.getState().sendChatPrompt('完全访问下新建文件')")
    page.wait_for_function("!store.getState().agentControllers.size && codingCalls.write === 1")
    assert page.get_by_role("dialog").count() == 0
    page.evaluate("store.setState({ agentPermissionMode: 'auto', comfyEndpoint: 'http://127.0.0.1:8188' });")

    # Test deleteSession cleans up persisted session refs.
    page.evaluate("""() => {
      store.getState().createNewSession();
      store.getState().deleteSession(refSessionId);
    }""")
    assert page.evaluate("deletedRefSessions.includes(refSessionId)")
    print("PASS Module 3: read-only auto, forced diff/command approvals, refusal guard, abort kill & deleteSession ref cleanup")

    # ── Module 4: General Chat Document Attachments & Coding Agent localPath Handoff ──
    page.evaluate("""() => {
      window.ekaki = { getPathForFile: (file) => 'D:\\\\Ekaki\\\\' + file.name };
      scriptedTurns.push({ text: '已阅读 notes.md。' });
    }""")
    page.locator('input[accept*=".md"]').set_input_files({
        "name": "notes.md",
        "mimeType": "text/markdown",
        "buffer": "# 创作备注\n保持清冷色调与柔和阴影。".encode("utf-8"),
    })
    expect(page.locator('[data-document-card="notes.md"]')).to_be_visible()
    expect(page.get_by_label("Ekaki 对话输入框")).to_have_value("")
    page.get_by_role("button", name="发送创作需求", exact=True).click()
    page.wait_for_function("!store.getState().agentControllers.size")
    expect(page.locator('[data-user-document-card="notes.md"]')).to_be_visible()
    assert page.evaluate("""() => {
      const req = JSON.stringify(llmCalls.at(-1));
      const userMsg = store.getState().messages.filter(m => m.role === 'user').at(-1);
      return req.includes('[本轮附带文件]')
        && req.includes('保持清冷色调与柔和阴影')
        && !userMsg.content.includes('保持清冷色调');
    }""")

    # Large 30KB Python file with mocked localPath: hand off read_local path instead of dumping 30KB inline.
    large_py = "\n".join(f"line_{i} = 'payload_{i}_padding_text_abcdef'" for i in range(900)).encode("utf-8")
    assert len(large_py) > 28000
    page.evaluate("scriptedTurns.push({ text: '收到大文件路径，将按需读取。' });")
    page.locator('input[accept*=".md"]').set_input_files({
        "name": "big_node.py",
        "mimeType": "text/x-python",
        "buffer": large_py,
    })
    expect(page.locator('[data-document-card="big_node.py"]')).to_be_visible()
    expect(page.locator('[data-document-card="big_node.py"]').get_by_text("本机路径")).to_be_visible()
    page.get_by_label("Ekaki 对话输入框").fill("排查这个节点的报错")
    page.get_by_role("button", name="发送创作需求", exact=True).click()
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("""() => {
      const serialized = JSON.stringify(llmCalls.at(-1));
      return serialized.includes('read_local')
        && serialized.includes('D:\\\\\\\\Ekaki\\\\\\\\big_node.py')
        && !serialized.includes('line_850');
    }""")

    # Turn 2 follow-up replays compact [当时附带的文件] summary with local path.
    page.evaluate("scriptedTurns.push({ text: '好的，我继续检查。' });")
    page.evaluate("store.getState().sendChatPrompt('继续检查那个大文件')")
    page.wait_for_function("!store.getState().agentControllers.size")
    assert page.evaluate("""() => {
      const serialized = JSON.stringify(llmCalls.at(-1));
      return serialized.includes('[当时附带的文件]')
        && serialized.includes('big_node.py')
        && serialized.includes('D:\\\\\\\\Ekaki\\\\\\\\big_node.py');
    }""")
    page.evaluate("delete window.ekaki;")
    print("PASS Module 4: chat document file cards, inline small doc, large-file localPath handoff & replay summary")


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.set_default_timeout(10000)
        errors = []
        page.on("pageerror", lambda err: errors.append(err.stack))
        try:
            verify(page)
            assert not errors, errors
        except Exception:
            print("PAGE_ERRORS:", errors)
            raise
        finally:
            browser.close()
