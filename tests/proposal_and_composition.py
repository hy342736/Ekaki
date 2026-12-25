"""Regression checks for skipping already-generated proposals and composition reference guidance."""
import sys
from playwright.sync_api import expect, sync_playwright
from lora_mix import install_fixture


def verify(page):
    install_fixture(page)

    # 1. Running one proposal variant marks it generated; batch button skips it and runs only remaining variants.
    page.evaluate("""() => {
      const s = store.getState();
      const sessionId = s.activeSessionId;
      store.setState({
        navSection: 'workspace',
        sessionTab: 'chat',
        messages: [
          ...s.messages,
          {
            id: 'msg_prop_skip_test',
            sessionId,
            role: 'assistant',
            timestamp: '16:00',
            content: '已为你设计两版方案。',
            proposals: [
              {
                id: 'var_a',
                title: '方案 A · 俯拍回眸',
                rationale: '俯拍强调前景腿足透视。',
                positive: 'high-angle rear three-quarter view, 1girl',
                negative: '',
                loras: [],
                width: 1024,
                height: 768,
                steps: 8,
                cfg: 1,
                pipelineMode: 'single_pass',
                modelId: 'checkpoint::anima.safetensors',
                resolvedWorkflowId: '内置：Anima',
                compiled: { profileLabel: 'Anima', dialect: 'natural_language' },
              },
              {
                id: 'var_b',
                title: '方案 B · 贴床低机位',
                rationale: '低机位拉近前景。',
                positive: 'low-angle close perspective, 1girl',
                negative: '',
                loras: [],
                width: 1024,
                height: 768,
                steps: 8,
                cfg: 1,
                pipelineMode: 'single_pass',
                modelId: 'checkpoint::anima.safetensors',
                resolvedWorkflowId: '内置：Anima',
                compiled: { profileLabel: 'Anima', dialect: 'natural_language' },
              },
            ],
          },
        ],
      });
    }""")

    expect(page.get_by_role("button", name="全部试跑对比")).to_be_visible()
    page.get_by_role("button", name="一键生图：方案 A · 俯拍回眸").click()
    page.wait_for_function("window.jobs.length === 1")
    expect(page.get_by_text("生成中", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="试跑其余 1 版")).to_be_visible()

    page.get_by_role("button", name="试跑其余 1 版").click()
    page.wait_for_function("window.jobs.length === 2")
    prompts = page.evaluate("window.jobs.map(j => j.positive)")
    assert "high-angle" in prompts[0], prompts
    assert "low-angle" in prompts[1], prompts
    assert page.evaluate("window.jobs.length") == 2

    done_btn = page.get_by_role("button", name="已全部试跑")
    expect(done_btn).to_be_visible()
    expect(done_btn).to_be_disabled()

    # Calling runAllProposalVariants directly also skips already-generated variants.
    page.evaluate("""async () => {
      const m = store.getState().messages.find(x => x.id === 'msg_prop_skip_test');
      await store.getState().runAllProposalVariants(m.id, m.proposals);
    }""")
    assert page.evaluate("window.jobs.length") == 2
    print("PASS proposal skip already-generated variants")

    # 2. Composition reference image injects 6-axis geometry guidance into agent context.
    page.evaluate("""() => {
      window.capturedBodies = [];
      const origInvoke = __TAURI_INTERNALS__.invoke;
      const cfg = { base_url: 'https://example.invalid/v1', model: 'fixture', api: 'openai-completions', context_window: 32768, max_output_tokens: 2048 };
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'get_llm_settings') return args.role === 'planner' ? { id: 'demo', name: 'Demo', config: cfg } : null;
        if (cmd === 'fetch_llm_completion') {
          window.capturedBodies.push(JSON.stringify(args.request.body));
          const chunk = { id: 'r1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '已按构图拆解。' }, finish_reason: 'stop' }] };
          args.channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
          args.channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\\n\\ndata: [DONE]\\n\\n') });
          args.channel.onmessage({ type: 'done' });
          return;
        }
        return origInvoke(cmd, args);
      };
      store.setState({
        draftAttachments: [{ id: 'comp_1', name: 'pose.png', previewUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', role: 'composition', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', mimeType: 'image/png' }],
      });
    }""")
    page.evaluate("store.getState().sendChatPrompt('模仿我上传图片的姿势和构图设计横屏壁纸')")
    page.wait_for_function("window.capturedBodies.length >= 1")
    payload = page.evaluate("window.capturedBodies[0]")
    for token in ("构图参考几何转译规则", "机位与透视", "四肢与关键部位几何", "跨画幅适配", "严禁退化为平拍侧躺/全身远景"):
        assert token in payload, f"Missing composition guidance token: {token}"
    print("PASS composition reference geometry guidance")


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        try:
            page.goto(sys.argv[1], wait_until="networkidle")
            verify(page)
            assert not errors, f"Page errors: {errors}"
            print("PROPOSAL_AND_COMPOSITION_OK")
        finally:
            browser.close()


if __name__ == "__main__":
    main()
