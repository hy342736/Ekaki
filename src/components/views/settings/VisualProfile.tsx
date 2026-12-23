import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { isLoopbackEndpoint } from '@/lib/comfyOutput';
import { analyzeVisualTaste } from '@/lib/studioAgent';
import { getLlmSettings, type LlmSettings } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';
import type { ShotItem } from '@/types/studio';

export function VisualProfile() {
  const saved = useStudioStore((s) => s.visualProfile);
  const [mode, setMode] = useState<'pick' | 'edit'>();
  return (
    <section aria-label="视觉审美档案" className="space-y-2 border-t border-border-subtle pt-3 text-xs text-ink-secondary">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="mr-auto font-medium text-ink">视觉审美档案</h4>
        {saved && <Button size="sm" variant="ghost" onClick={() => setMode('edit')}>编辑档案</Button>}
        <Button size="sm" variant="soft" onClick={() => setMode('pick')}>从评分图分析</Button>
      </div>
      <p className="whitespace-pre-wrap break-words leading-5">{saved || '手动选图，让 AI 从实际画面归纳偏好。日常评分不会发送图片。'}</p>
      {mode && <ProfileDialog saved={saved} picking={mode === 'pick'} close={() => setMode(undefined)} />}
    </section>
  );
}

function ProfileDialog({ saved, picking, close }: { saved?: string; picking: boolean; close: () => void }) {
  const shots = useStudioStore((s) => s.shots);
  const [draft, setDraft] = useState(picking ? undefined : saved);
  const [selected, setSelected] = useState<string[]>([]);
  const [route, setRoute] = useState<LlmSettings>();
  const [error, setError] = useState('');
  const [running, setRunning] = useState<AbortController>();
  const candidates = shots.filter((shot) => {
    if (!shot.rating || shot.rating === 3 || shot.status === 'generating' || shot.status === 'dropped' || shot.recipe?.refinement) return false;
    if (!shot.output || shot.output.source || !/\.png$/i.test(shot.output.filename) ||
        !shot.comfyEndpoint || !isLoopbackEndpoint(shot.comfyEndpoint)) return false;
    return shot.rating >= 4
      ? !shot.likedAs?.length || shot.likedAs.some((x) => x !== '角色')
      : shot.issues?.some((x) => x !== '局部瑕疵');
  });
  const chosen = candidates.filter((shot) => selected.includes(shot.id));

  useEffect(() => {
    if (!picking) return;
    void getLlmSettings().then((model) => {
      if (model) setRoute(model);
      else setError('请在「对话 API」中选择支持看图的模型。');
    }, (failure) => setError(String(failure)));
  }, [picking]);
  useEffect(() => () => running?.abort(), [running]);

  async function analyze(model: LlmSettings, samples: ShotItem[]) {
    const controller = new AbortController();
    setRunning(controller);
    setError('');
    try {
      const result = await analyzeVisualTaste(model, samples, controller.signal);
      if (!controller.signal.aborted) setDraft(result);
    } catch (failure) {
      if (!controller.signal.aborted) setError('分析失败，请检查原图和模型的看图能力。' + String(failure));
    } finally {
      setRunning(undefined);
    }
  }

  function save(text: string) {
    useStudioStore.setState({ visualProfile: text.trim() || undefined });
    close();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="max-h-[88vh] max-w-xl overflow-y-auto">
        <DialogTitle>{draft === undefined ? '选择评分图' : '审阅视觉审美档案'}</DialogTitle>
        {draft === undefined ? <>
          <DialogDescription>
            {candidates.length ? '选择 1–4 张。确认后仅将所选图片的缩略图、星级和评价标签发送给' +
              (route ? ' ' + route.name + ' · ' + route.config.model : '当前对话模型') + '。'
              : '暂无可分析的本机 PNG 成图。请给原图打四五星，或给一二星图标注不满意的画风、构图、光影、色彩或质感。'}
          </DialogDescription>
          <div className="grid max-h-[45vh] grid-cols-3 gap-2 overflow-y-auto sm:grid-cols-4">
            {candidates.map((shot) => {
              const checked = selected.includes(shot.id);
              return (
                <button key={shot.id} type="button" aria-pressed={checked} aria-label={shot.title + ' · ' + shot.rating + ' 星'}
                  disabled={!!running || (!checked && chosen.length >= 4)}
                  className="relative overflow-hidden rounded-control border-2 border-transparent bg-surface-subtle aria-pressed:border-primary disabled:opacity-60"
                  onClick={() => setSelected(checked ? selected.filter((id) => id !== shot.id) : [...selected, shot.id])}>
                  <img loading="lazy" className="aspect-square w-full object-contain" src={shot.imageUrl} alt="" />
                  <span className="block bg-surface py-1 text-xs text-ink">
                    {checked && '✓ '}{shot.rating} 星
                    <span className="block text-ink-secondary">{(shot.likedAs ?? shot.issues)?.join('、')}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {error && <p role="alert" className="break-words text-xs text-danger-text">{error}</p>}
          <DialogFooter>
            <Button variant="ghost" onClick={close}>{running ? '停止分析' : '取消'}</Button>
            <Button variant="primary" disabled={!route || !chosen.length || !!running} onClick={() => route && void analyze(route, chosen)}>
              {running ? '分析中…' : '确认发送并分析（' + chosen.length + '）'}
            </Button>
          </DialogFooter>
        </> : <>
          <DialogDescription>保存后用于后续创作，直到你编辑或清空。调整图库评分不会改写这份档案。</DialogDescription>
          {picking && saved && <div className="space-y-1 text-xs leading-5 text-ink-secondary">
            <p className="font-medium">原档案</p>
            <p className="whitespace-pre-wrap break-words">{saved}</p>
          </div>}
          <Textarea aria-label="审美档案内容" value={draft} rows={7} onChange={(event) => setDraft(event.target.value)} />
          <DialogFooter>
            {!picking && <Button variant="ghost" className="mr-auto text-danger-text" onClick={() => setDraft('')}>清空内容</Button>}
            <Button variant="ghost" onClick={close}>取消</Button>
            <Button variant="primary" disabled={picking && !draft.trim()} onClick={() => save(draft)}>
              {!draft.trim() && !picking ? '确认清空' : picking && saved ? '替换原档案' : '保存档案'}
            </Button>
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>
  );
}
