import { useId, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, RotateCcw, SkipForward, Trash2 } from 'lucide-react';
import { nextStablePlanItemId } from '@/lib/autoCreationPlanner';
import type { AutoCreationPlanItem, AutoCreationPlanItemStatus } from '@/types/autoCreation';

export interface AutoCreationPlanEditorProps {
  items: AutoCreationPlanItem[];
  confirmed: boolean;
  disabled?: boolean;
  maxItems?: number;
  busy?: boolean;
  onChangeItems: (items: AutoCreationPlanItem[]) => void;
  onConfirm: () => void;
  onRetryItem: (id: string) => void;
  onSkipItem: (id: string) => void;
}

const STATUS_META: Record<AutoCreationPlanItemStatus, { label: string; chip: string }> = {
  pending: { label: '待生成', chip: 'bg-surface-subtle text-ink-secondary' },
  running: { label: '生成中', chip: 'bg-primary-soft text-primary-text' },
  completed: { label: '已完成', chip: 'bg-keep-soft text-keep-text' },
  failed: { label: '失败', chip: 'bg-danger-soft text-danger-text' },
  skipped: { label: '已跳过', chip: 'bg-warn-soft text-warn-text' },
};

const fieldLabel = 'grid gap-1 text-xs text-ink-secondary';
const field =
  'min-w-0 w-full rounded-control border border-border-subtle bg-surface px-2 py-1.5 text-sm text-ink outline-none placeholder:text-ink-muted disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-ink-muted';
const iconButton =
  'grid size-7 place-items-center rounded-control text-ink-secondary disabled:cursor-not-allowed disabled:opacity-45';
const textButton =
  'flex h-7 items-center gap-1 rounded-chip px-2.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-45';

function nextItemId(items: readonly AutoCreationPlanItem[]): string {
  return nextStablePlanItemId(items);
}

function withValidDependencies(items: AutoCreationPlanItem[]): AutoCreationPlanItem[] {
  const preceding = new Set<string>();
  return items.map((item) => {
    const kept = !item.dependsOnId || preceding.has(item.dependsOnId) ? item : { ...item, dependsOnId: undefined };
    preceding.add(item.id);
    return kept;
  });
}

function itemName(item: AutoCreationPlanItem): string {
  return item.title.trim() || '未命名条目';
}

function dependencyNote(dependency: AutoCreationPlanItem): string {
  if (dependency.status === 'completed') return '';
  if (dependency.status === 'failed') return `前置「${itemName(dependency)}」失败，重试或跳过它之后才会继续。`;
  if (dependency.status === 'skipped') return `前置「${itemName(dependency)}」已跳过。`;
  return `等待前置「${itemName(dependency)}」完成。`;
}

function itemNote(
  dependency: AutoCreationPlanItem | undefined,
  staleDependency: AutoCreationPlanItem | undefined,
): string {
  if (staleDependency) {
    return `前置条目「${itemName(staleDependency)}」不在这一条前面，暂不生效；调整顺序或重新选择。`;
  }
  return dependency ? dependencyNote(dependency) : '';
}

export function AutoCreationPlanEditor({
  items,
  confirmed,
  disabled = false,
  maxItems = 50,
  busy = false,
  onChangeItems,
  onConfirm,
  onRetryItem,
  onSkipItem,
}: AutoCreationPlanEditorProps) {
  const headingId = useId();
  const [reorderNotice, setReorderNotice] = useState('');
  const locked = disabled;
  const canEditStructure = !locked && !confirmed;
  const incompleteCount = items.filter((item) => !item.title.trim() || !item.promptDraft.trim()).length;
  const overLimit = items.length > maxItems;

  const commit = (next: AutoCreationPlanItem[], notice = '') => {
    setReorderNotice(notice);
    onChangeItems(next);
  };

  const patchItem = (id: string, patch: Partial<AutoCreationPlanItem>) =>
    commit(items.map((item) => (item.id === id ? { ...item, ...patch } : item)));

  const addItem = () =>
    commit([
      ...items,
      {
        id: nextItemId(items),
        title: '',
        promptDraft: '',
        fixedConstraints: '',
        variableNotes: '',
        status: 'pending',
        userEdited: true,
      },
    ]);

  const removeItem = (id: string) =>
    commit(
      items
        .filter((item) => item.id !== id)
        .map((item) => (item.dependsOnId === id ? { ...item, dependsOnId: undefined } : item)),
    );

  const moveItem = (index: number, offset: number) => {
    const target = index + offset;
    if (target < 0 || target >= items.length) return;
    const next = items.slice();
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    const valid = withValidDependencies(next);
    const dropped = next.filter((item, position) => item.dependsOnId && !valid[position].dependsOnId);
    commit(
      valid,
      dropped.length > 0
        ? `顺序已调整，已清除 ${dropped.length} 条失效的前置关系：${dropped.map((item) => `「${itemName(item)}」`).join('、')}。前置条目必须排在依赖条目前面。`
        : '',
    );
  };

  return (
    <section aria-labelledby={headingId} className="w-full">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border-subtle pb-2">
        <div className="min-w-0">
          <h3 id={headingId} className="text-sm font-semibold text-ink">
            素材清单计划
          </h3>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-ink-secondary">
            按顺序逐张生成。前置条目必须排在依赖条目前面并先完成；固定约束在整次任务中保持不变，可变说明交给 AI 继续设计。
          </p>
          {confirmed && (
            <p className="mt-1 text-xs text-ink-muted">已确认的条目不会改动；尚未开始的条目仍可调整，生成失败的条目可重试或跳过。</p>
          )}
          {disabled && !confirmed && <p className="mt-1 text-xs text-ink-muted">任务已结束，计划仅供查看。</p>}
          {!locked && incompleteCount > 0 && (
            <p className="mt-1 text-xs text-warn-text">
              还有 {incompleteCount} 条缺少名称或提示词草稿，请补全后确认。
            </p>
          )}
          {!locked && overLimit && <p className="mt-1 text-xs text-warn-text">本次最多生成 {maxItems} 张，请删除多余条目后确认。</p>}
          {reorderNotice && (
            <p role="status" className="mt-1 text-xs text-warn-text">
              {reorderNotice}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[11px] tabular-nums text-ink-muted">{items.length} 条</span>
          {confirmed && (
            <span className="rounded-chip bg-keep-soft px-1.5 py-0.5 text-[11px] font-semibold text-keep-text">
              已确认
            </span>
          )}
          <button
            type="button"
            onClick={addItem}
            disabled={!canEditStructure || items.length >= maxItems}
            className={`${textButton} text-ink-secondary hover:bg-surface-subtle`}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            添加条目
          </button>
          {!locked && (
            <button
              type="button"
              onClick={onConfirm}
              disabled={items.length === 0 || incompleteCount > 0 || overLimit}
              className="flex h-9 items-center gap-2 rounded-full bg-primary-text px-4 text-sm font-semibold text-ink-on-dark hover:bg-border-ink disabled:cursor-not-allowed disabled:opacity-45"
            >
              确认计划
            </button>
          )}
        </div>
      </div>

      {items.length === 0 ? (
        <p className="py-6 text-sm text-ink-muted">还没有条目。先添加一条，或让 AI 从素材表拆出清单。</p>
      ) : (
        <ol className="divide-y divide-border-subtle">
          {items.map((item, index) => {
            const itemLocked = locked || (confirmed && item.status !== 'pending');
            const preceding = items.slice(0, index);
            const dependency = item.dependsOnId
              ? preceding.find((candidate) => candidate.id === item.dependsOnId)
              : undefined;
            const staleDependency =
              item.dependsOnId && !dependency ? items.find((candidate) => candidate.id === item.dependsOnId) : undefined;
            const dependencyValue = dependency?.id ?? staleDependency?.id ?? '';
            const note = itemNote(dependency, staleDependency);
            const name = itemName(item);
            const meta = STATUS_META[item.status];

            return (
              <li key={item.id} className="py-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[11px] tabular-nums text-ink-muted">
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <span className={`rounded-chip px-1.5 py-0.5 text-[11px] font-semibold ${meta.chip}`}>{meta.label}</span>
                  {item.userEdited && (
                    <span className="rounded-chip bg-iris-soft px-1.5 py-0.5 text-[10.5px] font-medium text-iris-text">
                      已手改
                    </span>
                  )}
                  {note && (
                    <span className={`text-[11px] ${staleDependency ? 'text-warn-text' : 'text-ink-muted'}`}>{note}</span>
                  )}
                  <div className="ml-auto flex items-center gap-1">
                    <button
                      type="button"
                      aria-label={`上移条目：${name}`}
                      disabled={!canEditStructure || index === 0}
                      onClick={() => moveItem(index, -1)}
                      className={`${iconButton} hover:bg-surface-subtle`}
                    >
                      <ArrowUp className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`下移条目：${name}`}
                      disabled={!canEditStructure || index === items.length - 1}
                      onClick={() => moveItem(index, 1)}
                      className={`${iconButton} hover:bg-surface-subtle`}
                    >
                      <ArrowDown className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`删除条目：${name}`}
                      disabled={!canEditStructure}
                      onClick={() => removeItem(item.id)}
                      className={`${iconButton} hover:bg-danger-soft hover:text-danger-text`}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="mt-3 grid gap-3 md:grid-cols-2">
                  <label className={fieldLabel}>
                    名称
                    <input
                      className={field}
                      value={item.title}
                      disabled={itemLocked}
                      placeholder="例如，泳池边的清晨"
                      onChange={(event) => patchItem(item.id, { title: event.target.value })}
                    />
                  </label>
                  <label className={fieldLabel}>
                    前置条目
                    <select
                      className={field}
                      value={dependencyValue}
                      disabled={!canEditStructure || (preceding.length === 0 && !staleDependency)}
                      onChange={(event) => patchItem(item.id, { dependsOnId: event.target.value || undefined })}
                    >
                      <option value="">无前置</option>
                      {staleDependency && (
                        <option value={staleDependency.id} disabled>
                          {itemName(staleDependency)}（需排在这一条前面）
                        </option>
                      )}
                      {preceding.map((candidate, candidateIndex) => (
                        <option key={candidate.id} value={candidate.id}>
                          {candidateIndex + 1}. {itemName(candidate)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <label className={`${fieldLabel} mt-3`}>
                  提示词草稿
                  <textarea
                    className={field}
                    rows={3}
                    value={item.promptDraft}
                    disabled={itemLocked}
                    placeholder="这一张的画面主体、动作与镜头…"
                    onChange={(event) => patchItem(item.id, { promptDraft: event.target.value })}
                  />
                </label>

                <div className="mt-3 grid gap-3 md:grid-cols-2">
                  <label className={fieldLabel}>
                    固定约束
                    <textarea
                      className={field}
                      rows={2}
                      value={item.fixedConstraints}
                      disabled={itemLocked}
                      placeholder="角色外貌、画风、固定 LoRA 等整次任务不变的内容…"
                      onChange={(event) => patchItem(item.id, { fixedConstraints: event.target.value })}
                    />
                  </label>
                  <label className={fieldLabel}>
                    可变说明
                    <textarea
                      className={field}
                      rows={2}
                      value={item.variableNotes}
                      disabled={itemLocked}
                      placeholder="动作、镜头、场景等交给 AI 变化的内容…"
                      onChange={(event) => patchItem(item.id, { variableNotes: event.target.value })}
                    />
                  </label>
                </div>

                {(item.status === 'failed' || (item.status === 'pending' && dependency?.status === 'skipped')) && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <p role="alert" className="text-xs text-danger-text">
                      {item.error || (item.status === 'failed' ? '这一条生成失败，依赖它的条目会继续等待。' : '前置条目已跳过，这一条无法继续生成。')}
                    </p>
            {item.status === 'failed' && <button
                      type="button"
                      onClick={() => onRetryItem(item.id)}
                      disabled={busy || disabled}
                      className={`${textButton} bg-primary-soft text-primary-text hover:bg-surface-hover`}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      重试
                    </button>}
                    <button
                      type="button"
                      onClick={() => onSkipItem(item.id)}
                      disabled={busy || disabled}
                      className={`${textButton} text-ink-secondary hover:bg-surface-subtle`}
                    >
                      <SkipForward className="size-3.5" aria-hidden="true" />
                      跳过
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
