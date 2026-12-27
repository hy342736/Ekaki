import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { aspectLabel, fiveStarVisualCandidates, planFiveStarLearningBatches, selectVisualProfileSamples, visualProfileCandidates } from '@/lib/aestheticMemory';
import { analyzeVisualTaste } from '@/lib/studioAgent';
import { getLlmSettings, type LlmSettings } from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { useStudioStore } from '@/stores/studioStore';
import type { ShotItem } from '@/types/studio';

const MAX_SAMPLES = 8;

function formatUpdatedAt(iso?: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function VisualProfile() {
  const saved = useStudioStore((s) => s.visualProfile);
  const updatedAt = useStudioStore((s) => s.visualProfileUpdatedAt);
  const savedRatedCount = useStudioStore((s) => s.visualProfileRatedCount ?? 0);
  const shots = useStudioStore((s) => s.shots);
  const [mode, setMode] = useState<'pick' | 'edit'>();

  const candidateCount = visualProfileCandidates(shots).length;
  const fiveStarCount = fiveStarVisualCandidates(shots).length;
  const newRatedDelta = Math.max(0, candidateCount - savedRatedCount);
  const showSuggestBanner = saved ? newRatedDelta >= 5 : candidateCount >= 3;
  const updatedLabel = formatUpdatedAt(updatedAt);

  return (
    <section aria-label="视觉审美档案" className="space-y-2.5 rounded-control border border-border-subtle/70 bg-canvas/70 p-3.5 text-xs text-ink-secondary">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto flex min-w-0 flex-wrap items-baseline gap-2">
          <h4 className="font-semibold text-ink">视觉审美档案</h4>
          {fiveStarCount > 0 && (
            <span className="font-mono text-[11px] text-primary-text tabular-nums">
              5 星标杆 {fiveStarCount} 张
            </span>
          )}
          {updatedLabel && (
            <span className="font-mono text-[11px] text-ink-muted tabular-nums">
              更新于 {updatedLabel}
            </span>
          )}
        </div>
        {saved && (
          <Button size="sm" variant="ghost" onClick={() => setMode('edit')}>
            编辑档案
          </Button>
        )}
        <Button size="sm" variant="soft" onClick={() => setMode('pick')}>
          {saved ? '增量更新档案' : '从评分图分析'}
        </Button>
      </div>

      {showSuggestBanner && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-primary/35 bg-primary-soft px-3 py-2 text-[12px] text-primary-text">
          <span className="flex min-w-0 items-center gap-1.5 font-medium">
            <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
            <span>
              {saved
                ? `新增 ${newRatedDelta} 张有效评分图，可结合正反样本增量更新审美档案。`
                : `已有 ${candidateCount} 张有效评分图，推荐通过正反样本对比建立审美档案。`}
            </span>
          </span>
          <Button size="sm" variant="primary" onClick={() => setMode('pick')}>
            {saved ? '一键更新' : '一键学习'}
          </Button>
        </div>
      )}

      <p className="whitespace-pre-wrap break-words leading-5">
        {saved || '通过高分正例与低分反例的实际画面对比，归纳你真正喜欢的画风、构图、光影与避坑点。日常打分不会自动发送图片。'}
      </p>
      {mode && <ProfileDialog saved={saved} picking={mode === 'pick'} close={() => setMode(undefined)} />}
    </section>
  );
}

function ProfileDialog({ saved, picking, close }: { saved?: string; picking: boolean; close: () => void }) {
  const shots = useStudioStore((s) => s.shots);
  const [draft, setDraft] = useState(picking ? undefined : saved);
  const [selected, setSelected] = useState<string[]>([]);
  const [analysisMode, setAnalysisMode] = useState<'merge' | 'replace'>(saved ? 'merge' : 'replace');
  const [route, setRoute] = useState<LlmSettings>();
  const [error, setError] = useState('');
  const [running, setRunning] = useState<AbortController>();
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number; coveredFiveStars: number; totalFiveStars: number }>();
  const candidates = visualProfileCandidates(shots);
  const fiveStarCandidates = fiveStarVisualCandidates(shots);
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
      const result = await analyzeVisualTaste(model, samples, controller.signal, {
        existingProfile: saved,
        mode: saved ? analysisMode : 'replace',
      });
      if (!controller.signal.aborted) setDraft(result);
    } catch (failure) {
      if (!controller.signal.aborted) setError('分析失败，请检查原图和模型的看图能力。' + String(failure));
    } finally {
      setRunning(undefined);
    }
  }

  async function analyzeAllFiveStars(model: LlmSettings) {
    const batches = planFiveStarLearningBatches(shots, 6);
    if (!batches.length) return;
    const controller = new AbortController();
    setRunning(controller);
    setError('');
    const totalFiveStars = fiveStarCandidates.length;
    let currentProfile = saved && analysisMode === 'merge' ? saved : undefined;
    let coveredFiveStars = 0;
    try {
      for (let i = 0; i < batches.length; i += 1) {
        controller.signal.throwIfAborted();
        const batch = batches[i];
        setBatchProgress({
          current: i + 1,
          total: batches.length,
          coveredFiveStars,
          totalFiveStars,
        });
        currentProfile = await analyzeVisualTaste(model, batch, controller.signal, {
          existingProfile: currentProfile,
          mode: currentProfile ? 'merge' : 'replace',
          batchInfo: { current: i + 1, total: batches.length, totalFiveStars },
        });
        coveredFiveStars += batch.filter((shot) => shot.rating === 5).length;
      }
      if (!controller.signal.aborted && currentProfile) {
        setDraft(currentProfile);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError('分批分析失败，请检查原图和模型的看图能力。' + String(failure));
      }
    } finally {
      setBatchProgress(undefined);
      setRunning(undefined);
    }
  }

  function save(text: string) {
    const trimmed = text.trim();
    useStudioStore.setState(
      trimmed
        ? {
            visualProfile: trimmed,
            visualProfileUpdatedAt: new Date().toISOString(),
            visualProfileRatedCount: candidates.length,
          }
        : {
            visualProfile: undefined,
            visualProfileUpdatedAt: undefined,
            visualProfileRatedCount: undefined,
          },
    );
    close();
  }

  const positiveCount = chosen.filter((shot) => (shot.rating ?? 0) >= 4).length;
  const negativeCount = chosen.length - positiveCount;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="max-h-[88vh] max-w-2xl overflow-y-auto">
        <DialogTitle>{draft === undefined ? '选择评分图（正反对比）' : '审阅视觉审美档案'}</DialogTitle>
        {draft === undefined ? (
          <>
            <DialogDescription>
              {candidates.length
                ? `选择 1–${MAX_SAMPLES} 张（推荐包含高分正例与低分反例）。确认后仅将所选图片的缩略图、星级、画幅与风格参考发给` +
                  (route ? ' ' + route.name + ' · ' + route.config.model : '当前对话模型') + '。'
                : '暂无可分析的本机成图。请给成图打 4–5 星（正例），或给 1–2 星并标注画风/构图/光影/色彩/质感问题（反例）。'}
            </DialogDescription>

            {candidates.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border-subtle bg-canvas px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  {fiveStarCandidates.length > 0 && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!route || !!running}
                      onClick={() => route && void analyzeAllFiveStars(route)}
                    >
                      <Sparkles className="size-3.5" aria-hidden="true" />
                      <span>学习全部 5★ 图（{fiveStarCandidates.length} 张）</span>
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="soft"
                    disabled={!!running}
                    onClick={() => setSelected(selectVisualProfileSamples(shots, MAX_SAMPLES).map((shot) => shot.id))}
                  >
                    <Sparkles className="size-3.5" aria-hidden="true" />
                    <span>智能选样（正反对比）</span>
                  </Button>
                  {chosen.length > 0 && (
                    <span className="font-mono text-[11px] text-ink-secondary tabular-nums">
                      已选正例 {positiveCount} · 反例 {negativeCount}
                    </span>
                  )}
                </div>

                {saved && (
                  <div role="radiogroup" aria-label="档案更新方式" className="inline-flex rounded-chip border border-border-subtle bg-surface p-0.5">
                    {([
                      { id: 'merge', label: '增量更新档案' },
                      { id: 'replace', label: '重新生成' },
                    ] as const).map((option) => {
                      const active = analysisMode === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={!!running}
                          onClick={() => setAnalysisMode(option.id)}
                          className={cn(
                            'rounded-[4px] px-2 py-0.5 text-[11px] font-medium transition-colors',
                            active ? 'bg-primary-soft text-primary-text' : 'text-ink-secondary hover:text-ink',
                          )}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {batchProgress && (
              <div role="status" className="rounded-control border border-primary/35 bg-primary-soft px-3 py-2 text-[12px] text-primary-text tabular-nums">
                正在分批学习全部 5★ 作品：第 {batchProgress.current}/{batchProgress.total} 批（已完成 {batchProgress.coveredFiveStars}/{batchProgress.totalFiveStars} 张 5 星标杆）…
              </div>
            )}

            <div className="grid max-h-[45vh] grid-cols-3 gap-2 overflow-y-auto sm:grid-cols-4">
              {candidates.map((shot) => {
                const checked = selected.includes(shot.id);
                const isFiveStar = shot.rating === 5;
                const isPositive = (shot.rating ?? 0) >= 4;
                const aspect = aspectLabel(shot.width, shot.height);
                return (
                  <button
                    key={shot.id}
                    type="button"
                    aria-pressed={checked}
                    aria-label={shot.title + ' · ' + shot.rating + ' 星'}
                    disabled={!!running || (!checked && chosen.length >= MAX_SAMPLES)}
                    className="relative overflow-hidden rounded-control border-2 border-transparent bg-surface-subtle text-left aria-pressed:border-primary disabled:opacity-60"
                    onClick={() => setSelected(checked ? selected.filter((id) => id !== shot.id) : [...selected, shot.id])}
                  >
                    <span className="absolute top-1.5 left-1.5 z-10 rounded-chip bg-surface shadow-subtle">
                      <span
                        className={cn(
                          'block rounded-chip border px-1.5 py-0.5 text-[10px] font-semibold',
                          isFiveStar
                            ? 'border-primary/50 bg-primary-soft text-primary-text'
                            : isPositive
                              ? 'border-keep/50 bg-keep-soft text-keep-text'
                              : 'border-danger/50 bg-danger-soft text-danger-text',
                        )}
                      >
                        {isFiveStar ? '5★ 标杆' : isPositive ? '4★ 正例' : '反例'}
                      </span>
                    </span>
                    <img loading="lazy" className="aspect-square w-full object-contain" src={shot.imageUrl} alt="" />
                    <span className="block bg-surface px-1.5 py-1 text-[11px] text-ink">
                      <span className="flex items-center justify-between gap-1 font-mono tabular-nums">
                        <span>{checked && '✓ '}{shot.rating} 星</span>
                        <span className="text-[10px] text-ink-muted">{aspect}</span>
                      </span>
                      <span className="block truncate text-ink-secondary">
                        {(shot.likedAs ?? shot.issues)?.join('、') || (isPositive ? '未指定维度' : '')}
                      </span>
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
          </>
        ) : (
          <>
            <DialogDescription>保存后用于后续创作，直到你编辑或清空。调整图库评分不会改写这份档案。</DialogDescription>
            {picking && saved && (
              <div className="space-y-1 text-xs leading-5 text-ink-secondary">
                <p className="font-medium">原档案</p>
                <p className="whitespace-pre-wrap break-words">{saved}</p>
              </div>
            )}
            <Textarea aria-label="审美档案内容" value={draft} rows={10} onChange={(event) => setDraft(event.target.value)} />
            <DialogFooter>
              {!picking && (
                <Button variant="ghost" className="mr-auto text-danger-text" onClick={() => setDraft('')}>
                  清空内容
                </Button>
              )}
              <Button variant="ghost" onClick={close}>取消</Button>
              <Button variant="primary" disabled={picking && !draft.trim()} onClick={() => save(draft)}>
                {!draft.trim() && !picking ? '确认清空' : picking && saved ? '替换原档案' : '保存档案'}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
