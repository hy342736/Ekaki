import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import {
  isTauriRuntime,
  listImageServices,
  saveImageService,
  type ImageApi,
  type ImageServiceSettings,
  type LlmRole,
} from '@/lib/tauri-ipc';
import { cn } from '@/lib/utils';
import { LlmProviderSettings } from './LlmProviderSettings';

const apiInputClass =
  'h-9 w-full rounded-control border border-border-subtle bg-canvas px-2.5 text-ink focus:border-primary focus:bg-surface focus:outline-none';

export function ApiSettingsSection({
  activeTab = 'llm',
}: {
  activeTab?: 'llm' | 'image-api';
}) {
  const [role, setRole] = useState<LlmRole>('planner');
  const showImageApi = activeTab === 'image-api';
  return (
    <section
      id={showImageApi ? 'settings-image-api' : 'settings-llm'}
      className="flex flex-col gap-4 pb-2"
    >
      <div className="flex flex-col gap-4 rounded-card border border-border-subtle/60 bg-surface p-5 shadow-none">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-8 shrink-0 place-items-center rounded-control bg-primary-soft/80 text-primary-text"
            >
              <Sparkles className="size-4" />
            </span>
            <div>
              <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">
                {showImageApi ? '图片 API' : '对话 API'}
              </h2>
              <p className="mt-0.5 text-[12px] text-ink-muted">
                {showImageApi
                  ? '配置兼容 OpenAI Images 的外部出图服务参数。'
                  : '为主对话与底模方言编译分别指派本地或云端模型，密钥保存在系统凭据管理器中。'}
              </p>
            </div>
          </div>

          {!showImageApi && (
            <div
              className="inline-flex rounded-control border border-border-subtle/80 bg-canvas/85 p-0.5"
              role="group"
              aria-label="模型用途"
            >
              <button
                type="button"
                aria-pressed={role === 'planner'}
                onClick={() => setRole('planner')}
                className="h-7 rounded-chip px-3 text-[12px] font-medium text-ink-secondary transition-colors hover:text-ink aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-primary-text aria-pressed:shadow-card"
              >
                对话策划
              </button>
              <button
                type="button"
                aria-pressed={role === 'compiler'}
                onClick={() => setRole('compiler')}
                className="h-7 rounded-chip px-3 text-[12px] font-medium text-ink-secondary transition-colors hover:text-ink aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-primary-text aria-pressed:shadow-card"
              >
                提示词编译
              </button>
            </div>
          )}
        </div>

        {showImageApi ? (
          <ImageApiSettings />
        ) : (
          <LlmProviderSettings key={role} role={role} />
        )}
      </div>
    </section>
  );
}

function ImageApiSettings() {
  const [services, setServices] = useState<ImageServiceSettings[]>([]);
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [api, setApi] = useState<ImageApi | null>('openai-images');
  const [apiKey, setApiKey] = useState('');
  const [savedKey, setSavedKey] = useState(false);
  const [busy, setBusy] = useState(isTauriRuntime);
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean }>();

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void listImageServices()
      .then(setServices, (error: unknown) => {
        setFeedback({ message: String(error), error: true });
      })
      .finally(() => setBusy(false));
  }, []);

  function editService(service?: ImageServiceSettings) {
    setId(service?.id ?? '');
    setName(service?.name ?? '');
    setBaseUrl(service?.base_url ?? '');
    setModel(service?.model ?? '');
    setApi(service ? service.api : 'openai-images');
    setSavedKey(service?.has_api_key ?? false);
    setApiKey('');
  }

  async function save() {
    setBusy(true);
    setFeedback(undefined);
    try {
      const saved = await saveImageService(
        id || null,
        name,
        baseUrl,
        model,
        apiKey || null,
        api,
      );
      setServices((entries) => [
        ...entries.filter((entry) => entry.id !== saved.id),
        saved,
      ]);
      editService(saved);
      setFeedback({ message: '图片供应商已保存' });
    } catch (error) {
      setFeedback({ message: String(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  const disabled = !isTauriRuntime() || busy;
  return (
    <>
      <p className="text-[12.5px] text-ink-secondary">
        配置后可在会话输入栏选择图片供应商。OpenAI 兼容接口使用{' '}
        <code>/images/generations</code>，需返回 PNG。
      </p>
      <label className="flex max-w-xs flex-col gap-1 text-[12.5px] text-ink-secondary">
        图片供应商
        <select
          className={apiInputClass}
          value={id}
          disabled={disabled}
          onChange={(event) => {
            setFeedback(undefined);
            editService(services.find((entry) => entry.id === event.target.value));
          }}
        >
          <option value="">新增供应商</option>
          {services.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}
            </option>
          ))}
        </select>
      </label>
      <div className="grid gap-3 text-[12.5px] text-ink-secondary sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          接口类型
          <select
            className={apiInputClass}
            value={api ?? ''}
            disabled={disabled}
            onChange={(event) =>
              setApi(
                event.target.value === 'openai-images' ? 'openai-images' : null,
              )
            }
          >
            <option value="">仅保存配置</option>
            <option value="openai-images">OpenAI 兼容图片</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          供应商名称
          <input
            className={apiInputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={disabled}
          />
        </label>
        <label className="flex flex-col gap-1">
          Base URL
          <input
            className={apiInputClass}
            value={baseUrl}
            onChange={(event) => {
              setBaseUrl(event.target.value);
              setSavedKey(false);
            }}
            disabled={disabled}
          />
        </label>
        <label className="flex flex-col gap-1">
          模型 ID
          <input
            className={apiInputClass}
            value={model}
            onChange={(event) => setModel(event.target.value)}
            disabled={disabled}
          />
        </label>
        <label className="flex flex-col gap-1">
          API Key
          <input
            className={apiInputClass}
            type="password"
            autoComplete="off"
            value={apiKey}
            placeholder={savedKey ? '已保存到 Windows 凭据管理器' : '选填'}
            onChange={(event) => setApiKey(event.target.value)}
            disabled={disabled}
          />
        </label>
      </div>
      <button
        type="button"
        onClick={() => void save()}
        disabled={
          disabled || !name.trim() || !baseUrl.trim() || (api !== null && !model.trim())
        }
        className="h-8 self-start rounded-control border border-primary/50 bg-primary-soft px-3.5 text-[12.5px] font-semibold text-primary-text disabled:opacity-50"
      >
        保存图片供应商
      </button>
      {feedback ? (
        <p
          role="status"
          className={cn(
            'text-[12.5px]',
            feedback.error ? 'text-danger' : 'text-keep',
          )}
        >
          {feedback.message}
        </p>
      ) : null}
    </>
  );
}
