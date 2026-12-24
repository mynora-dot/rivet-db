import type { TerminalStatus } from '../ipc';

export type TaskProtocol = 'query_v1' | 'legacy_task';

export type TaskStatus =
  | 'Running'
  | 'Cancelling'
  | 'Completed'
  | 'Cancelled'
  | 'Failed';

export interface TaskView {
  taskId: string;
  connId: string;
  generation: number;
  ownerId: string;
  protocol: TaskProtocol;
  status: TaskStatus;
  disposing: boolean;
  rowsReceived: number;
  chunksReceived: number;
  maxChunkBytes: number;
  terminalReason: string | null;
}

export interface TaskRegistrySlice {
  byId: Record<string, TaskView>;
  byOwner: Record<string, string[]>;
  retiredTaskIds: Record<string, true>;
}

export function createInitialTaskRegistrySlice(): TaskRegistrySlice {
  return {
    byId: {},
    byOwner: {},
    retiredTaskIds: {},
  };
}

/**
 * Strict acceptance gate for streaming events.
 * Drops any late event belonging to a disposing, retired, unknown, or stale-generation task.
 */
export function shouldAcceptTaskEvent(
  registry: TaskRegistrySlice,
  taskId: string,
  connGeneration: number,
): boolean {
  if (registry.retiredTaskIds[taskId]) {
    return false;
  }
  const task = registry.byId[taskId];
  if (!task || task.disposing) {
    return false;
  }
  if (task.generation !== connGeneration) {
    return false;
  }
  if (
    task.status === 'Completed' ||
    task.status === 'Cancelled' ||
    task.status === 'Failed'
  ) {
    return false;
  }
  return true;
}

export function mapTerminalStatus(status: TerminalStatus): TaskStatus {
  return status;
}
