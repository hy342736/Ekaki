import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronRight, Copy, Download, ImageIcon, ThumbsUp } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { openCivitaiResource, readCivitaiPreview, type CivitaiResource, type CivitaiResourceFile } from '@/lib/tauri-ipc';
import { useStudioStore } from '@/stores/studioStore';

const count = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });

function ResourcePreview({ url, detail = false, name }: { url?: string; detail?: boolean; name: string }) {
  const frame = useRef<HTMLSpanElement>(null);
  const [preview, setPreview] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!url || !frame.current) return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void readCivitaiPreview(url, detail).then(
        ({ data, mime_type }) => { if (active) setPreview(`data:${mime_type};base64,${data}`); },
        () => { if (active) setUnavailable(true); },
      );
    }, { rootMargin: '180px' });
    observer.observe(frame.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [url, detail]);

  return (
    <span ref={frame} className="grid aspect-[4/5] w-full min-w-0 place-items-center overflow-hidden bg-surface-subtle">
      {preview && !unavailable ? (
        <img src={preview} alt={`${name} 的示例图`} onError={() => setUnavailable(true)}
          className={`size-full min-h-0 min-w-0 ${detail ? 'object-contain' : 'object-cover'}`} />
      ) : (
        <span className="grid justify-items-center gap-2 px-3 text-center text-[12px] text-ink-muted">
          <ImageIcon className="size-6" aria-hidden="true" />
          {unavailable ? '示例图暂不可用' : url ? '加载示例图' : '暂无公开示例图'}
        </span>
      )}
    </span>
  );
}

function authorText(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  template.content.querySelectorAll('p, br, li, h1, h2, h3, h4').forEach((block) => block.after('\n'));
  return template.content.textContent?.trim().replace(/\n{3,}/g, '\n\n') ?? '';
}

function fileSize(kb: number) {
  return kb >= 1024 * 1024 ? `${(kb / (1024 * 1024)).toFixed(2)} GB` : `${(kb / 1024).toFixed(1)} MB`;
}

function defaultFile(files: CivitaiResourceFile[]) {
  return files.find((candidate) => candidate.primary) ?? files[0];
}

function fileMeta(file: CivitaiResourceFile) {
  return [file.format, file.precision, file.size_kb != null ? fileSize(file.size_kb) : null].filter(Boolean).join(' · ');
}

function ResourceStats({ downloads, likes }: Pick<CivitaiResource, 'downloads' | 'likes'>) {
  return (
    <div className="flex flex-wrap items-center gap-2.5 text-[11.5px] text-ink-secondary">
      {downloads != null && <span className="inline-flex items-center gap-1" title={`下载 ${downloads} 次`}><Download className="size-3.5" aria-hidden="true" /><span className="sr-only">下载</span>{count.format(downloads)}</span>}
      {likes != null && <span className="inline-flex items-center gap-1" title={`点赞 ${likes} 次`}><ThumbsUp className="size-3.5" aria-hidden="true" /><span className="sr-only">点赞</span>{count.format(likes)}</span>}
    </div>
  );
}

function ResourceDetails({ item }: { item: CivitaiResource }) {
  const [version, setVersion] = useState(item.versions[0]);
  const [imageIndex, setImageIndex] = useState(0);
  const [fileId, setFileId] = useState<number>();
  const preview = version.preview_urls[imageIndex];
  const description = authorText(item.description);
  const versionNotes = authorText(version.description);
  const file = version.files.find((candidate) => candidate.id === fileId) ?? defaultFile(version.files);
  const metadata = file ? fileMeta(file) : '';

  return (
    <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-4xl overflow-y-auto p-4 sm:p-6">
      <header className="min-w-0 border-b border-border-subtle pb-3 pr-8">
        <DialogTitle className="break-words font-serif text-[21px]">{item.name}</DialogTitle>
        <DialogDescription className="mt-1 break-words">{[item.creator && `@${item.creator}`, version.base_model].filter(Boolean).join(' · ')}</DialogDescription>
      </header>
      <div className="grid min-w-0 gap-4 sm:grid-cols-[minmax(0,3fr)_minmax(0,4fr)] sm:gap-6">
        <div className="min-w-0">
          <div className="overflow-hidden rounded-control border border-border-subtle">
            <ResourcePreview key={preview ?? 'none'} url={preview} detail name={item.name} />
          </div>
          {version.preview_urls.length > 1 && (
            <div className="mt-2 flex flex-wrap justify-center gap-2" aria-label="切换示例图">
              {version.preview_urls.map((url, index) => (
                <button key={url} type="button" aria-label={`示例图 ${index + 1}`} aria-pressed={index === imageIndex}
                  onClick={() => setImageIndex(index)}
                  className="size-7 rounded-control border border-border-strong bg-surface text-[12px] text-ink-secondary hover:text-primary-text aria-pressed:border-primary aria-pressed:bg-surface-subtle aria-pressed:text-primary-text">
                  {index + 1}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="min-w-0 space-y-4">
          {item.versions.length > 1 ? (
            <label className="grid min-w-0 gap-1 text-[12px] font-semibold text-ink-secondary">
              版本
              <select value={version.id} onChange={(event) => {
                const next = item.versions.find((candidate) => candidate.id === Number(event.target.value));
                if (next) { setVersion(next); setImageIndex(0); setFileId(undefined); }
              }} className="h-9 min-w-0 rounded-control border border-border-strong bg-surface px-2 text-[13px] text-ink">
                {item.versions.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name} · {candidate.base_model}</option>)}
              </select>
            </label>
          ) : <p className="break-words text-[13px] font-semibold text-ink">{version.name}</p>}
          {version.published_at && (
            <p className="text-[12px] text-ink-secondary">{version.published_at.slice(0, 10)}</p>
          )}
          {file ? (
            <section className="min-w-0 space-y-1.5">
              {version.files.length > 1 && (
                <label className="grid min-w-0 gap-1 text-[12px] font-semibold text-ink-secondary">
                  文件档位
                  <select value={file.id} onChange={(event) => setFileId(Number(event.target.value))} className="h-9 min-w-0 rounded-control border border-border-strong bg-surface px-2 text-[13px] text-ink">
                    {version.files.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.size_kb != null ? `${fileSize(candidate.size_kb)} · ` : ''}{candidate.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <p className="break-all font-mono text-[12px] text-ink-secondary">{file.name}</p>
              {metadata && <p className="text-[12px] text-ink-secondary">{metadata}</p>}
            </section>
          ) : (
            <p className="text-[12px] text-ink-muted">该版本暂无公开文件</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {file && <ResourceLink modelId={item.id} versionId={version.id} fileId={file.id} />}
            <ResourceLink modelId={item.id} versionId={version.id} />
          </div>
          {(item.downloads != null || item.likes != null) && <ResourceStats downloads={item.downloads} likes={item.likes} />}
          {item.tags.length > 0 && (
            <ul aria-label="标签" className="flex flex-wrap gap-1.5">
              {item.tags.map((tag) => <li key={tag} className="max-w-full break-words rounded-chip bg-surface-subtle px-2 py-0.5 text-[11.5px] text-ink-secondary">{tag}</li>)}
            </ul>
          )}
          {version.trigger_words.length > 0 && (
            <section className="min-w-0 border-t border-border-subtle pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[13px] font-semibold text-ink">触发词</h3>
                <button type="button" onClick={() => {
                  void navigator.clipboard.writeText(version.trigger_words.join(', ')).then(
                    () => useStudioStore.getState().showToast('已复制触发词', 'keep'),
                    () => useStudioStore.getState().showToast('复制触发词失败', 'warn'),
                  );
                }} className="inline-flex items-center gap-1 rounded-control px-2 py-1 text-[12px] font-semibold text-primary-text hover:bg-surface-subtle">
                  <Copy className="size-3.5" aria-hidden="true" /> 复制触发词
                </button>
              </div>
              <p className="mt-1 break-words font-mono text-[12px] text-ink-secondary">{version.trigger_words.join(', ')}</p>
            </section>
          )}
          {version.prompt_examples.length > 0 && (
            <details className="min-w-0 border-t border-border-subtle pt-3">
              <summary className="cursor-pointer text-[13px] font-semibold text-ink">作者提示词示例</summary>
              <p className="mt-1 whitespace-pre-wrap break-words text-[12px] text-ink-secondary">{version.prompt_examples.join('\n')}</p>
            </details>
          )}
          {(description || versionNotes) && (
            <section className="min-w-0 border-t border-border-subtle pt-3">
              <h3 className="text-[13px] font-semibold text-ink">作者说明</h3>
              <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-secondary">{description || versionNotes}</p>
              {description && versionNotes && description !== versionNotes && (
                <>
                  <h4 className="mt-3 text-[12px] font-semibold text-ink">此版本</h4>
                  <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-secondary">{versionNotes}</p>
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </DialogContent>
  );
}

function ResourceLink({ modelId, versionId, fileId }: { modelId: number; versionId: number; fileId?: number }) {
  return (
    <button type="button" onClick={() => {
      void openCivitaiResource(modelId, versionId, fileId).catch((error: unknown) => useStudioStore.getState().showToast(String(error), 'warn'));
    }} className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-control border border-border-strong bg-surface px-2.5 text-[12px] font-semibold text-primary-text hover:border-primary hover:bg-surface-subtle">
      {fileId != null ? <><Download className="size-3.5" aria-hidden="true" /> 在浏览器下载所选文件</>
        : <>打开 Civitai 版本页 <ArrowUpRight className="size-3.5" aria-hidden="true" /></>}
    </button>
  );
}

export function CivitaiResourceCard({ item }: { item: CivitaiResource }) {
  const version = item.versions[0];
  const cover = version.preview_urls[0];
  const [open, setOpen] = useState(false);

  return (
    <li className="flex min-w-0 flex-col overflow-hidden rounded-card border border-border-subtle bg-surface hover:border-border-strong">
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <button type="button" aria-label={`查看 ${item.name} 详情`} className="block min-w-0 flex-1 text-left hover:bg-surface-subtle/60 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset">
            <ResourcePreview key={cover ?? 'none'} url={cover} name={item.name} />
            <span className="flex min-w-0 items-start gap-2 px-3 pt-3">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[14px] font-semibold text-ink" title={item.name}>{item.name}</span>
                <span className="mt-1 block truncate text-[12px] text-ink-secondary">{[item.creator && `@${item.creator}`, version.name].filter(Boolean).join(' · ')}</span>
              </span>
              <ChevronRight className="mt-0.5 size-4 shrink-0 text-primary-text" aria-hidden="true" />
            </span>
            <span className="mx-3 my-2 inline-block max-w-[calc(100%-1.5rem)] truncate rounded-chip bg-surface-subtle px-2 py-0.5 text-[11.5px] font-medium text-ink-secondary">{version.base_model}</span>
          </button>
        </DialogTrigger>
        {open && <ResourceDetails item={item} />}
      </Dialog>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5 border-t border-border-subtle px-3 py-2">
        <ResourceStats downloads={item.downloads} likes={item.likes} />
        <button type="button" aria-label={`查看 ${item.name} 的文件并下载`} aria-haspopup="dialog" onClick={() => setOpen(true)}
          className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-control border border-border-strong bg-surface px-2.5 text-[12px] font-semibold text-primary-text hover:border-primary hover:bg-surface-subtle">
          <Download className="size-3.5" aria-hidden="true" /> 下载{version.files.length > 0 ? ` · ${version.files.length} 个文件` : ''}
        </button>
      </div>
    </li>
  );
}
