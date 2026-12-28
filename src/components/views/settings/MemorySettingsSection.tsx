import { useEffect, useState } from 'react';
import { VisualProfile } from './VisualProfile';
import { AestheticGenomePanel } from './AestheticGenomePanel';
import { Download, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { BUILTIN_PROFILES } from '@/data/modelProfiles';
import { samplingLimits } from '@/lib/generationOverrides';
import { aestheticTasteSignals } from '@/lib/aestheticMemory';
import {
  addAvoidRule,
  deleteAvoidRule,
  exportLibraryJson,
  getPreferences,
  listAvoidRules,
  savePreferences,
} from '@/lib/s1Api';
import type {
  AvoidRule,
  AvoidSource,
  UserPreferences,
} from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';

const RATIO_PRESETS: Array<{ label: string; width: number; height: number; frame: string }> = [
  { label: '竖图 832×1216', width: 832, height: 1216, frame: 'h-3.5 w-2.5' },
  { label: '方图 1024×1024', width: 1024, height: 1024, frame: 'size-3' },
  { label: '横图 1216×832', width: 1216, height: 832, frame: 'h-2.5 w-3.5' },
  { label: '标准 768×1152', width: 768, height: 1152, frame: 'h-3.5 w-2.5' },
];

const SOURCE_TEXT: Record<AvoidSource, string> = {
  rejected_shot: '弃用成图',
  chat: '对话',
  manual: '手动',
};

function formatRuleTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function MemorySettingsSection() {
  const shots = useStudioStore((s) => s.shots);
  const tasteMemories = useStudioStore((s) => s.tasteMemories);
  const clearTasteMemories = useStudioStore((s) => s.clearTasteMemories);
  const tasteSignals = aestheticTasteSignals(shots, tasteMemories);
  const [confirmClearTaste, setConfirmClearTaste] = useState(false);
  const userPreferences = useStudioStore((s) => s.userPreferences);
  const setUserPreferences = useStudioStore((s) => s.setUserPreferences);
  const avoidRules = useStudioStore((s) => s.avoidRules);
  const setAvoidRules = useStudioStore((s) => s.setAvoidRules);
  const projects = useStudioStore((s) => s.projects);
  const showToast = useStudioStore((s) => s.showToast);

  const [prefs, setPrefs] = useState<UserPreferences>(userPreferences);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [newRuleText, setNewRuleText] = useState('');
  const [addingRule, setAddingRule] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<AvoidRule | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let mounted = true;
    void Promise.all([
      getPreferences().catch(() => null),
      listAvoidRules(null).catch(() => null),
    ]).then(([loadedPrefs, loadedRules]) => {
      if (!mounted) return;
      if (loadedPrefs) {
        setUserPreferences(loadedPrefs);
        setPrefs(loadedPrefs);
      }
      if (loadedRules) setAvoidRules(loadedRules);
    });
    return () => {
      mounted = false;
    };
  }, [setAvoidRules, setUserPreferences]);

  const handleSavePrefs = async () => {
    if ([prefs.default_width, prefs.default_height].some((side) => !Number.isInteger(side) ||
      side < samplingLimits.dimension.minimum || side > samplingLimits.dimension.maximum)) {
      showToast(`默认宽高须为 ${samplingLimits.dimension.minimum}–${samplingLimits.dimension.maximum} 的整数`, 'warn');
      return;
    }
    setSavingPrefs(true);
    try {
      const saved = await savePreferences({
        ...prefs,
        default_backend: 'comfy',
        batch_size: Math.min(4, Math.max(1, Number(prefs.batch_size) || 1)),
      });
      setUserPreferences(saved);
      setPrefs(saved);
      showToast('创作记忆已保存', 'keep');
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'warn');
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleAddRule = async () => {
    const trimmed = newRuleText.trim();
    if (!trimmed) return;
    setAddingRule(true);
    try {
      const created = await addAvoidRule({
        project_id: null,
        text: trimmed,
        source: 'manual',
        shot_id: null,
      });
      setAvoidRules([
        created,
        ...avoidRules.filter((r) => r.id !== created.id),
      ]);
      setNewRuleText('');
      showToast(`已添加雷区：${created.text}`, 'keep');
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'warn');
    } finally {
      setAddingRule(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await deleteAvoidRule(pendingDelete.id);
      setAvoidRules(avoidRules.filter((r) => r.id !== pendingDelete.id));
      showToast(`已删除雷区：${pendingDelete.text}`, 'info');
      setPendingDelete(null);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'warn');
    } finally {
      setDeleting(false);
    }
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const res = await exportLibraryJson(null);
      showToast(
        `已导出配方与记忆（${(res.bytes / 1024).toFixed(1)} KB）`,
        'keep',
        {
          label: '复制路径',
          onClick: () => {
            void navigator.clipboard?.writeText(res.path);
          },
        },
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'warn');
    } finally {
      setExporting(false);
    }
  };

  const visibleRules = avoidRules;

  const selectClass =
    'h-9 w-full rounded-control border border-border-strong bg-canvas px-2.5 text-[12.5px] text-ink focus:border-primary focus:bg-surface focus:outline-none';

  return (
    <section
      id="settings-memory"
      className="flex flex-col gap-4 pb-2"
    >
      {/* Panel 1: Preferences Form */}
      <div className="flex flex-col gap-4 rounded-card border border-border-subtle/60 bg-surface p-5 shadow-none">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
              <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">
                创作记忆与默认画幅
              </h2>
              <p className="mt-0.5 text-[12px] text-ink-muted">
                记录常用风格词、长期喜好与默认出图尺寸，对话与一键生图时按层级自动参考。
              </p>
          </div>

          <Button
            variant="secondary"
            size="md"
            disabled={exporting}
            onClick={() => void handleExport()}
          >
            <Download className="size-3.5" aria-hidden="true" />
            <span>{exporting ? '导出中…' : '导出 JSON'}</span>
          </Button>
        </div>

        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-ink-secondary">
          系统提示词
          <Textarea
            rows={3}
            value={prefs.system_prompt}
            placeholder="设置 Ekaki 在对话和生图时遵循的要求。"
            onChange={(e) => setPrefs((p) => ({ ...p, system_prompt: e.target.value }))}
            className="bg-canvas focus:bg-surface"
          />
        </label>
        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-ink-secondary">
          长期喜好
          <Textarea
            rows={3}
            value={prefs.liked_elements}
            placeholder="记录喜欢的角色、画风、题材、构图或其他元素。"
            onChange={(e) => setPrefs((p) => ({ ...p, liked_elements: e.target.value }))}
            className="bg-canvas focus:bg-surface"
          />
        </label>

        <VisualProfile />

        <AestheticGenomePanel />

        <section aria-label="个人审美建议" className="space-y-1.5 text-xs leading-5 text-ink-secondary">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="font-medium text-ink">个人审美建议</h4>
            <span className="font-mono text-[11px] text-ink-muted tabular-nums">
              {tasteSignals.fiveStarCount > 0 ? `5 星标杆 ${tasteSignals.fiveStarCount} 张 · ` : ''}当前图库评分 {tasteSignals.liveRatedCount} 条 · 已删图长期记忆 {tasteSignals.archivedCount} 条
            </span>
            {tasteMemories.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setConfirmClearTaste(true)}
                className="ml-auto h-6 px-2 text-[11.5px] text-danger-text hover:text-danger-text"
              >
                清空已删图记忆
              </Button>
            )}
          </div>
          {tasteSignals.preferredAspect && (
            <p>
              画幅倾向 · 偏好 {tasteSignals.preferredAspect.label}（{tasteSignals.preferredAspect.count} 张，占比 {tasteSignals.preferredAspect.ratio}%）
            </p>
          )}
          {tasteSignals.topStyleLoras.length > 0 && (
            <p>
              高分风格搭配 · {tasteSignals.topStyleLoras.map((item) => `${item.name}（均分 ${item.avgRating}，${item.count} 张）`).join('、')}
            </p>
          )}
          {tasteSignals.avoidStyleLoras.length > 0 && (
            <p className="text-danger-text">
              低分避坑搭配 · {tasteSignals.avoidStyleLoras.map((item) => `${item.name}（低分 ${item.count} 张，均分 ${item.avgRating}）`).join('、')}
            </p>
          )}
          {tasteSignals.promptTrends.map((line) => <p key={line}>{line}</p>)}
          <p className="text-ink-muted">
            {tasteSignals.promptTrends.length || tasteSignals.topStyleLoras.length || tasteSignals.avoidStyleLoras.length || tasteSignals.preferredAspect
              ? '已过滤模板通用词与偶发噪点，删除废图后评分与 LoRA 经验仍会自动保留在此。完整品味请以上方「视觉审美档案」为准。'
              : '积累更多正反对比评分后，此处会自动提炼画幅倾向、高分/避坑风格搭配与高区分度特征；删图不会丢失已记录偏好。'}
          </p>
        </section>

        <Dialog open={confirmClearTaste} onOpenChange={setConfirmClearTaste}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle>清空已删图的长期审美记忆？</DialogTitle>
              <DialogDescription>
                将清空 {tasteMemories.length} 条已从图库删除成图的归档评分与 LoRA 避坑记录（不会影响当前图库中的图片评分、视觉审美档案和手动雷区）。
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="secondary" size="md" onClick={() => setConfirmClearTaste(false)}>
                取消
              </Button>
              <Button
                variant="danger"
                size="md"
                onClick={() => {
                  clearTasteMemories();
                  setConfirmClearTaste(false);
                }}
              >
                确认清空
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <div className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium text-ink-secondary">默认画幅预设</span>
          <div className="flex flex-wrap gap-1.5">
            {RATIO_PRESETS.map((preset) => {
              const active =
                prefs.default_width === preset.width &&
                prefs.default_height === preset.height;
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() =>
                    setPrefs((p) => ({
                      ...p,
                      default_width: preset.width,
                      default_height: preset.height,
                    }))
                  }
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-chip border px-2.5 py-1 font-mono text-[11px] transition-colors',
                    active
                      ? 'border-primary bg-primary-soft font-semibold text-primary-text'
                      : 'border-border-subtle bg-canvas text-ink-secondary hover:border-primary/50 hover:bg-surface',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'inline-block rounded-[2px] border',
                      preset.frame,
                      active ? 'border-primary bg-primary/15' : 'border-ink-muted/60',
                    )}
                  />
                  <span>{preset.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-3 text-[12.5px] font-medium text-ink-secondary sm:grid-cols-2">
          <label className="flex flex-col gap-1 sm:col-span-2">
            常用画风提示词
            <Input
              value={prefs.preferred_style}
              placeholder="例如：cel shading, soft daylight, pastel sky"
              onChange={(e) =>
                setPrefs((p) => ({ ...p, preferred_style: e.target.value }))
              }
              className="bg-canvas focus:bg-surface"
            />
          </label>
          <label className="flex flex-col gap-1">
            默认宽度 / 高度
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={256}
                max={samplingLimits.dimension.maximum}
                step={1}
                value={prefs.default_width}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    default_width: Number(e.target.value) || 832,
                  }))
                }
                className="bg-canvas font-mono focus:bg-surface"
              />
              <span className="text-ink-muted">×</span>
              <Input
                type="number"
                min={256}
                max={samplingLimits.dimension.maximum}
                step={1}
                value={prefs.default_height}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    default_height: Number(e.target.value) || 1216,
                  }))
                }
                className="bg-canvas font-mono focus:bg-surface"
              />
            </div>
          </label>
          <label className="flex flex-col gap-1">
            每次默认张数（1–4）
            <Input
              type="number"
              min={1}
              max={4}
              value={prefs.batch_size}
              onChange={(e) =>
                setPrefs((p) => ({
                  ...p,
                  batch_size: Number(e.target.value) || 1,
                }))
              }
              className="bg-canvas font-mono focus:bg-surface"
            />
          </label>
          <label className="flex flex-col gap-1">
            常用底模方言
            <select
              className={selectClass}
              value={prefs.favorite_profile ?? ''}
              onChange={(e) =>
                setPrefs((p) => ({
                  ...p,
                  favorite_profile: e.target.value || null,
                }))
              }
            >
              <option value="">自动匹配</option>
              {BUILTIN_PROFILES.filter((p) => p.id !== 'auto').map((prof) => (
                <option key={prof.id} value={prof.id}>
                  {prof.name}
                </option>
              ))}
            </select>
          </label>
          <div className="flex flex-col gap-1">
            <span>生图后端</span>
            <div className="flex h-9 items-center rounded-control border border-border-subtle bg-canvas px-2.5 text-[12.5px] text-ink-secondary">
              本地 ComfyUI（纯本地模式）
            </div>
          </div>
        </div>

        <div className="flex justify-end border-t border-border-subtle pt-3">
          <Button
            variant="soft"
            size="md"
            disabled={savingPrefs}
            onClick={() => void handleSavePrefs()}
          >
            {savingPrefs ? '保存中…' : '保存设置'}
          </Button>
        </div>
      </div>

      {/* Panel 2: Avoid Rules List */}
      <div className="flex flex-col gap-3.5 rounded-card border border-border-subtle/60 bg-surface p-5 shadow-none">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[15px] font-semibold tracking-[-0.01em] text-ink">
              雷区记忆列表
            </span>
            <Badge variant="default">{visibleRules.length}</Badge>
          </div>
          <span className="text-[11px] text-ink-muted">新增规则应用于所有项目</span>
        </div>

        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void handleAddRule();
          }}
        >
          <Input
            value={newRuleText}
            aria-label="添加雷区关键词"
            placeholder="输入要避开的元素或标签（如 extra fingers, glasses）…"
            onChange={(e) => setNewRuleText(e.target.value)}
            className="flex-1 bg-canvas font-mono focus:bg-surface"
          />
          <Button
            type="submit"
            variant="soft"
            size="lg"
            disabled={addingRule || !newRuleText.trim()}
          >
            <Plus className="size-3.5" />
            <span>添加</span>
          </Button>
        </form>

        {visibleRules.length === 0 ? (
          <p className="rounded-control border border-dashed border-border-subtle bg-canvas px-4 py-5 text-center text-[12.5px] text-ink-muted">
            暂无雷区规则。可在这里添加，或在对话中输入 <code className="font-mono">/avoid 要避开的内容</code>。
          </p>
        ) : (
          <ul className="divide-y divide-border-subtle rounded-control border border-border-subtle bg-canvas/55">
            {visibleRules.map((rule) => (
              <li
                key={rule.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-[12.5px]"
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span className="truncate font-mono font-semibold text-ink">
                    {rule.text}
                  </span>
                  <Badge
                    variant={
                      rule.source === 'rejected_shot'
                        ? 'danger'
                        : rule.source === 'chat'
                          ? 'primary'
                          : 'default'
                    }
                  >
                    {SOURCE_TEXT[rule.source]}
                  </Badge>
                  <Badge variant="outline">
                    {rule.project_id ? projects.find((project) => project.id === rule.project_id)?.name ?? '项目' : '全局'}
                  </Badge>
                  <span className="font-mono text-[11px] text-ink-muted tabular-nums">
                    {formatRuleTime(rule.created_at)}
                  </span>
                </div>

                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`删除雷区 ${rule.text}`}
                  onClick={() => setPendingDelete(rule)}
                  className="text-ink-muted hover:text-danger"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Delete Confirmation Dialog (ADR-02: Cancel focused by default) */}
      <Dialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认删除这条雷区规则？</DialogTitle>
            <DialogDescription>
              删除「{pendingDelete?.text}」后，后续编译提示词将不再自动注入该避坑词。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="secondary"
              size="md"
              autoFocus
              disabled={deleting}
              onClick={() => setPendingDelete(null)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              size="md"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {deleting ? '删除中…' : '确认删除'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
