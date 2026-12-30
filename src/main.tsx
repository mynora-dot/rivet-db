import { writeNotice } from './ipc/writeOutcome';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import type { AiChatTurn } from './ai/chatUtils';
import { CommandPalette } from './components/CommandPalette';
import { ConnectionDiagnosticsPopover } from './components/ConnectionDiagnosticsPopover';
import { ConnectionErrorCard } from './components/ConnectionErrorCard';
import { ContextMenu, type ContextMenuState } from './components/ContextMenu';
import {
  RightInspectorPanel,
  type RightInspectorTab,
} from './components/RightInspectorPanel';
import {
  IconActivity,
  IconAlertTriangle,
  IconBookmark,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconChevronsUp,
  IconColumns,
  IconDatabase,
  IconEdit,
  IconFileCode,
  IconFilter,
  IconFolder,
  IconFolderOpen,
  IconGitCompare,
  IconHistory,
  IconLayers,
  IconLock,
  IconMoon,
  IconPanelRight,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconRotateCcw,
  IconSearch,
  IconSettings,
  IconShare2,
  IconSquare,
  IconStar,
  IconSun,
  IconTerminal,
  IconTransfer,
  IconTrash,
  IconUnlock,
  IconX,
} from './components/Icons';
import {
  NvIconBackup,
  NvIconConnection,
  NvIconDiff,
  NvIconFunction,
  NvIconModel,
  NvIconMore,
  NvIconNewQuery,
  NvIconObjects,
  NvIconSavedQuery,
  NvIconSync,
  NvIconTable,
  NvIconView,
  NvMiniCheck,
  NvMiniColumn,
  NvMiniConn,
  NvMiniDb,
  NvMiniForeignKey,
  NvMiniFunction,
  NvMiniIndex,
  NvMiniPlug,
  NvMiniPrimaryKey,
  NvMiniQuery,
  NvMiniTable,
  NvMiniTrigger,
  NvMiniView,
} from './components/NavicatIcons';
import { CustomSelect } from './components/Select';
import { toast, ToastContainer } from './components/Toast';
import { NewConnectionModal } from './connection/NewConnectionModal';
import { formatConnectionFailureToast } from './connection/errorPresentation';
import {
  groupConnections,
  type ConnectionSortMode,
} from './connection/organization';
import { UnlockProdModal } from './connection/UnlockProdModal';
import {
  connectionSummaryToView,
  type ConnectionState,
  type ConnectionView,
} from './store/connection';
import { ObjectInspectorPane } from './explorer/ObjectInspectorPane';
import {
  ObjectsBrowserPane,
  type ObjectsCategory,
} from './explorer/ObjectsBrowserPane';
import {
  buildDropObjectSql,
  collapseOtherSchemasForConnection,
  filterSchemaBucket,
  groupSnapshotBySchema,
  patchSingleObjectInSnapshot,
  shouldDefaultCollapseSchema,
  type ObjectCategoryKey,
} from './explorer/objectTree';
import {
  buildAlterDatabaseSql,
  buildClearTableSql,
  buildConnectionShareText,
  buildCopyTableSql,
  buildCreateCheckTemplateSql,
  buildCreateDatabaseSql,
  buildCreateTriggerTemplateSql,
  buildDataDictionaryMarkdown,
  buildDropColumnSql,
  buildDropDatabaseSql,
  buildDropForeignKeySql,
  buildGrantTemplateSql,
  buildRenameColumnSql,
  buildRenameIndexSql,
  buildSampleInsertSql,
  buildTableMaintenanceSql,
  buildTruncateTableSql,
  CONNECTION_COLOR_PRESETS,
  type TableMaintenanceOp,
} from './explorer/sidebarActions';
import { ErDiagram } from './er/ErDiagram';
import { OpsWorkbench } from './ops/OpsWorkbench';
import {
  buildPersistedWorkspaceSnapshot,
  parsePersistedWorkspaceSnapshot,
  WORKSPACE_TABS_STORAGE_KEY,
  type OpsSubView,
} from './ops/types';
import { RedisWorkbench } from './redis/RedisWorkbench';
import { DataGrid } from './grid/DataGrid';
import {
  buildServerWhereSql,
  createFilterCondition,
  GRID_FILTER_OPERATORS,
  type FilterCombinator,
  type GridFilterOperator,
} from './grid/filters';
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
  discoverConnectionCatalog,
  duplicateConnection,
  executeDdlMigration,
  executeSqlWrite,
  fetchExactTableCount,
  fetchSchemaObjectDetail,
  fetchSchemaSnapshot,
  formatIpcError,
  getAiConfig,
  listConnections,
  listSavedQueries,
  listSchemaObjects,
  pingConnection,
  planDdlMigration,
  QUERY_PROTOCOL_VERSION,
  reconnectConnection,
  registerScopedTransferFile,
  relockProdConnection,
  reorderConnections,
  rollbackSqlTx,
  saveNamedQuery,
  stageImportCsvBytes,
  startExport,
  startImport,
  startQueryV1,
  updateConnection,
  updateConnectionMeta,
  type CatalogDiscoveryResponseDto,
  type CheckConstraintDraftDto,
  type ColumnDraftDto,
  type ForeignKeyMetaDto,
  type IndexDraftDto,
  type MigrationPlanDto,
  type SavedQueryDto,
  type SchemaObjectDetailDto,
  type SchemaObjectKindDto,
  type SchemaSnapshotDto,
  type SchemaTableDto,
  type TableOptionsDraftDto,
  type ValueEnvelopeV2,
} from './ipc/query_v1';

import { SchemaDesigner } from './schema/SchemaDesigner';
import { extractDdlFailureRecovery, type DdlFailureRecoveryInfo } from './schema/types';
import { SchemaDiffView } from './schema/SchemaDiffView';
import { SqlConsole } from './sql/SqlConsole';
import { WriteConfirmation } from './sql/WriteConfirmation';
import { groupSavedQueries } from './sql/savedQueries';
import { resolveShortcutAction } from './sql/shortcuts';
import {
  selectActiveTab,
  selectActiveTabConnection,
  selectActiveTabGeneration,
  selectActiveTabTask,
} from './store/selectors';
import {
  createInitialGridTabState,
  resolveBatchCloseTabIds,
  useWorkspaceStore,
  type BatchCloseTabScope,
  type GridFilterOp,
  type TabView,
} from './store/workspace';
import { useSettingsStore } from './store/settings';
import { SettingsModal, type SettingsSectionId } from './settings/SettingsModal';
import { formatElapsedMs } from './sql/resultPanelPrimitives';
import { SpikeStreamSession, StreamMetrics } from './stream';
import { TransferWizard } from './transfer/TransferWizard';
import type { ImportRowError } from './transfer/types';
import './styles/tokens.css';
import './styles.css';
import './styles/navicat-chrome.css';
import './styles/navicat-objects.css';
import './styles/navicat-workbench.css';
import './styles/navicat-connection-modal.css';
import './styles/navicat-ops.css';
import './styles/navicat-ai.css';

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
  schemas: ['main'],
  views: [
    {
      schema: 'main',
      name: 'v_vip_orders',
      isMaterialized: false,
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
        { name: 'order_no', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'username', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
        { name: 'total_amount', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
      ],
      definitionSql:
        "CREATE VIEW v_vip_orders AS SELECT o.id, o.order_no, u.username, o.total_amount FROM orders o JOIN users u ON u.id = o.user_id WHERE u.tier = 'VIP';",
    },
  ],
  indexes: [
    {
      schema: 'main',
      name: 'idx_orders_user_status',
      tableName: 'orders',
      columns: ['user_id', 'status'],
      unique: false,
      isPrimary: false,
      method: 'btree',
    },
    {
      schema: 'main',
      name: 'idx_products_sku',
      tableName: 'products',
      columns: ['sku'],
      unique: true,
      isPrimary: false,
      method: 'btree',
    },
  ],
  triggers: [
    {
      schema: 'main',
      name: 'trg_orders_bump_version',
      tableName: 'orders',
      timing: 'AFTER',
      events: ['UPDATE'],
    },
  ],
  routines: [],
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
  connName,
  connectionState = 'ready',
  generation,
  readOnly,
  tableMeta,
  capability,
  commitSignal,
  onDirtyCountChange,
  onFkJump,
  onConnectConnection,
}: {
  tab: TabView;
  engine: 'sqlite' | 'mysql' | 'postgres';
  connName?: string;
  connectionState?: ConnectionState;
  generation: number;
  readOnly: boolean;
  tableMeta?: SchemaTableDto;
  capability?: import('./store/security').CapabilityView;
  commitSignal: number;
  onDirtyCountChange?: (tabId: string, count: number) => void;
  onFkJump?: (targetTable: string, targetColumn: string, value: ValueEnvelopeV2) => void;
  onConnectConnection?: () => void;
}) {
  const gridState = tab.gridState ?? createInitialGridTabState();
  const {
    pageState,
    pageIndex,
    appliedWhereSql,
    filterCol,
    filterOp,
    filterVal,
    filterConditions = [],
    filterCombinator = 'AND',
    exactTotalRows = null,
    lastLoadedAtMs = null,
    hasInitialized,
    stagedRows,
    insertedRows = [],
  } = gridState;
  const [staleNowMs, setStaleNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setStaleNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const [selectedRowIndex, setSelectedRowIndex] = useState<number | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [whereOpen, setWhereOpen] = useState(() =>
    Boolean(appliedWhereSql || filterConditions.length > 0),
  );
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

      if (isTauriRuntime) {
        void fetchExactTableCount({
          connId: tab.connId,
          generation,
          table: { schema: tableMeta?.schema ?? null, name: table },
          whereSql: effectiveWhere ?? null,
        })
          .then((cnt) => {
            updateTabGridState(tab.id, (prev) => ({
              ...prev,
              exactTotalRows: cnt.exactCount,
              lastLoadedAtMs: Date.now(),
            }));
          })
          .catch(() => {
            updateTabGridState(tab.id, (prev) => ({
              ...prev,
              lastLoadedAtMs: Date.now(),
            }));
          });
      }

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

  // Auto-load page 1 ONLY once per tab when connection is ready
  // (persisted in store `hasInitialized` so tab switch/refresh never re-triggers page 1)
  useEffect(() => {
    if (
      connectionState === 'ready' &&
      !hasInitialized &&
      tab.result.rows.length === 0 &&
      !tab.result.lastError
    ) {
      updateTabGridState(tab.id, (prev) => ({ ...prev, hasInitialized: true }));
      void loadPage(pageState.limit, null, 'asc', null, 0, true);
    }
  }, [
    connectionState,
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

  const handleJumpToPage = (targetPageIdx: number) => {
    guardStagedNavigation(`跳转至第 ${targetPageIdx + 1} 页`, () => {
      updateTabGridState(tab.id, (prev) => ({
        ...prev,
        pageIndex: targetPageIdx,
        pageState: {
          ...prev.pageState,
          cursor: null,
          prevCursors: Array.from({ length: targetPageIdx }, (_, i) => String(i)),
          nextCursor: null,
        },
      }));
      void loadPage(
        pageState.limit,
        pageState.sortColumn,
        pageState.sortDirection,
        null,
        targetPageIdx,
        false,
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
      const newCond = createFilterCondition(colName, op, valStr);
      guardStagedNavigation(`按 ${colName} 筛选`, () => {
        setWhereOpen(true);
        updateTabGridState(tab.id, (prev) => ({
          ...prev,
          filterCol: colName,
          filterOp: op,
          filterVal: valStr,
          filterConditions: [newCond],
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
      if (gridState.verificationRequired) {
        toast.warn('请核对目标数据，放弃旧草稿并刷新表格后再编辑。');
        return false;
      }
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
        const notice = writeNotice(err);
        if (notice) updateTabGridState(tab.id, (prev) => ({ ...prev, verificationRequired: notice.message }));
        else toast.error(`提交失败: ${formatIpcError(err)}`);
        return false;
      } finally {
        setCommitting(false);
      }
    },
    [
    capability?.token,
    clearStaging,
    gridState.verificationRequired,
    updateTabGridState,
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
    let pred: string | null;
    if (filterConditions.length > 0) {
      pred = buildServerWhereSql(engine, filterConditions, filterCombinator, tableMeta?.columns);
    } else {
      const col = filterCol || filterableColumns[0] || '';
      if (!col) return;
      pred = buildServerWhereSql(
        engine,
        [createFilterCondition(col, filterOp, filterVal)],
        'AND',
        tableMeta?.columns,
      );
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
        filterConditions: [],
        pageIndex: 0,
        pageState: { ...prev.pageState, cursor: null, prevCursors: [], nextCursor: null },
      }));
      void loadPage(pageState.limit, pageState.sortColumn, pageState.sortDirection, null, 0, true, null);
    });
  };

  const handleAddFilterCondition = () => {
    const defaultCol = filterableColumns[0] ?? '';
    if (!defaultCol) return;
    updateTabGridState(tab.id, (prev) => {
      const existing =
        prev.filterConditions.length > 0
          ? prev.filterConditions
          : prev.filterCol || prev.filterVal
            ? [createFilterCondition(prev.filterCol || defaultCol, prev.filterOp, prev.filterVal)]
            : [];
      return {
        ...prev,
        filterConditions: [...existing, createFilterCondition(defaultCol, '=', '')],
      };
    });
  };

  const staleHint = useMemo(() => {
    if (reconciledWarnings.length > 0) {
      return `检测到页面数据与暂存快照存在 ${reconciledWarnings.length} 处漂移，建议刷新后核对`;
    }
    if (lastLoadedAtMs != null && staleNowMs - lastLoadedAtMs > 180_000) {
      const mins = Math.floor((staleNowMs - lastLoadedAtMs) / 60_000);
      return `当前页数据已加载 ${mins} 分钟，可能已过期`;
    }
    return null;
  }, [lastLoadedAtMs, reconciledWarnings.length, staleNowMs]);

  const inspectedRow =
    selectedRowIndex !== null ? tab.result.rows[selectedRowIndex] ?? null : null;
  const inspectedRowPk = useMemo(
    () => (inspectedRow ? buildRowPkIdentity(inspectedRow, tab.result.columns, pkCols) : null),
    [inspectedRow, pkCols, tab.result.columns],
  );
  const inspectedStagedRow = inspectedRowPk ? stagedRows[inspectedRowPk.rowKey] : undefined;

  if (connectionState !== 'ready' && tab.result.rows.length === 0) {
    const label = connName || tab.connId;
    return (
      <div className="rv-grid-tab">
        <div className="rv-grid-empty">
          <IconDatabase size={26} />
          <span>
            {connectionState === 'connecting'
              ? `正在连接「${label}」...`
              : connectionState === 'degraded'
                ? `连接「${label}」当前不可用，请重试连接后查看表数据`
                : `连接「${label}」尚未打开，请手动打开连接后查看表数据`}
          </span>
          {onConnectConnection && (
            <div className="rv-grid-toolbar-group" style={{ marginTop: 6 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={connectionState === 'connecting'}
                onClick={onConnectConnection}
              >
                <IconPlay size={12} />
                <span>
                  {connectionState === 'connecting'
                    ? '连接中...'
                    : connectionState === 'degraded'
                      ? '重试连接'
                      : '打开连接'}
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const serverFilterActiveCount = useMemo(() => {
    if (!appliedWhereSql) return 0;
    if (filterConditions.length > 0) {
      const enabledCount = filterConditions.filter((c) => c.enabled).length;
      return enabledCount > 0 ? enabledCount : 1;
    }
    return 1;
  }, [appliedWhereSql, filterConditions]);

  const whereFilterPanel =
    filterableColumns.length > 0 ? (
      <form className="rv-where-bar rv-where-multi is-drawer" onSubmit={handleApplyWhere}>
        <div className="rv-where-top-row">
          <span className="rv-where-label mono">
            <IconFilter size={11} />
            <span>WHERE</span>
          </span>
          {filterConditions.length === 0 ? (
            <>
              <CustomSelect
                size="sm"
                className="mono"
                style={{ width: 132 }}
                ariaLabel="过滤字段"
                value={filterCol || filterableColumns[0] || ''}
                options={filterableColumns.map((c) => ({ value: c, label: c }))}
                onChange={(v) => updateTabGridState(tab.id, (prev) => ({ ...prev, filterCol: v }))}
              />
              <CustomSelect
                size="sm"
                className="mono"
                style={{ width: 102 }}
                ariaLabel="过滤运算符"
                value={filterOp}
                options={GRID_FILTER_OPERATORS.map((op) => ({ value: op, label: op }))}
                onChange={(v) =>
                  updateTabGridState(tab.id, (prev) => ({ ...prev, filterOp: v as GridFilterOp }))
                }
              />
              {filterOp !== 'IS NULL' && filterOp !== 'IS NOT NULL' && (
                <input
                  className="rv-input mono rv-where-val-input"
                  placeholder={filterOp === 'LIKE' ? '%keyword%' : '过滤值...'}
                  value={filterVal}
                  onChange={(e) =>
                    updateTabGridState(tab.id, (prev) => ({ ...prev, filterVal: e.target.value }))
                  }
                />
              )}
            </>
          ) : (
            <select
              className="rv-param-type-select mono"
              aria-label="多条件组合逻辑"
              value={filterCombinator}
              onChange={(e) =>
                updateTabGridState(tab.id, (prev) => ({
                  ...prev,
                  filterCombinator: e.target.value as FilterCombinator,
                }))
              }
            >
              <option value="AND">满足全部 (AND)</option>
              <option value="OR">满足任一 (OR)</option>
            </select>
          )}
          <button
            type="button"
            className="rv-grid-tb-btn"
            onClick={handleAddFilterCondition}
            title="添加多列过滤条件"
          >
            <IconPlus size={11} />
            <span>条件</span>
          </button>
          <button type="submit" className="rv-where-apply-btn" disabled={isLoading}>
            应用筛选
          </button>
          {(appliedWhereSql || filterConditions.length > 0) && (
            <button type="button" className="rv-grid-tb-btn" onClick={handleClearWhere}>
              清除
            </button>
          )}
          <button
            type="button"
            className="rv-icon-btn-xs rv-where-close-btn"
            onClick={() => setWhereOpen(false)}
            title="收起筛选栏"
            aria-label="收起筛选栏"
          >
            <IconX size={12} />
          </button>
        </div>

        {filterConditions.length > 0 && (
          <div className="rv-where-cond-list">
            {filterConditions.map((cond, idx) => (
              <div key={cond.id} className="rv-where-cond-row">
                <input
                  type="checkbox"
                  checked={cond.enabled}
                  onChange={(e) =>
                    updateTabGridState(tab.id, (prev) => ({
                      ...prev,
                      filterConditions: prev.filterConditions.map((c) =>
                        c.id === cond.id ? { ...c, enabled: e.target.checked } : c,
                      ),
                    }))
                  }
                />
                {idx > 0 && (
                  <span className="rv-muted mono" style={{ fontSize: 10.5, width: 26 }}>
                    {filterCombinator}
                  </span>
                )}
                <select
                  className="rv-param-type-select mono"
                  value={cond.column}
                  onChange={(e) =>
                    updateTabGridState(tab.id, (prev) => ({
                      ...prev,
                      filterConditions: prev.filterConditions.map((c) =>
                        c.id === cond.id ? { ...c, column: e.target.value } : c,
                      ),
                    }))
                  }
                >
                  {filterableColumns.map((col) => (
                    <option key={col} value={col}>
                      {col}
                    </option>
                  ))}
                </select>
                <select
                  className="rv-param-type-select mono"
                  value={cond.op}
                  onChange={(e) =>
                    updateTabGridState(tab.id, (prev) => ({
                      ...prev,
                      filterConditions: prev.filterConditions.map((c) =>
                        c.id === cond.id ? { ...c, op: e.target.value as GridFilterOperator } : c,
                      ),
                    }))
                  }
                >
                  {GRID_FILTER_OPERATORS.map((op) => (
                    <option key={op} value={op}>
                      {op}
                    </option>
                  ))}
                </select>
                {cond.op !== 'IS NULL' && cond.op !== 'IS NOT NULL' && (
                  <input
                    className="rv-input mono rv-where-val-input"
                    placeholder={cond.op === 'IN' ? 'val1, val2' : '条件值...'}
                    value={cond.value}
                    onChange={(e) =>
                      updateTabGridState(tab.id, (prev) => ({
                        ...prev,
                        filterConditions: prev.filterConditions.map((c) =>
                          c.id === cond.id ? { ...c, value: e.target.value } : c,
                        ),
                      }))
                    }
                  />
                )}
                <button
                  type="button"
                  className="rv-icon-btn-xs"
                  title="移除该条件"
                  onClick={() =>
                    updateTabGridState(tab.id, (prev) => ({
                      ...prev,
                      filterConditions: prev.filterConditions.filter((c) => c.id !== cond.id),
                    }))
                  }
                >
                  <IconX size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
      </form>
    ) : null;

  return (
    <div className="rv-grid-tab">
      {tab.result.lastError && (
        <div className="rv-error-banner mono">Error: {tab.result.lastError}</div>
      )}

      {gridState.verificationRequired && (
        <div className="rv-error-banner" role="alert">
          {gridState.verificationRequired} 请核对目标数据，放弃旧草稿并刷新表格后再编辑。
        </div>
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
            disabled={committing || !!gridState.verificationRequired}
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

      <div className="rv-grid-main-split">
        <DataGrid
          connId={tab.connId}
          generation={generation}
          ownerId={tab.id}
          tableSchema={tableMeta?.schema ?? null}
          tableName={tab.tableName}
          engine={engine}
          columns={tab.result.columns.length > 0 ? tab.result.columns : (tableMeta?.columns.map((c) => c.name) ?? [])}
          columnMeta={tableMeta?.columns}
          foreignKeys={tableMeta?.foreignKeys}
          pkCols={pkCols}
          rows={tab.result.rows}
          totalRows={tab.result.totalRows}
          exactTotalRows={exactTotalRows}
          pageIndex={pageIndex}
          staleHint={staleHint}
          pageState={effectivePageState}
          isLoading={isLoading}
          editable={!readOnly && !gridState.verificationRequired}
          stagedRowsByKey={stagedRows}
          insertedRows={insertedRows}
          selectedRowIndex={selectedRowIndex}
          inspectorOpen={inspectorOpen}
          hasServerFilter={filterableColumns.length > 0}
          serverFilterOpen={whereOpen}
          serverFilterActiveCount={serverFilterActiveCount}
          serverFilterSummary={appliedWhereSql}
          onToggleServerFilter={() => setWhereOpen((v) => !v)}
          onClearServerFilter={handleClearWhere}
          serverFilterPanel={whereFilterPanel}
          onToggleInspector={() => setInspectorOpen((o) => !o)}
          onSelectRow={(idx) => setSelectedRowIndex(idx)}
          onStageCellEdit={handleStageCellEdit}
          onToggleStageDelete={handleToggleStageDelete}
          onAddInsertRow={handleAddInsertRow}
          onUpdateInsertCell={handleUpdateInsertCell}
          onRemoveInsertRow={handleRemoveInsertRow}
          onCloneRow={handleCloneRow}
          onQuickFilterByValue={handleQuickFilterByValue}
          onFkJump={onFkJump}
          onJumpToPage={handleJumpToPage}
          onChangePageSize={handlePageSize}
          onSortChange={handleSort}
          onPrevPage={handlePrevPage}
          onNextPage={handleNextPage}
          onRefresh={handleRefresh}
          stagedChangeCount={stagedChangeCount}
          committing={committing}
          onCommitStaged={() => void handleCommitStaged()}
          onDiscardStaged={clearStaging}
        />

        {inspectorOpen && inspectedRow && selectedRowIndex !== null && (
          <RowInspector
            rowIndex={selectedRowIndex}
            columns={tab.result.columns}
            columnMeta={tableMeta?.columns}
            foreignKeys={tableMeta?.foreignKeys}
            row={inspectedRow}
            stagedRow={inspectedStagedRow}
            editable={!readOnly && !gridState.verificationRequired}
            onStageCellEdit={handleStageCellEdit}
            onFkJump={onFkJump}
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
            disabled={committing || !!gridState.verificationRequired}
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
  connName,
  schemaName,
  engine,
  isProd,
  readOnly = false,
  generation,
  tableMeta,
  schemaSnapshot,
  capability,
  onRequestUnlockProd,
  onSchemaChanged,
  onTableCreated,
  onAskAi,
}: {
  tab: TabView;
  connName?: string;
  schemaName?: string | null;
  engine: 'sqlite' | 'mysql' | 'postgres';
  isProd: boolean;
  readOnly?: boolean;
  generation: number;
  tableMeta?: SchemaTableDto;
  schemaSnapshot?: SchemaSnapshotDto | null;
  capability?: import('./store/security').CapabilityView;
  onRequestUnlockProd: () => void;
  onSchemaChanged: () => void;
  onTableCreated?: (tableName: string) => void;
  onAskAi?: (prompt: string) => void;
}) {
  const isCreateMode = tab.schemaMode === 'create';
  const [draftTableName, setDraftTableName] = useState(
    isCreateMode ? tab.tableName ?? '' : tab.tableName ?? tableMeta?.name ?? 'spike_records',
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

  const baselineIndexes = useMemo<IndexDraftDto[]>(() => {
    if (isCreateMode || !schemaSnapshot) return [];
    return (schemaSnapshot.indexes ?? [])
      .filter((i) => !i.isPrimary && i.tableName.toLowerCase() === tableName.toLowerCase())
      .map((i) => ({
        name: i.name,
        columns: i.columns,
        unique: i.unique,
        method: i.method ?? null,
        whereClause: null,
      }));
  }, [isCreateMode, schemaSnapshot, tableName]);

  const baselineForeignKeys = useMemo<ForeignKeyMetaDto[]>(() => {
    if (isCreateMode) return [];
    return tableMeta?.foreignKeys ?? [];
  }, [isCreateMode, tableMeta]);

  const initialColumns = useMemo<ColumnDraftDto[]>(() => {
    if (isCreateMode) {
      return [
        {
          name: '',
          dataType: '',
          nullable: true,
          isPrimaryKey: false,
          autoIncrement: false,
          defaultExpr: null,
          comment: null,
        },
      ];
    }
    return baselineColumns;
  }, [baselineColumns, isCreateMode]);

  const [columns, setColumns] = useState<ColumnDraftDto[]>(initialColumns);
  const [indexes, setIndexes] = useState<IndexDraftDto[]>(baselineIndexes);
  const [checks, setChecks] = useState<CheckConstraintDraftDto[]>([]);
  const [foreignKeys, setForeignKeys] = useState<ForeignKeyMetaDto[]>(baselineForeignKeys);
  const [tableOptions, setTableOptions] = useState<TableOptionsDraftDto>({});
  const [allowDestructiveDrop, setAllowDestructiveDrop] = useState(false);
  const [plan, setPlan] = useState<MigrationPlanDto | null>(null);
  const [failureRecovery, setFailureRecovery] = useState<DdlFailureRecoveryInfo | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const draftVersionRef = useRef(0);

  useEffect(() => {
    if (isCreateMode) return;
    draftVersionRef.current += 1;
    setColumns(baselineColumns);
    setIndexes(baselineIndexes);
    setForeignKeys(baselineForeignKeys);
    setPlan(null);
    setFailureRecovery(null);
  }, [baselineColumns, baselineForeignKeys, baselineIndexes, isCreateMode]);

  const invalidatePlan = () => {
    draftVersionRef.current += 1;
    setPlan(null);
    setFailureRecovery(null);
  };

  const handleChangeColumns = (nextCols: ColumnDraftDto[]) => {
    invalidatePlan();
    setColumns(nextCols);
  };

  const handleChangeTableName = (nextName: string) => {
    invalidatePlan();
    setDraftTableName(nextName);
  };

  const handleDryRun = async (overrideTableName?: string): Promise<MigrationPlanDto | null> => {
    const effectiveTableName = (overrideTableName ?? tableName).trim();
    if (!effectiveTableName) {
      toast.warn('请先输入新表名');
      return null;
    }
    const desiredCols = columns
      .filter((c) => c.name.trim().length > 0)
      .map((c) => ({
        ...c,
        name: c.name.trim(),
        dataType: c.dataType.trim() || (engine === 'sqlite' ? 'TEXT' : 'varchar(255)'),
      }));
    if (desiredCols.length === 0) {
      toast.warn('请至少填写一个有效字段');
      return null;
    }
    if (!isTauriRuntime) {
      toast.info(`已更新表「${effectiveTableName}」的实时 SQL 预览（桌面端连接后端后可直接执行建表）`);
      return null;
    }
    const reqDraftVersion = draftVersionRef.current;
    setStatusMsg(null);
    setFailureRecovery(null);
    try {
      const next = await planDdlMigration({
        connId: tab.connId,
        generation,
        dryRun: true,
        draft: {
          sourceEngine: engine,
          targetEngine: engine,
          table: {
            schema: isCreateMode ? (schemaName ?? null) : (tableMeta?.schema ?? null),
            name: effectiveTableName,
          },
          existingColumns: baselineColumns,
          desiredColumns: desiredCols,
          existingForeignKeys: baselineForeignKeys,
          desiredForeignKeys: foreignKeys,
          existingIndexes: baselineIndexes,
          desiredIndexes: indexes,
          existingChecks: [],
          desiredChecks: checks,
          tableOptions,
          allowDestructiveDrop,
        },
      });
      if (reqDraftVersion !== draftVersionRef.current) return null;
      setPlan(next);
      toast.info(`已生成${isCreateMode ? '建表' : '迁移'}计划 ${next.planId.slice(0, 8)}（${next.statements.length} 条语句）`);
      return next;
    } catch (err) {
      if (reqDraftVersion !== draftVersionRef.current) return null;
      const text = `Dry-Run 失败: ${formatIpcError(err)}`;
      setStatusMsg({ kind: 'err', text });
      toast.error(text);
      return null;
    }
  };

  const handleExecute = async (planId: string, confirmedTableName: string) => {
    setStatusMsg(null);
    setFailureRecovery(null);
    try {
      const res = await executeDdlMigration({
        planId,
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        dryRun: false,
        writeCapability: capability?.token ?? null,
        confirmedTableName: confirmedTableName.trim() || tableName,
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
      const notice = writeNotice(err);
      if (notice) {
        setPlan(null);
        setStatusMsg({ kind: 'err', text: notice.message });
        onSchemaChanged();
        return;
      }
      const recovery = extractDdlFailureRecovery(err);
      setFailureRecovery(recovery);
      if (!recovery.planRetained) {
        setPlan(null);
      }
      const text = `DDL 执行失败: ${formatIpcError(err)}`;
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
        connName={connName}
        schemaName={schemaName}
        engine={engine}
        generation={generation}
        isProd={isProd}
        readOnly={readOnly}
        mode={isCreateMode ? 'create' : 'alter'}
        initialSection={tab.schemaSection ?? 'columns'}
        tableName={isCreateMode ? draftTableName : tableName}
        onChangeTableName={isCreateMode ? handleChangeTableName : undefined}
        columns={columns}
        indexes={indexes}
        checks={checks}
        foreignKeys={foreignKeys}
        tableOptions={tableOptions}
        allowDestructiveDrop={allowDestructiveDrop}
        availableTables={schemaSnapshot?.tables ?? []}
        plan={plan}
        failureRecovery={failureRecovery}
        capability={capability}
        onChangeColumns={handleChangeColumns}
        onChangeIndexes={(next) => {
          invalidatePlan();
          setIndexes(next);
        }}
        onChangeChecks={(next) => {
          invalidatePlan();
          setChecks(next);
        }}
        onChangeForeignKeys={(next) => {
          invalidatePlan();
          setForeignKeys(next);
        }}
        onChangeTableOptions={(next) => {
          invalidatePlan();
          setTableOptions(next);
        }}
        onChangeAllowDestructiveDrop={(next) => {
          invalidatePlan();
          setAllowDestructiveDrop(next);
        }}
        onRunDryRun={(overrideName) => handleDryRun(overrideName)}
        onExecutePlan={(planId, confirmed) => void handleExecute(planId, confirmed)}
        onRequestUnlockProd={onRequestUnlockProd}
        onAskAi={onAskAi}
      />
    </div>
  );
}

const LEFT_SIDEBAR_STORAGE_KEY = 'rivet.leftSidebarWidth';
const RIGHT_SIDEBAR_STORAGE_KEY = 'rivet.rightSidebarWidth';
const LEFT_SIDEBAR_DEFAULT = 212;
const LEFT_SIDEBAR_MIN = 172;
const RIGHT_SIDEBAR_DEFAULT = 220;
const RIGHT_SIDEBAR_MIN = 192;
const SIDEBAR_MAX = 520;

function getResponsiveSidebarDefault(side: 'left' | 'right'): number {
  if (typeof window === 'undefined') {
    return side === 'left' ? LEFT_SIDEBAR_DEFAULT : RIGHT_SIDEBAR_DEFAULT;
  }
  const vw = window.innerWidth;
  if (side === 'left') {
    return Math.round(Math.max(200, Math.min(236, vw * 0.165)));
  }
  return Math.round(Math.max(208, Math.min(244, vw * 0.17)));
}

function clampSidebarWidth(width: number, min: number, fallback: number): number {
  if (!Number.isFinite(width)) return fallback;
  const maxByViewport =
    typeof window !== 'undefined'
      ? Math.max(min, Math.min(SIDEBAR_MAX, Math.floor(window.innerWidth * 0.45)))
      : SIDEBAR_MAX;
  return Math.max(min, Math.min(Math.round(width), maxByViewport));
}

function loadStoredSidebarWidth(key: string, min: number, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = Number(raw);
    return clampSidebarWidth(parsed, min, fallback);
  } catch {
    return fallback;
  }
}

function hasStoredSidebarWidth(key: string): boolean {
  try {
    return Boolean(window.localStorage.getItem(key));
  } catch {
    return false;
  }
}

function App() {
  const [dataset, setDataset] = useState<DatasetInfo | null>(null);
  const [railPanel, setRailPanel] = useState<'explorer' | 'saved' | 'history'>('explorer');
  const [leftSidebarWidth, setLeftSidebarWidth] = useState<number>(() =>
    loadStoredSidebarWidth(LEFT_SIDEBAR_STORAGE_KEY, LEFT_SIDEBAR_MIN, getResponsiveSidebarDefault('left')),
  );
  const [rightSidebarWidth, setRightSidebarWidth] = useState<number>(() =>
    loadStoredSidebarWidth(RIGHT_SIDEBAR_STORAGE_KEY, RIGHT_SIDEBAR_MIN, getResponsiveSidebarDefault('right')),
  );
  const [resizingPane, setResizingPane] = useState<'left' | 'right' | null>(null);
  const [savedQueries, setSavedQueries] = useState<SavedQueryDto[]>([]);
  const [treeSearch, setTreeSearch] = useState('');
  const [collapsedConns, setCollapsedConns] = useState<Record<string, boolean>>({});
  const [dirtyTabs, setDirtyTabs] = useState<Record<string, number>>({});
  const appSettings = useSettingsStore((s) => s.settings);
  const theme = useSettingsStore((s) => s.effectiveTheme);
  const updateResult = useSettingsStore((s) => s.updateResult);
  const loadAppSettings = useSettingsStore((s) => s.loadSettings);
  const updateAppSettings = useSettingsStore((s) => s.updateSettings);
  const syncSystemTheme = useSettingsStore((s) => s.syncSystemTheme);
  const checkAppUpdates = useSettingsStore((s) => s.checkUpdates);
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsSectionId>('updates');
  const [rightInspectorOpen, setRightInspectorOpen] = useState(true);
  const [rightInspectorTab, setRightInspectorTab] = useState<RightInspectorTab>('info');
  const [aiTurnsByConnId, setAiTurnsByConnId] = useState<Record<string, AiChatTurn[]>>({});
  const [aiExternalPrompt, setAiExternalPrompt] = useState<{
    id: number;
    prompt: string;
    attachSql?: boolean;
    attachError?: boolean;
  } | null>(null);
  const aiPromptSeqRef = useRef(0);
  const [objectsViewActive, setObjectsViewActive] = useState(false);
  const [objectsCategory, setObjectsCategory] = useState<ObjectsCategory>('tables');
  const [objectsSelectedTable, setObjectsSelectedTable] = useState<string | null>(null);
  const [objectsActiveSchema, setObjectsActiveSchema] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const [opsInitialSubView, setOpsInitialSubView] = useState<OpsSubView>('backup');
  const [explorerOnlyFavorites, setExplorerOnlyFavorites] = useState(false);
  const [executeSignal, setExecuteSignal] = useState(0);
  const [commitSignal, setCommitSignal] = useState(0);
  const [schemasByConnId, setSchemasByConnId] = useState<Record<string, SchemaSnapshotDto>>({});
  const [schemaErrorsByConnId, setSchemaErrorsByConnId] = useState<Record<string, string>>({});

  const [explorerConnId, setExplorerConnId] = useState<string | null>(null);
  const activeTab = useWorkspaceStore(selectActiveTab);
  const tabActiveConn = useWorkspaceStore(selectActiveTabConnection);
  const tabActiveGen = useWorkspaceStore(selectActiveTabGeneration);
  const activeTask = useWorkspaceStore(selectActiveTabTask);
  const tabs = useWorkspaceStore((s) => s.tabs.tabs);
  const connectionsById = useWorkspaceStore((s) => s.connections.byId);
  const generationById = useWorkspaceStore((s) => s.connections.generationById);

  const resolvedExplorerConn = useMemo(() => {
    if (explorerConnId && connectionsById[explorerConnId]) {
      return connectionsById[explorerConnId];
    }
    if (tabActiveConn) return tabActiveConn;
    const all = Object.values(connectionsById);
    return (
      all.find((c) => (c.state ?? (isTauriRuntime ? 'closed' : 'ready')) === 'ready') ??
      all[0] ??
      null
    );
  }, [connectionsById, explorerConnId, tabActiveConn]);

  const activeConn = !objectsViewActive && tabActiveConn ? tabActiveConn : resolvedExplorerConn;
  const activeGen = activeConn
    ? (generationById[activeConn.id] ?? tabActiveGen)
    : tabActiveGen;

  useEffect(() => {
    if (tabActiveConn?.id) {
      setExplorerConnId(tabActiveConn.id);
    }
  }, [tabActiveConn?.id]);

  useEffect(() => {
    if (activeTab?.id) {
      setObjectsViewActive(false);
    }
  }, [activeTab?.id]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [moreMenuOpen]);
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
  const [connSortMode, setConnSortMode] = useState<ConnectionSortMode>('manual');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [statusConnPopoverOpen, setStatusConnPopoverOpen] = useState(false);
  const statusConnWrapRef = useRef<HTMLDivElement | null>(null);
  const statusConnBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!statusConnPopoverOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (
        statusConnWrapRef.current &&
        !statusConnWrapRef.current.contains(e.target as Node)
      ) {
        setStatusConnPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setStatusConnPopoverOpen(false);
        statusConnBtnRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [statusConnPopoverOpen]);
  const [collapsedSchemas, setCollapsedSchemas] = useState<Record<string, boolean>>({});
  const [openedSchemas, setOpenedSchemas] = useState<Record<string, boolean>>({});
  const [expandedCats, setExpandedCats] = useState<Record<string, boolean>>({});
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [expandedTableSubs, setExpandedTableSubs] = useState<Record<string, boolean>>({});
  const [selectedTreeNodeKey, setSelectedTreeNodeKey] = useState<string | null>(null);
  const [loadingCatByKey, setLoadingCatByKey] = useState<Record<string, boolean>>({});
  const [reconnectingByConnId, setReconnectingByConnId] = useState<Record<string, boolean>>({});
  const [dropObjectModal, setDropObjectModal] = useState<{
    conn: ConnectionView;
    generation: number;
    kind: SchemaObjectKindDto;
    schema?: string | null;
    name: string;
    tableName?: string | null;
    isMaterialized?: boolean;
  } | null>(null);
  const [dropObjectInput, setDropObjectInput] = useState('');
  const [dropObjectRunning, setDropObjectRunning] = useState(false);
  const [switchCatalogTarget, setSwitchCatalogTarget] = useState<{
    conn: ConnectionView;
    generation: number;
    catalog: CatalogDiscoveryResponseDto;
    selectedDb: string;
    selectedSchema: string;
    saving: boolean;
  } | null>(null);
  const [connectionModalSpec, setConnectionModalSpec] = useState<{
    mode: 'create' | 'edit' | 'duplicate';
    conn?: ConnectionView;
    generation?: number;
  }>({ mode: 'create' });
  const [deleteConnTarget, setDeleteConnTarget] = useState<ConnectionView | null>(null);
  const [tableActionModal, setTableActionModal] = useState<{
    kind: 'rename' | 'clear' | 'truncate' | 'drop';
    conn: import('./store/connection').ConnectionView;
    generation: number;
    table: SchemaTableDto;
  } | null>(null);
  const [tableActionInput, setTableActionInput] = useState('');
  const [tableActionRunning, setTableActionRunning] = useState(false);

  // Navicat 1:1 sidebar enhancements: connection colors, custom object groups, clipboard, prompt & data dictionary modals
  const [connColorsById, setConnColorsById] = useState<Record<string, string>>(() => {
    try {
      const raw = window.localStorage.getItem('rivet.connColors.v1');
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  });
  const [objectGroupsByScope, setObjectGroupsByScope] = useState<
    Record<string, { groups: string[]; assignments: Record<string, string> }>
  >(() => {
    try {
      const raw = window.localStorage.getItem('rivet.objectGroups.v1');
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object'
        ? (parsed as Record<string, { groups: string[]; assignments: Record<string, string> }>)
        : {};
    } catch {
      return {};
    }
  });
  const [copiedSidebarObj, setCopiedSidebarObj] = useState<{
    kind: 'table' | 'view' | 'routine' | 'query';
    connId: string;
    engine: import('./store/connection').EngineKind;
    schema: string;
    name: string;
    sqlText?: string;
  } | null>(null);
  const [sidebarPromptModal, setSidebarPromptModal] = useState<{
    kind:
      | 'create-db'
      | 'edit-db'
      | 'drop-db'
      | 'new-conn-group'
      | 'new-obj-group'
      | 'rename-col'
      | 'drop-col'
      | 'rename-index'
      | 'drop-fk'
      | 'rename-fk'
      | 'rename-query';
    title: string;
    conn: ConnectionView;
    generation: number;
    schema?: string;
    tableName?: string;
    targetName?: string;
    scopeKey?: string;
    savedQuery?: SavedQueryDto;
    danger?: boolean;
  } | null>(null);
  const [sidebarPromptValue, setSidebarPromptValue] = useState('');
  const [sidebarPromptExtra1, setSidebarPromptExtra1] = useState('utf8mb4');
  const [sidebarPromptExtra2, setSidebarPromptExtra2] = useState('utf8mb4_0900_ai_ci');
  const [sidebarPromptBusy, setSidebarPromptBusy] = useState(false);
  const [dataDictModal, setDataDictModal] = useState<{
    title: string;
    markdown: string;
    filename: string;
  } | null>(null);
  const sqlFileInputRef = useRef<HTMLInputElement | null>(null);
  const sqlFileTargetConnIdRef = useRef<string | null>(null);
  const [savedQuerySearch, setSavedQuerySearch] = useState('');
  const [collapsedSavedFolders, setCollapsedSavedFolders] = useState<Record<string, boolean>>({});
  const [editingSavedFolder, setEditingSavedFolder] = useState<{
    query: SavedQueryDto;
    folderInput: string;
  } | null>(null);
  const tabbarRef = useRef<HTMLDivElement | null>(null);
  const tabListPopoverRef = useRef<HTMLDivElement | null>(null);
  const [tabListOpen, setTabListOpen] = useState(false);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dragOverTab, setDragOverTab] = useState<{
    id: string;
    edge: 'before' | 'after';
  } | null>(null);
  const tabsHydratedRef = useRef<boolean>(!isTauriRuntime);
  const snapshotFailed = useRef(false);
  const transferTaskId = useRef('');
  const transferSessionIdRef = useRef(0);
  const transferStageSeqRef = useRef(0);
  const exportTargetSeqRef = useRef(0);

  const registerConnection = useWorkspaceStore((s) => s.registerConnection);
  const removeConnection = useWorkspaceStore((s) => s.removeConnection);
  const bumpConnectionGeneration = useWorkspaceStore((s) => s.bumpConnectionGeneration);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const restoreTabs = useWorkspaceStore((s) => s.restoreTabs);
  const selectConnection = useWorkspaceStore((s) => s.selectConnection);
  const setActiveTab = useWorkspaceStore((s) => s.setActiveTab);
  const setTabConnection = useWorkspaceStore((s) => s.setTabConnection);
  const updateTabSql = useWorkspaceStore((s) => s.updateTabSql);
  const setTabSavedQuery = useWorkspaceStore((s) => s.setTabSavedQuery);
  const updateTabGridState = useWorkspaceStore((s) => s.updateTabGridState);
  const closeTab = useWorkspaceStore((s) => s.closeTab);
  const closeTabs = useWorkspaceStore((s) => s.closeTabs);
  const reorderTab = useWorkspaceStore((s) => s.reorderTab);

  const startSidebarResize = useCallback(
    (side: 'left' | 'right', e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = side === 'left' ? leftSidebarWidth : rightSidebarWidth;
      const minWidth = side === 'left' ? LEFT_SIDEBAR_MIN : RIGHT_SIDEBAR_MIN;
      const defaultWidth = side === 'left' ? LEFT_SIDEBAR_DEFAULT : RIGHT_SIDEBAR_DEFAULT;
      const storageKey = side === 'left' ? LEFT_SIDEBAR_STORAGE_KEY : RIGHT_SIDEBAR_STORAGE_KEY;
      let latestWidth = startWidth;

      setResizingPane(side);
      document.body.classList.add('rv-resizing-col');

      const onMouseMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        const rawNext = side === 'left' ? startWidth + delta : startWidth - delta;
        latestWidth = clampSidebarWidth(rawNext, minWidth, defaultWidth);
        if (side === 'left') {
          setLeftSidebarWidth(latestWidth);
        } else {
          setRightSidebarWidth(latestWidth);
        }
      };

      const onMouseUp = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        document.body.classList.remove('rv-resizing-col');
        setResizingPane(null);
        try {
          window.localStorage.setItem(storageKey, String(latestWidth));
        } catch {
          // Ignore restricted storage environments
        }
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [leftSidebarWidth, rightSidebarWidth],
  );

  const resetSidebarWidth = useCallback((side: 'left' | 'right') => {
    const next = getResponsiveSidebarDefault(side);
    const key = side === 'left' ? LEFT_SIDEBAR_STORAGE_KEY : RIGHT_SIDEBAR_STORAGE_KEY;
    if (side === 'left') {
      setLeftSidebarWidth(next);
    } else {
      setRightSidebarWidth(next);
    }
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore restricted storage environments
    }
  }, []);

  useEffect(() => {
    const onResize = () => {
      const leftDef = getResponsiveSidebarDefault('left');
      const rightDef = getResponsiveSidebarDefault('right');
      setLeftSidebarWidth((w) =>
        hasStoredSidebarWidth(LEFT_SIDEBAR_STORAGE_KEY)
          ? clampSidebarWidth(w, LEFT_SIDEBAR_MIN, leftDef)
          : leftDef,
      );
      setRightSidebarWidth((w) =>
        hasStoredSidebarWidth(RIGHT_SIDEBAR_STORAGE_KEY)
          ? clampSidebarWidth(w, RIGHT_SIDEBAR_MIN, rightDef)
          : rightDef,
      );
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!tabListOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        tabListPopoverRef.current &&
        !tabListPopoverRef.current.contains(e.target as Node)
      ) {
        setTabListOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTabListOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [tabListOpen]);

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
      if (targetTab?.kind === 'sql' && isTauriRuntime) {
        const gen = useWorkspaceStore.getState().connections.generationById[targetTab.connId] ?? 1;
        void rollbackSqlTx({ connId: targetTab.connId, generation: gen, ownerId: targetTab.id }).catch(
          () => {},
        );
      }
      void closeTab(tabId);
    },
    [closeTab, setActiveTab],
  );

  const requestBatchCloseTabs = useCallback(
    async (targetTabId: string, scope: BatchCloseTabScope) => {
      const state = useWorkspaceStore.getState();
      const candidateIds = resolveBatchCloseTabIds(state.tabs.tabs, targetTabId, scope);
      if (candidateIds.length === 0) return;

      const candidateSet = new Set(candidateIds);
      const closableTabs: TabView[] = [];
      const dirtySkipped: TabView[] = [];

      for (const tab of state.tabs.tabs) {
        if (!candidateSet.has(tab.id)) continue;
        const stagedCount = countStagedChanges(
          tab.gridState?.stagedRows ?? {},
          tab.gridState?.insertedRows ?? [],
        ).total;
        if (stagedCount > 0) {
          dirtySkipped.push(tab);
        } else {
          closableTabs.push(tab);
        }
      }

      if (closableTabs.length > 0) {
        if (isTauriRuntime) {
          for (const tab of closableTabs) {
            if (tab.kind === 'sql') {
              const gen = state.connections.generationById[tab.connId] ?? 1;
              void rollbackSqlTx({ connId: tab.connId, generation: gen, ownerId: tab.id }).catch(
                () => {},
              );
            }
          }
        }
        const closableIds = closableTabs.map((t) => t.id);
        await closeTabs(closableIds, scope === 'all' ? undefined : targetTabId);
        setDirtyTabs((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const id of closableIds) {
            if (id in next) {
              delete next[id];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }

      if (dirtySkipped.length > 0) {
        if (closableTabs.length > 0) {
          toast.warn(
            `已关闭 ${closableTabs.length} 个标签页，保留了 ${dirtySkipped.length} 个含未提交变更的标签页`,
          );
        } else if (dirtySkipped.length === 1) {
          toast.warn(`标签「${dirtySkipped[0]!.title}」存在未提交变更，已跳过关闭`);
        } else {
          toast.warn(`已保留 ${dirtySkipped.length} 个含未提交变更的标签页，未关闭任何标签页`);
        }
      }
    },
    [closeTabs],
  );
  const openModal = useWorkspaceStore((s) => s.openModal);
  const toggleCommandPalette = useWorkspaceStore((s) => s.toggleCommandPalette);
  const closeTopModal = useWorkspaceStore((s) => s.closeTopModal);
  const setAiEnabled = useWorkspaceStore((s) => s.setAiEnabled);
  const revokeConnectionCapability = useWorkspaceStore((s) => s.revokeConnectionCapability);
  const setSecurityNotice = useWorkspaceStore((s) => s.setSecurityNotice);

  const openSettingsModal = useCallback(
    (section: SettingsSectionId = 'updates') => {
      setSettingsInitialSection(section);
      openModal('settings');
    },
    [openModal],
  );

  const handleToggleQuickTheme = useCallback(() => {
    const nextTheme = theme === 'dark' ? 'light' : 'dark';
    void updateAppSettings({ theme: nextTheme }).catch((err) => {
      toast.error(`切换主题失败: ${formatIpcError(err)}`);
    });
  }, [theme, updateAppSettings]);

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

  // Sync system prefers-color-scheme changes when theme preference is 'system'
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => syncSystemTheme();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [syncSystemTheme]);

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
        setSchemasByConnId((prev) => {
          const cur = prev[connId];
          if (cur && cur.generation > snap.generation) return prev;
          return { ...prev, [connId]: snap };
        });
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

  const handleRefreshAllConnections = useCallback(async () => {
    if (isTauriRuntime) {
      try {
        const list = await listConnections();
        const readyTasks: Promise<unknown>[] = [];
        for (const item of list) {
          const view = connectionSummaryToView(item);
          registerConnection(view, item.generation);
          if (item.state === 'ready') {
            readyTasks.push(refreshSchemaForConn(item.connId, item.generation, true));
          } else if (item.lastError) {
            setSchemaErrorsByConnId((prev) => ({
              ...prev,
              [item.connId]: item.lastError!.summary,
            }));
          }
        }
        await Promise.allSettled(readyTasks);
        toast.success(`已刷新 ${list.length} 个连接及其元数据`);
      } catch (err) {
        toast.error(`刷新连接列表失败: ${formatIpcError(err)}`);
      }
      return;
    }

    const state = useWorkspaceStore.getState();
    const conns = Object.values(state.connections.byId);
    await Promise.allSettled(
      conns.map((c) =>
        refreshSchemaForConn(c.id, state.connections.generationById[c.id] ?? 1, true),
      ),
    );
    toast.success('已刷新连接列表');
  }, [refreshSchemaForConn, registerConnection]);

  const handleDisconnectAllConnections = useCallback(async () => {
    const state = useWorkspaceStore.getState();
    const targets = Object.values(state.connections.byId).filter(
      (c) => (c.state ?? (isTauriRuntime ? 'closed' : 'ready')) === 'ready',
    );
    if (targets.length === 0) return;

    let closedCount = 0;
    let failedCount = 0;
    const closedIds: string[] = [];
    await Promise.all(
      targets.map(async (conn) => {
        const connGen = state.connections.generationById[conn.id] ?? 1;
        try {
          if (isTauriRuntime) {
            await closeConnection({ connId: conn.id, generation: connGen });
          }
          revokeConnectionCapability(conn.id, '连接已关闭');
          registerConnection({ ...conn, state: 'closed', lastError: null }, connGen + 1);
          closedIds.push(conn.id);
          closedCount += 1;
        } catch {
          failedCount += 1;
        }
      }),
    );

    if (closedIds.length > 0) {
      setSchemasByConnId((prev) => {
        const next = { ...prev };
        for (const id of closedIds) delete next[id];
        return next;
      });
      setCollapsedConns((prev) => {
        const next = { ...prev };
        for (const id of closedIds) next[id] = true;
        return next;
      });
    }

    if (failedCount > 0) {
      toast.warn(`已断开 ${closedCount} 个连接，${failedCount} 个连接断开失败`);
    } else {
      toast.info(`已断开 ${closedCount} 个连接`);
    }
  }, [registerConnection, revokeConnectionCapability]);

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
      void loadAppSettings();
      setSchemasByConnId({ 'sqlite-default': BROWSER_PREVIEW_SCHEMA });
      setSecurityNotice('浏览器 UI 预览模式（完整数据库能力请通过 Tauri 桌面端启动）');
      return;
    }

    let autoCheckTimer: number | null = null;
    const settingsPromise = loadAppSettings().then((loaded) => {
      if (loaded.updateAutoCheck) {
        autoCheckTimer = window.setTimeout(() => {
          void checkAppUpdates({ silent: true }).then((res) => {
            if (res?.status === 'updateAvailable' && res.latestVersion) {
              if (res.forceUpdate) {
                toast.warn(`发现强制更新 v${res.latestVersion}，请在「设置 → 更新与关于」升级`);
              } else {
                toast.info(`发现 Rivet 新版本 v${res.latestVersion}，可在设置中查看更新日志`);
              }
            }
          });
        }, 2200);
      }
      return loaded;
    });

    void getAiConfig()
      .then((cfg) => setAiEnabled(cfg.enabled))
      .catch(() => {});

    void refreshSavedQueries();
    getSpikeDatasetInfo()
      .then(setDataset)
      .catch((err) => {
        setSchemaErrorsByConnId((prev) => ({
          ...prev,
          'sqlite-default': formatIpcError(err),
        }));
      });
    Promise.all([listConnections(), settingsPromise])
      .then(([list, loadedSettings]) => {
        const knownIds = new Set<string>(['sqlite-default']);
        const initialCollapsed: Record<string, boolean> = {};
        for (const item of list) {
          knownIds.add(item.connId);
          const view = connectionSummaryToView(item);
          registerConnection(view, item.generation);
          if (item.state === 'ready') {
            void refreshSchemaForConn(item.connId, item.generation, true);
          } else {
            initialCollapsed[item.connId] = true;
            if (item.lastError) {
              setSchemaErrorsByConnId((prev) => ({
                ...prev,
                [item.connId]: item.lastError!.summary,
              }));
            }
          }
        }
        setCollapsedConns((prev) => ({ ...initialCollapsed, ...prev }));
        // P1: Restore persisted non-sensitive workspace tabs once connections are hydrated
        // Replace initial placeholder tabs (deduplicating any legacy accumulated duplicates)
        if (loadedSettings.restoreTabsOnStartup) {
          try {
            const restored = parsePersistedWorkspaceSnapshot(
              window.localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY),
              knownIds,
            );
            if (restored && restored.tabs.length > 0) {
              restoreTabs(restored.tabs, restored.activeIndex);
            }
          } catch {
            // Ignore restricted storage environments
          }
        }
      })
      .catch((err) => {
        setSchemaErrorsByConnId((prev) => ({
          ...prev,
          'sqlite-default': formatIpcError(err),
        }));
      })
      .finally(() => {
        tabsHydratedRef.current = true;
      });
    return () => {
      if (autoCheckTimer !== null) {
        window.clearTimeout(autoCheckTimer);
      }
    };
  }, [
    checkAppUpdates,
    loadAppSettings,
    refreshSchemaForConn,
    registerConnection,
    restoreTabs,
    setAiEnabled,
    setSecurityNotice,
  ]);

  // P1: Persist lightweight, secret-free tab list whenever tabs or active tab change
  useEffect(() => {
    if (!tabsHydratedRef.current) return;
    try {
      const snap = buildPersistedWorkspaceSnapshot(tabs, activeTab?.id ?? null);
      window.localStorage.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(snap));
      snapshotFailed.current = false;
    } catch {
      // Never restore stale SQL after a failed save.
      try { window.localStorage.removeItem(WORKSPACE_TABS_STORAGE_KEY); } catch { /* unavailable */ }
      if (!snapshotFailed.current) toast.warn('无法完整保存标签页，请在退出前将 SQL 另存为查询。');
      snapshotFailed.current = true;
    }
  }, [activeTab?.id, tabs]);

  // Global shortcut dispatcher strictly routed through ShortcutScope resolver
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('dialog.rv-row-confirm[open]')) return;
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
      } else if (action === 'OPEN_SETTINGS') {
        if (modalStack[modalStack.length - 1] === 'settings') {
          closeTopModal();
        } else {
          openSettingsModal('appearance');
        }
      } else if (action === 'OPEN_INLINE_AI') {
        setRightInspectorTab('ai');
        setRightInspectorOpen(true);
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
        if (activeTab?.kind === 'grid' || activeTab?.kind === 'sql') {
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
    openModal,
    openSettingsModal,
    openTab,
    pendingCloseTabId,
    requestCloseTab,
    toggleCommandPalette,
  ]);

  const showCommandPalette = modalStack[modalStack.length - 1] === 'commandPalette';
  const showUnlockModal = modalStack[modalStack.length - 1] === 'unlockProd';
  const showConnectionModal = modalStack[modalStack.length - 1] === 'connection';
  const showTransferModal = modalStack[modalStack.length - 1] === 'export';
  const showSettingsModal = modalStack[modalStack.length - 1] === 'settings';

  const openDockedAiAssistant = useCallback(
    (prompt?: string, opts?: { toggleIfAlreadyOpen?: boolean }) => {
      if (
        opts?.toggleIfAlreadyOpen &&
        !prompt &&
        rightInspectorOpen &&
        rightInspectorTab === 'ai'
      ) {
        setRightInspectorOpen(false);
        return;
      }
      setRightInspectorTab('ai');
      setRightInspectorOpen(true);
      if (prompt && prompt.trim()) {
        aiPromptSeqRef.current += 1;
        const looksLikeErrorFix = /报错|错误|修复|error/i.test(prompt);
        setAiExternalPrompt({
          id: aiPromptSeqRef.current,
          prompt: prompt.trim(),
          attachSql: activeTab?.kind === 'sql' && Boolean(activeTab.sqlText.trim()),
          attachError:
            looksLikeErrorFix ||
            (activeTab?.kind === 'sql' && Boolean(activeTab.result.lastError)),
        });
      }
    },
    [activeTab, rightInspectorOpen, rightInspectorTab],
  );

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

  const activeConnState: ConnectionState = activeConn
    ? activeConn.state ?? (isTauriRuntime ? 'closed' : 'ready')
    : 'closed';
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
    (conn: ConnectionView) => {
      setConnectionModalSpec({ mode: 'duplicate', conn });
      openModal('connection');
    },
    [openModal],
  );

  const existingGroups = useMemo(
    () =>
      Array.from(
        new Set(
          Object.values(connectionsById)
            .map((c) => c.groupName?.trim())
            .filter((g): g is string => Boolean(g)),
        ),
      ).sort(),
    [connectionsById],
  );

  const handleToggleFavorite = useCallback(
    async (conn: ConnectionView) => {
      const nextFav = !conn.favorite;
      try {
        const updated = await updateConnectionMeta({
          connId: conn.id,
          groupName: conn.groupName ?? null,
          favorite: nextFav,
          sortOrder: conn.sortOrder ?? 0,
        });
        registerConnection(connectionSummaryToView(updated), updated.generation);
        toast.success(nextFav ? `已收藏「${conn.name}」` : `已取消收藏「${conn.name}」`);
      } catch (err) {
        toast.error(`更新收藏状态失败: ${formatIpcError(err)}`);
      }
    },
    [registerConnection],
  );

  const handleMoveConnection = useCallback(
    async (conn: ConnectionView, direction: -1 | 1) => {
      const list = Object.values(connectionsById).sort(
        (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name),
      );
      const idx = list.findIndex((c) => c.id === conn.id);
      const targetIdx = idx + direction;
      if (idx < 0 || targetIdx < 0 || targetIdx >= list.length) return;
      const reordered = [...list];
      const [moved] = reordered.splice(idx, 1);
      reordered.splice(targetIdx, 0, moved!);
      try {
        const updated = await reorderConnections({ orderedIds: reordered.map((c) => c.id) });
        for (const item of updated) {
          registerConnection(connectionSummaryToView(item), item.generation);
        }
        setConnSortMode('manual');
      } catch (err) {
        toast.error(`保存排序失败: ${formatIpcError(err)}`);
      }
    },
    [connectionsById, registerConnection],
  );

  const handleQuickDuplicate = useCallback(
    async (conn: ConnectionView) => {
      try {
        const created = await duplicateConnection({ connId: conn.id });
        const view = connectionSummaryToView(created);
        registerConnection(view, created.generation);
        toast.success(`已复制连接「${view.name}」（凭证已独立克隆至 Keyring）`);
        void refreshSchemaForConn(view.id, created.generation, true);
      } catch (err) {
        toast.error(`复制连接失败: ${formatIpcError(err)}`);
      }
    },
    [refreshSchemaForConn, registerConnection],
  );

  const handleReconnectRef = useRef<((conn: ConnectionView) => Promise<void>) | null>(null);

  const handleReconnect = useCallback(
    async (conn: ConnectionView) => {
      if (reconnectingByConnId[conn.id]) return;
      const wasClosed = (conn.state ?? (isTauriRuntime ? 'closed' : 'ready')) === 'closed';
      setReconnectingByConnId((prev) => ({ ...prev, [conn.id]: true }));
      try {
        const updated = await reconnectConnection({ connId: conn.id });
        if (updated.generation > (generationById[conn.id] ?? 1)) {
          await bumpConnectionGeneration(conn.id, 'connection reconnected');
        }
        const view = connectionSummaryToView(updated);
        registerConnection(view, updated.generation);
        setSchemaErrorsByConnId((prev) => {
          if (!(view.id in prev)) return prev;
          const next = { ...prev };
          delete next[view.id];
          return next;
        });
        setCollapsedConns((prev) => ({ ...prev, [conn.id]: false }));
        toast.success(
          wasClosed
            ? `已连接「${view.name}」`
            : `已恢复连接「${view.name}」(Gen #${updated.generation})`,
        );
        void refreshSchemaForConn(view.id, updated.generation, true);
      } catch (err) {
        const failure = formatConnectionFailureToast({ conn, wasClosed, err });
        const currentGen = generationById[conn.id] ?? 1;
        const failedConn: ConnectionView = {
          ...conn,
          state: 'degraded',
          lastError: failure.diagnostic,
        };
        registerConnection(failedConn, currentGen);
        setSchemaErrorsByConnId((prev) => ({ ...prev, [conn.id]: failure.description }));
        setCollapsedConns((prev) => ({ ...prev, [conn.id]: false }));
        // Refresh connection list so lastError diagnostic stays synchronized
        void listConnections().then((list) => {
          for (const item of list) {
            registerConnection(connectionSummaryToView(item), item.generation);
          }
        });
        toast.error({
          title: failure.title,
          badge: failure.badge,
          description: failure.description,
          copyText: failure.copyText,
          actions: [
            {
              label: '重试',
              primary: true,
              onClick: () => void handleReconnectRef.current?.(failedConn),
            },
            {
              label: '编辑连接',
              onClick: () => openEditConnectionModal(failedConn, currentGen),
            },
          ],
        });
      } finally {
        setReconnectingByConnId((prev) => ({ ...prev, [conn.id]: false }));
      }
    },
    [
      bumpConnectionGeneration,
      generationById,
      openEditConnectionModal,
      reconnectingByConnId,
      refreshSchemaForConn,
      registerConnection,
    ],
  );

  handleReconnectRef.current = handleReconnect;

  const handleSelectMysqlDatabase = useCallback(
    async (conn: ConnectionView, connGen: number, targetDb: string): Promise<boolean> => {
      const nextDb = targetDb.trim();
      if (!nextDb || conn.engine !== 'mysql') return false;
      try {
        const updated = await updateConnection({
          connId: conn.id,
          generation: connGen,
          name: conn.name,
          engine: conn.engine,
          environment: conn.environment,
          groupName: conn.groupName ?? null,
          favorite: Boolean(conn.favorite),
          sortOrder: conn.sortOrder,
          host: conn.host ?? null,
          port: conn.port ?? null,
          database: nextDb,
          defaultSchema: conn.defaultSchema ?? null,
          username: conn.username ?? null,
          readOnly: conn.readOnly,
          useTls: Boolean(conn.useTls || conn.tls?.enabled),
          tls: conn.tls ?? null,
          ssh: conn.ssh ?? null,
          proxy: conn.proxy ?? null,
        });
        if (updated.generation > connGen) {
          await bumpConnectionGeneration(conn.id, 'selected MySQL database from explorer');
        }
        const view = connectionSummaryToView(updated);
        registerConnection(view, updated.generation);
        setCollapsedSchemas((prev) =>
          collapseOtherSchemasForConnection(prev, view.id, view.database),
        );
        toast.success(`已切换「${view.name}」当前数据库为 ${view.database}`);
        void refreshSchemaForConn(view.id, updated.generation, true);
        return true;
      } catch (err) {
        toast.error(`切换数据库失败: ${formatIpcError(err)}`);
        return false;
      }
    },
    [bumpConnectionGeneration, refreshSchemaForConn, registerConnection],
  );

  const handleOpenSwitchCatalog = useCallback(async (conn: ConnectionView, connGen: number) => {
    try {
      const catalog = await discoverConnectionCatalog({ connId: conn.id, generation: connGen });
      setSwitchCatalogTarget({
        conn,
        generation: connGen,
        catalog,
        selectedDb: catalog.currentDatabase ?? conn.database,
        selectedSchema: catalog.currentSchema ?? conn.defaultSchema ?? '',
        saving: false,
      });
    } catch (err) {
      toast.error(`获取数据库 / Schema 失败: ${formatIpcError(err)}`);
    }
  }, []);

  const handleConfirmSwitchCatalog = useCallback(async () => {
    if (!switchCatalogTarget || switchCatalogTarget.saving) return;
    const { conn, generation, selectedDb, selectedSchema } = switchCatalogTarget;
    setSwitchCatalogTarget((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      const updated = await updateConnection({
        connId: conn.id,
        generation,
        name: conn.name,
        engine: conn.engine,
        environment: conn.environment,
        groupName: conn.groupName ?? null,
        favorite: Boolean(conn.favorite),
        host: conn.host ?? null,
        port: conn.port ?? null,
        database: selectedDb.trim() || conn.database,
        defaultSchema: selectedSchema.trim() || null,
        username: conn.username ?? null,
        readOnly: conn.readOnly,
        useTls: Boolean(conn.useTls || conn.tls?.enabled),
        tls: conn.tls ?? null,
        ssh: conn.ssh ?? null,
        proxy: conn.proxy ?? null,
      });
      await bumpConnectionGeneration(conn.id, 'switched database/schema');
      const view = connectionSummaryToView(updated);
      registerConnection(view, updated.generation);
      if (view.engine === 'mysql' && view.database.trim()) {
        setCollapsedSchemas((prev) =>
          collapseOtherSchemasForConnection(prev, view.id, view.database),
        );
      }
      setSwitchCatalogTarget(null);
      toast.success(
        `已切换「${view.name}」至 ${view.database}${view.defaultSchema ? ` · ${view.defaultSchema}` : ''}`,
      );
      void refreshSchemaForConn(view.id, updated.generation, true);
    } catch (err) {
      toast.error(`切换数据库 / Schema 失败: ${formatIpcError(err)}`);
      setSwitchCatalogTarget((prev) => (prev ? { ...prev, saving: false } : null));
    }
  }, [bumpConnectionGeneration, refreshSchemaForConn, registerConnection, switchCatalogTarget]);

  const openCreateTableTab = useCallback(
    (connId: string, connName: string) => {
      const conn = connectionsById[connId];
      const dbLabel =
        objectsActiveSchema ||
        (conn?.engine === 'sqlite' ? 'main' : conn?.database || conn?.defaultSchema || 'default');
      openTab({
        kind: 'schema',
        schemaMode: 'create',
        title: `无标题 @${dbLabel} (${connName}) - 表`,
        connId,
        tableName: '',
      });
    },
    [connectionsById, objectsActiveSchema, openTab],
  );

  const openOpsTab = useCallback(
    (subView: OpsSubView, targetConn?: ConnectionView | null) => {
      const conn = targetConn ?? activeConn;
      const connId = conn?.id ?? 'sqlite-default';
      setOpsInitialSubView(subView);
      setObjectsViewActive(false);
      const existing = useWorkspaceStore
        .getState()
        .tabs.tabs.find((t) => t.kind === 'ops' && t.connId === connId);
      if (existing) {
        setActiveTab(existing.id);
        return;
      }
      openTab({
        kind: 'ops',
        title: `运维中心 · ${conn?.name ?? 'SQLite'}`,
        connId,
      });
    },
    [activeConn, openTab, setActiveTab],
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

  const handleRefreshCategory = useCallback(
    async (
      conn: ConnectionView,
      connGen: number,
      schema: string,
      category: ObjectCategoryKey,
      notify = false,
    ) => {
      const catKey = `${conn.id}:${schema}:${category}`;
      setLoadingCatByKey((prev) => ({ ...prev, [catKey]: true }));
      const mergeIntoSnapshot = (
        kind: SchemaObjectKindDto,
        res: import('./ipc/query_v1').SchemaObjectListResponseDto,
      ) => {
        setSchemasByConnId((prev) => {
          const existing = prev[conn.id];
          if (existing && existing.generation > connGen) return prev;
          const base = existing ?? {
            connId: conn.id,
            generation: connGen,
            schemaHash: '',
            schemas: [schema],
            tables: [],
            views: [],
            indexes: [],
            triggers: [],
            routines: [],
          };
          const sameSchema = (s?: string | null) => (s ?? schema) === schema;
          if (kind === 'table') {
            return {
              ...prev,
              [conn.id]: {
                ...base,
                tables: [...base.tables.filter((t) => !sameSchema(t.schema)), ...res.tables],
              },
            };
          }
          if (kind === 'view') {
            return {
              ...prev,
              [conn.id]: {
                ...base,
                views: [...(base.views ?? []).filter((v) => !sameSchema(v.schema)), ...res.views],
              },
            };
          }
          if (kind === 'index') {
            return {
              ...prev,
              [conn.id]: {
                ...base,
                indexes: [...(base.indexes ?? []).filter((i) => !sameSchema(i.schema)), ...res.indexes],
              },
            };
          }
          if (kind === 'trigger') {
            return {
              ...prev,
              [conn.id]: {
                ...base,
                triggers: [...(base.triggers ?? []).filter((t) => !sameSchema(t.schema)), ...res.triggers],
              },
            };
          }
          return {
            ...prev,
            [conn.id]: {
              ...base,
              routines: [
                ...(base.routines ?? []).filter((r) => !(sameSchema(r.schema) && r.kind === kind)),
                ...res.routines,
              ],
            },
          };
        });
      };

      try {
        if (category === 'routines') {
          if (conn.engine === 'sqlite') return;
          const [funcs, procs] = await Promise.all([
            listSchemaObjects({ connId: conn.id, generation: connGen, schema, kind: 'function' }),
            listSchemaObjects({ connId: conn.id, generation: connGen, schema, kind: 'procedure' }),
          ]);
          mergeIntoSnapshot('function', funcs);
          mergeIntoSnapshot('procedure', procs);
        } else {
          const kindMap: Record<Exclude<ObjectCategoryKey, 'routines'>, SchemaObjectKindDto> = {
            tables: 'table',
            views: 'view',
            indexes: 'index',
            triggers: 'trigger',
          };
          const kind = kindMap[category];
          const res = await listSchemaObjects({ connId: conn.id, generation: connGen, schema, kind });
          mergeIntoSnapshot(kind, res);
        }
        if (notify) toast.success(`已刷新 ${schema}.${category.toUpperCase()}`);
      } catch (err) {
        if (notify) toast.error(`加载对象失败: ${formatIpcError(err)}`);
      } finally {
        setLoadingCatByKey((prev) => ({ ...prev, [catKey]: false }));
      }
    },
    [],
  );

  const handleRefreshSingleObject = useCallback(
    async (
      conn: ConnectionView,
      connGen: number,
      kind: SchemaObjectKindDto,
      schema: string | null | undefined,
      name: string,
      tableName?: string | null,
    ): Promise<SchemaObjectDetailDto | null> => {
      try {
        const detail = await fetchSchemaObjectDetail({
          connId: conn.id,
          generation: connGen,
          schema: schema ?? null,
          kind,
          name,
          tableName: tableName ?? null,
        });
        setSchemasByConnId((prev) => {
          const cur = prev[conn.id];
          if (!cur) return prev;
          return { ...prev, [conn.id]: patchSingleObjectInSnapshot(cur, detail) };
        });
        return detail;
      } catch (err) {
        toast.error(`刷新对象「${name}」失败: ${formatIpcError(err)}`);
        return null;
      }
    },
    [],
  );

  const handleConfirmDropObject = useCallback(async () => {
    if (!dropObjectModal || dropObjectRunning) return;
    if (dropObjectInput.trim() !== dropObjectModal.name) {
      toast.warn(`请输入准确对象名 ${dropObjectModal.name}`);
      return;
    }
    const sql = buildDropObjectSql(dropObjectModal.conn.engine, {
      kind: dropObjectModal.kind,
      schema: dropObjectModal.schema,
      name: dropObjectModal.name,
      tableName: dropObjectModal.tableName,
      isMaterialized: dropObjectModal.isMaterialized,
    });
    setDropObjectRunning(true);
    try {
      const cap = capabilityByConnId[dropObjectModal.conn.id];
      const res = await executeSqlWrite({
        connId: dropObjectModal.conn.id,
        generation: dropObjectModal.generation,
        ownerId: activeTab?.id ?? 'main',
        sql,
        writeCapability: cap?.token ?? null,
        confirmedTargetName: dropObjectModal.name,
      });
      toast.success(res.message);
      const { conn, generation } = dropObjectModal;
      setDropObjectModal(null);
      setDropObjectInput('');
      void refreshSchemaForConn(conn.id, generation, true);
    } catch (err) {
      const notice = writeNotice(err, true);
      if (notice) {
        setDropObjectInput('');
        setDropObjectModal(null);
        toast.warn(notice.message);
        void refreshSchemaForConn(dropObjectModal.conn.id, dropObjectModal.generation, true);
      } else toast.error(`删除对象失败: ${formatIpcError(err)}`);
    } finally {
      setDropObjectRunning(false);
    }
  }, [
    activeTab?.id,
    capabilityByConnId,
    dropObjectInput,
    dropObjectModal,
    dropObjectRunning,
    refreshSchemaForConn,
  ]);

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
    } else if (kind === 'clear') {
      if (tableActionInput.trim() !== table.name) {
        toast.warn(`请输入准确表名 ${table.name}`);
        return;
      }
      sql = buildClearTableSql(conn.engine, table.schema, table.name);
      confirmedTargetName = table.name;
    } else if (kind === 'truncate') {
      if (tableActionInput.trim() !== table.name) {
        toast.warn(`请输入准确表名 ${table.name}`);
        return;
      }
      sql = buildTruncateTableSql(conn.engine, table.schema, table.name);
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
      const notice = writeNotice(err, true);
      if (notice) {
        setTableActionModal(null);
        setTableActionInput('');
        toast.warn(notice.message);
        void refreshSchemaForConn(conn.id, generation, true);
      } else toast.error(`表操作失败: ${formatIpcError(err)}`);
    } finally {
      setTableActionRunning(false);
    }
  };

  const handleSetConnectionColor = useCallback((connId: string, hex: string | null) => {
    setConnColorsById((prev) => {
      const next = { ...prev };
      if (!hex) delete next[connId];
      else next[connId] = hex;
      try {
        window.localStorage.setItem('rivet.connColors.v1', JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  }, []);

  const handleSetConnectionGroup = useCallback(
    async (conn: ConnectionView, nextGroup: string | null) => {
      const clean = nextGroup?.trim() ? nextGroup.trim() : null;
      if (!isTauriRuntime) {
        registerConnection({ ...conn, groupName: clean }, generationById[conn.id] ?? 1);
        toast.success(clean ? `已将「${conn.name}」移至组「${clean}」` : `已将「${conn.name}」移出分组`);
        return;
      }
      try {
        const updated = await updateConnectionMeta({
          connId: conn.id,
          groupName: clean,
          favorite: Boolean(conn.favorite),
          sortOrder: conn.sortOrder ?? 0,
        });
        registerConnection(connectionSummaryToView(updated), updated.generation);
        toast.success(clean ? `已将「${conn.name}」移至组「${clean}」` : `已将「${conn.name}」移出分组`);
      } catch (err) {
        toast.error(`更新连接分组失败: ${formatIpcError(err)}`);
      }
    },
    [generationById, registerConnection],
  );

  const handleAddObjectGroup = useCallback((scopeKey: string, groupName: string) => {
    const clean = groupName.trim();
    if (!clean) return;
    setObjectGroupsByScope((prev) => {
      const existing = prev[scopeKey] ?? { groups: [], assignments: {} };
      const groups = existing.groups.includes(clean)
        ? existing.groups
        : [...existing.groups, clean];
      const next = { ...prev, [scopeKey]: { ...existing, groups } };
      try {
        window.localStorage.setItem('rivet.objectGroups.v1', JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleAssignObjectGroup = useCallback(
    (scopeKey: string, objName: string, groupName: string | null) => {
      setObjectGroupsByScope((prev) => {
        const existing = prev[scopeKey] ?? { groups: [], assignments: {} };
        const assignments = { ...existing.assignments };
        const groups = [...existing.groups];
        if (groupName && groupName.trim()) {
          const clean = groupName.trim();
          if (!groups.includes(clean)) groups.push(clean);
          assignments[objName] = clean;
        } else {
          delete assignments[objName];
        }
        const next = { ...prev, [scopeKey]: { groups, assignments } };
        try {
          window.localStorage.setItem('rivet.objectGroups.v1', JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [],
  );

  const triggerLoadSqlFile = useCallback((connId: string) => {
    sqlFileTargetConnIdRef.current = connId;
    if (sqlFileInputRef.current) {
      sqlFileInputRef.current.value = '';
      sqlFileInputRef.current.click();
    }
  }, []);

  const handleSqlFileSelected = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const targetConnId = sqlFileTargetConnIdRef.current || activeConn?.id || 'sqlite-default';
      const reader = new FileReader();
      reader.onload = () => {
        const text = typeof reader.result === 'string' ? reader.result : '';
        openTab({
          kind: 'sql',
          title: file.name,
          connId: targetConnId,
          sqlText: text || `-- 已加载空 SQL 文件: ${file.name}\n`,
        });
        toast.success(`已加载 SQL 文件「${file.name}」，可核对后点击运行`);
      };
      reader.onerror = () => toast.error(`读取 SQL 文件失败: ${file.name}`);
      reader.readAsText(file);
    },
    [activeConn?.id, openTab],
  );

  const openDataDictionary = useCallback(
    (conn: ConnectionView, schema: string, tables: SchemaTableDto[], titleSuffix?: string) => {
      const markdown = buildDataDictionaryMarkdown({
        connName: conn.name,
        engine: conn.engine,
        schema,
        tables,
      });
      setDataDictModal({
        title: titleSuffix ? `数据字典 · ${titleSuffix}` : `数据字典 · ${schema}`,
        markdown,
        filename: `${(titleSuffix || schema).replace(/[^\w.-]+/g, '_')}_dictionary.md`,
      });
    },
    [],
  );

  const openSidebarPrompt = useCallback(
    (
      spec: NonNullable<typeof sidebarPromptModal>,
      initialValue = '',
      extra1 = 'utf8mb4',
      extra2 = 'utf8mb4_0900_ai_ci',
    ) => {
      setSidebarPromptValue(initialValue);
      setSidebarPromptExtra1(extra1);
      setSidebarPromptExtra2(extra2);
      setSidebarPromptModal(spec);
    },
    [],
  );

  const handleConfirmSidebarPrompt = useCallback(async () => {
    if (!sidebarPromptModal || sidebarPromptBusy) return;
    const spec = sidebarPromptModal;
    const val = sidebarPromptValue.trim();

    if (spec.kind === 'new-conn-group') {
      if (!val) {
        toast.warn('请输入组名');
        return;
      }
      setSidebarPromptBusy(true);
      try {
        await handleSetConnectionGroup(spec.conn, val);
        setSidebarPromptModal(null);
      } finally {
        setSidebarPromptBusy(false);
      }
      return;
    }

    if (spec.kind === 'new-obj-group') {
      if (!val || !spec.scopeKey) {
        toast.warn('请输入组名');
        return;
      }
      handleAddObjectGroup(spec.scopeKey, val);
      if (spec.targetName) {
        handleAssignObjectGroup(spec.scopeKey, spec.targetName, val);
      }
      toast.success(`已创建分组「${val}」`);
      setSidebarPromptModal(null);
      return;
    }

    if (spec.kind === 'rename-query' && spec.savedQuery) {
      if (!val) {
        toast.warn('请输入查询名称');
        return;
      }
      if (!isTauriRuntime) {
        setSavedQueries((prev) =>
          prev.map((q) => (q.id === spec.savedQuery!.id ? { ...q, title: val } : q)),
        );
        toast.success(`已重命名查询为「${val}」`);
        setSidebarPromptModal(null);
        return;
      }
      setSidebarPromptBusy(true);
      try {
        await saveNamedQuery({
          id: spec.savedQuery.id,
          connId: spec.savedQuery.connId ?? null,
          title: val,
          sqlText: spec.savedQuery.sqlText,
          folder: spec.savedQuery.folder ?? null,
        });
        await refreshSavedQueries();
        toast.success(`已重命名查询为「${val}」`);
        setSidebarPromptModal(null);
      } catch (err) {
        toast.error(`重命名失败: ${formatIpcError(err)}`);
      } finally {
        setSidebarPromptBusy(false);
      }
      return;
    }

    let sql = '';
    let tabTitle = spec.title;
    let confirmedTargetName: string | null = null;
    if (spec.kind === 'create-db') {
      if (!val) {
        toast.warn('请输入新数据库名称');
        return;
      }
      sql = buildCreateDatabaseSql(spec.conn.engine, val, sidebarPromptExtra1, sidebarPromptExtra2);
      tabTitle = `新建数据库 · ${val}`;
    } else if (spec.kind === 'edit-db') {
      sql = buildAlterDatabaseSql(
        spec.conn.engine,
        spec.schema || spec.conn.database,
        sidebarPromptExtra1,
        sidebarPromptExtra2,
      );
      tabTitle = `编辑数据库 · ${spec.schema || spec.conn.database}`;
    } else if (spec.kind === 'drop-db') {
      const expected = spec.schema || spec.conn.database;
      if (val !== expected) {
        toast.warn(`请输入准确数据库名 ${expected}`);
        return;
      }
      sql = buildDropDatabaseSql(spec.conn.engine, expected);
      confirmedTargetName = expected;
      tabTitle = `删除数据库 · ${expected}`;
    } else if (spec.kind === 'rename-col' && spec.tableName && spec.targetName) {
      if (!val || val === spec.targetName) {
        toast.warn('请输入不同的新字段名');
        return;
      }
      sql = buildRenameColumnSql(spec.conn.engine, spec.schema, spec.tableName, spec.targetName, val);
    } else if (spec.kind === 'drop-col' && spec.tableName && spec.targetName) {
      if (val !== spec.targetName) {
        toast.warn(`请输入准确字段名 ${spec.targetName}`);
        return;
      }
      sql = buildDropColumnSql(spec.conn.engine, spec.schema, spec.tableName, spec.targetName);
      confirmedTargetName = spec.targetName;
    } else if (spec.kind === 'rename-index' && spec.tableName && spec.targetName) {
      if (!val || val === spec.targetName) {
        toast.warn('请输入不同的新索引名');
        return;
      }
      sql = buildRenameIndexSql(spec.conn.engine, spec.schema, spec.tableName, spec.targetName, val);
    } else if (spec.kind === 'drop-fk' && spec.tableName && spec.targetName) {
      if (val !== spec.targetName) {
        toast.warn(`请输入准确外键名 ${spec.targetName}`);
        return;
      }
      sql = buildDropForeignKeySql(spec.conn.engine, spec.schema, spec.tableName, spec.targetName);
      confirmedTargetName = spec.targetName;
    } else if (spec.kind === 'rename-fk' && spec.tableName && spec.targetName) {
      if (!val || val === spec.targetName) {
        toast.warn('请输入不同的新外键名');
        return;
      }
      sql =
        spec.conn.engine === 'postgres'
          ? `ALTER TABLE ${quoteSqlIdent(spec.conn.engine, spec.tableName)} RENAME CONSTRAINT ${quoteSqlIdent(spec.conn.engine, spec.targetName)} TO ${quoteSqlIdent(spec.conn.engine, val)};`
          : `-- MySQL / SQLite 重命名外键需重建约束，请核对后执行：\n-- 建议在「设计表 -> 外键」中修改名称。`;
    }

    if (!sql) return;

    if (!isTauriRuntime || sql.trimStart().startsWith('--')) {
      openTab({
        kind: 'sql',
        title: tabTitle,
        connId: spec.conn.id,
        sqlText: sql,
      });
      setSidebarPromptModal(null);
      toast.info('已生成 SQL 脚本并打开查询窗口');
      return;
    }

    setSidebarPromptBusy(true);
    try {
      const cap = capabilityByConnId[spec.conn.id];
      const res = await executeSqlWrite({
        connId: spec.conn.id,
        generation: spec.generation,
        ownerId: activeTab?.id ?? 'main',
        sql,
        writeCapability: cap?.token ?? null,
        confirmedTargetName,
      });
      toast.success(res.message || '操作已执行');
      setSidebarPromptModal(null);
      void refreshSchemaForConn(spec.conn.id, spec.generation, true);
    } catch (err) {
      const notice = writeNotice(err, true);
      if (notice) {
        setSidebarPromptModal(null);
        toast.warn(notice.message);
        void refreshSchemaForConn(spec.conn.id, spec.generation, true);
      } else {
        toast.error(`执行失败: ${formatIpcError(err)}`);
      }
    } finally {
      setSidebarPromptBusy(false);
    }
  }, [
    activeTab?.id,
    capabilityByConnId,
    handleAddObjectGroup,
    handleAssignObjectGroup,
    handleSetConnectionGroup,
    openTab,
    refreshSavedQueries,
    refreshSchemaForConn,
    sidebarPromptBusy,
    sidebarPromptExtra1,
    sidebarPromptExtra2,
    sidebarPromptModal,
    sidebarPromptValue,
  ]);

  const activateObjectsCategory = (nextCat: ObjectsCategory) => {
    setRailPanel('explorer');
    setObjectsCategory(nextCat);
    setObjectsViewActive(true);
    if (nextCat !== 'tables') {
      setObjectsSelectedTable(null);
    }
    if (activeConn) {
      setExplorerConnId(activeConn.id);
      const schema =
        objectsActiveSchema ||
        (activeConn.engine === 'sqlite'
          ? 'main'
          : activeConn.database || activeConn.defaultSchema) ||
        schemasByConnId[activeConn.id]?.schemas?.[0] ||
        null;
      if (schema) {
        const treeCat = nextCat === 'functions' ? 'routines' : nextCat;
        if (
          treeCat === 'tables' ||
          treeCat === 'views' ||
          treeCat === 'routines' ||
          treeCat === 'queries'
        ) {
          setSelectedTreeNodeKey(`${activeConn.id}:${schema}:${treeCat}`);
        }
      }
    }
    if (nextCat === 'queries' && isTauriRuntime) {
      void refreshSavedQueries();
    }
  };

  const handleCreateObjectTemplate = (
    cat: Exclude<ObjectsCategory, 'tables' | 'queries'>,
  ) => {
    if (!activeConn) return;
    const snap = schemasByConnId[activeConn.id];
    const firstTblName = snap?.tables?.[0]?.name || 'table_name';
    const quotedTbl = quoteSqlIdent(activeConn.engine, firstTblName);
    setObjectsViewActive(false);
    if (cat === 'views') {
      openTab({
        kind: 'sql',
        title: '新建视图',
        connId: activeConn.id,
        sqlText: `CREATE VIEW new_view AS\nSELECT *\nFROM ${quotedTbl}\nLIMIT 100;`,
      });
      return;
    }
    if (cat === 'functions') {
      openTab({
        kind: 'sql',
        title: '新建函数',
        connId: activeConn.id,
        sqlText:
          activeConn.engine === 'postgres'
            ? `CREATE OR REPLACE FUNCTION new_function()\nRETURNS INTEGER\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RETURN 1;\nEND;\n$$;`
            : `CREATE FUNCTION new_function()\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN 1;\nEND;`,
      });
      return;
    }
    if (cat === 'indexes') {
      openTab({
        kind: 'sql',
        title: '新建索引',
        connId: activeConn.id,
        sqlText: `CREATE INDEX idx_new_name\nON ${quotedTbl} (id);`,
      });
      return;
    }
    openTab({
      kind: 'sql',
      title: '新建触发器',
      connId: activeConn.id,
      sqlText: `CREATE TRIGGER trg_new_name\nAFTER INSERT ON ${quotedTbl}\nFOR EACH ROW\nBEGIN\n  -- TODO\nEND;`,
    });
  };

  return (
    <div className={`rv-app ${activeConn?.environment === 'PROD' ? 'is-prod' : ''}`}>
      <div className="rv-prod-accent-line" />

      {/* Navicat 17 Unified Single-Tier Desktop Toolbar */}
      <header className="rv-nv-topbar" aria-label="主工具栏">
        <div className="rv-nv-topbar-left">
          {/* Primary Actions */}
          <button
            type="button"
            className="rv-nv-tool-btn"
            onClick={openCreateConnectionModal}
            title="新建数据库连接"
          >
            <span className="rv-nv-tool-icon"><NvIconConnection size={26} /></span>
            <span>连接</span>
          </button>
          <button
            type="button"
            className="rv-nv-tool-btn"
            onClick={() => openNewSqlTab()}
            title="新建 SQL 查询 (Ctrl+T)"
          >
            <span className="rv-nv-tool-icon"><NvIconNewQuery size={26} /></span>
            <span>新建查询</span>
          </button>

          <span className="rv-nv-sep" aria-hidden="true" />

          {/* Navicat Object Category Triggers (activate pinned Objects browser) */}
          <button
            type="button"
            className={`rv-nv-tool-btn ${(objectsViewActive || !activeTab) && objectsCategory === 'tables' ? 'is-active' : ''}`}
            onClick={() => activateObjectsCategory('tables')}
            title="浏览当前连接数据表"
          >
            <span className="rv-nv-tool-icon"><NvIconTable size={26} /></span>
            <span>表</span>
          </button>
          <button
            type="button"
            className={`rv-nv-tool-btn ${(objectsViewActive || !activeTab) && objectsCategory === 'views' ? 'is-active' : ''}`}
            onClick={() => activateObjectsCategory('views')}
            title="浏览视图对象"
          >
            <span className="rv-nv-tool-icon"><NvIconView size={26} /></span>
            <span>视图</span>
          </button>
          <button
            type="button"
            className={`rv-nv-tool-btn ${(objectsViewActive || !activeTab) && objectsCategory === 'functions' ? 'is-active' : ''}`}
            onClick={() => activateObjectsCategory('functions')}
            title="浏览函数与存储过程"
          >
            <span className="rv-nv-tool-icon"><NvIconFunction size={26} /></span>
            <span>函数</span>
          </button>
          <button
            type="button"
            className={`rv-nv-tool-btn ${((objectsViewActive || !activeTab) && objectsCategory === 'queries') || railPanel === 'saved' ? 'is-active' : ''}`}
            onClick={() => activateObjectsCategory('queries')}
            title="已保存的查询"
          >
            <span className="rv-nv-tool-icon"><NvIconSavedQuery size={26} /></span>
            <span>查询</span>
          </button>

          <span className="rv-nv-sep is-collapse-sm" aria-hidden="true" />

          {/* Engineering Tools */}
          <button
            type="button"
            className={`rv-nv-tool-btn is-collapse-sm ${!objectsViewActive && activeTab?.kind === 'er' ? 'is-active' : ''}`}
            onClick={() =>
              openTab({
                kind: 'er',
                title: `ER 图 · ${activeConn?.name ?? 'SQLite'}`,
                connId: activeConn?.id ?? 'sqlite-default',
              })
            }
            title="交互式 ER 模型图"
          >
            <span className="rv-nv-tool-icon"><NvIconModel size={26} /></span>
            <span>模型</span>
          </button>
          <button
            type="button"
            className={`rv-nv-tool-btn is-collapse-sm ${!objectsViewActive && activeTab?.kind === 'diff' ? 'is-active' : ''}`}
            onClick={() =>
              openTab({
                kind: 'diff',
                title: '结构比对',
                connId: activeConn?.id ?? 'sqlite-default',
              })
            }
            title="结构比对 (Schema Diff)"
          >
            <span className="rv-nv-tool-icon"><NvIconDiff size={26} /></span>
            <span>比对</span>
          </button>
          <button
            type="button"
            className={`rv-nv-tool-btn is-collapse-md ${!objectsViewActive && activeTab?.kind === 'ops' && opsInitialSubView === 'backup' ? 'is-active' : ''}`}
            onClick={() => openOpsTab('backup')}
            title="逻辑 SQL 备份与安全事务恢复"
          >
            <span className="rv-nv-tool-icon"><NvIconBackup size={26} /></span>
            <span>备份</span>
          </button>
          <button
            type="button"
            className={`rv-nv-tool-btn is-collapse-md ${!objectsViewActive && activeTab?.kind === 'ops' && opsInitialSubView === 'sync' ? 'is-active' : ''}`}
            onClick={() => openOpsTab('sync')}
            title="跨表 / 跨连接数据迁移与同步 (Data Diff & Sync)"
          >
            <span className="rv-nv-tool-icon"><NvIconSync size={26} /></span>
            <span>同步</span>
          </button>

          {/* Overflow "更多" Dropdown keeping toolbar calm & uncluttered */}
          <div className="rv-nv-more-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className={`rv-nv-tool-btn ${moreMenuOpen || (!objectsViewActive && (activeTab?.kind === 'redis' || (activeTab?.kind === 'ops' && (opsInitialSubView === 'activity' || opsInitialSubView === 'audit')))) ? 'is-active' : ''}`}
              onClick={() => setMoreMenuOpen((v) => !v)}
              aria-expanded={moreMenuOpen}
              aria-haspopup="menu"
              title="更多工具与侧栏视图"
            >
              <span className="rv-nv-tool-icon"><NvIconMore size={26} /></span>
              <span className="rv-nv-tool-label-row">
                <span>更多</span>
                <IconChevronDown size={10} />
              </span>
            </button>

            {moreMenuOpen && (
              <div className="rv-nv-more-menu" role="menu">
                <div className="rv-nv-more-section">数据与运维</div>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    openModal('export');
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconTransfer size={13} />
                    <span>导入 / 导出向导...</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    openOpsTab('backup');
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconDatabase size={13} />
                    <span>逻辑备份与恢复</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    openOpsTab('sync');
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconTransfer size={13} />
                    <span>数据比对与同步</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    openTab({
                      kind: 'diff',
                      title: '结构比对',
                      connId: activeConn?.id ?? 'sqlite-default',
                    });
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconGitCompare size={13} />
                    <span>结构比对 (Schema Diff)</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    openTab({
                      kind: 'er',
                      title: `ER 图 · ${activeConn?.name ?? 'SQLite'}`,
                      connId: activeConn?.id ?? 'sqlite-default',
                    });
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconShare2 size={13} />
                    <span>交互式 ER 模型图</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    openOpsTab('activity');
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconActivity size={13} />
                    <span>活动监控与安全审计</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    openTab({
                      kind: 'redis',
                      title: 'Redis 工作台',
                      connId: activeConn?.id ?? 'sqlite-default',
                    });
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconLayers size={13} />
                    <span>Redis 工作台</span>
                  </span>
                </button>
                <div className="rv-nv-more-sep" />
                <div className="rv-nv-more-section">左侧导航视图</div>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setRailPanel('explorer');
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconDatabase size={13} />
                    <span>我的连接树</span>
                  </span>
                  {railPanel === 'explorer' && <IconCheck size={12} />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setRailPanel('saved');
                    if (isTauriRuntime) void refreshSavedQueries();
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconBookmark size={13} />
                    <span>已保存的查询</span>
                  </span>
                  {railPanel === 'saved' && <IconCheck size={12} />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-nv-more-item"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setRailPanel('history');
                  }}
                >
                  <span className="rv-nv-more-item-left">
                    <IconHistory size={13} />
                    <span>脱敏执行历史</span>
                  </span>
                  {railPanel === 'history' && <IconCheck size={12} />}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Right Utility Cluster (Active Connection Context Pill + Quick Search + Utility Controls) */}
        <div className="rv-nv-topbar-right">
          {activeConn && (
            <button
              type="button"
              className={`rv-nv-conn-pill ${activeConnState === 'ready' ? 'is-ready' : activeConnState === 'degraded' ? 'is-degraded' : 'is-closed'}`}
              onClick={() => {
                if (activeConnState !== 'ready' && activeConnState !== 'connecting') {
                  void handleReconnect(activeConn);
                } else {
                  setStatusConnPopoverOpen((v) => !v);
                }
              }}
              title={
                activeConnState === 'ready'
                  ? `当前连接: ${activeConn.name}${objectsActiveSchema ? ` / ${objectsActiveSchema}` : ''} (${activeConn.environment}) · 点击查看连接诊断`
                  : `连接「${activeConn.name}」尚未打开 · 点击立即连接`
              }
            >
              <span
                className={`rv-nv-conn-dot ${
                  activeConnState === 'ready'
                    ? 'is-ok'
                    : activeConnState === 'degraded'
                      ? 'is-err'
                      : 'is-idle'
                }`}
              />
              <span className="rv-nv-conn-name rv-truncate">{activeConn.name}</span>
              {objectsActiveSchema && activeConnState === 'ready' && (
                <span className="rv-nv-conn-schema rv-truncate">/ {objectsActiveSchema}</span>
              )}
              {activeConn.environment !== 'DEV' && (
                <span className={`rv-nv-conn-env ${envClass} mono`}>
                  {activeConn.environment}
                </span>
              )}
            </button>
          )}

          {activeConn?.environment === 'PROD' && (
            <>
              {isProdUnlocked ? (
                <button
                  type="button"
                  className="rv-nv-prod-guard is-unlocked mono"
                  onClick={handleRelockProd}
                  title="生产环境临时写入已解锁；点击立即复锁为只读"
                >
                  <IconUnlock size={12} />
                  <span>PROD 复锁</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="rv-nv-prod-guard is-locked mono"
                  onClick={() => openModal('unlockProd')}
                  title="生产环境只读保护已启用；点击申请临时解锁"
                >
                  <IconLock size={12} />
                  <span>PROD 只读</span>
                </button>
              )}
              <span className="rv-nv-sep-sm" aria-hidden="true" />
            </>
          )}

          <button
            type="button"
            className="rv-nv-quick-search"
            onClick={toggleCommandPalette}
            title="打开命令面板与全局对象搜索 (Ctrl+K)"
            aria-label="打开命令面板"
          >
            <IconSearch size={13} />
            <span className="rv-nv-quick-search-text">搜索...</span>
            <kbd className="rv-nv-kbd mono">Ctrl+K</kbd>
          </button>

          <button
            type="button"
            className="rv-nv-icon-btn"
            onClick={handleToggleQuickTheme}
            title={
              appSettings.theme === 'system'
                ? `跟随系统（当前${theme === 'dark' ? '深色' : '浅色'}）· 点击切换`
                : theme === 'dark'
                  ? '切换浅色主题'
                  : '切换深色主题'
            }
            aria-label="切换主题"
          >
            {theme === 'dark' ? <IconSun size={14} /> : <IconMoon size={14} />}
          </button>

          <button
            type="button"
            className="rv-nv-icon-btn"
            onClick={() => openSettingsModal(updateResult?.hasUpdate ? 'updates' : 'appearance')}
            title={
              updateResult?.hasUpdate
                ? `发现新版本 v${updateResult.latestVersion} · 点击打开设置 (Ctrl+,)`
                : '应用设置 (Ctrl+,)'
            }
            aria-label="应用设置"
          >
            <IconSettings size={14} />
            {updateResult?.hasUpdate && <span className="rv-update-dot-corner" />}
          </button>

          <button
            type="button"
            className={`rv-nv-icon-btn ${rightInspectorOpen ? 'is-active' : ''}`}
            onClick={() => setRightInspectorOpen((o) => !o)}
            title="显示 / 隐藏右侧信息与代码段面板"
            aria-label="切换右侧信息面板"
            aria-pressed={rightInspectorOpen}
          >
            <IconPanelRight size={14} />
          </button>
        </div>
      </header>

      <div className="rv-body">
        {/* Left Navigation Panel (Navicat "我的连接" / Saved Queries / History) */}
        <aside className="rv-sidebar" style={{ width: leftSidebarWidth }}>
          {railPanel === 'explorer' ? (
            <>
              <div className="rv-sidebar-top">
                <div className="rv-sidebar-header">
                  <span className="rv-sidebar-heading">
                    <NvMiniPlug size={14} />
                    <span>我的连接</span>
                  </span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <select
                      className="rv-sidebar-sort-select mono"
                      aria-label="连接排序方式"
                      value={connSortMode}
                      onChange={(e) => setConnSortMode(e.target.value as ConnectionSortMode)}
                    >
                      <option value="manual">自定义</option>
                      <option value="name">名称</option>
                      <option value="environment">环境</option>
                      <option value="recent">最近</option>
                    </select>
                    <button
                      type="button"
                      className="rv-icon-btn-xs"
                      title="刷新当前连接对象"
                      aria-label="刷新当前连接对象"
                      onClick={() => {
                        if (activeConn && activeConnState === 'ready') {
                          void refreshSchemaForConn(activeConn.id, activeGen, false);
                        } else if (activeConn) {
                          toast.info(`连接「${activeConn.name}」尚未打开，请先双击或右键打开连接`);
                        }
                      }}
                    >
                      <IconRefresh size={12} />
                    </button>
                    <button
                      type="button"
                      className="rv-icon-btn-xs"
                      title="新建连接"
                      aria-label="新建连接"
                      onClick={openCreateConnectionModal}
                    >
                      <IconPlus size={13} />
                    </button>
                  </div>
                </div>
              </div>

              <div
                className="rv-sidebar-scroll"
                onContextMenu={(e) => {
                  e.preventDefault();
                  const allConns = Object.values(connectionsById);
                  const closableConns = allConns.filter(
                    (c) => (c.state ?? (isTauriRuntime ? 'closed' : 'ready')) === 'ready',
                  );
                  const sortOptions: Array<{ mode: ConnectionSortMode; label: string }> = [
                    { mode: 'manual', label: '自定义顺序' },
                    { mode: 'name', label: '按名称排序' },
                    { mode: 'environment', label: '按环境排序' },
                    { mode: 'recent', label: '按最近使用' },
                  ];
                  setExplorerMenu({
                    x: e.clientX,
                    y: e.clientY,
                    items: [
                      {
                        id: 'conn-bg-new',
                        label: '新建连接...',
                        onSelect: openCreateConnectionModal,
                      },
                      {
                        id: 'conn-bg-new-query',
                        label: '新建查询',
                        shortcut: 'Ctrl+T',
                        onSelect: () => openNewSqlTab(),
                      },
                      { id: 'sep-conn-bg-1', label: '', separator: true },
                      {
                        id: 'conn-bg-only-fav',
                        label: '仅显示收藏连接',
                        checked: explorerOnlyFavorites,
                        onSelect: () => setExplorerOnlyFavorites((v) => !v),
                      },
                      {
                        id: 'conn-bg-sort-mode',
                        label: '排序方式',
                        children: sortOptions.map((opt) => ({
                          id: `conn-bg-sort-${opt.mode}`,
                          label: opt.label,
                          checked: connSortMode === opt.mode,
                          onSelect: () => setConnSortMode(opt.mode),
                        })),
                      },
                      {
                        id: 'conn-bg-tree-ops',
                        label: '连接树管理',
                        disabled: allConns.length === 0,
                        children: [
                          {
                            id: 'conn-bg-expand-all',
                            label: '展开全部连接',
                            onSelect: () => {
                              setCollapsedConns({});
                              setCollapsedGroups({});
                            },
                          },
                          {
                            id: 'conn-bg-collapse-all',
                            label: '全部收起',
                            onSelect: () => {
                              const next: Record<string, boolean> = {};
                              for (const id of Object.keys(connectionsById)) next[id] = true;
                              setCollapsedConns(next);
                            },
                          },
                          { id: 'sep-conn-bg-sub', label: '', separator: true },
                          {
                            id: 'conn-bg-disconnect-all',
                            label: '关闭所有连接',
                            danger: true,
                            disabled: closableConns.length === 0,
                            onSelect: () => void handleDisconnectAllConnections(),
                          },
                        ],
                      },
                      { id: 'sep-conn-bg-2', label: '', separator: true },
                      {
                        id: 'conn-bg-refresh-all',
                        label: '刷新',
                        onSelect: () => void handleRefreshAllConnections(),
                      },
                    ],
                  });
                }}
              >
                {(() => {
                  const allConns = Object.values(connectionsById);
                  const visibleConns = explorerOnlyFavorites
                    ? allConns.filter((c) => c.favorite)
                    : allConns;
                  const grouped = groupConnections(visibleConns, connSortMode);
                  const renderConnNode = (conn: ConnectionView, keyPrefix: string) => {
                  const connGen = generationById[conn.id] ?? 1;
                  const snap = schemasByConnId[conn.id];
                  const q = treeSearch.trim().toLowerCase();
                  const connMatches =
                    !q ||
                    conn.name.toLowerCase().includes(q) ||
                    (conn.groupName?.toLowerCase().includes(q) ?? false);
                  const schemaMatches = (snap?.schemas ?? []).some((s) =>
                    s.toLowerCase().includes(q),
                  );
                  const connTables = (snap?.tables ?? []).filter(
                    (t) => connMatches || t.name.toLowerCase().includes(q),
                  );
                  if (!connMatches && !schemaMatches && connTables.length === 0) return null;
                  const connState: ConnectionState =
                    conn.state ?? (isTauriRuntime ? 'closed' : 'ready');
                  const isConnecting =
                    connState === 'connecting' || Boolean(reconnectingByConnId[conn.id]);
                  const isClosed = connState === 'closed' && !isConnecting;
                  const isDegraded = connState === 'degraded' && !isConnecting;
                  const isDisconnected = isClosed || isDegraded;
                  const isCollapsed = isClosed || (Boolean(collapsedConns[conn.id]) && !q);

                  return (
                    <div key={`${keyPrefix}-${conn.id}`} className="rv-tree-group">
                      <div
                        className={`rv-tree-conn-row ${activeConn?.id === conn.id ? 'is-active' : ''} ${isDisconnected ? 'is-degraded' : ''}`}
                        style={
                          connColorsById[conn.id]
                            ? { boxShadow: `inset 3px 0 0 ${connColorsById[conn.id]}` }
                            : undefined
                        }
                        onClick={() => {
                          setExplorerConnId(conn.id);
                          setSelectedTreeNodeKey(`conn:${conn.id}`);
                          if (activeConn?.id !== conn.id) {
                            setObjectsActiveSchema(null);
                            setObjectsSelectedTable(null);
                          }
                          if (!objectsViewActive && activeTab) {
                            selectConnection(conn.id);
                          }
                          if (isClosed) return;
                          setCollapsedConns((prev) => ({ ...prev, [conn.id]: !prev[conn.id] }));
                          if (!snap && !isDegraded && !isConnecting) {
                            void refreshSchemaForConn(conn.id, connGen, true);
                          }
                        }}
                        onDoubleClick={() => {
                          if (isDisconnected && !isConnecting) {
                            void handleReconnect(conn);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const currentColor = connColorsById[conn.id] ?? null;
                          setExplorerMenu({
                            x: e.clientX,
                            y: e.clientY,
                            items: [
                              isDisconnected
                                ? {
                                    id: 'conn-open',
                                    label: isDegraded ? '重新连接' : '打开连接',
                                    disabled: isConnecting,
                                    onSelect: () => void handleReconnect(conn),
                                  }
                                : {
                                    id: 'conn-close',
                                    label: '关闭连接',
                                    disabled: isConnecting,
                                    onSelect: () => {
                                      if (!isTauriRuntime) {
                                        registerConnection({ ...conn, state: 'closed', lastError: null }, connGen + 1);
                                        setCollapsedConns((prev) => ({ ...prev, [conn.id]: true }));
                                        toast.info(`已关闭连接 ${conn.name}`);
                                        return;
                                      }
                                      void closeConnection({ connId: conn.id, generation: connGen })
                                        .then(() => {
                                          revokeConnectionCapability(conn.id, '连接已关闭');
                                          registerConnection(
                                            { ...conn, state: 'closed', lastError: null },
                                            connGen + 1,
                                          );
                                          setSchemasByConnId((prev) => {
                                            if (!prev[conn.id]) return prev;
                                            const next = { ...prev };
                                            delete next[conn.id];
                                            return next;
                                          });
                                          setCollapsedConns((prev) => ({
                                            ...prev,
                                            [conn.id]: true,
                                          }));
                                          setOpenedSchemas((prev) => {
                                            const next = { ...prev };
                                            for (const k of Object.keys(next)) {
                                              if (k.startsWith(`${conn.id}:`)) delete next[k];
                                            }
                                            return next;
                                          });
                                          toast.info(`已关闭连接 ${conn.name}`);
                                        })
                                        .catch((err) => toast.error(`关闭失败: ${formatIpcError(err)}`));
                                    },
                                  },
                              {
                                id: 'conn-switch-profile',
                                label: '切换连接配置文件',
                                disabled: isDisconnected || isConnecting,
                                children: [
                                  ...(conn.engine !== 'sqlite'
                                    ? [
                                        {
                                          id: 'conn-profile-catalog',
                                          label: '切换数据库 / Schema...',
                                          onSelect: () => void handleOpenSwitchCatalog(conn, connGen),
                                        },
                                        { id: 'sep-conn-prof-1', label: '', separator: true },
                                      ]
                                    : []),
                                  {
                                    id: 'conn-profile-edit',
                                    label: '编辑连接配置...',
                                    onSelect: () => openEditConnectionModal(conn, connGen),
                                  },
                                  {
                                    id: 'conn-profile-ping',
                                    label: '测试当前连接 (Ping)',
                                    onSelect: () => {
                                      if (!isTauriRuntime) {
                                        toast.success(`Ping ${conn.name}: 本地预览就绪 (1ms)`);
                                        return;
                                      }
                                      void pingConnection({ connId: conn.id, generation: connGen })
                                        .then((p) => {
                                          const msg = `Ping ${conn.name}: ${p.serverVersion} (${p.latencyMs}ms)`;
                                          setSecurityNotice(msg);
                                          toast.success(msg);
                                        })
                                        .catch((err) => toast.error(`Ping 失败: ${formatIpcError(err)}`));
                                    },
                                  },
                                ],
                              },
                              { id: 'sep-conn-1', label: '', separator: true },
                              {
                                id: 'conn-edit',
                                label: '编辑连接...',
                                onSelect: () => openEditConnectionModal(conn, connGen),
                              },
                              {
                                id: 'conn-new',
                                label: '新建连接...',
                                onSelect: openCreateConnectionModal,
                              },
                              {
                                id: 'conn-delete',
                                label: '删除连接',
                                danger: true,
                                disabled: conn.id === 'sqlite-default',
                                onSelect: () => setDeleteConnTarget(conn),
                              },
                              {
                                id: 'conn-dup-sub',
                                label: '复制连接...',
                                children: [
                                  {
                                    id: 'conn-quick-dup',
                                    label: '快速复制（保留凭证）',
                                    onSelect: () => void handleQuickDuplicate(conn),
                                  },
                                  {
                                    id: 'conn-dup',
                                    label: '复制并编辑...',
                                    onSelect: () => openDuplicateConnectionModal(conn),
                                  },
                                ],
                              },
                              { id: 'sep-conn-2', label: '', separator: true },
                              {
                                id: 'conn-new-db',
                                label: '新建数据库...',
                                disabled: isDisconnected || isConnecting,
                                onSelect: () =>
                                  openSidebarPrompt(
                                    {
                                      kind: 'create-db',
                                      title: `新建数据库 · ${conn.name}`,
                                      conn,
                                      generation: connGen,
                                    },
                                    '',
                                    conn.engine === 'postgres' ? 'UTF8' : 'utf8mb4',
                                    'utf8mb4_0900_ai_ci',
                                  ),
                              },
                              {
                                id: 'conn-new-query',
                                label: '新建查询',
                                disabled: isDisconnected || isConnecting,
                                onSelect: () => openNewSqlTab(conn.id),
                              },
                              { id: 'sep-conn-3', label: '', separator: true },
                              {
                                id: 'conn-cli',
                                label: '命令行界面...',
                                disabled: isDisconnected || isConnecting,
                                onSelect: () =>
                                  openTab({
                                    kind: 'sql',
                                    title: `命令行 · ${conn.name}`,
                                    connId: conn.id,
                                    sqlText: `-- ${conn.name} (${conn.engine.toUpperCase()}) 命令行交互窗口\n-- 输入任意 SQL 后按 Ctrl+Enter 执行\n`,
                                  }),
                              },
                              {
                                id: 'conn-run-sql-file',
                                label: '运行 SQL 文件...',
                                disabled: isDisconnected || isConnecting,
                                onSelect: () => triggerLoadSqlFile(conn.id),
                              },
                              {
                                id: 'conn-reload-sub',
                                label: '重载',
                                disabled: isDisconnected || isConnecting,
                                children: [
                                  {
                                    id: 'conn-reload-schema',
                                    label: '重载表与对象结构',
                                    onSelect: () => void refreshSchemaForConn(conn.id, connGen, true),
                                  },
                                  {
                                    id: 'conn-reload-reconnect',
                                    label: '重新建立连接',
                                    onSelect: () => void handleReconnect(conn),
                                  },
                                ],
                              },
                              { id: 'sep-conn-4', label: '', separator: true },
                              {
                                id: 'conn-fav',
                                label: conn.favorite ? '取消星标' : '添加星标',
                                checked: Boolean(conn.favorite),
                                onSelect: () => {
                                  if (!isTauriRuntime) {
                                    const nextFav = !conn.favorite;
                                    registerConnection({ ...conn, favorite: nextFav }, connGen);
                                    toast.success(nextFav ? `已添加星标「${conn.name}」` : `已取消星标「${conn.name}」`);
                                    return;
                                  }
                                  void handleToggleFavorite(conn);
                                },
                              },
                              {
                                id: 'conn-color-sub',
                                label: '颜色',
                                children: CONNECTION_COLOR_PRESETS.map((preset) => ({
                                  id: `conn-color-${preset.id}`,
                                  label: preset.label,
                                  checked: currentColor === preset.hex,
                                  icon: preset.hex ? (
                                    <span
                                      className="rv-menu-color-dot"
                                      style={{ background: preset.hex }}
                                    />
                                  ) : undefined,
                                  onSelect: () => {
                                    handleSetConnectionColor(conn.id, preset.hex);
                                    toast.success(
                                      preset.hex
                                        ? `已为「${conn.name}」设置颜色：${preset.label}`
                                        : `已清除「${conn.name}」的颜色标记`,
                                    );
                                  },
                                })),
                              },
                              { id: 'sep-conn-5', label: '', separator: true },
                              {
                                id: 'conn-manage-group',
                                label: '管理组',
                                children: [
                                  {
                                    id: 'conn-grp-new',
                                    label: '新建组...',
                                    onSelect: () =>
                                      openSidebarPrompt({
                                        kind: 'new-conn-group',
                                        title: `将「${conn.name}」移至新组`,
                                        conn,
                                        generation: connGen,
                                      }),
                                  },
                                  ...(existingGroups.length > 0
                                    ? [
                                        { id: 'sep-conn-grp-1', label: '', separator: true },
                                        ...existingGroups.map((gName) => ({
                                          id: `conn-grp-set-${gName}`,
                                          label: gName,
                                          checked: conn.groupName === gName,
                                          onSelect: () => void handleSetConnectionGroup(conn, gName),
                                        })),
                                      ]
                                    : []),
                                  ...(conn.groupName
                                    ? [
                                        { id: 'sep-conn-grp-2', label: '', separator: true },
                                        {
                                          id: 'conn-grp-clear',
                                          label: '移出当前分组',
                                          onSelect: () => void handleSetConnectionGroup(conn, null),
                                        },
                                      ]
                                    : []),
                                  { id: 'sep-conn-grp-order', label: '', separator: true },
                                  {
                                    id: 'conn-move-up',
                                    label: '上移连接顺序',
                                    onSelect: () => void handleMoveConnection(conn, -1),
                                  },
                                  {
                                    id: 'conn-move-down',
                                    label: '下移连接顺序',
                                    onSelect: () => void handleMoveConnection(conn, 1),
                                  },
                                ],
                              },
                              {
                                id: 'conn-share',
                                label: '共享...',
                                onSelect: () => {
                                  const uri = buildConnectionShareText(conn);
                                  void navigator.clipboard
                                    ?.writeText(uri)
                                    .then(() => toast.success(`已复制不含密码的连接地址: ${uri}`));
                                },
                              },
                              { id: 'sep-conn-6', label: '', separator: true },
                              {
                                id: 'conn-refresh',
                                label: '刷新',
                                disabled: isDisconnected || isConnecting,
                                onSelect: () => void refreshSchemaForConn(conn.id, connGen, false),
                              },
                            ],
                          });
                        }}
                      >
                        <span className="rv-tree-chevron">
                          {isCollapsed ? <IconChevronRight size={11} /> : <IconChevronDown size={11} />}
                        </span>
                        <span
                          className={`rv-tree-node-icon ${
                            isDisconnected
                              ? 'is-degraded'
                              : conn.environment === 'PROD'
                                ? 'is-prod'
                                : 'is-conn'
                          }`}
                        >
                          <NvMiniConn
                            size={15}
                            engine={conn.engine}
                            connected={!isDisconnected}
                            prod={conn.environment === 'PROD'}
                          />
                        </span>
                        <span
                          className="rv-truncate"
                          title={
                            isClosed
                              ? `${conn.name} · 未连接（双击或右键打开连接）`
                              : `${conn.name}${conn.database ? ` · ${conn.database}` : ' · 实例级连接'}${conn.defaultSchema ? ` (${conn.defaultSchema})` : ''}`
                          }
                        >
                          {conn.name}
                        </span>
                        {conn.environment === 'PROD' && (
                          <span className="rv-tree-prod-pill mono">PROD</span>
                        )}
                        {isDegraded && (
                          <span className="rv-conn-state-badge is-degraded mono">离线</span>
                        )}
                        {isConnecting && (
                          <span className="rv-conn-state-badge is-connecting mono">连接中</span>
                        )}
                        <span className="rv-tree-conn-actions" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className={`rv-icon-btn-xs ${conn.favorite ? 'is-fav' : ''}`}
                            title={conn.favorite ? '取消收藏' : '加入收藏'}
                            onClick={() => void handleToggleFavorite(conn)}
                          >
                            <IconStar size={11} filled={Boolean(conn.favorite)} />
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
                            disabled={isConnecting}
                            title={
                              isClosed
                                ? '打开连接'
                                : isDegraded
                                  ? '重新连接'
                                  : '刷新表结构'
                            }
                            onClick={() =>
                              isDisconnected
                                ? void handleReconnect(conn)
                                : void refreshSchemaForConn(conn.id, connGen, false)
                            }
                          >
                            {isClosed ? (
                              <IconPlay size={11} />
                            ) : isDegraded ? (
                              <IconRotateCcw size={11} />
                            ) : (
                              <IconRefresh size={11} />
                            )}
                          </button>
                        </span>
                      </div>

                      {!isCollapsed &&
                        (isDegraded || (connState === 'degraded' && isConnecting) ? (
                          <ConnectionErrorCard
                            connection={conn}
                            fallbackError={schemaErrorsByConnId[conn.id]}
                            isConnecting={isConnecting}
                            onReconnect={() => void handleReconnect(conn)}
                            onEdit={() => openEditConnectionModal(conn, connGen)}
                          />
                        ) : !snap ? (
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
                              <span className="warn rv-truncate" title={schemaErrorsByConnId[conn.id]}>
                                {schemaErrorsByConnId[conn.id]}
                              </span>
                              <button
                                type="button"
                                className="btn"
                                style={{ height: 22, padding: '0 7px', fontSize: 11, flexShrink: 0 }}
                                onClick={() => void refreshSchemaForConn(conn.id, connGen, false)}
                              >
                                重试
                              </button>
                            </div>
                          ) : (
                            <div className="rv-muted" style={{ padding: '4px 24px', fontSize: 11 }}>
                              {isConnecting ? '正在连接...' : '正在加载结构...'}
                            </div>
                          )
                        ) : (() => {
                          const buckets = groupSnapshotBySchema(snap, conn.engine);
                          const filteredBuckets = buckets
                            .map((b) => filterSchemaBucket(b, treeSearch, connMatches))
                            .filter((b): b is NonNullable<typeof b> => Boolean(b));
                          if (filteredBuckets.length === 0) {
                            return (
                              <div className="rv-tree-empty-box">
                                <span className="rv-muted" style={{ fontSize: 11 }}>
                                  {q ? '无匹配的对象 / 列 / 类型' : '当前数据库暂无对象'}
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
                            );
                          }

                          const openDropPrompt = (params: {
                            kind: SchemaObjectKindDto;
                            schema?: string | null;
                            name: string;
                            tableName?: string | null;
                            isMaterialized?: boolean;
                          }) => {
                            setDropObjectInput('');
                            setDropObjectModal({ conn, generation: connGen, ...params });
                          };

                          const copyObjectDdl = (
                            kind: SchemaObjectKindDto,
                            schema: string | null | undefined,
                            name: string,
                            tableName?: string | null,
                          ) => {
                            void handleRefreshSingleObject(conn, connGen, kind, schema, name, tableName)
                              .then((detail) => {
                                if (!detail?.ddlSql) {
                                  toast.warn(`未获取到 ${name} 的 DDL`);
                                  return;
                                }
                                void navigator.clipboard
                                  ?.writeText(detail.ddlSql)
                                  .then(() => toast.success(`已复制 ${name} 的 DDL`));
                              });
                          };

                          return filteredBuckets.map((bucket) => {
                            const rawBucket = buckets.find((b) => b.schema === bucket.schema) ?? bucket;
                            const schemaKey = `${conn.id}:${bucket.schema}`;
                            const isActiveMysqlDb =
                              conn.engine === 'mysql' &&
                              conn.database.trim() === bucket.schema;
                            const defaultCollapsed = shouldDefaultCollapseSchema(
                              conn.engine,
                              conn.database,
                              bucket.schema,
                              filteredBuckets.length,
                            );
                            const isSchemaOpened =
                              !isDisconnected && (openedSchemas[schemaKey] ?? !defaultCollapsed);
                            const isSchemaCollapsed =
                              !isSchemaOpened || ((collapsedSchemas[schemaKey] ?? defaultCollapsed) && !q);
                            // Ensure tables that have matching indexes/triggers during search stay visible
                            const visibleTables = (() => {
                              if (!q) return bucket.tables;
                              const seen = new Set(bucket.tables.map((t) => t.name.toLowerCase()));
                              const merged = [...bucket.tables];
                              for (const idx of bucket.indexes) {
                                const key = idx.tableName.toLowerCase();
                                if (!seen.has(key)) {
                                  const parent = rawBucket.tables.find((t) => t.name.toLowerCase() === key);
                                  if (parent) {
                                    merged.push(parent);
                                    seen.add(key);
                                  }
                                }
                              }
                              for (const tr of bucket.triggers) {
                                const key = tr.tableName.toLowerCase();
                                if (!seen.has(key)) {
                                  const parent = rawBucket.tables.find((t) => t.name.toLowerCase() === key);
                                  if (parent) {
                                    merged.push(parent);
                                    seen.add(key);
                                  }
                                }
                              }
                              return merged;
                            })();
                            const connSavedQueries = savedQueries.filter(
                              (sq) =>
                                sq.connId === conn.id &&
                                (!q ||
                                  sq.title.toLowerCase().includes(q) ||
                                  sq.sqlText.toLowerCase().includes(q)),
                            );
                            const openTableWithDbEnsure = (
                              tblName: string,
                              kind: 'grid' | 'schema',
                              schemaSection?: 'columns' | 'indexes' | 'checks' | 'fks' | 'options',
                            ) => {
                              const doOpen = () =>
                                kind === 'grid'
                                  ? openTab({
                                      kind: 'grid',
                                      title: tblName,
                                      connId: conn.id,
                                      tableName: tblName,
                                    })
                                  : openTab({
                                      kind: 'schema',
                                      schemaMode: 'alter',
                                      schemaSection: schemaSection ?? 'columns',
                                      title: `结构 · ${tblName}`,
                                      connId: conn.id,
                                      tableName: tblName,
                                    });
                              if (
                                isTauriRuntime &&
                                conn.engine === 'mysql' &&
                                conn.database.trim() !== bucket.schema
                              ) {
                                void handleSelectMysqlDatabase(conn, connGen, bucket.schema).then(
                                  (ok) => {
                                    if (ok) doOpen();
                                  },
                                );
                                return;
                              }
                              doOpen();
                            };
                            type DbNavCategoryKey = 'tables' | 'views' | 'routines' | 'queries';
                            const isCatOpen = (cat: DbNavCategoryKey) => {
                              const k = `${schemaKey}:${cat}`;
                              if (q) return true;
                              if (expandedCats[k] !== undefined) {
                                return Boolean(expandedCats[k]);
                              }
                              return cat === 'tables';
                            };
                            const toggleCat = (cat: DbNavCategoryKey) => {
                              const k = `${schemaKey}:${cat}`;
                              setExplorerConnId(conn.id);
                              setSelectedTreeNodeKey(k);
                              setObjectsActiveSchema(bucket.schema);
                              setObjectsSelectedTable(null);
                              setObjectsCategory(cat === 'routines' ? 'functions' : cat);
                              const nextOpen = !isCatOpen(cat);
                              setExpandedCats((prev) => ({ ...prev, [k]: nextOpen }));
                              if (cat === 'queries') {
                                if (nextOpen && isTauriRuntime && savedQueries.length === 0) {
                                  void refreshSavedQueries();
                                }
                                return;
                              }
                              if (nextOpen && !loadingCatByKey[k]) {
                                const empty =
                                  (cat === 'tables' && visibleTables.length === 0) ||
                                  (cat === 'views' && bucket.views.length === 0) ||
                                  (cat === 'routines' && bucket.routines.length === 0);
                                if (empty && isTauriRuntime && !(cat === 'routines' && conn.engine === 'sqlite')) {
                                  void handleRefreshCategory(conn, connGen, bucket.schema, cat, false);
                                }
                              }
                            };

                            const categories: Array<{
                              key: DbNavCategoryKey;
                              label: string;
                              count: number;
                              show: boolean;
                              iconClass: string;
                              icon: React.ReactNode;
                            }> = [
                              {
                                key: 'tables',
                                label: '表',
                                count: visibleTables.length,
                                show: true,
                                iconClass: 'is-table',
                                icon: <NvMiniTable size={15} />,
                              },
                              {
                                key: 'views',
                                label: '视图',
                                count: bucket.views.length,
                                show: true,
                                iconClass: 'is-view',
                                icon: <NvMiniView size={15} />,
                              },
                              {
                                key: 'routines',
                                label: '函数',
                                count: bucket.routines.length,
                                show: conn.engine !== 'sqlite',
                                iconClass: 'is-routine',
                                icon: <NvMiniFunction size={15} />,
                              },
                              {
                                key: 'queries',
                                label: '查询',
                                count: connSavedQueries.length,
                                show: true,
                                iconClass: 'is-query',
                                icon: <NvMiniQuery size={15} />,
                              },
                            ];

                            return (
                              <div key={schemaKey}>
                                <button
                                  type="button"
                                  className={`rv-tree-db-row rv-tree-schema-btn ${isActiveMysqlDb ? 'is-active' : ''} ${isSchemaOpened ? 'is-open-db' : 'is-closed-db'} ${isSchemaCollapsed ? 'is-collapsed' : 'is-expanded'} ${selectedTreeNodeKey === schemaKey ? 'is-tree-selected' : ''}`}
                                  onClick={() => {
                                    setExplorerConnId(conn.id);
                                    if (!objectsViewActive && activeTab) {
                                      selectConnection(conn.id);
                                    }
                                    setSelectedTreeNodeKey(schemaKey);
                                    setObjectsActiveSchema(bucket.schema);
                                    setObjectsSelectedTable(null);
                                    if (!isSchemaOpened) {
                                      // First click opens a closed database (turns green & expands)
                                      setOpenedSchemas((prev) => ({ ...prev, [schemaKey]: true }));
                                      setCollapsedSchemas((prev) => ({ ...prev, [schemaKey]: false }));
                                      if (
                                        isTauriRuntime &&
                                        conn.engine === 'mysql' &&
                                        bucket.tables.length === 0
                                      ) {
                                        void handleRefreshCategory(
                                          conn,
                                          connGen,
                                          bucket.schema,
                                          'tables',
                                          false,
                                        );
                                      }
                                      return;
                                    }
                                    // Already-open database: only toggle collapse/expand, keep it open (green)!
                                    const nextCollapsed = !isSchemaCollapsed;
                                    setCollapsedSchemas((prev) => ({
                                      ...prev,
                                      [schemaKey]: nextCollapsed,
                                    }));
                                  }}
                                  onDoubleClick={() => {
                                    if (!isSchemaOpened) {
                                      setOpenedSchemas((prev) => ({ ...prev, [schemaKey]: true }));
                                      setCollapsedSchemas((prev) => ({ ...prev, [schemaKey]: false }));
                                    }
                                    if (
                                      isTauriRuntime &&
                                      conn.engine === 'mysql' &&
                                      conn.database.trim() !== bucket.schema
                                    ) {
                                      void handleSelectMysqlDatabase(conn, connGen, bucket.schema);
                                    }
                                  }}
                                  onContextMenu={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setExplorerMenu({
                                      x: e.clientX,
                                      y: e.clientY,
                                      items: [
                                        isSchemaOpened
                                          ? {
                                              id: 'db-close-schema',
                                              label: '关闭数据库',
                                              onSelect: () => {
                                                setOpenedSchemas((prev) => ({ ...prev, [schemaKey]: false }));
                                                setCollapsedSchemas((prev) => ({ ...prev, [schemaKey]: true }));
                                              },
                                            }
                                          : {
                                              id: 'db-open-schema',
                                              label: '打开数据库',
                                              onSelect: () => {
                                                setOpenedSchemas((prev) => ({ ...prev, [schemaKey]: true }));
                                                setCollapsedSchemas((prev) => ({ ...prev, [schemaKey]: false }));
                                                if (
                                                  isTauriRuntime &&
                                                  conn.engine === 'mysql' &&
                                                  bucket.tables.length === 0
                                                ) {
                                                  void handleRefreshCategory(
                                                    conn,
                                                    connGen,
                                                    bucket.schema,
                                                    'tables',
                                                    false,
                                                  );
                                                }
                                              },
                                            },
                                        {
                                          id: 'db-edit',
                                          label: '编辑数据库...',
                                          disabled: conn.engine === 'sqlite',
                                          onSelect: () =>
                                            openSidebarPrompt(
                                              {
                                                kind: 'edit-db',
                                                title: `编辑数据库 · ${bucket.schema}`,
                                                conn,
                                                generation: connGen,
                                                schema: bucket.schema,
                                              },
                                              bucket.schema,
                                              conn.engine === 'postgres' ? 'UTF8' : 'utf8mb4',
                                              'utf8mb4_0900_ai_ci',
                                            ),
                                        },
                                        {
                                          id: 'db-new',
                                          label: '新建数据库...',
                                          onSelect: () =>
                                            openSidebarPrompt(
                                              {
                                                kind: 'create-db',
                                                title: `新建数据库 · ${conn.name}`,
                                                conn,
                                                generation: connGen,
                                              },
                                              '',
                                              conn.engine === 'postgres' ? 'UTF8' : 'utf8mb4',
                                              'utf8mb4_0900_ai_ci',
                                            ),
                                        },
                                        {
                                          id: 'db-drop',
                                          label: '删除数据库',
                                          danger: true,
                                          disabled:
                                            conn.engine === 'sqlite' ||
                                            ['information_schema', 'mysql', 'performance_schema', 'sys', 'pg_catalog'].includes(
                                              bucket.schema.toLowerCase(),
                                            ),
                                          onSelect: () =>
                                            openSidebarPrompt({
                                              kind: 'drop-db',
                                              title: `删除数据库 · ${bucket.schema}`,
                                              conn,
                                              generation: connGen,
                                              schema: bucket.schema,
                                              danger: true,
                                            }),
                                        },
                                        { id: 'sep-db-1', label: '', separator: true },
                                        {
                                          id: 'db-new-query',
                                          label: '新建查询',
                                          onSelect: () => {
                                            if (
                                              isTauriRuntime &&
                                              conn.engine === 'mysql' &&
                                              conn.database.trim() !== bucket.schema
                                            ) {
                                              void handleSelectMysqlDatabase(conn, connGen, bucket.schema).then(() =>
                                                openNewSqlTab(conn.id),
                                              );
                                              return;
                                            }
                                            openNewSqlTab(conn.id);
                                          },
                                        },
                                        { id: 'sep-db-2', label: '', separator: true },
                                        {
                                          id: 'db-cli',
                                          label: '命令行界面...',
                                          onSelect: () =>
                                            openTab({
                                              kind: 'sql',
                                              title: `命令行 · ${bucket.schema}`,
                                              connId: conn.id,
                                              sqlText: `-- 数据库 ${bucket.schema} (${conn.engine.toUpperCase()}) 命令行窗口\n`,
                                            }),
                                        },
                                        {
                                          id: 'db-run-sql-file',
                                          label: '运行 SQL 文件...',
                                          onSelect: () => triggerLoadSqlFile(conn.id),
                                        },
                                        {
                                          id: 'db-dump-sub',
                                          label: '转储 SQL 文件',
                                          children: [
                                            {
                                              id: 'db-dump-full',
                                              label: '结构和数据...',
                                              onSelect: () =>
                                                openTab({
                                                  kind: 'ops',
                                                  title: `转储备份 · ${bucket.schema}`,
                                                  connId: conn.id,
                                                }),
                                            },
                                            {
                                              id: 'db-dump-ddl',
                                              label: '仅结构...',
                                              onSelect: () => {
                                                const ddl = rawBucket.tables
                                                  .map((t) => generateCreateTableDdl(conn.engine, t))
                                                  .join('\n\n');
                                                openTab({
                                                  kind: 'sql',
                                                  title: `结构转储 · ${bucket.schema}.sql`,
                                                  connId: conn.id,
                                                  sqlText: ddl || `-- 数据库 ${bucket.schema} 暂无表结构\n`,
                                                });
                                              },
                                            },
                                          ],
                                        },
                                        {
                                          id: 'db-dict',
                                          label: '数据字典...',
                                          onSelect: () => openDataDictionary(conn, bucket.schema, rawBucket.tables),
                                        },
                                        {
                                          id: 'db-er',
                                          label: '逆向数据库到模型...',
                                          onSelect: () =>
                                            openTab({
                                              kind: 'er',
                                              title: `ER 图 · ${bucket.schema}`,
                                              connId: conn.id,
                                            }),
                                        },
                                        { id: 'sep-db-3', label: '', separator: true },
                                        {
                                          id: 'db-share',
                                          label: '共享...',
                                          onSelect: () => {
                                            const uri = buildConnectionShareText(conn, bucket.schema);
                                            void navigator.clipboard
                                              ?.writeText(uri)
                                              .then(() => toast.success(`已复制数据库地址: ${uri}`));
                                          },
                                        },
                                        { id: 'sep-db-4', label: '', separator: true },
                                        {
                                          id: 'db-refresh',
                                          label: '刷新',
                                          onSelect: () => void refreshSchemaForConn(conn.id, connGen, false),
                                        },
                                      ],
                                    });
                                  }}
                                >
                                  <span className="rv-tree-chevron">
                                    {isSchemaCollapsed ? <IconChevronRight size={10} /> : <IconChevronDown size={10} />}
                                  </span>
                                  <span className="rv-tree-node-icon is-db">
                                    <NvMiniDb
                                      size={15}
                                      connected={isSchemaOpened}
                                    />
                                  </span>
                                  <span className="rv-truncate">{bucket.schema}</span>
                                </button>

                                {!isSchemaCollapsed &&
                                  categories
                                    .filter((c) => c.show && (!q || c.count > 0))
                                    .map((cat) => {
                                      const open = isCatOpen(cat.key);
                                      const catKey = `${schemaKey}:${cat.key}`;
                                      return (
                                        <div key={catKey}>
                                          <div
                                            role="button"
                                            tabIndex={0}
                                            className={`rv-tree-section-row rv-tree-cat-btn ${selectedTreeNodeKey === catKey ? 'is-tree-selected' : ''}`}
                                            title={cat.count > 0 ? `${cat.label} (${cat.count})` : cat.label}
                                            onClick={() => toggleCat(cat.key)}
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter' || e.key === ' ') {
                                                e.preventDefault();
                                                toggleCat(cat.key);
                                              }
                                            }}
                                            onContextMenu={(e) => {
                                              e.preventDefault();
                                              e.stopPropagation();
                                              const openTemplateTab = (title: string, sqlText: string) =>
                                                openTab({
                                                  kind: 'sql',
                                                  title,
                                                  connId: conn.id,
                                                  sqlText,
                                                });
                                              const firstTbl = rawBucket.tables[0];
                                              const firstTblName = firstTbl?.name ?? 'your_table';
                                              const scopeKey = `${schemaKey}:${cat.key}`;
                                              const pasteKind =
                                                cat.key === 'tables'
                                                  ? 'table'
                                                  : cat.key === 'views'
                                                    ? 'view'
                                                    : cat.key === 'routines'
                                                      ? 'routine'
                                                      : 'query';
                                              const canPaste = copiedSidebarObj?.kind === pasteKind;
                                              const handlePasteHere = () => {
                                                if (!copiedSidebarObj) return;
                                                if (copiedSidebarObj.kind === 'table') {
                                                  openTemplateTab(
                                                    `粘贴表 · ${copiedSidebarObj.name}_copy`,
                                                    buildCopyTableSql(
                                                      conn.engine,
                                                      bucket.schema,
                                                      copiedSidebarObj.name,
                                                      'structure_and_data',
                                                      `${copiedSidebarObj.name}_copy`,
                                                    ),
                                                  );
                                                  toast.info(`已生成复制表「${copiedSidebarObj.name}_copy」SQL`);
                                                } else if (copiedSidebarObj.kind === 'query') {
                                                  openTemplateTab(
                                                    `${copiedSidebarObj.name} (副本)`,
                                                    copiedSidebarObj.sqlText || 'SELECT 1;',
                                                  );
                                                  toast.success(`已粘贴查询「${copiedSidebarObj.name}」`);
                                                } else {
                                                  openTemplateTab(
                                                    `粘贴 · ${copiedSidebarObj.name}_copy`,
                                                    copiedSidebarObj.sqlText ||
                                                      `-- 基于 ${copiedSidebarObj.name} 创建副本\n`,
                                                  );
                                                }
                                              };

                                              const catItems: import('./components/ContextMenu').ContextMenuItem[] =
                                                cat.key === 'tables'
                                                  ? [
                                                      {
                                                        id: 'cat-new-table',
                                                        label: '新建表',
                                                        onSelect: () => openCreateTableTab(conn.id, conn.name),
                                                      },
                                                      {
                                                        id: 'cat-ai-new-table',
                                                        label: '通过 AI 新建表',
                                                        onSelect: () =>
                                                          openDockedAiAssistant(
                                                            `请为 ${conn.engine.toUpperCase()} 数据库「${bucket.schema}」设计一张新表，并生成规范的 CREATE TABLE DDL 语句（含主键、索引与字段注释）。`,
                                                          ),
                                                      },
                                                      { id: 'sep-cat-tbl-1', label: '', separator: true },
                                                      {
                                                        id: 'cat-import',
                                                        label: '导入向导...',
                                                        onSelect: () => openModal('export'),
                                                      },
                                                      {
                                                        id: 'cat-export',
                                                        label: '导出向导...',
                                                        onSelect: () => openModal('export'),
                                                      },
                                                      {
                                                        id: 'cat-dict',
                                                        label: '数据字典...',
                                                        onSelect: () =>
                                                          openDataDictionary(conn, bucket.schema, rawBucket.tables),
                                                      },
                                                      {
                                                        id: 'cat-datagen',
                                                        label: '数据生成...',
                                                        disabled: !firstTbl,
                                                        onSelect: () => {
                                                          if (!firstTbl) return;
                                                          openTemplateTab(
                                                            `数据生成 · ${firstTbl.name}`,
                                                            buildSampleInsertSql(conn.engine, bucket.schema, firstTbl, 5),
                                                          );
                                                        },
                                                      },
                                                      {
                                                        id: 'cat-masking',
                                                        label: '数据脱敏...',
                                                        onSelect: () => openSettingsModal('security'),
                                                      },
                                                      { id: 'sep-cat-tbl-2', label: '', separator: true },
                                                      {
                                                        id: 'cat-run-sql',
                                                        label: '运行 SQL 文件...',
                                                        onSelect: () => triggerLoadSqlFile(conn.id),
                                                      },
                                                      {
                                                        id: 'cat-find-in-db',
                                                        label: '在数据库中查找',
                                                        onSelect: () => toggleCommandPalette(),
                                                      },
                                                      { id: 'sep-cat-tbl-3', label: '', separator: true },
                                                      {
                                                        id: 'cat-new-group',
                                                        label: '新建组',
                                                        onSelect: () =>
                                                          openSidebarPrompt({
                                                            kind: 'new-obj-group',
                                                            title: `新建表分组 · ${bucket.schema}`,
                                                            conn,
                                                            generation: connGen,
                                                            schema: bucket.schema,
                                                            scopeKey,
                                                          }),
                                                      },
                                                      {
                                                        id: 'cat-paste',
                                                        label: '粘贴',
                                                        disabled: !canPaste,
                                                        onSelect: handlePasteHere,
                                                      },
                                                    ]
                                                  : cat.key === 'views'
                                                    ? [
                                                        {
                                                          id: 'cat-new-view',
                                                          label: '新建视图',
                                                          onSelect: () =>
                                                            openTemplateTab(
                                                              '新建视图',
                                                              `CREATE VIEW new_view AS\nSELECT *\nFROM ${quoteSqlIdent(conn.engine, firstTblName)}\nLIMIT 100;`,
                                                            ),
                                                        },
                                                        { id: 'sep-cat-view-1', label: '', separator: true },
                                                        {
                                                          id: 'cat-view-export',
                                                          label: '导出向导',
                                                          onSelect: () => openModal('export'),
                                                        },
                                                        {
                                                          id: 'cat-view-dict',
                                                          label: '数据字典...',
                                                          onSelect: () =>
                                                            openDataDictionary(conn, bucket.schema, rawBucket.tables, `${bucket.schema}_views`),
                                                        },
                                                        { id: 'sep-cat-view-2', label: '', separator: true },
                                                        {
                                                          id: 'cat-view-new-group',
                                                          label: '新建组',
                                                          onSelect: () =>
                                                            openSidebarPrompt({
                                                              kind: 'new-obj-group',
                                                              title: `新建视图分组 · ${bucket.schema}`,
                                                              conn,
                                                              generation: connGen,
                                                              schema: bucket.schema,
                                                              scopeKey,
                                                            }),
                                                        },
                                                        {
                                                          id: 'cat-view-paste',
                                                          label: '粘贴',
                                                          disabled: !canPaste,
                                                          onSelect: handlePasteHere,
                                                        },
                                                      ]
                                                    : cat.key === 'routines'
                                                      ? [
                                                          {
                                                            id: 'cat-new-fn',
                                                            label: '新建函数',
                                                            onSelect: () =>
                                                              openTemplateTab(
                                                                '新建函数',
                                                                conn.engine === 'postgres'
                                                                  ? `CREATE OR REPLACE FUNCTION new_function()\nRETURNS INTEGER\nLANGUAGE plpgsql\nAS $$\nBEGIN\n  RETURN 1;\nEND;\n$$;`
                                                                  : `CREATE FUNCTION new_function()\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN 1;\nEND;`,
                                                              ),
                                                          },
                                                          { id: 'sep-cat-fn-1', label: '', separator: true },
                                                          {
                                                            id: 'cat-fn-dict',
                                                            label: '数据字典...',
                                                            onSelect: () =>
                                                              openDataDictionary(conn, bucket.schema, rawBucket.tables, `${bucket.schema}_functions`),
                                                          },
                                                          { id: 'sep-cat-fn-2', label: '', separator: true },
                                                          {
                                                            id: 'cat-fn-new-group',
                                                            label: '新建组',
                                                            onSelect: () =>
                                                              openSidebarPrompt({
                                                                kind: 'new-obj-group',
                                                                title: `新建函数分组 · ${bucket.schema}`,
                                                                conn,
                                                                generation: connGen,
                                                                schema: bucket.schema,
                                                                scopeKey,
                                                              }),
                                                          },
                                                          {
                                                            id: 'cat-fn-paste',
                                                            label: '粘贴',
                                                            disabled: !canPaste,
                                                            onSelect: handlePasteHere,
                                                          },
                                                        ]
                                                      : [
                                                          {
                                                            id: 'cat-new-query',
                                                            label: '新建查询',
                                                            onSelect: () => openNewSqlTab(conn.id),
                                                          },
                                                          { id: 'sep-cat-q-1', label: '', separator: true },
                                                          {
                                                            id: 'cat-q-new-group',
                                                            label: '新建组',
                                                            onSelect: () =>
                                                              openSidebarPrompt({
                                                                kind: 'new-obj-group',
                                                                title: `新建查询分组 · ${bucket.schema}`,
                                                                conn,
                                                                generation: connGen,
                                                                schema: bucket.schema,
                                                                scopeKey,
                                                              }),
                                                          },
                                                          {
                                                            id: 'cat-q-paste',
                                                            label: '粘贴',
                                                            disabled: !canPaste,
                                                            onSelect: handlePasteHere,
                                                          },
                                                          { id: 'sep-cat-q-2', label: '', separator: true },
                                                          {
                                                            id: 'cat-q-open-folder',
                                                            label: '打开所在的文件夹...',
                                                            onSelect: () => openSettingsModal('storage'),
                                                          },
                                                          {
                                                            id: 'cat-q-open-external',
                                                            label: '打开外部查询...',
                                                            onSelect: () => triggerLoadSqlFile(conn.id),
                                                          },
                                                        ];

                                              catItems.push(
                                                { id: 'sep-cat-last', label: '', separator: true },
                                                {
                                                  id: 'cat-refresh',
                                                  label: '刷新',
                                                  onSelect: () => {
                                                    if (cat.key === 'queries') {
                                                      void refreshSavedQueries();
                                                    } else {
                                                      void handleRefreshCategory(conn, connGen, bucket.schema, cat.key, true);
                                                    }
                                                  },
                                                },
                                              );

                                              setExplorerMenu({
                                                x: e.clientX,
                                                y: e.clientY,
                                                items: catItems,
                                              });
                                            }}
                                          >
                                            <span className="rv-tree-cat-left">
                                              <span className={`rv-tree-chevron ${cat.count === 0 && !loadingCatByKey[catKey] ? 'is-empty' : ''}`}>
                                                {open ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                                              </span>
                                              <span className={`rv-tree-node-icon ${cat.iconClass}`}>
                                                {cat.icon}
                                              </span>
                                              <span>{cat.label}</span>
                                              {loadingCatByKey[catKey] ? (
                                                <span className="rv-tree-cat-count mono">…</span>
                                              ) : cat.count > 0 ? (
                                                <span className="rv-tree-cat-count mono">{cat.count}</span>
                                              ) : null}
                                            </span>
                                            <span
                                              className="rv-tree-cat-actions"
                                              onClick={(e) => e.stopPropagation()}
                                            >
                                              {cat.key === 'tables' && (
                                                <button
                                                  type="button"
                                                  className="rv-icon-btn-xs"
                                                  title="新建数据表"
                                                  onClick={() => openCreateTableTab(conn.id, conn.name)}
                                                >
                                                  <IconPlus size={11} />
                                                </button>
                                              )}
                                              {cat.key === 'queries' && (
                                                <button
                                                  type="button"
                                                  className="rv-icon-btn-xs"
                                                  title="新建查询"
                                                  onClick={() => openNewSqlTab(conn.id)}
                                                >
                                                  <IconPlus size={11} />
                                                </button>
                                              )}
                                              <button
                                                type="button"
                                                className="rv-icon-btn-xs"
                                                title={`刷新${cat.label}`}
                                                onClick={() => {
                                                  if (cat.key === 'queries') {
                                                    void refreshSavedQueries();
                                                  } else {
                                                    void handleRefreshCategory(conn, connGen, bucket.schema, cat.key, true);
                                                  }
                                                }}
                                              >
                                                <IconRefresh size={10} />
                                              </button>
                                            </span>
                                          </div>

                                          {open && cat.key === 'tables' && visibleTables.map((tbl) => {
                                            const tableKey = `${schemaKey}:tbl:${tbl.name}`;
                                            const isActiveTbl =
                                              selectedTreeNodeKey
                                                ? selectedTreeNodeKey === tableKey
                                                : activeTab?.kind === 'grid' &&
                                                  activeTab.connId === conn.id &&
                                                  activeTab.tableName === tbl.name;
                                            const tableIndexes = bucket.indexes.filter(
                                              (idx) => idx.tableName.toLowerCase() === tbl.name.toLowerCase(),
                                            );
                                            const tableTriggers = bucket.triggers.filter(
                                              (tr) => tr.tableName.toLowerCase() === tbl.name.toLowerCase(),
                                            );
                                            const tableFks = tbl.foreignKeys ?? [];
                                            const hasSearchMatchInside =
                                              Boolean(q) &&
                                              (Boolean(tbl.matchHint) ||
                                                tableIndexes.length > 0 ||
                                                tableTriggers.length > 0);
                                            const isTableExpanded =
                                              Boolean(expandedTables[tableKey]) || hasSearchMatchInside;
                                            const toggleTableExpand = () => {
                                              const next = !isTableExpanded;
                                              setExpandedTables((prev) => ({ ...prev, [tableKey]: next }));
                                              if (next && isTauriRuntime) {
                                                if (rawBucket.indexes.length === 0 && !loadingCatByKey[`${schemaKey}:indexes`]) {
                                                  void handleRefreshCategory(conn, connGen, bucket.schema, 'indexes', false);
                                                }
                                                if (rawBucket.triggers.length === 0 && !loadingCatByKey[`${schemaKey}:triggers`]) {
                                                  void handleRefreshCategory(conn, connGen, bucket.schema, 'triggers', false);
                                                }
                                              }
                                            };
                                            const isSubOpen = (sub: 'columns' | 'indexes' | 'fks' | 'checks' | 'triggers') => {
                                              const sk = `${tableKey}:${sub}`;
                                              if (q) {
                                                if (sub === 'columns' && tbl.matchHint) return true;
                                                if (sub === 'indexes' && tableIndexes.length > 0) return true;
                                                if (sub === 'triggers' && tableTriggers.length > 0) return true;
                                              }
                                              if (expandedTableSubs[sk] !== undefined) {
                                                return Boolean(expandedTableSubs[sk]);
                                              }
                                              return sub === 'columns';
                                            };
                                            const toggleSub = (sub: 'columns' | 'indexes' | 'fks' | 'checks' | 'triggers') => {
                                              const sk = `${tableKey}:${sub}`;
                                              setSelectedTreeNodeKey(sk);
                                              setExpandedTableSubs((prev) => ({ ...prev, [sk]: !isSubOpen(sub) }));
                                            };
                                            const rowCountLabel =
                                              typeof tbl.rowCountEstimate === 'number'
                                                ? tbl.rowCountEstimate.toLocaleString()
                                                : `${tbl.columns.length} 列`;
                                            const tableScopeKey = `${schemaKey}:tables`;
                                            const tableGroupState = objectGroupsByScope[tableScopeKey] ?? {
                                              groups: [],
                                              assignments: {},
                                            };
                                            const currentTableGroup = tableGroupState.assignments[tbl.name] ?? null;
                                            return (
                                              <div key={`${conn.id}-${bucket.schema}-tbl-${tbl.name}`}>
                                                <div
                                                  className={`rv-tree-table-row ${isActiveTbl ? 'is-active' : ''}`}
                                                  onClick={() => {
                                                    setExplorerConnId(conn.id);
                                                    setObjectsActiveSchema(bucket.schema);
                                                    setObjectsSelectedTable(tbl.name);
                                                    setObjectsCategory('tables');
                                                    setSelectedTreeNodeKey(tableKey);
                                                    openTableWithDbEnsure(tbl.name, 'grid');
                                                  }}
                                                  onContextMenu={(e) => {
                                                    e.preventDefault();
                                                    e.stopPropagation();
                                                    const openTableSqlTab = (title: string, sqlText: string) =>
                                                      openTab({
                                                        kind: 'sql',
                                                        title,
                                                        connId: conn.id,
                                                        sqlText,
                                                      });
                                                    const openMaint = (op: TableMaintenanceOp, label: string) =>
                                                      openTableSqlTab(
                                                        `${label} · ${tbl.name}`,
                                                        buildTableMaintenanceSql(conn.engine, bucket.schema, tbl.name, op),
                                                      );
                                                    setExplorerMenu({
                                                      x: e.clientX,
                                                      y: e.clientY,
                                                      items: [
                                                        {
                                                          id: 'tbl-open',
                                                          label: '打开表',
                                                          onSelect: () => openTableWithDbEnsure(tbl.name, 'grid'),
                                                        },
                                                        {
                                                          id: 'tbl-design',
                                                          label: '设计表',
                                                          onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'columns'),
                                                        },
                                                        {
                                                          id: 'tbl-new',
                                                          label: '新建表',
                                                          onSelect: () => openCreateTableTab(conn.id, conn.name),
                                                        },
                                                        {
                                                          id: 'tbl-ai-new',
                                                          label: '通过 AI 新建表',
                                                          onSelect: () =>
                                                            openDockedAiAssistant(
                                                              `参考表「${tbl.name}」的字段风格，为 ${conn.engine.toUpperCase()} 数据库「${bucket.schema}」设计一张新的业务表并生成 CREATE TABLE DDL。`,
                                                            ),
                                                        },
                                                        {
                                                          id: 'tbl-drop',
                                                          label: '删除表',
                                                          danger: true,
                                                          onSelect: () => {
                                                            setTableActionInput('');
                                                            setTableActionModal({ kind: 'drop', conn, generation: connGen, table: tbl });
                                                          },
                                                        },
                                                        {
                                                          id: 'tbl-clear',
                                                          label: '清空表',
                                                          danger: true,
                                                          onSelect: () => {
                                                            setTableActionInput('');
                                                            setTableActionModal({ kind: 'clear', conn, generation: connGen, table: tbl });
                                                          },
                                                        },
                                                        {
                                                          id: 'tbl-truncate',
                                                          label: '截断表',
                                                          danger: true,
                                                          onSelect: () => {
                                                            setTableActionInput('');
                                                            setTableActionModal({ kind: 'truncate', conn, generation: connGen, table: tbl });
                                                          },
                                                        },
                                                        {
                                                          id: 'tbl-copy-table-sub',
                                                          label: '复制表',
                                                          children: [
                                                            {
                                                              id: 'tbl-copy-both',
                                                              label: '结构和数据',
                                                              onSelect: () =>
                                                                openTableSqlTab(
                                                                  `复制表 · ${tbl.name}_copy`,
                                                                  buildCopyTableSql(conn.engine, bucket.schema, tbl.name, 'structure_and_data'),
                                                                ),
                                                            },
                                                            {
                                                              id: 'tbl-copy-struct',
                                                              label: '仅结构',
                                                              onSelect: () =>
                                                                openTableSqlTab(
                                                                  `复制表结构 · ${tbl.name}_copy`,
                                                                  buildCopyTableSql(conn.engine, bucket.schema, tbl.name, 'structure_only'),
                                                                ),
                                                            },
                                                          ],
                                                        },
                                                        {
                                                          id: 'tbl-privileges',
                                                          label: '设置权限',
                                                          onSelect: () =>
                                                            openTableSqlTab(
                                                              `权限设置 · ${tbl.name}`,
                                                              buildGrantTemplateSql(conn.engine, bucket.schema, tbl.name),
                                                            ),
                                                        },
                                                        { id: 'sep-tbl-1', label: '', separator: true },
                                                        {
                                                          id: 'tbl-import',
                                                          label: '导入向导...',
                                                          onSelect: () => {
                                                            openTab({ kind: 'grid', title: tbl.name, connId: conn.id, tableName: tbl.name });
                                                            openModal('export');
                                                          },
                                                        },
                                                        {
                                                          id: 'tbl-export',
                                                          label: '导出向导...',
                                                          onSelect: () => {
                                                            openTab({ kind: 'grid', title: tbl.name, connId: conn.id, tableName: tbl.name });
                                                            openModal('export');
                                                          },
                                                        },
                                                        {
                                                          id: 'tbl-dict',
                                                          label: '数据字典...',
                                                          onSelect: () => openDataDictionary(conn, bucket.schema, [tbl], tbl.name),
                                                        },
                                                        {
                                                          id: 'tbl-datagen',
                                                          label: '数据生成...',
                                                          onSelect: () =>
                                                            openTableSqlTab(
                                                              `数据生成 · ${tbl.name}`,
                                                              buildSampleInsertSql(conn.engine, bucket.schema, tbl, 5),
                                                            ),
                                                        },
                                                        {
                                                          id: 'tbl-masking',
                                                          label: '数据脱敏...',
                                                          onSelect: () => openSettingsModal('security'),
                                                        },
                                                        { id: 'sep-tbl-2', label: '', separator: true },
                                                        {
                                                          id: 'tbl-dump',
                                                          label: '转储 SQL 文件',
                                                          children: [
                                                            {
                                                              id: 'tbl-dump-both',
                                                              label: '结构和数据...',
                                                              onSelect: () => {
                                                                openTab({ kind: 'grid', title: tbl.name, connId: conn.id, tableName: tbl.name });
                                                                openModal('export');
                                                              },
                                                            },
                                                            {
                                                              id: 'tbl-dump-struct',
                                                              label: '仅结构...',
                                                              onSelect: () => {
                                                                if (isTauriRuntime) {
                                                                  copyObjectDdl('table', bucket.schema, tbl.name, tbl.name);
                                                                } else {
                                                                  const ddl = generateCreateTableDdl(conn.engine, tbl);
                                                                  openTableSqlTab(`转储结构 · ${tbl.name}.sql`, ddl);
                                                                }
                                                              },
                                                            },
                                                          ],
                                                        },
                                                        {
                                                          id: 'tbl-maint',
                                                          label: '维护',
                                                          children: [
                                                            {
                                                              id: 'tbl-maint-analyze',
                                                              label: '分析表 (ANALYZE)',
                                                              onSelect: () => openMaint('analyze', '分析表'),
                                                            },
                                                            {
                                                              id: 'tbl-maint-check',
                                                              label: '检查表 (CHECK)',
                                                              onSelect: () => openMaint('check', '检查表'),
                                                            },
                                                            {
                                                              id: 'tbl-maint-optimize',
                                                              label: '优化表 (OPTIMIZE)',
                                                              onSelect: () => openMaint('optimize', '优化表'),
                                                            },
                                                            {
                                                              id: 'tbl-maint-repair',
                                                              label: '修复表 (REPAIR)',
                                                              onSelect: () => openMaint('repair', '修复表'),
                                                            },
                                                          ],
                                                        },
                                                        {
                                                          id: 'tbl-er',
                                                          label: '逆向表到模型...',
                                                          onSelect: () =>
                                                            openTab({
                                                              kind: 'er',
                                                              title: `ER 图 · ${tbl.name}`,
                                                              connId: conn.id,
                                                            }),
                                                        },
                                                        { id: 'sep-tbl-3', label: '', separator: true },
                                                        {
                                                          id: 'tbl-manage-group',
                                                          label: '管理组',
                                                          children: [
                                                            {
                                                              id: 'tbl-grp-new',
                                                              label: '新建组...',
                                                              onSelect: () =>
                                                                openSidebarPrompt({
                                                                  kind: 'new-obj-group',
                                                                  title: `将表「${tbl.name}」移至新组`,
                                                                  conn,
                                                                  generation: connGen,
                                                                  schema: bucket.schema,
                                                                  scopeKey: tableScopeKey,
                                                                  targetName: tbl.name,
                                                                }),
                                                            },
                                                            ...(tableGroupState.groups.length > 0
                                                              ? [
                                                                  { id: 'sep-tbl-grp-1', label: '', separator: true },
                                                                  ...tableGroupState.groups.map((gName) => ({
                                                                    id: `tbl-grp-set-${gName}`,
                                                                    label: gName,
                                                                    checked: currentTableGroup === gName,
                                                                    onSelect: () => {
                                                                      handleAssignObjectGroup(tableScopeKey, tbl.name, gName);
                                                                      toast.success(`已将表「${tbl.name}」移至组「${gName}」`);
                                                                    },
                                                                  })),
                                                                ]
                                                              : []),
                                                            ...(currentTableGroup
                                                              ? [
                                                                  { id: 'sep-tbl-grp-2', label: '', separator: true },
                                                                  {
                                                                    id: 'tbl-grp-clear',
                                                                    label: '移出当前分组',
                                                                    onSelect: () => {
                                                                      handleAssignObjectGroup(tableScopeKey, tbl.name, null);
                                                                      toast.info(`已将表「${tbl.name}」移出分组`);
                                                                    },
                                                                  },
                                                                ]
                                                              : []),
                                                          ],
                                                        },
                                                        {
                                                          id: 'tbl-copy',
                                                          label: '复制',
                                                          onSelect: () => {
                                                            setCopiedSidebarObj({
                                                              kind: 'table',
                                                              connId: conn.id,
                                                              engine: conn.engine,
                                                              schema: bucket.schema,
                                                              name: tbl.name,
                                                            });
                                                            void navigator.clipboard
                                                              ?.writeText(tbl.name)
                                                              .then(() => toast.success(`已复制表「${tbl.name}」（可在「表」上右键粘贴）`));
                                                          },
                                                        },
                                                        {
                                                          id: 'tbl-share',
                                                          label: '共享...',
                                                          onSelect: () => {
                                                            const ddl = generateCreateTableDdl(conn.engine, tbl);
                                                            void navigator.clipboard
                                                              ?.writeText(ddl)
                                                              .then(() => toast.success(`已复制表「${tbl.name}」的 DDL 用于共享`));
                                                          },
                                                        },
                                                        {
                                                          id: 'tbl-rename',
                                                          label: '重命名',
                                                          onSelect: () => {
                                                            setTableActionInput(tbl.name);
                                                            setTableActionModal({ kind: 'rename', conn, generation: connGen, table: tbl });
                                                          },
                                                        },
                                                        { id: 'sep-tbl-4', label: '', separator: true },
                                                        {
                                                          id: 'tbl-refresh-one',
                                                          label: '刷新',
                                                          onSelect: () =>
                                                            void handleRefreshSingleObject(conn, connGen, 'table', bucket.schema, tbl.name, tbl.name)
                                                              .then((d) => { if (d) toast.success(`已刷新表 ${tbl.name}`); }),
                                                        },
                                                      ],
                                                    });
                                                  }}
                                                >
                                                  <span
                                                    className="rv-tree-chevron is-clickable"
                                                    role="button"
                                                    aria-label={isTableExpanded ? `收起 ${tbl.name}` : `展开 ${tbl.name}`}
                                                    onClick={(e) => {
                                                      e.stopPropagation();
                                                      toggleTableExpand();
                                                    }}
                                                  >
                                                    {isTableExpanded ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                                                  </span>
                                                  <span className="rv-tree-node-icon is-table">
                                                    <NvMiniTable size={15} />
                                                  </span>
                                                  <span className="rv-truncate" title={`${tbl.name} (${rowCountLabel})${currentTableGroup ? ` · 分组: ${currentTableGroup}` : ''}`}>
                                                    {tbl.name}
                                                  </span>
                                                  {tbl.matchHint && (
                                                    <span className="rv-tree-match-hint mono" title={tbl.matchHint}>
                                                      {tbl.matchHint}
                                                    </span>
                                                  )}
                                                  <span className="rv-tree-table-meta">
                                                    <button
                                                      type="button"
                                                      className="rv-icon-btn-xs rv-tree-hover-btn"
                                                      title={`设计 ${tbl.name} 表结构`}
                                                      onClick={(e) => {
                                                        e.stopPropagation();
                                                        openTableWithDbEnsure(tbl.name, 'schema', 'columns');
                                                      }}
                                                    >
                                                      <IconColumns size={11} />
                                                    </button>
                                                  </span>
                                                </div>

                                                {/* Navicat 1:1 Expandable Table Sub-Tree: 字段 / 索引 / 外键 / 检查 / 触发器 */}
                                                {isTableExpanded && (
                                                  <>
                                                    {/* 字段 (Columns) */}
                                                    <button
                                                      type="button"
                                                      className={`rv-tree-subcat-row ${selectedTreeNodeKey === `${tableKey}:columns` ? 'is-tree-selected' : ''}`}
                                                      title={`字段 (${tbl.columns.length})`}
                                                      onClick={() => toggleSub('columns')}
                                                      onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                        setExplorerMenu({
                                                          x: e.clientX,
                                                          y: e.clientY,
                                                          items: [
                                                            {
                                                              id: 'sub-col-add',
                                                              label: '添加字段',
                                                              onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'columns'),
                                                            },
                                                            { id: 'sep-sub-col', label: '', separator: true },
                                                            {
                                                              id: 'sub-col-refresh',
                                                              label: '刷新',
                                                              onSelect: () => void refreshSchemaForConn(conn.id, connGen, true),
                                                            },
                                                          ],
                                                        });
                                                      }}
                                                    >
                                                      <span className={`rv-tree-chevron ${tbl.columns.length === 0 ? 'is-empty' : ''}`}>
                                                        {isSubOpen('columns') ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                                                      </span>
                                                      <span className="rv-tree-node-icon"><NvMiniColumn size={15} /></span>
                                                      <span>字段</span>
                                                    </button>
                                                    {isSubOpen('columns') && tbl.columns.map((col) => {
                                                      const colKey = `${tableKey}:col:${col.name}`;
                                                      return (
                                                        <button
                                                          key={colKey}
                                                          type="button"
                                                          className={`rv-tree-leaf-row ${selectedTreeNodeKey === colKey ? 'is-tree-selected' : ''}`}
                                                          title={`${col.name} · ${col.dataType || 'TEXT'}${col.isPrimaryKey ? ' · PK' : ''}${col.nullable ? '' : ' · NOT NULL'}（双击复制列名）`}
                                                          onClick={() => setSelectedTreeNodeKey(colKey)}
                                                          onDoubleClick={() => {
                                                            void navigator.clipboard
                                                              ?.writeText(col.name)
                                                              .then(() => toast.success(`已复制列名 ${col.name}`));
                                                          }}
                                                          onContextMenu={(e) => {
                                                            e.preventDefault();
                                                            e.stopPropagation();
                                                            setSelectedTreeNodeKey(colKey);
                                                            setExplorerMenu({
                                                              x: e.clientX,
                                                              y: e.clientY,
                                                              items: [
                                                                {
                                                                  id: 'col-edit',
                                                                  label: '编辑字段',
                                                                  onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'columns'),
                                                                },
                                                                {
                                                                  id: 'col-add',
                                                                  label: '添加字段',
                                                                  onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'columns'),
                                                                },
                                                                {
                                                                  id: 'col-drop',
                                                                  label: '删除字段',
                                                                  danger: true,
                                                                  disabled: col.isPrimaryKey,
                                                                  onSelect: () =>
                                                                    openSidebarPrompt({
                                                                      kind: 'drop-col',
                                                                      title: `删除字段 · ${tbl.name}.${col.name}`,
                                                                      conn,
                                                                      generation: connGen,
                                                                      schema: bucket.schema,
                                                                      tableName: tbl.name,
                                                                      targetName: col.name,
                                                                      danger: true,
                                                                    }),
                                                                },
                                                                { id: 'sep-col-1', label: '', separator: true },
                                                                {
                                                                  id: 'col-rename',
                                                                  label: '重命名',
                                                                  onSelect: () =>
                                                                    openSidebarPrompt(
                                                                      {
                                                                        kind: 'rename-col',
                                                                        title: `重命名字段 · ${tbl.name}.${col.name}`,
                                                                        conn,
                                                                        generation: connGen,
                                                                        schema: bucket.schema,
                                                                        tableName: tbl.name,
                                                                        targetName: col.name,
                                                                      },
                                                                      col.name,
                                                                    ),
                                                                },
                                                                { id: 'sep-col-2', label: '', separator: true },
                                                                {
                                                                  id: 'col-refresh',
                                                                  label: '刷新',
                                                                  onSelect: () => void refreshSchemaForConn(conn.id, connGen, true),
                                                                },
                                                              ],
                                                            });
                                                          }}
                                                        >
                                                          <span className="rv-tree-node-icon">
                                                            {col.isPrimaryKey ? (
                                                              <NvMiniPrimaryKey size={14} />
                                                            ) : (
                                                              <NvMiniColumn size={14} />
                                                            )}
                                                          </span>
                                                          <span className="rv-truncate">{col.name}</span>
                                                        </button>
                                                      );
                                                    })}

                                                    {/* 索引 (Indexes) */}
                                                    <button
                                                      type="button"
                                                      className={`rv-tree-subcat-row ${selectedTreeNodeKey === `${tableKey}:indexes` ? 'is-tree-selected' : ''}`}
                                                      title={`索引 (${tableIndexes.length})`}
                                                      onClick={() => toggleSub('indexes')}
                                                      onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                        setExplorerMenu({
                                                          x: e.clientX,
                                                          y: e.clientY,
                                                          items: [
                                                            {
                                                              id: 'sub-idx-add',
                                                              label: '添加索引',
                                                              onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'indexes'),
                                                            },
                                                            { id: 'sep-sub-idx', label: '', separator: true },
                                                            {
                                                              id: 'sub-idx-refresh',
                                                              label: '刷新',
                                                              onSelect: () => void handleRefreshCategory(conn, connGen, bucket.schema, 'indexes', true),
                                                            },
                                                          ],
                                                        });
                                                      }}
                                                    >
                                                      <span className={`rv-tree-chevron ${tableIndexes.length === 0 ? 'is-empty' : ''}`}>
                                                        {isSubOpen('indexes') ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                                                      </span>
                                                      <span className="rv-tree-node-icon"><NvMiniIndex size={15} /></span>
                                                      <span>索引</span>
                                                    </button>
                                                    {isSubOpen('indexes') && tableIndexes.map((idx) => {
                                                      const idxKey = `${tableKey}:idx:${idx.name}`;
                                                      return (
                                                        <button
                                                          key={idxKey}
                                                          type="button"
                                                          className={`rv-tree-leaf-row ${selectedTreeNodeKey === idxKey ? 'is-tree-selected' : ''}`}
                                                          title={`${idx.name} (${idx.columns.join(', ')})${idx.unique ? ' · UNIQUE' : ''}`}
                                                          onClick={() => {
                                                            setSelectedTreeNodeKey(idxKey);
                                                            openTab({
                                                              kind: 'object',
                                                              title: `索引 · ${idx.name}`,
                                                              connId: conn.id,
                                                              objectMeta: { kind: 'index', schema: bucket.schema, name: idx.name, tableName: idx.tableName },
                                                            });
                                                          }}
                                                          onContextMenu={(e) => {
                                                            e.preventDefault();
                                                            e.stopPropagation();
                                                            setSelectedTreeNodeKey(idxKey);
                                                            setExplorerMenu({
                                                              x: e.clientX,
                                                              y: e.clientY,
                                                              items: [
                                                                {
                                                                  id: 'idx-edit',
                                                                  label: '编辑索引',
                                                                  onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'indexes'),
                                                                },
                                                                {
                                                                  id: 'idx-add',
                                                                  label: '添加索引',
                                                                  onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'indexes'),
                                                                },
                                                                {
                                                                  id: 'idx-drop',
                                                                  label: '删除索引',
                                                                  danger: true,
                                                                  disabled: idx.isPrimary,
                                                                  onSelect: () => openDropPrompt({ kind: 'index', schema: bucket.schema, name: idx.name, tableName: idx.tableName }),
                                                                },
                                                                { id: 'sep-i-1', label: '', separator: true },
                                                                {
                                                                  id: 'idx-rename',
                                                                  label: '重命名',
                                                                  disabled: idx.isPrimary,
                                                                  onSelect: () =>
                                                                    openSidebarPrompt(
                                                                      {
                                                                        kind: 'rename-index',
                                                                        title: `重命名索引 · ${idx.name}`,
                                                                        conn,
                                                                        generation: connGen,
                                                                        schema: bucket.schema,
                                                                        tableName: tbl.name,
                                                                        targetName: idx.name,
                                                                      },
                                                                      idx.name,
                                                                    ),
                                                                },
                                                                { id: 'sep-i-2', label: '', separator: true },
                                                                {
                                                                  id: 'idx-refresh',
                                                                  label: '刷新',
                                                                  onSelect: () => void handleRefreshSingleObject(conn, connGen, 'index', bucket.schema, idx.name, idx.tableName).then((d) => { if (d) toast.success(`已刷新索引 ${idx.name}`); }),
                                                                },
                                                              ],
                                                            });
                                                          }}
                                                        >
                                                          <span className="rv-tree-node-icon"><NvMiniIndex size={14} /></span>
                                                          <span className="rv-truncate">{idx.name}</span>
                                                        </button>
                                                      );
                                                    })}

                                                    {/* 外键 (Foreign Keys) */}
                                                    <button
                                                      type="button"
                                                      className={`rv-tree-subcat-row ${selectedTreeNodeKey === `${tableKey}:fks` ? 'is-tree-selected' : ''}`}
                                                      title={`外键 (${tableFks.length})`}
                                                      onClick={() => toggleSub('fks')}
                                                      onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                        setExplorerMenu({
                                                          x: e.clientX,
                                                          y: e.clientY,
                                                          items: [
                                                            {
                                                              id: 'sub-fk-add',
                                                              label: '添加外键',
                                                              onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'fks'),
                                                            },
                                                            { id: 'sep-sub-fk', label: '', separator: true },
                                                            {
                                                              id: 'sub-fk-refresh',
                                                              label: '刷新',
                                                              onSelect: () => void refreshSchemaForConn(conn.id, connGen, true),
                                                            },
                                                          ],
                                                        });
                                                      }}
                                                    >
                                                      <span className={`rv-tree-chevron ${tableFks.length === 0 ? 'is-empty' : ''}`}>
                                                        {isSubOpen('fks') ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                                                      </span>
                                                      <span className="rv-tree-node-icon"><NvMiniForeignKey size={15} /></span>
                                                      <span>外键</span>
                                                    </button>
                                                    {isSubOpen('fks') && tableFks.map((fk, fkIdx) => {
                                                      const fkKey = `${tableKey}:fk:${fk.fromColumn}:${fk.toTable}:${fkIdx}`;
                                                      const fkName = `fk_${tbl.name}_${fk.fromColumn}`;
                                                      const fkLabel = `${fk.fromColumn} → ${fk.toTable}.${fk.toColumn}`;
                                                      return (
                                                        <button
                                                          key={fkKey}
                                                          type="button"
                                                          className={`rv-tree-leaf-row ${selectedTreeNodeKey === fkKey ? 'is-tree-selected' : ''}`}
                                                          title={`${fkLabel}${fk.onDelete ? ` · ON DELETE ${fk.onDelete}` : ''}`}
                                                          onClick={() => {
                                                            setSelectedTreeNodeKey(fkKey);
                                                            openTableWithDbEnsure(tbl.name, 'schema', 'fks');
                                                          }}
                                                          onContextMenu={(e) => {
                                                            e.preventDefault();
                                                            e.stopPropagation();
                                                            setSelectedTreeNodeKey(fkKey);
                                                            setExplorerMenu({
                                                              x: e.clientX,
                                                              y: e.clientY,
                                                              items: [
                                                                {
                                                                  id: 'fk-edit',
                                                                  label: '编辑外键',
                                                                  onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'fks'),
                                                                },
                                                                {
                                                                  id: 'fk-add',
                                                                  label: '添加外键',
                                                                  onSelect: () => openTableWithDbEnsure(tbl.name, 'schema', 'fks'),
                                                                },
                                                                {
                                                                  id: 'fk-drop',
                                                                  label: '删除外键',
                                                                  danger: true,
                                                                  onSelect: () =>
                                                                    openSidebarPrompt({
                                                                      kind: 'drop-fk',
                                                                      title: `删除外键 · ${fkName}`,
                                                                      conn,
                                                                      generation: connGen,
                                                                      schema: bucket.schema,
                                                                      tableName: tbl.name,
                                                                      targetName: fkName,
                                                                      danger: true,
                                                                    }),
                                                                },
                                                                { id: 'sep-fk-1', label: '', separator: true },
                                                                {
                                                                  id: 'fk-rename',
                                                                  label: '重命名',
                                                                  onSelect: () =>
                                                                    openSidebarPrompt(
                                                                      {
                                                                        kind: 'rename-fk',
                                                                        title: `重命名外键 · ${fkName}`,
                                                                        conn,
                                                                        generation: connGen,
                                                                        schema: bucket.schema,
                                                                        tableName: tbl.name,
                                                                        targetName: fkName,
                                                                      },
                                                                      fkName,
                                                                    ),
                                                                },
                                                                { id: 'sep-fk-2', label: '', separator: true },
                                                                {
                                                                  id: 'fk-refresh',
                                                                  label: '刷新',
                                                                  onSelect: () => void refreshSchemaForConn(conn.id, connGen, true),
                                                                },
                                                              ],
                                                            });
                                                          }}
                                                        >
                                                          <span className="rv-tree-node-icon"><NvMiniForeignKey size={14} /></span>
                                                          <span className="rv-truncate">{fkLabel}</span>
                                                        </button>
                                                      );
                                                    })}

                                                    {/* 检查 (Check Constraints) */}
                                                    <button
                                                      type="button"
                                                      className={`rv-tree-subcat-row ${selectedTreeNodeKey === `${tableKey}:checks` ? 'is-tree-selected' : ''}`}
                                                      title="检查约束"
                                                      onClick={() => toggleSub('checks')}
                                                      onDoubleClick={() => openTableWithDbEnsure(tbl.name, 'schema', 'checks')}
                                                      onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                        setExplorerMenu({
                                                          x: e.clientX,
                                                          y: e.clientY,
                                                          items: [
                                                            {
                                                              id: 'sub-chk-add',
                                                              label: '添加检查',
                                                              onSelect: () => {
                                                                openTableWithDbEnsure(tbl.name, 'schema', 'checks');
                                                              },
                                                            },
                                                            {
                                                              id: 'sub-chk-sql',
                                                              label: '生成 CHECK SQL 模板',
                                                              onSelect: () =>
                                                                openTab({
                                                                  kind: 'sql',
                                                                  title: `添加检查 · ${tbl.name}`,
                                                                  connId: conn.id,
                                                                  sqlText: buildCreateCheckTemplateSql(
                                                                    conn.engine,
                                                                    bucket.schema,
                                                                    tbl.name,
                                                                    tbl.columns[0]?.name,
                                                                  ),
                                                                }),
                                                            },
                                                            { id: 'sep-sub-chk', label: '', separator: true },
                                                            {
                                                              id: 'sub-chk-refresh',
                                                              label: '刷新',
                                                              onSelect: () => void refreshSchemaForConn(conn.id, connGen, true),
                                                            },
                                                          ],
                                                        });
                                                      }}
                                                    >
                                                      <span className="rv-tree-chevron is-empty">
                                                        {isSubOpen('checks') ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                                                      </span>
                                                      <span className="rv-tree-node-icon"><NvMiniCheck size={15} /></span>
                                                      <span>检查</span>
                                                    </button>

                                                    {/* 触发器 (Triggers) */}
                                                    <button
                                                      type="button"
                                                      className={`rv-tree-subcat-row ${selectedTreeNodeKey === `${tableKey}:triggers` ? 'is-tree-selected' : ''}`}
                                                      title={`触发器 (${tableTriggers.length})`}
                                                      onClick={() => toggleSub('triggers')}
                                                      onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                        setExplorerMenu({
                                                          x: e.clientX,
                                                          y: e.clientY,
                                                          items: [
                                                            {
                                                              id: 'sub-tr-add',
                                                              label: '添加触发器',
                                                              onSelect: () =>
                                                                openTab({
                                                                  kind: 'sql',
                                                                  title: `添加触发器 · ${tbl.name}`,
                                                                  connId: conn.id,
                                                                  sqlText: buildCreateTriggerTemplateSql(
                                                                    conn.engine,
                                                                    bucket.schema,
                                                                    tbl.name,
                                                                  ),
                                                                }),
                                                            },
                                                            { id: 'sep-sub-tr', label: '', separator: true },
                                                            {
                                                              id: 'sub-tr-refresh',
                                                              label: '刷新',
                                                              onSelect: () => void handleRefreshCategory(conn, connGen, bucket.schema, 'triggers', true),
                                                            },
                                                          ],
                                                        });
                                                      }}
                                                    >
                                                      <span className={`rv-tree-chevron ${tableTriggers.length === 0 ? 'is-empty' : ''}`}>
                                                        {isSubOpen('triggers') ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                                                      </span>
                                                      <span className="rv-tree-node-icon"><NvMiniTrigger size={15} /></span>
                                                      <span>触发器</span>
                                                    </button>
                                                    {isSubOpen('triggers') && tableTriggers.map((tr) => {
                                                      const trKey = `${tableKey}:tr:${tr.name}`;
                                                      return (
                                                        <button
                                                          key={trKey}
                                                          type="button"
                                                          className={`rv-tree-leaf-row ${selectedTreeNodeKey === trKey ? 'is-tree-selected' : ''}`}
                                                          title={`${tr.name}${tr.timing ? ` · ${tr.timing}` : ''}${tr.events.length ? ` ${tr.events.join('/')}` : ''}`}
                                                          onClick={() => {
                                                            setSelectedTreeNodeKey(trKey);
                                                            openTab({
                                                              kind: 'object',
                                                              title: `触发器 · ${tr.name}`,
                                                              connId: conn.id,
                                                              objectMeta: { kind: 'trigger', schema: bucket.schema, name: tr.name, tableName: tr.tableName },
                                                            });
                                                          }}
                                                          onContextMenu={(e) => {
                                                            e.preventDefault();
                                                            e.stopPropagation();
                                                            setSelectedTreeNodeKey(trKey);
                                                            setExplorerMenu({
                                                              x: e.clientX,
                                                              y: e.clientY,
                                                              items: [
                                                                {
                                                                  id: 'tr-open',
                                                                  label: '编辑触发器',
                                                                  onSelect: () => openTab({ kind: 'object', title: `触发器 · ${tr.name}`, connId: conn.id, objectMeta: { kind: 'trigger', schema: bucket.schema, name: tr.name, tableName: tr.tableName } }),
                                                                },
                                                                {
                                                                  id: 'tr-add',
                                                                  label: '添加触发器',
                                                                  onSelect: () =>
                                                                    openTab({
                                                                      kind: 'sql',
                                                                      title: `添加触发器 · ${tbl.name}`,
                                                                      connId: conn.id,
                                                                      sqlText: buildCreateTriggerTemplateSql(
                                                                        conn.engine,
                                                                        bucket.schema,
                                                                        tbl.name,
                                                                      ),
                                                                    }),
                                                                },
                                                                {
                                                                  id: 'tr-drop',
                                                                  label: '删除触发器',
                                                                  danger: true,
                                                                  onSelect: () => openDropPrompt({ kind: 'trigger', schema: bucket.schema, name: tr.name, tableName: tr.tableName }),
                                                                },
                                                                { id: 'sep-tr-1', label: '', separator: true },
                                                                {
                                                                  id: 'tr-copy-ddl',
                                                                  label: '复制 DDL',
                                                                  onSelect: () => copyObjectDdl('trigger', bucket.schema, tr.name, tr.tableName),
                                                                },
                                                                { id: 'sep-tr-2', label: '', separator: true },
                                                                {
                                                                  id: 'tr-refresh',
                                                                  label: '刷新',
                                                                  onSelect: () => void handleRefreshSingleObject(conn, connGen, 'trigger', bucket.schema, tr.name, tr.tableName).then((d) => { if (d) toast.success(`已刷新触发器 ${tr.name}`); }),
                                                                },
                                                              ],
                                                            });
                                                          }}
                                                        >
                                                          <span className="rv-tree-node-icon"><NvMiniTrigger size={14} /></span>
                                                          <span className="rv-truncate">{tr.name}</span>
                                                        </button>
                                                      );
                                                    })}
                                                  </>
                                                )}
                                              </div>
                                            );
                                          })}

                                          {open && cat.key === 'views' && bucket.views.map((v) => {
                                            const viewKey = `${schemaKey}:view:${v.name}`;
                                            return (
                                              <div
                                                key={`${conn.id}-${bucket.schema}-view-${v.name}`}
                                                className={`rv-tree-table-row ${selectedTreeNodeKey === viewKey ? 'is-tree-selected' : ''}`}
                                                onClick={() => {
                                                  setExplorerConnId(conn.id);
                                                  setObjectsActiveSchema(bucket.schema);
                                                  setObjectsSelectedTable(null);
                                                  setObjectsCategory('views');
                                                  setSelectedTreeNodeKey(viewKey);
                                                  openTab({
                                                    kind: 'object',
                                                    title: `视图 · ${v.name}`,
                                                    connId: conn.id,
                                                    objectMeta: { kind: 'view', schema: bucket.schema, name: v.name },
                                                  });
                                                }}
                                                onContextMenu={(e) => {
                                                  e.preventDefault();
                                                  e.stopPropagation();
                                                  setExplorerMenu({
                                                    x: e.clientX,
                                                    y: e.clientY,
                                                    items: [
                                                      {
                                                        id: 'view-open-data',
                                                        label: '打开视图',
                                                        onSelect: () => openTab({ kind: 'grid', title: v.name, connId: conn.id, tableName: v.name }),
                                                      },
                                                      {
                                                        id: 'view-ddl',
                                                        label: '设计视图 / 查看 DDL',
                                                        onSelect: () => openTab({ kind: 'object', title: `视图 · ${v.name}`, connId: conn.id, objectMeta: { kind: 'view', schema: bucket.schema, name: v.name } }),
                                                      },
                                                      { id: 'sep-v-1', label: '', separator: true },
                                                      {
                                                        id: 'view-drop',
                                                        label: '删除视图',
                                                        danger: true,
                                                        onSelect: () => openDropPrompt({ kind: 'view', schema: bucket.schema, name: v.name, isMaterialized: v.isMaterialized }),
                                                      },
                                                      { id: 'sep-v-2', label: '', separator: true },
                                                      {
                                                        id: 'view-copy-ddl',
                                                        label: '复制 DDL',
                                                        onSelect: () => copyObjectDdl('view', bucket.schema, v.name),
                                                      },
                                                      { id: 'sep-v-3', label: '', separator: true },
                                                      {
                                                        id: 'view-refresh',
                                                        label: '刷新',
                                                        onSelect: () => void handleRefreshSingleObject(conn, connGen, 'view', bucket.schema, v.name).then((d) => { if (d) toast.success(`已刷新视图 ${v.name}`); }),
                                                      },
                                                    ],
                                                  });
                                                }}
                                              >
                                                <span className="rv-tree-chevron is-empty" />
                                                <span className="rv-tree-node-icon is-view">
                                                  <NvMiniView size={15} />
                                                </span>
                                                <span className="rv-truncate">{v.name}</span>
                                                {v.matchHint && <span className="rv-tree-match-hint mono">{v.matchHint}</span>}
                                              </div>
                                            );
                                          })}

                                          {open && cat.key === 'routines' && bucket.routines.map((rt) => {
                                            const rtKey = `${schemaKey}:rt:${rt.kind}:${rt.name}`;
                                            return (
                                              <div
                                                key={`${conn.id}-${bucket.schema}-rt-${rt.kind}-${rt.name}`}
                                                className={`rv-tree-table-row ${selectedTreeNodeKey === rtKey ? 'is-tree-selected' : ''}`}
                                                onClick={() => {
                                                  setExplorerConnId(conn.id);
                                                  setObjectsActiveSchema(bucket.schema);
                                                  setObjectsSelectedTable(null);
                                                  setObjectsCategory('functions');
                                                  setSelectedTreeNodeKey(rtKey);
                                                  openTab({
                                                    kind: 'object',
                                                    title: `${rt.kind === 'procedure' ? '过程' : '函数'} · ${rt.name}`,
                                                    connId: conn.id,
                                                    objectMeta: { kind: rt.kind, schema: bucket.schema, name: rt.name },
                                                  });
                                                }}
                                                onContextMenu={(e) => {
                                                  e.preventDefault();
                                                  e.stopPropagation();
                                                  setExplorerMenu({
                                                    x: e.clientX,
                                                    y: e.clientY,
                                                    items: [
                                                      {
                                                        id: 'rt-open',
                                                        label: `设计${rt.kind === 'procedure' ? '存储过程' : '函数'} / 查看源码`,
                                                        onSelect: () => openTab({ kind: 'object', title: `${rt.kind === 'procedure' ? '过程' : '函数'} · ${rt.name}`, connId: conn.id, objectMeta: { kind: rt.kind, schema: bucket.schema, name: rt.name } }),
                                                      },
                                                      {
                                                        id: 'rt-copy-ddl',
                                                        label: '复制 DDL',
                                                        onSelect: () => copyObjectDdl(rt.kind, bucket.schema, rt.name),
                                                      },
                                                      { id: 'sep-rt-1', label: '', separator: true },
                                                      {
                                                        id: 'rt-drop',
                                                        label: `删除${rt.kind === 'procedure' ? '存储过程' : '函数'}`,
                                                        danger: true,
                                                        onSelect: () => openDropPrompt({ kind: rt.kind, schema: bucket.schema, name: rt.name }),
                                                      },
                                                      { id: 'sep-rt-2', label: '', separator: true },
                                                      {
                                                        id: 'rt-refresh',
                                                        label: '刷新',
                                                        onSelect: () => void handleRefreshSingleObject(conn, connGen, rt.kind, bucket.schema, rt.name).then((d) => { if (d) toast.success(`已刷新 ${rt.name}`); }),
                                                      },
                                                    ],
                                                  });
                                                }}
                                              >
                                                <span className="rv-tree-chevron is-empty" />
                                                <span className="rv-tree-node-icon is-routine">
                                                  <NvMiniFunction size={15} />
                                                </span>
                                                <span className="rv-truncate">{rt.name}</span>
                                              </div>
                                            );
                                          })}

                                          {open && cat.key === 'queries' && connSavedQueries.map((sq) => {
                                            const sqKey = `${schemaKey}:sq:${sq.id}`;
                                            return (
                                              <div
                                                key={sqKey}
                                                className={`rv-tree-table-row ${selectedTreeNodeKey === sqKey ? 'is-tree-selected' : ''}`}
                                                title={sq.title}
                                                onClick={() => {
                                                  setExplorerConnId(conn.id);
                                                  setObjectsActiveSchema(bucket.schema);
                                                  setObjectsSelectedTable(null);
                                                  setObjectsCategory('queries');
                                                  setSelectedTreeNodeKey(sqKey);
                                                  openTab({
                                                    kind: 'sql',
                                                    title: sq.title,
                                                    connId: conn.id,
                                                    sqlText: sq.sqlText,
                                                    savedQueryId: sq.id,
                                                  });
                                                }}
                                                onContextMenu={(e) => {
                                                  e.preventDefault();
                                                  e.stopPropagation();
                                                  setSelectedTreeNodeKey(sqKey);
                                                  setExplorerMenu({
                                                    x: e.clientX,
                                                    y: e.clientY,
                                                    items: [
                                                      {
                                                        id: 'sq-open',
                                                        label: '打开查询',
                                                        onSelect: () =>
                                                          openTab({
                                                            kind: 'sql',
                                                            title: sq.title,
                                                            connId: conn.id,
                                                            sqlText: sq.sqlText,
                                                            savedQueryId: sq.id,
                                                          }),
                                                      },
                                                      {
                                                        id: 'sq-new',
                                                        label: '新建查询',
                                                        onSelect: () => openNewSqlTab(conn.id),
                                                      },
                                                      { id: 'sep-sq-1', label: '', separator: true },
                                                      {
                                                        id: 'sq-copy',
                                                        label: '复制',
                                                        onSelect: () => {
                                                          setCopiedSidebarObj({
                                                            kind: 'query',
                                                            connId: conn.id,
                                                            engine: conn.engine,
                                                            schema: bucket.schema,
                                                            name: sq.title,
                                                            sqlText: sq.sqlText,
                                                          });
                                                          void navigator.clipboard
                                                            ?.writeText(sq.sqlText)
                                                            .then(() => toast.success(`已复制查询「${sq.title}」`));
                                                        },
                                                      },
                                                      {
                                                        id: 'sq-rename',
                                                        label: '重命名',
                                                        onSelect: () =>
                                                          openSidebarPrompt(
                                                            {
                                                              kind: 'rename-query',
                                                              title: `重命名查询 · ${sq.title}`,
                                                              conn,
                                                              generation: connGen,
                                                              savedQuery: sq,
                                                            },
                                                            sq.title,
                                                          ),
                                                      },
                                                      {
                                                        id: 'sq-delete',
                                                        label: '删除查询',
                                                        danger: true,
                                                        onSelect: () => {
                                                          if (!isTauriRuntime) {
                                                            setSavedQueries((prev) => prev.filter((item) => item.id !== sq.id));
                                                            toast.success(`已删除查询「${sq.title}」`);
                                                            return;
                                                          }
                                                          void deleteSavedQuery(sq.id)
                                                            .then(() => {
                                                              void refreshSavedQueries();
                                                              toast.success(`已删除查询「${sq.title}」`);
                                                            })
                                                            .catch((err) => toast.error(`删除失败: ${formatIpcError(err)}`));
                                                        },
                                                      },
                                                      { id: 'sep-sq-2', label: '', separator: true },
                                                      {
                                                        id: 'sq-refresh',
                                                        label: '刷新',
                                                        onSelect: () => void refreshSavedQueries(),
                                                      },
                                                    ],
                                                  });
                                                }}
                                              >
                                                <span className="rv-tree-chevron is-empty" />
                                                <span className="rv-tree-node-icon">
                                                  <NvMiniQuery size={15} />
                                                </span>
                                                <span className="rv-truncate">{sq.title}</span>
                                              </div>
                                            );
                                          })}
                                        </div>
                                      );
                                    })}
                              </div>
                            );
                          });
                        })())}
                    </div>
                  );
                  };

                  return (
                    <>
                      {grouped.favorites.length > 0 && (
                        <div className="rv-tree-category">
                          <div className="rv-tree-category-header">
                            <IconStar size={11} filled />
                            <span>收藏</span>
                            <span className="mono">{grouped.favorites.length}</span>
                          </div>
                          {grouped.favorites.map((c) => renderConnNode(c, 'fav'))}
                        </div>
                      )}
                      {grouped.groups.map((grp) => {
                        const grpCollapsed = Boolean(collapsedGroups[grp.name]) && !treeSearch.trim();
                        return (
                          <div key={`grp-${grp.name}`} className="rv-tree-category">
                            <button
                              type="button"
                              className="rv-tree-category-header is-clickable"
                              onClick={() =>
                                setCollapsedGroups((prev) => ({
                                  ...prev,
                                  [grp.name]: !prev[grp.name],
                                }))
                              }
                            >
                              {grpCollapsed ? <IconFolder size={12} /> : <IconFolderOpen size={12} />}
                              <span className="rv-truncate">{grp.name}</span>
                              <span className="mono">{grp.items.length}</span>
                            </button>
                            {!grpCollapsed && grp.items.map((c) => renderConnNode(c, grp.name))}
                          </div>
                        );
                      })}
                      {grouped.ungrouped.map((c) => renderConnNode(c, 'ungrouped'))}
                    </>
                  );
                })()}
              </div>

              {/* Navicat-style Bottom Pinned Explorer Search & Utility Bar */}
              <div className="rv-sidebar-footer">
                <div className="rv-sidebar-footer-search">
                  <IconSearch size={12} />
                  <input
                    className="rv-search-input"
                    placeholder="搜索"
                    aria-label="搜索连接与对象"
                    value={treeSearch}
                    onChange={(e) => setTreeSearch(e.target.value)}
                  />
                  {treeSearch && (
                    <button
                      type="button"
                      className="rv-icon-btn-xs"
                      title="清空搜索"
                      aria-label="清空搜索"
                      onClick={() => setTreeSearch('')}
                    >
                      <IconX size={11} />
                    </button>
                  )}
                </div>
                <div className="rv-sidebar-footer-icons">
                  <button
                    type="button"
                    className={`rv-icon-btn-xs ${explorerOnlyFavorites ? 'is-active' : ''}`}
                    title={explorerOnlyFavorites ? '显示全部连接' : '仅显示收藏连接'}
                    aria-label={explorerOnlyFavorites ? '显示全部连接' : '仅显示收藏连接'}
                    aria-pressed={explorerOnlyFavorites}
                    onClick={() => setExplorerOnlyFavorites((v) => !v)}
                  >
                    <IconStar size={12} filled={explorerOnlyFavorites} />
                  </button>
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    title="全部收起连接节点"
                    aria-label="全部收起连接节点"
                    onClick={() => {
                      const next: Record<string, boolean> = {};
                      for (const id of Object.keys(connectionsById)) next[id] = true;
                      setCollapsedConns(next);
                    }}
                  >
                    <IconChevronsUp size={12} />
                  </button>
                </div>
              </div>
            </>
          ) : railPanel === 'saved' ? (
            <>
              <div className="rv-sidebar-top">
                <div className="rv-sidebar-header">
                  <span className="rv-sidebar-heading">已保存的查询</span>
                  <span className="rv-muted mono">{savedQueries.length}</span>
                </div>
                <div className="rv-search-box">
                  <IconSearch size={12} />
                  <input
                    className="rv-search-input"
                    placeholder="搜索标题、文件夹或 SQL..."
                    value={savedQuerySearch}
                    onChange={(e) => setSavedQuerySearch(e.target.value)}
                  />
                </div>
              </div>
              <div className="rv-sidebar-scroll" onContextMenu={(e) => e.preventDefault()}>
                {(() => {
                  const groupedSq = groupSavedQueries(savedQueries, savedQuerySearch);
                  if (groupedSq.totalMatched === 0) {
                    return (
                      <div className="rv-grid-empty" style={{ padding: '24px 8px', fontSize: 12 }}>
                        {savedQueries.length === 0
                          ? '尚无已保存查询（可在 SQL 控制台点击「保存」）'
                          : '无匹配的已保存查询'}
                      </div>
                    );
                  }
                  const renderSavedRow = (sq: SavedQueryDto, keyPrefix: string) => (
                    <div
                      key={`${keyPrefix}-${sq.id}`}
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
                        style={{ justifyContent: 'space-between', color: 'var(--text-primary)', gap: 4 }}
                      >
                        <strong className="rv-truncate" style={{ fontSize: 12, flex: 1 }}>
                          {sq.title}
                        </strong>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title={sq.pinned ? '取消置顶' : '置顶查询'}
                            onClick={(e) => {
                              e.stopPropagation();
                              void saveNamedQuery({
                                id: sq.id,
                                connId: sq.connId ?? null,
                                title: sq.title,
                                sqlText: sq.sqlText,
                                pinned: !sq.pinned,
                              })
                                .then(() => void refreshSavedQueries())
                                .catch((err) => toast.error(`更新置顶失败: ${formatIpcError(err)}`));
                            }}
                          >
                            <IconStar size={11} filled={sq.pinned} />
                          </button>
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="设置文件夹"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingSavedFolder({ query: sq, folderInput: sq.folder ?? '' });
                            }}
                          >
                            <IconFolder size={11} />
                          </button>
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="删除已保存查询"
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteSavedQuery(sq.id)
                                .then(() => {
                                  toast.info(`已删除查询「${sq.title}」`);
                                  if (isTauriRuntime) {
                                    void refreshSavedQueries();
                                  }
                                })
                                .catch((err) => toast.error(`删除失败: ${formatIpcError(err)}`));
                            }}
                          >
                            <IconTrash size={11} />
                          </button>
                        </div>
                      </div>
                      <div className="rv-history-sql mono rv-truncate" title={sq.sqlText}>
                        {sq.sqlText}
                      </div>
                    </div>
                  );

                  return (
                    <>
                      {editingSavedFolder && (
                        <form
                          className="rv-ops-preview-box"
                          style={{ margin: '6px 6px 10px' }}
                          onSubmit={(e) => {
                            e.preventDefault();
                            const target = editingSavedFolder.query;
                            const nextFolder = editingSavedFolder.folderInput.trim() || null;
                            void saveNamedQuery({
                              id: target.id,
                              connId: target.connId ?? null,
                              title: target.title,
                              sqlText: target.sqlText,
                              folder: nextFolder,
                            })
                              .then(() => {
                                toast.success(
                                  nextFolder
                                    ? `已将「${target.title}」移入文件夹「${nextFolder}」`
                                    : `已移出「${target.title}」的文件夹`,
                                );
                                setEditingSavedFolder(null);
                                void refreshSavedQueries();
                              })
                              .catch((err) => toast.error(`更新文件夹失败: ${formatIpcError(err)}`));
                          }}
                        >
                          <span style={{ fontSize: 11 }}>
                            设置「{editingSavedFolder.query.title}」文件夹（留空移出）
                          </span>
                          <input
                            type="text"
                            className="rv-input"
                            style={{ fontSize: 12 }}
                            value={editingSavedFolder.folderInput}
                            onChange={(e) =>
                              setEditingSavedFolder((prev) =>
                                prev ? { ...prev, folderInput: e.target.value } : null,
                              )
                            }
                            placeholder="例如 运营报表 / 运维巡检"
                            autoFocus
                          />
                          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => setEditingSavedFolder(null)}
                            >
                              取消
                            </button>
                            <button type="submit" className="btn btn-sm btn-primary">
                              保存
                            </button>
                          </div>
                        </form>
                      )}

                      {groupedSq.pinned.length > 0 && (
                        <div className="rv-tree-category">
                          <div className="rv-tree-category-header">
                            <IconStar size={11} filled />
                            <span>已置顶</span>
                            <span className="mono">{groupedSq.pinned.length}</span>
                          </div>
                          {groupedSq.pinned.map((sq) => renderSavedRow(sq, 'pin'))}
                        </div>
                      )}

                      {groupedSq.folders.map((folder) => {
                        const collapsed =
                          Boolean(collapsedSavedFolders[folder.name]) && !savedQuerySearch.trim();
                        return (
                          <div key={`sq-folder-${folder.name}`} className="rv-tree-category">
                            <button
                              type="button"
                              className="rv-tree-category-header is-clickable"
                              onClick={() =>
                                setCollapsedSavedFolders((prev) => ({
                                  ...prev,
                                  [folder.name]: !prev[folder.name],
                                }))
                              }
                            >
                              {collapsed ? <IconFolder size={12} /> : <IconFolderOpen size={12} />}
                              <span className="rv-truncate">{folder.name}</span>
                              <span className="mono">{folder.items.length}</span>
                            </button>
                            {!collapsed &&
                              folder.items.map((sq) => renderSavedRow(sq, `fld-${folder.name}`))}
                          </div>
                        );
                      })}

                      {groupedSq.unfiled.length > 0 && (
                        <div className="rv-tree-category">
                          {(groupedSq.pinned.length > 0 || groupedSq.folders.length > 0) && (
                            <div className="rv-tree-category-header">
                              <IconBookmark size={11} />
                              <span>未分组</span>
                              <span className="mono">{groupedSq.unfiled.length}</span>
                            </div>
                          )}
                          {groupedSq.unfiled.map((sq) => renderSavedRow(sq, 'unfiled'))}
                        </div>
                      )}
                    </>
                  );
                })()}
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
              <div className="rv-sidebar-scroll" onContextMenu={(e) => e.preventDefault()}>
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
                          sqlReview: 'history',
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

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整左侧边栏宽度"
          aria-valuemin={LEFT_SIDEBAR_MIN}
          aria-valuemax={SIDEBAR_MAX}
          aria-valuenow={leftSidebarWidth}
          tabIndex={0}
          title="左右拖拽调整侧边栏宽度（双击恢复默认）"
          className={`rv-pane-resizer ${resizingPane === 'left' ? 'is-dragging' : ''}`}
          onMouseDown={(e) => startSidebarResize('left', e)}
          onDoubleClick={() => resetSidebarWidth('left')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault();
              const delta = e.key === 'ArrowRight' ? 12 : -12;
              setLeftSidebarWidth((prev) => {
                const next = clampSidebarWidth(prev + delta, LEFT_SIDEBAR_MIN, LEFT_SIDEBAR_DEFAULT);
                try {
                  window.localStorage.setItem(LEFT_SIDEBAR_STORAGE_KEY, String(next));
                } catch {}
                return next;
              });
            } else if (e.key === 'Home') {
              e.preventDefault();
              resetSidebarWidth('left');
            }
          }}
        />

        {/* Main Workspace */}
        <main className="rv-workspace">
          {(() => {
            const distinctTabConnIds = new Set(tabs.map((t) => t.connId));
            const hasMultiConnTabs = distinctTabConnIds.size > 1;
            const renderTabIcon = (kind: TabView['kind']) =>
              kind === 'grid' ? (
                <NvMiniTable size={13} />
              ) : kind === 'sql' ? (
                <NvMiniQuery size={13} />
              ) : kind === 'schema' ? (
                <IconColumns size={12} />
              ) : kind === 'object' ? (
                <IconFileCode size={12} />
              ) : kind === 'er' ? (
                <IconShare2 size={12} />
              ) : kind === 'diff' ? (
                <IconGitCompare size={12} />
              ) : kind === 'redis' ? (
                <IconLayers size={12} />
              ) : (
                <IconActivity size={12} />
              );

            return (
              <div className="rv-tabbar-wrap">
                <div
                  ref={tabbarRef}
                  className="rv-tabbar"
                  role="tablist"
                  onWheel={(e) => {
                    const el = tabbarRef.current;
                    if (!el || el.scrollWidth <= el.clientWidth) return;
                    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                      el.scrollLeft += e.deltaY;
                    }
                  }}
                  onDoubleClick={(e) => {
                    if (e.target === e.currentTarget) {
                      openNewSqlTab();
                    }
                  }}
                  onContextMenu={(e) => {
                    if (e.target !== e.currentTarget) return;
                    e.preventDefault();
                    setExplorerMenu({
                      x: e.clientX,
                      y: e.clientY,
                      items: [
                        {
                          id: 'tabbar-new-sql',
                          label: '新建 SQL 查询',
                          shortcut: 'Ctrl+T',
                          onSelect: () => openNewSqlTab(),
                        },
                        { id: 'sep-tabbar-1', label: '', separator: true },
                        {
                          id: 'tabbar-close-all',
                          label: '关闭全部标签页',
                          danger: true,
                          disabled: tabs.length === 0,
                          onSelect: () => {
                            if (activeTab) void requestBatchCloseTabs(activeTab.id, 'all');
                          },
                        },
                      ],
                    });
                  }}
                >
                  {/* Permanently Pinned Navicat "对象 (Objects)" Tab */}
                  <div
                    role="tab"
                    tabIndex={0}
                    aria-selected={objectsViewActive || !activeTab}
                    title="对象浏览器（表 / 视图 / 函数 / 索引 / 触发器 / 查询）"
                    className={`rv-tab is-pinned-objects ${objectsViewActive || !activeTab ? 'is-active' : ''}`}
                    onClick={() => {
                      if (activeTab?.tableName && objectsCategory === 'tables') {
                        setObjectsSelectedTable(activeTab.tableName);
                      }
                      setObjectsViewActive(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        if (activeTab?.tableName && objectsCategory === 'tables') {
                          setObjectsSelectedTable(activeTab.tableName);
                        }
                        setObjectsViewActive(true);
                      }
                    }}
                  >
                    <span className="rv-tab-icon is-objects">
                      <NvIconObjects size={13} />
                    </span>
                    <span className="rv-tab-title">对象</span>
                  </div>

                  {tabs.map((tab, tabIndex) => {
                    const isActive = !objectsViewActive && activeTab?.id === tab.id;
                    const isDirty = (dirtyTabs[tab.id] ?? 0) > 0;
                    const tabConn = connectionsById[tab.connId];
                    const tabConnState: ConnectionState =
                      tabConn?.state ?? (isTauriRuntime ? 'closed' : 'ready');
                    const isDisconnectedTab =
                      tabConnState === 'closed' || tabConnState === 'degraded';
                    const isProdTab = tabConn?.environment === 'PROD';
                    const connDisplayName = tabConn?.name ?? tab.connId;
                    const showConnTag =
                      Boolean(tabConn) &&
                      (hasMultiConnTabs || isProdTab) &&
                      !tab.title.toLowerCase().includes(connDisplayName.toLowerCase());
                    const tabTooltip = tabConn
                      ? `${tab.title} · ${tabConn.name}${tabConn.database ? ` (${tabConn.database})` : ''} · ${tabConn.environment}${
                          tabConnState === 'closed'
                            ? ' · 未连接'
                            : tabConnState === 'degraded'
                              ? ' · 离线'
                              : tabConnState === 'connecting'
                                ? ' · 连接中'
                                : ''
                        }`
                      : tab.title;
                    const isDragBefore =
                      dragOverTab?.id === tab.id && dragOverTab.edge === 'before';
                    const isDragAfter =
                      dragOverTab?.id === tab.id && dragOverTab.edge === 'after';

                    return (
                      <div
                        key={tab.id}
                        data-tab-id={tab.id}
                        role="tab"
                        aria-selected={isActive}
                        title={tabTooltip}
                        draggable
                        className={[
                          'rv-tab',
                          isActive ? 'is-active' : '',
                          isProdTab ? 'is-prod-tab' : '',
                          isDirty ? 'is-dirty' : '',
                          isDisconnectedTab ? 'is-disconnected' : '',
                          draggingTabId === tab.id ? 'is-dragging' : '',
                          isDragBefore ? 'is-drag-over-before' : '',
                          isDragAfter ? 'is-drag-over-after' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        onClick={() => {
                          setObjectsViewActive(false);
                          setActiveTab(tab.id);
                        }}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            requestCloseTab(tab.id);
                          }
                        }}
                        onDragStart={(e) => {
                          setDraggingTabId(tab.id);
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', tab.id);
                        }}
                        onDragOver={(e) => {
                          if (!draggingTabId || draggingTabId === tab.id) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          const rect = e.currentTarget.getBoundingClientRect();
                          const edge: 'before' | 'after' =
                            e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                          setDragOverTab((prev) =>
                            prev && prev.id === tab.id && prev.edge === edge
                              ? prev
                              : { id: tab.id, edge },
                          );
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const srcId = draggingTabId || e.dataTransfer.getData('text/plain');
                          if (srcId && srcId !== tab.id) {
                            const fromIdx = tabs.findIndex((t) => t.id === srcId);
                            const baseToIdx = tabs.findIndex((t) => t.id === tab.id);
                            if (fromIdx !== -1 && baseToIdx !== -1) {
                              let targetIdx =
                                dragOverTab?.edge === 'after' ? baseToIdx + 1 : baseToIdx;
                              if (fromIdx < targetIdx) targetIdx -= 1;
                              reorderTab(fromIdx, Math.max(0, Math.min(targetIdx, tabs.length - 1)));
                            }
                          }
                          setDraggingTabId(null);
                          setDragOverTab(null);
                        }}
                        onDragEnd={() => {
                          setDraggingTabId(null);
                          setDragOverTab(null);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const canCloseOthers = tabs.length > 1;
                          const canCloseRight = tabIndex < tabs.length - 1;
                          const canCloseLeft = tabIndex > 0;
                          const canDuplicate = tab.kind === 'sql' || tab.kind === 'grid';
                          setExplorerMenu({
                            x: e.clientX,
                            y: e.clientY,
                            items: [
                              {
                                id: 'tab-close-current',
                                label: '关闭当前标签页',
                                shortcut: isActive ? 'Ctrl+W' : undefined,
                                onSelect: () => requestCloseTab(tab.id),
                              },
                              ...(canDuplicate
                                ? [
                                    {
                                      id: 'tab-duplicate',
                                      label: '复制标签页',
                                      onSelect: () => {
                                        openTab({
                                          kind: tab.kind,
                                          title: `${tab.title} (副本)`,
                                          connId: tab.connId,
                                          tableName: tab.tableName,
                                          sqlText: tab.sqlText,
                                          sqlReview: tab.sqlReview,
                                        });
                                      },
                                    },
                                  ]
                                : []),
                              { id: 'sep-tab-1', label: '', separator: true },
                              {
                                id: 'tab-close-others',
                                label: '关闭其他标签页',
                                disabled: !canCloseOthers,
                                onSelect: () => void requestBatchCloseTabs(tab.id, 'other'),
                              },
                              {
                                id: 'tab-close-right',
                                label: '关闭右侧标签页',
                                disabled: !canCloseRight,
                                onSelect: () => void requestBatchCloseTabs(tab.id, 'right'),
                              },
                              {
                                id: 'tab-close-left',
                                label: '关闭左侧标签页',
                                disabled: !canCloseLeft,
                                onSelect: () => void requestBatchCloseTabs(tab.id, 'left'),
                              },
                              { id: 'sep-tab-2', label: '', separator: true },
                              {
                                id: 'tab-close-all',
                                label: '关闭全部标签页',
                                danger: true,
                                disabled: tabs.length === 0,
                                onSelect: () => void requestBatchCloseTabs(tab.id, 'all'),
                              },
                            ],
                          });
                        }}
                      >
                        <span className={`rv-tab-icon is-${tab.kind}`}>
                          {renderTabIcon(tab.kind)}
                        </span>
                        <span className="rv-tab-title">{tab.title}</span>
                        {showConnTag && (
                          <span
                            className={`rv-tab-conn-tag mono ${isProdTab ? 'is-prod' : ''}`}
                          >
                            {isProdTab ? 'PROD' : connDisplayName}
                          </span>
                        )}
                        <span className="rv-tab-action-slot">
                          {isDirty && (
                            <span className="rv-tab-dirty-dot" title="存在未提交暂存变更" />
                          )}
                          <button
                            type="button"
                            className="rv-tab-close"
                            aria-label={`关闭 ${tab.title}`}
                            title="关闭标签页（中键也可关闭）"
                            onClick={(e) => {
                              e.stopPropagation();
                              requestCloseTab(tab.id);
                            }}
                          >
                            <IconX size={11} />
                          </button>
                        </span>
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

                {tabs.length > 1 && (
                  <div className="rv-tabbar-end" ref={tabListPopoverRef}>
                    <button
                      type="button"
                      className={`rv-tab-list-btn mono ${tabListOpen ? 'is-open' : ''}`}
                      title="查看全部打开的标签页"
                      aria-label="打开的标签页列表"
                      aria-expanded={tabListOpen}
                      onClick={() => setTabListOpen((v) => !v)}
                    >
                      <span>{tabs.length}</span>
                      <IconChevronDown size={11} />
                    </button>

                    {tabListOpen && (
                      <div className="rv-tab-popover" role="menu">
                        <div className="rv-tab-popover-header">
                          <span>已打开标签页</span>
                          <span className="mono">{tabs.length}</span>
                        </div>
                        <div className="rv-tab-popover-list">
                          {tabs.map((tab) => {
                            const isActive = activeTab?.id === tab.id;
                            const isDirty = (dirtyTabs[tab.id] ?? 0) > 0;
                            const tabConn = connectionsById[tab.connId];
                            const tabConnState: ConnectionState =
                              tabConn?.state ?? (isTauriRuntime ? 'closed' : 'ready');
                            return (
                              <div
                                key={`pop-${tab.id}`}
                                role="menuitem"
                                className={`rv-tab-popover-item ${isActive ? 'is-active' : ''}`}
                                onClick={() => {
                                  setObjectsViewActive(false);
                                  setActiveTab(tab.id);
                                  setTabListOpen(false);
                                }}
                              >
                                <span className={`rv-tab-icon is-${tab.kind}`}>
                                  {renderTabIcon(tab.kind)}
                                </span>
                                <div className="rv-tab-popover-meta">
                                  <span className="rv-truncate">{tab.title}</span>
                                  <span className="rv-tab-popover-sub mono">
                                    <span className="rv-truncate">{tabConn?.name ?? tab.connId}</span>
                                    {tabConnState === 'closed' && <span className="rv-tab-popover-status">· 未连接</span>}
                                    {tabConnState === 'degraded' && <span className="rv-tab-popover-status">· 离线</span>}
                                    {isDirty && <span className="rv-tab-popover-status">· 未提交</span>}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  className="rv-tab-popover-close"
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
                        </div>
                        <div className="rv-tab-popover-footer">
                          <button
                            type="button"
                            className="rv-tab-popover-action"
                            onClick={() => {
                              openNewSqlTab();
                              setTabListOpen(false);
                            }}
                          >
                            + 新建 SQL
                          </button>
                          <div style={{ display: 'inline-flex', gap: 2 }}>
                            {tabs.length > 1 && activeTab && (
                              <button
                                type="button"
                                className="rv-tab-popover-action"
                                onClick={() => {
                                  void requestBatchCloseTabs(activeTab.id, 'other');
                                  setTabListOpen(false);
                                }}
                              >
                                关闭其他
                              </button>
                            )}
                            {activeTab && (
                              <button
                                type="button"
                                className="rv-tab-popover-action is-danger"
                                onClick={() => {
                                  void requestBatchCloseTabs(activeTab.id, 'all');
                                  setTabListOpen(false);
                                }}
                              >
                                全部关闭
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

          <div className="rv-pane">
            {objectsViewActive || !activeTab ? (
              <ObjectsBrowserPane
                activeConn={activeConn}
                connectionState={activeConnState}
                readOnly={effectiveReadOnly}
                activeSchema={objectsActiveSchema}
                schemaSnapshot={activeConn ? schemasByConnId[activeConn.id] ?? null : null}
                savedQueries={savedQueries}
                category={objectsCategory}
                onChangeCategory={setObjectsCategory}
                selectedTableName={objectsSelectedTable}
                onSelectTable={(tblName) => {
                  setObjectsSelectedTable(tblName);
                  if (tblName && activeConn) {
                    const schema =
                      objectsActiveSchema ||
                      (activeConn.engine === 'sqlite'
                        ? 'main'
                        : activeConn.database || activeConn.defaultSchema) ||
                      'main';
                    setSelectedTreeNodeKey(`${activeConn.id}:${schema}:tbl:${tblName}`);
                  }
                }}
                onConnectConnection={() => {
                  if (activeConn) void handleReconnect(activeConn);
                }}
                onRefreshSchema={() => {
                  if (activeConn) void refreshSchemaForConn(activeConn.id, activeGen, false);
                }}
                onOpenTableData={(tblName) => {
                  const targetConnId = activeConn?.id ?? 'sqlite-default';
                  setObjectsViewActive(false);
                  const existing = tabs.find(
                    (t) =>
                      t.kind === 'grid' &&
                      t.connId === targetConnId &&
                      t.tableName === tblName,
                  );
                  if (existing) {
                    setActiveTab(existing.id);
                    return;
                  }
                  openTab({
                    kind: 'grid',
                    title: tblName,
                    connId: targetConnId,
                    tableName: tblName,
                  });
                }}
                onDesignTable={(tblName) => {
                  const targetConnId = activeConn?.id ?? 'sqlite-default';
                  setObjectsViewActive(false);
                  const existing = tabs.find(
                    (t) =>
                      t.kind === 'schema' &&
                      t.connId === targetConnId &&
                      t.tableName === tblName,
                  );
                  if (existing) {
                    setActiveTab(existing.id);
                    return;
                  }
                  openTab({
                    kind: 'schema',
                    title: `结构 · ${tblName}`,
                    connId: targetConnId,
                    tableName: tblName,
                  });
                }}
                onCreateTable={() => {
                  if (activeConn) {
                    setObjectsViewActive(false);
                    openCreateTableTab(activeConn.id, activeConn.name);
                  }
                }}
                onCreateObject={handleCreateObjectTemplate}
                onRequestDropTable={(table) => {
                  if (!activeConn) return;
                  setTableActionInput('');
                  setTableActionModal({
                    kind: 'drop',
                    conn: activeConn,
                    generation: activeGen,
                    table,
                  });
                }}
                onOpenObjectInspector={(obj) => {
                  setObjectsViewActive(false);
                  openTab({
                    kind: 'object',
                    title: obj.name,
                    connId: activeConn?.id ?? 'sqlite-default',
                    objectMeta: {
                      kind: obj.kind,
                      schema: obj.schema,
                      name: obj.name,
                      tableName: obj.tableName,
                    },
                  });
                }}
                onRequestDropObject={(obj) => {
                  if (!activeConn) return;
                  setDropObjectInput('');
                  setDropObjectModal({
                    conn: activeConn,
                    generation: activeGen,
                    kind: obj.kind,
                    schema: obj.schema,
                    name: obj.name,
                    tableName: obj.tableName,
                    isMaterialized: obj.isMaterialized,
                  });
                }}
                onNewQuery={(sqlText, title) => {
                  setObjectsViewActive(false);
                  if (sqlText) {
                    openTab({
                      kind: 'sql',
                      title: title ?? `查询 · ${activeConn?.name ?? 'SQLite'}`,
                      connId: activeConn?.id ?? 'sqlite-default',
                      sqlText,
                    });
                  } else {
                    openNewSqlTab();
                  }
                }}
                onOpenSavedQuery={(sq) => {
                  setObjectsViewActive(false);
                  openTab({
                    kind: 'sql',
                    title: sq.title,
                    connId: sq.connId || activeConn?.id || 'sqlite-default',
                    sqlText: sq.sqlText,
                    savedQueryId: sq.id,
                  });
                }}
                onDeleteSavedQuery={(sq) => {
                  void deleteSavedQuery(sq.id)
                    .then(() => {
                      toast.info(`已删除查询「${sq.title}」`);
                      if (isTauriRuntime) void refreshSavedQueries();
                    })
                    .catch((err) => toast.error(`删除失败: ${formatIpcError(err)}`));
                }}
                onOpenTransferModal={() => openModal('export')}
              />
            ) : activeTab.kind === 'grid' ? (
              <GridTabPane
                key={activeTab.id}
                tab={activeTab}
                engine={activeConn?.engine ?? 'sqlite'}
                connName={activeConn?.name}
                connectionState={activeConnState}
                generation={activeGen}
                readOnly={effectiveReadOnly}
                tableMeta={schemasByConnId[activeTab.connId]?.tables.find(
                  (t) => t.name === (activeTab.tableName ?? 'spike_records'),
                )}
                capability={activeCap}
                commitSignal={commitSignal}
                onDirtyCountChange={handleDirtyCountChange}
                onConnectConnection={
                  activeConn ? () => void handleReconnect(activeConn) : undefined
                }
                onFkJump={(targetTable, targetColumn, value) => {
                  const eng = activeConn?.engine ?? 'sqlite';
                  const raw = 'text' in value ? value.text : '';
                  const op: GridFilterOperator = value.kind === 'null' ? 'IS NULL' : '=';
                  const cond = createFilterCondition(targetColumn, op, raw);
                  const targetMeta = schemasByConnId[activeTab.connId]?.tables.find(
                    (t) => t.name === targetTable,
                  );
                  const pred = buildServerWhereSql(eng, [cond], 'AND', targetMeta?.columns);
                  const newTabId = openTab({
                    kind: 'grid',
                    title: `${targetTable} (${targetColumn}=${raw})`,
                    connId: activeTab.connId,
                    tableName: targetTable,
                  });
                  updateTabGridState(newTabId, (prev) => ({
                    ...prev,
                    filterCol: targetColumn,
                    filterOp: op === 'IS NULL' ? 'IS NULL' : '=',
                    filterVal: raw,
                    filterConditions: [cond],
                    filterCombinator: 'AND',
                    appliedWhereSql: pred,
                    pageIndex: 0,
                    hasInitialized: false,
                  }));
                  toast.info(`已跳转至 ${targetTable} 并按 ${targetColumn} = ${raw} 定位`);
                }}
              />
            ) : activeTab.kind === 'sql' ? (
              <SqlConsole
                onOpenAudit={() => openOpsTab('audit')}
                key={activeTab.id}
                tab={activeTab}
                engine={activeConn?.engine ?? 'sqlite'}
                connName={activeConn?.name}
                databaseName={activeConn?.defaultSchema || activeConn?.database}
                connections={Object.values(connectionsById)}
                generation={activeGen}
                readOnly={effectiveReadOnly}
                connectionState={activeConnState}
                onConnectConnection={
                  activeConn ? () => void handleReconnect(activeConn) : undefined
                }
                schemaSnapshot={activeConn ? schemasByConnId[activeConn.id] ?? null : null}
                capabilityToken={activeCap?.token ?? null}
                executeSignal={executeSignal}
                commitSignal={commitSignal}
                snippetsOpen={rightInspectorOpen && rightInspectorTab === 'snippets'}
                onToggleSnippets={() => {
                  if (rightInspectorOpen && rightInspectorTab === 'snippets') {
                    setRightInspectorOpen(false);
                  } else {
                    setRightInspectorTab('snippets');
                    setRightInspectorOpen(true);
                  }
                }}
                onSelectConnection={(nextConnId) => {
                  const nextConn = connectionsById[nextConnId];
                  if (!nextConn) return;
                  if (isTauriRuntime) {
                    void rollbackSqlTx({
                      connId: activeTab.connId,
                      generation: activeGen,
                      ownerId: activeTab.id,
                    }).catch(() => {});
                  }
                  setTabConnection(activeTab.id, nextConnId);
                  const nextGen = generationById[nextConnId] ?? 1;
                  if (!schemasByConnId[nextConnId] && nextConn.state === 'ready') {
                    void refreshSchemaForConn(nextConnId, nextGen, true);
                  }
                  toast.info(`已将当前 SQL 标签切换至连接「${nextConn.name}」`);
                }}
                onSwitchDatabaseOrSchema={async (nextValue) => {
                  if (!activeConn) return;
                  try {
                    const updated = await updateConnection({
                      connId: activeConn.id,
                      generation: activeGen,
                      name: activeConn.name,
                      engine: activeConn.engine,
                      environment: activeConn.environment,
                      groupName: activeConn.groupName ?? null,
                      favorite: activeConn.favorite,
                      sortOrder: activeConn.sortOrder,
                      host: activeConn.host ?? null,
                      port: activeConn.port ?? null,
                      database: activeConn.engine === 'mysql' ? nextValue : activeConn.database,
                      defaultSchema:
                        activeConn.engine === 'postgres' ? nextValue : activeConn.defaultSchema ?? null,
                      username: activeConn.username ?? null,
                      readOnly: activeConn.readOnly,
                      tls: activeConn.tls,
                      ssh: activeConn.ssh,
                      proxy: activeConn.proxy,
                    });
                    if (updated.generation > activeGen) {
                      await bumpConnectionGeneration(activeConn.id, 'switched database/schema in SQL console');
                    }
                    const view = connectionSummaryToView(updated);
                    registerConnection(view, updated.generation);
                    if (view.engine === 'mysql' && view.database.trim()) {
                      setCollapsedSchemas((prev) =>
                        collapseOtherSchemasForConnection(prev, view.id, view.database),
                      );
                    }
                    toast.success(
                      activeConn.engine === 'postgres'
                        ? `已切换 Schema 为 ${nextValue}`
                        : `已切换数据库为 ${nextValue}`,
                    );
                    void refreshSchemaForConn(view.id, updated.generation, true);
                  } catch (err) {
                    toast.error(`切换数据库失败: ${formatIpcError(err)}`);
                  }
                }}
                onSaveQuery={async (title, sqlText, saveAsNew) => {
                  if (activeTab.sqlReview) {
                    toast.warn('请先核对 SQL 完整性，再保存查询。');
                    return;
                  }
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
                onOpenAiAssistant={(prompt) => {
                  openDockedAiAssistant(prompt);
                }}
                onOpenAiSettings={() => openSettingsModal('ai')}
                onSchemaChanged={() => {
                  if (activeConn) void refreshSchemaForConn(activeConn.id, activeGen, true);
                }}
                onRequestUnlockProd={() => openModal('unlockProd')}
              />
            ) : activeTab.kind === 'schema' ? (
              <SchemaTabPane
                key={activeTab.id}
                tab={activeTab}
                connName={activeConn?.name}
                schemaName={objectsActiveSchema || (activeConn?.engine === 'sqlite' ? 'main' : activeConn?.database)}
                engine={activeConn?.engine ?? 'sqlite'}
                isProd={activeConn?.environment === 'PROD'}
                readOnly={effectiveReadOnly}
                generation={activeGen}
                tableMeta={schemasByConnId[activeTab.connId]?.tables.find(
                  (t) => t.name === (activeTab.tableName ?? 'spike_records'),
                )}
                schemaSnapshot={schemasByConnId[activeTab.connId] ?? null}
                capability={activeCap}
                onRequestUnlockProd={() => openModal('unlockProd')}
                onAskAi={(prompt) => openDockedAiAssistant(prompt)}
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
            ) : activeTab.kind === 'object' && activeTab.objectMeta ? (
              <ObjectInspectorPane
                key={`${activeTab.id}:${activeTab.objectMeta.kind}:${activeTab.objectMeta.name}`}
                connId={activeTab.connId}
                engine={activeConn?.engine ?? 'sqlite'}
                generation={activeGen}
                kind={activeTab.objectMeta.kind}
                schema={activeTab.objectMeta.schema}
                name={activeTab.objectMeta.name}
                tableName={activeTab.objectMeta.tableName}
                schemaSnapshot={schemasByConnId[activeTab.connId] ?? null}
                readOnly={Boolean(
                  activeConn &&
                    activeConn.environment === 'PROD' &&
                    !capabilityByConnId[activeConn.id],
                )}
                writeCapability={
                  activeConn ? capabilityByConnId[activeConn.id]?.token ?? null : null
                }
                onSaved={() => {
                  if (activeConn) {
                    void refreshSchemaForConn(activeConn.id, activeGen, true);
                  }
                }}
                onDetailLoaded={(detail) => {
                  setSchemasByConnId((prev) => {
                    const cur = prev[activeTab.connId];
                    if (!cur) return prev;
                    return { ...prev, [activeTab.connId]: patchSingleObjectInSnapshot(cur, detail) };
                  });
                }}
                onOpenInSqlConsole={(sql, title) =>
                  openTab({
                    kind: 'sql',
                    title,
                    connId: activeTab.connId,
                    sqlText: sql,
                  })
                }
                onOpenViewData={(viewName) =>
                  openTab({
                    kind: 'grid',
                    title: viewName,
                    connId: activeTab.connId,
                    tableName: viewName,
                  })
                }
                onOpenTable={(tblName) =>
                  openTab({
                    kind: 'grid',
                    title: tblName,
                    connId: activeTab.connId,
                    tableName: tblName,
                  })
                }
                onRequestDrop={(detail) => {
                  if (!activeConn) return;
                  setDropObjectInput('');
                  setDropObjectModal({
                    conn: activeConn,
                    generation: activeGen,
                    kind: detail.kind,
                    schema: detail.schema,
                    name: detail.name,
                    tableName: detail.tableName,
                    isMaterialized: detail.view?.isMaterialized,
                  });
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
            ) : activeTab.kind === 'ops' && activeConn ? (
              <OpsWorkbench
                key={`${activeTab.id}-${activeConn.id}`}
                conn={activeConn}
                generation={activeGen}
                ownerId={activeTab.id}
                schemaSnapshot={schemasByConnId[activeConn.id] ?? null}
                capability={activeCap}
                allConnections={Object.values(connectionsById)}
                generationById={generationById}
                schemasByConnId={schemasByConnId}
                capabilityByConnId={capabilityByConnId}
                initialSubView={opsInitialSubView}
                onRequestUnlockProd={() => openModal('unlockProd')}
                onRequestUnlockConnection={(targetConn, targetGen) => {
                  setUnlockTargetOverride({
                    connId: targetConn.id,
                    connName: targetConn.name,
                    generation: targetGen,
                    ownerId: activeTab.id,
                  });
                  openModal('unlockProd');
                }}
                onSchemaChanged={() => {
                  void refreshSchemaForConn(activeConn.id, activeGen, true);
                }}
              />
            ) : (
              <Spike1CompatPanel dataset={dataset} />
            )}
          </div>
        </main>

        {/* Right Navicat-style Inspector & SQL Snippets Panel */}
        {rightInspectorOpen && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整右侧边栏宽度"
              aria-valuemin={RIGHT_SIDEBAR_MIN}
              aria-valuemax={SIDEBAR_MAX}
              aria-valuenow={rightSidebarWidth}
              tabIndex={0}
              title="左右拖拽调整右侧栏宽度（双击恢复默认）"
              className={`rv-pane-resizer ${resizingPane === 'right' ? 'is-dragging' : ''}`}
              onMouseDown={(e) => startSidebarResize('right', e)}
              onDoubleClick={() => resetSidebarWidth('right')}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  e.preventDefault();
                  const delta = e.key === 'ArrowLeft' ? 12 : -12;
                  setRightSidebarWidth((prev) => {
                    const next = clampSidebarWidth(
                      prev + delta,
                      RIGHT_SIDEBAR_MIN,
                      RIGHT_SIDEBAR_DEFAULT,
                    );
                    try {
                      window.localStorage.setItem(RIGHT_SIDEBAR_STORAGE_KEY, String(next));
                    } catch {}
                    return next;
                  });
                } else if (e.key === 'Home') {
                  e.preventDefault();
                  resetSidebarWidth('right');
                }
              }}
            />
            <RightInspectorPanel
              width={
                rightInspectorTab === 'ai'
                  ? Math.max(rightSidebarWidth, 356)
                  : rightSidebarWidth
              }
              activeTabKind={rightInspectorTab}
              onChangeTabKind={setRightInspectorTab}
              onClose={() => setRightInspectorOpen(false)}
              activeConn={activeConn}
              activeConnState={activeConnState}
              activeSchema={objectsActiveSchema}
              objectsViewActive={objectsViewActive || !activeTab}
              generation={activeGen}
              activeWorkspaceTab={activeTab}
              selectedObjectTableName={objectsViewActive || !activeTab ? objectsSelectedTable : null}
              schemaSnapshot={activeConn ? schemasByConnId[activeConn.id] ?? null : null}
              aiTurns={activeConn ? aiTurnsByConnId[activeConn.id] ?? [] : []}
              aiExternalPrompt={aiExternalPrompt}
              onChangeAiTurns={
                activeConn
                  ? (updater) =>
                      setAiTurnsByConnId((prev) => ({
                        ...prev,
                        [activeConn.id]: updater(prev[activeConn.id] ?? []),
                      }))
                  : undefined
              }
              onConnectConnection={
                activeConn ? () => void handleReconnect(activeConn) : undefined
              }
              onOpenAiSettings={() => openSettingsModal('ai')}
              onInsertAiNewTab={(sql) =>
                openTab({
                  kind: 'sql',
                  title: 'AI 生成 SQL',
                  connId: activeConn?.id ?? 'sqlite-default',
                  sqlText: sql,
                })
              }
              onInsertSnippet={(sql, label) => {
              if (activeTab?.kind === 'sql') {
                const nextSql = activeTab.sqlText.trim()
                  ? `${activeTab.sqlText.trimEnd()}\n\n${sql}`
                  : sql;
                updateTabSql(activeTab.id, nextSql);
                toast.info(`已插入代码段「${label}」`);
              } else {
                openTab({
                  kind: 'sql',
                  title: `查询 · ${label}`,
                  connId: activeConn?.id ?? 'sqlite-default',
                  sqlText: sql,
                });
                toast.info(`已在新 SQL 标签页插入「${label}」`);
              }
            }}
            onRefreshSchema={() => {
              if (activeConn) void refreshSchemaForConn(activeConn.id, activeGen, false);
            }}
            onOpenTable={(tbl) => {
              const targetConnId = activeConn?.id ?? 'sqlite-default';
              setObjectsViewActive(false);
              const existing = tabs.find(
                (t) => t.kind === 'grid' && t.connId === targetConnId && t.tableName === tbl,
              );
              if (existing) {
                setActiveTab(existing.id);
                return;
              }
              openTab({
                kind: 'grid',
                title: tbl,
                connId: targetConnId,
                tableName: tbl,
              });
            }}
            onOpenTableSchema={(tbl) => {
              const targetConnId = activeConn?.id ?? 'sqlite-default';
              setObjectsViewActive(false);
              const existing = tabs.find(
                (t) => t.kind === 'schema' && t.connId === targetConnId && t.tableName === tbl,
              );
              if (existing) {
                setActiveTab(existing.id);
                return;
              }
              openTab({
                kind: 'schema',
                title: `结构 · ${tbl}`,
                connId: targetConnId,
                tableName: tbl,
              });
            }}
          />
          </>
        )}
      </div>

      {/* Clean Bottom Status Bar (internal UUID / pool generation logs tucked in connection popover & tooltip) */}
      <footer className="rv-statusbar mono">
        <div className="rv-statusbar-left">
          {activeConn ? (
            <div className="rv-status-conn-wrap" ref={statusConnWrapRef}>
              <button
                ref={statusConnBtnRef}
                type="button"
                className={`rv-status-conn-btn ${statusConnPopoverOpen ? 'is-open' : ''}`}
                aria-expanded={statusConnPopoverOpen}
                aria-haspopup="dialog"
                aria-controls="rv-status-conn-dialog"
                onClick={() => setStatusConnPopoverOpen((v) => !v)}
                title={[
                  `连接: ${activeConn.name} (${activeConn.engine.toUpperCase()})`,
                  `状态: ${
                    activeConnState === 'connecting'
                      ? '正在连接'
                      : activeConnState === 'closed'
                        ? '未连接'
                        : activeConnState === 'degraded'
                          ? '连接离线'
                          : '已连接'
                  }`,
                  `连接 ID: ${activeConn.id}`,
                  `连接代次: #${activeGen}`,
                  lastSecurityNotice ? `内部日志: ${lastSecurityNotice}` : null,
                ]
                  .filter(Boolean)
                  .join('\n')}
              >
                <span className={`rv-env-dot ${envClass}`} />
                <span className="rv-status-conn-name">{activeConn.name}</span>
                <span className="rv-status-sep">·</span>
                <span>
                  {activeConn.engine === 'mysql'
                    ? 'MySQL'
                    : activeConn.engine === 'postgres'
                      ? 'PostgreSQL'
                      : 'SQLite'}
                </span>
                <span className="rv-status-sep">·</span>
                <span>{effectiveReadOnly ? '只读' : '可读写'}</span>
                <span className="rv-status-sep">·</span>
                <span
                  className={
                    activeConnState === 'ready'
                      ? 'rv-kpi-ok'
                      : activeConnState === 'degraded'
                        ? 'rv-kpi-danger'
                        : ''
                  }
                >
                  {activeConnState === 'connecting'
                    ? '连接中...'
                    : activeConnState === 'closed'
                      ? '未连接'
                      : activeConnState === 'degraded'
                        ? '已断开'
                        : '已连接'}
                </span>
              </button>

              {statusConnPopoverOpen && (
                <ConnectionDiagnosticsPopover
                  id="rv-status-conn-dialog"
                  connection={activeConn}
                  connectionState={activeConnState}
                  generation={activeGen}
                  effectiveReadOnly={effectiveReadOnly}
                  isProdUnlocked={isProdUnlocked}
                  schemaSnapshot={schemasByConnId[activeConn.id]}
                  lastSecurityNotice={lastSecurityNotice}
                  onClose={() => {
                    setStatusConnPopoverOpen(false);
                    statusConnBtnRef.current?.focus();
                  }}
                  onRefreshSchema={() =>
                    void refreshSchemaForConn(activeConn.id, activeGen, false)
                  }
                  onReconnect={() => void handleReconnect(activeConn)}
                  onEditConnection={() =>
                    openEditConnectionModal(activeConn, activeGen)
                  }
                  onCopySuccess={(msg) => toast.success(msg)}
                />
              )}
            </div>
          ) : (
            <span>未选择连接</span>
          )}

          {activeConn && activeConnState === 'ready' && schemasByConnId[activeConn.id] && (
            <>
              <span className="rv-status-divider">|</span>
              <span className="rv-muted">
                补全就绪 · {schemasByConnId[activeConn.id]!.tables.length} 张表
              </span>
            </>
          )}

          {activeConn &&
            (activeConnState === 'ready' ? (
              <button
                type="button"
                className="rv-status-refresh-link"
                onClick={() => void refreshSchemaForConn(activeConn.id, activeGen, false)}
                title="刷新当前连接表/列元数据"
              >
                刷新
              </button>
            ) : (
              <button
                type="button"
                className="rv-status-refresh-link"
                disabled={activeConnState === 'connecting'}
                onClick={() => void handleReconnect(activeConn)}
              >
                {activeConnState === 'connecting' ? '连接中...' : '打开连接'}
              </button>
            ))}
        </div>

        <div className="rv-statusbar-right">
          {!objectsViewActive && activeTab && activeTab.result.rows.length > 0 && (
            <span>{activeTab.result.rows.length.toLocaleString()} 行</span>
          )}
          {!objectsViewActive && activeTab && activeTab.result.elapsedMs > 0 && (
            <span>{formatElapsedMs(activeTab.result.elapsedMs)}</span>
          )}
          <span>{activeTask?.status === 'Running' ? '执行中...' : '就绪'}</span>
        </div>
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
          if (closingTabCommitting || closingTab.gridState?.verificationRequired) return;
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
            const notice = writeNotice(err);
            if (notice) {
              updateTabGridState(closingTab.id, (prev) => ({ ...prev, verificationRequired: notice.message }));
              toast.warn(notice.message);
            } else toast.error(`提交失败（已保留标签与草稿）: ${formatIpcError(err)}`);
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
                  disabled={closingTabCommitting || !!closingTab.gridState?.verificationRequired}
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
          existingGroups={existingGroups}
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

      {switchCatalogTarget && (
        <div
          className="rv-modal-backdrop"
          onClick={() => {
            if (!switchCatalogTarget.saving) setSwitchCatalogTarget(null);
          }}
        >
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label="切换数据库或 Schema"
            style={{ maxWidth: 420 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3>切换数据库 / Schema · {switchCatalogTarget.conn.name}</h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setSwitchCatalogTarget(null)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label className="rv-field">
                <span>数据库 (Database)</span>
                <select
                  className="rv-input mono"
                  value={switchCatalogTarget.selectedDb}
                  onChange={(e) =>
                    setSwitchCatalogTarget((prev) =>
                      prev ? { ...prev, selectedDb: e.target.value } : null,
                    )
                  }
                >
                  {switchCatalogTarget.catalog.databases.map((db) => (
                    <option key={db} value={db}>
                      {db}
                    </option>
                  ))}
                </select>
              </label>
              {switchCatalogTarget.conn.engine === 'postgres' &&
                switchCatalogTarget.catalog.schemas.length > 0 && (
                  <label className="rv-field">
                    <span>默认 Schema (search_path)</span>
                    <select
                      className="rv-input mono"
                      value={switchCatalogTarget.selectedSchema}
                      onChange={(e) =>
                        setSwitchCatalogTarget((prev) =>
                          prev ? { ...prev, selectedSchema: e.target.value } : null,
                        )
                      }
                    >
                      <option value="">（服务端默认）</option>
                      {switchCatalogTarget.catalog.schemas.map((sc) => (
                        <option key={sc} value={sc}>
                          {sc}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
            </div>
            <div className="rv-modal-footer">
              <button
                type="button"
                className="btn"
                disabled={switchCatalogTarget.saving}
                onClick={() => setSwitchCatalogTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={switchCatalogTarget.saving}
                onClick={() => void handleConfirmSwitchCatalog()}
              >
                {switchCatalogTarget.saving ? '切换中...' : '应用并重连'}
              </button>
            </div>
          </div>
        </div>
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
                    : tableActionModal.kind === 'clear'
                      ? `清空表 (DELETE) · ${tableActionModal.table.name}`
                      : tableActionModal.kind === 'truncate'
                        ? `截断表 (TRUNCATE) · ${tableActionModal.table.name}`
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
                      {tableActionModal.kind === 'clear'
                        ? `将执行 DELETE FROM 清空表「${tableActionModal.table.name}」内的全部行，操作不可撤销！`
                        : tableActionModal.kind === 'truncate'
                          ? `将执行 TRUNCATE 截断表「${tableActionModal.table.name}」并重置自增计数，操作不可撤销！`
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
                    : tableActionModal.kind === 'clear'
                      ? '确认清空表'
                      : tableActionModal.kind === 'truncate'
                        ? '确认截断表'
                        : '确认删除表'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Hidden SQL file loader for "运行 SQL 文件..." / "打开外部查询..." */}
      <input
        ref={sqlFileInputRef}
        type="file"
        accept=".sql,.txt"
        style={{ display: 'none' }}
        onChange={handleSqlFileSelected}
      />

      {/* Navicat Sidebar Action Input / Confirmation Dialog */}
      {sidebarPromptModal && (
        <div
          className="rv-modal-backdrop"
          onClick={() => {
            if (!sidebarPromptBusy) setSidebarPromptModal(null);
          }}
        >
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label={sidebarPromptModal.title}
            style={{ maxWidth: 450 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 7,
                  color: sidebarPromptModal.danger ? 'var(--danger)' : 'var(--text-primary)',
                }}
              >
                {sidebarPromptModal.danger ? <IconAlertTriangle size={15} /> : <IconEdit size={15} />}
                <span>{sidebarPromptModal.title}</span>
              </h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                disabled={sidebarPromptBusy}
                onClick={() => setSidebarPromptModal(null)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {sidebarPromptModal.danger && (
                <div className="rv-warn-banner" style={{ borderRadius: 6 }}>
                  <IconAlertTriangle size={13} />
                  <span>
                    此操作不可撤销。请输入{' '}
                    <strong className="mono">
                      {sidebarPromptModal.kind === 'drop-db'
                        ? sidebarPromptModal.schema || sidebarPromptModal.conn.database
                        : sidebarPromptModal.targetName}
                    </strong>{' '}
                    以确认删除。
                  </span>
                </div>
              )}

              {sidebarPromptModal.kind !== 'edit-db' && (
                <label className="rv-field">
                  <span>
                    {sidebarPromptModal.kind === 'create-db'
                      ? '数据库名'
                      : sidebarPromptModal.kind === 'new-conn-group' ||
                          sidebarPromptModal.kind === 'new-obj-group'
                        ? '分组名称'
                        : sidebarPromptModal.danger
                          ? '确认名称'
                          : '新名称'}
                  </span>
                  <input
                    className="rv-input mono"
                    autoFocus
                    value={sidebarPromptValue}
                    onChange={(e) => setSidebarPromptValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleConfirmSidebarPrompt();
                      }
                    }}
                    placeholder={
                      sidebarPromptModal.kind === 'create-db'
                        ? '例如: analytics_db'
                        : sidebarPromptModal.kind === 'new-conn-group' ||
                            sidebarPromptModal.kind === 'new-obj-group'
                          ? '例如: 核心业务'
                          : sidebarPromptModal.targetName || sidebarPromptModal.schema || ''
                    }
                  />
                </label>
              )}

              {(sidebarPromptModal.kind === 'create-db' || sidebarPromptModal.kind === 'edit-db') &&
                sidebarPromptModal.conn.engine !== 'sqlite' && (
                  <>
                    <label className="rv-field">
                      <span>字符集 (Charset / Encoding)</span>
                      <input
                        className="rv-input mono"
                        value={sidebarPromptExtra1}
                        onChange={(e) => setSidebarPromptExtra1(e.target.value)}
                        placeholder={sidebarPromptModal.conn.engine === 'postgres' ? 'UTF8' : 'utf8mb4'}
                      />
                    </label>
                    {sidebarPromptModal.conn.engine === 'mysql' && (
                      <label className="rv-field">
                        <span>排序规则 (Collation)</span>
                        <input
                          className="rv-input mono"
                          value={sidebarPromptExtra2}
                          onChange={(e) => setSidebarPromptExtra2(e.target.value)}
                          placeholder="utf8mb4_0900_ai_ci"
                        />
                      </label>
                    )}
                  </>
                )}
            </div>
            <div className="rv-modal-footer">
              <button
                type="button"
                className="btn"
                disabled={sidebarPromptBusy}
                onClick={() => setSidebarPromptModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={`btn ${sidebarPromptModal.danger ? 'btn-danger' : 'btn-primary'}`}
                disabled={sidebarPromptBusy}
                onClick={() => void handleConfirmSidebarPrompt()}
              >
                {sidebarPromptBusy ? '执行中...' : sidebarPromptModal.danger ? '确认删除' : '确定'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Data Dictionary Preview & Export Modal */}
      {dataDictModal && (
        <div
          className="rv-modal-backdrop"
          onClick={() => setDataDictModal(null)}
        >
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label={dataDictModal.title}
            style={{ maxWidth: 680, width: '92vw', maxHeight: '84vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3>{dataDictModal.title}</h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setDataDictModal(null)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
              <pre
                className="mono"
                style={{
                  margin: 0,
                  maxHeight: 'calc(84vh - 130px)',
                  overflow: 'auto',
                  padding: '10px 12px',
                  fontSize: 12,
                  lineHeight: 1.55,
                  background: 'var(--bg-panel)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 4,
                  whiteSpace: 'pre-wrap',
                }}
              >
                {dataDictModal.markdown}
              </pre>
            </div>
            <div className="rv-modal-footer">
              <button type="button" className="btn" onClick={() => setDataDictModal(null)}>
                关闭
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(dataDictModal.markdown)
                    .then(() => toast.success('已复制 Markdown 数据字典'));
                }}
              >
                复制 Markdown
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const blob = new Blob([dataDictModal.markdown], { type: 'text/markdown;charset=utf-8' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = dataDictModal.filename;
                  a.click();
                  URL.revokeObjectURL(url);
                  toast.success(`已导出 ${dataDictModal.filename}`);
                }}
              >
                导出 .md 文件
              </button>
            </div>
          </div>
        </div>
      )}

      {dropObjectModal && (
        <div
          className="rv-modal-backdrop"
          onClick={() => {
            if (!dropObjectRunning) setDropObjectModal(null);
          }}
        >
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label="删除数据库对象确认"
            style={{ maxWidth: 460 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--danger)' }}>
                <IconAlertTriangle size={15} />
                <span>
                  删除 {dropObjectModal.kind.toUpperCase()} · {dropObjectModal.name}
                </span>
              </h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                disabled={dropObjectRunning}
                onClick={() => setDropObjectModal(null)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="rv-warn-banner" style={{ borderRadius: 6 }}>
                <IconAlertTriangle size={13} />
                <span>
                  将永久执行 <code className="mono">{buildDropObjectSql(dropObjectModal.conn.engine, dropObjectModal)}</code>，受 Rust SQL Guard 与审计保护。
                </span>
              </div>
              <label className="rv-field">
                <span>
                  请输入准确对象名 <strong className="mono">{dropObjectModal.name}</strong> 以确认：
                </span>
                <input
                  className="rv-input mono"
                  autoFocus
                  value={dropObjectInput}
                  onChange={(e) => setDropObjectInput(e.target.value)}
                  placeholder={dropObjectModal.name}
                />
              </label>
            </div>
            <div className="rv-modal-footer">
              <button
                type="button"
                className="btn"
                disabled={dropObjectRunning}
                onClick={() => setDropObjectModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={dropObjectRunning || dropObjectInput.trim() !== dropObjectModal.name}
                onClick={() => void handleConfirmDropObject()}
              >
                {dropObjectRunning ? '执行中...' : '确认删除'}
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
            canImport={activeConn.engine === 'sqlite' && !effectiveReadOnly}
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
              transferTaskId.current = crypto.randomUUID();
              void startImport({
                taskId: transferTaskId.current,
                connId: activeConn.id,
                generation: activeGen,
                ownerId: activeTab?.id ?? 'main',
                table: { schema: targetTableMeta?.schema ?? null, name: targetTableName },
                format: 'csv',
                sourceHandle: opts.scopedHandle,
                conflict: opts.conflict,
                primaryKeyColumns: pkList,
                options: {
                  literalNullAsSqlNull: opts.literalNullAsSqlNull,
                  nullTokens: opts.nullTokens,
                  delimiter: opts.delimiter,
                  batchSize: opts.batchSize,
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
              transferTaskId.current = crypto.randomUUID();
              void startExport({
                taskId: transferTaskId.current,
                connId: activeConn.id,
                generation: activeGen,
                ownerId: activeTab?.id ?? 'main',
                table: { schema: targetTableMeta?.schema ?? null, name: targetTableName },
                destinationHandle: opts.scopedHandle,
                format: opts.format,
                maskMode: opts.maskMode,
                writeCapability: activeCap?.token ?? null,
                includeUtf8Bom: opts.includeUtf8Bom,
                csvNullToken: opts.csvNullToken,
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
              void cancelTransferTask(transferTaskId.current)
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

      {showSettingsModal && (
        <SettingsModal
          initialSection={settingsInitialSection}
          onOpenOpsSubView={(subView) => {
            setOpsInitialSubView(subView);
            openTab({
              kind: 'ops',
              title: `运维中心 · ${activeConn?.name ?? 'SQLite'}`,
              connId: activeConn?.id ?? 'sqlite-default',
            });
          }}
          onResetUiLayout={() => {
            resetSidebarWidth('left');
            resetSidebarWidth('right');
            setRightInspectorOpen(true);
          }}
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
            const target = connectionsById[connId];
            const targetState = target?.state ?? (isTauriRuntime ? 'closed' : 'ready');
            if (!schemasByConnId[connId] && targetState === 'ready') {
              void refreshSchemaForConn(connId, g, true);
            }
          }}
          onNewSqlTab={() => openNewSqlTab()}
          onNewConnection={openCreateConnectionModal}
          onOpenTransfer={() => openModal('export')}
          onToggleTheme={handleToggleQuickTheme}
          onUnlockOrRelockProd={() => {
            if (isProdUnlocked) {
              handleRelockProd();
            } else {
              openModal('unlockProd');
            }
          }}
          onRefreshSchema={() => {
            if (activeConn && activeConnState === 'ready') {
              void refreshSchemaForConn(activeConn.id, activeGen, false);
            } else if (activeConn) {
              toast.info(`连接「${activeConn.name}」尚未打开，请先手动打开连接`);
            }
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
          onOpenAiAssistant={() => openDockedAiAssistant()}
          onOpenRedisWorkbench={() =>
            openTab({
              kind: 'redis',
              title: 'Redis 工作台',
              connId: activeConn?.id ?? 'sqlite-default',
            })
          }
          onOpenOpsWorkbench={() =>
            openTab({
              kind: 'ops',
              title: `运维中心 · ${activeConn?.name ?? 'SQLite'}`,
              connId: activeConn?.id ?? 'sqlite-default',
            })
          }
          onOpenSettings={() => openSettingsModal('appearance')}
          onCheckUpdates={() => openSettingsModal('updates')}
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

      <WriteConfirmation />
      <ToastContainer />
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
