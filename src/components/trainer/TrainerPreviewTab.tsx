import { Cpu } from 'lucide-react';
import {
  MarineAmbientPixels,
  MarineCornerHalftone,
} from '@/components/comfy/MarinePixelBackdrop';

export function TrainerPreviewTab() {
  return (
    <section
      aria-label="本机 LoRA 炼丹工坊"
      className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden bg-surface px-8 py-6 text-center"
    >
      <MarineAmbientPixels variant="forge" />
      <MarineCornerHalftone />

      <div className="relative z-10 flex max-w-md flex-col items-center gap-3 rounded-[20px] border border-border-subtle/65 bg-surface/95 px-8 py-7 shadow-card">
        <div className="grid size-12 place-items-center rounded-card border border-primary/25 bg-primary-soft text-primary">
          <Cpu className="size-5" aria-hidden="true" />
        </div>
        <span className="rounded-full bg-primary-soft px-3 py-0.5 text-[11px] font-semibold text-primary-text">
          v0.3 规划中
        </span>
        <h1 className="font-serif text-[22px] font-bold tracking-tight text-ink">
          本机 LoRA 炼丹工坊
        </h1>
        <p className="text-[13.5px] leading-relaxed text-ink-secondary">
          待 v0.3 接入 NVML 真实显存读取与 Kohya sd-scripts / ai-toolkit 后开放：导入素材 → VLM 差异化打标 → 训练前显存红黄绿灯预测 → 自动释放 ComfyUI 显存并开跑。
        </p>
      </div>
    </section>
  );
}
