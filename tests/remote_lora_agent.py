"""Offline regression for chat-driven remote LoRA search, download approval, and global progress UI."""
import os
import sys
from playwright.sync_api import expect, sync_playwright


def main():
    vite_url = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:5173"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("PLAYWRIGHT_CHANNEL"), headless=True)
        page = browser.new_page(viewport={"width": 1280, "height": 840})
        page.set_default_timeout(10000)
        page.route("https://fonts.googleapis.com/**", lambda route: route.abort())
        page.add_init_script(r"""
          (() => {
            const listeners = new Set();
            window.__ekakiListeners = listeners;
            window.__ekakiEmit = (event, payload) => {
              for (const fn of [...listeners]) fn(event, payload);
            };
            window.__calls = { civitai: [], hfSearch: [], hfFiles: [], enqueued: [], envChecks: 0, llm: [] };
            window.__llmQueue = [];
            window.ekaki = {
              isDesktop: true,
              platform: 'win32',
              subscribeEvents(handler) {
                listeners.add(handler);
                return () => listeners.delete(handler);
              },
              getWindowState: async () => ({ maximized: false, fullScreen: false }),
              controlWindow: async () => {},
              subscribeWindowState: () => () => {},
              getAppVersion: async () => '0.1.3',
              setAutoCreationActive: async () => {},
              openLlmStream(request, onEvent) {
                window.__calls.llm.push(request);
                const next = window.__llmQueue.shift() || { text: '已处理。' };
                queueMicrotask(() => {
                  onEvent({ type: 'headers', status: 200, contentType: 'text/event-stream', turnState: null });
                  const delta = next.toolCall
                    ? {
                        role: 'assistant',
                        tool_calls: [{
                          index: 0,
                          id: 'tc_' + Math.random().toString(36).slice(2, 8),
                          type: 'function',
                          function: {
                            name: next.toolCall.name,
                            arguments: JSON.stringify(next.toolCall.args),
                          },
                        }],
                      }
                    : { role: 'assistant', content: next.text || 'OK' };
                  const chunk = {
                    id: 'chat_' + window.__calls.llm.length,
                    object: 'chat.completion.chunk',
                    created: 1,
                    model: 'fixture-planner',
                    usage: { prompt_tokens: 1000, completion_tokens: 16, total_tokens: 1016 },
                    choices: [{ index: 0, delta, finish_reason: next.toolCall ? 'tool_calls' : 'stop' }],
                  };
                  onEvent({
                    type: 'chunk',
                    bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n'),
                  });
                  onEvent({ type: 'done' });
                });
                return () => {};
              },
              async invoke(cmd, args) {
                if (cmd === 'get_llm_settings') {
                  if (args?.role === 'compiler') return null;
                  return {
                    id: 'svc-fixture',
                    name: 'Fixture',
                    config: {
                      base_url: 'https://example.invalid/v1',
                      model: 'fixture-planner',
                      api: 'openai-completions',
                      context_window: 32768,
                      max_output_tokens: 2048,
                    },
                  };
                }
                if (cmd === 'list_llm_services') return { services: [], active_id: null };
                if (cmd === 'list_downloads') return [];
                if (cmd === 'list_card_pngs') return [];
                if (cmd === 'scan_local_comfy_paths') return ['D:\\ComfyUI_windows_portable'];
                if (cmd === 'check_comfy_health') {
                  return { connected: true, endpoint: 'http://127.0.0.1:8188', managed_by_ekaki: false, comfy_version: '0.3.0' };
                }
                if (cmd === 'get_gpu_stats') {
                  return { available: true, name: 'RTX 4060', vram_used_mb: 1024, vram_total_mb: 8192 };
                }
                if (cmd === 'inspect_comfy_environment') {
                  window.__calls.envChecks += 1;
                  return {
                    checkpoints: [],
                    diffusion_models: ['krea2_turbo_fp8_scaled.safetensors'],
                    loras: ['already_installed.safetensors'],
                    text_encoders: [],
                    vaes: [],
                    missing_nodes: [],
                    custom_nodes: [],
                  };
                }
                if (cmd === 'search_civitai_resources') {
                  window.__calls.civitai.push(args);
                  return {
                    items: [{
                      id: 9012,
                      name: 'Velvet Ink Style',
                      creator: 'artist_a',
                      description: '<p>Soft anime watercolor brushwork.</p>',
                      downloads: 1200,
                      likes: 340,
                      tags: ['style', 'watercolor'],
                      versions: [{
                        id: 4567,
                        name: 'v1.0',
                        base_model: args.baseModel || 'Krea 2',
                        description: '<p>Best at 0.7</p>',
                        trigger_words: ['velvet_ink', 'soft wash'],
                        prompt_examples: [],
                        published_at: '2026-10-01T00:00:00Z',
                        preview_urls: [],
                        files: [{
                          id: 8899,
                          name: 'velvet_ink_krea2.safetensors',
                          size_kb: 225280,
                          format: 'SafeTensor',
                          precision: 'fp16',
                          primary: true,
                        }],
                      }],
                    }],
                    next_cursor: null,
                  };
                }
                if (cmd === 'search_hf_models') {
                  window.__calls.hfSearch.push(args);
                  return [{
                    id: 'demo/krea2-painterly-lora',
                    author: 'demo',
                    downloads: 500,
                    likes: 88,
                    pipelineTag: null,
                    tags: ['lora', 'style', 'krea2'],
                    gated: false,
                    lastModified: '2026-11-01',
                  }];
                }
                if (cmd === 'list_hf_repo_files') {
                  window.__calls.hfFiles.push(args);
                  return [{
                    path: 'loras/painterly_krea2.safetensors',
                    fileName: 'painterly_krea2.safetensors',
                    sizeBytes: 150 * 1024 * 1024,
                    sha256: 'abc123',
                    inferredKind: 'lora',
                    targetFolder: 'loras',
                    downloadUrl: 'https://huggingface.co/demo/krea2-painterly-lora/resolve/main/loras/painterly_krea2.safetensors',
                  }];
                }
                if (cmd === 'enqueue_model_download') {
                  window.__calls.enqueued.push(args.request);
                  return {
                    id: 'dl_' + window.__calls.enqueued.length,
                    title: args.request.title,
                    source: args.request.source,
                    url: args.request.url,
                    dest_dir: 'D:\\ComfyUI_windows_portable\\ComfyUI\\models\\loras\\Krea 2\\style',
                    file_name: args.request.fileName,
                    part_path: 'part',
                    saved_path: null,
                    target_folder: 'loras',
                    expected_sha256: args.request.expectedSha256 || null,
                    total_bytes: args.request.totalBytes || null,
                    downloaded_bytes: 0,
                    speed_bps: null,
                    percent: 0,
                    status: 'queued',
                    error: null,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                    validate_safetensors: true,
                    profile_saved: false,
                  };
                }
                if (cmd === 'get_preferences') {
                  return { preferred_style: '', liked_elements: '', system_prompt: '', default_profile_id: 'auto' };
                }
                if (cmd === 'get_network_settings') {
                  return { proxy_enabled: false, proxy_url: '', hf_mirror_enabled: false };
                }
                if (cmd === 'load_studio_library') return null;
                if (cmd === 'save_studio_library') return;
                if (cmd === 'list_custom_workflows') return [];
                if (cmd === 'list_comfy_workflows') return [];
                if (cmd === 'list_avoid_rules') return [];
                if (cmd === 'get_setup_state') return null;
                if (cmd === 'get_updater_settings') return null;
                if (cmd === 'check_app_update') return { update_available: false };
                if (cmd === 'inspect_workflow_topology' || cmd === 'sync_latest_comfy_workflow') return null;
                if (cmd === 'get_comfy_output_root') return null;
                return [];
              },
            };
          })();
        """)

        page.goto(vite_url, wait_until="networkidle")
        page.evaluate("""async () => {
          const url = performance.getEntriesByType('resource').find(e => e.name.includes('/src/stores/studioStore.ts')).name;
          window.store = (await import(url)).useStudioStore;
          store.setState({
            agentPermissionMode: 'auto',
            comfyConnected: true,
            comfyInstallPath: 'D:\\ComfyUI_windows_portable',
            selectedCheckpoint: 'krea2_turbo_fp8_scaled.safetensors',
            selectedModelKind: 'unet',
            excludedContext: [],
            freshMix: undefined,
            messages: [],
          });
        }""")

        # 1. Turn 1: Search remote Civitai LoRAs with auto-inferred baseModel ('Krea 2')
        page.evaluate("""async () => {
          window.__llmQueue.push(
            { toolCall: { name: 'search_remote_loras', args: { query: 'watercolor style' } } },
            { text: '找到 1 个匹配的 Krea 2 画风 LoRA：Velvet Ink Style。' },
          );
          await store.getState().sendChatPrompt('帮我找一个适合当前底模的水彩画风 LoRA');
        }""")
        page.wait_for_function("!store.getState().agentControllers.size")
        assert page.evaluate("""() => {
          const c = __calls.civitai;
          const toolMsg = store.getState().messages.at(-1).agentRun.transcript.find(m => m.role === 'toolResult');
          const parsed = JSON.parse(toolMsg.content[0].text);
          window.__candidateId = parsed.candidates[0].candidateId;
          return c.length === 1 && c[0].kind === 'LORA' && c[0].baseModel === 'Krea 2'
            && parsed.candidates[0].alreadyInstalled === false
            && parsed.candidates[0].triggerWords.includes('velvet_ink');
        }"""), "Turn 1 Civitai search failed"
        print("PASS Turn 1 search_remote_loras infers Krea 2 baseModel and returns candidateId + triggerWords")

        # 2. Turn 2: Multi-turn download by candidateId with human-readable approval dialog
        page.evaluate("""() => {
          window.__llmQueue.push(
            { toolCall: { name: 'download_remote_lora', args: { candidateId: window.__candidateId } } },
            { text: '已加入后台下载队列。' },
          );
          void store.getState().sendChatPrompt('下载第一个');
        }""")
        dialog = page.get_by_role("dialog")
        expect(dialog).to_be_visible()
        dialog_text = dialog.inner_text()
        assert "velvet_ink_krea2.safetensors" in dialog_text, dialog_text
        assert "Krea 2" in dialog_text, dialog_text
        assert "画风" in dialog_text, dialog_text
        dialog.get_by_role("button", name="仅允许这次", exact=True).click()
        page.wait_for_function("!store.getState().agentControllers.size")
        assert page.evaluate("""() => {
          const req = __calls.enqueued[0];
          return __calls.enqueued.length === 1
            && req.kind === 'lora'
            && req.source === 'civitai'
            && req.baseModel === 'Krea 2'
            && req.loraCategory === 'style'
            && req.fileName === 'velvet_ink_krea2.safetensors'
            && req.civitaiMeta.triggerWords.join(',') === 'velvet_ink,soft wash';
        }"""), "Turn 2 Civitai enqueue payload mismatch"
        print("PASS Turn 2 multi-turn download_remote_lora shows approval details and enqueues with Civitai metadata")

        # 3. Web search off blocks search_remote_loras via disabledReason while keeping tool schema frozen
        page.evaluate("""async () => {
          const { setWebSearchMode } = await import('/src/lib/webSearchMode.ts');
          setWebSearchMode('off');
          window.__toolsBeforeOff = __calls.llm[0].body.tools;
          window.__llmQueue.push(
            { toolCall: { name: 'search_remote_loras', args: { query: 'ink style' } } },
            { text: '联网已关闭。' },
          );
          const prevLen = store.getState().messages.length;
          await store.getState().sendChatPrompt('找一个水墨 LoRA');
          if (store.getState().messages.length <= prevLen) throw new Error('Turn 3 did not send');
          setWebSearchMode('auto');
        }""")
        page.wait_for_function("!store.getState().agentControllers.size")
        assert page.evaluate("""() => {
          const lastReq = __calls.llm.at(-1);
          const toolMsg = store.getState().messages.at(-1).agentRun.transcript.find(m => m.role === 'toolResult');
          return __calls.civitai.length === 1
            && JSON.stringify(lastReq.body.tools.find(t => t.function.name === 'search_remote_loras'))
              === JSON.stringify(window.__toolsBeforeOff.find(t => t.function.name === 'search_remote_loras'))
            && JSON.stringify(lastReq.body.tools.find(t => t.function.name === 'download_remote_lora'))
              === JSON.stringify(window.__toolsBeforeOff.find(t => t.function.name === 'download_remote_lora'))
            && toolMsg.isError === true
            && toolMsg.content[0].text.includes('联网已关闭');
        }"""), "webSearchMode=off guard or frozen schema failed"
        print("PASS webSearchMode=off blocks remote LoRA search while keeping tool schema frozen")

        # 4. Hugging Face fallback search & download
        page.evaluate("""async () => {
          store.setState({ agentPermissionMode: 'full' });
          window.__llmQueue.push(
            { toolCall: { name: 'search_remote_loras', args: { query: 'painterly', source: 'huggingface' } } },
            { text: '找到 HF LoRA。' },
          );
          await store.getState().sendChatPrompt('去 Hugging Face 找 painterly LoRA');
          const toolMsg = store.getState().messages.at(-1).agentRun.transcript.find(m => m.role === 'toolResult');
          const hfCandidateId = JSON.parse(toolMsg.content[0].text).candidates[0].candidateId;
          window.__llmQueue.push(
            { toolCall: { name: 'download_remote_lora', args: { candidateId: hfCandidateId } } },
            { text: '已加入 HF 下载队列。' },
          );
          await store.getState().sendChatPrompt('下载这个 HF LoRA');
        }""")
        page.wait_for_function("!store.getState().agentControllers.size")
        assert page.evaluate("""() => {
          const req = __calls.enqueued[1];
          return __calls.hfSearch.length === 1
            && __calls.hfFiles.length === 1
            && __calls.enqueued.length === 2
            && req.source === 'huggingface'
            && req.kind === 'lora'
            && req.fileName === 'painterly_krea2.safetensors';
        }"""), "Hugging Face search/download failed"
        print("PASS Hugging Face fallback search_remote_loras and download_remote_lora")

        # 5. Global download progress pill -> completion toast + inspect_comfy_environment refresh
        env_before = page.evaluate("__calls.envChecks")
        page.evaluate("""() => {
          __ekakiEmit('download:progress', {
            id: 'dl_1',
            title: 'Velvet Ink Style',
            source: 'civitai',
            url: 'https://civitai.com/api/download/models/4567?type=Model&fileId=8899',
            dest_dir: 'D:\\\\ComfyUI_windows_portable\\\\ComfyUI\\\\models\\\\loras\\\\Krea 2\\\\style',
            file_name: 'velvet_ink_krea2.safetensors',
            part_path: 'part',
            saved_path: null,
            target_folder: 'loras',
            expected_sha256: null,
            total_bytes: 230686720,
            downloaded_bytes: 96888422,
            speed_bps: 2048000,
            percent: 42,
            status: 'downloading',
            error: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            validate_safetensors: true,
            profile_saved: false,
          });
        }""")
        pill_two = page.get_by_role("button", name="查看下载队列（2 项下载中）")
        expect(pill_two).to_be_visible()
        expect(pill_two).to_contain_text("21%")
        page.evaluate("""() => {
          __ekakiEmit('download:progress', {
            id: 'dl_1',
            title: 'Velvet Ink Style',
            source: 'civitai',
            url: 'https://civitai.com/api/download/models/4567?type=Model&fileId=8899',
            dest_dir: 'D:\\\\ComfyUI_windows_portable\\\\ComfyUI\\\\models\\\\loras\\\\Krea 2\\\\style',
            file_name: 'velvet_ink_krea2.safetensors',
            part_path: 'part',
            saved_path: 'D:\\\\ComfyUI_windows_portable\\\\ComfyUI\\\\models\\\\loras\\\\Krea 2\\\\style\\\\velvet_ink_krea2.safetensors',
            target_folder: 'loras',
            expected_sha256: null,
            total_bytes: 230686720,
            downloaded_bytes: 230686720,
            speed_bps: 0,
            percent: 100,
            status: 'completed',
            error: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            validate_safetensors: true,
            profile_saved: true,
          });
        }""")
        expect(page.get_by_text("已下载并归档 velvet_ink_krea2.safetensors（已自动填入 LoRA 档案）")).to_be_visible()
        page.wait_for_function(f"__calls.envChecks > {env_before}")
        pill_one = page.get_by_role("button", name="查看下载队列（1 项下载中）")
        expect(pill_one).to_be_visible()
        page.evaluate("""() => {
          __ekakiEmit('download:progress', {
            id: 'dl_2',
            title: 'demo/krea2-painterly-lora · painterly_krea2.safetensors',
            source: 'huggingface',
            url: 'https://huggingface.co/demo/krea2-painterly-lora/resolve/main/loras/painterly_krea2.safetensors',
            dest_dir: 'D:\\\\ComfyUI_windows_portable\\\\ComfyUI\\\\models\\\\loras\\\\Krea 2\\\\style',
            file_name: 'painterly_krea2.safetensors',
            part_path: 'part',
            saved_path: 'D:\\\\ComfyUI_windows_portable\\\\ComfyUI\\\\models\\\\loras\\\\Krea 2\\\\style\\\\painterly_krea2.safetensors',
            target_folder: 'loras',
            expected_sha256: 'abc123',
            total_bytes: 157286400,
            downloaded_bytes: 157286400,
            speed_bps: 0,
            percent: 100,
            status: 'completed',
            error: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            validate_safetensors: true,
            profile_saved: false,
          });
        }""")
        expect(pill_one).to_have_count(0)
        print("PASS sidebar download progress pill, completion toast, and ComfyUI environment refresh")

        browser.close()


if __name__ == "__main__":
    main()
