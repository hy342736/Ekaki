export type AmbientBackdropVariant = 'subtle' | 'constellation' | 'iris' | 'forge';

function cssVar(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export interface PixelPalette {
  barPalette: string[];
  white: string;
  link: string;
  cyan: string;
  deep: string;
  halftone1: string;
  halftone2: string;
  ribbon: string;
  maskBrush: string;
  variantPalettes: Record<AmbientBackdropVariant, string[]>;
  variantBand: Record<AmbientBackdropVariant, string>;
  variantLink: Record<AmbientBackdropVariant, string>;
}

export function getPixelPalette(): PixelPalette {
  const primary = cssVar('--color-primary', '#1B95F2');
  const sky = cssVar('--color-primary-sky', '#38C6FF');
  const white = cssVar('--color-pixel-highlight', '#FFFFFF');
  const marine = cssVar('--color-pixel-marine', '#184F9C');
  const soft = cssVar('--color-pixel-soft', '#6BC4FF');
  const link = cssVar('--color-pixel-link', '#1452E0');
  const cyan = cssVar('--color-pixel-cyan', '#24B4FF');
  const deep = cssVar('--color-pixel-deep', '#0B1633');
  const iris = cssVar('--color-iris', '#7866E0');
  const keep = cssVar('--color-keep', '#0EA97A');

  return {
    barPalette: [primary, primary, sky, sky, white, marine, soft],
    white,
    link,
    cyan,
    deep,
    halftone1: cssVar('--color-pixel-halftone-1', 'rgba(20, 82, 224, 0.065)'),
    halftone2: cssVar('--color-pixel-halftone-2', 'rgba(36, 180, 255, 0.11)'),
    ribbon: cssVar('--color-pixel-ribbon', 'rgba(20, 82, 224, 0.058)'),
    maskBrush: cssVar('--color-mask-brush', 'rgba(27, 149, 242, 0.55)'),
    variantPalettes: {
      subtle: [primary, sky, soft, white, marine],
      constellation: [primary, sky, sky, white, soft],
      iris: [primary, sky, iris, white, soft],
      forge: [primary, sky, keep, white, soft],
    },
    variantBand: {
      subtle: cssVar('--color-pixel-band-sky', 'rgba(27, 149, 242, 0.032)'),
      constellation: cssVar('--color-pixel-band-sky', 'rgba(27, 149, 242, 0.032)'),
      iris: cssVar('--color-pixel-band-iris', 'rgba(120, 102, 224, 0.028)'),
      forge: cssVar('--color-pixel-band-forge', 'rgba(14, 169, 122, 0.026)'),
    },
    variantLink: {
      subtle: primary,
      constellation: primary,
      iris,
      forge: primary,
    },
  };
}
