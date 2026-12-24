import { describe, expect, it, vi } from 'vitest';
import { selectActiveTabConnection } from './selectors';
import { createWorkspaceStore, type CancelTaskAdapter } from './workspace';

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
});
