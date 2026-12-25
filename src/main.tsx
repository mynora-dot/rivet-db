import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { AiAssistantModal } from './ai/AiAssistantModal';
import { CommandPalette } from './components/CommandPalette';
import {
  IconActivity,
  IconBookmark,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconColumns,
  IconDatabase,
  IconEdit,
  IconFileCode,
  IconFilter,
  IconGitCompare,
  IconHistory,
  IconLayers,
  IconLock,
  IconMoon,
  IconPlay,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconRivetMark,
  IconRotateCcw,
  IconSearch,
  IconShare2,
  IconSparkles,
  IconSquare,
  IconSun,
  IconTable,
  IconTerminal,
  IconTransfer,
  IconTrash,
  IconUnlock,
  IconX,
} from './components/Icons';
import { CustomSelect } from './components/Select';
import { toast, ToastContainer } from './components/Toast';
import { NewConnectionModal } from './connection/NewConnectionModal';
import { UnlockProdModal } from './connection/UnlockProdModal';
import { ErDiagram } from './er/ErDiagram';
import { RedisWorkbench } from './redis/RedisWorkbench';
import { DataGrid } from './grid/DataGrid';
import {
  advanceKeysetCursor,
  buildKeysetPageRequest,
  createInitialKeysetState,
  rewindKeysetCursor,
  type PageSize,
  type SortDirection,
} from './grid/keyset';
import { RowInspector } from './grid/RowInspector';
import { DatasetInfo, getSpikeDatasetInfo } from './ipc';
import {
  ackQueryV1,
  cancelTransferTask,
  closeConnection,
  commitGridTx,
  deleteSavedQuery,
  executeDdlMigration,
  fetchSchemaSnapshot,
  formatIpcError,
  listConnections,
  listSavedQueries,
  pingConnection,
  planDdlMigration,
  QUERY_PROTOCOL_VERSION,
  registerScopedTransferFile,
  relockProdConnection,
  saveNamedQuery,
  stageImportCsvBytes,
  startExport,
  startImport,
  startQueryV1,
  type ColumnDraftDto,
  type MigrationPlanDto,
  type SavedQueryDto,
  type SchemaSnapshotDto,
  type SchemaTableDto,
  type ValueEnvelopeV2,
} from './ipc/query_v1';

interface RowChangeDto {
  primaryKey: Array<{ column: string; value: ValueEnvelopeV2 }>;
  versionColumn?: string | null;
  expectedVersion?: ValueEnvelopeV2 | null;
  expectedValues: Array<{ column: string; value: ValueEnvelopeV2 }>;
  edits: Array<{ column: string; value: ValueEnvelopeV2 }>;
  delete: boolean;
}
import { SchemaDesigner } from './schema/SchemaDesigner';
import { SchemaDiffView } from './schema/SchemaDiffView';
import { SqlConsole } from './sql/SqlConsole';
import { resolveShortcutAction } from './sql/shortcuts';
import {
  selectActiveTab,
  selectActiveTabConnection,
  selectActiveTabGeneration,
  selectActiveTabTask,
} from './store/selectors';
import { useWorkspaceStore, type TabView } from './store/workspace';
import { SpikeStreamSession, StreamMetrics } from './stream';
import { TransferWizard } from './transfer/TransferWizard';
import type { ImportRowError } from './transfer/types';
import './styles.css';

const DEFAULT_SPIKE_SQL =
  'SELECT id, snowflake_id, amount_val, payload FROM spike_records ORDER BY id ASC';

function Spike1CompatPanel({ dataset }: { dataset: DatasetInfo | null }) {
  const [ackPaused, setAckPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<StreamMetrics>({
    taskId: null,
    status: 'Idle',
    chunksReceived: 0,
    rowsReceived: 0,
    maxChunkBytes: 0,
    sumAmount: '0',
    snowflakeMismatches: 0,
    seqGaps: 0,
    duplicateTerminals: 0,
    sampleFirstSnowflake: '—',
    sampleLastSnowflake: '—',
    elapsedMs: 0,
    terminalReason: null,
  });

  const ackPausedRef = useRef(false);
  const sessionRef = useRef<SpikeStreamSession | null>(null);

  useEffect(() => {
    ackPausedRef.current = ackPaused;
    if (!ackPaused && sessionRef.current) {
      void sessionRef.current.flushPendingAcks();
    }
  }, [ackPaused]);

  useEffect(() => {
    return () => {
      void sessionRef.current?.dispose();
    };
  }, []);

  const handleStart = async () => {
    if (!dataset) return;
    setError(null);
    await sessionRef.current?.dispose();
    const session = new SpikeStreamSession({
      ownerId: `main-tab-${Date.now()}`,
      connGeneration: dataset.connGeneration,
      sql: DEFAULT_SPIKE_SQL,
      isAckPaused: () => ackPausedRef.current,
      onUpdate: setMetrics,
    });
    sessionRef.current = session;
    try {
      await session.start();
    } catch (err) {
      setError(String(err));
    }
  };

  const sumMatches = dataset && metrics.sumAmount === dataset.expectedSum;

  return (
    <section className="rv-spike-panel">
      <div className="controls">
        <button
          className="btn btn-primary"
          type="button"
          onClick={() => void handleStart()}
          disabled={!dataset || metrics.status === 'Running'}
        >
          <IconPlay size={12} />
          <span>开始 100,000 行流式传输 (Spike 1)</span>
        </button>
        <button className="btn" type="button" onClick={() => setAckPaused((p) => !p)}>
          {ackPaused ? '恢复 ACK（解除背压）' : '暂停 ACK（测试背压）'}
        </button>
        <button
          className="btn btn-danger"
          type="button"
          onClick={() => void sessionRef.current?.cancel('cancelled from Spike 1 UI')}
          disabled={metrics.status !== 'Running'}
        >
          <IconSquare size={11} />
          <span>取消任务</span>
        </button>
        <button
          className="btn"
          type="button"
          onClick={() => {
            void sessionRef.current?.dispose();
            sessionRef.current = null;
          }}
          disabled={!metrics.taskId}
        >
          释放会话
        </button>
      </div>

      {error && <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>Error: {error}</div>}

      <div className="rv-metrics-grid">
        <div className="cell">
          <div className="cell-label">任务状态</div>
          <div className={`cell-val mono ${metrics.status === 'Completed' ? 'ok' : metrics.status === 'Cancelled' ? 'warn' : ''}`}>
            {metrics.status}
          </div>
        </div>
        <div className="cell">
          <div className="cell-label">已接收行数 / 分块数</div>
          <div className="cell-val mono">
            {metrics.rowsReceived.toLocaleString()} / {metrics.chunksReceived}
          </div>
        </div>
        <div className="cell">
          <div className="cell-label">精确累加校验 (BigInt)</div>
          <div className={`cell-val mono ${sumMatches ? 'ok' : ''}`}>{metrics.sumAmount}</div>
        </div>
        <div className="cell">
          <div className="cell-label">单块最大字节 (≤ 262,144)</div>
          <div className="cell-val mono">{metrics.maxChunkBytes.toLocaleString()} B</div>
        </div>
        <div className="cell">
          <div className="cell-label">19 位雪花 ID 失配 / 序号断层</div>
          <div className={`cell-val mono ${metrics.snowflakeMismatches === 0 && metrics.seqGaps === 0 ? 'ok' : 'danger'}`}>
            {metrics.snowflakeMismatches} / {metrics.seqGaps}
          </div>
        </div>
        <div className="cell">
          <div className="cell-label">耗时 / 重复终态</div>
          <div className="cell-val mono">
            {metrics.elapsedMs} ms / {metrics.duplicateTerminals}
          </div>
        </div>
      </div>
    </section>
  );
}

function buildTypedEnvelope(
  rawText: string,
  isNull: boolean,
  originalCell: ValueEnvelopeV2 | undefined,
  colDataType: string | undefined,
): ValueEnvelopeV2 {
  if (isNull) {
    return { kind: 'null', nullable: true };
  }
  const trimmed = rawText.trim();
  const isIntCol =
    originalCell?.kind === 'int64' ||
    originalCell?.kind === 'uInt64' ||
    Boolean(colDataType && /INT/i.test(colDataType));
  if (isIntCol && /^-?\d+$/.test(trimmed)) {
    return { kind: 'int64', text: trimmed, signed: true };
  }
  const isDecCol =
    originalCell?.kind === 'decimal' || Boolean(colDataType && /(DEC|NUM)/i.test(colDataType));
  if (isDecCol && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return { kind: 'decimal', text: trimmed, precision: null, scale: null };
  }
  return { kind: 'text', text: rawText };
}

function envelopesEqual(a: ValueEnvelopeV2 | undefined, b: ValueEnvelopeV2): boolean {
  if (!a) return false;
  if (a.kind === 'null' && b.kind === 'null') return true;
  if (a.kind !== b.kind) return false;
  if ('text' in a && 'text' in b) return a.text === b.text;
  return JSON.stringify(a) === JSON.stringify(b);
}

function GridTabPane({
  tab,
  generation,
  readOnly,
  tableMeta,
  capability,
  commitSignal,
  onDirtyCountChange,
}: {
  tab: TabView;
  generation: number;
  readOnly: boolean;
  tableMeta?: SchemaTableDto;
  capability?: import('./store/security').CapabilityView;
  commitSignal: number;
  onDirtyCountChange?: (tabId: string, count: number) => void;
}) {
  const [pageState, setPageState] = useState(() => createInitialKeysetState(500));
  const [pageIndex, setPageIndex] = useState(0);
  const [selectedRowIndex, setSelectedRowIndex] = useState<number | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [stagedEdits, setStagedEdits] = useState<Record<string, ValueEnvelopeV2>>({});
  const [stagedDeletes, setStagedDeletes] = useState<Set<number>>(() => new Set());
  const [showSqlPreview, setShowSqlPreview] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [filterCol, setFilterCol] = useState('');
  const [filterOp, setFilterOp] = useState<'=' | '!=' | '>' | '<' | 'LIKE' | 'IS NULL' | 'IS NOT NULL'>('=');
  const [filterVal, setFilterVal] = useState('');
  const [appliedWhereSql, setAppliedWhereSql] = useState<string | null>(null);
  const didAutoLoadRef = useRef(false);

  const beginTaskStart = useWorkspaceStore((s) => s.beginTaskStart);
  const endTaskStart = useWorkspaceStore((s) => s.endTaskStart);
  const registerTask = useWorkspaceStore((s) => s.registerTask);
  const handleStreamEvent = useWorkspaceStore((s) => s.handleStreamEvent);
  const setTabError = useWorkspaceStore((s) => s.setTabError);
  const activeTask = useWorkspaceStore((s) =>
    tab.activeTaskId ? s.tasks.byId[tab.activeTaskId] ?? null : null,
  );
  const isLoading = activeTask?.status === 'Running' || activeTask?.status === 'Cancelling';

  const pkCols = useMemo(() => {
    const pks = tableMeta?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ?? [];
    return pks.length > 0 ? pks : ['id'];
  }, [tableMeta]);

  const isSingleIntegerPk = useMemo(() => {
    if (pkCols.length !== 1) return false;
    const pkCol = pkCols[0]!;
    const meta = tableMeta?.columns.find((c) => c.name === pkCol);
    if (!meta) return pkCol === 'id';
    return /INT/i.test(meta.dataType);
  }, [pkCols, tableMeta]);

  const selectColumnsSql = useMemo(() => {
    if (!tableMeta || tableMeta.columns.length === 0) return '*';
    return tableMeta.columns.map((c) => `"${c.name.replace(/"/g, '""')}"`).join(', ');
  }, [tableMeta]);

  const pkColIndex = useMemo(() => {
    const pkCol = pkCols[0] ?? 'id';
    const idx = tab.result.columns.findIndex((c) => c === pkCol);
    return idx >= 0 ? idx : 0;
  }, [pkCols, tab.result.columns]);

  // P1-3: Verify actual loaded PK cell runtime kinds before using integer keyset cursor
  const allLoadedPksAreInteger = useMemo(() => {
    if (!isSingleIntegerPk) return false;
    if (tab.result.rows.length === 0) return true;
    return tab.result.rows.every((row) => {
      const cell = row[pkColIndex];
      return (
        cell != null &&
        (cell.kind === 'int64' || cell.kind === 'uInt64') &&
        /^-?\d+$/.test(cell.text)
      );
    });
  }, [isSingleIntegerPk, pkColIndex, tab.result.rows]);

  const stagedChangeCount = Object.keys(stagedEdits).length + stagedDeletes.size;

  useEffect(() => {
    onDirtyCountChange?.(tab.id, stagedChangeCount);
    return () => onDirtyCountChange?.(tab.id, 0);
  }, [onDirtyCountChange, stagedChangeCount, tab.id]);

  const ackChunkEvent = useCallback(
    (ev: import('./ipc/query_v1').QueryStreamEventV1) => {
      if (ev.event === 'chunk') {
        void ackQueryV1({
          protocolVersion: QUERY_PROTOCOL_VERSION,
          taskId: ev.taskId,
          connId: ev.connId,
          generation: ev.connGeneration,
          ownerId: tab.id,
          ackSeq: ev.seq,
        }).catch(() => {});
      }
    },
    [tab.id],
  );

  const loadPage = useCallback(
    async (
      limit: PageSize,
      sortCol: string | null,
      sortDir: SortDirection,
      afterCursor: string | null = null,
      offsetIndex = 0,
      allowIntegerKeyset = true,
      whereOverride?: string | null,
    ) => {
      if (!beginTaskStart(tab.id)) return;
      const table = tab.tableName ?? 'spike_records';
      const pkCol = pkCols[0] ?? 'id';
      const quotedPk = `"${pkCol.replace(/"/g, '""')}"`;
      const effectiveWhere = whereOverride !== undefined ? whereOverride : appliedWhereSql;
      const useIntegerKeyset =
        allowIntegerKeyset &&
        isSingleIntegerPk &&
        (!sortCol || sortCol === pkCol) &&
        (offsetIndex === 0 || (afterCursor !== null && /^-?\d+$/.test(afterCursor)));

      let sql: string;
      if (useIntegerKeyset) {
        const dir = sortCol ? sortDir.toUpperCase() : 'ASC';
        const preds: string[] = [];
        if (effectiveWhere) preds.push(`(${effectiveWhere})`);
        if (afterCursor && /^-?\d+$/.test(afterCursor)) {
          preds.push(dir === 'DESC' ? `${quotedPk} < ${afterCursor}` : `${quotedPk} > ${afterCursor}`);
        }
        const whereClause = preds.length > 0 ? `WHERE ${preds.join(' AND ')}` : '';
        sql = `SELECT ${selectColumnsSql} FROM "${table.replace(/"/g, '""')}" ${whereClause} ORDER BY ${quotedPk} ${dir} LIMIT ${limit}`;
      } else {
        const orderTerms: string[] = [];
        if (sortCol) {
          orderTerms.push(`"${sortCol.replace(/"/g, '""')}" ${sortDir.toUpperCase()}`);
        }
        for (const p of pkCols) {
          if (!sortCol || p !== sortCol) {
            orderTerms.push(`"${p.replace(/"/g, '""')}" ASC`);
          }
        }
        const whereClause = effectiveWhere ? `WHERE ${effectiveWhere}` : '';
        const offset = Math.max(0, offsetIndex) * limit;
        sql = `SELECT ${selectColumnsSql} FROM "${table.replace(/"/g, '""')}" ${whereClause} ORDER BY ${orderTerms.join(', ')} LIMIT ${limit} OFFSET ${offset}`;
      }
      setTabError(tab.id, null);

      try {
        const res = await startQueryV1(
          {
            protocolVersion: QUERY_PROTOCOL_VERSION,
            connId: tab.connId,
            generation,
            ownerId: tab.id,
            sql,
            page: buildKeysetPageRequest({
              ...pageState,
              limit,
              cursor: useIntegerKeyset ? afterCursor : String(offsetIndex),
            }),
            readOnly: true,
            ackTimeoutMs: 15_000,
            maxRowsPerChunk: Math.min(limit, 500),
          },
          (ev) => {
            const verdict = handleStreamEvent(tab.id, ev);
            if (verdict === 'accepted') {
              ackChunkEvent(ev);
            }
          },
        );
        const reg = registerTask({
          taskId: res.taskId,
          connId: res.connId,
          generation: res.generation,
          ownerId: tab.id,
          protocol: 'query_v1',
          status: 'Running',
        });
        if (reg.accepted) {
          for (const ev of reg.drainedEvents) {
            ackChunkEvent(ev);
          }
        }
      } catch (err) {
        setTabError(tab.id, formatIpcError(err));
      } finally {
        endTaskStart(tab.id);
      }
    },
    [
      ackChunkEvent,
      appliedWhereSql,
      beginTaskStart,
      endTaskStart,
      generation,
      handleStreamEvent,
      isSingleIntegerPk,
      pageState,
      pkCols,
      registerTask,
      selectColumnsSql,
      setTabError,
      tab.connId,
      tab.id,
      tab.tableName,
    ],
  );

  // Auto-load page 1 when opening a fresh table tab
  useEffect(() => {
    if (!didAutoLoadRef.current && tab.result.rows.length === 0 && !tab.result.lastError) {
      didAutoLoadRef.current = true;
      void loadPage(pageState.limit, null, 'asc', null, 0, true);
    }
  }, [loadPage, pageState.limit, tab.result.lastError, tab.result.rows.length]);

  const lastRowId = useMemo(() => {
    const last = tab.result.rows[tab.result.rows.length - 1];
    const pkCell = last?.[pkColIndex];
    if (!pkCell) return null;
    if (pkCell.kind === 'int64' || pkCell.kind === 'uInt64') {
      return pkCell.text;
    }
    return null;
  }, [pkColIndex, tab.result.rows]);

  const effectiveUseIntegerKeyset = useMemo(() => {
    const pkCol = pkCols[0] ?? 'id';
    return allLoadedPksAreInteger && (!pageState.sortColumn || pageState.sortColumn === pkCol);
  }, [allLoadedPksAreInteger, pageState.sortColumn, pkCols]);

  const effectivePageState = useMemo(() => {
    const hasMore = tab.result.rows.length >= pageState.limit;
    return {
      ...pageState,
      prevCursors: effectiveUseIntegerKeyset
        ? pageState.prevCursors
        : Array.from({ length: pageIndex }, (_, i) => String(i)),
      nextCursor: hasMore ? (effectiveUseIntegerKeyset ? lastRowId : String(pageIndex + 1)) : null,
    };
  }, [effectiveUseIntegerKeyset, lastRowId, pageIndex, pageState, tab.result.rows.length]);

  const clearStaging = useCallback(() => {
    setStagedEdits({});
    setStagedDeletes(new Set());
    setShowSqlPreview(false);
  }, []);

  const handlePageSize = (size: PageSize) => {
    clearStaging();
    setPageIndex(0);
    setPageState((prev) => ({
      ...prev,
      limit: size,
      cursor: null,
      prevCursors: [],
      nextCursor: null,
    }));
    void loadPage(size, pageState.sortColumn, pageState.sortDirection, null, 0, effectiveUseIntegerKeyset);
  };

  const handleSort = (column: string, direction: SortDirection) => {
    clearStaging();
    setPageIndex(0);
    setPageState((prev) => ({
      ...prev,
      sortColumn: column,
      sortDirection: direction,
      cursor: null,
      prevCursors: [],
      nextCursor: null,
    }));
    void loadPage(pageState.limit, column, direction, null, 0, allLoadedPksAreInteger);
  };

  const handleNextPage = () => {
    if (!effectivePageState.nextCursor) return;
    clearStaging();
    const nextIdx = pageIndex + 1;
    setPageIndex(nextIdx);
    const next = advanceKeysetCursor(effectivePageState);
    setPageState(next);
    void loadPage(
      next.limit,
      next.sortColumn,
      next.sortDirection,
      effectiveUseIntegerKeyset ? next.cursor : null,
      nextIdx,
      effectiveUseIntegerKeyset,
    );
  };

  const handlePrevPage = () => {
    if (pageIndex === 0 && pageState.prevCursors.length === 0) return;
    clearStaging();
    const prevIdx = Math.max(0, pageIndex - 1);
    setPageIndex(prevIdx);
    const prev = rewindKeysetCursor(effectivePageState);
    setPageState(prev);
    void loadPage(
      prev.limit,
      prev.sortColumn,
      prev.sortDirection,
      effectiveUseIntegerKeyset ? prev.cursor : null,
      prevIdx,
      effectiveUseIntegerKeyset,
    );
  };

  const handleStageCellEdit = useCallback(
    (rowIndex: number, colIndex: number, nextRaw: string, isNull: boolean) => {
      const origRow = tab.result.rows[rowIndex];
      const origCell = origRow?.[colIndex];
      const colName = tab.result.columns[colIndex];
      const meta = tableMeta?.columns.find((c) => c.name === colName);
      const nextVal = buildTypedEnvelope(nextRaw, isNull, origCell, meta?.dataType);
      const key = `${rowIndex}:${colIndex}`;
      setStagedEdits((prev) => {
        const next = { ...prev };
        if (envelopesEqual(origCell, nextVal)) {
          delete next[key];
        } else {
          next[key] = nextVal;
        }
        return next;
      });
    },
    [tab.result.columns, tab.result.rows, tableMeta?.columns],
  );

  const handleToggleStageDelete = useCallback((rowIndex: number) => {
    setStagedDeletes((prev) => {
      const next = new Set(prev);
      if (next.has(rowIndex)) {
        next.delete(rowIndex);
      } else {
        next.add(rowIndex);
      }
      return next;
    });
  }, []);

  // Build exact optimistic-lock RowChangeDto[] from staged edits & deletes
  const buildStagedRowChanges = useCallback((): RowChangeDto[] => {
    const editsByRow = new Map<number, Map<number, ValueEnvelopeV2>>();
    for (const [k, val] of Object.entries(stagedEdits)) {
      const [rStr, cStr] = k.split(':');
      const rIdx = Number(rStr);
      const cIdx = Number(cStr);
      if (stagedDeletes.has(rIdx)) continue;
      if (!editsByRow.has(rIdx)) editsByRow.set(rIdx, new Map());
      editsByRow.get(rIdx)!.set(cIdx, val);
    }

    const versionColIdx = tab.result.columns.findIndex((c) => c.toLowerCase() === 'version');
    const affectedRows = new Set<number>([...editsByRow.keys(), ...stagedDeletes]);
    const changes: RowChangeDto[] = [];

    for (const rIdx of Array.from(affectedRows).sort((a, b) => a - b)) {
      const row = tab.result.rows[rIdx];
      if (!row) continue;

      const primaryKey = pkCols
        .map((pkName) => {
          const idx = tab.result.columns.findIndex((c) => c === pkName);
          const cell = idx >= 0 ? row[idx] : undefined;
          return cell ? { column: pkName, value: cell } : null;
        })
        .filter((x): x is { column: string; value: ValueEnvelopeV2 } => x !== null);

      const verCell = versionColIdx >= 0 ? row[versionColIdx] : undefined;
      const useVersionLock =
        verCell && (verCell.kind === 'int64' || verCell.kind === 'uInt64');

      if (stagedDeletes.has(rIdx)) {
        const expectedValues = useVersionLock
          ? []
          : tab.result.columns
              .map((cName, cIdx) => {
                if (pkCols.includes(cName)) return null;
                const val = row[cIdx];
                return val ? { column: cName, value: val } : null;
              })
              .filter((x): x is { column: string; value: ValueEnvelopeV2 } => x !== null);
        changes.push({
          primaryKey,
          versionColumn: useVersionLock ? tab.result.columns[versionColIdx] : null,
          expectedVersion: useVersionLock ? verCell : null,
          expectedValues,
          edits: [],
          delete: true,
        });
      } else {
        const colEdits = editsByRow.get(rIdx);
        if (!colEdits || colEdits.size === 0) continue;
        const edits: Array<{ column: string; value: ValueEnvelopeV2 }> = [];
        const expectedValues: Array<{ column: string; value: ValueEnvelopeV2 }> = [];
        for (const [cIdx, newVal] of colEdits.entries()) {
          const colName = tab.result.columns[cIdx];
          const origVal = row[cIdx];
          if (!colName) continue;
          edits.push({ column: colName, value: newVal });
          if (!useVersionLock && origVal) {
            expectedValues.push({ column: colName, value: origVal });
          }
        }
        changes.push({
          primaryKey,
          versionColumn: useVersionLock ? tab.result.columns[versionColIdx] : null,
          expectedVersion: useVersionLock ? verCell : null,
          expectedValues,
          edits,
          delete: false,
        });
      }
    }
    return changes;
  }, [pkCols, stagedDeletes, stagedEdits, tab.result.columns, tab.result.rows]);

  const stagedSqlPreviewLines = useMemo(() => {
    const table = tab.tableName ?? 'spike_records';
    const changes = buildStagedRowChanges();
    return changes.map((ch) => {
      const pkCond = ch.primaryKey
        .map((k) => `"${k.column}" = ${'text' in k.value ? `'${k.value.text}'` : 'NULL'}`)
        .join(' AND ');
      if (ch.delete) {
        return `DELETE FROM "${table}" WHERE ${pkCond};`;
      }
      const setClause = ch.edits
        .map((e) => `"${e.column}" = ${e.value.kind === 'null' ? 'NULL' : `'${'text' in e.value ? e.value.text : ''}'`}`)
        .join(', ');
      return `UPDATE "${table}" SET ${setClause} WHERE ${pkCond};`;
    });
  }, [buildStagedRowChanges, tab.tableName]);

  const handleCommitStaged = useCallback(async () => {
    if (committing) return;
    const changes = buildStagedRowChanges();
    if (changes.length === 0) {
      toast.info('当前表没有待提交的暂存变更（双击任意单元格可原地编辑）');
      return;
    }
    setCommitting(true);
    const table = tab.tableName ?? 'spike_records';
    try {
      const res = await commitGridTx({
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        table: { schema: tableMeta?.schema ?? null, name: table },
        primaryKeyColumns: pkCols,
        changes,
        atomic: true,
        writeCapability: capability?.token ?? '',
      });
      const committed = Number(res.committed ?? 0);
      const conflicts = Array.isArray(res.conflicts) ? res.conflicts.length : 0;
      if (conflicts > 0) {
        toast.warn(`提交触发乐观锁冲突：committed=${committed}, conflicts=${conflicts}，已自动回滚`);
      } else {
        toast.success(`已原子提交 ${committed} 行变更（审计 ${String(res.auditId ?? '').slice(0, 8)}）`);
        clearStaging();
        void loadPage(
          pageState.limit,
          pageState.sortColumn,
          pageState.sortDirection,
          effectiveUseIntegerKeyset ? pageState.cursor : null,
          pageIndex,
          effectiveUseIntegerKeyset,
        );
      }
    } catch (err) {
      toast.error(`提交失败: ${formatIpcError(err)}`);
    } finally {
      setCommitting(false);
    }
  }, [
    buildStagedRowChanges,
    capability?.token,
    clearStaging,
    committing,
    effectiveUseIntegerKeyset,
    generation,
    loadPage,
    pageIndex,
    pageState.cursor,
    pageState.limit,
    pageState.sortColumn,
    pageState.sortDirection,
    pkCols,
    tab.connId,
    tab.id,
    tab.tableName,
    tableMeta?.schema,
  ]);

  const lastCommitSignalRef = useRef(commitSignal);
  useEffect(() => {
    if (commitSignal > lastCommitSignalRef.current) {
      lastCommitSignalRef.current = commitSignal;
      void handleCommitStaged();
    } else {
      lastCommitSignalRef.current = commitSignal;
    }
  }, [commitSignal, handleCommitStaged]);

  const filterableColumns = useMemo(() => {
    if (tableMeta && tableMeta.columns.length > 0) {
      return tableMeta.columns.map((c) => c.name);
    }
    return tab.result.columns;
  }, [tab.result.columns, tableMeta]);

  const handleApplyWhere = (e: React.FormEvent) => {
    e.preventDefault();
    const col = filterCol || filterableColumns[0] || '';
    if (!col) return;
    const qCol = `"${col.replace(/"/g, '""')}"`;
    let pred: string;
    if (filterOp === 'IS NULL' || filterOp === 'IS NOT NULL') {
      pred = `${qCol} ${filterOp}`;
    } else {
      const colMeta = tableMeta?.columns.find((c) => c.name === col);
      const isNum = Boolean(colMeta && /INT|DEC|NUM|REAL|FLOAT/i.test(colMeta.dataType));
      const trimmed = filterVal.trim();
      const literal =
        isNum && filterOp !== 'LIKE' && /^-?\d+(?:\.\d+)?$/.test(trimmed)
          ? trimmed
          : `'${filterVal.replace(/'/g, "''")}'`;
      pred = `${qCol} ${filterOp} ${literal}`;
    }
    clearStaging();
    setAppliedWhereSql(pred);
    setPageIndex(0);
    setPageState((prev) => ({ ...prev, cursor: null, prevCursors: [], nextCursor: null }));
    void loadPage(pageState.limit, pageState.sortColumn, pageState.sortDirection, null, 0, true, pred);
  };

  const handleClearWhere = () => {
    clearStaging();
    setAppliedWhereSql(null);
    setFilterVal('');
    setPageIndex(0);
    setPageState((prev) => ({ ...prev, cursor: null, prevCursors: [], nextCursor: null }));
    void loadPage(pageState.limit, pageState.sortColumn, pageState.sortDirection, null, 0, true, null);
  };

  const inspectedRow =
    selectedRowIndex !== null ? tab.result.rows[selectedRowIndex] ?? null : null;

  return (
    <div className="rv-grid-tab">
      {tab.result.lastError && (
        <div className="rv-error-banner mono">Error: {tab.result.lastError}</div>
      )}

      {filterableColumns.length > 0 && (
        <form className="rv-where-bar" onSubmit={handleApplyWhere}>
          <span className="rv-muted mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <IconFilter size={12} />
            <span>WHERE</span>
          </span>
          <CustomSelect
            className="mono"
            style={{ width: 138 }}
            ariaLabel="过滤字段"
            value={filterCol || filterableColumns[0] || ''}
            options={filterableColumns.map((c) => ({ value: c, label: c }))}
            onChange={(v) => setFilterCol(v)}
          />
          <CustomSelect
            className="mono"
            style={{ width: 110 }}
            ariaLabel="过滤运算符"
            value={filterOp}
            options={[
              { value: '=', label: '=' },
              { value: '!=', label: '!=' },
              { value: '>', label: '>' },
              { value: '<', label: '<' },
              { value: 'LIKE', label: 'LIKE' },
              { value: 'IS NULL', label: 'IS NULL' },
              { value: 'IS NOT NULL', label: 'IS NOT NULL' },
            ]}
            onChange={(v) => setFilterOp(v as typeof filterOp)}
          />
          {filterOp !== 'IS NULL' && filterOp !== 'IS NOT NULL' && (
            <input
              className="rv-input mono"
              style={{ width: 180, height: 27 }}
              placeholder={filterOp === 'LIKE' ? '%keyword%' : '过滤值...'}
              value={filterVal}
              onChange={(e) => setFilterVal(e.target.value)}
            />
          )}
          <button type="submit" className="btn" disabled={isLoading}>
            应用筛选
          </button>
          {appliedWhereSql && (
            <button type="button" className="btn btn-ghost" onClick={handleClearWhere}>
              清除
            </button>
          )}
          {appliedWhereSql && (
            <span className="rv-muted mono rv-truncate" title={appliedWhereSql}>
              {appliedWhereSql}
            </span>
          )}
        </form>
      )}

      <div className="rv-grid-main-split">
        <DataGrid
          columns={tab.result.columns}
          columnMeta={tableMeta?.columns}
          rows={tab.result.rows}
          totalRows={tab.result.totalRows}
          pageState={effectivePageState}
          isLoading={isLoading}
          editable={!readOnly}
          stagedEdits={stagedEdits}
          stagedDeletes={stagedDeletes}
          selectedRowIndex={selectedRowIndex}
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setInspectorOpen((o) => !o)}
          onSelectRow={(idx) => setSelectedRowIndex(idx)}
          onStageCellEdit={handleStageCellEdit}
          onToggleStageDelete={handleToggleStageDelete}
          onChangePageSize={handlePageSize}
          onSortChange={handleSort}
          onPrevPage={handlePrevPage}
          onNextPage={handleNextPage}
          onRefresh={() =>
            void loadPage(
              pageState.limit,
              pageState.sortColumn,
              pageState.sortDirection,
              effectiveUseIntegerKeyset ? pageState.cursor : null,
              pageIndex,
              effectiveUseIntegerKeyset,
            )
          }
        />

        {inspectorOpen && inspectedRow && selectedRowIndex !== null && (
          <RowInspector
            rowIndex={selectedRowIndex}
            columns={tab.result.columns}
            columnMeta={tableMeta?.columns}
            row={inspectedRow}
            stagedEdits={stagedEdits}
            onClose={() => setInspectorOpen(false)}
          />
        )}
      </div>

      {/* Floating Frosted-Glass Staging Bar (PRD Staging Mode) */}
      {stagedChangeCount > 0 && (
        <div className="rv-staging-bar">
          <span className="rv-staging-badge">
            <IconEdit size={13} />
            <span>
              {Object.keys(stagedEdits).length > 0 && `${Object.keys(stagedEdits).length} 处修改`}
              {Object.keys(stagedEdits).length > 0 && stagedDeletes.size > 0 && ' · '}
              {stagedDeletes.size > 0 && `${stagedDeletes.size} 行待删除`}
            </span>
          </span>

          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setShowSqlPreview((s) => !s)}
          >
            <IconFileCode size={12} />
            <span>{showSqlPreview ? '隐藏 SQL' : '预览 SQL'}</span>
          </button>

          <button type="button" className="btn btn-ghost" onClick={clearStaging} disabled={committing}>
            <IconRotateCcw size={12} />
            <span>全部撤销</span>
          </button>

          <button
            type="button"
            className="btn btn-primary"
            disabled={committing}
            onClick={() => void handleCommitStaged()}
          >
            <IconCheck size={12} />
            <span>{committing ? '提交中...' : '提交变更 (Ctrl+S)'}</span>
          </button>
        </div>
      )}

      {showSqlPreview && stagedSqlPreviewLines.length > 0 && (
        <div
          className="rv-ddl-block"
          style={{
            position: 'absolute',
            left: 16,
            right: 16,
            bottom: 62,
            zIndex: 19,
            maxHeight: 160,
            overflowY: 'auto',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          <div className="rv-history-meta mono">
            <span>待提交乐观锁 SQL 预览（执行时由 Rust 参数化绑定并核验原值/版本）</span>
          </div>
          <pre className="rv-history-sql mono" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
            {stagedSqlPreviewLines.join('\n')}
          </pre>
        </div>
      )}
    </div>
  );
}

function SchemaTabPane({
  tab,
  engine,
  isProd,
  generation,
  tableMeta,
  capability,
  onRequestUnlockProd,
  onSchemaChanged,
}: {
  tab: TabView;
  engine: 'sqlite' | 'mysql' | 'postgres';
  isProd: boolean;
  generation: number;
  tableMeta?: SchemaTableDto;
  capability?: import('./store/security').CapabilityView;
  onRequestUnlockProd: () => void;
  onSchemaChanged: () => void;
}) {
  const tableName = tab.tableName ?? tableMeta?.name ?? 'spike_records';
  const baselineColumns = useMemo<ColumnDraftDto[]>(() => {
    if (tableMeta && tableMeta.columns.length > 0) {
      return tableMeta.columns.map((c) => ({
        name: c.name,
        dataType: c.dataType || 'TEXT',
        nullable: c.nullable,
        isPrimaryKey: c.isPrimaryKey,
        autoIncrement: false,
      }));
    }
    return [];
  }, [tableMeta]);

  const [columns, setColumns] = useState<ColumnDraftDto[]>(baselineColumns);
  const [plan, setPlan] = useState<MigrationPlanDto | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const draftVersionRef = useRef(0);

  useEffect(() => {
    draftVersionRef.current += 1;
    setColumns(baselineColumns);
    setPlan(null);
  }, [baselineColumns]);

  const handleChangeColumns = (nextCols: ColumnDraftDto[]) => {
    draftVersionRef.current += 1;
    setColumns(nextCols);
    setPlan(null);
  };

  const handleDryRun = async () => {
    const reqDraftVersion = draftVersionRef.current;
    setStatusMsg(null);
    try {
      const next = await planDdlMigration({
        connId: tab.connId,
        generation,
        dryRun: true,
        draft: {
          sourceEngine: engine,
          targetEngine: engine,
          table: { schema: tableMeta?.schema ?? null, name: tableName },
          existingColumns: baselineColumns,
          desiredColumns: columns,
          allowDestructiveDrop: false,
        },
      });
      if (reqDraftVersion !== draftVersionRef.current) return;
      setPlan(next);
      toast.info(`已生成迁移计划 ${next.planId.slice(0, 8)}（${next.statements.length} 条语句）`);
    } catch (err) {
      if (reqDraftVersion !== draftVersionRef.current) return;
      const text = `Dry-Run 失败: ${formatIpcError(err)}`;
      setStatusMsg({ kind: 'err', text });
      toast.error(text);
    }
  };

  const handleExecute = async (planId: string) => {
    setStatusMsg(null);
    try {
      const res = await executeDdlMigration({
        planId,
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        dryRun: false,
        writeCapability: capability?.token ?? null,
        confirmedTableName: tableName,
      });
      setPlan(null);
      const text = `已执行 ${res.executedStatements} 条 DDL（审计 ${res.auditId.slice(0, 8)}）`;
      setStatusMsg({ kind: 'ok', text });
      toast.success(text);
      onSchemaChanged();
    } catch (err) {
      const text = `DDL 执行被拒绝: ${formatIpcError(err)}`;
      setStatusMsg({ kind: 'err', text });
      toast.error(text);
    }
  };

  return (
    <div className="rv-grid-tab">
      {statusMsg && (
        <div className={statusMsg.kind === 'ok' ? 'rv-info-banner mono' : 'rv-error-banner mono'}>
          {statusMsg.text}
        </div>
      )}
      <SchemaDesigner
        connId={tab.connId}
        generation={generation}
        isProd={isProd}
        tableName={tableName}
        columns={columns}
        plan={plan}
        capability={capability}
        onChangeColumns={handleChangeColumns}
        onRunDryRun={() => void handleDryRun()}
        onExecutePlan={(planId) => void handleExecute(planId)}
        onRequestUnlockProd={onRequestUnlockProd}
      />
    </div>
  );
}

function App() {
  const [dataset, setDataset] = useState<DatasetInfo | null>(null);
  const [railPanel, setRailPanel] = useState<'explorer' | 'saved' | 'history'>('explorer');
  const [savedQueries, setSavedQueries] = useState<SavedQueryDto[]>([]);
  const [treeSearch, setTreeSearch] = useState('');
  const [collapsedConns, setCollapsedConns] = useState<Record<string, boolean>>({});
  const [dirtyTabs, setDirtyTabs] = useState<Record<string, number>>({});
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return window.localStorage.getItem('rivet.theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const [executeSignal, setExecuteSignal] = useState(0);
  const [commitSignal, setCommitSignal] = useState(0);
  const [schemasByConnId, setSchemasByConnId] = useState<Record<string, SchemaSnapshotDto>>({});
  const [schemaErrorsByConnId, setSchemaErrorsByConnId] = useState<Record<string, string>>({});

  const activeTab = useWorkspaceStore(selectActiveTab);
  const activeConn = useWorkspaceStore(selectActiveTabConnection);
  const activeGen = useWorkspaceStore(selectActiveTabGeneration);
  const activeTask = useWorkspaceStore(selectActiveTabTask);
  const tabs = useWorkspaceStore((s) => s.tabs.tabs);
  const connectionsById = useWorkspaceStore((s) => s.connections.byId);
  const generationById = useWorkspaceStore((s) => s.connections.generationById);
  const history = useWorkspaceStore((s) => s.history);
  const modalStack = useWorkspaceStore((s) => s.security.modalStack);
  const aiEnabled = useWorkspaceStore((s) => s.security.aiEnabled);
  const capabilityByConnId = useWorkspaceStore((s) => s.security.capabilityByConnId);
  const lastSecurityNotice = useWorkspaceStore((s) => s.security.lastSecurityNotice);

  const [importSourceHandle, setImportSourceHandle] = useState<string | null>(null);
  const [exportDestHandle, setExportDestHandle] = useState<string | null>(null);
  const [transferStaging, setTransferStaging] = useState(false);
  const [transferSessionKey, setTransferSessionKey] = useState(0);
  const [transferRunning, setTransferRunning] = useState(false);
  const [transferProgress, setTransferProgress] = useState<string | null>(null);
  const [transferErrors, setTransferErrors] = useState<ImportRowError[]>([]);
  const transferSessionIdRef = useRef(0);
  const transferStageSeqRef = useRef(0);
  const exportTargetSeqRef = useRef(0);

  const registerConnection = useWorkspaceStore((s) => s.registerConnection);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const selectConnection = useWorkspaceStore((s) => s.selectConnection);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);
  const closeTab = useWorkspaceStore((s) => s.closeTab);
  const openModal = useWorkspaceStore((s) => s.openModal);
  const toggleCommandPalette = useWorkspaceStore((s) => s.toggleCommandPalette);
  const closeTopModal = useWorkspaceStore((s) => s.closeTopModal);
  const revokeConnectionCapability = useWorkspaceStore((s) => s.revokeConnectionCapability);
  const setSecurityNotice = useWorkspaceStore((s) => s.setSecurityNotice);

  const handleDirtyCountChange = useCallback((tabId: string, count: number) => {
    setDirtyTabs((prev) => {
      if ((prev[tabId] ?? 0) === count) return prev;
      return { ...prev, [tabId]: count };
    });
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('rivet.theme', theme);
    } catch {
      // Ignore restricted storage environments
    }
  }, [theme]);

  const refreshSchemaForConn = useCallback(
    async (connId: string, gen: number, silent = true) => {
      setSchemaErrorsByConnId((prev) => {
        if (!prev[connId]) return prev;
        const next = { ...prev };
        delete next[connId];
        return next;
      });
      try {
        const snap = await fetchSchemaSnapshot({ connId, generation: gen });
        setSchemasByConnId((prev) => ({ ...prev, [connId]: snap }));
        if (!silent) toast.success(`已刷新结构（${snap.tables.length} 张表）`);
      } catch (err) {
        const errText = formatIpcError(err);
        const msg = `读取表结构失败: ${errText}`;
        setSchemaErrorsByConnId((prev) => ({ ...prev, [connId]: errText }));
        setSecurityNotice(msg);
        if (!silent) toast.error(msg);
      }
    },
    [setSecurityNotice],
  );

  const refreshSavedQueries = useCallback(async () => {
    try {
      const list = await listSavedQueries(null);
      setSavedQueries(list);
    } catch {
      // Non-Tauri preview or offline
    }
  }, []);

  useEffect(() => {
    // Scrub any legacy plaintext AI API keys from localStorage on startup (T4-03 / R2-P1-5)
    try {
      for (const legacyKey of ['rivet.aiConfig', 'rivet.aiApiKey', 'aiApiKey']) {
        window.localStorage.removeItem(legacyKey);
      }
    } catch {
      // Ignore restricted storage environments
    }
    void refreshSavedQueries();
    getSpikeDatasetInfo()
      .then(setDataset)
      .catch((err) => {
        setSchemaErrorsByConnId((prev) => ({
          ...prev,
          'sqlite-default': formatIpcError(err),
        }));
      });
    listConnections()
      .then((list) => {
        for (const item of list) {
          registerConnection(
            {
              id: item.connId,
              name: item.connId === 'sqlite-default' ? 'sample_ecommerce.db' : item.database,
              engine: item.engine,
              environment: item.environment,
              database: item.database,
              readOnly: item.readOnly,
            },
            item.generation,
          );
          void refreshSchemaForConn(item.connId, item.generation, true);
        }
      })
      .catch((err) => {
        setSchemaErrorsByConnId((prev) => ({
          ...prev,
          'sqlite-default': formatIpcError(err),
        }));
      });
  }, [refreshSchemaForConn, registerConnection]);

  // Global shortcut dispatcher strictly routed through ShortcutScope resolver
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? '';
      const isSqlEditorFocused = target?.dataset?.rivetSqlEditor === 'true';
      const isTextInputFocused =
        tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(target?.isContentEditable);

      const action = resolveShortcutAction(
        {
          key: e.key,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
        },
        {
          activeTabKind: activeTab?.kind ?? null,
          modalStack,
          aiEnabled,
          isTextInputFocused,
          isSqlEditorFocused,
        },
      );

      if (action === 'NONE') return;
      e.preventDefault();

      if (action === 'TOGGLE_COMMAND_PALETTE') {
        toggleCommandPalette();
      } else if (action === 'EXECUTE_SQL') {
        setExecuteSignal((n) => n + 1);
      } else if (action === 'CLOSE_MODAL_OR_CANCEL') {
        if (modalStack.length > 0) closeTopModal();
      } else if (action === 'NEW_SQL_TAB') {
        const connId = activeConn?.id ?? 'sqlite-default';
        openTab({
          kind: 'sql',
          title: '新建 SQL',
          connId,
          sqlText: 'SELECT id, snowflake_id, amount_val\nFROM spike_records\nORDER BY id ASC\nLIMIT 100;',
        });
      } else if (action === 'SAVE_OR_COMMIT') {
        if (activeTab?.kind === 'grid') {
          setCommitSignal((n) => n + 1);
        } else {
          toast.info(
            activeTab?.kind === 'schema'
              ? '请在表结构设计器中先执行 Dry-Run 迁移计划'
              : '当前工作区无待提交暂存变更',
          );
        }
      } else if (action === 'CLOSE_ACTIVE_TAB' && activeTab) {
        void closeTab(activeTab.id);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeConn?.id,
    activeTab,
    aiEnabled,
    closeTab,
    closeTopModal,
    modalStack,
    openTab,
    toggleCommandPalette,
  ]);

  const showCommandPalette = modalStack[modalStack.length - 1] === 'commandPalette';
  const showUnlockModal = modalStack[modalStack.length - 1] === 'unlockProd';
  const showConnectionModal = modalStack[modalStack.length - 1] === 'connection';
  const showTransferModal = modalStack[modalStack.length - 1] === 'export';
  const showAiModal = modalStack[modalStack.length - 1] === 'ai';

  // R4-02 & R4-03: Unified transfer modal lifecycle cleanup across ALL close/switch paths
  useEffect(() => {
    transferSessionIdRef.current += 1;
    transferStageSeqRef.current += 1;
    exportTargetSeqRef.current += 1;
    setImportSourceHandle(null);
    setExportDestHandle(null);
    setTransferStaging(false);
    setTransferProgress(null);
    setTransferErrors([]);
    if (showTransferModal) {
      setTransferSessionKey((k) => k + 1);
    }
  }, [showTransferModal, activeTab?.id, activeTab?.tableName, activeConn?.id]);

  const envClass = activeConn ? `rv-env-${activeConn.environment.toLowerCase()}` : 'rv-env-dev';
  const activeCap = activeConn ? capabilityByConnId[activeConn.id] : undefined;
  const isProdUnlocked = Boolean(
    activeConn &&
      activeCap &&
      !activeCap.revoked &&
      activeCap.generation === activeGen &&
      Date.now() < activeCap.expiresAtMs,
  );
  const effectiveReadOnly = activeConn
    ? activeConn.environment === 'PROD'
      ? !isProdUnlocked
      : activeConn.readOnly
    : true;

  const activeConnTables = useMemo(
    () => (activeConn ? schemasByConnId[activeConn.id]?.tables.map((t) => t.name) ?? [] : []),
    [activeConn, schemasByConnId],
  );

  const handleRelockProd = useCallback(() => {
    if (!activeConn) return;
    void relockProdConnection({ connId: activeConn.id, generation: activeGen })
      .then(() => {
        revokeConnectionCapability(activeConn.id, '已在 Rust 后端复锁生产连接');
        toast.info('PROD 连接已立即复锁为只读模式');
      })
      .catch((err) => toast.error(`复锁失败: ${formatIpcError(err)}`));
  }, [activeConn, activeGen, revokeConnectionCapability]);

  const openNewSqlTab = useCallback(() => {
    const connId = activeConn?.id ?? 'sqlite-default';
    openTab({
      kind: 'sql',
      title: 'SQL 查询',
      connId,
      sqlText: 'SELECT id, snowflake_id, amount_val\nFROM spike_records\nORDER BY id ASC\nLIMIT 100;',
    });
  }, [activeConn?.id, openTab]);

  return (
    <div className="rv-app">
      {/* Titlebar (44px) */}
      <header className="rv-titlebar">
        <div className="rv-titlebar-left">
          <span className="rv-brand-wrap">
            <IconRivetMark size={18} />
            <span className="rv-brand">Rivet</span>
          </span>
          <span className="rv-title-divider" />
          {activeConn && (
            <div className="rv-conn-breadcrumb">
              <span className={`rv-env-dot ${envClass}`} />
              <span className="rv-truncate" title={activeConn.database}>
                {activeConn.name}
              </span>
              <span className={`rv-env-tag mono ${envClass}`}>{activeConn.environment}</span>
              {activeConn.environment === 'PROD' ? (
                isProdUnlocked ? (
                  <button
                    type="button"
                    className="rv-lock-chip is-unlocked is-clickable mono"
                    onClick={handleRelockProd}
                    title="点击立即复锁为只读"
                  >
                    <IconUnlock size={11} />
                    <span>UNLOCKED · 复锁</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="rv-lock-chip is-ro is-clickable mono"
                    onClick={() => openModal('unlockProd')}
                    title="生产只读保护已启用；点击申请临时解锁"
                  >
                    <IconLock size={11} />
                    <span>RO · 解锁</span>
                  </button>
                )
              ) : (
                <span className={`rv-lock-chip mono ${effectiveReadOnly ? 'is-ro' : 'is-unlocked'}`}>
                  {effectiveReadOnly ? <IconLock size={11} /> : <IconUnlock size={11} />}
                  <span>{effectiveReadOnly ? 'RO' : 'RW'}</span>
                </span>
              )}
            </div>
          )}
        </div>

        <button type="button" className="rv-cmd-trigger" onClick={toggleCommandPalette}>
          <span className="rv-cmd-trigger-left">
            <IconSearch size={13} />
            <span className="rv-truncate">搜索表、连接或命令...</span>
          </span>
          <kbd className="mono">Ctrl+K</kbd>
        </button>

        <div className="rv-titlebar-right">
          <button type="button" className="btn" onClick={openNewSqlTab} title="新建 SQL 查询 (Ctrl+T)">
            <IconTerminal size={13} />
            <span className="rv-btn-label-hide-sm">新建查询</span>
          </button>
          <button type="button" className="btn" onClick={() => openModal('export')} title="数据导入 / 导出">
            <IconTransfer size={13} />
            <span className="rv-btn-label-hide-sm">导入/导出</span>
          </button>
          <button type="button" className="btn" onClick={() => openModal('connection')} title="新建数据库连接">
            <IconPlus size={13} />
            <span className="rv-btn-label-hide-sm">新建连接</span>
          </button>
          <button
            type="button"
            className="rv-icon-btn"
            style={{ color: 'var(--text-primary)' }}
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            aria-label="切换主题"
          >
            {theme === 'dark' ? <IconSun size={15} /> : <IconMoon size={15} />}
          </button>
        </div>
      </header>

      <div className="rv-body">
        {/* 44px Activity Rail */}
        <nav className="rv-rail" aria-label="主导航">
          <button
            type="button"
            className={`rv-rail-btn ${railPanel === 'explorer' ? 'is-active' : ''}`}
            onClick={() => setRailPanel('explorer')}
            title="对象资源管理器"
          >
            <IconDatabase size={16} />
          </button>
          <button
            type="button"
            className={`rv-rail-btn ${railPanel === 'saved' ? 'is-active' : ''}`}
            onClick={() => {
              setRailPanel('saved');
              void refreshSavedQueries();
            }}
            title="已保存的查询"
          >
            <IconBookmark size={16} />
          </button>
          <button
            type="button"
            className={`rv-rail-btn ${railPanel === 'history' ? 'is-active' : ''}`}
            onClick={() => setRailPanel('history')}
            title="脱敏执行历史"
          >
            <IconHistory size={16} />
          </button>
          <button
            type="button"
            className={`rv-rail-btn ${activeTab?.kind === 'er' ? 'is-active' : ''}`}
            onClick={() =>
              openTab({
                kind: 'er',
                title: `ER 图 · ${activeConn?.name ?? 'SQLite'}`,
                connId: activeConn?.id ?? 'sqlite-default',
              })
            }
            title="交互式 ER 关系图"
          >
            <IconShare2 size={16} />
          </button>
          <button
            type="button"
            className={`rv-rail-btn ${activeTab?.kind === 'diff' ? 'is-active' : ''}`}
            onClick={() =>
              openTab({
                kind: 'diff',
                title: '结构比对',
                connId: activeConn?.id ?? 'sqlite-default',
              })
            }
            title="结构比对 (Schema Diff)"
          >
            <IconGitCompare size={16} />
          </button>
          <button
            type="button"
            className="rv-rail-btn"
            onClick={() =>
              openTab({
                kind: 'schema',
                title: `结构 · ${activeTab?.tableName ?? activeConnTables[0] ?? 'spike_records'}`,
                connId: activeConn?.id ?? 'sqlite-default',
                tableName: activeTab?.tableName ?? activeConnTables[0] ?? 'spike_records',
              })
            }
            title="表结构设计器"
          >
            <IconColumns size={16} />
          </button>
          <button
            type="button"
            className={`rv-rail-btn ${activeTab?.kind === 'redis' ? 'is-active' : ''}`}
            onClick={() =>
              openTab({
                kind: 'redis',
                title: 'Redis 工作台',
                connId: activeConn?.id ?? 'sqlite-default',
              })
            }
            title="Redis 工作台（游标 SCAN / 安全 CLI）"
          >
            <IconLayers size={16} />
          </button>
          <button
            type="button"
            className="rv-rail-btn"
            onClick={() => openModal('ai')}
            title="AI SQL 助手（Schema-Only）"
          >
            <IconSparkles size={16} />
          </button>
          <div className="rv-rail-spacer" />
          <button
            type="button"
            className={`rv-rail-btn ${activeTab?.kind === 'spike1' ? 'is-active' : ''}`}
            onClick={() =>
              openTab({
                kind: 'spike1',
                title: 'Spike 1 流式诊断',
                connId: 'sqlite-default',
              })
            }
            title="Spike 1 100k 流式背压诊断"
          >
            <IconActivity size={16} />
          </button>
        </nav>

        {/* Left Secondary Panel (Explorer or History) */}
        <aside className="rv-sidebar">
          {railPanel === 'explorer' ? (
            <>
              <div className="rv-sidebar-top">
                <div className="rv-sidebar-header">
                  <span className="rv-sidebar-heading">对象资源管理器</span>
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    title="新建连接"
                    onClick={() => openModal('connection')}
                  >
                    <IconPlus size={13} />
                  </button>
                </div>
                <div className="rv-search-box">
                  <IconSearch size={12} />
                  <input
                    className="rv-search-input"
                    placeholder="筛选表或连接..."
                    value={treeSearch}
                    onChange={(e) => setTreeSearch(e.target.value)}
                  />
                </div>
              </div>

              <div className="rv-sidebar-scroll">
                {Object.values(connectionsById).map((conn) => {
                  const connGen = generationById[conn.id] ?? 1;
                  const snap = schemasByConnId[conn.id];
                  const q = treeSearch.trim().toLowerCase();
                  const connMatches = !q || conn.name.toLowerCase().includes(q);
                  const connTables = (snap?.tables ?? []).filter(
                    (t) => connMatches || t.name.toLowerCase().includes(q),
                  );
                  if (!connMatches && connTables.length === 0) return null;
                  const isCollapsed = Boolean(collapsedConns[conn.id]) && !q;

                  return (
                    <div key={conn.id} className="rv-tree-group">
                      <div
                        className={`rv-tree-conn-row ${activeConn?.id === conn.id ? 'is-active' : ''}`}
                        onClick={() => {
                          selectConnection(conn.id);
                          setCollapsedConns((prev) => ({ ...prev, [conn.id]: !prev[conn.id] }));
                          if (!snap) void refreshSchemaForConn(conn.id, connGen, true);
                        }}
                      >
                        <span style={{ color: 'var(--text-muted)', display: 'inline-flex' }}>
                          {isCollapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
                        </span>
                        <span className={`rv-env-dot rv-env-${conn.environment.toLowerCase()}`} />
                        <span className="rv-truncate" title={conn.database}>
                          {conn.name}
                        </span>
                        <span className="rv-tree-conn-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="Ping 检测延迟"
                            onClick={() => {
                              void pingConnection({ connId: conn.id, generation: connGen })
                                .then((p) => {
                                  const msg = `Ping ${conn.name}: ${p.serverVersion} (${p.latencyMs}ms)`;
                                  setSecurityNotice(msg);
                                  toast.success(msg);
                                })
                                .catch((err) => toast.error(`Ping 失败: ${formatIpcError(err)}`));
                            }}
                          >
                            <IconPlug size={11} />
                          </button>
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="刷新表结构"
                            onClick={() => void refreshSchemaForConn(conn.id, connGen, false)}
                          >
                            <IconRefresh size={11} />
                          </button>
                          {conn.id !== 'sqlite-default' && (
                            <button
                              type="button"
                              className="rv-icon-btn-xs"
                              title="关闭连接"
                              onClick={() => {
                                void closeConnection({ connId: conn.id, generation: connGen })
                                  .then(() => {
                                    revokeConnectionCapability(conn.id, '连接已关闭');
                                    toast.info(`已关闭连接 ${conn.name}`);
                                  })
                                  .catch((err) => toast.error(`关闭失败: ${formatIpcError(err)}`));
                              }}
                            >
                              <IconX size={11} />
                            </button>
                          )}
                        </span>
                      </div>

                      {!isCollapsed &&
                        (connTables.length === 0 ? (
                          schemaErrorsByConnId[conn.id] ? (
                            <div
                              className="rv-muted"
                              style={{
                                padding: '6px 12px 6px 24px',
                                fontSize: 11,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 6,
                              }}
                            >
                              <span className="warn">未连接桌面后端</span>
                              <button
                                type="button"
                                className="btn"
                                style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                                onClick={() => void refreshSchemaForConn(conn.id, connGen, false)}
                              >
                                重试
                              </button>
                            </div>
                          ) : (
                            <div className="rv-muted" style={{ padding: '4px 24px', fontSize: 11 }}>
                              {snap ? '暂无匹配数据表' : '正在加载结构...'}
                            </div>
                          )
                        ) : (
                          connTables.map((tbl) => {
                            const isActiveTbl =
                              activeTab?.kind === 'grid' &&
                              activeTab.connId === conn.id &&
                              activeTab.tableName === tbl.name;
                            return (
                              <div
                                key={`${conn.id}-${tbl.name}`}
                                className={`rv-tree-table-row ${isActiveTbl ? 'is-active' : ''}`}
                                onClick={() =>
                                  openTab({
                                    kind: 'grid',
                                    title: tbl.name,
                                    connId: conn.id,
                                    tableName: tbl.name,
                                  })
                                }
                              >
                                <IconTable size={12} />
                                <span className="rv-truncate mono">{tbl.name}</span>
                                <span className="rv-tree-table-meta">
                                  <span className="rv-tree-col-count mono">{tbl.columns.length}c</span>
                                  <button
                                    type="button"
                                    className="rv-icon-btn-xs rv-tree-hover-btn"
                                    title={`设计 ${tbl.name} 表结构`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openTab({
                                        kind: 'schema',
                                        title: `结构 · ${tbl.name}`,
                                        connId: conn.id,
                                        tableName: tbl.name,
                                      });
                                    }}
                                  >
                                    <IconColumns size={11} />
                                  </button>
                                </span>
                              </div>
                            );
                          })
                        ))}
                    </div>
                  );
                })}
              </div>
            </>
          ) : railPanel === 'saved' ? (
            <>
              <div className="rv-sidebar-top">
                <div className="rv-sidebar-header">
                  <span className="rv-sidebar-heading">已保存的查询</span>
                  <span className="rv-muted mono">{savedQueries.length}</span>
                </div>
              </div>
              <div className="rv-sidebar-scroll">
                {savedQueries.length === 0 ? (
                  <div className="rv-grid-empty" style={{ padding: '24px 8px', fontSize: 12 }}>
                    尚无已保存查询（可在 SQL 控制台点击「保存」）
                  </div>
                ) : (
                  savedQueries.map((sq) => (
                    <div
                      key={sq.id}
                      className="rv-history-item is-clickable"
                      onClick={() =>
                        openTab({
                          kind: 'sql',
                          title: sq.title,
                          connId: sq.connId ?? activeConn?.id ?? 'sqlite-default',
                          sqlText: sq.sqlText,
                        })
                      }
                    >
                      <div
                        className="rv-history-meta"
                        style={{ justifyContent: 'space-between', color: 'var(--text-primary)' }}
                      >
                        <strong className="rv-truncate" style={{ fontSize: 12 }}>
                          {sq.title}
                        </strong>
                        <button
                          type="button"
                          className="rv-icon-btn-xs"
                          title="删除已保存查询"
                          onClick={(e) => {
                            e.stopPropagation();
                            void deleteSavedQuery(sq.id)
                              .then(() => {
                                toast.info(`已删除查询「${sq.title}」`);
                                void refreshSavedQueries();
                              })
                              .catch((err) => toast.error(`删除失败: ${formatIpcError(err)}`));
                          }}
                        >
                          <IconTrash size={11} />
                        </button>
                      </div>
                      <div className="rv-history-sql mono rv-truncate" title={sq.sqlText}>
                        {sq.sqlText}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          ) : (
            <>
              <div className="rv-sidebar-top">
                <div className="rv-sidebar-header">
                  <span className="rv-sidebar-heading">脱敏执行历史</span>
                  <span className="rv-muted mono">{history.length}</span>
                </div>
              </div>
              <div className="rv-sidebar-scroll">
                {history.length === 0 ? (
                  <div className="rv-grid-empty" style={{ padding: '24px 8px', fontSize: 12 }}>
                    尚无 SQL 执行历史
                  </div>
                ) : (
                  history.map((item) => (
                    <div
                      key={item.id}
                      className="rv-history-item is-clickable"
                      onClick={() =>
                        openTab({
                          kind: 'sql',
                          title: '历史 SQL',
                          connId: item.connId,
                          sqlText: item.sqlRedacted,
                        })
                      }
                    >
                      <div className="rv-history-meta mono">
                        <span className={`rv-status-pill rv-status-${item.status}`}>{item.status}</span>
                        <span>{item.rowsReturned} rows</span>
                      </div>
                      <div className="rv-history-sql mono rv-truncate" title={item.sqlRedacted}>
                        {item.sqlRedacted}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </aside>

        {/* Main Workspace */}
        <main className="rv-workspace">
          <div className="rv-tabbar" role="tablist">
            {tabs.map((tab) => {
              const isActive = activeTab?.id === tab.id;
              const isDirty = (dirtyTabs[tab.id] ?? 0) > 0;
              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  className={`rv-tab ${isActive ? 'is-active' : ''}`}
                  onClick={() => setActiveTab(tab.id)}
                >
                  <span style={{ color: 'var(--text-muted)', display: 'inline-flex', flexShrink: 0 }}>
                    {tab.kind === 'grid' ? (
                      <IconTable size={12} />
                    ) : tab.kind === 'sql' ? (
                      <IconTerminal size={12} />
                    ) : tab.kind === 'schema' ? (
                      <IconColumns size={12} />
                    ) : tab.kind === 'er' ? (
                      <IconShare2 size={12} />
                    ) : tab.kind === 'diff' ? (
                      <IconGitCompare size={12} />
                    ) : tab.kind === 'redis' ? (
                      <IconLayers size={12} />
                    ) : (
                      <IconActivity size={12} />
                    )}
                  </span>
                  <span className="rv-truncate">{tab.title}</span>
                  {isDirty && <span className="rv-tab-dirty-dot" title="存在未提交暂存变更" />}
                  <button
                    type="button"
                    className="rv-tab-close"
                    aria-label={`关闭 ${tab.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void closeTab(tab.id);
                    }}
                  >
                    <IconX size={11} />
                  </button>
                </div>
              );
            })}
          </div>

          <div className="rv-pane">
            {!activeTab ? (
              <div className="rv-grid-empty">
                <IconDatabase size={26} />
                <span>从左侧选择数据表，或按 Ctrl+T 新建 SQL 查询</span>
                <div className="rv-grid-toolbar-group" style={{ marginTop: 6 }}>
                  <button type="button" className="btn btn-primary" onClick={openNewSqlTab}>
                    <IconTerminal size={13} />
                    <span>新建 SQL 查询</span>
                  </button>
                  <button type="button" className="btn" onClick={toggleCommandPalette}>
                    <IconSearch size={13} />
                    <span>打开命令面板 (Ctrl+K)</span>
                  </button>
                </div>
              </div>
            ) : activeTab.kind === 'grid' ? (
              <GridTabPane
                key={activeTab.id}
                tab={activeTab}
                generation={activeGen}
                readOnly={effectiveReadOnly}
                tableMeta={schemasByConnId[activeTab.connId]?.tables.find(
                  (t) => t.name === (activeTab.tableName ?? 'spike_records'),
                )}
                capability={activeCap}
                commitSignal={commitSignal}
                onDirtyCountChange={handleDirtyCountChange}
              />
            ) : activeTab.kind === 'sql' ? (
              <SqlConsole
                key={activeTab.id}
                tab={activeTab}
                generation={activeGen}
                readOnly={effectiveReadOnly}
                executeSignal={executeSignal}
                onSaveQuery={async (title, sqlText) => {
                  try {
                    await saveNamedQuery({
                      connId: activeTab.connId,
                      title,
                      sqlText,
                    });
                    toast.success(`已保存查询「${title}」`);
                    await refreshSavedQueries();
                  } catch (err) {
                    toast.error(`保存失败: ${formatIpcError(err)}`);
                  }
                }}
                onOpenAiAssistant={() => openModal('ai')}
              />
            ) : activeTab.kind === 'schema' ? (
              <SchemaTabPane
                key={activeTab.id}
                tab={activeTab}
                engine={activeConn?.engine ?? 'sqlite'}
                isProd={activeConn?.environment === 'PROD'}
                generation={activeGen}
                tableMeta={schemasByConnId[activeTab.connId]?.tables.find(
                  (t) => t.name === (activeTab.tableName ?? 'spike_records'),
                )}
                capability={activeCap}
                onRequestUnlockProd={() => openModal('unlockProd')}
                onSchemaChanged={() => {
                  if (activeConn) void refreshSchemaForConn(activeConn.id, activeGen, true);
                }}
              />
            ) : activeTab.kind === 'er' ? (
              <ErDiagram
                key={`${activeTab.connId}-${schemasByConnId[activeTab.connId]?.schemaHash ?? ''}`}
                connId={activeTab.connId}
                snapshot={schemasByConnId[activeTab.connId]}
                onOpenTable={(tbl) =>
                  openTab({
                    kind: 'grid',
                    title: tbl,
                    connId: activeTab.connId,
                    tableName: tbl,
                  })
                }
              />
            ) : activeTab.kind === 'diff' ? (
              <SchemaDiffView
                key={activeTab.id}
                connections={Object.values(connectionsById)}
                generationById={generationById}
                defaultSourceId={activeConn?.id ?? 'sqlite-default'}
                onLoadSqlInTarget={(targetConnId, sql) =>
                  openTab({
                    kind: 'sql',
                    title: 'Schema Diff 迁移脚本',
                    connId: targetConnId,
                    sqlText: sql,
                  })
                }
              />
            ) : activeTab.kind === 'redis' ? (
              <RedisWorkbench key={activeTab.id} ownerId={activeTab.id} />
            ) : (
              <Spike1CompatPanel dataset={dataset} />
            )}
          </div>
        </main>
      </div>

      {/* Statusbar (24px) */}
      <footer className="rv-statusbar mono">
        <span className="rv-truncate">
          {activeConn ? `${activeConn.engine.toUpperCase()} · ${activeConn.database}` : '无活动连接'}
          {lastSecurityNotice ? ` · ${lastSecurityNotice}` : ''}
        </span>
        <span style={{ flexShrink: 0 }}>
          Gen #{activeGen} · {effectiveReadOnly ? 'ReadOnly' : 'Writable'} ·{' '}
          {activeTask ? `Task ${activeTask.status}` : 'Idle'}
        </span>
      </footer>

      {showUnlockModal && activeConn && (
        <UnlockProdModal
          connId={activeConn.id}
          connName={activeConn.name}
          generation={activeGen}
          ownerId={activeTab?.id ?? 'main'}
          onClose={closeTopModal}
        />
      )}

      {showConnectionModal && (
        <NewConnectionModal
          onCreated={(conn, gen) => {
            registerConnection(conn, gen);
            selectConnection(conn.id);
            toast.success(`已创建连接 ${conn.name} (${conn.environment})`);
            void refreshSchemaForConn(conn.id, gen, true);
          }}
          onClose={closeTopModal}
        />
      )}

      {showTransferModal && activeConn && (() => {
        const targetTableName =
          activeTab?.tableName ??
          schemasByConnId[activeConn.id]?.tables[0]?.name ??
          'spike_records';
        const targetTableMeta = schemasByConnId[activeConn.id]?.tables.find(
          (t) => t.name === targetTableName,
        );
        const targetCols =
          targetTableMeta && targetTableMeta.columns.length > 0
            ? targetTableMeta.columns.map((c) => c.name)
            : ['id', 'snowflake_id', 'amount_val', 'payload'];
        const targetPks =
          targetTableMeta?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ?? [];
        const pkList = targetPks.length > 0 ? targetPks : ['id'];

        return (
          <TransferWizard
            key={`${activeConn.id}:${targetTableName}:${transferSessionKey}`}
            tableName={targetTableName}
            tableColumns={targetCols}
            importSourceHandle={importSourceHandle}
            exportDestHandle={exportDestHandle}
            isStaging={transferStaging}
            isRunning={transferRunning}
            progressText={transferProgress}
            errors={transferErrors}
            onSelectExportTarget={(fmt) => {
              const ext = fmt === 'json' ? 'json' : fmt === 'sql' ? 'sql' : 'csv';
              const fname = `${targetTableName}_${Date.now()}.${ext}`;
              const reqSession = transferSessionIdRef.current;
              const reqSeq = ++exportTargetSeqRef.current;
              setExportDestHandle(null);
              void registerScopedTransferFile(fname)
                .then((handle) => {
                  if (
                    transferSessionIdRef.current !== reqSession ||
                    exportTargetSeqRef.current !== reqSeq
                  ) {
                    return;
                  }
                  setExportDestHandle(handle);
                  setTransferProgress(`已签发导出受控句柄: ${handle}`);
                })
                .catch((err) => {
                  if (
                    transferSessionIdRef.current !== reqSession ||
                    exportTargetSeqRef.current !== reqSeq
                  ) {
                    return;
                  }
                  setTransferProgress(`句柄申请失败: ${formatIpcError(err)}`);
                });
            }}
            onStageImportFile={(fileName, content) => {
              const reqSession = transferSessionIdRef.current;
              const reqSeq = ++transferStageSeqRef.current;
              setImportSourceHandle(null);
              setTransferStaging(true);
              setTransferProgress(`正在暂存 ${fileName}...`);
              void stageImportCsvBytes(fileName, content)
                .then((handle) => {
                  if (
                    transferSessionIdRef.current !== reqSession ||
                    transferStageSeqRef.current !== reqSeq
                  ) {
                    return;
                  }
                  setImportSourceHandle(handle);
                  setTransferStaging(false);
                  setTransferProgress(`已将 ${fileName} 暂存为导入句柄: ${handle}`);
                })
                .catch((err) => {
                  if (
                    transferSessionIdRef.current !== reqSession ||
                    transferStageSeqRef.current !== reqSeq
                  ) {
                    return;
                  }
                  setTransferStaging(false);
                  setTransferProgress(`文件暂存失败: ${formatIpcError(err)}`);
                });
            }}
            onInvalidateImportHandle={() => {
              transferStageSeqRef.current += 1;
              setImportSourceHandle(null);
              setTransferStaging(false);
            }}
            onStartImport={(opts) => {
              const reqSession = transferSessionIdRef.current;
              setTransferRunning(true);
              setTransferErrors([]);
              void startImport({
                connId: activeConn.id,
                generation: activeGen,
                ownerId: activeTab?.id ?? 'main',
                table: { schema: null, name: targetTableName },
                format: 'csv',
                sourceHandle: opts.scopedHandle,
                conflict: opts.conflict,
                primaryKeyColumns: pkList,
                options: {
                  literalNullAsSqlNull: opts.literalNullAsSqlNull,
                  nullTokens: opts.nullTokens,
                  delimiter: 44,
                  batchSize: 500,
                },
                writeCapability: activeCap?.token ?? '',
              })
                .then((res) => {
                  if (transferSessionIdRef.current !== reqSession) return;
                  setTransferErrors(res.errors);
                  if (res.cancelled) {
                    const msg = `导入已取消: 已提交 ${res.imported} / 更新 ${res.updated} / 跳过 ${res.skipped} / 失败 ${res.failed}`;
                    setTransferProgress(msg);
                    toast.warn(msg);
                  } else {
                    const msg = `导入完成: 新增 ${res.imported} / 更新 ${res.updated} / 跳过 ${res.skipped} / 失败 ${res.failed}`;
                    setTransferProgress(msg);
                    toast.success(msg);
                  }
                })
                .catch((err) => {
                  if (transferSessionIdRef.current !== reqSession) return;
                  const msg = `导入被拦截: ${formatIpcError(err)}`;
                  setTransferProgress(msg);
                  toast.error(msg);
                })
                .finally(() => setTransferRunning(false));
            }}
            onStartExport={(opts) => {
              const reqSession = transferSessionIdRef.current;
              setExportDestHandle(null);
              setTransferRunning(true);
              void startExport({
                connId: activeConn.id,
                generation: activeGen,
                ownerId: activeTab?.id ?? 'main',
                table: { schema: null, name: targetTableName },
                destinationHandle: opts.scopedHandle,
                format: opts.format,
                maskMode: opts.maskMode,
                writeCapability: activeCap?.token ?? null,
                includeUtf8Bom: opts.format === 'csv',
                csvNullToken: '\\N',
              })
                .then((res) => {
                  if (transferSessionIdRef.current !== reqSession) return;
                  if (res.cancelled) {
                    const msg = `导出已取消（未生成目标文件，已处理 ${res.rowsWritten} 行）`;
                    setTransferProgress(msg);
                    toast.warn(msg);
                  } else {
                    const msg = `原子导出完成: ${res.rowsWritten} 行 / ${res.bytesWritten} B`;
                    setTransferProgress(msg);
                    toast.success(msg);
                  }
                })
                .catch((err) => {
                  if (transferSessionIdRef.current !== reqSession) return;
                  const msg = `导出失败: ${formatIpcError(err)}`;
                  setTransferProgress(msg);
                  toast.error(msg);
                })
                .finally(() => setTransferRunning(false));
            }}
            onCancelTask={() => {
              void cancelTransferTask()
                .then((cancelled) => {
                  const msg = cancelled ? '已向 Rust 后端发送传输取消信号' : '当前无运行中的传输任务';
                  setTransferProgress(msg);
                  toast.info(msg);
                })
                .catch((err) => setTransferProgress(`取消失败: ${formatIpcError(err)}`));
            }}
            onClose={closeTopModal}
          />
        );
      })()}

      {showAiModal && activeConn && (
        <AiAssistantModal
          connId={activeConn.id}
          connName={activeConn.name}
          generation={activeGen}
          availableTables={activeConnTables}
          onInsertSql={(sql) =>
            openTab({
              kind: 'sql',
              title: 'AI 生成 SQL',
              connId: activeConn.id,
              sqlText: sql,
            })
          }
          onClose={closeTopModal}
        />
      )}

      {showCommandPalette && (
        <CommandPalette
          connections={Object.values(connectionsById).map((c) => ({
            id: c.id,
            name: c.name,
            environment: c.environment,
          }))}
          activeConnId={activeConn?.id ?? null}
          activeConnIsProd={activeConn?.environment === 'PROD'}
          isProdUnlocked={isProdUnlocked}
          tables={activeConnTables}
          theme={theme}
          onOpenTable={(tbl) =>
            openTab({
              kind: 'grid',
              title: tbl,
              connId: activeConn?.id ?? 'sqlite-default',
              tableName: tbl,
            })
          }
          onOpenTableSchema={(tbl) =>
            openTab({
              kind: 'schema',
              title: `结构 · ${tbl}`,
              connId: activeConn?.id ?? 'sqlite-default',
              tableName: tbl,
            })
          }
          onSelectConnection={(connId) => {
            selectConnection(connId);
            const g = generationById[connId] ?? 1;
            if (!schemasByConnId[connId]) void refreshSchemaForConn(connId, g, true);
          }}
          onNewSqlTab={openNewSqlTab}
          onNewConnection={() => openModal('connection')}
          onOpenTransfer={() => openModal('export')}
          onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          onUnlockOrRelockProd={() => {
            if (isProdUnlocked) {
              handleRelockProd();
            } else {
              openModal('unlockProd');
            }
          }}
          onRefreshSchema={() => {
            if (activeConn) void refreshSchemaForConn(activeConn.id, activeGen, false);
          }}
          onOpenErDiagram={() =>
            openTab({
              kind: 'er',
              title: `ER 图 · ${activeConn?.name ?? 'SQLite'}`,
              connId: activeConn?.id ?? 'sqlite-default',
            })
          }
          onOpenSchemaDiff={() =>
            openTab({
              kind: 'diff',
              title: '结构比对',
              connId: activeConn?.id ?? 'sqlite-default',
            })
          }
          onOpenAiAssistant={() => openModal('ai')}
          onOpenRedisWorkbench={() =>
            openTab({
              kind: 'redis',
              title: 'Redis 工作台',
              connId: activeConn?.id ?? 'sqlite-default',
            })
          }
          onOpenSpikePanel={() =>
            openTab({
              kind: 'spike1',
              title: 'Spike 1 流式诊断',
              connId: 'sqlite-default',
            })
          }
          onClose={closeTopModal}
        />
      )}

      <ToastContainer />
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
