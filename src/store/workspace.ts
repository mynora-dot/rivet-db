import { create, type StoreApi, type UseBoundStore } from 'zustand';
import {
  cancelQueryV1,
  type QueryStreamEventV1,
  type ValueEnvelopeV2,
  type WriteCapabilityResponse,
} from '../ipc/query_v1';
import {
  createInitialConnectionSlice,
  DEFAULT_SQLITE_CONNECTION,
  type ConnectionSlice,
  type ConnectionView,
} from './connection';
import {
  createInitialSecuritySlice,
  type ModalKind,
  type SecuritySlice,
} from './security';
import {
  createInitialTaskRegistrySlice,
  mapTerminalStatus,
  shouldAcceptTaskEvent,
  type TaskRegistrySlice,
  type TaskView,
} from './taskRegistry';

export type TabKind = 'grid' | 'sql' | 'spike1';

export interface QueryResultSnapshot {
  columns: string[];
  rows: ValueEnvelopeV2[][];
  totalRows: number;
  totalChunks: number;
  lastError: string | null;
  elapsedMs: number;
}

export interface TabView {
  id: string;
  kind: TabKind;
  title: string;
  connId: string;
  tableName?: string;
  sqlText: string;
  activeTaskId: string | null;
  result: QueryResultSnapshot;
}

export interface RedactedHistoryEntry {
  id: string;
  connId: string;
  generation: number;
  statementHash: string;
  sqlRedacted: string;
  status: 'completed' | 'cancelled' | 'failed' | 'blocked';
  rowsReturned: number;
  createdAt: string;
}

export interface TabSlice {
  tabs: TabView[];
  activeTabId: string | null;
}

export type CancelTaskAdapter = (task: TaskView, reason: string) => Promise<void>;

const defaultCancelAdapter: CancelTaskAdapter = async (task, reason) => {
  if (task.protocol === 'query_v1') {
    await cancelQueryV1({
      protocolVersion: 1,
      taskId: task.taskId,
      connId: task.connId,
      generation: task.generation,
      ownerId: task.ownerId,
      reason,
    });
  }
};

export interface WorkspaceStore {
  connections: ConnectionSlice;
  tabs: TabSlice;
  tasks: TaskRegistrySlice;
  security: SecuritySlice;
  history: RedactedHistoryEntry[];

  registerConnection(conn: ConnectionView, generation?: number): void;
  bumpConnectionGeneration(connId: string, reason?: string): Promise<number>;

  openTab(input: {
    id?: string;
    kind: TabKind;
    title: string;
    connId: string;
    tableName?: string;
    sqlText?: string;
  }): string;
  selectConnection(connId: string): string | null;
  setActiveTab(tabId: string): void;
  updateTabSql(tabId: string, sqlText: string): void;
  closeTab(tabId: string): Promise<void>;

  registerTask(task: Omit<TaskView, 'disposing' | 'rowsReceived' | 'chunksReceived' | 'maxChunkBytes' | 'terminalReason'>): void;
  receiveQueryEvent(event: QueryStreamEventV1): boolean;
  setTabError(tabId: string, message: string | null): void;
  disposeTask(taskId: string, reason: string): Promise<void>;

  recordHistory(entry: Omit<RedactedHistoryEntry, 'id' | 'createdAt'>): void;

  openModal(modal: ModalKind): void;
  closeTopModal(): void;
  toggleCommandPalette(): void;
  setAiEnabled(enabled: boolean): void;
  applyBackendCapability(resp: WriteCapabilityResponse, nowMs?: number): void;
  revokeConnectionCapability(connId: string, notice?: string): void;
}

function emptyResult(): QueryResultSnapshot {
  return {
    columns: [],
    rows: [],
    totalRows: 0,
    totalChunks: 0,
    lastError: null,
    elapsedMs: 0,
  };
}

let tabCounter = 1;
function nextTabId(prefix: string): string {
  tabCounter += 1;
  return `${prefix}-${Date.now()}-${tabCounter}`;
}

export function createWorkspaceStore(
  cancelAdapter: CancelTaskAdapter = defaultCancelAdapter,
): UseBoundStore<StoreApi<WorkspaceStore>> {
  const initialTab: TabView = {
    id: 'tab-sqlite-grid-1',
    kind: 'grid',
    title: 'spike_records',
    connId: DEFAULT_SQLITE_CONNECTION.id,
    tableName: 'spike_records',
    sqlText: 'SELECT id, snowflake_id, amount_val, payload FROM spike_records ORDER BY id ASC LIMIT 500',
    activeTaskId: null,
    result: emptyResult(),
  };

  const initialSqlTab: TabView = {
    id: 'tab-sqlite-sql-1',
    kind: 'sql',
    title: 'SQL 控制台',
    connId: DEFAULT_SQLITE_CONNECTION.id,
    sqlText: 'SELECT id, snowflake_id, amount_val, payload FROM spike_records ORDER BY id ASC LIMIT 100',
    activeTaskId: null,
    result: emptyResult(),
  };

  const initialSpikeTab: TabView = {
    id: 'tab-spike1-compat',
    kind: 'spike1',
    title: 'Spike 1 诊断',
    connId: DEFAULT_SQLITE_CONNECTION.id,
    sqlText: 'SELECT id, snowflake_id, amount_val, payload FROM spike_records ORDER BY id ASC',
    activeTaskId: null,
    result: emptyResult(),
  };

  return create<WorkspaceStore>((set, get) => ({
    connections: createInitialConnectionSlice(),
    tabs: {
      tabs: [initialTab, initialSqlTab, initialSpikeTab],
      activeTabId: initialTab.id,
    },
    tasks: createInitialTaskRegistrySlice(),
    security: createInitialSecuritySlice(),
    history: [],

    registerConnection(conn, generation = 1) {
      set((state) => ({
        connections: {
          byId: { ...state.connections.byId, [conn.id]: conn },
          generationById: {
            ...state.connections.generationById,
            [conn.id]: state.connections.generationById[conn.id] ?? generation,
          },
        },
      }));
    },

    async bumpConnectionGeneration(connId, reason = 'connection generation bumped') {
      const prevGen = get().connections.generationById[connId] ?? 1;
      const nextGen = prevGen + 1;

      const staleTasks = Object.values(get().tasks.byId).filter(
        (t) => t.connId === connId && t.generation <= prevGen && !t.disposing,
      );

      set((state) => {
        const nextById = { ...state.tasks.byId };
        const nextRetired = { ...state.tasks.retiredTaskIds };
        for (const t of staleTasks) {
          nextById[t.taskId] = { ...t, disposing: true, status: 'Cancelling' };
          nextRetired[t.taskId] = true;
        }
        return {
          connections: {
            ...state.connections,
            generationById: { ...state.connections.generationById, [connId]: nextGen },
          },
          tasks: {
            ...state.tasks,
            byId: nextById,
            retiredTaskIds: nextRetired,
          },
          security: {
            ...state.security,
            lastSecurityNotice: `连接 ${connId} 代次更新至 #${nextGen}，已自动复锁`,
            capabilityByConnId: state.security.capabilityByConnId[connId]
              ? {
                  ...state.security.capabilityByConnId,
                  [connId]: {
                    ...state.security.capabilityByConnId[connId],
                    revoked: true,
                  },
                }
              : state.security.capabilityByConnId,
          },
        };
      });

      await Promise.allSettled(staleTasks.map((t) => cancelAdapter(t, reason)));

      set((state) => {
        const nextById = { ...state.tasks.byId };
        const nextByOwner = { ...state.tasks.byOwner };
        for (const t of staleTasks) {
          delete nextById[t.taskId];
          if (nextByOwner[t.ownerId]) {
            nextByOwner[t.ownerId] = nextByOwner[t.ownerId].filter((id) => id !== t.taskId);
          }
        }
        return {
          tasks: { ...state.tasks, byId: nextById, byOwner: nextByOwner },
          tabs: {
            ...state.tabs,
            tabs: state.tabs.tabs.map((tab) =>
              tab.connId === connId ? { ...tab, activeTaskId: null } : tab,
            ),
          },
        };
      });

      return nextGen;
    },

    openTab(input) {
      const id = input.id ?? nextTabId(`tab-${input.kind}`);
      const tab: TabView = {
        id,
        kind: input.kind,
        title: input.title,
        connId: input.connId,
        tableName: input.tableName,
        sqlText: input.sqlText ?? 'SELECT 1;',
        activeTaskId: null,
        result: emptyResult(),
      };
      set((state) => ({
        tabs: {
          tabs: [...state.tabs.tabs, tab],
          activeTabId: id,
        },
      }));
      return id;
    },

    selectConnection(connId) {
      const state = get();
      const conn = state.connections.byId[connId];
      if (!conn) return null;
      const existing = state.tabs.tabs.find((t) => t.connId === connId);
      if (existing) {
        set((s) => ({ tabs: { ...s.tabs, activeTabId: existing.id } }));
        return existing.id;
      }
      return get().openTab({
        kind: 'sql',
        title: `${conn.name} · SQL`,
        connId,
        sqlText: 'SELECT 1;',
      });
    },

    setActiveTab(tabId) {
      set((state) => {
        if (!state.tabs.tabs.some((t) => t.id === tabId)) return state;
        return { tabs: { ...state.tabs, activeTabId: tabId } };
      });
    },

    updateTabSql(tabId, sqlText) {
      set((state) => ({
        tabs: {
          ...state.tabs,
          tabs: state.tabs.tabs.map((t) => (t.id === tabId ? { ...t, sqlText } : t)),
        },
      }));
    },

    async closeTab(tabId) {
      const ownedTaskIds = get().tasks.byOwner[tabId] ?? [];
      const tab = get().tabs.tabs.find((t) => t.id === tabId);
      const taskIds = new Set<string>(ownedTaskIds);
      if (tab?.activeTaskId) taskIds.add(tab.activeTaskId);

      // Step 1: Mark all tasks bound to this tab as disposing & retired immediately
      const toCancel: TaskView[] = [];
      set((state) => {
        const nextById = { ...state.tasks.byId };
        const nextRetired = { ...state.tasks.retiredTaskIds };
        for (const tid of taskIds) {
          nextRetired[tid] = true;
          const tv = nextById[tid];
          if (tv) {
            const marked: TaskView = { ...tv, disposing: true, status: 'Cancelling' };
            nextById[tid] = marked;
            toCancel.push(marked);
          }
        }
        return {
          tasks: {
            ...state.tasks,
            byId: nextById,
            retiredTaskIds: nextRetired,
          },
        };
      });

      // Step 2: Issue backend task_cancel before removing UI tab
      await Promise.allSettled(
        toCancel.map((task) => cancelAdapter(task, `tab '${tabId}' closed`)),
      );

      // Step 3: Remove tab and task entries (retiredTaskIds preserves tombstone to drop late events)
      set((state) => {
        const remainingTabs = state.tabs.tabs.filter((t) => t.id !== tabId);
        const nextActive =
          state.tabs.activeTabId === tabId
            ? remainingTabs[remainingTabs.length - 1]?.id ?? null
            : state.tabs.activeTabId;

        const nextById = { ...state.tasks.byId };
        const nextByOwner = { ...state.tasks.byOwner };
        for (const tid of taskIds) {
          delete nextById[tid];
        }
        delete nextByOwner[tabId];

        return {
          tabs: { tabs: remainingTabs, activeTabId: nextActive },
          tasks: {
            ...state.tasks,
            byId: nextById,
            byOwner: nextByOwner,
          },
        };
      });
    },

    registerTask(task) {
      set((state) => {
        if (state.tasks.retiredTaskIds[task.taskId]) {
          // Never allow reuse of a retired taskId
          return state;
        }
        const full: TaskView = {
          ...task,
          disposing: false,
          rowsReceived: 0,
          chunksReceived: 0,
          maxChunkBytes: 0,
          terminalReason: null,
        };
        const prevOwnerTasks = state.tasks.byOwner[task.ownerId] ?? [];
        return {
          tasks: {
            ...state.tasks,
            byId: { ...state.tasks.byId, [task.taskId]: full },
            byOwner: {
              ...state.tasks.byOwner,
              [task.ownerId]: [...prevOwnerTasks, task.taskId],
            },
          },
          tabs: {
            ...state.tabs,
            tabs: state.tabs.tabs.map((tab) =>
              tab.id === task.ownerId
                ? {
                    ...tab,
                    activeTaskId: task.taskId,
                    result: emptyResult(),
                  }
                : tab,
            ),
          },
        };
      });
    },

    receiveQueryEvent(event) {
      const current = get();
      if (!shouldAcceptTaskEvent(current.tasks, event.taskId, event.connGeneration)) {
        return false;
      }
      const task = current.tasks.byId[event.taskId];
      if (!task) return false;

      if (event.event === 'chunk') {
        set((state) => {
          const t = state.tasks.byId[event.taskId];
          if (!t || t.disposing) return state;
          const updatedTask: TaskView = {
            ...t,
            rowsReceived: t.rowsReceived + event.rows.length,
            chunksReceived: t.chunksReceived + 1,
            maxChunkBytes: Math.max(t.maxChunkBytes, event.byteSize),
          };
          return {
            tasks: {
              ...state.tasks,
              byId: { ...state.tasks.byId, [event.taskId]: updatedTask },
            },
            tabs: {
              ...state.tabs,
              tabs: state.tabs.tabs.map((tab) => {
                if (tab.id !== t.ownerId || tab.activeTaskId !== event.taskId) {
                  return tab;
                }
                return {
                  ...tab,
                  result: {
                    ...tab.result,
                    columns: event.columns,
                    rows: [...tab.result.rows, ...event.rows],
                    totalRows: tab.result.totalRows + event.rows.length,
                    totalChunks: tab.result.totalChunks + 1,
                    lastError: null,
                  },
                };
              }),
            },
          };
        });
        return true;
      }

      // Terminal event
      set((state) => {
        const t = state.tasks.byId[event.taskId];
        if (!t || t.disposing) return state;
        const terminalStatus = mapTerminalStatus(event.status);
        const updatedTask: TaskView = {
          ...t,
          status: terminalStatus,
          terminalReason: event.reason ?? null,
        };
        return {
          tasks: {
            ...state.tasks,
            byId: { ...state.tasks.byId, [event.taskId]: updatedTask },
            retiredTaskIds: { ...state.tasks.retiredTaskIds, [event.taskId]: true },
          },
          tabs: {
            ...state.tabs,
            tabs: state.tabs.tabs.map((tab) => {
              if (tab.id !== t.ownerId || tab.activeTaskId !== event.taskId) {
                return tab;
              }
              return {
                ...tab,
                result: {
                  ...tab.result,
                  totalRows: event.totalRows,
                  totalChunks: event.totalChunks,
                  lastError:
                    terminalStatus === 'Failed'
                      ? event.reason ?? 'Query execution failed'
                      : tab.result.lastError,
                },
              };
            }),
          },
        };
      });
      return true;
    },

    setTabError(tabId, message) {
      set((state) => ({
        tabs: {
          ...state.tabs,
          tabs: state.tabs.tabs.map((t) =>
            t.id === tabId
              ? { ...t, result: { ...t.result, lastError: message } }
              : t,
          ),
        },
      }));
    },

    async disposeTask(taskId, reason) {
      const task = get().tasks.byId[taskId];
      if (!task) return;

      set((state) => ({
        tasks: {
          ...state.tasks,
          byId: {
            ...state.tasks.byId,
            [taskId]: { ...task, disposing: true, status: 'Cancelling' },
          },
          retiredTaskIds: { ...state.tasks.retiredTaskIds, [taskId]: true },
        },
      }));

      try {
        await cancelAdapter(task, reason);
      } finally {
        set((state) => {
          const nextById = { ...state.tasks.byId };
          delete nextById[taskId];
          const nextByOwner = { ...state.tasks.byOwner };
          if (nextByOwner[task.ownerId]) {
            nextByOwner[task.ownerId] = nextByOwner[task.ownerId].filter((id) => id !== taskId);
          }
          return {
            tasks: { ...state.tasks, byId: nextById, byOwner: nextByOwner },
          };
        });
      }
    },

    recordHistory(entry) {
      const full: RedactedHistoryEntry = {
        ...entry,
        id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: new Date().toISOString(),
      };
      set((state) => ({
        history: [full, ...state.history].slice(0, 200),
      }));
    },

    openModal(modal) {
      set((state) => ({
        security: {
          ...state.security,
          modalStack: [...state.security.modalStack.filter((m) => m !== modal), modal],
        },
      }));
    },

    closeTopModal() {
      set((state) => ({
        security: {
          ...state.security,
          modalStack: state.security.modalStack.slice(0, -1),
        },
      }));
    },

    toggleCommandPalette() {
      set((state) => {
        const stack = state.security.modalStack;
        const top = stack[stack.length - 1];
        if (top === 'commandPalette') {
          return {
            security: { ...state.security, modalStack: stack.slice(0, -1) },
          };
        }
        // Never silently hijack another open modal (e.g. connection/unlock modal)
        if (stack.length > 0) {
          return state;
        }
        return {
          security: { ...state.security, modalStack: ['commandPalette'] },
        };
      });
    },

    setAiEnabled(enabled) {
      set((state) => ({
        security: { ...state.security, aiEnabled: enabled },
      }));
    },

    applyBackendCapability(resp, nowMs = Date.now()) {
      set((state) => ({
        security: {
          ...state.security,
          lastSecurityNotice: `已通过后端签发临时写能力（审计 ${resp.auditId.slice(0, 8)}，${resp.expiresInSeconds}s 后自动复锁）`,
          capabilityByConnId: {
            ...state.security.capabilityByConnId,
            [resp.connId]: {
              token: resp.token,
              connId: resp.connId,
              generation: resp.generation,
              scopes: resp.scopes,
              expiresAtMs: nowMs + resp.expiresInSeconds * 1000,
              auditId: resp.auditId,
              revoked: false,
            },
          },
        },
      }));
    },

    revokeConnectionCapability(connId, notice = '生产环境已恢复只读锁定') {
      set((state) => {
        const existing = state.security.capabilityByConnId[connId];
        return {
          security: {
            ...state.security,
            lastSecurityNotice: notice,
            capabilityByConnId: existing
              ? {
                  ...state.security.capabilityByConnId,
                  [connId]: { ...existing, revoked: true },
                }
              : state.security.capabilityByConnId,
          },
        };
      });
    },
  }));
}

export const useWorkspaceStore = createWorkspaceStore();
