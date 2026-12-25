import React, { useCallback, useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { DatasetInfo, getSpikeDatasetInfo } from './ipc';
import {
  ackQueryV1,
  cancelTransferTask,
  closeConnection,
  commitGridTx,
  createConnection,
  executeDdlMigration,
  fetchSchemaSnapshot,
  formatIpcError,
  listConnections,
  parseConnectionUri,
  pingConnection,
  planDdlMigration,
  QUERY_PROTOCOL_VERSION,
  registerScopedTransferFile,
  relockProdConnection,
  stageImportCsvBytes,
  startExport,
  startImport,
  startQueryV1,
  type ColumnDraftDto,
  type MigrationPlanDto,
  type SchemaSnapshotDto,
  type SchemaTableDto,
} from './ipc/query_v1';
import { UnlockProdModal } from './connection/UnlockProdModal';
import { DataGrid } from './grid/DataGrid';
import {
  advanceKeysetCursor,
  buildKeysetPageRequest,
  createInitialKeysetState,
  rewindKeysetCursor,
  type PageSize,
  type SortDirection,
} from './grid/keyset';
import { SchemaDesigner } from './schema/SchemaDesigner';
import { SqlConsole } from './sql/SqlConsole';
import { resolveShortcutAction } from './sql/shortcuts';
import { SpikeStreamSession, StreamMetrics } from './stream';
import {
  selectActiveTab,
  selectActiveTabConnection,
  selectActiveTabGeneration,
  selectActiveTabTask,
} from './store/selectors';
import { useWorkspaceStore, type TabView } from './store/workspace';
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
          开始 100,000 行流式传输 (Spike 1)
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
          取消任务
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

      {error && <div className="rv-error-banner mono">Error: {error}</div>}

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

function GridTabPane({
  tab,
  generation,
  tableMeta,
  capability,
  commitSignal,
}: {
  tab: TabView;
  generation: number;
  tableMeta?: SchemaTableDto;
  capability?: import('./store/security').CapabilityView;
  commitSignal: number;
}) {
  const [pageState, setPageState] = useState(() => createInitialKeysetState(500));
  const [pageIndex, setPageIndex] = useState(0);
  const [editPkValue, setEditPkValue] = useState('');
  const [editColName, setEditColName] = useState('');
  const [editNewValue, setEditNewValue] = useState('');
  const [editExpectedValue, setEditExpectedValue] = useState('');
  const [commitMsg, setCommitMsg] = useState<string | null>(null);
  const beginTaskStart = useWorkspaceStore((s) => s.beginTaskStart);
  const endTaskStart = useWorkspaceStore((s) => s.endTaskStart);
  const registerTask = useWorkspaceStore((s) => s.registerTask);
  const handleStreamEvent = useWorkspaceStore((s) => s.handleStreamEvent);
  const setTabError = useWorkspaceStore((s) => s.setTabError);
  const activeTask = useWorkspaceStore((s) =>
    tab.activeTaskId ? s.tasks.byId[tab.activeTaskId] ?? null : null,
  );
  const isLoading = activeTask?.status === 'Running' || activeTask?.status === 'Cancelling';

  const pkCols = React.useMemo(() => {
    const pks = tableMeta?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ?? [];
    return pks.length > 0 ? pks : ['id'];
  }, [tableMeta]);

  const isSingleIntegerPk = React.useMemo(() => {
    if (pkCols.length !== 1) return false;
    const pkCol = pkCols[0]!;
    const meta = tableMeta?.columns.find((c) => c.name === pkCol);
    if (!meta) return pkCol === 'id';
    return /INT/i.test(meta.dataType);
  }, [pkCols, tableMeta]);

  const selectColumnsSql = React.useMemo(() => {
    if (!tableMeta || tableMeta.columns.length === 0) return '*';
    return tableMeta.columns.map((c) => `"${c.name.replace(/"/g, '""')}"`).join(', ');
  }, [tableMeta]);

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

  // Derive keyset nextCursor from last row's PK cell when page is full
  const pkColIndex = React.useMemo(() => {
    const pkCol = pkCols[0] ?? 'id';
    const idx = tab.result.columns.findIndex((c) => c === pkCol);
    return idx >= 0 ? idx : 0;
  }, [pkCols, tab.result.columns]);

  // P1-3: In SQLite dynamic typing, an INT-declared PK column can still hold TEXT values.
  // Verify actual loaded PK cell runtime kinds before using integer keyset cursor!
  const allLoadedPksAreInteger = React.useMemo(() => {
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

  const loadPage = useCallback(
    async (
      limit: PageSize,
      sortCol: string | null,
      sortDir: SortDirection,
      afterCursor: string | null = null,
      offsetIndex = 0,
      allowIntegerKeyset = true,
    ) => {
      if (!beginTaskStart(tab.id)) return;
      const table = tab.tableName ?? 'spike_records';
      const pkCol = pkCols[0] ?? 'id';
      const quotedPk = `"${pkCol.replace(/"/g, '""')}"`;
      const useIntegerKeyset =
        allowIntegerKeyset &&
        isSingleIntegerPk &&
        (!sortCol || sortCol === pkCol) &&
        (offsetIndex === 0 || (afterCursor !== null && /^-?\d+$/.test(afterCursor)));

      // Use exact integer keyset cursor ONLY for verified integer single-PK sort;
      // use deterministic full-PK tie-breaker OFFSET for text PKs, INT-declared PKs storing text,
      // composite PKs, and non-PK sorts so page 2 NEVER duplicates page 1 or drops rows!
      let sql: string;
      if (useIntegerKeyset) {
        const dir = sortCol ? sortDir.toUpperCase() : 'ASC';
        const whereClause =
          afterCursor && /^-?\d+$/.test(afterCursor)
            ? dir === 'DESC'
              ? `WHERE ${quotedPk} < ${afterCursor}`
              : `WHERE ${quotedPk} > ${afterCursor}`
            : '';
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
        const offset = Math.max(0, offsetIndex) * limit;
        sql = `SELECT ${selectColumnsSql} FROM "${table.replace(/"/g, '""')}" ORDER BY ${orderTerms.join(', ')} LIMIT ${limit} OFFSET ${offset}`;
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

  const lastRowId = React.useMemo(() => {
    const last = tab.result.rows[tab.result.rows.length - 1];
    const pkCell = last?.[pkColIndex];
    if (!pkCell) return null;
    if (pkCell.kind === 'int64' || pkCell.kind === 'uInt64') {
      return pkCell.text;
    }
    return null;
  }, [pkColIndex, tab.result.rows]);

  const effectiveUseIntegerKeyset = React.useMemo(() => {
    const pkCol = pkCols[0] ?? 'id';
    return allLoadedPksAreInteger && (!pageState.sortColumn || pageState.sortColumn === pkCol);
  }, [allLoadedPksAreInteger, pageState.sortColumn, pkCols]);

  const effectivePageState = React.useMemo(() => {
    const hasMore = tab.result.rows.length >= pageState.limit;
    return {
      ...pageState,
      prevCursors: effectiveUseIntegerKeyset
        ? pageState.prevCursors
        : Array.from({ length: pageIndex }, (_, i) => String(i)),
      nextCursor: hasMore ? (effectiveUseIntegerKeyset ? lastRowId : String(pageIndex + 1)) : null,
    };
  }, [effectiveUseIntegerKeyset, lastRowId, pageIndex, pageState, tab.result.rows.length]);

  const handlePageSize = (size: PageSize) => {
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

  const handleGridCommit = useCallback(async () => {
    const table = tab.tableName ?? 'spike_records';
    const pkCol = pkCols[0] ?? 'id';
    const targetCol = editColName.trim() || tab.result.columns.find((c) => c !== pkCol) || '';
    if (!editPkValue.trim() || !targetCol) {
      setCommitMsg('请先填写主键值与待修改列名后再提交变更');
      return;
    }
    setCommitMsg(null);
    try {
      const pkVal = /^-?\d+$/.test(editPkValue.trim())
        ? { kind: 'int64', text: editPkValue.trim(), signed: true }
        : { kind: 'text', text: editPkValue.trim() };
      const res = await commitGridTx({
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        table: { schema: null, name: table },
        primaryKeyColumns: pkCols,
        changes: [
          {
            primaryKey: [{ column: pkCol, value: pkVal }],
            expectedValues: [
              {
                column: targetCol,
                value: { kind: 'text', text: editExpectedValue },
              },
            ],
            edits: [
              {
                column: targetCol,
                value: { kind: 'text', text: editNewValue },
              },
            ],
            delete: false,
          },
        ],
        atomic: true,
        writeCapability: capability?.token ?? '',
      });
      const committed = Number(res.committed ?? 0);
      const conflicts = Array.isArray(res.conflicts) ? res.conflicts.length : 0;
      setCommitMsg(`grid_commit_tx 完成：committed=${committed}, conflicts=${conflicts}`);
      if (committed > 0) {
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
      setCommitMsg(`提交失败: ${formatIpcError(err)}`);
    }
  }, [
    capability?.token,
    editColName,
    editExpectedValue,
    editNewValue,
    editPkValue,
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
    tab.result.columns,
    tab.tableName,
  ]);

  const lastCommitSignalRef = useRef(commitSignal);
  useEffect(() => {
    if (commitSignal > lastCommitSignalRef.current) {
      lastCommitSignalRef.current = commitSignal;
      void handleGridCommit();
    } else {
      lastCommitSignalRef.current = commitSignal;
    }
  }, [commitSignal, handleGridCommit]);

  return (
    <div className="rv-grid-tab">
      {tab.result.lastError && (
        <div className="rv-error-banner mono">Error: {tab.result.lastError}</div>
      )}
      {commitMsg && <div className="rv-muted mono" style={{ padding: '4px 12px' }}>{commitMsg}</div>}
      <DataGrid
        columns={tab.result.columns}
        rows={tab.result.rows}
        totalRows={tab.result.totalRows}
        pageState={effectivePageState}
        isLoading={isLoading}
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
      <div className="rv-grid-toolbar" style={{ borderTop: '1px solid var(--border-subtle)' }}>
        <div className="rv-grid-toolbar-group">
          <span className="rv-muted">乐观锁行提交 ({pkCols[0]})</span>
          <input
            className="rv-input mono"
            style={{ width: 92 }}
            placeholder="主键值"
            value={editPkValue}
            onChange={(e) => setEditPkValue(e.target.value)}
          />
          <input
            className="rv-input mono"
            style={{ width: 96 }}
            placeholder="列名"
            value={editColName}
            onChange={(e) => setEditColName(e.target.value)}
          />
          <input
            className="rv-input mono"
            style={{ width: 110 }}
            placeholder="期望原值"
            value={editExpectedValue}
            onChange={(e) => setEditExpectedValue(e.target.value)}
          />
          <input
            className="rv-input mono"
            style={{ width: 110 }}
            placeholder="新值"
            value={editNewValue}
            onChange={(e) => setEditNewValue(e.target.value)}
          />
          <button type="button" className="btn btn-primary" onClick={() => void handleGridCommit()}>
            提交变更 (Ctrl+S)
          </button>
        </div>
      </div>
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
  const baselineColumns = React.useMemo<ColumnDraftDto[]>(() => {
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
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const draftVersionRef = useRef(0);

  useEffect(() => {
    draftVersionRef.current += 1;
    setColumns(baselineColumns);
    setPlan(null);
  }, [baselineColumns]);

  // P0-B / R2-04: ANY draft column mutation increments `draftVersionRef` and immediately
  // invalidates both existing previews AND any in-flight `ddl_plan` promise!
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
      // Discard stale preview response if the user edited columns while `ddl_plan` was in flight!
      if (reqDraftVersion !== draftVersionRef.current) {
        return;
      }
      setPlan(next);
    } catch (err) {
      if (reqDraftVersion !== draftVersionRef.current) {
        return;
      }
      setStatusMsg(`Dry-Run 失败: ${formatIpcError(err)}`);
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
      setStatusMsg(`已执行 ${res.executedStatements} 条 DDL（审计 ${res.auditId.slice(0, 8)}）`);
      onSchemaChanged();
    } catch (err) {
      setStatusMsg(`DDL 执行被拒绝: ${formatIpcError(err)}`);
    }
  };

  return (
    <div className="rv-grid-tab">
      {statusMsg && <div className="rv-error-banner mono">{statusMsg}</div>}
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

function NewConnectionModal({
  onCreated,
  onClose,
}: {
  onCreated: (conn: import('./store/connection').ConnectionView, generation: number) => void;
  onClose: () => void;
}) {
  const [rawUri, setRawUri] = useState('');
  const [name, setName] = useState('');
  const [engine, setEngine] = useState<'sqlite' | 'postgres' | 'mysql'>('sqlite');
  const [environment, setEnvironment] = useState<'DEV' | 'STAGING' | 'PROD'>('DEV');
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState('5432');
  const [database, setDatabase] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [useTls, setUseTls] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleParseUri = async () => {
    if (!rawUri.trim()) return;
    setError(null);
    try {
      const parsed = await parseConnectionUri({ rawUri });
      setEngine(parsed.engine);
      if (parsed.host) setHost(parsed.host);
      if (parsed.port) setPort(String(parsed.port));
      setDatabase(parsed.database);
      if (parsed.username) setUsername(parsed.username);
      setUseTls(parsed.useTls);
    } catch (err) {
      setError(`URI 解析失败: ${formatIpcError(err)}`);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const summary = await createConnection({
        name: name.trim() || `${engine}:${database}`,
        engine,
        environment,
        host: engine === 'sqlite' ? null : host.trim() || null,
        port: engine === 'sqlite' ? null : Number.parseInt(port, 10) || null,
        database: database.trim(),
        username: engine === 'sqlite' ? null : username.trim() || null,
        password: password || null,
        readOnly: environment === 'PROD',
        useTls,
      });
      onCreated(
        {
          id: summary.connId,
          name: name.trim() || summary.database,
          engine: summary.engine,
          environment,
          database: summary.database,
          readOnly: summary.readOnly,
        },
        summary.generation,
      );
      onClose();
    } catch (err) {
      setError(`连接创建失败: ${formatIpcError(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <div className="rv-command-palette" onClick={(e) => e.stopPropagation()}>
        <div className="rv-palette-header">
          <span>新建数据库连接（凭证经 OS Keyring 保管）</span>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
        <form className="rv-modal-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="rv-grid-toolbar-group">
            <input
              className="rv-input"
              placeholder="可选：粘贴连接 URI 自动解析 (postgres:// / mysql:// / sqlite://)"
              value={rawUri}
              onChange={(e) => setRawUri(e.target.value)}
            />
            <button type="button" className="btn" onClick={() => void handleParseUri()}>
              解析 URI
            </button>
          </div>
          <div className="rv-grid-toolbar-group">
            <select
              className="rv-select"
              value={engine}
              onChange={(e) => {
                const next = e.target.value as 'sqlite' | 'postgres' | 'mysql';
                setEngine(next);
                if (next === 'postgres') setPort('5432');
                if (next === 'mysql') setPort('3306');
              }}
            >
              <option value="sqlite">SQLite</option>
              <option value="postgres">PostgreSQL</option>
              <option value="mysql">MySQL</option>
            </select>
            <select
              className="rv-select"
              value={environment}
              onChange={(e) => setEnvironment(e.target.value as 'DEV' | 'STAGING' | 'PROD')}
            >
              <option value="DEV">DEV</option>
              <option value="STAGING">STAGING</option>
              <option value="PROD">PROD（强制只读锁）</option>
            </select>
          </div>
          <input
            className="rv-input"
            placeholder="连接名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {engine !== 'sqlite' && (
            <div className="rv-grid-toolbar-group">
              <input
                className="rv-input"
                placeholder="Host"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
              <input
                className="rv-input"
                placeholder="Port"
                value={port}
                onChange={(e) => setPort(e.target.value)}
              />
            </div>
          )}
          <input
            className="rv-input"
            placeholder={engine === 'sqlite' ? 'SQLite 文件路径' : '数据库名'}
            value={database}
            onChange={(e) => setDatabase(e.target.value)}
            required
          />
          {engine !== 'sqlite' && (
            <div className="rv-grid-toolbar-group">
              <input
                className="rv-input"
                placeholder="用户名"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
              <input
                className="rv-input"
                type="password"
                placeholder="密码（仅写入 OS Keyring）"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          )}
          {error && <div className="rv-error-banner mono">{error}</div>}
          <div className="rv-grid-toolbar-group">
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '正在连接...' : '连接并保存'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function App() {
  const [dataset, setDataset] = useState<DatasetInfo | null>(null);
  const [executeSignal, setExecuteSignal] = useState(0);
  const [commitSignal, setCommitSignal] = useState(0);
  const [schemasByConnId, setSchemasByConnId] = useState<Record<string, SchemaSnapshotDto>>({});
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return window.localStorage.getItem('rivet.theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const connectionsById = useWorkspaceStore((s) => s.connections.byId);
  const tabs = useWorkspaceStore((s) => s.tabs.tabs);
  const activeTab = useWorkspaceStore(selectActiveTab);
  const activeConn = useWorkspaceStore(selectActiveTabConnection);
  const activeGen = useWorkspaceStore(selectActiveTabGeneration);
  const activeTask = useWorkspaceStore(selectActiveTabTask);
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

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('rivet.theme', theme);
    } catch {
      // Ignore restricted storage environments
    }
  }, [theme]);

  const refreshSchemaForConn = useCallback(
    async (connId: string, gen: number) => {
      try {
        const snap = await fetchSchemaSnapshot({ connId, generation: gen });
        setSchemasByConnId((prev) => ({ ...prev, [connId]: snap }));
      } catch (err) {
        setSecurityNotice(`读取表结构失败: ${formatIpcError(err)}`);
      }
    },
    [setSecurityNotice],
  );

  useEffect(() => {
    getSpikeDatasetInfo()
      .then(setDataset)
      .catch(() => {});
    listConnections()
      .then((list) => {
        for (const item of list) {
          registerConnection(
            {
              id: item.connId,
              name: item.connId === 'sqlite-default' ? 'sample_ecommerce.db (Spike 100k)' : item.database,
              engine: item.engine,
              environment: item.environment,
              database: item.database,
              readOnly: item.readOnly,
            },
            item.generation,
          );
          void refreshSchemaForConn(item.connId, item.generation);
        }
      })
      .catch(() => {});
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
          sqlText: 'SELECT id, snowflake_id, amount_val FROM spike_records ORDER BY id ASC LIMIT 100',
        });
      } else if (action === 'SAVE_OR_COMMIT') {
        if (activeTab?.kind === 'grid') {
          setCommitSignal((n) => n + 1);
        } else {
          setSecurityNotice(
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
    setSecurityNotice,
    toggleCommandPalette,
  ]);

  const showCommandPalette = modalStack[modalStack.length - 1] === 'commandPalette';
  const showUnlockModal = modalStack[modalStack.length - 1] === 'unlockProd';
  const showConnectionModal = modalStack[modalStack.length - 1] === 'connection';
  const showTransferModal = modalStack[modalStack.length - 1] === 'export';

  // R4-02 & R4-03: Unified transfer modal lifecycle cleanup across ALL close/switch paths
  // (Esc key, backdrop click, close button, tab/table/connection change) so handles & late async
  // stage responses can NEVER leak across wizard sessions or overwrite another table's export!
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

  return (
    <div className="rv-app">
      {/* Titlebar: subscribes exclusively to selectActiveTabConnection */}
      <header className="rv-titlebar">
        <div className="rv-titlebar-left">
          <span className="rv-brand">Rivet</span>
          {activeConn && (
            <div className="rv-conn-breadcrumb">
              <span className={`rv-env-dot ${envClass}`} />
              <span className="rv-truncate">{activeConn.name}</span>
              <span className={`rv-env-tag mono ${envClass}`}>{activeConn.environment}</span>
              {effectiveReadOnly ? (
                <span className="rv-ro-pill mono">RO</span>
              ) : (
                <span className="rv-unlocked-pill mono">UNLOCKED</span>
              )}
              {activeConn.environment === 'PROD' &&
                (isProdUnlocked ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      void relockProdConnection({ connId: activeConn.id, generation: activeGen })
                        .then(() => revokeConnectionCapability(activeConn.id, '已在 Rust 后端复锁生产连接'))
                        .catch((err) => setSecurityNotice(`复锁失败: ${formatIpcError(err)}`));
                    }}
                  >
                    立即复锁
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => openModal('unlockProd')}
                  >
                    临时解锁
                  </button>
                ))}
            </div>
          )}
        </div>

        <button type="button" className="rv-cmd-trigger" onClick={toggleCommandPalette}>
          <span>搜索表、查询或命令...</span>
          <kbd className="mono">Ctrl+K</kbd>
        </button>

        <div className="rv-titlebar-right">
          <button type="button" className="btn" onClick={() => openModal('connection')}>
            新建连接
          </button>
          <button type="button" className="btn" onClick={() => openModal('export')}>
            导入/导出
          </button>
          <button
            type="button"
            className="btn"
            onClick={() =>
              openTab({
                kind: 'schema',
                title: '表结构设计器',
                connId: activeConn?.id ?? 'sqlite-default',
                tableName: activeTab?.tableName ?? 'spike_records',
              })
            }
          >
            表结构
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? '浅色主题' : '深色主题'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() =>
              openTab({
                kind: 'sql',
                title: 'SQL 查询',
                connId: activeConn?.id ?? 'sqlite-default',
                sqlText: 'SELECT id, snowflake_id, amount_val FROM spike_records LIMIT 100',
              })
            }
          >
            新建查询
          </button>
        </div>
      </header>

      <div className="rv-body">
        <aside className="rv-sidebar">
          <div className="rv-sidebar-section">
            <div className="rv-sidebar-heading">对象资源管理器</div>
            {Object.values(connectionsById).map((conn) => {
              const connGen = useWorkspaceStore.getState().connections.generationById[conn.id] ?? 1;
              const snap = schemasByConnId[conn.id];
              const connTables = snap?.tables ?? [];
              return (
                <div key={conn.id} className="rv-tree-group">
                  <button
                    type="button"
                    className={`rv-tree-item ${activeConn?.id === conn.id ? 'is-active' : ''}`}
                    onClick={() => {
                      selectConnection(conn.id);
                      if (!snap) void refreshSchemaForConn(conn.id, connGen);
                    }}
                  >
                    <span className={`rv-env-dot rv-env-${conn.environment.toLowerCase()}`} />
                    <span className="rv-truncate">{conn.name}</span>
                  </button>
                  <div className="rv-grid-toolbar-group" style={{ padding: '2px 8px' }}>
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 22, fontSize: 11, padding: '0 6px' }}
                      onClick={() => {
                        void pingConnection({ connId: conn.id, generation: connGen })
                          .then((p) => setSecurityNotice(`Ping ${conn.name}: ${p.serverVersion} (${p.latencyMs}ms)`))
                          .catch((err) => setSecurityNotice(`Ping 失败: ${formatIpcError(err)}`));
                      }}
                    >
                      Ping
                    </button>
                    <button
                      type="button"
                      className="btn"
                      style={{ height: 22, fontSize: 11, padding: '0 6px' }}
                      onClick={() => void refreshSchemaForConn(conn.id, connGen)}
                    >
                      刷新
                    </button>
                    {conn.id !== 'sqlite-default' && (
                      <button
                        type="button"
                        className="btn"
                        style={{ height: 22, fontSize: 11, padding: '0 6px' }}
                        onClick={() => {
                          void closeConnection({ connId: conn.id, generation: connGen })
                            .then(() => {
                              setSecurityNotice(`已断开连接 ${conn.name} 并吊销租约`);
                            })
                            .catch((err) => setSecurityNotice(`断开失败: ${formatIpcError(err)}`));
                        }}
                      >
                        断开
                      </button>
                    )}
                  </div>
                  {connTables.length > 0 ? (
                    connTables.map((tbl) => (
                      <button
                        key={`${conn.id}:${tbl.schema ?? ''}:${tbl.name}`}
                        type="button"
                        className="rv-tree-child mono"
                        onClick={() =>
                          openTab({
                            kind: 'grid',
                            title: tbl.name,
                            connId: conn.id,
                            tableName: tbl.name,
                          })
                        }
                      >
                        <span className="rv-truncate">{tbl.name}</span>
                        <span className="rv-muted">{tbl.columns.length} cols</span>
                      </button>
                    ))
                  ) : (
                    <div className="rv-muted mono" style={{ padding: '4px 12px', fontSize: 11 }}>
                      点击「刷新」加载真实表列表
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </aside>

        <main className="rv-workspace">
          <div className="rv-tabbar" role="tablist">
            {tabs.map((tab) => (
              <div
                key={tab.id}
                role="tab"
                aria-selected={activeTab?.id === tab.id}
                className={`rv-tab ${activeTab?.id === tab.id ? 'is-active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                <span className="rv-truncate">{tab.title}</span>
                <button
                  type="button"
                  className="rv-tab-close"
                  aria-label={`关闭 ${tab.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void closeTab(tab.id);
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>

          <div className="rv-pane">
            {!activeTab ? (
              <div className="rv-grid-empty">按 Ctrl+T 新建 SQL 查询或从左侧打开数据表</div>
            ) : activeTab.kind === 'grid' ? (
              <GridTabPane
                key={activeTab.id}
                tab={activeTab}
                generation={activeGen}
                tableMeta={schemasByConnId[activeTab.connId]?.tables.find(
                  (t) => t.name === (activeTab.tableName ?? 'spike_records'),
                )}
                capability={activeCap}
                commitSignal={commitSignal}
              />
            ) : activeTab.kind === 'sql' ? (
              <SqlConsole
                key={activeTab.id}
                tab={activeTab}
                generation={activeGen}
                readOnly={effectiveReadOnly}
                executeSignal={executeSignal}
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
                  if (activeConn) void refreshSchemaForConn(activeConn.id, activeGen);
                }}
              />
            ) : (
              <Spike1CompatPanel dataset={dataset} />
            )}
          </div>
        </main>
      </div>

      <footer className="rv-statusbar mono">
        <span>
          {activeConn ? `${activeConn.engine.toUpperCase()} · ${activeConn.database}` : '无活动连接'}
          {lastSecurityNotice ? ` · ${lastSecurityNotice}` : ''}
        </span>
        <span>
          Gen #{activeGen} · {effectiveReadOnly ? 'ReadOnly' : 'TempWrite'} ·{' '}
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
            void refreshSchemaForConn(conn.id, gen);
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
                    setTransferProgress(
                      `导入已取消: 已提交 ${res.imported} / 更新 ${res.updated} / 跳过 ${res.skipped} / 失败 ${res.failed}`,
                    );
                  } else {
                    setTransferProgress(
                      `导入完成: 新增 ${res.imported} / 更新 ${res.updated} / 跳过 ${res.skipped} / 失败 ${res.failed}`,
                    );
                  }
                })
                .catch((err) => {
                  if (transferSessionIdRef.current !== reqSession) return;
                  setTransferProgress(`导入被拦截: ${formatIpcError(err)}`);
                })
                .finally(() => setTransferRunning(false));
            }}
            onStartExport={(opts) => {
              const reqSession = transferSessionIdRef.current;
              // Single-use export destination consumption (R4-03): clear immediately before invoking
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
                    setTransferProgress(
                      `导出已取消（未生成目标文件，已处理 ${res.rowsWritten} 行）`,
                    );
                  } else {
                    setTransferProgress(
                      `原子导出完成: ${res.rowsWritten} 行 / ${res.bytesWritten} B`,
                    );
                  }
                })
                .catch((err) => {
                  if (transferSessionIdRef.current !== reqSession) return;
                  setTransferProgress(`导出失败: ${formatIpcError(err)}`);
                })
                .finally(() => setTransferRunning(false));
            }}
            onCancelTask={() => {
              void cancelTransferTask()
                .then((cancelled) =>
                  setTransferProgress(
                    cancelled ? '已向 Rust 后端发送传输取消信号' : '当前无运行中的传输任务',
                  ),
                )
                .catch((err) => setTransferProgress(`取消失败: ${formatIpcError(err)}`));
            }}
            onClose={closeTopModal}
          />
        );
      })()}

      {showCommandPalette && (
        <div className="rv-modal-backdrop" onClick={closeTopModal}>
          <div className="rv-command-palette" onClick={(e) => e.stopPropagation()}>
            <div className="rv-palette-header">
              <span>命令面板</span>
              <kbd className="mono">Esc</kbd>
            </div>
            <div className="rv-palette-list">
              <button
                type="button"
                className="rv-palette-item"
                onClick={() => {
                  openTab({
                    kind: 'sql',
                    title: 'SQL 查询',
                    connId: activeConn?.id ?? 'sqlite-default',
                    sqlText: 'SELECT id, snowflake_id, amount_val FROM spike_records LIMIT 500',
                  });
                  closeTopModal();
                }}
              >
                新建 SQL 控制台 (Ctrl+T)
              </button>
              <button
                type="button"
                className="rv-palette-item"
                onClick={() => {
                  openTab({
                    kind: 'grid',
                    title: 'spike_records',
                    connId: activeConn?.id ?? 'sqlite-default',
                    tableName: 'spike_records',
                  });
                  closeTopModal();
                }}
              >
                打开数据表：spike_records
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
