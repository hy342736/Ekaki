import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Upload } from 'lucide-react';
import type { ImageContent } from '@earendil-works/pi-ai';
import { encodeReferenceImage } from '@/lib/imageEncoding';
import { LoraCivitaiNameLookup } from '@/components/layout/LoraCivitaiNameLookup';
import { combinedTasteShots } from '@/lib/aestheticMemory';
import { ratedLoraMixes, retainedLoraRuns } from '@/lib/loraEvidence';
import { getLlmSettings, lookupLoraCivitai, readLoraReference, readShotReference, saveLoraProfile, storeLoraReference, type LoraEntry, type LoraProfile } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

const field = 'min-h-8 w-full min-w-0 rounded-control border border-border-subtle bg-canvas px-2 py-1 text-[12px] text-ink';
const label = 'grid gap-1 text-[12px] font-medium text-ink-secondary';
const sources = [
  ['civitai', 'Civitai（C 站）'],
  ['self_trained', '自己训练'],
  ['cloud_drive', '网盘'],
  ['other', '其他'],
] as const;
const draftFields = [
  ['aliases', '角色别名'],
  ['effect', '效果'],
  ['model_notes', '适配模型与说明'],
  ['trigger_words', '触发词'],
  ['source_detail', '来源链接'],
] as const;
type ProfileDraft = Partial<Pick<LoraProfile, typeof draftFields[number][0]>> & { weight?: number };

function readAuthorText(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content.textContent?.trim().slice(0, 6000) ?? '';
}

export function LoraProfileEditor({ entry, endpoint, modelId, compatibility, onBack, onSaved }: {
  entry: LoraEntry;
  endpoint: string;
  modelId: string;
  compatibility: string;
  onBack: () => void;
  onSaved: (profile: LoraProfile) => void;
}) {
  const [profile, setProfile] = useState(entry.profile);
  const [weight, setWeight] = useState(String(profile.recommended_weights[modelId] ?? ''));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [lookupPending, setLookupPending] = useState(false);
  const [nameLookupOpen, setNameLookupOpen] = useState(false);
  const [examplesFromAuthor, setExamplesFromAuthor] = useState<string[]>([]);
  const [drafting, setDrafting] = useState(false);
  const [useImage, setUseImage] = useState(true);
  const [draft, setDraft] = useState<{ values: ProfileDraft; sources: string[] }>();
  const [localReference, setLocalReference] = useState<{ file: File; url: string }>();
  const [storedReference, setStoredReference] = useState('');
  const referenceInput = useRef<HTMLInputElement>(null);
  const effectId = useId();
  const installPath = useStudioStore((state) => state.comfyInstallPath);
  const detectedEffect = entry.detected_effect.trim();
  const detectedTriggerWords = entry.detected_trigger_words.trim();
  const fillable = (!!detectedEffect && !profile.effect.trim()) || (!!detectedTriggerWords && !profile.trigger_words.trim());
  const shots = useStudioStore((state) => state.shots);
  const tasteMemories = useStudioStore((state) => state.tasteMemories);
  const evidenceShots = useMemo(() => combinedTasteShots(shots, tasteMemories), [shots, tasteMemories]);
  const rated = useMemo(() => ratedLoraMixes(evidenceShots, endpoint, modelId)
    .filter((mix) => mix.filenames.includes(entry.filename)), [evidenceShots, endpoint, modelId, entry.filename]);
  const keptRuns = useMemo(() => retainedLoraRuns(evidenceShots, endpoint, modelId).get(entry.filename) ?? [],
    [evidenceShots, endpoint, modelId, entry.filename]);
  const examples = shots.filter((shot) => shot.output && shot.comfyEndpoint === endpoint && (
    shot.recipe?.loras?.some((lora) => lora.enabled && lora.filename === entry.filename)
    || (shot.recipe?.loraName === entry.filename && shot.recipe.loraWeight > 0)
  ));
  const preview = examples.find((shot) => shot.id === profile.reference_shot_id);
  useEffect(() => () => {
    if (localReference) URL.revokeObjectURL(localReference.url);
  }, [localReference]);
  useEffect(() => {
    if (!profile.reference_image_id) { setStoredReference(''); return; }
    let current = true;
    let url = '';
    void readLoraReference(profile.reference_image_id).then((bytes) => {
      if (!current) return;
      url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      setStoredReference(url);
    }, (failure: unknown) => {
      if (current) setError(String(failure));
    });
    return () => { current = false; if (url) URL.revokeObjectURL(url); };
  }, [profile.reference_image_id]);

  async function lookup() {
    setLookupPending(true);
    setError('');
    try {
      const found = await lookupLoraCivitai(installPath, entry.filename);
      setExamplesFromAuthor(found.prompt_examples);
      const effect = readAuthorText(found.effect).slice(0, 1200);
      setProfile((current) => ({
        ...current,
        model_notes: current.model_notes || found.base_model,
        effect: current.effect || effect,
        trigger_words: current.trigger_words || detectedTriggerWords || found.trigger_words,
        source: current.source ?? 'civitai',
        source_detail: current.source_detail || found.url,
      }));
    } catch (failure) {
      setError(String(failure));
    } finally {
      setLookupPending(false);
    }
  }

  async function save() {
    const recommended_weights = { ...profile.recommended_weights };
    if (weight === '') delete recommended_weights[modelId];
    else recommended_weights[modelId] = Number(weight);
    setSaving(true);
    setError('');
    try {
      const saved = { ...profile, source_name: (profile.source_name ?? '').trim(), recommended_weights };
      if (localReference) {
        const { dataBase64 } = await encodeReferenceImage(localReference.file, 640, true);
        saved.reference_image_id = await storeLoraReference(Array.from(atob(dataBase64), (value) => value.charCodeAt(0)));
        saved.reference_shot_id = null;
      }
      await saveLoraProfile(endpoint, entry.filename, saved);
      setProfile(saved);
      setLocalReference(undefined);
      onSaved(saved);
      setSaving(false);
    } catch (error) {
      setError(`保存档案失败：${String(error)}`);
      setSaving(false);
    }
  }

  async function research() {
    setDrafting(true);
    setError('');
    setDraft(undefined);
    try {
      const route = await getLlmSettings();
      if (!route) throw new Error('请先在「设置 → 对话 API」中配置对话模型。');
      const imageId = profile.reference_image_id;
      const shotOutput = preview?.output;
      const { found, issue } = await lookupLoraCivitai(installPath, entry.filename, true, useImage && !localReference && !imageId && !shotOutput).then(
        (found) => ({ found, issue: '' }),
        (failure: unknown) => ({ found: undefined, issue: String(failure) }),
      );
      let images: ImageContent[] = [];
      let imageSource: string | undefined;
      if (useImage) {
        let file = localReference?.file;
        if (!file && imageId) {
          file = new File([await readLoraReference(imageId)], 'reference.png', { type: 'image/png' });
        } else if (!file && shotOutput) {
          const bytes = await readShotReference({ endpoint, filename: shotOutput.filename, subfolder: shotOutput.subfolder });
          file = new File([bytes], shotOutput.filename, { type: 'image/png' });
        }
        if (file) {
          const { dataBase64, mimeType } = await encodeReferenceImage(file, 640);
          images = [{ type: 'image', data: dataBase64, mimeType }];
          imageSource = localReference || imageId ? '用户上传的参考图' : '用户选择的本机成图';
        } else if (found?.samples?.length) {
          images = found.samples.slice(0, 3).map((item) => ({ type: 'image', data: item.data, mimeType: item.mime_type }));
          imageSource = images.length > 1
            ? `Civitai 作者发布的 ${images.length} 张示例图`
            : 'Civitai 作者发布的示例图';
        } else if (found?.sample) {
          images = [{ type: 'image', data: found.sample.data, mimeType: found.sample.mime_type }];
          imageSource = 'Civitai 作者发布的示例图';
        }
      }
      if (found) setExamplesFromAuthor(found.prompt_examples);
      const author = found && {
        title: found.title, baseModel: found.base_model, triggerWords: found.trigger_words,
        promptExamples: found.prompt_examples,
        versionDescription: readAuthorText(found.effect), modelDescription: readAuthorText(found.model_effect),
      };
      const triggerWords = detectedTriggerWords || found?.trigger_words;
      const { draftLoraProfile } = await import('@/lib/studioAgent');
      const result = await draftLoraProfile(route, {
        filename: entry.filename, currentModelId: modelId, category: entry.category,
        fileMetadata: { effect: detectedEffect, triggerWords: detectedTriggerWords, baseModel: entry.declared_base_model },
        author, keptRuns, imageSource, currentEffect: profile.effect,
      }, images);
      const quote = result.author_weight?.quote.trim();
      const verifiedAuthorWeight = !entry.reason && quote && result.author_weight &&
        [author?.versionDescription, author?.modelDescription].some((description) => description?.includes(quote)) &&
        quote.match(/\d+(?:\.\d+)?/g)?.some((value) => Number(value) === result.author_weight?.value)
        ? result.author_weight.value : undefined;
      const observed = keptRuns.find((run) => !run.paired_with.length)?.weight;
      setDraft({
        values: {
          aliases: result.aliases?.trim() || undefined,
          effect: result.effect?.trim() || undefined,
          model_notes: result.model_notes?.trim() || found?.base_model || entry.declared_base_model || undefined,
          trigger_words: triggerWords || undefined,
          weight: verifiedAuthorWeight ?? observed,
          source_detail: found?.url || undefined,
        },
        sources: [
          ...(found ? ['Civitai 哈希匹配 · ' + found.title, ...found.notes] : [issue]),
          ...(imageSource ? [`看图 · ${imageSource}`] : []),
          ...(keptRuns.length ? [`同底模保留图 · ${keptRuns.map((run) => `${run.weight}${run.paired_with.length ? '（叠加）' : ''}`).join('、')}`] : []),
          verifiedAuthorWeight !== undefined ? `作者权重原文 · ${quote}` :
            observed !== undefined ? '权重取自本机保留的单 LoRA 成图。' : '暂无可确认的推荐权重。',
          ...(!triggerWords ? ['没有识别出明确的触发词。'] : []),
        ],
      });
    } catch (failure) {
      setError(`整理失败：${String(failure)}${useImage ? '。若模型不支持视觉输入，可取消结合参考图后重试。' : ''}`);
    } finally {
      setDrafting(false);
    }
  }

  const changes = draftFields.flatMap(([key, name]) => {
    if (key === 'trigger_words' && profile.trigger_words.trim()) return [];
    const value = draft?.values[key];
    return value && value !== profile[key] ? [{ key, name, value }] : [];
  });
  const suggestedWeight = draft?.values.weight;
  const weightChanged = suggestedWeight !== undefined && (weight === '' || suggestedWeight !== Number(weight));

  return (
    <form
      aria-label="LoRA 档案"
      onSubmit={(event) => { event.preventDefault(); void save(); }}
      className="flex min-w-0 flex-col p-3"
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-border-subtle pb-2">
        <button type="button" aria-label="返回 LoRA 清单" onClick={onBack} autoFocus disabled={saving} className="grid size-7 shrink-0 place-items-center rounded-control text-ink-secondary hover:bg-app">
          <ArrowLeft className="size-4" aria-hidden="true" />
        </button>
        <div className="min-w-0">
          <h3 className="text-[12px] font-semibold text-ink">LoRA 档案</h3>
          <p title={entry.filename} className="truncate font-mono text-[11px] text-ink-secondary">{entry.filename}</p>
        </div>
      </div>
      <div className="min-w-0 px-1 py-2">
        <fieldset disabled={saving} className="grid min-w-0 gap-2.5">
          <div className="break-words border-b border-border-subtle pb-2 text-[12px] text-ink-secondary">
            <p title={modelId}>{modelId.slice(modelId.indexOf('::') + 2)} · {compatibility}</p>
            {entry.declared_base_model && <p className="mt-1">文件声明 · {entry.declared_base_model}</p>}
          </div>
          {rated.length > 0 && (
            <section aria-label="组合评分" className="grid gap-1 border-b border-border-subtle pb-2 text-xs">
              <h4 className="font-semibold text-ink">同底模组合评分</h4>
              {rated.slice(0, 5).map((mix) => (
                <div key={mix.key} className="flex items-baseline justify-between gap-2 text-ink-secondary">
                  <span className="break-all">{mix.filenames.filter((name) => name !== entry.filename).join('、') || '单独使用'}
                    {mix.second && <span className="block">二采 · {mix.second.model.split('::')[1]} · {mix.second.filenames.join('、') || '无 LoRA'}</span>}
                  </span>
                  <span className="shrink-0 font-mono tabular-nums">{mix.average.toFixed(1)} 分 · {mix.count} 张</span>
                </div>
              ))}
            </section>
          )}
          {keptRuns.length > 0 && (
            <section aria-label="同底模保留图" className="grid gap-1 border-b border-border-subtle pb-2 text-xs">
              <h4 className="font-semibold text-ink">同底模保留图</h4>
              {keptRuns.map((run) => {
                const shot = shots.find((item) => item.id === run.shot_id);
                return (
                  <div key={run.shot_id} className="flex items-center gap-2 text-ink-secondary">
                    {shot?.imageUrl && <img src={shot.imageUrl} alt={shot.title} className="size-10 shrink-0 rounded-chip object-cover" />}
                    <div className="min-w-0">
                      <p className="break-all">× {run.weight}{run.clip_weight !== undefined && ` · CLIP ${run.clip_weight}`}
                        {run.paired_with.length ? ` · 叠加 ${run.paired_with.join('、')}` : ' · 单独使用'}</p>
                      {!!run.liked_as?.length && <p className="text-keep-text">喜欢{run.liked_as.join('、')}</p>}
                    </div>
                    <button className="ml-auto shrink-0 text-primary-text hover:underline" type="button"
                      onClick={() => setWeight(String(run.weight))}>采用权重</button>
                  </div>
                );
              })}
            </section>
          )}
          <label className={label}>
            适配模型与说明
            <input className={field} value={profile.model_notes} onChange={(event) => setProfile({ ...profile, model_notes: event.target.value })} />
          </label>
          {(detectedEffect || detectedTriggerWords) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-ink-muted">本地识别结果只填入空字段，手填内容优先保留。</p>
              <button
                type="button"
                disabled={!fillable}
                title={fillable ? undefined : '效果与触发词已有内容，保留手填'}
                onClick={() => setProfile((current) => ({
                  ...current,
                  effect: current.effect.trim() ? current.effect : detectedEffect || current.effect,
                  trigger_words: current.trigger_words.trim() ? current.trigger_words : detectedTriggerWords || current.trigger_words,
                }))}
                className="shrink-0 rounded-control border border-border-strong bg-surface px-2 py-1 text-[11.5px] font-medium text-ink-secondary hover:border-primary hover:text-primary-text disabled:opacity-50"
              >
                填入本地识别结果
              </button>
            </div>
          )}
          <label className={label}>
            角色别名
            <input className={field} value={profile.aliases ?? ''} placeholder="中文名、英文名，用逗号分开" onChange={(event) => setProfile({ ...profile, aliases: event.target.value })} />
          </label>
          <div className={label}>
            <label htmlFor={effectId}>效果</label>
            <textarea id={effectId} className={field} rows={2} value={profile.effect} placeholder={entry.detected_effect ? '文件元数据 · ' + entry.detected_effect : undefined} onChange={(event) => setProfile({ ...profile, effect: event.target.value })} />
          </div>
          <label className={label}>
            触发词
            <input className={field} value={profile.trigger_words} placeholder={entry.detected_trigger_words ? '文件元数据 · ' + entry.detected_trigger_words : undefined} onChange={(event) => setProfile({ ...profile, trigger_words: event.target.value })} />
          </label>
          {detectedTriggerWords && profile.trigger_words.trim() && detectedTriggerWords !== profile.trigger_words.trim() && (
            <button type="button" className="justify-self-start break-all text-left text-[12px] text-primary-text hover:underline"
              onClick={() => setProfile({ ...profile, trigger_words: detectedTriggerWords })}>
              采用文件触发词 · {detectedTriggerWords}
            </button>
          )}
          {examplesFromAuthor.length > 0 && (
            <details className="text-[12px] text-ink-secondary">
              <summary className="cursor-pointer">作者提示词示例</summary>
              <p className="mt-1 whitespace-pre-wrap break-words">{examplesFromAuthor.join('\n')}</p>
            </details>
          )}
          <div className="grid grid-cols-2 gap-2">
            <label className={label}>
              当前底模推荐权重
              <input className={field} type="number" min={0} max={2} step="any" value={weight} onChange={(event) => setWeight(event.target.value)} />
            </label>
            <label className={label}>
              来源
              <select className={field} value={profile.source ?? ''} onChange={(event) => {
                const source = sources.find(([key]) => key === event.target.value);
                setProfile({ ...profile, source: source?.[0] ?? null });
              }}>
                <option value="">未填写</option>
                {sources.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </select>
            </label>
          </div>
          {profile.source === 'other' && (
            <label className={label}>
              自定义来源名称
              <input
                className={field}
                placeholder="例如：作者主页或整合包名称"
                value={profile.source_name ?? ''}
                onChange={(event) => setProfile({ ...profile, source_name: event.target.value })}
              />
            </label>
          )}
          <label className={label}>
            来源说明或链接
            <input className={field} placeholder="可直接填来源名称、说明或网址" value={profile.source_detail} onChange={(event) => setProfile({ ...profile, source_detail: event.target.value })} />
          </label>
          <div className="flex flex-wrap gap-3">
            <button type="button" disabled={lookupPending || drafting} onClick={() => void research()} className="text-[12px] font-semibold text-primary-text hover:underline disabled:opacity-50">
              {drafting ? '正在查询并整理…' : 'AI 搜集并整理'}
            </button>
            <button type="button" disabled={lookupPending || drafting} onClick={() => void lookup()} className="text-[12px] text-primary-text hover:underline disabled:opacity-50">
              {lookupPending ? '正在匹配…' : '仅从 Civitai 补全'}
            </button>
            <button
              type="button"
              aria-expanded={nameLookupOpen}
              aria-controls="lora-civitai-name-lookup"
              disabled={lookupPending || drafting}
              onClick={() => {
                if (!nameLookupOpen) setError('');
                setNameLookupOpen((open) => !open);
              }}
              className="text-[12px] text-primary-text hover:underline disabled:opacity-50"
            >
              按名称查找
            </button>
          </div>
          <label className="flex items-center gap-2 text-[11.5px] text-ink-secondary">
            <input type="checkbox" checked={useImage} disabled={drafting} onChange={(event) => setUseImage(event.target.checked)} />
            结合参考图（发送给对话模型）
          </label>
          {nameLookupOpen && (
            <LoraCivitaiNameLookup
              id="lora-civitai-name-lookup"
              filename={entry.filename}
              profile={profile}
              readAuthorText={readAuthorText}
              onApply={(patch) => setProfile((current) => ({ ...current, ...patch }))}
            />
          )}
          {draft && (
            <section aria-label="档案建议" className="grid gap-2 border-y border-border-subtle py-2 text-[12px]">
              <h4 className="font-semibold text-ink">档案建议</h4>
              <ul className="grid gap-0.5 text-ink-secondary">
                {draft.sources.filter(Boolean).map((source) => <li key={source} className="break-words">{source}</li>)}
              </ul>
              <dl className="grid gap-1">
                {changes.map(({ key, name, value }) => (
                  <div key={key} className="grid gap-0.5">
                    <dt className="font-medium text-ink">{name}</dt>
                    {profile[key] && <dd className="break-words text-ink-muted line-through">{profile[key]}</dd>}
                    <dd className="break-words text-ink-secondary">{value}</dd>
                  </div>
                ))}
                {weightChanged && <div><dt className="font-medium text-ink">当前底模权重</dt><dd>{weight ? `${weight} → ` : ''}{suggestedWeight}</dd></div>}
              </dl>
              {changes.length || weightChanged ? (
                <button type="button" onClick={() => {
                  const update = Object.fromEntries(changes.map(({ key, value }) => [key, value]));
                  setProfile((current) => ({ ...current, ...update, source: current.source ?? (draft.values.source_detail ? 'civitai' : null) }));
                  if (weightChanged) setWeight(String(suggestedWeight));
                  setDraft(undefined);
                }} className="justify-self-start rounded-control border border-border-strong bg-surface px-2 py-1 font-semibold text-primary-text hover:border-primary">
                  采用建议
                </button>
              ) : <p className="text-ink-secondary">没有可补充的字段。</p>}
            </section>
          )}
          <div className="grid justify-items-start gap-1">
            <input ref={referenceInput} type="file" accept="image/*" hidden onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) setLocalReference({ file, url: URL.createObjectURL(file) });
              event.currentTarget.value = '';
            }} />
            <button type="button" onClick={() => referenceInput.current?.click()} className="inline-flex items-center gap-1.5 rounded-control border border-border-strong bg-surface px-2 py-1 text-[11.5px] font-medium text-ink-secondary hover:border-primary hover:text-primary-text">
              <Upload className="size-3.5" aria-hidden="true" />
              上传参考图
            </button>
          </div>
          {(localReference || storedReference) && (
            <div className="flex items-end gap-2">
              <img src={localReference?.url || storedReference} alt="LoRA 上传参考图" className="max-h-28 max-w-full rounded-control object-contain" />
              <button type="button" onClick={() => {
                setLocalReference(undefined);
                setProfile((current) => ({ ...current, reference_image_id: null }));
              }} className="shrink-0 text-[11px] text-primary-text">移除参考图</button>
            </div>
          )}
          {(examples.length > 0 || profile.reference_shot_id) && (
            <div className="grid gap-1">
              <label className={label}>
                参考成图
                <select className={field} value={profile.reference_shot_id ?? ''} onChange={(event) => {
                  setLocalReference(undefined);
                  setProfile({ ...profile, reference_shot_id: event.target.value || null, reference_image_id: null });
                }}>
                  <option value="">未关联</option>
                  {profile.reference_shot_id && !preview && <option value={profile.reference_shot_id}>原成图已不可用</option>}
                  {examples.map((shot) => <option key={shot.id} value={shot.id}>{shot.title} · {shot.output?.filename}</option>)}
                </select>
              </label>
              {preview?.imageUrl && <img src={preview.imageUrl} alt="LoRA 参考成图" className="max-h-28 max-w-full justify-self-start rounded-control object-contain" />}
            </div>
          )}
        </fieldset>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle pt-2">
        {error && <p role="alert" className="flex-1 break-words text-[11px] text-danger-text">{error}</p>}
        <button type="submit" disabled={saving} className="shrink-0 rounded-control bg-primary-text px-3 py-1.5 text-[12px] font-semibold text-ink-on-dark disabled:opacity-60">{saving ? '保存中…' : '保存档案'}</button>
      </div>
    </form>
  );
}
