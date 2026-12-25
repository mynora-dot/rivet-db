import React, { useCallback, useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { DatasetInfo, getSpikeDatasetInfo } from './ipc';
import {
  ackQueryV1,
  createConnection,
  executeDdlMigration,
  listConnections,
  parseConnectionUri,
  planDdlMigration,
  QUERY_PROTOCOL_VERSION,
  registerScopedTransferFile,
  startExport,
  startImport,
  startQueryV1,
  type ColumnDraftDto,
  type MigrationPlanDto,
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

function GridTabPane({ tab, generation }: { tab: TabView; generation: number }) {
  const [pageState, setPageState] = useState(() => createInitialKeysetState(500));
  const beginTaskStart = useWorkspaceStore((s) => s.beginTaskStart);
  const endTaskStart = useWorkspaceStore((s) => s.endTaskStart);
  const registerTask = useWorkspaceStore((s) => s.registerTask);
  const handleStreamEvent = useWorkspaceStore((s) => s.handleStreamEvent);
  const setTabError = useWorkspaceStore((s) => s.setTabError);
  const activeTask = useWorkspaceStore((s) =>
    tab.activeTaskId ? s.tasks.byId[tab.activeTaskId] ?? null : null,
  );
  const isLoading = activeTask?.status === 'Running' || activeTask?.status === 'Cancelling';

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
    ) => {
      if (!beginTaskStart(tab.id)) return;
      const table = tab.tableName ?? 'spike_records';
      const orderClause = sortCol
        ? `ORDER BY "${sortCol.replace(/"/g, '""')}" ${sortDir.toUpperCase()}`
        : 'ORDER BY id ASC';
      const whereClause =
        afterCursor && /^\d+$/.test(afterCursor)
          ? sortDir === 'desc'
            ? `WHERE id < ${afterCursor}`
            : `WHERE id > ${afterCursor}`
          : '';
      const sql = `SELECT id, snowflake_id, amount_val, payload FROM "${table.replace(/"/g, '""')}" ${whereClause} ${orderClause} LIMIT ${limit}`;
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
              cursor: afterCursor,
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
        setTabError(tab.id, String(err));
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
      pageState,
      registerTask,
      setTabError,
      tab.connId,
      tab.id,
      tab.tableName,
    ],
  );

  // Derive keyset nextCursor from last row's primary-key `id` cell when page is full
  const lastRowId = React.useMemo(() => {
    const last = tab.result.rows[tab.result.rows.length - 1];
    const firstCell = last?.[0];
    if (!firstCell) return null;
    if (firstCell.kind === 'int64' || firstCell.kind === 'uInt64' || firstCell.kind === 'text') {
      return firstCell.text;
    }
    return null;
  }, [tab.result.rows]);

  const effectivePageState = React.useMemo(
    () => ({
      ...pageState,
      nextCursor: tab.result.rows.length >= pageState.limit ? lastRowId : null,
    }),
    [lastRowId, pageState, tab.result.rows.length],
  );

  const handlePageSize = (size: PageSize) => {
    setPageState((prev) => ({
      ...prev,
      limit: size,
      cursor: null,
      prevCursors: [],
      nextCursor: null,
    }));
    void loadPage(size, pageState.sortColumn, pageState.sortDirection, null);
  };

  const handleSort = (column: string, direction: SortDirection) => {
    setPageState((prev) => ({
      ...prev,
      sortColumn: column,
      sortDirection: direction,
      cursor: null,
      prevCursors: [],
      nextCursor: null,
    }));
    void loadPage(pageState.limit, column, direction, null);
  };

  const handleNextPage = () => {
    if (!effectivePageState.nextCursor) return;
    const next = advanceKeysetCursor(effectivePageState);
    setPageState(next);
    void loadPage(next.limit, next.sortColumn, next.sortDirection, next.cursor);
  };

  const handlePrevPage = () => {
    if (pageState.prevCursors.length === 0) return;
    const prev = rewindKeysetCursor(effectivePageState);
    setPageState(prev);
    void loadPage(prev.limit, prev.sortColumn, prev.sortDirection, prev.cursor);
  };

  return (
    <div className="rv-grid-tab">
      {tab.result.lastError && (
        <div className="rv-error-banner mono">Error: {tab.result.lastError}</div>
      )}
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
            pageState.cursor,
          )
        }
      />
    </div>
  );
}

function SchemaTabPane({
  tab,
  engine,
  isProd,
  generation,
  capability,
  onRequestUnlockProd,
}: {
  tab: TabView;
  engine: 'sqlite' | 'mysql' | 'postgres';
  isProd: boolean;
  generation: number;
  capability?: import('./store/security').CapabilityView;
  onRequestUnlockProd: () => void;
}) {
  const tableName = tab.tableName ?? 'spike_records';
  const [columns, setColumns] = useState<ColumnDraftDto[]>([
    {
      name: 'id',
      dataType: engine === 'sqlite' ? 'INTEGER' : 'BIGINT',
      nullable: false,
      isPrimaryKey: true,
      autoIncrement: engine === 'sqlite',
    },
    {
      name: 'snowflake_id',
      dataType: 'BIGINT',
      nullable: false,
      isPrimaryKey: false,
      autoIncrement: false,
    },
    {
      name: 'payload',
      dataType: 'TEXT',
      nullable: true,
      isPrimaryKey: false,
      autoIncrement: false,
    },
  ]);
  const [plan, setPlan] = useState<MigrationPlanDto | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const buildPlanRequest = (dryRun: boolean) => ({
    connId: tab.connId,
    generation,
    dryRun,
    draft: {
      sourceEngine: engine,
      targetEngine: engine,
      table: { schema: null, name: tableName },
      existingColumns: [
        {
          name: 'id',
          dataType: engine === 'sqlite' ? 'INTEGER' : 'BIGINT',
          nullable: false,
          isPrimaryKey: true,
          autoIncrement: engine === 'sqlite',
        },
        {
          name: 'snowflake_id',
          dataType: 'BIGINT',
          nullable: false,
          isPrimaryKey: false,
          autoIncrement: false,
        },
      ],
      desiredColumns: columns,
      allowDestructiveDrop: false,
    },
  });

  const handleDryRun = async () => {
    setStatusMsg(null);
    try {
      const next = await planDdlMigration(buildPlanRequest(true));
      setPlan(next);
    } catch (err) {
      setStatusMsg(`Dry-Run 失败: ${String(err)}`);
    }
  };

  const handleExecute = async () => {
    setStatusMsg(null);
    try {
      const res = await executeDdlMigration({
        planRequest: buildPlanRequest(false),
        ownerId: tab.id,
        writeCapability: capability?.token ?? null,
        confirmedTableName: tableName,
      });
      setStatusMsg(`已执行 ${res.executedStatements} 条 DDL（审计 ${res.auditId.slice(0, 8)}）`);
    } catch (err) {
      setStatusMsg(`DDL 执行被拒绝: ${String(err)}`);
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
        onChangeColumns={setColumns}
        onRunDryRun={() => void handleDryRun()}
        onExecutePlan={() => void handleExecute()}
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
      setError(`URI 解析失败: ${String(err)}`);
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
      setError(`连接创建失败: ${String(err)}`);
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

  const [scopedTransferHandle, setScopedTransferHandle] = useState<string | null>(null);
  const [transferRunning, setTransferRunning] = useState(false);
  const [transferProgress, setTransferProgress] = useState<string | null>(null);
  const [transferErrors, setTransferErrors] = useState<ImportRowError[]>([]);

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
              environment: item.readOnly ? 'PROD' : 'DEV',
              database: item.database,
              readOnly: item.readOnly,
            },
            item.generation,
          );
        }
      })
      .catch(() => {});
  }, [registerConnection]);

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
        setSecurityNotice(
          activeTab?.kind === 'schema'
            ? '请在表结构设计器中先执行 Dry-Run 迁移计划'
            : '当前工作区无待提交暂存变更',
        );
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
                    onClick={() => revokeConnectionCapability(activeConn.id)}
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
            {Object.values(connectionsById).map((conn) => (
              <div key={conn.id} className="rv-tree-group">
                <button
                  type="button"
                  className={`rv-tree-item ${activeConn?.id === conn.id ? 'is-active' : ''}`}
                  onClick={() => selectConnection(conn.id)}
                >
                  <span className={`rv-env-dot rv-env-${conn.environment.toLowerCase()}`} />
                  <span className="rv-truncate">{conn.name}</span>
                </button>
                <button
                  type="button"
                  className="rv-tree-child mono"
                  onClick={() =>
                    openTab({
                      kind: 'grid',
                      title: 'spike_records',
                      connId: conn.id,
                      tableName: 'spike_records',
                    })
                  }
                >
                  <span>spike_records</span>
                  <span className="rv-muted">
                    {dataset ? dataset.rowCount.toLocaleString() : '100,000'}
                  </span>
                </button>
              </div>
            ))}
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
              <GridTabPane tab={activeTab} generation={activeGen} />
            ) : activeTab.kind === 'sql' ? (
              <SqlConsole
                tab={activeTab}
                generation={activeGen}
                readOnly={effectiveReadOnly}
                executeSignal={executeSignal}
              />
            ) : activeTab.kind === 'schema' ? (
              <SchemaTabPane
                tab={activeTab}
                engine={activeConn?.engine ?? 'sqlite'}
                isProd={activeConn?.environment === 'PROD'}
                generation={activeGen}
                capability={activeCap}
                onRequestUnlockProd={() => openModal('unlockProd')}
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
          }}
          onClose={closeTopModal}
        />
      )}

      {showTransferModal && activeConn && (
        <TransferWizard
          tableName={activeTab?.tableName ?? 'spike_records'}
          tableColumns={['id', 'snowflake_id', 'amount_val', 'payload']}
          scopedFileHandle={scopedTransferHandle}
          isRunning={transferRunning}
          progressText={transferProgress}
          errors={transferErrors}
          onSelectScopedFile={() => {
            const fname = `${activeTab?.tableName ?? 'spike_records'}_${Date.now()}.csv`;
            void registerScopedTransferFile(fname)
              .then((handle) => {
                setScopedTransferHandle(handle);
                setTransferProgress(`已签发受控句柄: ${handle}`);
              })
              .catch((err) => setTransferProgress(`句柄申请失败: ${String(err)}`));
          }}
          onStartImport={(opts) => {
            setTransferRunning(true);
            setTransferErrors([]);
            void startImport({
              connId: activeConn.id,
              generation: activeGen,
              ownerId: activeTab?.id ?? 'main',
              table: { schema: null, name: activeTab?.tableName ?? 'spike_records' },
              format: 'csv',
              sourceHandle: opts.scopedHandle,
              conflict: opts.conflict,
              primaryKeyColumns: ['id'],
              options: {
                literalNullAsSqlNull: opts.literalNullAsSqlNull,
                nullTokens: [],
                delimiter: 44,
                batchSize: 500,
              },
              writeCapability: activeCap?.token ?? '',
            })
              .then((res) => {
                setTransferErrors(res.errors);
                setTransferProgress(
                  `导入完成: 新增 ${res.imported} / 更新 ${res.updated} / 跳过 ${res.skipped} / 失败 ${res.failed}`,
                );
              })
              .catch((err) => setTransferProgress(`导入被拦截: ${String(err)}`))
              .finally(() => setTransferRunning(false));
          }}
          onStartExport={(opts) => {
            setTransferRunning(true);
            void startExport({
              connId: activeConn.id,
              generation: activeGen,
              ownerId: activeTab?.id ?? 'main',
              table: { schema: null, name: activeTab?.tableName ?? 'spike_records' },
              destinationHandle: opts.scopedHandle,
              format: opts.format,
              maskMode: opts.maskMode,
              writeCapability: activeCap?.token ?? null,
              includeUtf8Bom: opts.format === 'csv',
              csvNullToken: '\\N',
            })
              .then((res) =>
                setTransferProgress(
                  `原子导出完成: ${res.rowsWritten} 行 / ${res.bytesWritten} B`,
                ),
              )
              .catch((err) => setTransferProgress(`导出失败: ${String(err)}`))
              .finally(() => setTransferRunning(false));
          }}
          onCancelTask={() => setTransferProgress('已请求取消传输任务')}
          onClose={closeTopModal}
        />
      )}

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
