import { useEffect, useRef, useState } from 'react';
import { getPixelPalette, type AmbientBackdropVariant } from '@/styles/pixelPalette';

export type { AmbientBackdropVariant };

function seededRandom(seedInit: number) {
  let seed = seedInit;
  return () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
}

interface AmbientPixel {
  x: number;
  y: number;
  vx: number;
  vy: number;
  link: number;
  fill: string;
  isWhite: boolean;
}

interface AmbientSpeedBar {
  x: number;
  y: number;
  len: number;
  h: number;
  fill: string;
  isWhite: boolean;
  speed: number;
  phase: number;
}

/**
 * Unified Ekaki sky-blue micro-pixel constellation backdrop for active chat, trace,
 * character cards, dialect profiles, settings, and trainer views.
 */
export function MarineAmbientPixels({
  variant = 'subtle',
}: {
  variant?: AmbientBackdropVariant;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [themeTick, setThemeTick] = useState(0);

  useEffect(() => {
    const onChange = () => setThemeTick((n) => n + 1);
    window.addEventListener('ekaki-theme-change', onChange);
    return () => window.removeEventListener('ekaki-theme-change', onChange);
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    const cv = canvasRef.current;
    if (!host || !cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const colors = getPixelPalette();
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const SLASH_ANGLE = -0.23;
    const LINK_RADIUS = 165;
    const MAX_LINKS = 5;

    const palette = colors.variantPalettes[variant];
    const baseOpacity = variant === 'subtle' ? 0.16 : 0.25;

    let W = 0;
    let H = 0;
    let dpr = 1;
    let rafId = 0;
    let lastTime = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let pointer: { x: number; y: number } | null = null;

    let pixels: AmbientPixel[] = [];
    let bars: AmbientSpeedBar[] = [];

    const pickColor = (r: () => number) => {
      const fill = palette[Math.floor(r() * palette.length)];
      return { fill, isWhite: fill === colors.white };
    };

    const build = () => {
      W = host.clientWidth;
      H = host.clientHeight;
      if (!W || !H) return;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      cv.width = W * dpr;
      cv.height = H * dpr;

      const seedOffset =
        variant === 'iris'
          ? 307
          : variant === 'forge'
            ? 613
            : variant === 'constellation'
              ? 911
              : 409;
      const rand = seededRandom(2026 + seedOffset);
      const rr = (a: number, b: number) => a + rand() * (b - a);

      const count = Math.max(24, Math.min(48, Math.round((W * H) / 22000)));
      pixels = Array.from({ length: count }, () => {
        const angle = rand() * Math.PI * 2;
        const speed = rr(0.1, 0.28);
        const { fill, isWhite } = pickColor(rand);
        return {
          x: rr(0, W),
          y: rr(0, H),
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          link: 0,
          fill,
          isWhite,
        };
      });

      const spanW = Math.hypot(W, H) * 0.85;
      bars = Array.from({ length: 10 }, (_, i) => {
        const side = i % 2 === 0 ? -1 : 1;
        const { fill, isWhite } = pickColor(rand);
        return {
          x: side * rr(W * 0.18, spanW * 0.46),
          y: rr(-68, 68),
          len: rr(22, 84),
          h: rand() > 0.6 ? 5 : 3,
          fill,
          isWhite,
          speed: rr(0.55, 1.15),
          phase: rr(0, Math.PI * 2),
        };
      });
    };

    const tick = (now: number) => {
      const dt = lastTime ? Math.min(2.4, (now - lastTime) / 16.7) : 1;
      lastTime = now;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      ctx.save();
      ctx.translate(W * 0.5, H * 0.42);
      ctx.rotate(SLASH_ANGLE);
      const spanW = Math.hypot(W, H) * 0.95;
      ctx.globalAlpha = 1;
      ctx.fillStyle = colors.variantBand[variant];
      ctx.fillRect(-spanW / 2, -62, spanW, 124);

      for (const bar of bars) {
        const drift = reducedMotion
          ? 0
          : Math.sin(now * 0.001 * bar.speed + bar.phase) * 12;
        const x0 = bar.x + drift - bar.len / 2;
        const y0 = bar.y - bar.h / 2;
        ctx.globalAlpha = bar.isWhite ? 0.65 : baseOpacity * 0.65;
        ctx.fillStyle = bar.fill;
        ctx.fillRect(x0, y0, bar.len, bar.h);
        ctx.fillRect(x0 + bar.len + 4, y0, Math.max(3, bar.h), bar.h);
      }
      ctx.restore();

      const nearest = new Set<number>();
      if (pointer) {
        pixels
          .map((q, i) => [Math.hypot(q.x - pointer!.x, q.y - pointer!.y), i] as const)
          .filter(([d]) => d < LINK_RADIUS)
          .sort((a, b) => a[0] - b[0])
          .slice(0, MAX_LINKS)
          .forEach(([, idx]) => nearest.add(idx));
      }

      ctx.lineWidth = 0.9;
      pixels.forEach((q, idx) => {
        if (!reducedMotion) {
          q.x += q.vx * dt;
          q.y += q.vy * dt;
          if (q.x < -12) q.x = W + 12;
          else if (q.x > W + 12) q.x = -12;
          if (q.y < -12) q.y = H + 12;
          else if (q.y > H + 12) q.y = -12;
        }
        q.link += ((nearest.has(idx) ? 1 : 0) - q.link) * 0.14 * dt;

        if (q.link > 0.02 && pointer) {
          const dist = Math.hypot(q.x - pointer.x, q.y - pointer.y);
          ctx.strokeStyle = colors.variantLink[variant];
          ctx.globalAlpha =
            q.link * (0.14 + 0.36 * Math.max(0, 1 - dist / LINK_RADIUS));
          ctx.beginPath();
          ctx.moveTo(q.x, q.y);
          ctx.lineTo(pointer.x, pointer.y);
          ctx.stroke();
        }

        const sz = 2.4 + 1.8 * q.link;
        ctx.fillStyle = q.fill;
        ctx.globalAlpha = q.isWhite ? 0.72 : baseOpacity + 0.4 * q.link;
        ctx.fillRect(q.x - sz / 2, q.y - sz / 2, sz, sz);
        if (q.isWhite) {
          ctx.strokeStyle = colors.variantPalettes[variant][1];
          ctx.globalAlpha = 0.35 + 0.35 * q.link;
          ctx.lineWidth = 0.8;
          ctx.strokeRect(q.x - sz / 2, q.y - sz / 2, sz, sz);
        }
      });

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const onPointer = (e: PointerEvent) => {
      const rect = cv.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      pointer =
        x < 0 || y < 0 || x > rect.width || y > rect.height ? null : { x, y };
      if (reducedMotion) tick(performance.now());
    };
    const clearPointer = () => {
      pointer = null;
    };

    build();
    if (reducedMotion) {
      tick(performance.now());
    } else {
      rafId = window.requestAnimationFrame(tick);
    }

    window.addEventListener('pointermove', onPointer);
    window.addEventListener('pointerdown', onPointer);
    document.documentElement.addEventListener('mouseleave', clearPointer);

    const ro = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        build();
        if (reducedMotion) tick(performance.now());
      }, 120);
    });
    ro.observe(host);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resizeTimer) clearTimeout(resizeTimer);
      ro.disconnect();
      window.removeEventListener('pointermove', onPointer);
      window.removeEventListener('pointerdown', onPointer);
      document.documentElement.removeEventListener('mouseleave', clearPointer);
    };
  }, [variant, themeTick]);

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
    >
      <canvas ref={canvasRef} className="size-full" />
    </div>
  );
}
