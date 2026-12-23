import { create } from 'zustand';
import { setDesktopAutoCreationActive, subscribeDesktopEvents } from '@/lib/desktop-ipc';
import { createChatSlice } from '@/stores/chat';
import { createAutoCreationSlice } from '@/stores/autoCreation';
import { createGallerySlice } from '@/stores/gallery';
import { createHardwareSlice } from '@/stores/hardware';
import { createSettingsSlice } from '@/stores/settings';
import type { StudioState } from '@/stores/types';
import { createUiSlice } from '@/stores/ui';

export const useStudioStore = create<StudioState>()((...a) => ({
  ...createUiSlice(...a),
  ...createHardwareSlice(...a),
  ...createSettingsSlice(...a),
  ...createGallerySlice(...a),
  ...createChatSlice(...a),
  ...createAutoCreationSlice(...a),
}));

let lastAutoCreationActive: boolean | undefined;
function syncAutoCreationRuntime(state: StudioState) {
  const active = state.autoCreationRuns.some((run) => run.status === 'running' || run.status === 'stopping');
  if (active === lastAutoCreationActive) return;
  lastAutoCreationActive = active;
  void setDesktopAutoCreationActive(active);
}

syncAutoCreationRuntime(useStudioStore.getState());
useStudioStore.subscribe(syncAutoCreationRuntime);
subscribeDesktopEvents((event) => {
  if (event === 'auto-creation-open') {
    const state = useStudioStore.getState();
    const active = state.autoCreationRuns.find((run) => run.status === 'running' || run.status === 'planning');
    if (active) state.selectSession(active.sessionId);
    else state.setNavSection('auto-tasks');
    return;
  }
  if (event !== 'auto-creation-stop') return;
  const state = useStudioStore.getState();
  for (const run of state.autoCreationRuns) {
    if (run.status === 'running') {
      void state.stopAutoCreation(run.id);
    }
  }
});
