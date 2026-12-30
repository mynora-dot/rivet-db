import type { WriteNotice } from '../ipc/writeOutcome';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import {
  createInitialKeysetState,
  type KeysetPageState,
  type PageSize,
} from '../grid/keyset';
import { useSettingsStore } from './settings';
import type { FilterCombinator, GridFilterCondition } from '../grid/filters';
import type { StagedInsertRow, StagedRowSnapshot } from '../grid/staging';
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
  MAX_EARLY_EVENTS_PER_TASK,
  shouldAcceptTaskEvent,
  type TaskRegistrySlice,
  type TaskView,
} from './taskRegistry';

export type TabKind = 'grid' | 'sql' | 'schema' | 'object' | 'er' | 'diff' | 'redis' | 'ops' | 'spike1';

export type BatchCloseTabScope = 'other' | 'right' | 'left' | 'all';

export function resolveBatchCloseTabIds(
  tabs: ReadonlyArray<Pick<TabView, 'id'>>,
  targetTabId: string,
  scope: BatchCloseTabScope,
): string[] {
  if (scope === 'all') {
    return tabs.map((t) => t.id);
  }
  const idx = tabs.findIndex((t) => t.id === targetTabId);
  if (idx === -1) return [];
  if (scope === 'other') {
    return tabs.filter((t) => t.id !== targetTabId).map((t) => t.id);
  }
  if (scope === 'right') {
    return tabs.slice(idx + 1).map((t) => t.id);
  }
  return tabs.slice(0, idx).map((t) => t.id);
}

export interface QueryResultSnapshot {
  columns: string[];
  rows: ValueEnvelopeV2[][];
  totalRows: number;
  totalChunks: number;
  lastError: string | null;
  elapsedMs: number;
}

export type GridFilterOp = '=' | '!=' | '>' | '<' | 'LIKE' | 'IS NULL' | 'IS NOT NULL';

export interface GridTabState {
  pageState: KeysetPageState;
  pageIndex: number;
  appliedWhereSql: string | null;
  filterCol: string;
  filterOp: GridFilterOp;
  filterVal: string;
  filterConditions: GridFilterCondition[];
  filterCombinator: FilterCombinator;
  exactTotalRows: number | null;
  lastLoadedAtMs: number | null;
  hasInitialized: boolean;
  verificationRequired?: string;
  stagedRows: Record<string, StagedRowSnapshot>;
  insertedRows: StagedInsertRow[];
}

export function createInitialGridTabState(defaultLimit: PageSize = 500): GridTabState {
  return {
    pageState: createInitialKeysetState(defaultLimit),
    pageIndex: 0,
    appliedWhereSql: null,
    filterCol: '',
    filterOp: '=',
    filterVal: '',
    filterConditions: [],
    filterCombinator: 'AND',
    exactTotalRows: null,
    lastLoadedAtMs: null,
    hasInitialized: false,
    stagedRows: {},
    insertedRows: [],
  };
}

export interface TabObjectMeta {
  kind: 'table' | 'view' | 'index' | 'trigger' | 'function' | 'procedure';
  schema?: string | null;
  name: string;
  tableName?: string | null;
}

export type SqlReview = 'incomplete' | 'history';

export type SchemaDesignerSection =
  | 'columns'
  | 'indexes'
  | 'fks'
  | 'checks'
  | 'triggers'
  | 'options'
  | 'comment'
  | 'sql';

export interface TabView {
  id: string;
  kind: TabKind;
  title: string;
  connId: string;
  tableName?: string;
  schemaMode?: 'create' | 'alter';
  schemaSection?: SchemaDesignerSection;
  objectMeta?: TabObjectMeta;
  sqlText: string;
  sqlReview?: SqlReview;
  savedQueryId?: string;
  gridState?: GridTabState;
  writeNotice?: WriteNotice;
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
  removeConnection(connId: string): void;
  bumpConnectionGeneration(connId: string, reason?: string): Promise<number>;

  openTab(input: {
    id?: string;
    kind: TabKind;
    title: string;
    connId: string;
    tableName?: string;
    schemaMode?: 'create' | 'alter';
    schemaSection?: SchemaDesignerSection;
    objectMeta?: TabObjectMeta;
    sqlText?: string;
    sqlReview?: SqlReview;
    savedQueryId?: string;
  }): string;
  restoreTabs(
    specs: ReadonlyArray<{
      kind: TabKind;
      title: string;
      connId: string;
      tableName?: string;
      schemaMode?: 'create' | 'alter';
      objectMeta?: TabObjectMeta;
      sqlText?: string;
      sqlReview?: SqlReview;
      savedQueryId?: string;
    }>,
    activeIndex?: number,
  ): void;
  selectConnection(connId: string): string | null;
  setActiveTab(tabId: string): void;
  setTabConnection(tabId: string, connId: string): void;
  updateTabSql(tabId: string, sqlText: string): void;
  markSqlReviewed(tabId: string, reviewedText: string): void;
  setTabSavedQuery(tabId: string, savedQueryId: string | undefined, title?: string): void;
  setWriteNotice(tabId: string, notice?: WriteNotice): void;
  updateTabGridState(tabId: string, updater: (prev: GridTabState) => GridTabState): void;
  closeTab(tabId: string): Promise<void>;
  closeTabs(tabIds: string[], preferredActiveTabId?: string): Promise<void>;
  reorderTab(fromIndex: number, toIndex: number): void;

  beginTaskStart(ownerId: string): boolean;
  endTaskStart(ownerId: string): void;
  registerTask(
    task: Omit<
      TaskView,
      'disposing' | 'rowsReceived' | 'chunksReceived' | 'maxChunkBytes' | 'terminalReason'
    >,
  ): { accepted: boolean; drainedEvents: QueryStreamEventV1[] };
  handleStreamEvent(ownerId: string, event: QueryStreamEventV1): 'accepted' | 'buffered' | 'dropped';
  receiveQueryEvent(event: QueryStreamEventV1): boolean;
  setTabError(tabId: string, message: string | null): void;
  disposeTask(taskId: string, reason: string): Promise<void>;

  recordHistory(entry: Omit<RedactedHistoryEntry, 'id' | 'createdAt'>): void;

  openModal(modal: ModalKind): void;
  closeTopModal(): void;
  toggleCommandPalette(): void;
  setAiEnabled(enabled: boolean): void;
  setSecurityNotice(notice: string | null): void;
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
    title: 'orders',
    connId: DEFAULT_SQLITE_CONNECTION.id,
    tableName: 'orders',
    sqlText: 'SELECT * FROM orders ORDER BY id ASC LIMIT 500',
    gridState: createInitialGridTabState(),
    activeTaskId: null,
    result: emptyResult(),
  };

  const initialSqlTab: TabView = {
    id: 'tab-sqlite-sql-1',
    kind: 'sql',
    title: 'SQL 控制台',
    connId: DEFAULT_SQLITE_CONNECTION.id,
    sqlText:
      'SELECT o.id, o.snowflake_id, o.order_no, u.username, o.total_amount, o.status\nFROM orders o\nJOIN users u ON u.id = o.user_id\nORDER BY o.id ASC\nLIMIT 100;',
    activeTaskId: null,
    result: emptyResult(),
  };

  return create<WorkspaceStore>((set, get) => ({
    connections: createInitialConnectionSlice(),
    tabs: {
      tabs: [initialTab, initialSqlTab],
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
            [conn.id]: Math.max(state.connections.generationById[conn.id] ?? 0, generation),
          },
        },
      }));
    },

    removeConnection(connId) {
      set((state) => {
        const nextById = { ...state.connections.byId };
        const nextGenById = { ...state.connections.generationById };
        delete nextById[connId];
        delete nextGenById[connId];
        const remainingTabs = state.tabs.tabs.filter((t) => t.connId !== connId);
        const activeStillExists = remainingTabs.some((t) => t.id === state.tabs.activeTabId);
        return {
          connections: {
            byId: nextById,
            generationById: nextGenById,
          },
          tabs: {
            tabs: remainingTabs,
            activeTabId: activeStillExists
              ? state.tabs.activeTabId
              : remainingTabs[0]?.id ?? null,
          },
        };
      });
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
        schemaMode: input.schemaMode,
        schemaSection: input.schemaSection,
        objectMeta: input.objectMeta,
        sqlText: input.sqlText ?? 'SELECT 1;',
        savedQueryId: input.savedQueryId,
        sqlReview: input.sqlReview,
        gridState:
          input.kind === 'grid'
            ? createInitialGridTabState(useSettingsStore.getState().settings.gridDefaultPageSize)
            : undefined,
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

    restoreTabs(specs, activeIndex = 0) {
      if (specs.length === 0) return;
      const seenKeys = new Set<string>();
      const restoredTabs: TabView[] = [];
      let mappedActiveId: string | null = null;

      specs.forEach((spec, idx) => {
        const dedupeKey = [
          spec.kind,
          spec.connId,
          spec.title,
          spec.tableName ?? '',
          spec.schemaMode ?? '',
          spec.objectMeta?.kind ?? '',
          spec.objectMeta?.name ?? '',
          spec.savedQueryId ?? '',
          spec.sqlReview ?? '',
          (spec.sqlText ?? '').trim(),
        ].join('\u0001');
        if (seenKeys.has(dedupeKey)) {
          return;
        }
        seenKeys.add(dedupeKey);
        const id = nextTabId(`tab-${spec.kind}`);
        const tab: TabView = {
          id,
          kind: spec.kind,
          title: spec.title,
          connId: spec.connId,
          tableName: spec.tableName,
          schemaMode: spec.schemaMode,
          objectMeta: spec.objectMeta,
          sqlText: spec.sqlText ?? 'SELECT 1;',
          savedQueryId: spec.savedQueryId,
          sqlReview: spec.sqlReview,
          gridState: spec.kind === 'grid' ? createInitialGridTabState() : undefined,
          activeTaskId: null,
          result: emptyResult(),
        };
        restoredTabs.push(tab);
        if (idx === activeIndex) {
          mappedActiveId = id;
        }
      });

      if (restoredTabs.length === 0) return;
      const fallbackIdx = Math.max(0, Math.min(activeIndex, restoredTabs.length - 1));
      set({
        tabs: {
          tabs: restoredTabs,
          activeTabId: mappedActiveId ?? restoredTabs[fallbackIdx]!.id,
        },
      });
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

    reorderTab(fromIndex, toIndex) {
      set((state) => {
        const list = state.tabs.tabs;
        if (
          fromIndex === toIndex ||
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= list.length ||
          toIndex >= list.length
        ) {
          return state;
        }
        const next = [...list];
        const [moved] = next.splice(fromIndex, 1);
        if (!moved) return state;
        next.splice(toIndex, 0, moved);
        return {
          tabs: {
            ...state.tabs,
            tabs: next,
          },
        };
      });
    },

    setTabConnection(tabId, connId) {
      set((state) => {
        const nextConn = state.connections.byId[connId];
        if (!nextConn) return state;
        return {
          tabs: {
            ...state.tabs,
            tabs: state.tabs.tabs.map((t) => {
              if (t.id !== tabId) return t;
              const shouldSyncTitle =
                t.kind === 'sql' && !t.savedQueryId && t.title.endsWith(' · 查询');
              return {
                ...t,
                connId,
                activeTaskId: null,
                title: shouldSyncTitle ? `${nextConn.name} · 查询` : t.title,
              };
            }),
          },
        };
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

    markSqlReviewed(tabId, reviewedText) {
      set((state) => ({ tabs: { ...state.tabs, tabs: state.tabs.tabs.map((tab) => {
        if (tab.id !== tabId || tab.sqlText !== reviewedText || !reviewedText.trim()) return tab;
        if (tab.sqlReview === 'history' && reviewedText.includes('?')) return tab;
        return { ...tab, sqlReview: undefined };
      }) } }));
    },

    setTabSavedQuery(tabId, savedQueryId, title) {
      set((state) => ({
        tabs: {
          ...state.tabs,
          tabs: state.tabs.tabs.map((t) =>
            t.id === tabId
              ? { ...t, savedQueryId, title: title !== undefined ? title : t.title }
              : t,
          ),
        },
      }));
    },

    setWriteNotice(tabId, notice) {
      set((state) => ({ tabs: { ...state.tabs, tabs: state.tabs.tabs.map((t) =>
        t.id === tabId ? { ...t, writeNotice: notice } : t,
      ) } }));
    },

    updateTabGridState(tabId, updater) {
      set((state) => ({
        tabs: {
          ...state.tabs,
          tabs: state.tabs.tabs.map((t) => {
            if (t.id !== tabId) return t;
            const prev = t.gridState ?? createInitialGridTabState();
            return { ...t, gridState: updater(prev) };
          }),
        },
      }));
    },

    async closeTab(tabId) {
      const ownedTaskIds = get().tasks.byOwner[tabId] ?? [];
      const tab = get().tabs.tabs.find((t) => t.id === tabId);
      const taskIds = new Set<string>(ownedTaskIds);
      if (tab?.activeTaskId) taskIds.add(tab.activeTaskId);

      // Step 1: Mark owner closed AND all tasks bound to this tab as disposing & retired immediately
      // so any in-flight `startQueryV1` resolving after closeTab is rejected & cancelled!
      const toCancel: TaskView[] = [];
      set((state) => {
        const nextById = { ...state.tasks.byId };
        const nextRetired = { ...state.tasks.retiredTaskIds };
        const nextPending = { ...state.tasks.pendingOwners };
        delete nextPending[tabId];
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
            closedOwners: { ...state.tasks.closedOwners, [tabId]: true },
            pendingOwners: nextPending,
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

    async closeTabs(tabIds, preferredActiveTabId) {
      const targetIdSet = new Set(tabIds);
      if (targetIdSet.size === 0) return;

      const snapshot = get();
      const taskIds = new Set<string>();
      for (const tabId of targetIdSet) {
        const ownedTaskIds = snapshot.tasks.byOwner[tabId] ?? [];
        for (const tid of ownedTaskIds) taskIds.add(tid);
      }
      for (const tab of snapshot.tabs.tabs) {
        if (targetIdSet.has(tab.id) && tab.activeTaskId) {
          taskIds.add(tab.activeTaskId);
        }
      }

      const toCancel: TaskView[] = [];
      set((state) => {
        const nextById = { ...state.tasks.byId };
        const nextRetired = { ...state.tasks.retiredTaskIds };
        const nextPending = { ...state.tasks.pendingOwners };
        const nextClosed = { ...state.tasks.closedOwners };

        for (const tabId of targetIdSet) {
          delete nextPending[tabId];
          nextClosed[tabId] = true;
        }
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
            closedOwners: nextClosed,
            pendingOwners: nextPending,
          },
        };
      });

      await Promise.allSettled(
        toCancel.map((task) => cancelAdapter(task, `tab '${task.ownerId}' closed`)),
      );

      set((state) => {
        const prevActiveIdx = state.tabs.tabs.findIndex((t) => t.id === state.tabs.activeTabId);
        const remainingTabs = state.tabs.tabs.filter((t) => !targetIdSet.has(t.id));

        let nextActive: string | null = null;
        if (
          state.tabs.activeTabId &&
          remainingTabs.some((t) => t.id === state.tabs.activeTabId)
        ) {
          nextActive = state.tabs.activeTabId;
        } else if (
          preferredActiveTabId &&
          remainingTabs.some((t) => t.id === preferredActiveTabId)
        ) {
          nextActive = preferredActiveTabId;
        } else if (remainingTabs.length > 0) {
          const fallbackIdx =
            prevActiveIdx >= 0
              ? Math.min(prevActiveIdx, remainingTabs.length - 1)
              : remainingTabs.length - 1;
          nextActive = remainingTabs[fallbackIdx]?.id ?? null;
        }

        const nextById = { ...state.tasks.byId };
        const nextByOwner = { ...state.tasks.byOwner };
        for (const tid of taskIds) {
          delete nextById[tid];
        }
        for (const tabId of targetIdSet) {
          delete nextByOwner[tabId];
        }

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

    beginTaskStart(ownerId) {
      const state = get();
      if (state.tasks.closedOwners[ownerId]) return false;
      if (!state.tabs.tabs.some((t) => t.id === ownerId)) return false;
      set((s) => ({
        tasks: {
          ...s.tasks,
          pendingOwners: {
            ...s.tasks.pendingOwners,
            [ownerId]: (s.tasks.pendingOwners[ownerId] ?? 0) + 1,
          },
        },
      }));
      return true;
    },

    endTaskStart(ownerId) {
      set((s) => {
        const cur = s.tasks.pendingOwners[ownerId] ?? 0;
        const nextPending = { ...s.tasks.pendingOwners };
        if (cur <= 1) {
          delete nextPending[ownerId];
        } else {
          nextPending[ownerId] = cur - 1;
        }
        return {
          tasks: { ...s.tasks, pendingOwners: nextPending },
        };
      });
    },

    registerTask(task) {
      const state = get();
      const tabExists = state.tabs.tabs.some((t) => t.id === task.ownerId);
      const currentGen = state.connections.generationById[task.connId];
      const genMatches = currentGen === undefined || currentGen === task.generation;
      const isRetired = Boolean(state.tasks.retiredTaskIds[task.taskId]);
      const isOwnerClosed = Boolean(state.tasks.closedOwners[task.ownerId]);

      if (isRetired || isOwnerClosed || !tabExists || !genMatches) {
        // Reject late registration after tab close or generation bump AND immediately cancel backend task
        set((s) => {
          const nextEarly = { ...s.tasks.earlyEvents };
          delete nextEarly[task.taskId];
          return {
            tasks: {
              ...s.tasks,
              retiredTaskIds: { ...s.tasks.retiredTaskIds, [task.taskId]: true },
              earlyEvents: nextEarly,
            },
          };
        });
        if (!isRetired) {
          const orphanTask: TaskView = {
            ...task,
            disposing: true,
            status: 'Cancelling',
            rowsReceived: 0,
            chunksReceived: 0,
            maxChunkBytes: 0,
            terminalReason: null,
          };
          void cancelAdapter(orphanTask, 'tab closed or generation stale before task registration').catch(
            () => {},
          );
        }
        return { accepted: false, drainedEvents: [] };
      }

      const buffered = state.tasks.earlyEvents[task.taskId] ?? [];
      set((s) => {
        const full: TaskView = {
          ...task,
          disposing: false,
          rowsReceived: 0,
          chunksReceived: 0,
          maxChunkBytes: 0,
          terminalReason: null,
        };
        const prevOwnerTasks = s.tasks.byOwner[task.ownerId] ?? [];
        const nextEarly = { ...s.tasks.earlyEvents };
        delete nextEarly[task.taskId];
        return {
          tasks: {
            ...s.tasks,
            byId: { ...s.tasks.byId, [task.taskId]: full },
            byOwner: {
              ...s.tasks.byOwner,
              [task.ownerId]: [...prevOwnerTasks, task.taskId],
            },
            earlyEvents: nextEarly,
          },
          tabs: {
            ...s.tabs,
            tabs: s.tabs.tabs.map((tab) =>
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

      // Replay any early channel events that arrived before `startQueryV1` resolved
      const drainedEvents: QueryStreamEventV1[] = [];
      for (const ev of buffered) {
        if (get().receiveQueryEvent(ev)) {
          drainedEvents.push(ev);
        }
      }
      return { accepted: true, drainedEvents };
    },

    handleStreamEvent(ownerId, event) {
      const current = get();
      if (
        current.tasks.retiredTaskIds[event.taskId] ||
        current.tasks.closedOwners[ownerId] ||
        !current.tabs.tabs.some((t) => t.id === ownerId)
      ) {
        return 'dropped';
      }
      if (current.tasks.byId[event.taskId]) {
        return get().receiveQueryEvent(event) ? 'accepted' : 'dropped';
      }
      if ((current.tasks.pendingOwners[ownerId] ?? 0) > 0) {
        const existing = current.tasks.earlyEvents[event.taskId] ?? [];
        if (existing.length < MAX_EARLY_EVENTS_PER_TASK) {
          set((s) => ({
            tasks: {
              ...s.tasks,
              earlyEvents: {
                ...s.tasks.earlyEvents,
                [event.taskId]: [...(s.tasks.earlyEvents[event.taskId] ?? []), event],
              },
            },
          }));
          return 'buffered';
        }
      }
      return 'dropped';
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
                gridState: terminalStatus === 'Completed' && tab.gridState?.verificationRequired &&
                  !tab.gridState.insertedRows.length && !Object.keys(tab.gridState.stagedRows).length
                  ? { ...tab.gridState, verificationRequired: undefined } : tab.gridState,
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

    setSecurityNotice(notice) {
      set((state) => ({
        security: { ...state.security, lastSecurityNotice: notice },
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
