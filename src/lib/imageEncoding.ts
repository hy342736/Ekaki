import { readSessionRef, readShotReference, readTasteThumb } from '@/lib/tauri-ipc';
import type { ShotItem } from '@/types/studio';

export interface EncodeImageOptions {
  maxSide?: number;
  pngOnly?: boolean;
  preferPng?: boolean;
  grayscale?: boolean;
}

export async function encodeShotReference(shot: ShotItem, options?: EncodeImageOptions) {
  if (!shot.output) throw new Error('成图尚未保存。');
  const { filename, subfolder } = shot.output;
  const png = await readShotReference({ endpoint: shot.comfyEndpoint, filename, subfolder });
  return encodeReferenceImage(new File([png], filename, { type: 'image/png' }), options?.maxSide, options?.pngOnly, options?.grayscale);
}

export async function encodeTasteMemoryThumb(thumbPath: string, options?: EncodeImageOptions) {
  const bytes = await readTasteThumb(thumbPath);
  const mime = thumbPath.toLowerCase().endsWith('.png')
    ? 'image/png'
    : thumbPath.toLowerCase().endsWith('.webp')
      ? 'image/webp'
      : 'image/jpeg';
  return encodeReferenceImage(new File([bytes], thumbPath, { type: mime }), options?.maxSide ?? 512, options?.pngOnly, options?.grayscale);
}

export async function encodeSessionRef(relPath: string, options?: EncodeImageOptions) {
  const bytes = await readSessionRef(relPath);
  const mime = relPath.toLowerCase().endsWith('.png')
    ? 'image/png'
    : relPath.toLowerCase().endsWith('.webp')
      ? 'image/webp'
      : 'image/jpeg';
  return encodeReferenceImage(new File([bytes], relPath.split('/').pop() ?? relPath, { type: mime }), options?.maxSide ?? 1024, options?.pngOnly, options?.grayscale);
}

export interface EncodedReferenceImage {
  dataBase64: string;
  mimeType: string;
}

const MAX_ENCODED_CACHE_ENTRIES = 32;
const encodedAttachmentCache = new Map<string, EncodedReferenceImage>();

export function cacheEncodedAttachment(id: string, encoded: EncodedReferenceImage): void {
  if (!id) return;
  encodedAttachmentCache.delete(id);
  encodedAttachmentCache.set(id, encoded);
  while (encodedAttachmentCache.size > MAX_ENCODED_CACHE_ENTRIES) {
    const oldestKey = encodedAttachmentCache.keys().next().value;
    if (oldestKey === undefined) break;
    encodedAttachmentCache.delete(oldestKey);
  }
}

export function getCachedEncodedAttachment(id: string): EncodedReferenceImage | undefined {
  const entry = encodedAttachmentCache.get(id);
  if (!entry) return undefined;
  encodedAttachmentCache.delete(id);
  encodedAttachmentCache.set(id, entry);
  return entry;
}

export function evictEncodedAttachment(id: string): void {
  encodedAttachmentCache.delete(id);
}

/**
 * Downscales and encodes an image URL into base64 without calling fetch() on blob:/file: URLs.
 */
export async function encodeImageUrl(
  url: string,
  maxSide = 1024,
  pngOnly = false,
  preferPng?: boolean,
  grayscale = false,
  jpegQuality = 0.86,
): Promise<EncodedReferenceImage> {
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    if (/^(?:https?|comfy-output|image-output):\/\//i.test(url)) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('无法解码参考图，请重新添加图片'));
    img.src = url;
  });
  const scale = Math.min(1, maxSide / Math.max(image.naturalWidth || 1, image.naturalHeight || 1));
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法初始化图像画布');
  ctx.drawImage(image, 0, 0, width, height);
  if (grayscale) {
    const imageData = ctx.getImageData(0, 0, width, height);
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      data[i] = lum;
      data[i + 1] = lum;
      data[i + 2] = lum;
    }
    ctx.putImageData(imageData, 0, 0);
  }
  const isPng = preferPng ?? (/^data:image\/png(?:;|,)/i.test(url) || /\.png(?:[?#]|$)/i.test(url));
  const mimeType = pngOnly || (isPng && width * height <= 512 * 512) ? 'image/png' : 'image/jpeg';
  const dataUrl = canvas.toDataURL(mimeType, mimeType === 'image/jpeg' ? jpegQuality : undefined);
  const dataBase64 = dataUrl.split(',')[1] ?? '';
  if (!dataBase64) throw new Error('参考图编码结果为空');
  return { dataBase64, mimeType };
}

/**
 * Downscales and encodes a user-selected image file into base64 for multimodal LLM reference understanding.
 */
export async function encodeReferenceImage(
  file: File,
  maxSide = 1024,
  pngOnly = false,
  grayscale = false,
): Promise<EncodedReferenceImage> {
  const objectUrl = URL.createObjectURL(file);
  try {
    return await encodeImageUrl(objectUrl, maxSide, pngOnly, file.type === 'image/png', grayscale);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
