import type { ConnectionView } from './connection';
import type { TaskView } from './taskRegistry';
import type { TabView, WorkspaceStore } from './workspace';

export function selectActiveTab(state: WorkspaceStore): TabView | null {
  if (!state.tabs.activeTabId) return null;
  return state.tabs.tabs.find((t) => t.id === state.tabs.activeTabId) ?? null;
}

/**
 * Single authoritative selector for titlebar environment badge, status bar, and safety banner.
 */
export function selectActiveTabConnection(state: WorkspaceStore): ConnectionView | null {
  const tab = selectActiveTab(state);
  if (!tab) return null;
  return state.connections.byId[tab.connId] ?? null;
}

export function selectActiveTabGeneration(state: WorkspaceStore): number {
  const conn = selectActiveTabConnection(state);
  if (!conn) return 1;
  return state.connections.generationById[conn.id] ?? 1;
}

export function selectActiveTabTask(state: WorkspaceStore): TaskView | null {
  const tab = selectActiveTab(state);
  if (!tab?.activeTaskId) return null;
  return state.tasks.byId[tab.activeTaskId] ?? null;
}
