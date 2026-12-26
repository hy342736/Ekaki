import { useEffect, useRef, useState } from 'react';
import { getPixelPalette } from '@/styles/pixelPalette';
export {
  MarineAmbientPixels,
  type AmbientBackdropVariant,
} from '@/components/comfy/MarineAmbientPixels';

function seededRandom(seedInit: number) {
  let seed = seedInit;
  return () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
}

/**
 * Top-right P3R diagonal water-caustic corner accent (remains quiet behind live outputs).
 */
function useThemeTick() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    window.addEventListener('ekaki-theme-change', onChange);
    return () => window.removeEventListener('ekaki-theme-change', onChange);
  }, []);
  return tick;
}

export function MarineCornerHalftone() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const themeTick = useThemeTick();

  useEffect(() => {
    const host = hostRef.current;
    const cv = canvasRef.current;
    if (!host || !cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const colors = getPixelPalette();
    const pickBarColor = (r: () => number) => {
      const fill =
        colors.barPalette[Math.floor(r() * colors.barPalette.length)];
      return { fill, isWhite: fill === colors.white };
    };

    const draw = () => {
      const w = host.clientWidth;
      const h = host.clientHeight;
      if (!w || !h) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      cv.width = w * dpr;
      cv.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      ctx.beginPath();
      ctx.moveTo(w * 0.45, 0);
      ctx.lineTo(w, 0);
      ctx.lineTo(w, h * 0.72);
      ctx.lineTo(w * 0.72, h * 0.36);
      ctx.closePath();
      ctx.fillStyle = colors.halftone1;
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(w * 0.65, 0);
      ctx.lineTo(w, 0);
      ctx.lineTo(w, h * 0.44);
      ctx.closePath();
      ctx.fillStyle = colors.halftone2;
      ctx.fill();

      const grid = 10;
      const cols = Math.floor(w / grid);
      const rows = Math.floor(h / grid);
      const rand = seededRandom(77);

      for (let ry = 0; ry < rows; ry++) {
        for (let rx = 0; rx < cols; rx++) {
          const fx = (rx + 0.5) / cols;
          const fy = (ry + 0.5) / rows;
          if (fx < 0.35 + fy * 0.55 || rand() > 0.55) continue;
          const { fill, isWhite } = pickBarColor(rand);
          const x = (rx + 0.5) * grid;
          const y = (ry + 0.5) * grid;
          const sz = isWhite ? 2.6 : 2.2;
          const fade = Math.max(0.15, fx - 0.25) * (1 - fy * 0.65);

          ctx.globalAlpha = isWhite ? 0.95 * fade : 0.42 * fade;
          ctx.fillStyle = fill;
          ctx.fillRect(x - sz / 2, y - sz / 2, sz, sz);
        }
      }
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(host);
    return () => ro.disconnect();
  }, [themeTick]);

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      className="pointer-events-none absolute top-0 right-0 z-0 h-[170px] w-[360px] opacity-55"
    >
      <canvas ref={canvasRef} className="size-full" />
    </div>
  );
}

interface GlyphSliceBar {
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
  isWhite: boolean;
  hasCap: boolean;
  dir: number;
  phase: number;
  shift: number;
  glow: number;
  introOffset: number;
}

interface SpeedBar {
  x: number;
  y: number;
  len: number;
  h: number;
  fill: string;
  isWhite: boolean;
  speed: number;
  phase: number;
  surge: number;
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

/**
 * Ekaki signature empty-stage backdrop:
 * Central "EKAKI" sculpted from slanted stepped sky-blue & white light-bars
 * and surrounding free-drifting micro-pixels linked to cursor.
 */
export function MarineBackdropCanvas() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const themeTick = useThemeTick();

  useEffect(() => {
    const host = hostRef.current;
    const cv = canvasRef.current;
    if (!host || !cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const colors = getPixelPalette();
    const pickBarColor = (r: () => number) => {
      const fill =
        colors.barPalette[Math.floor(r() * colors.barPalette.length)];
      return { fill, isWhite: fill === colors.white };
    };

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const SLASH_ANGLE = -0.23;
    const LINK_RADIUS = 185;
    const MAX_LINKS = 6;

    let W = 0;
    let H = 0;
    let dpr = 1;
    let rafId = 0;
    let lastTime = 0;
    let startTime = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let pointer: { x: number; y: number } | null = null;

    let wordBars: GlyphSliceBar[] = [];
    let speedBars: SpeedBar[] = [];
    let ambient: AmbientPixel[] = [];
    let ribbonHalfH = 74;

    const build = () => {
      W = host.clientWidth;
      H = host.clientHeight;
      if (!W || !H) return;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      cv.width = W * dpr;
      cv.height = H * dpr;

      const rand = seededRandom(2026);
      const rr = (a: number, b: number) => a + rand() * (b - a);

      const targetW = Math.min(W * 0.62, H * 1.35, 450);
      const fontSize = Math.max(42, Math.round(targetW * 0.235));
      const maskW = Math.round(targetW + 48);
      const maskH = Math.round(fontSize * 1.4);
      ribbonHalfH = Math.round(fontSize * 0.74);

      const off = document.createElement('canvas');
      off.width = maskW;
      off.height = maskH;
      const octx = off.getContext('2d');
      wordBars = [];

      if (octx) {
        octx.clearRect(0, 0, maskW, maskH);
        octx.fillStyle = colors.deep;
        octx.textAlign = 'center';
        octx.textBaseline = 'middle';
        octx.font = `900 italic ${fontSize}px "Plus Jakarta Sans", "Arial Black", sans-serif`;

        const word = 'EKAKI';
        const letterStep = Math.round(fontSize * 0.86);
        const startX = maskW / 2 - ((word.length - 1) * letterStep) / 2;
        [...word].forEach((ch, idx) => {
          octx.fillText(ch, startX + idx * letterStep, maskH / 2 + 2);
        });

        const img = octx.getImageData(0, 0, maskW, maskH).data;
        const rowPitch = Math.max(5, Math.round(fontSize / 15));
        const barH = Math.max(3, rowPitch - 2.2);

        for (let y = Math.floor(rowPitch / 2); y < maskH; y += rowPitch) {
          let inRun = false;
          let runStart = 0;

          for (let x = 0; x <= maskW; x++) {
            const alpha = x < maskW ? img[(y * maskW + x) * 4 + 3] : 0;
            const filled = alpha > 120;

            if (filled && !inRun) {
              inRun = true;
              runStart = x;
            } else if (!filled && inRun) {
              inRun = false;
              const runLen = x - runStart;
              if (runLen >= 4) {
                const segments: Array<[number, number]> =
                  runLen > fontSize * 0.42 && rand() > 0.45
                    ? [
                        [runStart, Math.round(runLen * 0.56)],
                        [
                          runStart + Math.round(runLen * 0.56) + 4,
                          runLen - Math.round(runLen * 0.56) - 4,
                        ],
                      ]
                    : [[runStart, runLen]];

                for (const [sx, sw] of segments) {
                  if (sw < 3) continue;
                  const { fill, isWhite } = pickBarColor(rand);
                  wordBars.push({
                    x: sx - maskW / 2,
                    y: y - maskH / 2,
                    w: sw,
                    h: barH + (rand() > 0.75 ? 0.9 : 0),
                    fill,
                    isWhite,
                    hasCap: rand() > 0.52,
                    dir: Math.floor(y / rowPitch) % 2 === 0 ? 1 : -1,
                    phase: rr(0, Math.PI * 2),
                    shift: 0,
                    glow: 0,
                    introOffset:
                      (Math.floor(y / rowPitch) % 2 === 0 ? 1 : -1) *
                      rr(50, 140),
                  });
                }
              }
            }
          }
        }
      }

      const spanW = Math.hypot(W, H) * 0.85;
      speedBars = Array.from({ length: 18 }, (_, i) => {
        const side = i % 2 === 0 ? -1 : 1;
        const { fill, isWhite } = pickBarColor(rand);
        return {
          x: side * rr(targetW * 0.46, spanW * 0.48),
          y: rr(-ribbonHalfH * 1.05, ribbonHalfH * 1.05),
          len: rr(28, 118),
          h: rand() > 0.65 ? 7 : 4,
          fill,
          isWhite,
          speed: rr(0.7, 1.35),
          phase: rr(0, Math.PI * 2),
          surge: 0,
        };
      });

      const ambientCount = Math.max(30, Math.min(62, Math.round((W * H) / 14500)));
      ambient = Array.from({ length: ambientCount }, () => {
        const angle = rand() * Math.PI * 2;
        const speed = rr(0.12, 0.36);
        const { fill, isWhite } = pickBarColor(rand);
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

      startTime = performance.now();
    };

    const tick = (now: number) => {
      if (!reducedMotion && !pointer && now - lastTime < 32) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      const dt = lastTime ? Math.min(2.4, (now - lastTime) / 16.7) : 1;
      lastTime = now;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const cx = W * 0.5;
      const cy = H * 0.46;
      // Extend the rotated ribbon to both canvas edges, including its outer corners.
      const ribbonSpan = (W + 2 * ribbonHalfH * Math.abs(Math.sin(SLASH_ANGLE))) /
        Math.cos(SLASH_ANGLE) + 2;

      const nearest = new Set<number>();
      if (pointer) {
        ambient
          .map((q, i) => [Math.hypot(q.x - pointer!.x, q.y - pointer!.y), i] as const)
          .filter(([d]) => d < LINK_RADIUS)
          .sort((a, b) => a[0] - b[0])
          .slice(0, MAX_LINKS)
          .forEach(([, idx]) => nearest.add(idx));
      }

      ctx.lineWidth = 0.95;
      ambient.forEach((q, idx) => {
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
          ctx.strokeStyle = colors.link;
          ctx.globalAlpha =
            q.link * (0.18 + 0.52 * Math.max(0, 1 - dist / LINK_RADIUS));
          ctx.beginPath();
          ctx.moveTo(q.x, q.y);
          ctx.lineTo(pointer.x, pointer.y);
          ctx.stroke();
        }

        const sz = 2.8 + 2.2 * q.link;
        ctx.fillStyle = q.fill;
        ctx.globalAlpha = q.isWhite ? 0.95 : 0.42 + 0.48 * q.link;
        ctx.fillRect(q.x - sz / 2, q.y - sz / 2, sz, sz);
        if (q.isWhite) {
          ctx.strokeStyle = colors.cyan;
          ctx.globalAlpha = 0.5 + 0.4 * q.link;
          ctx.lineWidth = 0.85;
          ctx.strokeRect(q.x - sz / 2, q.y - sz / 2, sz, sz);
        }
      });

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(SLASH_ANGLE);

      ctx.globalAlpha = 1;
      ctx.fillStyle = colors.ribbon;
      ctx.fillRect(-ribbonSpan / 2, -ribbonHalfH, ribbonSpan, ribbonHalfH * 2);

      let px = 1e6;
      let py = 1e6;
      if (pointer) {
        const dx = pointer.x - cx;
        const dy = pointer.y - cy;
        const cosA = Math.cos(-SLASH_ANGLE);
        const sinA = Math.sin(-SLASH_ANGLE);
        px = dx * cosA - dy * sinA;
        py = dx * sinA + dy * cosA;
      }

      for (const bar of speedBars) {
        const drift = reducedMotion
          ? 0
          : Math.sin(now * 0.0013 * bar.speed + bar.phase) * 14;
        const bx = bar.x + drift;
        const dist = Math.hypot(bx - px, bar.y - py);
        const targetSurge = dist < 130 ? Math.pow(1 - dist / 130, 1.4) : 0;
        bar.surge += (targetSurge - bar.surge) * 0.18;

        const len = bar.len + bar.surge * 48;
        const x0 = bx - len / 2;
        const y0 = bar.y - bar.h / 2;

        ctx.globalAlpha = bar.isWhite ? 0.96 : 0.36 + bar.surge * 0.55;
        ctx.fillStyle = bar.surge > 0.42 ? colors.cyan : bar.fill;
        ctx.fillRect(x0, y0, len, bar.h);
        ctx.fillRect(x0 + len + 4, y0, Math.max(3.5, bar.h), bar.h);
      }

      const introProgress = reducedMotion
        ? 1
        : Math.min(1, (now - startTime) / 680);
      const introEase = 1 - Math.pow(1 - introProgress, 3);

      for (const b of wordBars) {
        const centerX = b.x + b.w / 2;
        const dist = Math.hypot(centerX - px, b.y - py);
        let targetShift = 0;
        let targetGlow = 0;
        if (dist < 125 && !reducedMotion) {
          const k = 1 - dist / 125;
          const smooth = k * k * (3 - 2 * k);
          targetShift = b.dir * smooth * 26;
          targetGlow = smooth;
        }

        b.shift += (targetShift - b.shift) * 0.2;
        b.glow += (targetGlow - b.glow) * 0.22;

        const breath = reducedMotion
          ? 0
          : Math.sin(now * 0.0018 + b.phase) * 1.2;
        const introX = b.introOffset * (1 - introEase);
        const x0 = b.x + b.shift + breath + introX;
        const y0 = b.y - b.h / 2;
        const w = b.w + b.glow * 8;

        const hot = b.glow > 0.42;
        const fill = hot ? (b.isWhite ? colors.link : colors.cyan) : b.fill;

        ctx.globalAlpha = (b.isWhite ? 0.98 : 0.72 + b.glow * 0.28) * introEase;
        ctx.fillStyle = fill;
        ctx.fillRect(x0, y0, w, b.h);

        if (b.hasCap) {
          const capX = x0 + w + 3.5;
          const capW = Math.max(3, b.h * 0.85);
          ctx.globalAlpha =
            (b.isWhite ? 0.92 : 0.52 + b.glow * 0.42) * introEase;
          ctx.fillStyle = hot ? colors.deep : b.isWhite ? colors.white : fill;
          ctx.fillRect(capX, y0, capW, b.h);
        }
      }

      ctx.restore();

      if (pointer) {
        ctx.fillStyle = colors.link;
        ctx.globalAlpha = 0.9;
        ctx.fillRect(pointer.x - 2.5, pointer.y - 2.5, 5, 5);
      }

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
  }, [themeTick]);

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
