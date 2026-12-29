import type { ChatSlice } from '@/stores/types';

type DraftContext = Pick<ChatSlice, 'draftAttachments' | 'draftDocuments' | 'freshMix' | 'removedLoras' | 'excludedContext' | 'inheritedCardIds'>;

// Encoding and sending can finish while the user is in another session.
export function updateSessionDraft(state: ChatSlice, sessionId: string, update: (draft: DraftContext) => Partial<DraftContext>): Partial<ChatSlice> {
  if (state.activeSessionId === sessionId) return update(state);
  const draft = state.inactiveComposerDrafts.get(sessionId);
  if (!draft) return {};
  const inactiveComposerDrafts = new Map(state.inactiveComposerDrafts);
  inactiveComposerDrafts.set(sessionId, { ...draft, ...update(draft) });
  return { inactiveComposerDrafts };
}
