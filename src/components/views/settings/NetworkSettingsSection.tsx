import { useEffect, useState } from 'react';
import { Activity, Globe, Loader2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  getNetworkSettings,
  saveNetworkSettings,
  testNetwork,
} from '@/lib/s1Api';
import type { NetworkTarget, NetworkTestResult } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';

const TARGETS: Array<{ id: NetworkTarget; title: string; label: string; desc: string }> = [
  { id: 'llm', title: '对话 LLM 接口', label: '测试 LLM', desc: '验证对话模型供应商与中转地址连通性' },
  { id: 'civitai', title: 'Civitai 资源站', label: '测试 Civitai', desc: '验证 LoRA / 模型元数据检索与预览图读取' },
  { id: 'huggingface', title: 'HuggingFace 镜像与仓库', label: '测试 HuggingFace', desc: '验证底模 / 依赖资产下载连通性' },
];

const PROXY_PRESETS: Array<{ label: string; url: string }> = [
  { label: 'Clash 7890', url: 'http://127.0.0.1:7890' },
  { label: 'v2rayN 10808', url: 'http://127.0.0.1:10808' },
  { label: 'SOCKS5 1080', url: 'socks5h://127.0.0.1:1080' },
];

function validateProxyUrl(raw: string, enabled: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return enabled ? '开启代理时请填写代理地址' : null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '代理地址格式无效，请填写完整 URL（如 http://127.0.0.1:7890）';
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) {
    return '代理协议仅支持 http / https / socks5 / socks5h';
  }
  if (!parsed.hostname) return '代理地址缺少主机名，请填写完整 URL';
  if (parsed.username || parsed.password) {
    return '代理地址不支持内嵌账号密码';
  }
  return null;
}

export function NetworkSettingsSection() {
  const networkSettings = useStudioStore((s) => s.networkSettings);
  const setNetworkSettings = useStudioStore((s) => s.setNetworkSettings);
  const showToast = useStudioStore((s) => s.showToast);

  const [enabled, setEnabled] = useState(networkSettings.proxy_enabled);
  const [urlInput, setUrlInput] = useState(networkSettings.proxy_url ?? '');
  const [hfMirror, setHfMirror] = useState(Boolean(networkSettings.hf_mirror_enabled));
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<NetworkTarget | 'all' | null>(null);
  const [results, setResults] = useState<
    Partial<Record<NetworkTarget, NetworkTestResult>>
  >({});

  useEffect(() => {
    let mounted = true;
    void getNetworkSettings()
      .then((loaded) => {
        if (!mounted) return;
        setEnabled(loaded.proxy_enabled);
        setUrlInput(loaded.proxy_url ?? '');
        setHfMirror(Boolean(loaded.hf_mirror_enabled));
      })
      .catch((error) => {
        if (mounted) setValidationError(String(error));
      });
    return () => {
      mounted = false;
    };
  }, []);

  const handleSave = async (nextEnabled = enabled, nextUrl = urlInput, nextMirror = hfMirror) => {
    const err = validateProxyUrl(nextUrl, nextEnabled);
    setValidationError(err);
    if (err) return;
    setSaving(true);
    try {
      const saved = await saveNetworkSettings({
        proxy_enabled: nextEnabled,
        proxy_url: nextUrl.trim() || null,
        hf_mirror_enabled: nextMirror,
      });
      setNetworkSettings(saved);
      setEnabled(saved.proxy_enabled);
      setUrlInput(saved.proxy_url ?? '');
      setHfMirror(Boolean(saved.hf_mirror_enabled));
      showToast(
        saved.proxy_enabled ? '网络代理设置已保存并启用' : '已保存并切回直连模式',
        'keep',
      );
    } catch (error) {
      setValidationError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = (checked: boolean) => {
    setEnabled(checked);
    const err = validateProxyUrl(urlInput, checked);
    setValidationError(err);
    if (!err) {
      void handleSave(checked, urlInput);
    }
  };

  const runSingleTest = async (target: NetworkTarget) => {
    try {
      const res = await testNetwork(target);
      setResults((prev) => ({ ...prev, [target]: res }));
    } catch (error) {
      setResults((prev) => ({
        ...prev,
        [target]: {
          target,
          ok: false,
          latency_ms: null,
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  };

  const handleTest = async (target: NetworkTarget) => {
    setTesting(target);
    try {
      await runSingleTest(target);
    } finally {
      setTesting(null);
    }
  };

  const handleTestAll = async () => {
    setTesting('all');
    try {
      await Promise.all(TARGETS.map((t) => runSingleTest(t.id)));
    } finally {
      setTesting(null);
    }
  };

  return (
    <section
      id="settings-network"
      className="flex flex-col gap-4 pb-2"
    >
      {/* Panel 1: Proxy Settings */}
      <div className="flex flex-col gap-4 rounded-card border border-border-subtle/60 bg-surface p-5 shadow-none">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-8 shrink-0 place-items-center rounded-control bg-primary-soft/80 text-primary-text"
            >
              <Globe className="size-4" />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">
                统一网络代理（HttpClientFactory）
              </h2>
              <p className="mt-0.5 text-[12px] text-ink-muted">
                LLM 对话、Civitai 与 HuggingFace 下载统一从 Rust 守护进程读取此代理配置。
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 rounded-control border border-border-subtle bg-canvas px-3 py-1.5">
            <span
              className={cn(
                'font-mono text-[12px] font-semibold',
                enabled ? 'text-primary-text' : 'text-ink-secondary',
              )}
            >
              {enabled ? '已启用' : '未启用'}
            </span>
            <Switch
              checked={enabled}
              onCheckedChange={handleToggle}
              aria-label="启用全局网络代理"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="text"
            value={urlInput}
            aria-label="代理服务器地址"
            aria-invalid={Boolean(validationError)}
            onChange={(e) => {
              const next = e.target.value;
              setUrlInput(next);
              if (validationError) {
                setValidationError(validateProxyUrl(next, enabled));
              }
            }}
            onBlur={() => setValidationError(validateProxyUrl(urlInput, enabled))}
            placeholder="http://127.0.0.1:7890 或 socks5h://127.0.0.1:1080"
            className="min-w-[260px] flex-1 bg-canvas font-mono focus:bg-surface"
          />
          <Button
            variant="soft"
            size="lg"
            disabled={saving || Boolean(validationError)}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : '保存网络设置'}
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11.5px] text-ink-muted">常用预设：</span>
          {PROXY_PRESETS.map((preset) => (
            <button
              key={preset.url}
              type="button"
              onClick={() => {
                setUrlInput(preset.url);
                setValidationError(validateProxyUrl(preset.url, enabled));
              }}
              className={cn(
                'rounded-chip border px-2 py-0.5 font-mono text-[11px] transition-colors',
                urlInput.trim() === preset.url
                  ? 'border-primary bg-primary-soft font-semibold text-primary-text'
                  : 'border-border-subtle bg-canvas text-ink-secondary hover:border-primary/50 hover:text-ink',
              )}
            >
              {preset.label}
            </button>
          ))}
        </div>

        {validationError ? (
          <p role="alert" className="rounded-control bg-danger-soft px-3 py-2 text-[12px] text-danger-text">
            {validationError}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-3">
          <div>
            <div className="text-[13px] font-semibold text-ink">Hugging Face 国内镜像（hf-mirror.com）</div>
            <p className="text-[11.5px] text-ink-muted">
              开启后，模型中心的新手底模套装、HF 搜索和直链解析默认使用国内镜像地址，无代理环境也能高速下载。
            </p>
          </div>
          <Switch
            checked={hfMirror}
            onCheckedChange={(checked) => {
              setHfMirror(checked);
              void handleSave(enabled, urlInput, checked);
            }}
            aria-label="开启 Hugging Face 国内镜像"
          />
        </div>
      </div>

      {/* Panel 2: Connectivity & Latency Diagnostics */}
      <div className="flex flex-col gap-4 rounded-card border border-border-subtle/60 bg-surface p-5 shadow-none">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-8 shrink-0 place-items-center rounded-control bg-primary-soft/80 text-primary-text"
            >
              <Activity className="size-4" />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">
                通道连通性与延迟诊断
              </h2>
              <p className="mt-0.5 text-[12px] text-ink-muted">
                保存后可按目标单独测试或一键全测，核对当前代理对各外网服务的实际延迟。
              </p>
            </div>
          </div>

          <Button
            variant="secondary"
            size="sm"
            disabled={testing !== null}
            onClick={() => void handleTestAll()}
          >
            {testing === 'all' ? <Loader2 className="size-3.5 animate-spin" /> : null}
            <span>{testing === 'all' ? '诊断中…' : '一键全测'}</span>
          </Button>
        </div>

        <ul className="divide-y divide-border-subtle rounded-control border border-border-subtle bg-canvas">
          {TARGETS.map((t) => {
            const busy = testing === t.id || testing === 'all';
            const r = results[t.id];
            return (
              <li
                key={t.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-semibold text-ink">
                      {t.title}
                    </span>
                    {r ? (
                      <Badge variant={r.ok ? 'keep' : 'danger'}>
                        <span>{r.ok ? '连通' : '失败'}</span>
                        {r.latency_ms !== null ? (
                          <span className="tabular-nums">{r.latency_ms}ms</span>
                        ) : null}
                      </Badge>
                    ) : (
                      <Badge variant="outline">未测试</Badge>
                    )}
                  </div>
                  <p
                    className={cn(
                      'mt-0.5 truncate text-[11.5px]',
                      r ? (r.ok ? 'font-mono text-keep-text' : 'font-mono text-danger-text') : 'text-ink-muted',
                    )}
                  >
                    {r ? `${t.id.toUpperCase()}：${r.message}` : t.desc}
                  </p>
                </div>

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={testing !== null}
                  onClick={() => void handleTest(t.id)}
                >
                  {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
                  <span>{t.label}</span>
                </Button>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
