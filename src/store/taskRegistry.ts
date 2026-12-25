import type { TerminalStatus } from '../ipc';
import type { QueryStreamEventV1 } from '../ipc/query_v1';

export type TaskProtocol = 'query_v1' | 'legacy_task' | 'transfer';

export type TaskStatus =
  | 'Running'
  | 'Cancelling'
  | 'Completed'
  | 'Cancelled'
  | 'Failed';

export const MAX_EARLY_EVENTS_PER_TASK = 8;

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
  /** Tombstones for tabs already closed so late `registerTask` calls from in-flight starts immediately cancel & reject. */
  closedOwners: Record<string, true>;
  /** Count of in-flight `startQueryV1` promises per owner so early channel events are boundedly buffered rather than dropped. */
  pendingOwners: Record<string, number>;
  /** Bounded FIFO buffer for events that arrive before `startQueryV1` resolves. */
  earlyEvents: Record<string, QueryStreamEventV1[]>;
}

export function createInitialTaskRegistrySlice(): TaskRegistrySlice {
  return {
    byId: {},
    byOwner: {},
    retiredTaskIds: {},
    closedOwners: {},
    pendingOwners: {},
    earlyEvents: {},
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
  if (registry.closedOwners[task.ownerId]) {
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
