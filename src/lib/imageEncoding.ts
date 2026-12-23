import { readShotReference } from '@/lib/tauri-ipc';
import type { ShotItem } from '@/types/studio';

export async function encodeShotReference(shot: ShotItem) {
  if (!shot.output) throw new Error('成图尚未保存。');
  const { filename, subfolder } = shot.output;
  const png = await readShotReference({ endpoint: shot.comfyEndpoint, filename, subfolder });
  return encodeReferenceImage(new File([png], filename, { type: 'image/png' }));
}

/**
 * Downscales and encodes a user-selected image file into base64 for multimodal LLM reference understanding.
 */
export async function encodeReferenceImage(
  file: File,
  maxSide = 1024,
  pngOnly = false,
): Promise<{ dataBase64: string; mimeType: string }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('无法解码参考图'));
      img.src = objectUrl;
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
    const mimeType = pngOnly || (file.type === 'image/png' && width * height <= 512 * 512) ? 'image/png' : 'image/jpeg';
    const dataUrl = canvas.toDataURL(mimeType, mimeType === 'image/jpeg' ? 0.86 : undefined);
    const dataBase64 = dataUrl.split(',')[1] ?? '';
    return { dataBase64, mimeType };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
