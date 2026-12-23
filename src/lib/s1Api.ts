import * as ipc from '@/lib/tauri-ipc';
import type {
  AvoidRule,
  ExportResult,
  LlmRole,
  NetworkSettings,
  NetworkTarget,
  NetworkTestResult,
  NewAvoidRule,
  SetupCheckItem,
  SetupState,
  ToolCallingTestResult,
  UserPreferences,
} from '@/lib/tauri-ipc';
import {
  mockAddAvoidRule,
  mockDeleteAvoidRule,
  mockExportLibraryJson,
  mockGetLogDir,
  mockGetNetworkSettings,
  mockGetPreferences,
  mockGetSetupState,
  mockListAvoidRules,
  mockRunSetupChecks,
  mockSaveNetworkSettings,
  mockSavePreferences,
  mockSetSetupState,
  mockTestLlmToolCalling,
  mockTestNetwork,
} from '@/lib/mocks/s1';

function useMock(): boolean {
  return !ipc.isTauriRuntime() || import.meta.env.VITE_S1_MOCK === '1';
}

export function getNetworkSettings(): Promise<NetworkSettings> {
  return useMock() ? mockGetNetworkSettings() : ipc.getNetworkSettings();
}

export function saveNetworkSettings(
  settings: NetworkSettings,
): Promise<NetworkSettings> {
  return useMock()
    ? mockSaveNetworkSettings(settings)
    : ipc.saveNetworkSettings(settings);
}

export function testNetwork(target: NetworkTarget): Promise<NetworkTestResult> {
  return useMock() ? mockTestNetwork(target) : ipc.testNetwork(target);
}

export function runSetupChecks(endpoint: string): Promise<SetupCheckItem[]> {
  return useMock() ? mockRunSetupChecks(endpoint) : ipc.runSetupChecks(endpoint);
}

export function testLlmToolCalling(
  role: LlmRole,
): Promise<ToolCallingTestResult> {
  return useMock() ? mockTestLlmToolCalling(role) : ipc.testLlmToolCalling(role);
}

export function getSetupState(): Promise<SetupState> {
  return useMock() ? mockGetSetupState() : ipc.getSetupState();
}

export function setSetupState(state: SetupState): Promise<void> {
  return useMock() ? mockSetSetupState(state) : ipc.setSetupState(state);
}

export function listAvoidRules(
  projectId: string | null,
): Promise<AvoidRule[]> {
  return useMock() ? mockListAvoidRules(projectId) : ipc.listAvoidRules(projectId);
}

export function addAvoidRule(rule: NewAvoidRule): Promise<AvoidRule> {
  return useMock() ? mockAddAvoidRule(rule) : ipc.addAvoidRule(rule);
}

export function deleteAvoidRule(id: string): Promise<void> {
  return useMock() ? mockDeleteAvoidRule(id) : ipc.deleteAvoidRule(id);
}

export function getPreferences(): Promise<UserPreferences> {
  return useMock() ? mockGetPreferences() : ipc.getPreferences();
}

export function savePreferences(
  preferences: UserPreferences,
): Promise<UserPreferences> {
  return useMock()
    ? mockSavePreferences(preferences)
    : ipc.savePreferences(preferences);
}

export function exportLibraryJson(
  targetPath: string | null,
): Promise<ExportResult> {
  return useMock()
    ? mockExportLibraryJson(targetPath)
    : ipc.exportLibraryJson(targetPath);
}

export function getLogDir(): Promise<string> {
  return useMock() ? mockGetLogDir() : ipc.getLogDir();
}
