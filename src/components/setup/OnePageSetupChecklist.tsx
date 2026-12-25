import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader2, RefreshCw, Sparkles, Wrench } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  runSetupChecks,
  setSetupState,
  testLlmToolCalling,
} from '@/lib/s1Api';
import type {
  SetupCheckItem,
  SetupFixAction,
  ToolCallingTestResult,
} from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';

const GROUP_META: Array<{
  id: 'hw_net' | 'comfy' | 'llm' | 'first_image';
  title: string;
  groups: SetupCheckItem['group'][];
}> = [
  { id: 'hw_net', title: '1. 硬件与网络', groups: ['hardware', 'network'] },
  { id: 'comfy', title: '2. 本地 ComfyUI', groups: ['comfy'] },
  { id: 'llm', title: '3. Agent 模型', groups: ['llm'] },
  { id: 'first_image', title: '4. 一键出首图', groups: ['first_image'] },
];

const STATUS_DOT: Record<SetupCheckItem['status'], string> = {
  ok: 'bg-keep',
  warn: 'bg-warn',
  fail: 'bg-danger',
  skipped: 'bg-ink-muted',
};

const FIX_LABEL: Record<SetupFixAction, string> = {
  open_settings_comfy: '打开 ComfyUI 设置',
  open_settings_network: '打开网络设置',
  open_settings_llm: '打开模型设置',
  launch_comfy: '拉起本地 ComfyUI',
  retry: '重试检测',
};

export function OnePageSetupChecklist() {
  const open = useStudioStore((s) => s.setupOverlayOpen);
  const setSetupOverlayOpen = useStudioStore((s) => s.setSetupOverlayOpen);
  const setComfyInstallerOpen = useStudioStore((s) => s.setComfyInstallerOpen);
  const openModelHub = useStudioStore((s) => s.openModelHub);
  const setSetupStateLocal = useStudioStore((s) => s.setSetupStateLocal);
  const openSettingsAt = useStudioStore((s) => s.openSettingsAt);
  const comfyEndpoint = useStudioStore((s) => s.comfyEndpoint);
  const launchLocalComfy = useStudioStore((s) => s.launchLocalComfy);
  const generateFirstImage = useStudioStore((s) => s.generateFirstImage);
  const shots = useStudioStore((s) => s.shots);
  const dialog = useRef<HTMLDialogElement>(null);

  const [items, setItems] = useState<SetupCheckItem[]>([]);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [toolTest, setToolTest] = useState<ToolCallingTestResult | null>(null);
  const [testingTool, setTestingTool] = useState(false);
  const [startingFirst, setStartingFirst] = useState(false);
  const [firstError, setFirstError] = useState<string | null>(null);
  const [firstShotId, setFirstShotId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const runChecks = useCallback(async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const result = await runSetupChecks(comfyEndpoint);
      setItems(result);
    } catch (error) {
      setCheckError(error instanceof Error ? error.message : String(error));
    } finally {
      setChecking(false);
    }
  }, [comfyEndpoint]);

  useEffect(() => {
    if (!open) return;
    setFirstError(null);
    setFirstShotId(null);
    setSaveError(null);
    setToolTest(null);
    void runChecks();
  }, [open, runChecks]);

  useEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    element.showModal();
    return () => element.close();
  }, [open]);

  if (!open) return null;

  const firstShot = shots.find((shot) => shot.id === firstShotId);
  const firstSucceeded = Boolean(firstShot?.output && firstShot.imageUrl);
  const firstPending = firstShot?.status === 'generating';
  const firstFailed = firstShotId !== null && !firstShot;
  const hasFail = items.some((item) => item.status === 'fail');
  const canComplete = !checking && (firstSucceeded || (items.length > 0 && !hasFail));

  const handleFixAction = async (action: SetupFixAction) => {
    if (action === 'open_settings_comfy') openSettingsAt('comfy');
    else if (action === 'open_settings_network') openSettingsAt('network');
    else if (action === 'open_settings_llm') openSettingsAt('llm');
    else if (action === 'launch_comfy') {
      await launchLocalComfy();
      await runChecks();
    } else if (action === 'retry') {
      await runChecks();
    }
  };

  const handleTestTools = async () => {
    setTestingTool(true);
    try {
      const res = await testLlmToolCalling('planner');
      setToolTest(res);
    } catch (error) {
      setToolTest({
        ok: false,
        supports_tools: false,
        latency_ms: null,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setTestingTool(false);
    }
  };

  const handleFirstImage = async () => {
    setStartingFirst(true);
    setFirstError(null);
    setFirstShotId(null);
    try {
      const result = await generateFirstImage();
      if ('error' in result) setFirstError(result.error);
      else setFirstShotId(result.shotId);
    } catch (error) {
      setFirstError(String(error));
    } finally {
      setStartingFirst(false);
    }
  };

  const finishWith = async (completed: boolean, skipped: boolean) => {
    setSaving(true);
    setSaveError(null);
    try {
      await setSetupState({ completed, skipped });
      setSetupStateLocal({ completed, skipped });
      setSetupOverlayOpen(false);
    } catch (error) {
      setSaveError(`无法保存体检状态：${String(error)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="setup-checklist-title"
      onCancel={(event) => event.preventDefault()}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none overflow-y-auto bg-app px-6 py-8 text-ink"
    >
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-6">
        {/* Header */}
        <header className="flex flex-col gap-2 border-b border-border-subtle pb-5">
          <div className="flex items-center gap-2.5">
            <div className="p3-skew-tab flex h-6 items-center bg-primary px-2.5 text-ink-on-dark shadow-anime-sm">
              <span className="p3-unskew font-mono text-[12px] font-black tracking-[0.14em]">
                EKAKI
              </span>
            </div>
            <span className="font-mono text-[11px] font-bold tracking-[0.14em] text-primary">
              PRE-FLIGHT CHECKLIST
            </span>
          </div>
          <h1
            id="setup-checklist-title"
            className="font-serif text-[22px] font-bold text-ink"
          >
            开工前体检
          </h1>
          <p className="text-[13px] text-ink-secondary">
            自动检查显卡显存、网络代理、本地 ComfyUI 与 Ekaki 工具调用能力，随时可跳过先逛工作台。
          </p>
        </header>

        {checkError ? (
          <div
            role="alert"
            className="rounded-control border border-danger/35 bg-danger-soft px-4 py-3 text-[12.5px] text-danger-text"
          >
            体检请求失败：{checkError}
          </div>
        ) : null}

        {/* 4 Check Groups */}
        <div className="flex flex-col divide-y divide-border-subtle border-y border-border-subtle bg-surface px-5">
          {GROUP_META.map((group) => {
            const groupItems = items.filter((item) =>
              group.groups.includes(item.group),
            );
            return (
              <section key={group.id} className="flex flex-col gap-3 py-4">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="text-[15px] font-bold text-ink">
                    {group.title}
                  </h2>

                  {group.id === 'comfy' ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant="soft"
                        size="sm"
                        onClick={() => {
                          setSetupOverlayOpen(false);
                          setComfyInstallerOpen(true);
                        }}
                      >
                        我没有 ComfyUI，一键安装
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => openModelHub({ tab: 'kits' })}
                      >
                        下载新手底模套装
                      </Button>
                    </div>
                  ) : null}

                  {group.id === 'llm' ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={testingTool}
                      onClick={() => void handleTestTools()}
                    >
                      {testingTool ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Wrench className="size-3.5" />
                      )}
                      <span>测试工具调用</span>
                    </Button>
                  ) : null}

                  {group.id === 'first_image' ? (
                    <Button
                      variant="soft"
                      size="sm"
                      disabled={startingFirst || firstPending}
                      onClick={() => void handleFirstImage()}
                    >
                      {startingFirst ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="size-3.5" />
                      )}
                      <span>{startingFirst ? '正在提交…' : firstPending ? '正在生成首图…' : '生成示例首图'}</span>
                    </Button>
                  ) : null}
                </div>

                {checking && groupItems.length === 0 ? (
                  <div className="flex flex-col gap-2">
                    <div className="ekaki-shimmer relative h-9 overflow-hidden rounded-control bg-surface-subtle" />
                  </div>
                ) : (
                  <ul className="flex flex-col gap-2.5">
                    {groupItems.map((item) => (
                      <li
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]"
                      >
                        <div className="flex min-w-0 items-start gap-2.5">
                          <span
                            className={cn(
                              'mt-1.5 size-2.5 shrink-0 rounded-full',
                              STATUS_DOT[item.status],
                            )}
                            aria-hidden="true"
                          />
                          <div className="min-w-0">
                            <div className="font-semibold text-ink">
                              {item.title}
                            </div>
                            <div className="text-[12px] text-ink-muted">
                              {item.detail}
                            </div>
                            {item.fix_hint ? (
                              <div className="mt-0.5 text-[11.5px] text-warn-text">
                                建议：{item.fix_hint}
                              </div>
                            ) : null}
                          </div>
                        </div>

                        {item.fix_action ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void handleFixAction(item.fix_action!)}
                          >
                            {FIX_LABEL[item.fix_action]}
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}

                {group.id === 'llm' && toolTest ? (
                  <div
                    role="status"
                    className={cn(
                      'rounded-control px-3 py-2 text-[12px]',
                      toolTest.ok && toolTest.supports_tools
                        ? 'bg-keep-soft text-keep-text'
                        : 'bg-danger-soft text-danger-text',
                    )}
                  >
                    {toolTest.message}
                    {toolTest.latency_ms !== null ? (
                      <span className="ml-2 font-mono text-[11px] tabular-nums">
                        ({toolTest.latency_ms}ms)
                      </span>
                    ) : null}
                  </div>
                ) : null}

                {group.id === 'first_image' && (firstError || firstFailed) ? (
                  <p
                    role="alert"
                    className="rounded-control bg-danger-soft px-3 py-2 text-[12px] text-danger-text"
                  >
                    {firstError ?? '示例首图生成失败，请重试或在工作台查看诊断。'}
                  </p>
                ) : null}

                {group.id === 'first_image' && firstSucceeded && firstShot ? (
                  <div className="flex items-center gap-3 rounded-control border border-keep/40 bg-keep-soft p-2.5 text-[12px] text-keep-text">
                    <img
                      src={firstShot.imageUrl}
                      alt={firstShot.title}
                      className="size-14 rounded-chip object-cover"
                    />
                    <div className="flex items-center gap-1.5 font-semibold">
                      <Check className="size-4" />
                      <span>示例首图已生成（{firstShot.modelShort}）</span>
                    </div>
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>

        {/* Footer */}
        {saveError ? <p role="alert" className="text-danger-text">{saveError}</p> : null}
        <footer className="flex flex-wrap items-center justify-between gap-3 pb-4">
          <Button
            variant="secondary"
            size="md"
            disabled={checking}
            onClick={() => void runChecks()}
          >
            <RefreshCw className={cn('size-3.5', checking && 'animate-spin')} />
            <span>全部重新检测</span>
          </Button>

          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="md"
              disabled={saving}
              onClick={() => void finishWith(false, true)}
            >
              跳过，直接进入
            </Button>
            <Button
              variant={canComplete ? 'primary' : 'secondary'}
              size="md"
              disabled={saving || !canComplete}
              onClick={() => void finishWith(true, false)}
            >
              完成
            </Button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}
