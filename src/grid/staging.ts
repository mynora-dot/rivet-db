import type { RowChangeDto, ValueEnvelopeV2 } from '../ipc/query_v1';

/**
 * Frozen row snapshot captured at the exact moment a row is first staged for edit or deletion.
 * Keyed strictly by canonical typed primary key identity (NEVER by mutable viewport row index!).
 * Guarantees that external inserts/deletes/sorts/refreshes can never shift a staged edit onto
 * a different primary key or silently adopt a newer server version.
 */
export interface StagedInsertRow {
  tempId: string;
  connId: string;
  generation: number;
  tableName: string;
  cells: Record<string, ValueEnvelopeV2>;
}

export interface StagedRowSnapshot {
  rowKey: string;
  connId: string;
  generation: number;
  tableName: string;
  primaryKey: Array<{ column: string; value: ValueEnvelopeV2 }>;
  versionColumn: string | null;
  expectedVersion: ValueEnvelopeV2 | null;
  /** Original cell values captured when the row was first staged (column name -> envelope). */
  originalCells: Record<string, ValueEnvelopeV2>;
  /** Pending column edits (column name -> new envelope). */
  edits: Record<string, ValueEnvelopeV2>;
  /** Whether the entire row is staged for deletion. */
  deleted: boolean;
}

export interface RowPkIdentity {
  rowKey: string;
  primaryKey: Array<{ column: string; value: ValueEnvelopeV2 }>;
}

export interface ReconciledSnapshotStatus {
  rowKey: string;
  state: 'matched' | 'version_or_value_changed' | 'missing_from_page';
  reason?: string;
}

export function envelopesEqual(a: ValueEnvelopeV2 | undefined, b: ValueEnvelopeV2 | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind === 'null' && b.kind === 'null') return true;
  if (a.kind !== b.kind) return false;
  if ('text' in a && 'text' in b) return a.text === b.text;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Computes a deterministic, collision-free primary key identity for a grid row.
 * Returns `null` if any primary key column is missing or NULL (such rows cannot be safely edited).
 */
export function buildRowPkIdentity(
  row: ValueEnvelopeV2[] | undefined,
  columns: string[],
  pkCols: string[],
): RowPkIdentity | null {
  if (!row || pkCols.length === 0) return null;
  const primaryKey: Array<{ column: string; value: ValueEnvelopeV2 }> = [];
  const keyParts: Array<[string, string, string]> = [];

  for (const pkName of pkCols) {
    const idx = columns.findIndex((c) => c === pkName);
    if (idx < 0) return null;
    const cell = row[idx];
    if (!cell || cell.kind === 'null') return null;
    primaryKey.push({ column: pkName, value: cell });
    const repr = 'text' in cell ? cell.text : JSON.stringify(cell);
    keyParts.push([pkName, cell.kind, repr]);
  }

  return {
    rowKey: JSON.stringify(keyParts),
    primaryKey,
  };
}

function captureFrozenSnapshot(params: {
  connId: string;
  generation: number;
  tableName: string;
  columns: string[];
  row: ValueEnvelopeV2[];
  pkIdentity: RowPkIdentity;
}): StagedRowSnapshot {
  const { connId, generation, tableName, columns, row, pkIdentity } = params;
  const originalCells: Record<string, ValueEnvelopeV2> = {};
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    const cell = row[i];
    if (col && cell) {
      originalCells[col] = cell;
    }
  }

  const versionColIdx = columns.findIndex((c) => c.toLowerCase() === 'version');
  const verCell = versionColIdx >= 0 ? row[versionColIdx] : undefined;
  const useVersionLock = Boolean(
    verCell && (verCell.kind === 'int64' || verCell.kind === 'uInt64'),
  );

  return {
    rowKey: pkIdentity.rowKey,
    connId,
    generation,
    tableName,
    primaryKey: pkIdentity.primaryKey,
    versionColumn: useVersionLock ? columns[versionColIdx]! : null,
    expectedVersion: useVersionLock && verCell ? verCell : null,
    originalCells,
    edits: {},
    deleted: false,
  };
}

/**
 * Stages a cell edit bound strictly to the row's frozen PK + version snapshot.
 * If the row already has a snapshot, its frozen PK, version, and original values are NEVER replaced.
 */
export function stageCellEditOnSnapshots(
  prev: Record<string, StagedRowSnapshot>,
  params: {
    connId: string;
    generation: number;
    tableName: string;
    columns: string[];
    pkCols: string[];
    row: ValueEnvelopeV2[] | undefined;
    colName: string;
    nextVal: ValueEnvelopeV2;
  },
): { next: Record<string, StagedRowSnapshot>; error?: string } {
  const pkIdentity = buildRowPkIdentity(params.row, params.columns, params.pkCols);
  if (!pkIdentity || !params.row) {
    return {
      next: prev,
      error: '该行缺少完整非空主键，无法安全暂存修改',
    };
  }

  const existing = prev[pkIdentity.rowKey];
  const base =
    existing ??
    captureFrozenSnapshot({
      connId: params.connId,
      generation: params.generation,
      tableName: params.tableName,
      columns: params.columns,
      row: params.row,
      pkIdentity,
    });

  const origCell = base.originalCells[params.colName];
  const nextEdits = { ...base.edits };
  if (envelopesEqual(origCell, params.nextVal)) {
    delete nextEdits[params.colName];
  } else {
    nextEdits[params.colName] = params.nextVal;
  }

  const next = { ...prev };
  if (!base.deleted && Object.keys(nextEdits).length === 0) {
    delete next[pkIdentity.rowKey];
  } else {
    next[pkIdentity.rowKey] = {
      ...base,
      edits: nextEdits,
    };
  }
  return { next };
}

/**
 * Toggles staged deletion bound strictly to the row's frozen PK + version snapshot.
 */
export function toggleStageDeleteOnSnapshots(
  prev: Record<string, StagedRowSnapshot>,
  params: {
    connId: string;
    generation: number;
    tableName: string;
    columns: string[];
    pkCols: string[];
    row: ValueEnvelopeV2[] | undefined;
  },
): { next: Record<string, StagedRowSnapshot>; error?: string } {
  const pkIdentity = buildRowPkIdentity(params.row, params.columns, params.pkCols);
  if (!pkIdentity || !params.row) {
    return {
      next: prev,
      error: '该行缺少完整非空主键，无法安全标记删除',
    };
  }

  const existing = prev[pkIdentity.rowKey];
  const base =
    existing ??
    captureFrozenSnapshot({
      connId: params.connId,
      generation: params.generation,
      tableName: params.tableName,
      columns: params.columns,
      row: params.row,
      pkIdentity,
    });

  const nextDeleted = !base.deleted;
  const next = { ...prev };
  if (!nextDeleted && Object.keys(base.edits).length === 0) {
    delete next[pkIdentity.rowKey];
  } else {
    next[pkIdentity.rowKey] = {
      ...base,
      deleted: nextDeleted,
    };
  }
  return { next };
}

export function countStagedChanges(
  stagedRows: Record<string, StagedRowSnapshot>,
  insertedRows: StagedInsertRow[] = [],
): {
  insertedRows: number;
  editedCells: number;
  deletedRows: number;
  total: number;
} {
  let editedCells = 0;
  let deletedRows = 0;
  for (const snap of Object.values(stagedRows)) {
    if (snap.deleted) {
      deletedRows += 1;
    } else {
      editedCells += Object.keys(snap.edits).length;
    }
  }
  const insertedCount = insertedRows.length;
  return {
    insertedRows: insertedCount,
    editedCells,
    deletedRows,
    total: insertedCount + editedCells + deletedRows,
  };
}

/**
 * Builds parameterized INSERT `RowChangeDto[]` from staged insert draft rows.
 */
export function buildInsertChangesFromDrafts(
  insertedRows: StagedInsertRow[],
  currentConnId: string,
  currentGeneration: number,
  currentTableName: string,
  pkCols: string[],
): { changes: RowChangeDto[]; error?: string } {
  const changes: RowChangeDto[] = [];
  for (const draft of insertedRows) {
    if (draft.connId !== currentConnId || draft.generation !== currentGeneration) {
      return {
        changes: [],
        error: `新增行绑定的连接代次 (#${draft.generation}) 与当前连接代次 (#${currentGeneration}) 不一致，已阻止提交`,
      };
    }
    if (draft.tableName !== currentTableName) {
      return {
        changes: [],
        error: `新增行绑定的表 (${draft.tableName}) 与当前表 (${currentTableName}) 不一致，已阻止提交`,
      };
    }
    const edits = Object.entries(draft.cells).map(([column, value]) => ({ column, value }));
    if (edits.length === 0) {
      return {
        changes: [],
        error: '存在空的新增行，请至少填写一个字段值或删除该新增行',
      };
    }
    const primaryKey = pkCols
      .filter((c) => draft.cells[c] && draft.cells[c]!.kind !== 'null')
      .map((c) => ({ column: c, value: draft.cells[c]! }));
    changes.push({
      primaryKey,
      versionColumn: null,
      expectedVersion: null,
      expectedValues: [],
      edits,
      delete: false,
      insert: true,
    });
  }
  return { changes };
}

/**
 * Builds optimistic-lock `RowChangeDto[]` EXCLUSIVELY from frozen `StagedRowSnapshot` records.
 * Never reads live `tab.result.rows[rowIndex]`, guaranteeing zero PK drift across refreshes or sorts.
 */
export function buildRowChangesFromSnapshots(
  stagedRows: Record<string, StagedRowSnapshot>,
  currentConnId: string,
  currentGeneration: number,
  currentTableName: string,
): { changes: RowChangeDto[]; error?: string } {
  const changes: RowChangeDto[] = [];
  const snapshots = Object.values(stagedRows).sort((a, b) => a.rowKey.localeCompare(b.rowKey));

  for (const snap of snapshots) {
    if (snap.connId !== currentConnId || snap.generation !== currentGeneration) {
      return {
        changes: [],
        error: `暂存变更绑定的连接代次 (#${snap.generation}) 与当前连接代次 (#${currentGeneration}) 不一致，已阻止提交`,
      };
    }
    if (snap.tableName !== currentTableName) {
      return {
        changes: [],
        error: `暂存变更绑定的表 (${snap.tableName}) 与当前表 (${currentTableName}) 不一致，已阻止提交`,
      };
    }

    const useVersionLock = Boolean(snap.versionColumn && snap.expectedVersion);
    const pkNameSet = new Set(snap.primaryKey.map((k) => k.column));

    if (snap.deleted) {
      const expectedValues = useVersionLock
        ? []
        : Object.entries(snap.originalCells)
            .filter(([col]) => !pkNameSet.has(col))
            .map(([column, value]) => ({ column, value }));
      changes.push({
        primaryKey: snap.primaryKey,
        versionColumn: useVersionLock ? snap.versionColumn : null,
        expectedVersion: useVersionLock ? snap.expectedVersion : null,
        expectedValues,
        edits: [],
        delete: true,
      });
    } else {
      const editEntries = Object.entries(snap.edits);
      if (editEntries.length === 0) continue;
      const edits: Array<{ column: string; value: ValueEnvelopeV2 }> = [];
      const expectedValues: Array<{ column: string; value: ValueEnvelopeV2 }> = [];
      for (const [colName, newVal] of editEntries) {
        edits.push({ column: colName, value: newVal });
        const origVal = snap.originalCells[colName];
        if (!useVersionLock && origVal) {
          expectedValues.push({ column: colName, value: origVal });
        }
      }
      changes.push({
        primaryKey: snap.primaryKey,
        versionColumn: useVersionLock ? snap.versionColumn : null,
        expectedVersion: useVersionLock ? snap.expectedVersion : null,
        expectedValues,
        edits,
        delete: false,
      });
    }
  }

  return { changes };
}

/**
 * Reconciles frozen staged snapshots against a newly loaded page of rows by PK identity
 * (never mutating the frozen snapshots) so the UI can warn if a target row was deleted or modified externally.
 */
export function reconcileSnapshotsWithRows(
  stagedRows: Record<string, StagedRowSnapshot>,
  columns: string[],
  rows: ValueEnvelopeV2[][],
  pkCols: string[],
): Record<string, ReconciledSnapshotStatus> {
  const rowByKey = new Map<string, ValueEnvelopeV2[]>();
  for (const row of rows) {
    const id = buildRowPkIdentity(row, columns, pkCols);
    if (id) {
      rowByKey.set(id.rowKey, row);
    }
  }

  const out: Record<string, ReconciledSnapshotStatus> = {};
  for (const [rowKey, snap] of Object.entries(stagedRows)) {
    const liveRow = rowByKey.get(rowKey);
    if (!liveRow) {
      out[rowKey] = {
        rowKey,
        state: 'missing_from_page',
        reason: '目标主键行已不在当前结果页（可能被外部删除或移出当前页）',
      };
      continue;
    }

    if (snap.versionColumn && snap.expectedVersion) {
      const vIdx = columns.findIndex((c) => c === snap.versionColumn);
      const liveVer = vIdx >= 0 ? liveRow[vIdx] : undefined;
      if (!envelopesEqual(liveVer, snap.expectedVersion)) {
        out[rowKey] = {
          rowKey,
          state: 'version_or_value_changed',
          reason: `目标行版本已被外部修改（原版本 ${'text' in snap.expectedVersion ? snap.expectedVersion.text : '?'}）`,
        };
        continue;
      }
    } else {
      let drifted = false;
      for (const colName of Object.keys(snap.edits)) {
        const cIdx = columns.findIndex((c) => c === colName);
        const liveVal = cIdx >= 0 ? liveRow[cIdx] : undefined;
        if (!envelopesEqual(liveVal, snap.originalCells[colName])) {
          drifted = true;
          break;
        }
      }
      if (drifted) {
        out[rowKey] = {
          rowKey,
          state: 'version_or_value_changed',
          reason: '目标行原始字段值已被外部修改',
        };
        continue;
      }
    }

    out[rowKey] = { rowKey, state: 'matched' };
  }

  return out;
}
