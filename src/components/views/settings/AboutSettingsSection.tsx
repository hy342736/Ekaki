import { useEffect, useState } from 'react';
import { Check, Copy, RefreshCw, Terminal } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { isDesktopRuntime } from '@/lib/desktop-ipc';
import { getLogDir, setSetupState } from '@/lib/s1Api';
import { useStudioStore } from '@/stores/studioStore';

function StudioIdentityMark() {
  return (
    <span aria-hidden="true" className="grid size-11 shrink-0 place-items-center rounded-card border border-primary/25 bg-surface shadow-card">
      <span className="relative flex h-5 w-5 -skew-x-12 flex-col justify-between pl-0.5">
        <span className="absolute inset-y-0 left-0 w-[3.5px] rounded-[1px] bg-primary" />
        <span className="h-[3.5px] w-full rounded-[1px] bg-primary" />
        <span className="h-[3.5px] w-3 rounded-[1px] bg-primary" />
        <span className="h-[3.5px] w-full rounded-[1px] bg-primary-text" />
      </span>
    </span>
  );
}

export function AboutSettingsSection() {
  const setSetupOverlayOpen = useStudioStore((s) => s.setSetupOverlayOpen);
  const setSetupStateLocal = useStudioStore((s) => s.setSetupStateLocal);
  const [logDir, setLogDir] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const showToast = useStudioStore((s) => s.showToast);

  useEffect(() => {
    let mounted = true;
    void getLogDir()
      .then((dir) => {
        if (mounted) setLogDir(dir);
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
    };
  }, []);

  const handleCopy = () => {
    if (!logDir) return;
    void navigator.clipboard?.writeText(logDir);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const handleRerunSetup = async () => {
    const next = { completed: false, skipped: false };
    try {
      await setSetupState(next);
      setSetupStateLocal(next);
      setSetupOverlayOpen(true);
    } catch (error) {
      showToast(`无法重新运行体检：${String(error)}`, 'warn');
    }
  };

  const desktop = isDesktopRuntime();

  return (
    <section id="settings-about" className="flex flex-col gap-4 pb-2">
      <div className="overflow-hidden rounded-card border border-border-subtle bg-surface shadow-card">
        <div className="sky-diag-stripe border-b border-border-subtle bg-primary-soft/65 px-6 py-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <StudioIdentityMark />
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="font-display text-[20px] font-extrabold tracking-tight text-ink">
                    Ekaki
                  </h2>
                  <Badge variant="primary">v0.1.0</Badge>
                </div>
                <p className="mt-0.5 text-[12.5px] text-ink-secondary">
                  晴空海蓝二次元 ComfyUI 创作工作台
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <Badge variant="default">Electron Shell</Badge>
              <Badge variant="default">ekaki-core Rust</Badge>
              <Badge variant="keep">Local ComfyUI</Badge>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-4 p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1 rounded-control border border-border-subtle bg-canvas px-3.5 py-2.5">
              <span className="text-[11px] font-semibold text-ink-muted">当前运行时</span>
              <span className="font-mono text-[12.5px] font-semibold text-ink">
                {desktop ? '桌面端（Electron + ekaki-core）' : '浏览器预览模式'}
              </span>
            </div>
            <div className="flex flex-col gap-1 rounded-control border border-border-subtle bg-canvas px-3.5 py-2.5">
              <span className="text-[11px] font-semibold text-ink-muted">开源协议</span>
              <span className="font-mono text-[12.5px] font-semibold text-ink">
                Apache-2.0 · Pure Local Mode
              </span>
            </div>
          </div>

          {logDir ? (
            <div className="flex flex-wrap items-center gap-2 rounded-control border border-border-subtle bg-canvas px-3.5 py-2.5">
              <Terminal className="size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
              <span className="text-[12px] font-medium text-ink-muted">日志目录：</span>
              <code className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">
                {logDir}
              </code>
              <Button variant="ghost" size="sm" onClick={handleCopy}>
                {copied ? <Check className="size-3.5 text-keep" /> : <Copy className="size-3.5" />}
                <span>{copied ? '已复制' : '复制路径'}</span>
              </Button>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
            <p className="text-[12px] text-ink-muted">
              需要重新核对本机 ComfyUI 路径、节点依赖或对话模型工具调用权限时，可再次打开一页式初始化体检。
            </p>
            <Button
              variant="secondary"
              size="md"
              onClick={() => void handleRerunSetup()}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>重新运行体检</span>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
