import * as ipc from '@/lib/tauri-ipc';
import type { ComfyOutputProblem, ComfyOutputRoot } from '@/lib/tauri-ipc';
import {
  mockDiagnoseComfyOutput,
  mockGetComfyOutputRoot,
  mockSetComfyOutputRoot,
} from '@/lib/mocks/s11';

function useMock(): boolean {
  return !ipc.isTauriRuntime() || import.meta.env.VITE_S1_MOCK === '1';
}

export function getComfyOutputRoot(endpoint: string): Promise<ComfyOutputRoot> {
  return useMock()
    ? mockGetComfyOutputRoot(endpoint)
    : ipc.getComfyOutputRoot(endpoint);
}

export function setComfyOutputRoot(
  endpoint: string,
  path: string | null,
): Promise<ComfyOutputRoot> {
  return useMock()
    ? mockSetComfyOutputRoot(endpoint, path)
    : ipc.setComfyOutputRoot(endpoint, path);
}

export function diagnoseComfyOutput(params: {
  endpoint: string | null;
  subfolder: string;
  filename: string;
}): Promise<ComfyOutputProblem> {
  return useMock()
    ? mockDiagnoseComfyOutput(params)
    : ipc.diagnoseComfyOutput(params);
}
