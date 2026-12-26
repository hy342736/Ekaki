import { buildMediaUrl } from '@/lib/desktop-ipc';

export interface ShotOutputRef {
  filename: string;
  subfolder: string;
  source?: 'image-api';
}

export function normalizeEndpointKey(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) return '';
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function isLoopbackEndpoint(endpoint: string): boolean {
  const normalized = normalizeEndpointKey(endpoint);
  if (!normalized) return false;
  try {
    const host = new URL(normalized).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return (
      host === 'localhost' ||
      host === '::1' ||
      host === '127.0.0.1' ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

export function buildShotImageUrl(
  output: ShotOutputRef,
  comfyEndpoint?: string,
): string {
  if (output.source === 'image-api') {
    return buildMediaUrl('image-output', output.filename);
  }
  const query = new URLSearchParams({
    filename: output.filename,
    subfolder: output.subfolder,
  });
  if (comfyEndpoint) query.set('endpoint', comfyEndpoint);
  return buildMediaUrl('comfy-output', 'view', query);
}

export function withImageRetryNonce(imageUrl: string, nonce: number): string {
  if (!imageUrl || nonce <= 0) return imageUrl;
  if (imageUrl.startsWith('data:') || imageUrl.startsWith('blob:')) {
    return imageUrl;
  }
  try {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const base = origin && origin !== 'null' ? origin : 'http://localhost';
    const url = new URL(imageUrl, base);
    url.searchParams.set('_retry', String(nonce));
    if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(imageUrl)) {
      return url.toString();
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    const sep = imageUrl.includes('?') ? '&' : '?';
    return `${imageUrl}${sep}_retry=${nonce}`;
  }
}
