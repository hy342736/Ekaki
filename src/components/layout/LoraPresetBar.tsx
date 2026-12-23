import { useState } from 'react';

export function LoraPresetBar({ names, canSave, onSave, onLoad, onDelete }: {
  names: string[];
  canSave: boolean;
  onSave: (name: string) => void;
  onLoad: (name: string) => void;
  onDelete: (name: string) => void;
}) {
  const [selected, setSelected] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState('');
  const current = names.includes(selected) ? selected : '';
  const trimmed = draft.trim();
  const duplicated = trimmed !== '' && names.includes(trimmed);

  const commitSave = () => {
    if (!canSave || !trimmed || duplicated) return;
    onSave(trimmed);
    setSelected(trimmed);
    setDraft('');
    setSaving(false);
  };
  const commitDelete = () => {
    if (!current) return;
    onDelete(current);
    setSelected('');
    setConfirming(false);
  };

  return (
    <div className="w-full min-w-0 text-[12px]">
      {saving ? (
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            aria-label="新预设名称"
            autoFocus
            value={draft}
            placeholder="预设名称"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); commitSave(); }
              if (event.key === 'Escape') { setSaving(false); setDraft(''); }
            }}
            className="h-7 min-w-0 flex-1 rounded-control border border-border-subtle bg-canvas px-2 text-ink"
          />
          <button
            type="button"
            aria-label="保存预设"
            disabled={!canSave || !trimmed || duplicated}
            onClick={commitSave}
            className="h-7 shrink-0 rounded-control bg-primary-text px-2 font-semibold text-ink-on-dark hover:bg-border-ink disabled:opacity-50"
          >
            保存
          </button>
          <button
            type="button"
            aria-label="取消保存预设"
            onClick={() => { setSaving(false); setDraft(''); }}
            className="h-7 shrink-0 rounded-control px-2 text-ink-secondary hover:bg-app hover:text-ink"
          >
            取消
          </button>
        </div>
      ) : confirming ? (
        <div className="flex items-center gap-1.5">
          <p title={current} className="min-w-0 flex-1 truncate text-ink-secondary">删除预设「{current}」？</p>
          <button
            type="button"
            aria-label="确认删除预设"
            onClick={commitDelete}
            className="h-7 shrink-0 rounded-control bg-danger px-2 font-semibold text-ink-on-dark hover:opacity-90"
          >
            确认
          </button>
          <button
            type="button"
            aria-label="取消删除预设"
            onClick={() => setConfirming(false)}
            className="h-7 shrink-0 rounded-control px-2 text-ink-secondary hover:bg-app hover:text-ink"
          >
            取消
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-1.5">
          <select
            aria-label="选择 LoRA 预设"
            value={current}
            onChange={(event) => {
              setSelected(event.target.value);
              if (event.target.value) onLoad(event.target.value);
            }}
            className="h-7 min-w-0 flex-1 rounded-control border border-border-subtle bg-canvas px-1.5 text-ink"
          >
            <option value="">{names.length ? '选择预设' : '暂无预设'}</option>
            {names.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
          <button
            type="button"
            aria-label="删除所选预设"
            disabled={!current}
            onClick={() => setConfirming(true)}
            className="h-7 shrink-0 rounded-control px-2 text-ink-secondary hover:bg-app hover:text-danger-text disabled:opacity-50"
          >
            删除
          </button>
          <button
            type="button"
            aria-label="保存为新预设"
            disabled={!canSave}
            onClick={() => setSaving(true)}
            className="h-7 shrink-0 rounded-control bg-primary-soft px-2 font-semibold text-primary-text hover:bg-primary hover:text-ink-on-dark disabled:opacity-50"
          >
            存为预设
          </button>
        </div>
      )}
      {saving && duplicated && (
        <p role="status" className="pt-1 text-[11px] text-warn-text">已存在同名预设「{trimmed}」，请换个名称。</p>
      )}
    </div>
  );
}
