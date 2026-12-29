import { create } from 'zustand';
import type { RecipeData } from '@/types/studio';
import type { GenerationDraft, GenerationOverrides } from '@/lib/generationOverrides';

export const agentPermissionModes = ['ask', 'auto', 'full'] as const;
export type AgentPermissionMode = typeof agentPermissionModes[number];

export const agentApprovalDenied = '用户拒绝了本次操作。';

export type CodingDiffLine = {
  kind: 'meta' | 'add' | 'del' | 'context';
  text: string;
};

export type CodingApprovalPreview =
  | {
      kind: 'command';
      command: string;
      cwd?: string;
      timeoutSec?: number;
      highRiskReason?: string;
      remoteHostWarning?: string;
    }
  | {
      kind: 'edit' | 'write';
      path: string;
      diffLines: CodingDiffLine[];
      summary?: string;
    }
  | {
      kind: 'workflow';
      name: string;
      isUpdate: boolean;
      nodeCount: number;
      nodeSummary: string[];
    };

export interface AgentAction {
  label: string;
  scope: string;
  session: string;
  requiresApproval: boolean;
  alwaysAsk?: boolean;
  parameters?: unknown;
  missingLoras?: string[];
  codingPreview?: CodingApprovalPreview;
  generation?: {
    draft: GenerationDraft;
    revision?: { title: string; recipe: RecipeData; find?: string; text: string };
    apply: (edits: GenerationOverrides) => void;
  };
}

interface PendingApproval extends AgentAction {
  id: string;
  resolve: (approved: boolean, edits?: GenerationOverrides) => void;
}

export const useAgentApprovals = create<{ pending: PendingApproval[] }>(() => ({ pending: [] }));

export function approveAgentAction(
  mode: AgentPermissionMode,
  action: AgentAction,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (!action.alwaysAsk && (mode === 'full' || (mode === 'auto' && !action.requiresApproval))) return Promise.resolve(true);

  return new Promise((resolve) => {
    const cancel = () => request.resolve(false);
    const request: PendingApproval = {
      ...action,
      id: crypto.randomUUID(),
      resolve: (approved, edits) => {
        signal?.removeEventListener('abort', cancel);
        if (approved && edits) action.generation?.apply(edits);
        useAgentApprovals.setState(({ pending }) => ({ pending: pending.filter((item) => item !== request) }));
        resolve(approved);
      },
    };
    signal?.addEventListener('abort', cancel, { once: true });
    useAgentApprovals.setState(({ pending }) => ({ pending: [...pending, request] }));
  });
}
