import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  openCivitaiResource, searchCivitaiResources, type CivitaiResourceKind,
} from '@/lib/tauri-ipc';

interface FileMatch {
  modelId: number;
  versionId: number;
  fileId: number;
  name: string;
  version: string;
  baseModel: string;
  sizeKb: number | null;
}

export function MissingModelSearch({ filename, kind }: { filename: string; kind: CivitaiResourceKind }) {
  const [query, setQuery] = useState(filename.replace(/\.[^.]+$/, ''));
  const [matches, setMatches] = useState<FileMatch[]>();
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function search(cursor: string | null = null) {
    if (!query.trim() || loading) return;
    setLoading(true);
    setError('');
    setMatches(undefined);
    try {
      const page = await searchCivitaiResources(query.trim(), kind, '', 'relevant', cursor, 12);
      setNextCursor(page.next_cursor);
      const files = page.items.flatMap(model => model.versions.flatMap(version => version.files
        .filter(file => /\.safetensors$/i.test(file.name))
        .map(file => ({
          modelId: model.id, versionId: version.id, fileId: file.id, name: file.name,
          version: model.name + ' · ' + version.name, baseModel: version.base_model, sizeKb: file.size_kb,
        }))));
      const sameName = files.filter(file => file.name.toLowerCase() === filename.toLowerCase());
      setMatches(sameName.length ? sameName : files.slice(0, 5));
    } catch (failure) {
      setError(String(failure));
    } finally {
      setLoading(false);
    }
  }

  return (
    <details className="space-y-2 text-[12px] text-ink-secondary">
      <summary className="cursor-pointer text-primary-text">在 Civitai 查找</summary>
      <div className="flex items-center gap-2">
        <input aria-label="Civitai 搜索词" value={query} disabled={loading}
          className="min-w-0 flex-1 rounded-control border border-border-subtle bg-surface px-2 py-1 text-ink"
          onChange={event => { setQuery(event.target.value); setMatches(undefined); setNextCursor(null); setError(''); }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              if (!event.nativeEvent.isComposing) void search();
            }
          }} />
        <Button type="button" variant="secondary" size="sm" disabled={loading || !query.trim()} onClick={() => void search()}>
          {loading ? '搜索中…' : '搜索 Civitai'}
        </Button>
      </div>
      {error && <p role="alert" className="text-danger-text">{error}</p>}
      {matches?.length === 0 && (nextCursor
        ? <Button type="button" variant="ghost" size="sm" onClick={() => void search(nextCursor)}>本页无匹配文件，继续查找</Button>
        : <p role="status">未找到 safetensors 文件，试试模型名称或作者名。</p>)}
      {!!matches?.length && <>
        <p>{matches[0].name.toLowerCase() === filename.toLowerCase() ? '找到同名文件，下载前请核对版本。' : '未找到同名文件，以下为相关结果。'}</p>
        {matches.map(file => (
          <div key={file.fileId} className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-1.5">
            <div className="min-w-0 flex-1 break-all">
              <p className="font-mono text-ink">{file.name}</p>
              {file.version} · {file.baseModel}{file.sizeKb != null && ` · ${(file.sizeKb / 1024).toFixed(1)} MB`}
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={() => void openCivitaiResource(file.modelId, file.versionId).catch(e => setError(String(e)))}>查看版本</Button>
            <Button type="button" variant="soft" size="sm" onClick={() => void openCivitaiResource(file.modelId, file.versionId, file.fileId).catch(e => setError(String(e)))}>浏览器下载</Button>
          </div>
        ))}
        <p>下载到 ComfyUI 的 <code>models/{kind === 'LORA' ? 'loras' : 'checkpoints'}</code> 后，刷新模型列表并重新体检。</p>
      </>}
    </details>
  );
}
