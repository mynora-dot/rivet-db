import { describe, expect, it, vi } from 'vitest';
import { selectActiveTabConnection } from './selectors';
import {
  createWorkspaceStore,
  resolveBatchCloseTabIds,
  type CancelTaskAdapter,
} from './workspace';

describe('WorkspaceStore & TaskRegistry (T1-04)', () => {
  it('derives titlebar connection exclusively from active tab across DEV/PROD switches', () => {
    const store = createWorkspaceStore(vi.fn(async () => {}));

    store.getState().registerConnection({
      id: 'prod-pg',
      name: 'Production Postgres',
      engine: 'postgres',
      environment: 'PROD',
      database: 'orders',
      readOnly: true,
    });

    // Initially active tab is DEV SQLite
    expect(selectActiveTabConnection(store.getState())?.environment).toBe('DEV');

    // Selecting PROD connection opens/activates a PROD tab -> selector immediately returns PROD
    const prodTabId = store.getState().selectConnection('prod-pg');
    expect(prodTabId).toBeTruthy();
    expect(selectActiveTabConnection(store.getState())?.id).toBe('prod-pg');
    expect(selectActiveTabConnection(store.getState())?.environment).toBe('PROD');

    // Switching back to original SQLite tab immediately flips selector back to DEV
    store.getState().setActiveTab('tab-sqlite-grid-1');
    expect(selectActiveTabConnection(store.getState())?.id).toBe('sqlite-default');
    expect(selectActiveTabConnection(store.getState())?.environment).toBe('DEV');
  });

  it('closeTab cancels active task, drops late events, and forbids task_id reuse', async () => {
    const cancelSpy = vi.fn<CancelTaskAdapter>(async () => {});
    const store = createWorkspaceStore(cancelSpy);

    const tabId = store.getState().openTab({
      kind: 'sql',
      title: 'Temp Query',
      connId: 'sqlite-default',
      sqlText: 'SELECT 1',
    });

    store.getState().registerTask({
      taskId: 'task-abc',
      connId: 'sqlite-default',
      generation: 1,
      ownerId: tabId,
      protocol: 'query_v1',
      status: 'Running',
    });

    await store.getState().closeTab(tabId);

    // Backend cancel was invoked before cleanup
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy.mock.calls[0]?.[0]?.taskId).toBe('task-abc');

    // Late chunk event arriving after tab closure MUST be dropped
    const acceptedLateChunk = store.getState().receiveQueryEvent({
      event: 'chunk',
      protocolVersion: 1,
      taskId: 'task-abc',
      connId: 'sqlite-default',
      connGeneration: 1,
      seq: 0,
      columns: ['id'],
      rows: [[{ kind: 'int64', text: '1', signed: true }]],
      byteSize: 64,
    });
    expect(acceptedLateChunk).toBe(false);

    // Re-registering retired taskId MUST be ignored
    store.getState().registerTask({
      taskId: 'task-abc',
      connId: 'sqlite-default',
      generation: 1,
      ownerId: 'tab-sqlite-sql-1',
      protocol: 'query_v1',
      status: 'Running',
    });
    expect(store.getState().tasks.byId['task-abc']).toBeUndefined();
  });

  it('bumpConnectionGeneration cancels in-flight tasks and drops stale generation events', async () => {
    const cancelSpy = vi.fn<CancelTaskAdapter>(async () => {});
    const store = createWorkspaceStore(cancelSpy);

    store.getState().registerTask({
      taskId: 'task-gen1',
      connId: 'sqlite-default',
      generation: 1,
      ownerId: 'tab-sqlite-sql-1',
      protocol: 'query_v1',
      status: 'Running',
    });

    const nextGen = await store.getState().bumpConnectionGeneration('sqlite-default', 'reconnect');
    expect(nextGen).toBe(2);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    const acceptedStale = store.getState().receiveQueryEvent({
      event: 'chunk',
      protocolVersion: 1,
      taskId: 'task-gen1',
      connId: 'sqlite-default',
      connGeneration: 1,
      seq: 0,
      columns: ['id'],
      rows: [[{ kind: 'int64', text: '42', signed: true }]],
      byteSize: 64,
    });
    expect(acceptedStale).toBe(false);
  });

  it('rejects and cancels late registerTask if tab closed while startQueryV1 was in flight, and replays early chunks cleanly', async () => {
    const cancelSpy = vi.fn<CancelTaskAdapter>(async () => {});
    const store = createWorkspaceStore(cancelSpy);

    // 1. Race: start begins -> tab closes BEFORE registerTask resolves -> registerTask MUST reject & cancel
    const raceTabId = store.getState().openTab({
      kind: 'sql',
      title: 'Race Tab',
      connId: 'sqlite-default',
      sqlText: 'SELECT 1',
    });
    expect(store.getState().beginTaskStart(raceTabId)).toBe(true);
    await store.getState().closeTab(raceTabId);

    const lateReg = store.getState().registerTask({
      taskId: 'task-race-orphan',
      connId: 'sqlite-default',
      generation: 1,
      ownerId: raceTabId,
      protocol: 'query_v1',
      status: 'Running',
    });
    expect(lateReg.accepted).toBe(false);
    expect(store.getState().tasks.byId['task-race-orphan']).toBeUndefined();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy.mock.calls[0]?.[0]?.taskId).toBe('task-race-orphan');
    expect(
      store.getState().handleStreamEvent(raceTabId, {
        event: 'chunk',
        protocolVersion: 1,
        taskId: 'task-race-orphan',
        connId: 'sqlite-default',
        connGeneration: 1,
        seq: 0,
        columns: ['id'],
        rows: [[{ kind: 'int64', text: '1', signed: true }]],
        byteSize: 64,
      }),
    ).toBe('dropped');

    // 2. Early chunk arrives while beginTaskStart is active -> buffered and drained on registerTask!
    const liveTabId = store.getState().openTab({
      kind: 'sql',
      title: 'Early Event Tab',
      connId: 'sqlite-default',
      sqlText: 'SELECT 1',
    });
    expect(store.getState().beginTaskStart(liveTabId)).toBe(true);
    const verdict = store.getState().handleStreamEvent(liveTabId, {
      event: 'chunk',
      protocolVersion: 1,
      taskId: 'task-early-1',
      connId: 'sqlite-default',
      connGeneration: 1,
      seq: 0,
      columns: ['id'],
      rows: [[{ kind: 'int64', text: '99', signed: true }]],
      byteSize: 64,
    });
    expect(verdict).toBe('buffered');

    const reg = store.getState().registerTask({
      taskId: 'task-early-1',
      connId: 'sqlite-default',
      generation: 1,
      ownerId: liveTabId,
      protocol: 'query_v1',
      status: 'Running',
    });
    store.getState().endTaskStart(liveTabId);
    expect(reg.accepted).toBe(true);
    expect(reg.drainedEvents.length).toBe(1);
    const updatedTab = store.getState().tabs.tabs.find((t) => t.id === liveTabId);
    expect(updatedTab?.result.totalRows).toBe(1);
  });

  it('resolveBatchCloseTabIds computes exact targets for other, right, left, and all scopes', () => {
    const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
    expect(resolveBatchCloseTabIds(list, 'b', 'other')).toEqual(['a', 'c', 'd']);
    expect(resolveBatchCloseTabIds(list, 'b', 'right')).toEqual(['c', 'd']);
    expect(resolveBatchCloseTabIds(list, 'b', 'left')).toEqual(['a']);
    expect(resolveBatchCloseTabIds(list, 'b', 'all')).toEqual(['a', 'b', 'c', 'd']);

    expect(resolveBatchCloseTabIds(list, 'a', 'left')).toEqual([]);
    expect(resolveBatchCloseTabIds(list, 'd', 'right')).toEqual([]);
    expect(resolveBatchCloseTabIds([{ id: 'only' }], 'only', 'other')).toEqual([]);
    expect(resolveBatchCloseTabIds(list, 'missing', 'other')).toEqual([]);
  });

  it('closeTabs cancels in-flight tasks across closed tabs and updates activeTabId safely', async () => {
    const cancelSpy = vi.fn<CancelTaskAdapter>(async () => {});
    const store = createWorkspaceStore(cancelSpy);

    const tabA = store.getState().tabs.tabs[0]!.id;
    const tabB = store.getState().tabs.tabs[1]!.id;
    const tabC = store.getState().openTab({
      kind: 'sql',
      title: 'Query C',
      connId: 'sqlite-default',
      sqlText: 'SELECT 3',
    });
    const tabD = store.getState().openTab({
      kind: 'sql',
      title: 'Query D',
      connId: 'sqlite-default',
      sqlText: 'SELECT 4',
    });

    // Active tab is D; register running tasks on C and D
    store.getState().registerTask({
      taskId: 'task-c',
      connId: 'sqlite-default',
      generation: 1,
      ownerId: tabC,
      protocol: 'query_v1',
      status: 'Running',
    });
    store.getState().registerTask({
      taskId: 'task-d',
      connId: 'sqlite-default',
      generation: 1,
      ownerId: tabD,
      protocol: 'query_v1',
      status: 'Running',
    });

    // Close right of tabB -> closes C and D; active tab was D, so preferredActiveTabId (tabB) activates
    const rightIds = resolveBatchCloseTabIds(store.getState().tabs.tabs, tabB, 'right');
    await store.getState().closeTabs(rightIds, tabB);

    expect(store.getState().tabs.tabs.map((t) => t.id)).toEqual([tabA, tabB]);
    expect(store.getState().tabs.activeTabId).toBe(tabB);
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(
      store.getState().receiveQueryEvent({
        event: 'chunk',
        protocolVersion: 1,
        taskId: 'task-c',
        connId: 'sqlite-default',
        connGeneration: 1,
        seq: 0,
        columns: ['id'],
        rows: [[{ kind: 'int64', text: '1', signed: true }]],
        byteSize: 32,
      }),
    ).toBe(false);

    // Close all -> activeTabId becomes null
    await store.getState().closeTabs([tabA, tabB]);
    expect(store.getState().tabs.tabs).toEqual([]);
    expect(store.getState().tabs.activeTabId).toBeNull();
  });

  it('restoreTabs replaces initial placeholder tabs and deduplicates repeated entries', () => {
    const store = createWorkspaceStore(vi.fn(async () => {}));
    // Initial store has 2 default placeholder tabs
    expect(store.getState().tabs.tabs.length).toBe(2);

    store.getState().restoreTabs(
      [
        { kind: 'grid', title: 'orders', connId: 'sqlite-default', tableName: 'orders' },
        { kind: 'sql', title: 'SQL 控制台', connId: 'sqlite-default', sqlText: 'SELECT 1;' },
        { kind: 'grid', title: 'orders', connId: 'sqlite-default', tableName: 'orders' },
        { kind: 'sql', title: 'SQL 控制台', connId: 'sqlite-default', sqlText: 'SELECT 1;' },
        { kind: 'sql', title: '新查询', connId: 'sqlite-default', sqlText: 'SELECT * FROM new_table;' },
      ],
      4,
    );

    const { tabs, activeTabId } = store.getState().tabs;
    expect(tabs.map((t) => t.title)).toEqual(['orders', 'SQL 控制台', '新查询']);
    expect(tabs.find((t) => t.id === activeTabId)?.title).toBe('新查询');
  });

  it('reorderTab moves a tab cleanly while preserving activeTabId and ignoring out-of-range indices', () => {
    const store = createWorkspaceStore(vi.fn(async () => {}));
    const thirdId = store.getState().openTab({
      kind: 'sql',
      title: '第三标签',
      connId: 'sqlite-default',
      sqlText: 'SELECT 3;',
    });

    store.getState().reorderTab(2, 0);
    expect(store.getState().tabs.tabs.map((t) => t.title)).toEqual([
      '第三标签',
      'orders',
      'SQL 控制台',
    ]);
    expect(store.getState().tabs.activeTabId).toBe(thirdId);

    // Out-of-range reorder is a no-op
    store.getState().reorderTab(-1, 1);
    store.getState().reorderTab(0, 99);
    expect(store.getState().tabs.tabs.map((t) => t.title)).toEqual([
      '第三标签',
      'orders',
      'SQL 控制台',
    ]);
  });
});
