import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { AiAssistantModal } from './ai/AiAssistantModal';
import { CommandPalette } from './components/CommandPalette';
import { ContextMenu, type ContextMenuState } from './components/ContextMenu';
import {
  IconActivity,
  IconAlertTriangle,
  IconBookmark,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconColumns,
  IconCopy,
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
  rewindKeysetCursor,
  type PageSize,
  type SortDirection,
} from './grid/keyset';
import {
  buildInsertChangesFromDrafts,
  buildRowChangesFromSnapshots,
  buildRowPkIdentity,
  countStagedChanges,
  reconcileSnapshotsWithRows,
  stageCellEditOnSnapshots,
  toggleStageDeleteOnSnapshots,
} from './grid/staging';
import { RowInspector } from './grid/RowInspector';
import { DatasetInfo, getSpikeDatasetInfo } from './ipc';
import {
  ackQueryV1,
  cancelTransferTask,
  closeConnection,
  commitGridTx,
  deleteConnection,
  deleteSavedQuery,
  executeDdlMigration,
  executeSqlWrite,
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
import {
  createInitialGridTabState,
  useWorkspaceStore,
  type GridFilterOp,
  type TabView,
} from './store/workspace';
import { SpikeStreamSession, StreamMetrics } from './stream';
import { TransferWizard } from './transfer/TransferWizard';
import type { ImportRowError } from './transfer/types';
import './styles.css';

const isTauriRuntime =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

const BROWSER_PREVIEW_SCHEMA: SchemaSnapshotDto = {
  connId: 'sqlite-default',
  generation: 1,
  schemaHash: 'preview-ecommerce-v1',
  tables: [
    {
      schema: 'main',
      name: 'orders',
      rowCountEstimate: 6,
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
        { name: 'snowflake_id', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
        { name: 'order_no', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'user_id', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
        { name: 'total_amount', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'status', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'coupon_code', dataType: 'TEXT', nullable: true, isPrimaryKey: false },
        { name: 'metadata', dataType: 'TEXT', nullable: true, isPrimaryKey: false },
        { name: 'version', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
        { name: 'created_at', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
      ],
      foreignKeys: [{ fromColumn: 'user_id', toTable: 'users', toColumn: 'id' }],
    },
    {
      schema: 'main',
      name: 'users',
      rowCountEstimate: 5,
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
        { name: 'username', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'email', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'phone', dataType: 'TEXT', nullable: true, isPrimaryKey: false },
        { name: 'tier', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'balance', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'created_at', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
      ],
      foreignKeys: [],
    },
    {
      schema: 'main',
      name: 'products',
      rowCountEstimate: 4,
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
        { name: 'sku', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'name', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'category', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'price', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'stock', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
        { name: 'specs', dataType: 'TEXT', nullable: true, isPrimaryKey: false },
      ],
      foreignKeys: [],
    },
    {
      schema: 'main',
      name: 'order_items',
      rowCountEstimate: 8,
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
        { name: 'order_id', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
        { name: 'product_id', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
        { name: 'qty', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
        { name: 'unit_price', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
      ],
      foreignKeys: [
        { fromColumn: 'order_id', toTable: 'orders', toColumn: 'id' },
        { fromColumn: 'product_id', toTable: 'products', toColumn: 'id' },
      ],
    },
  ],
};

const BROWSER_PREVIEW_ROWS: Record<string, { columns: string[]; rows: ValueEnvelopeV2[][] }> = {
  orders: {
    columns: [
      'id',
      'snowflake_id',
      'order_no',
      'user_id',
      'total_amount',
      'status',
      'coupon_code',
      'metadata',
      'version',
      'created_at',
    ],
    rows: [
      [
        { kind: 'int64', text: '1', signed: true },
        { kind: 'int64', text: '1871549203847192576', signed: true },
        { kind: 'text', text: 'ORD-2026-1001' },
        { kind: 'int64', text: '101', signed: true },
        { kind: 'decimal', text: '4398.00', precision: 10, scale: 2 },
        { kind: 'text', text: 'PAID' },
        { kind: 'text', text: 'WELCOME10' },
        { kind: 'json', text: '{"channel":"macos","region":"cn-shanghai","express":true}', binary: false },
        { kind: 'int64', text: '1', signed: true },
        { kind: 'text', text: '2026-12-20 10:12:04' },
      ],
      [
        { kind: 'int64', text: '2', signed: true },
        { kind: 'int64', text: '1871549203847192577', signed: true },
        { kind: 'text', text: 'ORD-2026-1002' },
        { kind: 'int64', text: '102', signed: true },
        { kind: 'decimal', text: '1299.00', precision: 10, scale: 2 },
        { kind: 'text', text: 'SHIPPED' },
        { kind: 'null', nullable: true },
        { kind: 'json', text: '{"channel":"windows","carrier":"SF-Express"}', binary: false },
        { kind: 'int64', text: '1', signed: true },
        { kind: 'text', text: '2026-12-21 15:44:19' },
      ],
      [
        { kind: 'int64', text: '3', signed: true },
        { kind: 'int64', text: '1871549203847192578', signed: true },
        { kind: 'text', text: 'ORD-2026-1003' },
        { kind: 'int64', text: '104', signed: true },
        { kind: 'decimal', text: '5698.00', precision: 10, scale: 2 },
        { kind: 'text', text: 'SETTLED' },
        { kind: 'text', text: 'VIP2026' },
        { kind: 'json', text: '{"channel":"macos","invoice":true,"priority":"high"}', binary: false },
        { kind: 'int64', text: '2', signed: true },
        { kind: 'text', text: '2026-12-22 09:03:52' },
      ],
      [
        { kind: 'int64', text: '4', signed: true },
        { kind: 'int64', text: '1871549203847192579', signed: true },
        { kind: 'text', text: 'ORD-2026-1004' },
        { kind: 'int64', text: '103', signed: true },
        { kind: 'decimal', text: '899.00', precision: 10, scale: 2 },
        { kind: 'text', text: 'PENDING' },
        { kind: 'null', nullable: true },
        { kind: 'json', text: '{"channel":"web","retryCount":0}', binary: false },
        { kind: 'int64', text: '1', signed: true },
        { kind: 'text', text: '2026-12-23 19:27:10' },
      ],
      [
        { kind: 'int64', text: '5', signed: true },
        { kind: 'int64', text: '1871549203847192580', signed: true },
        { kind: 'text', text: 'ORD-2026-1005' },
        { kind: 'int64', text: '101', signed: true },
        { kind: 'decimal', text: '2199.00', precision: 10, scale: 2 },
        { kind: 'text', text: 'PAID' },
        { kind: 'text', text: 'WINTER50' },
        { kind: 'json', text: '{"channel":"macos","giftWrap":false}', binary: false },
        { kind: 'int64', text: '1', signed: true },
        { kind: 'text', text: '2026-12-24 11:51:33' },
      ],
      [
        { kind: 'int64', text: '6', signed: true },
        { kind: 'int64', text: '1871549203847192581', signed: true },
        { kind: 'text', text: 'ORD-2026-1006' },
        { kind: 'int64', text: '105', signed: true },
        { kind: 'decimal', text: '899.00', precision: 10, scale: 2 },
        { kind: 'text', text: 'REFUNDED' },
        { kind: 'null', nullable: true },
        { kind: 'json', text: '{"reason":"duplicate_order","refundedBy":"ops"}', binary: false },
        { kind: 'int64', text: '1', signed: true },
        { kind: 'text', text: '2026-12-25 16:08:21' },
      ],
    ],
  },
  users: {
    columns: ['id', 'username', 'email', 'phone', 'tier', 'balance', 'created_at'],
    rows: [
      [
        { kind: 'int64', text: '101', signed: true },
        { kind: 'text', text: 'lin_chen' },
        { kind: 'text', text: 'li***@acme.dev' },
        { kind: 'text', text: '138****8001' },
        { kind: 'text', text: 'VIP' },
        { kind: 'decimal', text: '12840.50', precision: 10, scale: 2 },
        { kind: 'text', text: '2026-09-12 09:20:00' },
      ],
      [
        { kind: 'int64', text: '102', signed: true },
        { kind: 'text', text: 'maya_wu' },
        { kind: 'text', text: 'ma***@studio.io' },
        { kind: 'text', text: '139****3344' },
        { kind: 'text', text: 'PRO' },
        { kind: 'decimal', text: '4920.00', precision: 10, scale: 2 },
        { kind: 'text', text: '2026-10-03 14:05:11' },
      ],
      [
        { kind: 'int64', text: '103', signed: true },
        { kind: 'text', text: 'ethan_zhou' },
        { kind: 'text', text: 'et***@cloud.cn' },
        { kind: 'null', nullable: true },
        { kind: 'text', text: 'STANDARD' },
        { kind: 'decimal', text: '320.80', precision: 10, scale: 2 },
        { kind: 'text', text: '2026-11-18 18:42:30' },
      ],
    ],
  },
};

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

function quoteSqlIdent(engine: 'sqlite' | 'mysql' | 'postgres', ident: string): string {
  return engine === 'mysql'
    ? `\`${ident.replace(/`/g, '``')}\``
    : `"${ident.replace(/"/g, '""')}"`;
}

function generateCreateTableDdl(
  engine: 'sqlite' | 'mysql' | 'postgres',
  table: SchemaTableDto,
): string {
  const q = (s: string) => quoteSqlIdent(engine, s);
  const pkCols = table.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
  const lines = table.columns.map((c) => {
    const parts = [`  ${q(c.name)} ${c.dataType || 'TEXT'}`];
    if (!c.nullable) parts.push('NOT NULL');
    return parts.join(' ');
  });
  if (pkCols.length > 0) {
    lines.push(`  PRIMARY KEY (${pkCols.map(q).join(', ')})`);
  }
  for (const fk of table.foreignKeys ?? []) {
    lines.push(
      `  FOREIGN KEY (${q(fk.fromColumn)}) REFERENCES ${q(fk.toTable)}(${q(fk.toColumn)})`,
    );
  }
  return `CREATE TABLE ${q(table.name)} (\n${lines.join(',\n')}\n);`;
}

function GridTabPane({
  tab,
  engine,
  generation,
  readOnly,
  tableMeta,
  capability,
  commitSignal,
  onDirtyCountChange,
}: {
  tab: TabView;
  engine: 'sqlite' | 'mysql' | 'postgres';
  generation: number;
  readOnly: boolean;
  tableMeta?: SchemaTableDto;
  capability?: import('./store/security').CapabilityView;
  commitSignal: number;
  onDirtyCountChange?: (tabId: string, count: number) => void;
}) {
  const gridState = tab.gridState ?? createInitialGridTabState();
  const {
    pageState,
    pageIndex,
    appliedWhereSql,
    filterCol,
    filterOp,
    filterVal,
    hasInitialized,
    stagedRows,
    insertedRows = [],
  } = gridState;

  const [selectedRowIndex, setSelectedRowIndex] = useState<number | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [showSqlPreview, setShowSqlPreview] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [pendingNavGuard, setPendingNavGuard] = useState<{
    label: string;
    run: () => void;
  } | null>(null);

  const updateTabGridState = useWorkspaceStore((s) => s.updateTabGridState);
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
    return tableMeta.columns.map((c) => quoteSqlIdent(engine, c.name)).join(', ');
  }, [engine, tableMeta]);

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

  const stagedCounts = useMemo(
    () => countStagedChanges(stagedRows, insertedRows),
    [insertedRows, stagedRows],
  );
  const stagedChangeCount = stagedCounts.total;

  const reconciledMap = useMemo(
    () => reconcileSnapshotsWithRows(stagedRows, tab.result.columns, tab.result.rows, pkCols),
    [pkCols, stagedRows, tab.result.columns, tab.result.rows],
  );

  const reconciledWarnings = useMemo(
    () =>
      Object.values(reconciledMap).filter(
        (s) => s.state === 'version_or_value_changed' || s.state === 'missing_from_page',
      ),
    [reconciledMap],
  );

  useEffect(() => {
    onDirtyCountChange?.(tab.id, stagedChangeCount);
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
      updateTabGridState(tab.id, (prev) =>
        prev.hasInitialized ? prev : { ...prev, hasInitialized: true },
      );
      const table = tab.tableName ?? 'spike_records';
      const pkCol = pkCols[0] ?? 'id';
      const quotedTable = quoteSqlIdent(engine, table);
      const quotedPk = quoteSqlIdent(engine, pkCol);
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
        sql = `SELECT ${selectColumnsSql} FROM ${quotedTable} ${whereClause} ORDER BY ${quotedPk} ${dir} LIMIT ${limit}`;
      } else {
        const orderTerms: string[] = [];
        if (sortCol) {
          orderTerms.push(`${quoteSqlIdent(engine, sortCol)} ${sortDir.toUpperCase()}`);
        }
        for (const p of pkCols) {
          if (!sortCol || p !== sortCol) {
            orderTerms.push(`${quoteSqlIdent(engine, p)} ASC`);
          }
        }
        const whereClause = effectiveWhere ? `WHERE ${effectiveWhere}` : '';
        const offset = Math.max(0, offsetIndex) * limit;
        sql = `SELECT ${selectColumnsSql} FROM ${quotedTable} ${whereClause} ORDER BY ${orderTerms.join(', ')} LIMIT ${limit} OFFSET ${offset}`;
      }
      setTabError(tab.id, null);

      if (!isTauriRuntime) {
        const preview = BROWSER_PREVIEW_ROWS[table] ?? BROWSER_PREVIEW_ROWS.orders!;
        useWorkspaceStore.setState((s) => ({
          tabs: {
            ...s.tabs,
            tabs: s.tabs.tabs.map((t) =>
              t.id === tab.id
                ? {
                    ...t,
                    result: {
                      columns: preview.columns,
                      rows: preview.rows,
                      totalRows: preview.rows.length,
                      totalChunks: 1,
                      lastError: null,
                      elapsedMs: 2,
                    },
                  }
                : t,
            ),
          },
        }));
        endTaskStart(tab.id);
        return;
      }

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
      updateTabGridState,
    ],
  );

  // Auto-load page 1 ONLY once per tab (persisted in store `hasInitialized` so tab switch/refresh never re-triggers page 1)
  useEffect(() => {
    if (!hasInitialized && tab.result.rows.length === 0 && !tab.result.lastError) {
      updateTabGridState(tab.id, (prev) => ({ ...prev, hasInitialized: true }));
      void loadPage(pageState.limit, null, 'asc', null, 0, true);
    }
  }, [
    hasInitialized,
    loadPage,
    pageState.limit,
    tab.id,
    tab.result.lastError,
    tab.result.rows.length,
    updateTabGridState,
  ]);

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
    updateTabGridState(tab.id, (prev) => ({ ...prev, stagedRows: {}, insertedRows: [] }));
    setShowSqlPreview(false);
    setPendingNavGuard(null);
  }, [tab.id, updateTabGridState]);

  const guardStagedNavigation = useCallback(
    (label: string, action: () => void) => {
      if (stagedChangeCount > 0) {
        setPendingNavGuard({ label, run: action });
        toast.warn(`存在 ${stagedChangeCount} 处未提交暂存变更，请先提交或显式放弃后再执行「${label}」`);
        return;
      }
      action();
    },
    [stagedChangeCount],
  );

  const handlePageSize = (size: PageSize) => {
    guardStagedNavigation(`切换页大小为 ${size}`, () => {
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        pageIndex: 0,
        pageState: {
          ...prev.pageState,
          limit: size,
          cursor: null,
          prevCursors: [],
          nextCursor: null,
        },
      }));
      void loadPage(size, pageState.sortColumn, pageState.sortDirection, null, 0, effectiveUseIntegerKeyset);
    });
  };

  const handleSort = (column: string, direction: SortDirection) => {
    guardStagedNavigation(`按 ${column} ${direction.toUpperCase()} 排序`, () => {
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        pageIndex: 0,
        pageState: {
          ...prev.pageState,
          sortColumn: column,
          sortDirection: direction,
          cursor: null,
          prevCursors: [],
          nextCursor: null,
        },
      }));
      void loadPage(pageState.limit, column, direction, null, 0, allLoadedPksAreInteger);
    });
  };

  const handleNextPage = () => {
    if (!effectivePageState.nextCursor) return;
    guardStagedNavigation('翻至下一页', () => {
      const nextIdx = pageIndex + 1;
      const next = advanceKeysetCursor(effectivePageState);
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        pageIndex: nextIdx,
        pageState: next,
      }));
      void loadPage(
        next.limit,
        next.sortColumn,
        next.sortDirection,
        effectiveUseIntegerKeyset ? next.cursor : null,
        nextIdx,
        effectiveUseIntegerKeyset,
      );
    });
  };

  const handlePrevPage = () => {
    if (pageIndex === 0 && pageState.prevCursors.length === 0) return;
    guardStagedNavigation('翻至上一页', () => {
      const prevIdx = Math.max(0, pageIndex - 1);
      const prevState = rewindKeysetCursor(effectivePageState);
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        pageIndex: prevIdx,
        pageState: prevState,
      }));
      void loadPage(
        prevState.limit,
        prevState.sortColumn,
        prevState.sortDirection,
        effectiveUseIntegerKeyset ? prevState.cursor : null,
        prevIdx,
        effectiveUseIntegerKeyset,
      );
    });
  };

  const handleRefresh = () => {
    guardStagedNavigation('刷新当前页', () => {
      void loadPage(
        pageState.limit,
        pageState.sortColumn,
        pageState.sortDirection,
        effectiveUseIntegerKeyset ? pageState.cursor : null,
        pageIndex,
        effectiveUseIntegerKeyset,
      );
    });
  };

  const handleStageCellEdit = useCallback(
    (rowIndex: number, colIndex: number, nextRaw: string, isNull: boolean) => {
      const origRow = tab.result.rows[rowIndex];
      const origCell = origRow?.[colIndex];
      const colName = tab.result.columns[colIndex];
      if (!colName) return;
      const meta = tableMeta?.columns.find((c) => c.name === colName);
      const nextVal = buildTypedEnvelope(nextRaw, isNull, origCell, meta?.dataType);
      const table = tab.tableName ?? 'spike_records';
      updateTabGridState(tab.id, (prev) => {
        const res = stageCellEditOnSnapshots(prev.stagedRows, {
          connId: tab.connId,
          generation,
          tableName: table,
          columns: tab.result.columns,
          pkCols,
          row: origRow,
          colName,
          nextVal,
        });
        if (res.error) {
          toast.error(res.error);
          return prev;
        }
        return { ...prev, stagedRows: res.next };
      });
    },
    [
      generation,
      pkCols,
      tab.connId,
      tab.id,
      tab.result.columns,
      tab.result.rows,
      tab.tableName,
      tableMeta?.columns,
      updateTabGridState,
    ],
  );

  const handleToggleStageDelete = useCallback(
    (rowIndex: number) => {
      const origRow = tab.result.rows[rowIndex];
      const table = tab.tableName ?? 'spike_records';
      updateTabGridState(tab.id, (prev) => {
        const res = toggleStageDeleteOnSnapshots(prev.stagedRows, {
          connId: tab.connId,
          generation,
          tableName: table,
          columns: tab.result.columns,
          pkCols,
          row: origRow,
        });
        if (res.error) {
          toast.error(res.error);
          return prev;
        }
        return { ...prev, stagedRows: res.next };
      });
    },
    [
      generation,
      pkCols,
      tab.connId,
      tab.id,
      tab.result.columns,
      tab.result.rows,
      tab.tableName,
      updateTabGridState,
    ],
  );

  const handleAddInsertRow = useCallback(() => {
    const table = tab.tableName ?? 'spike_records';
    const tempId = `ins-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    updateTabGridState(tab.id, (prev) => ({
      ...prev,
      insertedRows: [
        {
          tempId,
          connId: tab.connId,
          generation,
          tableName: table,
          cells: {},
        },
        ...(prev.insertedRows ?? []),
      ],
    }));
  }, [generation, tab.connId, tab.id, tab.tableName, updateTabGridState]);

  const handleUpdateInsertCell = useCallback(
    (tempId: string, colName: string, nextRaw: string, isNull: boolean) => {
      const meta = tableMeta?.columns.find((c) => c.name === colName);
      const nextVal = buildTypedEnvelope(nextRaw, isNull, undefined, meta?.dataType);
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        insertedRows: (prev.insertedRows ?? []).map((row) =>
          row.tempId === tempId
            ? { ...row, cells: { ...row.cells, [colName]: nextVal } }
            : row,
        ),
      }));
    },
    [tab.id, tableMeta?.columns, updateTabGridState],
  );

  const handleRemoveInsertRow = useCallback(
    (tempId: string) => {
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        insertedRows: (prev.insertedRows ?? []).filter((r) => r.tempId !== tempId),
      }));
    },
    [tab.id, updateTabGridState],
  );

  const handleCloneRow = useCallback(
    (rowIndex: number) => {
      const origRow = tab.result.rows[rowIndex];
      if (!origRow) return;
      const table = tab.tableName ?? 'spike_records';
      const cells: Record<string, ValueEnvelopeV2> = {};
      for (let i = 0; i < tab.result.columns.length; i++) {
        const colName = tab.result.columns[i]!;
        const cell = origRow[i];
        // Skip single integer primary key so auto-increment or user enters a fresh PK
        if (isSingleIntegerPk && pkCols[0] === colName) continue;
        if (cell) cells[colName] = cell;
      }
      const tempId = `ins-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        insertedRows: [
          { tempId, connId: tab.connId, generation, tableName: table, cells },
          ...(prev.insertedRows ?? []),
        ],
      }));
      toast.info('已克隆为新增草稿行，填写或微调后按 Ctrl+S 提交');
    },
    [generation, isSingleIntegerPk, pkCols, tab.connId, tab.id, tab.result.columns, tab.result.rows, tab.tableName, updateTabGridState],
  );

  const handleQuickFilterByValue = useCallback(
    (colName: string, value: ValueEnvelopeV2) => {
      const qCol = quoteSqlIdent(engine, colName);
      let op: GridFilterOp = '=';
      let valStr = '';
      let pred: string;
      if (value.kind === 'null') {
        op = 'IS NULL';
        pred = `${qCol} IS NULL`;
      } else {
        const raw = 'text' in value ? value.text : '';
        valStr = raw;
        const isNum = value.kind === 'int64' || value.kind === 'uInt64' || value.kind === 'decimal';
        const literal = isNum && /^-?\d+(?:\.\d+)?$/.test(raw) ? raw : `'${raw.replace(/'/g, "''")}'`;
        pred = `${qCol} = ${literal}`;
      }
      guardStagedNavigation(`按 ${colName} 筛选`, () => {
        updateTabGridState(tab.id, (prev) => ({
          ...prev,
          filterCol: colName,
          filterOp: op,
          filterVal: valStr,
          appliedWhereSql: pred,
          pageIndex: 0,
          pageState: { ...prev.pageState, cursor: null, prevCursors: [], nextCursor: null },
        }));
        void loadPage(pageState.limit, pageState.sortColumn, pageState.sortDirection, null, 0, true, pred);
      });
    },
    [engine, guardStagedNavigation, loadPage, pageState.limit, pageState.sortColumn, pageState.sortDirection, tab.id, updateTabGridState],
  );

  // Build exact optimistic-lock RowChangeDto[] EXCLUSIVELY from frozen PK snapshots + staged inserts!
  const stagedChangesResult = useMemo(() => {
    const table = tab.tableName ?? 'spike_records';
    const ins = buildInsertChangesFromDrafts(insertedRows, tab.connId, generation, table, pkCols);
    if (ins.error) return ins;
    const upd = buildRowChangesFromSnapshots(stagedRows, tab.connId, generation, table);
    if (upd.error) return upd;
    return { changes: [...ins.changes, ...upd.changes] };
  }, [generation, insertedRows, pkCols, stagedRows, tab.connId, tab.tableName]);

  const stagedSqlPreviewLines = useMemo(() => {
    const table = tab.tableName ?? 'spike_records';
    const q = (s: string) => quoteSqlIdent(engine, s);
    return stagedChangesResult.changes.map((ch) => {
      if (ch.insert) {
        const cols = ch.edits.map((e) => q(e.column)).join(', ');
        const vals = ch.edits
          .map((e) => (e.value.kind === 'null' ? 'NULL' : `'${'text' in e.value ? e.value.text : ''}'`))
          .join(', ');
        return `INSERT INTO ${q(table)} (${cols}) VALUES (${vals});`;
      }
      const pkCond = ch.primaryKey
        .map((k) => `${q(k.column)} = ${'text' in k.value ? `'${k.value.text}'` : 'NULL'}`)
        .join(' AND ');
      if (ch.delete) {
        return `DELETE FROM ${q(table)} WHERE ${pkCond};`;
      }
      const setClause = ch.edits
        .map(
          (e) =>
            `${q(e.column)} = ${e.value.kind === 'null' ? 'NULL' : `'${'text' in e.value ? e.value.text : ''}'`}`,
        )
        .join(', ');
      return `UPDATE ${q(table)} SET ${setClause} WHERE ${pkCond};`;
    });
  }, [engine, stagedChangesResult.changes, tab.tableName]);

  const handleCommitStaged = useCallback(
    async (opts?: { skipReload?: boolean }): Promise<boolean> => {
      if (committing) return false;
      if (stagedChangesResult.error) {
        toast.error(stagedChangesResult.error);
        return false;
      }
      const changes = stagedChangesResult.changes;
      if (changes.length === 0) {
        toast.info('当前表没有待提交的暂存变更（双击任意单元格可原地编辑）');
        return false;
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
          return false;
        }
        toast.success(`已原子提交 ${committed} 行变更（审计 ${String(res.auditId ?? '').slice(0, 8)}）`);
        clearStaging();
        if (!opts?.skipReload) {
          void loadPage(
            pageState.limit,
            pageState.sortColumn,
            pageState.sortDirection,
            effectiveUseIntegerKeyset ? pageState.cursor : null,
            pageIndex,
            effectiveUseIntegerKeyset,
          );
        }
        return true;
      } catch (err) {
        toast.error(`提交失败: ${formatIpcError(err)}`);
        return false;
      } finally {
        setCommitting(false);
      }
    },
    [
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
    stagedChangesResult.changes,
    stagedChangesResult.error,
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
    const qCol = quoteSqlIdent(engine, col);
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
    guardStagedNavigation('应用 WHERE 筛选', () => {
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        appliedWhereSql: pred,
        pageIndex: 0,
        pageState: { ...prev.pageState, cursor: null, prevCursors: [], nextCursor: null },
      }));
      void loadPage(pageState.limit, pageState.sortColumn, pageState.sortDirection, null, 0, true, pred);
    });
  };

  const handleClearWhere = () => {
    guardStagedNavigation('清除 WHERE 筛选', () => {
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        appliedWhereSql: null,
        filterVal: '',
        pageIndex: 0,
        pageState: { ...prev.pageState, cursor: null, prevCursors: [], nextCursor: null },
      }));
      void loadPage(pageState.limit, pageState.sortColumn, pageState.sortDirection, null, 0, true, null);
    });
  };

  const inspectedRow =
    selectedRowIndex !== null ? tab.result.rows[selectedRowIndex] ?? null : null;
  const inspectedRowPk = useMemo(
    () => (inspectedRow ? buildRowPkIdentity(inspectedRow, tab.result.columns, pkCols) : null),
    [inspectedRow, pkCols, tab.result.columns],
  );
  const inspectedStagedRow = inspectedRowPk ? stagedRows[inspectedRowPk.rowKey] : undefined;

  return (
    <div className="rv-grid-tab">
      {tab.result.lastError && (
        <div className="rv-error-banner mono">Error: {tab.result.lastError}</div>
      )}

      {reconciledWarnings.length > 0 && (
        <div className="rv-error-banner mono">
          暂存行状态提示：{reconciledWarnings[0]!.reason}（共 {reconciledWarnings.length} 处）
        </div>
      )}

      {pendingNavGuard && (
        <div className="rv-where-bar" role="alert" style={{ borderColor: 'var(--warn-border)' }}>
          <span className="warn mono" style={{ fontSize: 12 }}>
            存在 {stagedChangeCount} 处未提交暂存变更，已阻止「{pendingNavGuard.label}」以防止主键漂移：
          </span>
          <button
            type="button"
            className="btn btn-primary"
            disabled={committing}
            onClick={() => {
              const action = pendingNavGuard.run;
              void handleCommitStaged({ skipReload: true }).then((ok) => {
                if (ok) {
                  setPendingNavGuard(null);
                  action();
                }
              });
            }}
          >
            先提交暂存变更
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={committing}
            onClick={() => {
              const action = pendingNavGuard.run;
              clearStaging();
              action();
            }}
          >
            放弃暂存并继续
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setPendingNavGuard(null)}
          >
            取消
          </button>
        </div>
      )}

      {filterableColumns.length > 0 && (
        <form className="rv-where-bar" onSubmit={handleApplyWhere}>
          <span className="rv-where-label mono">
            <IconFilter size={12} />
            <span>WHERE</span>
          </span>
          <CustomSelect
            className="mono"
            style={{ width: 138 }}
            ariaLabel="过滤字段"
            value={filterCol || filterableColumns[0] || ''}
            options={filterableColumns.map((c) => ({ value: c, label: c }))}
            onChange={(v) => updateTabGridState(tab.id, (prev) => ({ ...prev, filterCol: v }))}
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
            onChange={(v) =>
              updateTabGridState(tab.id, (prev) => ({ ...prev, filterOp: v as GridFilterOp }))
            }
          />
          {filterOp !== 'IS NULL' && filterOp !== 'IS NOT NULL' && (
            <input
              className="rv-input mono"
              style={{ width: 180, height: 27 }}
              placeholder={filterOp === 'LIKE' ? '%keyword%' : '过滤值...'}
              value={filterVal}
              onChange={(e) =>
                updateTabGridState(tab.id, (prev) => ({ ...prev, filterVal: e.target.value }))
              }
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
          tableName={tab.tableName}
          engine={engine}
          columns={tab.result.columns.length > 0 ? tab.result.columns : (tableMeta?.columns.map((c) => c.name) ?? [])}
          columnMeta={tableMeta?.columns}
          foreignKeys={tableMeta?.foreignKeys}
          pkCols={pkCols}
          rows={tab.result.rows}
          totalRows={tab.result.totalRows}
          pageState={effectivePageState}
          isLoading={isLoading}
          editable={!readOnly}
          stagedRowsByKey={stagedRows}
          insertedRows={insertedRows}
          selectedRowIndex={selectedRowIndex}
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setInspectorOpen((o) => !o)}
          onSelectRow={(idx) => setSelectedRowIndex(idx)}
          onStageCellEdit={handleStageCellEdit}
          onToggleStageDelete={handleToggleStageDelete}
          onAddInsertRow={handleAddInsertRow}
          onUpdateInsertCell={handleUpdateInsertCell}
          onRemoveInsertRow={handleRemoveInsertRow}
          onCloneRow={handleCloneRow}
          onQuickFilterByValue={handleQuickFilterByValue}
          onChangePageSize={handlePageSize}
          onSortChange={handleSort}
          onPrevPage={handlePrevPage}
          onNextPage={handleNextPage}
          onRefresh={handleRefresh}
        />

        {inspectorOpen && inspectedRow && selectedRowIndex !== null && (
          <RowInspector
            rowIndex={selectedRowIndex}
            columns={tab.result.columns}
            columnMeta={tableMeta?.columns}
            foreignKeys={tableMeta?.foreignKeys}
            row={inspectedRow}
            stagedRow={inspectedStagedRow}
            onClose={() => setInspectorOpen(false)}
          />
        )}
      </div>

      {/* Floating Frosted-Glass Staging Bar (PRD Staging Mode) */}
      {stagedChangeCount > 0 && (
        <div className="rv-staging-bar">
          <span className="rv-staging-badge">
            <span className="rv-staging-dot" />
            <span>
              {[
                stagedCounts.insertedRows > 0 ? `${stagedCounts.insertedRows} 行新增` : null,
                stagedCounts.editedCells > 0 ? `${stagedCounts.editedCells} 处修改` : null,
                stagedCounts.deletedRows > 0 ? `${stagedCounts.deletedRows} 行待删除` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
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
  onTableCreated,
}: {
  tab: TabView;
  engine: 'sqlite' | 'mysql' | 'postgres';
  isProd: boolean;
  generation: number;
  tableMeta?: SchemaTableDto;
  capability?: import('./store/security').CapabilityView;
  onRequestUnlockProd: () => void;
  onSchemaChanged: () => void;
  onTableCreated?: (tableName: string) => void;
}) {
  const isCreateMode = tab.schemaMode === 'create';
  const [draftTableName, setDraftTableName] = useState(
    isCreateMode ? tab.tableName ?? 'new_table' : tab.tableName ?? tableMeta?.name ?? 'spike_records',
  );
  const tableName = isCreateMode
    ? draftTableName.trim()
    : tab.tableName ?? tableMeta?.name ?? 'spike_records';

  const baselineColumns = useMemo<ColumnDraftDto[]>(() => {
    if (isCreateMode) return [];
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
  }, [isCreateMode, tableMeta]);

  const initialColumns = useMemo<ColumnDraftDto[]>(() => {
    if (isCreateMode) {
      return [
        {
          name: 'id',
          dataType: engine === 'sqlite' ? 'INTEGER' : 'BIGINT',
          nullable: false,
          isPrimaryKey: true,
          autoIncrement: engine !== 'postgres',
          defaultExpr: null,
        },
        {
          name: 'name',
          dataType: engine === 'sqlite' ? 'TEXT' : 'VARCHAR(255)',
          nullable: false,
          isPrimaryKey: false,
          autoIncrement: false,
          defaultExpr: null,
        },
      ];
    }
    return baselineColumns;
  }, [baselineColumns, engine, isCreateMode]);

  const [columns, setColumns] = useState<ColumnDraftDto[]>(initialColumns);
  const [plan, setPlan] = useState<MigrationPlanDto | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const draftVersionRef = useRef(0);

  useEffect(() => {
    if (isCreateMode) return;
    draftVersionRef.current += 1;
    setColumns(baselineColumns);
    setPlan(null);
  }, [baselineColumns, isCreateMode]);

  const handleChangeColumns = (nextCols: ColumnDraftDto[]) => {
    draftVersionRef.current += 1;
    setColumns(nextCols);
    setPlan(null);
  };

  const handleChangeTableName = (nextName: string) => {
    draftVersionRef.current += 1;
    setDraftTableName(nextName);
    setPlan(null);
  };

  const handleDryRun = async () => {
    if (!tableName) {
      toast.warn('请先输入新表名');
      return;
    }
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
          table: { schema: isCreateMode ? null : (tableMeta?.schema ?? null), name: tableName },
          existingColumns: baselineColumns,
          desiredColumns: columns,
          allowDestructiveDrop: false,
        },
      });
      if (reqDraftVersion !== draftVersionRef.current) return;
      setPlan(next);
      toast.info(`已生成${isCreateMode ? '建表' : '迁移'}计划 ${next.planId.slice(0, 8)}（${next.statements.length} 条语句）`);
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
      const text = isCreateMode
        ? `已成功创建表「${tableName}」（审计 ${res.auditId.slice(0, 8)}）`
        : `已执行 ${res.executedStatements} 条 DDL（审计 ${res.auditId.slice(0, 8)}）`;
      setStatusMsg({ kind: 'ok', text });
      toast.success(text);
      onSchemaChanged();
      if (isCreateMode && tableName) {
        onTableCreated?.(tableName);
      }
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
        mode={isCreateMode ? 'create' : 'alter'}
        tableName={isCreateMode ? draftTableName : tableName}
        onChangeTableName={isCreateMode ? handleChangeTableName : undefined}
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
  const [unlockTargetOverride, setUnlockTargetOverride] = useState<{
    connId: string;
    connName: string;
    generation: number;
    ownerId: string;
  } | null>(null);
  const [pendingCloseTabId, setPendingCloseTabId] = useState<string | null>(null);
  const [closingTabCommitting, setClosingTabCommitting] = useState(false);
  const [explorerMenu, setExplorerMenu] = useState<ContextMenuState | null>(null);
  const [connectionModalSpec, setConnectionModalSpec] = useState<{
    mode: 'create' | 'edit' | 'duplicate';
    conn?: import('./store/connection').ConnectionView;
    generation?: number;
  }>({ mode: 'create' });
  const [deleteConnTarget, setDeleteConnTarget] = useState<
    import('./store/connection').ConnectionView | null
  >(null);
  const [tableActionModal, setTableActionModal] = useState<{
    kind: 'rename' | 'truncate' | 'drop';
    conn: import('./store/connection').ConnectionView;
    generation: number;
    table: SchemaTableDto;
  } | null>(null);
  const [tableActionInput, setTableActionInput] = useState('');
  const [tableActionRunning, setTableActionRunning] = useState(false);
  const tabbarRef = useRef<HTMLDivElement | null>(null);
  const transferSessionIdRef = useRef(0);
  const transferStageSeqRef = useRef(0);
  const exportTargetSeqRef = useRef(0);

  const registerConnection = useWorkspaceStore((s) => s.registerConnection);
  const removeConnection = useWorkspaceStore((s) => s.removeConnection);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const selectConnection = useWorkspaceStore((s) => s.selectConnection);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);
  const setTabSavedQuery = useWorkspaceStore((s) => s.setTabSavedQuery);
  const updateTabGridState = useWorkspaceStore((s) => s.updateTabGridState);
  const closeTab = useWorkspaceStore((s) => s.closeTab);

  // R6-03: Unified tab-close guard — prevents silently discarding staged edits/inserts via close button or Mod+W
  const requestCloseTab = useCallback(
    (tabId: string) => {
      const targetTab = useWorkspaceStore.getState().tabs.tabs.find((t) => t.id === tabId);
      const stagedCount = countStagedChanges(
        targetTab?.gridState?.stagedRows ?? {},
        targetTab?.gridState?.insertedRows ?? [],
      ).total;
      if (targetTab && stagedCount > 0) {
        setActiveTab(tabId);
        setPendingCloseTabId(tabId);
        toast.warn(`标签「${targetTab.title}」存在 ${stagedCount} 处未提交暂存变更，请确认后再关闭`);
        return;
      }
      void closeTab(tabId);
    },
    [closeTab, setActiveTab],
  );
  const openModal = useWorkspaceStore((s) => s.openModal);
  const toggleCommandPalette = useWorkspaceStore((s) => s.toggleCommandPalette);
  const closeTopModal = useWorkspaceStore((s) => s.closeTopModal);
  const revokeConnectionCapability = useWorkspaceStore((s) => s.revokeConnectionCapability);
  const setSecurityNotice = useWorkspaceStore((s) => s.setSecurityNotice);

  // R5-09: Auto-scroll active tab into tabbar viewport whenever active tab changes or tabs are added
  useEffect(() => {
    const activeId = activeTab?.id;
    const container = tabbarRef.current;
    if (!activeId || !container) return;
    const el = container.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeId)}"]`);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTab?.id, tabs.length]);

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
    if (!isTauriRuntime) {
      setSchemasByConnId({ 'sqlite-default': BROWSER_PREVIEW_SCHEMA });
      setSecurityNotice('浏览器 UI 预览模式（完整数据库能力请通过 Tauri 桌面端启动）');
      return;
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
              name:
                item.name ||
                (item.connId === 'sqlite-default' ? 'sample_ecommerce.db' : item.database),
              engine: item.engine,
              environment: item.environment,
              host: item.host ?? null,
              port: item.port ?? null,
              database: item.database,
              username: item.username ?? null,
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
          modalStack: pendingCloseTabId ? [...modalStack, 'export'] : modalStack,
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
        if (pendingCloseTabId) {
          setPendingCloseTabId(null);
        } else if (modalStack.length > 0) {
          closeTopModal();
        }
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
        requestCloseTab(activeTab.id);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeConn?.id,
    activeTab,
    aiEnabled,
    closeTopModal,
    modalStack,
    openTab,
    pendingCloseTabId,
    requestCloseTab,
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

  const openCreateConnectionModal = useCallback(() => {
    setConnectionModalSpec({ mode: 'create' });
    openModal('connection');
  }, [openModal]);

  const openEditConnectionModal = useCallback(
    (conn: import('./store/connection').ConnectionView, generation: number) => {
      setConnectionModalSpec({ mode: 'edit', conn, generation });
      openModal('connection');
    },
    [openModal],
  );

  const openDuplicateConnectionModal = useCallback(
    (conn: import('./store/connection').ConnectionView) => {
      setConnectionModalSpec({ mode: 'duplicate', conn });
      openModal('connection');
    },
    [openModal],
  );

  const openCreateTableTab = useCallback(
    (connId: string, connName: string) => {
      openTab({
        kind: 'schema',
        schemaMode: 'create',
        title: `新建表 · ${connName}`,
        connId,
        tableName: 'new_table',
      });
    },
    [openTab],
  );

  const openNewSqlTab = useCallback(
    (connIdOverride?: string) => {
      const connId = connIdOverride ?? activeConn?.id ?? 'sqlite-default';
      const targetConn = connectionsById[connId];
      const defaultSql =
        connId === 'sqlite-default'
          ? 'SELECT o.id, o.snowflake_id, o.order_no, u.username, o.total_amount, o.status\nFROM orders o\nJOIN users u ON u.id = o.user_id\nORDER BY o.id ASC\nLIMIT 100;'
          : 'SELECT 1;';
      openTab({
        kind: 'sql',
        title: `${targetConn?.name ?? 'SQL'} · 查询`,
        connId,
        sqlText: defaultSql,
      });
    },
    [activeConn?.id, connectionsById, openTab],
  );

  const handleConfirmDeleteConnection = async () => {
    if (!deleteConnTarget) return;
    const target = deleteConnTarget;
    try {
      await deleteConnection({ connId: target.id });
      revokeConnectionCapability(target.id, '连接已删除');
      removeConnection(target.id);
      setSchemasByConnId((prev) => {
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      toast.success(`已永久删除连接「${target.name}」`);
      setDeleteConnTarget(null);
    } catch (err) {
      toast.error(`删除连接失败: ${formatIpcError(err)}`);
    }
  };

  const handleConfirmTableAction = async () => {
    if (!tableActionModal || tableActionRunning) return;
    const { kind, conn, generation, table } = tableActionModal;
    const q = (s: string) => quoteSqlIdent(conn.engine, s);
    const qualified = table.schema && conn.engine === 'postgres'
      ? `${q(table.schema)}.${q(table.name)}`
      : q(table.name);
    let sql: string;
    let confirmedTargetName: string | null = null;

    if (kind === 'rename') {
      const nextName = tableActionInput.trim();
      if (!nextName || nextName === table.name) {
        toast.warn('请输入不同的新表名');
        return;
      }
      sql =
        conn.engine === 'mysql'
          ? `ALTER TABLE ${qualified} RENAME TO ${q(nextName)};`
          : `ALTER TABLE ${qualified} RENAME TO ${q(nextName)};`;
    } else if (kind === 'truncate') {
      if (tableActionInput.trim() !== table.name) {
        toast.warn(`请输入准确表名 ${table.name}`);
        return;
      }
      sql =
        conn.engine === 'sqlite'
          ? `DELETE FROM ${qualified};`
          : `TRUNCATE TABLE ${qualified};`;
      confirmedTargetName = table.name;
    } else {
      if (tableActionInput.trim() !== table.name) {
        toast.warn(`请输入准确表名 ${table.name}`);
        return;
      }
      sql = `DROP TABLE ${qualified};`;
      confirmedTargetName = table.name;
    }

    setTableActionRunning(true);
    try {
      const cap = capabilityByConnId[conn.id];
      const res = await executeSqlWrite({
        connId: conn.id,
        generation,
        ownerId: activeTab?.id ?? 'main',
        sql,
        writeCapability: cap?.token ?? null,
        confirmedTargetName,
      });
      toast.success(res.message);
      setTableActionModal(null);
      setTableActionInput('');
      void refreshSchemaForConn(conn.id, generation, true);
    } catch (err) {
      toast.error(`表操作失败: ${formatIpcError(err)}`);
    } finally {
      setTableActionRunning(false);
    }
  };

  return (
    <div className={`rv-app ${activeConn?.environment === 'PROD' ? 'is-prod' : ''}`}>
      <div className="rv-prod-accent-line" />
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
              <span className="rv-truncate" style={{ color: 'var(--text-primary)', fontWeight: 500 }} title={activeConn.database}>
                {activeConn.name}
              </span>
              <span className={`rv-env-tag mono ${envClass}`}>{activeConn.environment}</span>
              {activeConn.environment === 'PROD' ? (
                isProdUnlocked ? (
                  <button
                    type="button"
                    className="rv-lock-chip is-temp-unlocked is-clickable mono"
                    onClick={handleRelockProd}
                    title="临时写入已解锁；点击立即复锁为只读"
                  >
                    <IconUnlock size={11} />
                    <span>临时解锁 · 复锁</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="rv-lock-chip is-ro is-clickable mono"
                    onClick={() => openModal('unlockProd')}
                    title="生产只读保护已启用；点击申请临时解锁"
                  >
                    <IconLock size={11} />
                    <span>只读保护</span>
                  </button>
                )
              ) : (
                <span className={`rv-lock-chip mono ${effectiveReadOnly ? 'is-ro' : 'is-unlocked'}`}>
                  {effectiveReadOnly ? <IconLock size={11} /> : <IconUnlock size={11} />}
                  <span>{effectiveReadOnly ? '只读' : '可读写'}</span>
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
          <button type="button" className="btn" onClick={() => openNewSqlTab()} title="新建 SQL 查询 (Ctrl+T)">
            <IconTerminal size={13} />
            <span className="rv-btn-label-hide-sm">新建查询</span>
          </button>
          <button type="button" className="btn" onClick={() => openModal('export')} title="数据导入 / 导出">
            <IconTransfer size={13} />
            <span className="rv-btn-label-hide-sm">导入/导出</span>
          </button>
          <button type="button" className="btn" onClick={openCreateConnectionModal} title="新建数据库连接">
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
              if (!isTauriRuntime) {
      setSchemasByConnId({ 'sqlite-default': BROWSER_PREVIEW_SCHEMA });
      setSecurityNotice('浏览器 UI 预览模式（完整数据库能力请通过 Tauri 桌面端启动）');
      return;
    }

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
          <div className="rv-rail-spacer" />
          <button
            type="button"
            className="rv-rail-btn"
            onClick={() => openModal('ai')}
            title="AI SQL 助手（Schema-Only）"
          >
            <IconSparkles size={16} />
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
                    onClick={openCreateConnectionModal}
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
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setExplorerMenu({
                            x: e.clientX,
                            y: e.clientY,
                            title: `${conn.name} (${conn.engine.toUpperCase()} · ${conn.environment})`,
                            items: [
                              {
                                id: 'conn-new-query',
                                label: '新建 SQL 查询',
                                icon: <IconTerminal size={13} />,
                                onSelect: () => openNewSqlTab(conn.id),
                              },
                              {
                                id: 'conn-new-table',
                                label: '新建数据表...',
                                icon: <IconPlus size={13} />,
                                onSelect: () => openCreateTableTab(conn.id, conn.name),
                              },
                              {
                                id: 'conn-refresh',
                                label: '刷新表结构',
                                icon: <IconRefresh size={13} />,
                                onSelect: () => void refreshSchemaForConn(conn.id, connGen, false),
                              },
                              {
                                id: 'conn-ping',
                                label: '测试连接 (Ping)',
                                icon: <IconPlug size={13} />,
                                onSelect: () => {
                                  void pingConnection({ connId: conn.id, generation: connGen })
                                    .then((p) => {
                                      const msg = `Ping ${conn.name}: ${p.serverVersion} (${p.latencyMs}ms)`;
                                      setSecurityNotice(msg);
                                      toast.success(msg);
                                    })
                                    .catch((err) => toast.error(`Ping 失败: ${formatIpcError(err)}`));
                                },
                              },
                              { id: 'sep-conn-1', label: '', separator: true },
                              {
                                id: 'conn-edit',
                                label: '编辑连接...',
                                icon: <IconEdit size={13} />,
                                onSelect: () => openEditConnectionModal(conn, connGen),
                              },
                              {
                                id: 'conn-dup',
                                label: '复制连接...',
                                icon: <IconCopy size={13} />,
                                onSelect: () => openDuplicateConnectionModal(conn),
                              },
                              { id: 'sep-conn-2', label: '', separator: true },
                              {
                                id: 'conn-close',
                                label: '断开连接',
                                icon: <IconX size={13} />,
                                disabled: conn.id === 'sqlite-default',
                                onSelect: () => {
                                  void closeConnection({ connId: conn.id, generation: connGen })
                                    .then(() => {
                                      revokeConnectionCapability(conn.id, '连接已关闭');
                                      toast.info(`已关闭连接 ${conn.name}`);
                                    })
                                    .catch((err) => toast.error(`关闭失败: ${formatIpcError(err)}`));
                                },
                              },
                              {
                                id: 'conn-delete',
                                label: '删除连接...',
                                icon: <IconTrash size={13} />,
                                danger: true,
                                disabled: conn.id === 'sqlite-default',
                                onSelect: () => setDeleteConnTarget(conn),
                              },
                            ],
                          });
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
                            title="新建表"
                            onClick={() => openCreateTableTab(conn.id, conn.name)}
                          >
                            <IconPlus size={11} />
                          </button>
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="编辑连接"
                            onClick={() => openEditConnectionModal(conn, connGen)}
                          >
                            <IconEdit size={11} />
                          </button>
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="刷新表结构"
                            onClick={() => void refreshSchemaForConn(conn.id, connGen, false)}
                          >
                            <IconRefresh size={11} />
                          </button>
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
                          ) : snap ? (
                            <div className="rv-tree-empty-box">
                              <span className="rv-muted" style={{ fontSize: 11 }}>
                                {q ? '无匹配的数据表' : '当前数据库暂无数据表'}
                              </span>
                              {!q && (
                                <div className="rv-tree-empty-actions">
                                  <button
                                    type="button"
                                    className="btn btn-primary"
                                    style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                                    onClick={() => openCreateTableTab(conn.id, conn.name)}
                                  >
                                    <IconPlus size={11} />
                                    <span>新建表</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn"
                                    style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                                    onClick={() => openNewSqlTab(conn.id)}
                                  >
                                    <IconTerminal size={11} />
                                    <span>SQL</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="rv-muted" style={{ padding: '4px 24px', fontSize: 11 }}>
                              正在加载结构...
                            </div>
                          )
                        ) : (
                          <>
                            <div
                              className="rv-tree-db-row"
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                setExplorerMenu({
                                  x: e.clientX,
                                  y: e.clientY,
                                  title: `${conn.name} · ${connTables[0]?.schema || conn.database}`,
                                  items: [
                                    {
                                      id: 'db-new-table',
                                      label: '新建数据表...',
                                      icon: <IconPlus size={13} />,
                                      onSelect: () => openCreateTableTab(conn.id, conn.name),
                                    },
                                    {
                                      id: 'db-new-query',
                                      label: '新建 SQL 查询',
                                      icon: <IconTerminal size={13} />,
                                      onSelect: () => openNewSqlTab(conn.id),
                                    },
                                    {
                                      id: 'db-refresh',
                                      label: '刷新表列表',
                                      icon: <IconRefresh size={13} />,
                                      onSelect: () => void refreshSchemaForConn(conn.id, connGen, false),
                                    },
                                  ],
                                });
                              }}
                            >
                              <IconDatabase size={12} />
                              <span className="rv-truncate mono">
                                {connTables[0]?.schema || 'main'}
                              </span>
                            </div>
                            <div className="rv-tree-section-row">
                              <span>TABLES</span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                <span className="mono">{connTables.length}</span>
                                <button
                                  type="button"
                                  className="rv-icon-btn-xs"
                                  title="新建数据表"
                                  onClick={() => openCreateTableTab(conn.id, conn.name)}
                                >
                                  <IconPlus size={11} />
                                </button>
                              </span>
                            </div>
                            {connTables.map((tbl) => {
                              const isActiveTbl =
                                activeTab?.kind === 'grid' &&
                                activeTab.connId === conn.id &&
                                activeTab.tableName === tbl.name;
                              const rowCountLabel =
                                typeof tbl.rowCountEstimate === 'number'
                                  ? tbl.rowCountEstimate.toLocaleString()
                                  : `${tbl.columns.length} 列`;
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
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setExplorerMenu({
                                      x: e.clientX,
                                      y: e.clientY,
                                      title: `${tbl.name} (${tbl.columns.length} 列)`,
                                      items: [
                                        {
                                          id: 'tbl-open',
                                          label: '打开表数据',
                                          icon: <IconTable size={13} />,
                                          onSelect: () =>
                                            openTab({
                                              kind: 'grid',
                                              title: tbl.name,
                                              connId: conn.id,
                                              tableName: tbl.name,
                                            }),
                                        },
                                        {
                                          id: 'tbl-design',
                                          label: '设计表结构',
                                          icon: <IconColumns size={13} />,
                                          onSelect: () =>
                                            openTab({
                                              kind: 'schema',
                                              schemaMode: 'alter',
                                              title: `结构 · ${tbl.name}`,
                                              connId: conn.id,
                                              tableName: tbl.name,
                                            }),
                                        },
                                        {
                                          id: 'tbl-create',
                                          label: '新建表...',
                                          icon: <IconPlus size={13} />,
                                          onSelect: () => openCreateTableTab(conn.id, conn.name),
                                        },
                                        { id: 'sep-tbl-1', label: '', separator: true },
                                        {
                                          id: 'tbl-copy-name',
                                          label: '复制表名',
                                          icon: <IconCopy size={13} />,
                                          onSelect: () => {
                                            void navigator.clipboard
                                              ?.writeText(tbl.name)
                                              .then(() => toast.success(`已复制表名 ${tbl.name}`));
                                          },
                                        },
                                        {
                                          id: 'tbl-copy-ddl',
                                          label: '复制 CREATE TABLE DDL',
                                          icon: <IconFileCode size={13} />,
                                          onSelect: () => {
                                            const ddl = generateCreateTableDdl(conn.engine, tbl);
                                            void navigator.clipboard
                                              ?.writeText(ddl)
                                              .then(() => toast.success(`已复制 ${tbl.name} 的建表 DDL`));
                                          },
                                        },
                                        { id: 'sep-tbl-2', label: '', separator: true },
                                        {
                                          id: 'tbl-transfer',
                                          label: '导入 / 导出向导...',
                                          icon: <IconTransfer size={13} />,
                                          onSelect: () => {
                                            openTab({
                                              kind: 'grid',
                                              title: tbl.name,
                                              connId: conn.id,
                                              tableName: tbl.name,
                                            });
                                            openModal('export');
                                          },
                                        },
                                        { id: 'sep-tbl-3', label: '', separator: true },
                                        {
                                          id: 'tbl-rename',
                                          label: '重命名表...',
                                          icon: <IconEdit size={13} />,
                                          onSelect: () => {
                                            setTableActionInput(tbl.name);
                                            setTableActionModal({
                                              kind: 'rename',
                                              conn,
                                              generation: connGen,
                                              table: tbl,
                                            });
                                          },
                                        },
                                        {
                                          id: 'tbl-truncate',
                                          label: '清空表 (TRUNCATE)...',
                                          icon: <IconRotateCcw size={13} />,
                                          danger: true,
                                          onSelect: () => {
                                            setTableActionInput('');
                                            setTableActionModal({
                                              kind: 'truncate',
                                              conn,
                                              generation: connGen,
                                              table: tbl,
                                            });
                                          },
                                        },
                                        {
                                          id: 'tbl-drop',
                                          label: '删除表 (DROP TABLE)...',
                                          icon: <IconTrash size={13} />,
                                          danger: true,
                                          onSelect: () => {
                                            setTableActionInput('');
                                            setTableActionModal({
                                              kind: 'drop',
                                              conn,
                                              generation: connGen,
                                              table: tbl,
                                            });
                                          },
                                        },
                                      ],
                                    });
                                  }}
                                >
                                  <IconTable size={12} />
                                  <span className="rv-truncate mono">{tbl.name}</span>
                                  <span className="rv-tree-table-meta">
                                    <span className="rv-tree-col-count mono">{rowCountLabel}</span>
                                    <button
                                      type="button"
                                      className="rv-icon-btn-xs rv-tree-hover-btn"
                                      title={`设计 ${tbl.name} 表结构`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        openTab({
                                          kind: 'schema',
                                          schemaMode: 'alter',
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
                            })}
                          </>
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
                          savedQueryId: sq.id,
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
                                if (!isTauriRuntime) {
      setSchemasByConnId({ 'sqlite-default': BROWSER_PREVIEW_SCHEMA });
      setSecurityNotice('浏览器 UI 预览模式（完整数据库能力请通过 Tauri 桌面端启动）');
      return;
    }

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
          <div ref={tabbarRef} className="rv-tabbar" role="tablist">
            {tabs.map((tab) => {
              const isActive = activeTab?.id === tab.id;
              const isDirty = (dirtyTabs[tab.id] ?? 0) > 0;
              const tabConn = connectionsById[tab.connId];
              const isProdTab = tabConn?.environment === 'PROD';
              return (
                <div
                  key={tab.id}
                  data-tab-id={tab.id}
                  role="tab"
                  aria-selected={isActive}
                  className={`rv-tab ${isActive ? 'is-active' : ''} ${isProdTab ? 'is-prod-tab' : ''}`}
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
                      requestCloseTab(tab.id);
                    }}
                  >
                    <IconX size={11} />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              className="rv-tab-add-btn"
              onClick={() => openNewSqlTab()}
              title="新建 SQL 查询标签页 (Ctrl+T)"
              aria-label="新建标签页"
            >
              <IconPlus size={13} />
            </button>
          </div>

          <div className="rv-pane">
            {!activeTab ? (
              <div className="rv-grid-empty">
                <IconDatabase size={26} />
                <span>从左侧选择数据表，或按 Ctrl+T 新建 SQL 查询</span>
                <div className="rv-grid-toolbar-group" style={{ marginTop: 6 }}>
                  <button type="button" className="btn btn-primary" onClick={() => openNewSqlTab()}>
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
                engine={activeConn?.engine ?? 'sqlite'}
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
                engine={activeConn?.engine ?? 'sqlite'}
                generation={activeGen}
                readOnly={effectiveReadOnly}
                capabilityToken={activeCap?.token ?? null}
                executeSignal={executeSignal}
                onSaveQuery={async (title, sqlText, saveAsNew) => {
                  try {
                    const targetId = saveAsNew ? undefined : activeTab.savedQueryId;
                    const saved = await saveNamedQuery({
                      id: targetId,
                      connId: activeTab.connId,
                      title,
                      sqlText,
                    });
                    setTabSavedQuery(activeTab.id, saved.id, saved.title);
                    toast.success(
                      targetId ? `已更新查询「${saved.title}」` : `已保存查询「${saved.title}」`,
                    );
                    await refreshSavedQueries();
                  } catch (err) {
                    toast.error(`保存失败: ${formatIpcError(err)}`);
                  }
                }}
                onOpenAiAssistant={() => openModal('ai')}
                onSchemaChanged={() => {
                  if (activeConn) void refreshSchemaForConn(activeConn.id, activeGen, true);
                }}
                onRequestUnlockProd={() => openModal('unlockProd')}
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
                onTableCreated={(createdName) => {
                  if (activeConn) {
                    void refreshSchemaForConn(activeConn.id, activeGen, true).then(() => {
                      openTab({
                        kind: 'grid',
                        title: createdName,
                        connId: activeConn.id,
                        tableName: createdName,
                      });
                    });
                  }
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
              <RedisWorkbench
                key={activeTab.id}
                ownerId={activeTab.id}
                capabilityByConnId={capabilityByConnId}
                onRequestUnlockSession={(session) => {
                  setUnlockTargetOverride({
                    connId: session.sessionId,
                    connName: `Redis ${session.name}`,
                    generation: session.generation,
                    ownerId: activeTab.id,
                  });
                  openModal('unlockProd');
                }}
                onRelockSession={(session) => {
                  void relockProdConnection({
                    connId: session.sessionId,
                    generation: session.generation,
                  })
                    .then(() => {
                      revokeConnectionCapability(
                        session.sessionId,
                        `Redis ${session.name} 已立即复锁并撤销写许可`,
                      );
                      toast.info(`已复锁 Redis ${session.name}`);
                    })
                    .catch((err) => toast.error(`复锁失败: ${formatIpcError(err)}`));
                }}
              />
            ) : (
              <Spike1CompatPanel dataset={dataset} />
            )}
          </div>
        </main>
      </div>

      {/* Statusbar (24px) */}
      <footer className="rv-statusbar mono">
        <span className="rv-truncate" style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
          {activeConn ? (
            <>
              <span className={`rv-env-dot ${envClass}`} />
              <span>{activeConn.name}</span>
              <span style={{ opacity: 0.45 }}>·</span>
              <span>{activeConn.engine.toUpperCase()}</span>
              <span style={{ opacity: 0.45 }}>·</span>
              <span>{effectiveReadOnly ? '只读保护' : '可读写'}</span>
            </>
          ) : (
            '无活动连接'
          )}
          {lastSecurityNotice ? ` · ${lastSecurityNotice}` : ''}
        </span>
        <span style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 10 }}>
          {activeTab && activeTab.result.rows.length > 0 && (
            <span>{activeTab.result.rows.length.toLocaleString()} 行</span>
          )}
          {activeTab && activeTab.result.elapsedMs > 0 && (
            <span>{activeTab.result.elapsedMs} ms</span>
          )}
          <span>{activeTask?.status === 'Running' ? '查询执行中...' : '就绪'}</span>
        </span>
      </footer>

      {pendingCloseTabId && (() => {
        const closingTab = tabs.find((t) => t.id === pendingCloseTabId);
        if (!closingTab) return null;
        const stagedRows = closingTab.gridState?.stagedRows ?? {};
        const insertedRows = closingTab.gridState?.insertedRows ?? [];
        const stagedCount = countStagedChanges(stagedRows, insertedRows).total;
        const tabGen = generationById[closingTab.connId] ?? 1;
        const tabTable = closingTab.tableName ?? 'spike_records';
        const tabTableMeta = schemasByConnId[closingTab.connId]?.tables.find(
          (t) => t.name === tabTable,
        );
        const tabPkCols = (() => {
          const pks = tabTableMeta?.columns.filter((c) => c.isPrimaryKey).map((c) => c.name) ?? [];
          return pks.length > 0 ? pks : ['id'];
        })();
        const tabCap = capabilityByConnId[closingTab.connId];

        const handleCommitAndClose = async () => {
          if (closingTabCommitting) return;
          const ins = buildInsertChangesFromDrafts(insertedRows, closingTab.connId, tabGen, tabTable, tabPkCols);
          if (ins.error) {
            toast.error(ins.error);
            return;
          }
          const built = buildRowChangesFromSnapshots(stagedRows, closingTab.connId, tabGen, tabTable);
          if (built.error) {
            toast.error(built.error);
            return;
          }
          const allChanges = [...ins.changes, ...built.changes];
          if (allChanges.length === 0) {
            setPendingCloseTabId(null);
            await closeTab(closingTab.id);
            return;
          }
          setClosingTabCommitting(true);
          try {
            const res = await commitGridTx({
              connId: closingTab.connId,
              generation: tabGen,
              ownerId: closingTab.id,
              table: { schema: tabTableMeta?.schema ?? null, name: tabTable },
              primaryKeyColumns: tabPkCols,
              changes: allChanges,
              atomic: true,
              writeCapability: tabCap?.token ?? '',
            });
            const committed = Number(res.committed ?? 0);
            const conflicts = Array.isArray(res.conflicts) ? res.conflicts.length : 0;
            if (conflicts > 0) {
              toast.warn(
                `提交触发乐观锁冲突：committed=${committed}, conflicts=${conflicts}，已保留标签页与暂存草稿`,
              );
              setPendingCloseTabId(null);
              return;
            }
            toast.success(`已提交 ${committed} 行变更并关闭标签「${closingTab.title}」`);
            updateTabGridState(closingTab.id, (prev) => ({ ...prev, stagedRows: {}, insertedRows: [] }));
            setPendingCloseTabId(null);
            await closeTab(closingTab.id);
          } catch (err) {
            toast.error(`提交失败（已保留标签与草稿）: ${formatIpcError(err)}`);
            setPendingCloseTabId(null);
          } finally {
            setClosingTabCommitting(false);
          }
        };

        return (
          <div
            className="rv-modal-backdrop"
            onClick={() => {
              if (!closingTabCommitting) setPendingCloseTabId(null);
            }}
          >
            <div
              className="rv-modal"
              role="dialog"
              aria-modal="true"
              aria-label={`关闭标签确认 ${closingTab.title}`}
              style={{ maxWidth: 460 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="rv-modal-header">
                <h3>存在未提交暂存变更</h3>
                <button
                  type="button"
                  className="rv-icon-btn-xs"
                  aria-label="取消关闭"
                  disabled={closingTabCommitting}
                  onClick={() => setPendingCloseTabId(null)}
                >
                  <IconX size={14} />
                </button>
              </div>
              <div className="rv-modal-body">
                <p style={{ margin: 0, lineHeight: 1.6, fontSize: 13 }}>
                  标签页 <strong className="mono">{closingTab.title}</strong> 当前有{' '}
                  <strong className="warn mono">{stagedCount}</strong> 处未提交的暂存变更。
                  直接关闭会丢失这些草稿，请选择后续操作：
                </p>
              </div>
              <div className="rv-modal-footer">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={closingTabCommitting}
                  onClick={() => setPendingCloseTabId(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={closingTabCommitting}
                  onClick={() => {
                    updateTabGridState(closingTab.id, (prev) => ({ ...prev, stagedRows: {}, insertedRows: [] }));
                    setPendingCloseTabId(null);
                    void closeTab(closingTab.id);
                  }}
                >
                  放弃暂存并关闭
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={closingTabCommitting}
                  onClick={() => void handleCommitAndClose()}
                >
                  {closingTabCommitting ? '提交中...' : '先提交并关闭'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {showUnlockModal && (unlockTargetOverride || activeConn) && (
        <UnlockProdModal
          connId={unlockTargetOverride?.connId ?? activeConn!.id}
          connName={unlockTargetOverride?.connName ?? activeConn!.name}
          generation={unlockTargetOverride?.generation ?? activeGen}
          ownerId={unlockTargetOverride?.ownerId ?? activeTab?.id ?? 'main'}
          onClose={() => {
            setUnlockTargetOverride(null);
            closeTopModal();
          }}
        />
      )}

      {showConnectionModal && (
        <NewConnectionModal
          mode={connectionModalSpec.mode}
          initialConnection={connectionModalSpec.conn}
          initialGeneration={connectionModalSpec.generation}
          onCreated={(conn, gen) => {
            registerConnection(conn, gen);
            selectConnection(conn.id);
            toast.success(
              connectionModalSpec.mode === 'edit'
                ? `已更新连接 ${conn.name} (${conn.environment} · Gen #${gen})`
                : `已创建连接 ${conn.name} (${conn.environment})`,
            );
            void refreshSchemaForConn(conn.id, gen, true);
          }}
          onClose={() => {
            setConnectionModalSpec({ mode: 'create' });
            closeTopModal();
          }}
        />
      )}

      {deleteConnTarget && (
        <div className="rv-modal-backdrop" onClick={() => setDeleteConnTarget(null)}>
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label="删除数据库连接确认"
            style={{ maxWidth: 440 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--danger)' }}>
                <IconAlertTriangle size={15} />
                <span>删除数据库连接</span>
              </h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setDeleteConnTarget(null)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body">
              <p style={{ margin: 0, lineHeight: 1.6, fontSize: 13 }}>
                确认永久删除连接 <strong className="mono">{deleteConnTarget.name}</strong>（
                <span className="mono">{deleteConnTarget.engine.toUpperCase()}</span>）吗？
                此操作会断开活跃连接、移除本地元数据并清理 OS Keyring 中对应的密码（不会删除远端数据库本身）。
              </p>
            </div>
            <div className="rv-modal-footer">
              <button type="button" className="btn" onClick={() => setDeleteConnTarget(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleConfirmDeleteConnection()}
              >
                确认删除连接
              </button>
            </div>
          </div>
        </div>
      )}

      {tableActionModal && (
        <div
          className="rv-modal-backdrop"
          onClick={() => {
            if (!tableActionRunning) setTableActionModal(null);
          }}
        >
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label="数据表操作确认"
            style={{ maxWidth: 460 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 7,
                  color: tableActionModal.kind === 'rename' ? 'var(--text-primary)' : 'var(--danger)',
                }}
              >
                {tableActionModal.kind === 'rename' ? (
                  <IconEdit size={15} />
                ) : (
                  <IconAlertTriangle size={15} />
                )}
                <span>
                  {tableActionModal.kind === 'rename'
                    ? `重命名表 · ${tableActionModal.table.name}`
                    : tableActionModal.kind === 'truncate'
                      ? `清空表 (TRUNCATE) · ${tableActionModal.table.name}`
                      : `删除表 (DROP TABLE) · ${tableActionModal.table.name}`}
                </span>
              </h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                disabled={tableActionRunning}
                onClick={() => setTableActionModal(null)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {tableActionModal.kind === 'rename' ? (
                <label className="rv-field">
                  <span>新表名</span>
                  <input
                    className="rv-input mono"
                    autoFocus
                    value={tableActionInput}
                    onChange={(e) => setTableActionInput(e.target.value)}
                    placeholder="输入新表名"
                  />
                </label>
              ) : (
                <>
                  <div className="rv-warn-banner" style={{ borderRadius: 6 }}>
                    <IconAlertTriangle size={13} />
                    <span>
                      {tableActionModal.kind === 'truncate'
                        ? `将清空表「${tableActionModal.table.name}」内的全部数据，操作不可撤销！`
                        : `将永久删除表「${tableActionModal.table.name}」及其全部数据与索引，操作不可撤销！`}
                    </span>
                  </div>
                  <label className="rv-field">
                    <span>
                      请输入目标表名 <strong className="mono">{tableActionModal.table.name}</strong> 以确认：
                    </span>
                    <input
                      className="rv-input mono"
                      autoFocus
                      value={tableActionInput}
                      onChange={(e) => setTableActionInput(e.target.value)}
                      placeholder={tableActionModal.table.name}
                    />
                  </label>
                </>
              )}
            </div>
            <div className="rv-modal-footer">
              <button
                type="button"
                className="btn"
                disabled={tableActionRunning}
                onClick={() => setTableActionModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={`btn ${tableActionModal.kind === 'rename' ? 'btn-primary' : 'btn-danger'}`}
                disabled={
                  tableActionRunning ||
                  (tableActionModal.kind === 'rename'
                    ? !tableActionInput.trim() || tableActionInput.trim() === tableActionModal.table.name
                    : tableActionInput.trim() !== tableActionModal.table.name)
                }
                onClick={() => void handleConfirmTableAction()}
              >
                {tableActionRunning
                  ? '执行中...'
                  : tableActionModal.kind === 'rename'
                    ? '确认重命名'
                    : tableActionModal.kind === 'truncate'
                      ? '确认清空表'
                      : '确认删除表'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ContextMenu menu={explorerMenu} onClose={() => setExplorerMenu(null)} />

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
          onNewSqlTab={() => openNewSqlTab()}
          onNewConnection={openCreateConnectionModal}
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
