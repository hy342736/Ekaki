"""Offline regression test for Model Hub, Starter Kits, HF Search, Direct URL, Download Queue, and ComfyUI Portable Installer."""
from playwright.sync_api import expect, sync_playwright
from lora_mix import install_fixture


def verify(page):
    install_fixture(page)
    page.evaluate(r"""() => {
      const invoke = __TAURI_INTERNALS__.invoke;
      window.enqueued = [];
      window.downloads = [];
      window.netSaved = [];
      window.installCalls = [];
      window.mirrorEnabled = false;
      window.eventListeners = [];
      window.ekaki = {
        isDesktop: true,
        platform: 'win32',
        invoke: async (cmd, args) => {
          if (cmd === 'get_civitai_token_status' || cmd === 'get_hf_token_status') return false;
          if (cmd === 'save_network_settings') {
            window.mirrorEnabled = Boolean(args.settings.hf_mirror_enabled);
            netSaved.push(args.settings);
            return args.settings;
          }
          if (cmd === 'get_network_settings') {
            return { proxy_enabled: false, proxy_url: null, hf_mirror_enabled: window.mirrorEnabled };
          }
          if (cmd === 'run_setup_checks') {
            return [
              { id: 'gpu', group: 'hardware', title: 'NVIDIA 显卡', status: 'ok', detail: 'RTX 5080', fix_hint: null, fix_action: null },
              { id: 'comfy_connection', group: 'comfy', title: 'ComfyUI 连接', status: 'fail', detail: '未连接', fix_hint: '请先安装或启动 ComfyUI', fix_action: 'launch_comfy' },
            ];
          }
          if (cmd === 'inspect_comfy_install_environment') {
            return {
              gpuAvailable: true,
              gpuName: 'NVIDIA GeForce RTX 5080',
              vramTotalMb: 16384,
              recommendedTier: '16.0 GB 显存 · 全部套装均可流畅运行',
              extractor: { available: true, kind: 'bsdtar', path: 'C:\\Windows\\System32\\tar.exe', message: '将使用系统内置解压器（bsdtar 3.8.4）。' },
              disk: { path: args.targetDir || 'D:\\ComfyUI_windows_portable', available_bytes: 120 * 1024 ** 3, total_bytes: 500 * 1024 ** 3, sufficient_for_comfy: true, warnings: [] },
              releaseTag: 'v0.4.0',
              releaseError: null,
              defaultTargetDir: 'D:\\ComfyUI_windows_portable',
              assets: [
                { name: 'ComfyUI_windows_portable_nvidia_cu128.7z', url: 'https://github.com/Comfy-Org/ComfyUI/releases/download/v0.4.0/ComfyUI_windows_portable_nvidia_cu128.7z', sizeBytes: 1800 * 1024 ** 2, label: 'NVIDIA 官方便携包（CUDA 12.8）', recommended: true },
                { name: 'ComfyUI_windows_portable_nvidia.7z', url: 'https://github.com/Comfy-Org/ComfyUI/releases/download/v0.4.0/ComfyUI_windows_portable_nvidia.7z', sizeBytes: 1600 * 1024 ** 2, label: 'NVIDIA 官方便携包（标准版）', recommended: false },
              ],
            };
          }
          if (cmd === 'check_disk_space') {
            return {
              path: args.path,
              available_bytes: 120 * 1024 ** 3,
              total_bytes: 500 * 1024 ** 3,
              sufficient_for_comfy: true,
              warnings: args.path.includes(' ') ? ['目录路径包含空格，建议改为无空格路径（如 D:\\ComfyUI）。'] : [],
            };
          }
          if (cmd === 'install_comfy_portable') {
            installCalls.push(args.request);
            for (const fn of eventListeners) {
              fn('comfy_install:progress', { stage: 'completed', message: 'ComfyUI 便携包与 ComfyUI-Manager 安装完成！', percent: 100, downloadedBytes: 100, totalBytes: 100, installPath: args.request.targetDir, error: null });
            }
            return { installPath: args.request.targetDir, launcherPath: args.request.targetDir + '\\run_nvidia_gpu.bat', managerInstalled: true, releaseTag: 'v0.4.0' };
          }
          if (cmd === 'get_starter_kits') {
            const base = window.mirrorEnabled ? 'https://hf-mirror.com' : 'https://huggingface.co';
            return [
              {
                id: 'anima_starter', name: 'Anima 二次元全能套装', summary: '轻量分体套装', minVramGb: 8, recommended: true, profileId: 'anima', totalApproxGb: 5.6, allInstalled: false,
                files: [
                  { id: 'anima_base', label: 'Anima 底模', repoId: 'circlestone-labs/Anima', repoPath: 'split_files/diffusion_models/anima-base-v1.0.safetensors', fileName: 'anima-base-v1.0.safetensors', kind: 'diffusion_model', targetFolder: 'diffusion_models', approxSizeMb: 4200, downloadUrl: base + '/circlestone-labs/Anima/resolve/main/split_files/diffusion_models/anima-base-v1.0.safetensors', installed: false, note: null },
                  { id: 'qwen_vae', label: 'Qwen Image VAE', repoId: 'circlestone-labs/Anima', repoPath: 'split_files/vae/qwen_image_vae.safetensors', fileName: 'qwen_image_vae.safetensors', kind: 'vae', targetFolder: 'vae', approxSizeMb: 254, downloadUrl: base + '/circlestone-labs/Anima/resolve/main/split_files/vae/qwen_image_vae.safetensors', installed: true, note: null },
                ],
              },
            ];
          }
          if (cmd === 'search_hf_models') {
            return [{ id: 'Kim2091/UltraSharp', author: 'Kim2091', downloads: 50000, likes: 300, pipelineTag: null, tags: [], gated: false, lastModified: null }];
          }
          if (cmd === 'list_hf_repo_files') {
            return [{ path: '4x-UltraSharp.safetensors', fileName: '4x-UltraSharp.safetensors', sizeBytes: 67 * 1024 ** 2, sha256: null, inferredKind: 'upscaler', targetFolder: 'upscale_models', downloadUrl: 'https://huggingface.co/Kim2091/UltraSharp/resolve/main/4x-UltraSharp.safetensors' }];
          }
          if (cmd === 'parse_model_url') {
            return { source: 'huggingface', title: 'qwen_image_vae.safetensors', fileName: 'qwen_image_vae.safetensors', downloadUrl: 'https://hf-mirror.com/Comfy-Org/Qwen-Image_ComfyUI/resolve/main/split_files/vae/qwen_image_vae.safetensors', repoId: 'Comfy-Org/Qwen-Image_ComfyUI', inferredKind: 'vae', targetFolder: 'vae', sizeBytes: null, sha256: null, needsRepoBrowse: false };
          }
          if (cmd === 'enqueue_model_download') {
            enqueued.push(args.request);
            const task = {
              id: 'dl_' + enqueued.length, title: args.request.title, source: args.request.source, url: args.request.url,
              dest_dir: 'D:\\ComfyUI\\models\\' + args.request.kind, file_name: args.request.fileName, part_path: 'part', saved_path: null,
              target_folder: args.request.kind === 'diffusion_model' ? 'diffusion_models' : args.request.kind,
              expected_sha256: null, total_bytes: 1000, downloaded_bytes: 500, speed_bps: 1024000, percent: 50, status: 'downloading',
              error: null, created_at: '', updated_at: '',
            };
            downloads.unshift(task);
            return task;
          }
          if (cmd === 'list_downloads') return downloads;
          if (cmd === 'pause_download') {
            const t = downloads.find(x => x.id === args.id); t.status = 'paused'; t.speed_bps = null; return t;
          }
          if (cmd === 'resume_download') {
            const t = downloads.find(x => x.id === args.id); t.status = 'downloading'; return t;
          }
          if (cmd === 'resolve_known_missing_model') {
            if (args.fileName.toLowerCase().includes('qwen_image_vae')) {
              return { fileName: 'qwen_image_vae.safetensors', repoId: 'Comfy-Org/Qwen-Image_ComfyUI', repoPath: 'split_files/vae/qwen_image_vae.safetensors', kind: 'vae', targetFolder: 'vae', downloadUrl: 'https://hf-mirror.com/Comfy-Org/Qwen-Image_ComfyUI/resolve/main/split_files/vae/qwen_image_vae.safetensors', note: '通用 VAE' };
            }
            return null;
          }
          return invoke(cmd, args);
        },
        subscribeEvents: (fn) => {
          eventListeners.push(fn);
          return () => { window.eventListeners = window.eventListeners.filter(x => x !== fn); };
        },
      };
      // Trigger setup overlay
      store.setState({ comfyInstallPath: '', setupOverlayOpen: true });
    }""")

    # 1. Setup Checklist -> ComfyUI Portable Installer
    page.get_by_role("button", name="我没有 ComfyUI，一键安装").click()
    dialog = page.get_by_role("dialog")
    expect(dialog).to_contain_text("一键安装 ComfyUI 官方便携版")
    expect(dialog).to_contain_text("RTX 5080")
    expect(dialog).to_contain_text("bsdtar")
    expect(dialog.locator("select option").first).to_contain_text("CUDA 12.8")
    dialog.get_by_role("button", name="开始一键安装").click()
    expect(dialog).to_contain_text("ComfyUI 便携包与 ComfyUI-Manager 安装完成！")
    assert page.evaluate("installCalls.length === 1 && installCalls[0].installManager === true")
    assert page.evaluate("store.getState().comfyInstallPath") == r"D:\ComfyUI_windows_portable\run_nvidia_gpu.bat"

    # 2. Jump to Model Hub Starter Kits + toggle HF-Mirror + enqueue kit + pause/resume
    dialog.get_by_role("button", name="下载新手底模套装").click()
    expect(page.get_by_role("heading", name="模型中心")).to_be_visible()
    expect(page.get_by_text("Anima 二次元全能套装")).to_be_visible()
    expect(page.get_by_text("已就绪", exact=True)).to_be_visible()

    page.get_by_role("switch", name="开启 Hugging Face 国内镜像").click()
    page.wait_for_function("window.mirrorEnabled === true")
    page.get_by_role("button", name="一键安装缺少的 1 个文件").click()
    queue = page.get_by_role("region", name="下载队列")
    expect(queue).to_contain_text("Anima 底模")
    expect(queue).to_contain_text("50%")
    assert page.evaluate("enqueued[0].url.startsWith('https://hf-mirror.com/')")

    queue.get_by_role("button", name="暂停").first.click()
    expect(queue).to_contain_text("已暂停")
    queue.get_by_role("button", name="继续").first.click()
    expect(queue).to_contain_text("下载中")

    # 3. Hugging Face search tab
    page.get_by_role("button", name="Hugging Face", exact=True).click()
    hf_input = page.get_by_label("搜索 Hugging Face 模型")
    hf_input.fill("UltraSharp")
    page.get_by_role("button", name="搜索仓库").click()
    page.get_by_text("Kim2091/UltraSharp").click()
    expect(page.get_by_text("4x-UltraSharp.safetensors")).to_be_visible()
    page.get_by_role("button", name="加入队列").click()
    assert page.evaluate("enqueued.at(-1).kind === 'upscaler'")

    # 4. Direct URL tab
    page.get_by_role("button", name="链接直下", exact=True).click()
    url_input = page.get_by_label("模型下载链接")
    url_input.fill("https://huggingface.co/Comfy-Org/Qwen-Image_ComfyUI/blob/main/split_files/vae/qwen_image_vae.safetensors")
    page.get_by_role("button", name="解析链接").click()
    expect(page.get_by_role("button", name="加入下载队列并自动归位")).to_be_visible()
    page.get_by_role("button", name="加入下载队列并自动归位").click()
    assert page.evaluate("enqueued.at(-1).kind === 'vae'")

    print("PASS Model Hub (Starter Kits, HF-Mirror, Download Queue pause/resume, HF Search, Direct URL) and ComfyUI Portable Installer")


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(8000)
        verify(page)
        browser.close()
