import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { ArrowLeft, Bot, Check, ChevronDown, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { AgentPermissionOptions, permissionModes } from '@/components/layout/AgentPermissionMenu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { plannerReasoningProfile, REASONING_LABELS, type PlannerReasoning } from '@/lib/llmReasoning';
import { isTauriRuntime, listLlmServices, selectLlmService, type LlmSettings } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

const row = 'flex min-h-8 cursor-pointer items-center gap-2 rounded-chip px-2.5 py-1.5 text-[13px] text-ink outline-none select-none data-[highlighted]:bg-surface-subtle data-[state=checked]:text-primary-text';

export function ConversationModelMenu() {
  const openSettingsAt = useStudioStore((state) => state.openSettingsAt);
  const showToast = useStudioStore((state) => state.showToast);
  const llmReasoning = useStudioStore((state) => state.llmReasoning);
  const setLlmReasoning = useStudioStore((state) => state.setLlmReasoning);
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof listLlmServices>>>();
  const [saving, setSaving] = useState(false);
  const [page, setPage] = useState<'models' | 'reasoning' | 'permissions'>('models');
  const [open, setOpen] = useState(false);
  const permission = useStudioStore((state) => state.agentPermissionMode);
  const pushOverlay = useStudioStore((state) => state.pushOverlay);
  const popOverlay = useStudioStore((state) => state.popOverlay);
  const content = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const first = content.current?.querySelector<HTMLElement>('[aria-checked="true"]')
      ?? content.current?.querySelector<HTMLElement>('[data-menu-first]');
    first?.focus();
  }, [page]);

  useEffect(() => {
    if (!open) return;
    pushOverlay();
    return popOverlay;
  }, [open, pushOverlay, popOverlay]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let mounted = true;
    void listLlmServices('planner').then(
      (result) => { if (mounted) setCatalog(result); },
      (error: unknown) => { if (mounted) showToast(`读取对话模型失败：${String(error)}`, 'warn'); },
    );
    return () => { mounted = false; };
  }, [showToast, open]);

  const active = catalog?.services.find((service) => service.id === catalog.active_id);
  const activeLabel = active?.display_name ?? active?.config.model;
  const activeProvider = active && active.name !== active.config.model && active.name !== activeLabel
    ? active.name
    : undefined;
  const profile = active ? plannerReasoningProfile(active.config) : undefined;
  const savedLevel = active ? llmReasoning[active.id] : undefined;
  const supportedLevels: PlannerReasoning[] = ['default', ...(profile?.options ?? [])];
  const level = savedLevel && supportedLevels.includes(savedLevel) ? savedLevel : 'default';
  const groups = new Map<string, LlmSettings[]>();
  for (const service of catalog?.services ?? []) {
    const key = service.provider_id;
    const group = groups.get(key);
    if (group) group.push(service);
    else groups.set(key, [service]);
  }

  const chooseModel = async (id: string) => {
    if (id === catalog?.active_id) return;
    setSaving(true);
    try {
      await selectLlmService('planner', id);
      setCatalog((current) => current && { ...current, active_id: id });
    } catch (error) {
      showToast(`切换对话模型失败：${String(error)}`, 'warn');
    } finally {
      setSaving(false);
    }
  };

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={(next) => {
      setOpen(next);
      if (!next) setPage('models');
    }}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={saving}
          aria-label="对话模型与权限"
          title={[activeProvider, activeLabel, permissionModes[permission].label].filter(Boolean).join(' · ')}
          className="inline-flex h-7.5 min-w-7 max-w-44 items-center gap-1 rounded-full px-2.5 text-[12px] text-ink-secondary transition-colors hover:bg-app hover:text-ink"
        >
          <Bot className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden min-w-0 truncate @min-[370px]:inline">{activeLabel ?? '对话模型'}</span>
          <ChevronDown className="hidden size-3 shrink-0 @min-[370px]:inline" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        ref={content}
        side="top"
        align="end"
        collisionPadding={8}
        className="max-h-[min(360px,var(--radix-dropdown-menu-content-available-height))] w-[min(20rem,calc(100vw-1.5rem))] overflow-y-auto"
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft' && page !== 'models') setPage('models');
        }}
      >
        {page === 'permissions' ? (
          <>
            <DropdownMenuItem aria-label="返回对话模型" onSelect={(event) => { event.preventDefault(); setPage('models'); }}>
              <ArrowLeft className="size-3.5" aria-hidden="true" />工具权限
            </DropdownMenuItem>
            <AgentPermissionOptions />
          </>
        ) : page === 'reasoning' && active ? (
          <>
            <DropdownMenuItem
              aria-label="返回模型列表"
              onSelect={(event) => { event.preventDefault(); setPage('models'); }}
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              推理等级
            </DropdownMenuItem>
            <Menu.RadioGroup value={level} aria-label="推理等级">
              {supportedLevels.map((option) => (
                <Menu.RadioItem key={option} value={option} className={row} onSelect={() => setLlmReasoning(active.id, option)}>
                  <span className="flex-1">{REASONING_LABELS[option]}</span>
                  <Menu.ItemIndicator>
                    <Check className="size-3.5" aria-hidden="true" />
                  </Menu.ItemIndicator>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </>
        ) : (
          <>
            <Menu.RadioGroup value={active?.id} onValueChange={(id) => void chooseModel(id)} aria-label="已配置的对话模型">
              {Array.from(groups, ([key, services]) => (
                <Menu.Group key={key} className="py-1 [&+&]:border-t [&+&]:border-border-subtle">
                  {(services.length > 1 || services[0].name !== (services[0].display_name ?? services[0].config.model)) && (
                    <Menu.Label className="truncate px-2.5 py-1 text-[11px] font-semibold text-ink-muted">
                      {services[0].name}
                    </Menu.Label>
                  )}
                  {services.map((service) => (
                    <Menu.RadioItem key={service.id} value={service.id} className={row} title={service.config.model}>
                      <span className="min-w-0 flex-1 truncate">{service.display_name ?? service.config.model}</span>
                      <Menu.ItemIndicator>
                        <Check className="size-3.5" aria-hidden="true" />
                      </Menu.ItemIndicator>
                    </Menu.RadioItem>
                  ))}
                </Menu.Group>
              ))}
            </Menu.RadioGroup>
            {groups.size > 0 && <Menu.Separator className="my-1 border-t border-border-subtle" />}
            {profile && (
              <DropdownMenuItem
                onKeyDown={(event) => { if (event.key === 'ArrowRight') setPage('reasoning'); }}
                onSelect={(event) => { event.preventDefault(); setPage('reasoning'); }}
              >
                <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                推理等级
                <span className="ml-auto text-ink-muted">{REASONING_LABELS[level]}</span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onKeyDown={(event) => { if (event.key === 'ArrowRight') setPage('permissions'); }}
              onSelect={(event) => { event.preventDefault(); setPage('permissions'); }}
            >
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              工具权限
              <span className="ml-auto text-ink-muted">{permissionModes[permission].label}</span>
            </DropdownMenuItem>
            <DropdownMenuItem data-menu-first onSelect={() => openSettingsAt('llm')}>
              {groups.size > 0 ? '管理对话模型' : '前往设置添加对话模型'}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
