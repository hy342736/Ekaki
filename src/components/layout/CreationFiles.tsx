import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import type { ReferenceCardDraft } from '@/components/views/cards/CharacterCardsView';
import { readCreationFile, type CreationFile } from '@/lib/creationFiles';
import { saveCardFromImage } from '@/lib/tauri-ipc';
import { studioCard } from '@/stores/comfyWorkflowResolver';
import { useStudioStore } from '@/stores/studioStore';
import type { PortableCard } from '@/types/studio';

export type WorkflowFile = { name: string; json: string };

export function useCreationFiles(projectId: string | undefined, editCard: (draft: ReferenceCardDraft) => void) {
  const [cardKind, setCardKind] = useState<PortableCard['type']>('style');
  const [opened, setOpened] = useState<CreationFile>();
  const [workflow, setWorkflow] = useState<WorkflowFile>();
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const { getState } = useStudioStore;

  function openWorkflow(name: string, json: string) {
    setWorkflow({ name, json });
    setOpened(undefined);
    getState().setNavSection('profiles');
  }

  function showFile(data: CreationFile) {
    if (!data.image && !data.recipe && data.workflowJson) {
      openWorkflow(data.file.name, data.workflowJson);
      return;
    }
    setName(data.file.name.replace(/\.json$/i, ''));
    setError('');
    setOpened(data);
  }

  async function openFile(file: File) {
    try {
      showFile(await readCreationFile(file));
    } catch (failure) {
      getState().showToast(String(failure), 'warn');
    }
  }

  async function importCard(file: File, card: PortableCard, copy: boolean) {
    setSaving(true);
    try {
      const incoming = copy ? { ...card, id: crypto.randomUUID(), name: card.name + ' · 副本' } : card;
      const saved = studioCard(await saveCardFromImage(incoming, new Uint8Array(await file.arrayBuffer())));
      useStudioStore.setState(state => ({
        characters: [saved, ...state.characters.filter(item => item.id !== saved.id)],
      }));
      setCardKind(saved.kind);
      setOpened(undefined);
      getState().showToast('已导入「' + saved.name + '」', 'keep');
    } catch (failure) {
      setError(String(failure));
    } finally {
      setSaving(false);
    }
  }

  const { card, existingName, recipe, workflowJson } = opened ?? {};
  const dialog = opened && (
    <Dialog open onOpenChange={open => { if (!open && !saving) setOpened(undefined); }}>
      <DialogContent data-creation-dialog aria-describedby={undefined} className="max-h-[85vh] overflow-y-auto">
        <DialogTitle className="break-all pr-7">{card?.name ?? opened.file.name}</DialogTitle>
        {recipe && <>
          <div className="space-y-1 text-sm text-ink-secondary">
            <p>{recipe.profileLabel}
              {recipe.width > 0 && recipe.height > 0 && <> · {recipe.width} × {recipe.height}</>}
              {recipe.steps > 0 && <> · {recipe.steps} 步</>}
            </p>
            <p className="line-clamp-3 break-words">{recipe.positive}</p>
            <p className="font-mono text-xs">Seed {recipe.seed}</p>
          </div>
          <label className="grid gap-1.5 text-sm">配方预设名称
            <input className="rounded-control border border-border-strong px-3 py-2" value={name} onChange={e => setName(e.target.value)} />
          </label>
          <Button variant="primary" disabled={!name.trim() || !projectId} onClick={() => {
            if (!projectId) return;
            getState().addRecipePreset(projectId, recipe, name);
            setOpened(undefined);
            getState().setNavSection('workspace');
            getState().setSessionTab('trace');
          }}>另存为项目预设</Button>
        </>}
        {card && <>
          <div className="space-y-1 break-words text-sm text-ink-secondary">
            <p>{card.type === 'style' ? '画风卡' : '角色卡'} · {card.trigger_word}</p>
            <p>{card.appearance_tags.join(', ')}</p>
            {card.loras.map((l, i) => <p key={i}>{l.filename} × {l.default_weight}</p>)}
          </div>
          {existingName && <p className="text-sm text-warn-text">本机已有同一张卡「{existingName}」。替换会覆盖本地修改。</p>}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" disabled={saving} onClick={() => void importCard(opened.file, card, !!existingName)}>
              {existingName ? '保留两份' : '导入卡片'}
            </Button>
            {existingName && <Button disabled={saving} onClick={() => void importCard(opened.file, card, false)}>替换本地卡片</Button>}
          </div>
        </>}
        {workflowJson && <Button variant={recipe || card ? 'secondary' : 'primary'} disabled={saving}
          onClick={() => openWorkflow(opened.file.name, workflowJson)}>导入工作流并体检</Button>}
        {opened.image && <div className="flex flex-wrap gap-2 border-t border-border-subtle pt-3">
          <Button disabled={saving} onClick={() => {
            getState().setNavSection('workspace');
            getState().setSessionTab('chat');
            getState().addDraftAttachment(opened.file);
            setOpened(undefined);
          }}>作为参考图</Button>
          <Button disabled={saving} onClick={() => {
            editCard({ file: opened.file, kind: cardKind, name: opened.file.name.replace(/\.[^.]+$/, ''), prompt: '', loras: [] });
            setOpened(undefined);
          }}>用图片新建卡片</Button>
        </div>}
        {error && <p role="alert" className="text-sm text-danger-text">{error}</p>}
        <Button variant="ghost" disabled={saving} onClick={() => setOpened(undefined)}>取消</Button>
      </DialogContent>
    </Dialog>
  );
  return { cardKind, setCardKind, openFile, showFile, openWorkflow, workflow, setWorkflow, dialog };
}
