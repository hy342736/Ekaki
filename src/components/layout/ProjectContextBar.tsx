import { useRef, useState } from 'react';
import { readCreationFile, type CreationFile } from '@/lib/creationFiles';
import { WorkflowGuide } from './WorkflowGuide';
import * as Popover from '@radix-ui/react-popover';
import { ChevronDown, FileUp, Loader2, MessageSquarePlus, Network, RefreshCw, FolderOpen } from 'lucide-react';
import type { WorkflowTopology } from '@/types/studio';

export interface ProjectContextBarProps {
  canDistillSession: boolean;
  sessionDistilled: boolean;
  carriedFromTitle?: string;
  topology: WorkflowTopology | null;
  topologyLoading?: boolean;
  comfyConnected: boolean;
  onInspectLiveWorkflow: () => void;
  onOpenFile: (data: CreationFile) => void;
  onInspectWorkflowFile: (name: string, json: string) => Promise<WorkflowTopology | null>;
  onOutputPath: () => void;
  onCarryOverNewSession: () => void;
  onOverlayChange?: (open: boolean) => void;
}

const FORMAT_LABEL: Record<WorkflowTopology['format'], string> = {
  api: 'API 工作流',
  ui: '界面工作流',
  png_api: 'PNG 内嵌 API 工作流',
  png_ui: 'PNG 内嵌界面工作流',
};

const sectionTitle = 'text-[11px] font-semibold text-ink-secondary';
const actionButton = 'flex h-7 items-center gap-1 rounded-control px-2 text-[11.5px] text-ink-secondary hover:bg-surface-subtle hover:text-primary-text';

function TopologySection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-t border-border-subtle/70 pt-2">
      <div className={sectionTitle}>{title}</div>
      <div className="mt-1">{children}</div>
    </div>
  );
}

export function ProjectContextBar({
  canDistillSession,
  sessionDistilled,
  carriedFromTitle,
  topology: selectedTopology,
  topologyLoading,
  comfyConnected,
  onInspectLiveWorkflow,
  onInspectWorkflowFile,
  onOpenFile,
  onOutputPath,
  onCarryOverNewSession,
  onOverlayChange,
}: ProjectContextBarProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [topologyOpen, setTopologyOpen] = useState(false);
  const previewRequest = useRef(0);
  const [dragOver, setDragOver] = useState(false);
  const [preview, setPreview] = useState<{ id: number; data: WorkflowTopology; source: CreationFile } | null>(null);
  const [fileError, setFileError] = useState('');
  const topology = preview?.data ?? selectedTopology;

  const handleTopologyOpenChange = (open: boolean) => {
    setTopologyOpen(open);
    setFileError('');
    if (!open) {
      previewRequest.current++;
      setPreview(null);
    }
    onOverlayChange?.(open);
  };

  function openSource(data: CreationFile) {
    handleTopologyOpenChange(false);
    onOpenFile(data);
  }

  async function inspectFile(file: File | undefined) {
    if (!file) return;
    const request = ++previewRequest.current;
    setFileError('');
    setPreview(null);
    try {
      const source = await readCreationFile(file);
      if (request !== previewRequest.current) return;
      if (source.recipe || source.card || !source.workflowJson) return openSource(source);
      const data = await onInspectWorkflowFile(file.name, source.workflowJson);
      if (request === previewRequest.current && data) {
        const format = source.image ? (data.format === 'ui' ? 'png_ui' : 'png_api') : data.format;
        setPreview({ id: request, data: { ...data, format }, source });
      }
    } catch (failure) {
      if (request === previewRequest.current) setFileError(String(failure));
    }
  }

  return (
    <div className="flex-none border-b border-border-subtle/55 bg-app/75 px-3 py-1.5 @min-[700px]:px-7">
      <input
        ref={fileInput}
        type="file"
        accept=".json,application/json,image/png,.png"
        hidden
        onChange={(event) => {
          inspectFile(event.target.files?.[0]);
          event.target.value = '';
        }}
      />

      <div className="flex min-w-0 items-center gap-1">
        <Popover.Root open={topologyOpen} onOpenChange={handleTopologyOpenChange}>
          <Popover.Trigger asChild>
            <button
              type="button"
              title={selectedTopology ? `${selectedTopology.title} · ${selectedTopology.nodeCount} 节点` : '工作流透视'}
              aria-label="工作流透视"
              className={`flex h-7 min-w-0 items-center gap-1.5 rounded-control border px-2 text-[11.5px] transition-colors ${selectedTopology ? 'border-primary/25 bg-primary-soft/85 text-primary-text shadow-turn-user' : 'border-border-subtle/75 bg-surface/90 text-ink-secondary hover:border-border-strong hover:bg-surface hover:text-ink'}`}
            >
              {topologyLoading
                ? <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                : <Network className="size-3.5 shrink-0" aria-hidden="true" />}
              <span className="max-w-56 truncate font-medium">
                {selectedTopology ? `${selectedTopology.title} · ${selectedTopology.nodeCount} 节点` : '工作流透视'}
              </span>
              <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              side="bottom"
              align="start"
              sideOffset={8}
              collisionPadding={10}
              aria-label="工作流透视"
              onDragOver={(event) => { event.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragOver(false);
                inspectFile(event.dataTransfer.files?.[0]);
              }}
              className={`z-50 max-h-[min(42rem,var(--radix-popover-content-available-height))] w-[min(30rem,calc(100vw-20px))] space-y-2 overflow-y-auto rounded-card border bg-surface p-3 shadow-float ${dragOver ? 'border-primary' : 'border-border-subtle'}`}
            >
              {topologyLoading ? <p role="status" className="text-xs text-ink-secondary">正在读取工作流…</p> : topology ? (
                <>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-chip bg-primary-soft px-1.5 py-0.5 text-[10px] font-semibold text-primary-text">{FORMAT_LABEL[topology.format]}</span>
                    <span className="min-w-0 break-all text-[12px] font-semibold text-ink">{preview ? '预览 · ' : ''}{topology.title}</span>
                    <span className="font-mono text-[10.5px] text-ink-muted">{topology.nodeCount} 节点</span>
                  </div>

                  <WorkflowGuide key={preview ? 'file:' + preview.id : 'selected:' + topology.title} topology={topology} />
                  <details className="space-y-2 border-t border-border-subtle pt-2">
                    <summary className="cursor-pointer text-xs font-medium text-ink-secondary">全图参数与提示词</summary>
                  {topology.baseModels.length > 0 && (
                    <TopologySection title="底模">
                      <ul className="space-y-0.5">
                        {topology.baseModels.map((model) => (
                          <li key={`${model.nodeId}-${model.filename}`} className="flex min-w-0 items-baseline gap-1.5 text-[11.5px]">
                            <span className="shrink-0 text-ink-muted">{model.kind}</span>
                            <span className="truncate font-mono text-ink">{model.filename}</span>
                          </li>
                        ))}
                      </ul>
                    </TopologySection>
                  )}

                  {topology.encodersAndVaes.length > 0 && (
                    <TopologySection title="编码器与 VAE">
                      <ul className="space-y-0.5">
                        {topology.encodersAndVaes.map((slot) => (
                          <li key={`${slot.kind}-${slot.filename}`} className="flex min-w-0 items-baseline gap-1.5 text-[11.5px]">
                            <span className="shrink-0 text-ink-muted">{slot.kind}</span>
                            <span className="truncate font-mono text-ink">{slot.filename}</span>
                          </li>
                        ))}
                      </ul>
                    </TopologySection>
                  )}

                  {topology.stages.length > 0 && <TopologySection title="采样节点">
                    <ol className="space-y-1.5">
                      {topology.stages.map((stage) => (
                        <li key={`${stage.nodeId}-${stage.stageIndex}`}>
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="shrink-0 font-mono text-[10.5px] text-ink-muted">#{stage.nodeId}</span>
                            <span className="truncate text-[11.5px] font-medium text-ink">{stage.title || stage.classType}</span>
                            {stage.isRefinementOrHires && (
                              <span className="shrink-0 hidden rounded-chip bg-keep-soft px-1 @min-[720px]:inline py-0.5 text-[10px] font-semibold text-keep-text">可能用于精修</span>
                            )}
                          </div>
                          {stage.baseModel && <p className="mt-0.5 break-all font-mono text-[10.5px] text-ink">{stage.baseModel}</p>}
                          <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 font-mono text-[10.5px] text-ink-secondary">
                            {stage.sampler && <span>{stage.sampler}</span>}
                            {stage.scheduler && <span>{stage.scheduler}</span>}
                            {stage.steps !== undefined && <span>steps {stage.steps}</span>}
                            {stage.cfg !== undefined && <span>cfg {stage.cfg}</span>}
                            {stage.denoise !== undefined && <span>denoise {stage.denoise}</span>}
                            {stage.width !== undefined && stage.height !== undefined && <span>{stage.width}×{stage.height}</span>}
                          </div>
                        </li>
                      ))}
                    </ol>
                  </TopologySection>}

                  {topology.loras.length > 0 && (
                    <TopologySection title="图中 LoRA">
                      <ul className="space-y-0.5">
                        {topology.loras.map((lora) => (
                          <li key={`${lora.nodeId}-${lora.filename}`} className="flex min-w-0 items-baseline gap-1.5 text-[11.5px]">
                            <span className="truncate font-mono text-ink">{lora.filename}</span>
                            <span className="shrink-0 font-mono text-[10.5px] text-ink-muted">
                              模型 {lora.modelWeight}{lora.clipWeight !== undefined ? ` · CLIP ${lora.clipWeight}` : ''}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </TopologySection>
                  )}

                  {topology.promptSlots.length > 0 && (
                    <TopologySection title="提示词槽位">
                      <ul className="space-y-1">
                        {topology.promptSlots.map((slot) => (
                          <li key={`${slot.nodeId}-${slot.role}`}>
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="shrink-0 rounded-chip bg-surface-subtle px-1 py-0.5 text-[10px] font-semibold text-ink-secondary">
                                {slot.role === 'positive' ? '正向' : slot.role === 'negative' ? '负面' : '文本'}
                              </span>
                              <span className="truncate text-[11.5px] text-ink">{slot.title}</span>
                            </div>
                            {slot.preview && <p className="mt-0.5 line-clamp-2 text-[10.5px] text-ink-muted">{slot.preview}</p>}
                          </li>
                        ))}
                      </ul>
                    </TopologySection>
                  )}

                  {topology.capabilities.length > 0 && (
                    <TopologySection title="检测到的节点特征">
                      <div className="flex flex-wrap gap-1">
                        {topology.capabilities.map((capability) => (
                          <span key={capability} className="rounded-chip bg-iris-soft px-1.5 py-0.5 text-[10px] font-semibold text-iris-text">{capability}</span>
                        ))}
                      </div>
                    </TopologySection>
                  )}
                  </details>
                </>
              ) : (
                <p className="text-[12px] text-ink-secondary">
                  可预览当前工作流、最近运行记录或本地文件。
                </p>
              )}

              {fileError && <p role="alert" className="text-xs text-danger-text">{fileError}</p>}
              {preview && <button type="button" className="rounded-control bg-primary px-3 py-1.5 text-xs font-semibold text-ink-on-dark"
                onClick={() => openSource({ file: preview.source.file, workflowJson: preview.source.workflowJson })}>导入工作流并体检</button>}
              <div className="flex flex-wrap items-center gap-1 border-t border-border-subtle/70 pt-2">
                <button type="button" onClick={() => { previewRequest.current++; setPreview(null); onInspectLiveWorkflow(); }} className={actionButton}>
                  <RefreshCw className="size-3.5 shrink-0" aria-hidden="true" />
                  刷新选中工作流
                </button>
                <button type="button" onClick={() => fileInput.current?.click()} className={actionButton} title="选择或把 .json / .png 工作流文件拖入此处解析">
                  <FileUp className="size-3.5 shrink-0" aria-hidden="true" />
                  打开文件预览
                </button>
                <span className="ml-auto inline-flex items-center gap-1.5 text-[10.5px] text-ink-secondary">
                  <span aria-hidden="true" className={`size-1.5 rounded-full ${comfyConnected ? 'bg-keep' : 'bg-ink-muted'}`} />
                  ComfyUI {comfyConnected ? '在线' : '未连接'}
                </span>
              </div>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>

        <button type="button" className={actionButton} onClick={onOutputPath} aria-label="复制输出目录" title="复制项目输出目录">
          <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden @min-[640px]:inline">输出目录</span>
        </button>

        {carriedFromTitle && (
          <span
            title={`承接自「${carriedFromTitle}」`}
            className="hidden h-7 max-w-40 items-center truncate rounded-chip bg-surface-subtle px-2 text-[11px] font-medium text-ink-secondary @min-[540px]:inline-flex"
          >
            承接自「{carriedFromTitle}」
          </span>
        )}

        <button
          type="button"
          onClick={onCarryOverNewSession}
          disabled={!canDistillSession}
          aria-label="沉淀并开新对话"
          title={
            !canDistillSession
              ? '当前对话暂无可沉淀的聊天或成图内容'
              : sessionDistilled
                ? '该对话已沉淀；点击可重新提炼并开启延续创作的新对话'
                : '提炼当前对话的工作流、配方和保留图参考，开启延续创作的新对话'
          }
          className="ml-auto flex h-7 shrink-0 items-center gap-1.5 rounded-control border border-border-subtle/75 bg-surface/90 px-2.5 text-[11.5px] font-semibold text-primary-text transition-colors hover:border-primary/40 hover:bg-primary-soft disabled:cursor-not-allowed disabled:border-transparent disabled:bg-transparent disabled:opacity-45 disabled:hover:bg-transparent"
        >
          <MessageSquarePlus className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden @min-[420px]:inline">沉淀并开新对话</span>
          {sessionDistilled && (
            <span className="hidden rounded-chip bg-keep-soft px-1 @min-[720px]:inline py-0.5 text-[10px] font-semibold text-keep-text">已沉淀</span>
          )}
        </button>
      </div>
    </div>
  );
}
