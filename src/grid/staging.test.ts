import { describe, expect, it } from 'vitest';
import type { ValueEnvelopeV2 } from '../ipc/query_v1';
import { createWorkspaceStore } from '../store/workspace';
import {
  buildRowChangesFromSnapshots,
  buildRowPkIdentity,
  reconcileSnapshotsWithRows,
  stageCellEditOnSnapshots,
  type StagedRowSnapshot,
} from './staging';

const intVal = (n: number): ValueEnvelopeV2 => ({
  kind: 'int64',
  text: String(n),
  signed: true,
});
const textVal = (s: string): ValueEnvelopeV2 => ({ kind: 'text', text: s });

describe('R5-01 PK-bound staged edit snapshots & P1-04 per-tab paging', () => {
  const columns = ['id', 'name', 'version'];
  const pkCols = ['id'];

  it('keeps staged edit locked to id=2 even after external insert of id=0 shifts row indices', () => {
    const initialRows: ValueEnvelopeV2[][] = [
      [intVal(1), textVal('first'), intVal(1)],
      [intVal(2), textVal('second'), intVal(1)],
      [intVal(3), textVal('third'), intVal(1)],
    ];

    // Stage edit on row index 1 (id=2)
    let staged: Record<string, StagedRowSnapshot> = {};
    const step1 = stageCellEditOnSnapshots(staged, {
      connId: 'conn-1',
      generation: 1,
      tableName: 'Ledit',
      columns,
      pkCols,
      row: initialRows[1],
      colName: 'name',
      nextVal: textVal('stage-edit-id2'),
    });
    expect(step1.error).toBeUndefined();
    staged = step1.next;

    // External connection inserts id=0 at top, shifting id=1 into index 1 and id=2 into index 2
    const shiftedRows: ValueEnvelopeV2[][] = [
      [intVal(0), textVal('inserted'), intVal(1)],
      [intVal(1), textVal('first'), intVal(1)],
      [intVal(2), textVal('second'), intVal(1)],
      [intVal(3), textVal('third'), intVal(1)],
    ];

    // Index 1 (now id=1) MUST NOT match the staged snapshot
    const id1Key = buildRowPkIdentity(shiftedRows[1], columns, pkCols)!.rowKey;
    const id2Key = buildRowPkIdentity(shiftedRows[2], columns, pkCols)!.rowKey;
    expect(staged[id1Key]).toBeUndefined();
    expect(staged[id2Key]?.edits.name).toEqual(textVal('stage-edit-id2'));

    // Built RowChangeDto strictly targets id=2 with original expectedVersion=1 (NEVER id=1!)
    const built = buildRowChangesFromSnapshots(staged, 'conn-1', 1, 'Ledit');
    expect(built.error).toBeUndefined();
    expect(built.changes).toHaveLength(1);
    expect(built.changes[0]!.primaryKey).toEqual([{ column: 'id', value: intVal(2) }]);
    expect(built.changes[0]!.expectedVersion).toEqual(intVal(1));
    expect(built.changes[0]!.edits).toEqual([{ column: 'name', value: textVal('stage-edit-id2') }]);

    const reconciled = reconcileSnapshotsWithRows(staged, columns, shiftedRows, pkCols);
    expect(reconciled[id2Key]?.state).toBe('matched');
  });

  it('flags missing_from_page when target row is deleted externally and preserves original PK', () => {
    const initialRows: ValueEnvelopeV2[][] = [
      [intVal(1), textVal('first'), intVal(1)],
      [intVal(2), textVal('second'), intVal(1)],
    ];
    const res = stageCellEditOnSnapshots({}, {
      connId: 'conn-1',
      generation: 1,
      tableName: 'Ledit',
      columns,
      pkCols,
      row: initialRows[1],
      colName: 'name',
      nextVal: textVal('updated-2'),
    });
    const id2Key = buildRowPkIdentity(initialRows[1], columns, pkCols)!.rowKey;

    const afterExternalDelete: ValueEnvelopeV2[][] = [[intVal(1), textVal('first'), intVal(1)]];
    const reconciled = reconcileSnapshotsWithRows(res.next, columns, afterExternalDelete, pkCols);
    expect(reconciled[id2Key]?.state).toBe('missing_from_page');

    const built = buildRowChangesFromSnapshots(res.next, 'conn-1', 1, 'Ledit');
    expect(built.changes[0]!.primaryKey).toEqual([{ column: 'id', value: intVal(2) }]);
  });

  it('flags version_or_value_changed and keeps frozen expectedVersion=1 when external writer bumps version to 2', () => {
    const initialRows: ValueEnvelopeV2[][] = [[intVal(2), textVal('second'), intVal(1)]];
    const res = stageCellEditOnSnapshots({}, {
      connId: 'conn-1',
      generation: 1,
      tableName: 'Ledit',
      columns,
      pkCols,
      row: initialRows[0],
      colName: 'name',
      nextVal: textVal('local-edit'),
    });
    const id2Key = buildRowPkIdentity(initialRows[0], columns, pkCols)!.rowKey;

    const afterExternalBump: ValueEnvelopeV2[][] = [[intVal(2), textVal('external'), intVal(2)]];
    const reconciled = reconcileSnapshotsWithRows(res.next, columns, afterExternalBump, pkCols);
    expect(reconciled[id2Key]?.state).toBe('version_or_value_changed');

    // Commit payload MUST keep frozen expectedVersion=1 so backend optimistic lock rejects cleanly
    const built = buildRowChangesFromSnapshots(res.next, 'conn-1', 1, 'Ledit');
    expect(built.changes[0]!.expectedVersion).toEqual(intVal(1));
  });

  it('binds composite primary keys accurately across sort/reorder', () => {
    const compCols = ['tenant_id', 'seq_id', 'label', 'version'];
    const compPks = ['tenant_id', 'seq_id'];
    const rows: ValueEnvelopeV2[][] = [
      [textVal('acme'), intVal(1), textVal('alpha'), intVal(1)],
      [textVal('acme'), intVal(2), textVal('beta'), intVal(1)],
    ];
    const res = stageCellEditOnSnapshots({}, {
      connId: 'conn-1',
      generation: 1,
      tableName: 'items',
      columns: compCols,
      pkCols: compPks,
      row: rows[1],
      colName: 'label',
      nextVal: textVal('beta-updated'),
    });

    // Reverse rows as after DESC sort
    const reversed = [rows[1]!, rows[0]!];
    const built = buildRowChangesFromSnapshots(res.next, 'conn-1', 1, 'items');
    expect(built.changes).toHaveLength(1);
    expect(built.changes[0]!.primaryKey).toEqual([
      { column: 'tenant_id', value: textVal('acme') },
      { column: 'seq_id', value: intVal(2) },
    ]);
    const rec = reconcileSnapshotsWithRows(res.next, compCols, reversed, compPks);
    const key2 = buildRowPkIdentity(rows[1], compCols, compPks)!.rowKey;
    expect(rec[key2]?.state).toBe('matched');
  });

  it('rejects commit if connection generation changed since staging', () => {
    const res = stageCellEditOnSnapshots({}, {
      connId: 'conn-1',
      generation: 1,
      tableName: 'Ledit',
      columns,
      pkCols,
      row: [intVal(2), textVal('second'), intVal(1)],
      colName: 'name',
      nextVal: textVal('x'),
    });
    const built = buildRowChangesFromSnapshots(res.next, 'conn-1', 2, 'Ledit');
    expect(built.error).toContain('#1');
    expect(built.changes).toHaveLength(0);
  });

  it('P1-04: preserves independent pageIndex and prevCursors per grid tab across tab switches', () => {
    const store = createWorkspaceStore(async () => {});
    const tabA = store.getState().openTab({
      kind: 'grid',
      title: 'Dmix',
      connId: 'sqlite-default',
      tableName: 'Dmix',
    });
    const tabB = store.getState().openTab({
      kind: 'grid',
      title: 'Etext',
      connId: 'sqlite-default',
      tableName: 'Etext',
    });

    // Advance Dmix to page 2
    store.getState().updateTabGridState(tabA, (prev) => ({
      ...prev,
      hasInitialized: true,
      pageIndex: 1,
      pageState: { ...prev.pageState, prevCursors: ['0'], cursor: '1' },
    }));

    // Switch to Etext and verify it stays at page 1 independently
    store.getState().setActiveTab(tabB);
    const stateB = store.getState().tabs.tabs.find((t) => t.id === tabB)?.gridState;
    expect(stateB?.pageIndex).toBe(0);
    expect(stateB?.pageState.prevCursors).toEqual([]);

    // Advance Etext to page 2, then switch back to Dmix
    store.getState().updateTabGridState(tabB, (prev) => ({
      ...prev,
      hasInitialized: true,
      pageIndex: 1,
      pageState: { ...prev.pageState, prevCursors: ['0'], cursor: '1' },
    }));
    store.getState().setActiveTab(tabA);

    const stateA = store.getState().tabs.tabs.find((t) => t.id === tabA)?.gridState;
    expect(stateA?.hasInitialized).toBe(true);
    expect(stateA?.pageIndex).toBe(1);
    expect(stateA?.pageState.prevCursors).toEqual(['0']);
  });
});
