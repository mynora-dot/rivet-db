import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from '../components/ContextMenu';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconCode,
  IconCpu,
  IconDatabase,
  IconFileCode,
  IconHistory,
  IconPanelRight,
  IconPlay,
  IconSave,
  IconSearch,
  IconSparkles,
  IconSquare,
  IconTable,
  IconTransfer,
  IconUnlock,
  IconX,
  IconZap,
} from '../components/Icons';
import { CustomSelect } from '../components/Select';
import { toast } from '../components/Toast';
import {
  ackQueryV1,
  analyzeSqlConsole,
  beginSqlTx,
  cancelQueryV1,
  cancelTransferTask,
  commitGridTx,
  commitSqlTx,
  discoverConnectionCatalog,
  execInSqlTx,
  executeSqlWrite,
  formatIpcError,
  getSqlTxStatus,
  listQueryHistory,
  manageSqlTxSavepoint,
  QUERY_PROTOCOL_VERSION,
  recordQueryHistory,
  registerScopedTransferFile,
  rollbackSqlTx,
  startExport,
  startQueryV1,
  type ApiErrorShape,
  type CatalogDiscoveryResponseDto,
  type QueryHistoryDto,
  type QueryStreamEventV1,
  type SchemaSnapshotDto,
  type SqlAnalyzeResponseDto,
  type SqlDiagnosticDto,
  type SqlExecuteWriteResponse,
  type SqlTxStatusDto,
  type ValueEnvelopeV2,
} from '../ipc/query_v1';
import { DataGrid } from '../grid/DataGrid';
import {
  buildKeysetPageRequest,
  createInitialKeysetState,
  type PageSize,
} from '../grid/keyset';
import {
  buildInsertChangesFromDrafts,
  buildRowChangesFromSnapshots,
  countStagedChanges,
  stageCellEditOnSnapshots,
  toggleStageDeleteOnSnapshots,
  type StagedInsertRow,
  type StagedRowSnapshot,
} from '../grid/staging';
import type { ConnectionState, ConnectionView } from '../store/connection';
import { useWorkspaceStore, type TabView } from '../store/workspace';
import { quoteSqlForCopy, redactSqlForHistory, type SqlQuoteCopyStyle } from './editor';
import { buildReadOnlyExplainSql, parseNativeExplainResult } from './explain';
import { formatSqlScript, type SqlFormatMode } from './formatter';
import {
  bindSqlParameters,
  extractSqlParameters,
  type SqlParamBinding,
  type SqlParamValueType,
} from './parameters';
import { resolveEditableResultTarget } from './resultEdit';
import { SqlEditor, type SqlEditorHandle } from './SqlEditor';

const isTauriRuntime =
  typeof window !== 'undefined' &&
  Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

export interface SqlConsoleProps {
  tab: TabView;
  engine?: 'sqlite' | 'mysql' | 'postgres';
  connName?: string;
  databaseName?: string;
  connections?: ConnectionView[];
  generation: number;
  readOnly: boolean;
  connectionState?: ConnectionState;
  schemaSnapshot?: SchemaSnapshotDto | null;
  capabilityToken?: string | null;
  executeSignal?: number;
  commitSignal?: number;
  snippetsOpen?: boolean;
  onToggleSnippets?: () => void;
  onSelectConnection?: (nextConnId: string) => void;
  onSwitchDatabaseOrSchema?: (nextValue: string) => Promise<void>;
  onSaveQuery?: (title: string, sqlText: string, saveAsNew?: boolean) => Promise<void>;
  onOpenAiAssistant?: () => void;
  onSchemaChanged?: () => void;
  onRequestUnlockProd?: () => void;
}

interface ResultSetTab {
  id: string;
  label: string;
  sql: string;
  columns: string[];
  rows: ValueEnvelopeV2[][];
  totalRows: number;
  elapsedMs: number | null;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  error: string | null;
  truncated?: boolean;
}

function stripLeadingSqlComments(raw: string): string {
  let s = raw.trim();
  while (s.length > 0) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl >= 0 ? s.slice(nl + 1).trimStart() : '';
    } else if (s.startsWith('#')) {
      const nl = s.indexOf('\n');
      s = nl >= 0 ? s.slice(nl + 1).trimStart() : '';
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      if (end < 0) break;
      s = s.slice(end + 2).trimStart();
    } else {
      break;
    }
  }
  return s;
}

function isLikelyWriteOrDdlSql(sql: string): boolean {
  const cleaned = stripLeadingSqlComments(sql);
  const firstWord = cleaned.match(/^([A-Za-z_]+)/)?.[1]?.toUpperCase() ?? '';
  if (
    [
      'INSERT',
      'UPDATE',
      'DELETE',
      'CREATE',
      'ALTER',
      'DROP',
      'TRUNCATE',
      'RENAME',
      'REPLACE',
      'MERGE',
    ].includes(firstWord)
  ) {
    return true;
  }
  if (firstWord === 'WITH' && /\b(INSERT|UPDATE|DELETE)\b/i.test(cleaned)) {
    return true;
  }
  return false;
}

export const SqlConsole: React.FC<SqlConsoleProps> = ({
  tab,
  engine = 'sqlite',
  connName,
  databaseName,
  connections = [],
  generation,
  readOnly,
  connectionState = 'ready',
  schemaSnapshot = null,
  capabilityToken = null,
  executeSignal = 0,
  commitSignal = 0,
  snippetsOpen = false,
  onToggleSnippets,
  onSelectConnection,
  onSwitchDatabaseOrSchema,
  onSaveQuery,
  onOpenAiAssistant,
  onSchemaChanged,
  onRequestUnlockProd,
}) => {
  const [pageState, setPageState] = useState(() => createInitialKeysetState(500));
  const [subTab, setSubTab] = useState<'results' | 'explain' | 'history'>('results');
  const [editorHeight, setEditorHeight] = useState(268);
  const [resultPaneCollapsed, setResultPaneCollapsed] = useState(false);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [showSaveBar, setShowSaveBar] = useState(false);
  const [showFormatMenu, setShowFormatMenu] = useState(false);
  const [showTemplateMenu, setShowTemplateMenu] = useState(false);
  const [editorMenu, setEditorMenu] = useState<ContextMenuState | null>(null);
  const [saveTitle, setSaveTitle] = useState('');
  const [catalog, setCatalog] = useState<CatalogDiscoveryResponseDto | null>(null);
  const [switchingCatalog, setSwitchingCatalog] = useState(false);
  const [resultStagedRows, setResultStagedRows] = useState<Record<string, StagedRowSnapshot>>({});
  const [resultInsertedRows, setResultInsertedRows] = useState<StagedInsertRow[]>([]);
  const [committingResultEdits, setCommittingResultEdits] = useState(false);
  const [savingQuery, setSavingQuery] = useState(false);
  const [selectedSql, setSelectedSql] = useState('');
  const [writingExec, setWritingExec] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [lastWriteResult, setLastWriteResult] = useState<SqlExecuteWriteResponse | null>(null);
  const [dangerousConfirm, setDangerousConfirm] = useState<{
    sql: string;
    targetName: string;
    statementKind: string;
    message: string;
    inTransaction: boolean;
  } | null>(null);
  const [confirmInput, setConfirmInput] = useState('');

  // Authoritative Rust diagnostics from `sql_analyze`
  const [analysis, setAnalysis] = useState<SqlAnalyzeResponseDto | null>(null);
  const [diagnostics, setDiagnostics] = useState<SqlDiagnosticDto[]>([]);

  // Multi-statement independent result sets
  const [resultSets, setResultSets] = useState<ResultSetTab[]>([]);
  const [activeResultId, setActiveResultId] = useState<string | null>(null);
  const [explainResult, setExplainResult] = useState<{
    columns: string[];
    rows: ValueEnvelopeV2[][];
    sql: string;
    elapsedMs: number | null;
  }>({ columns: [], rows: [], sql: '', elapsedMs: null });
  const [showRawExplain, setShowRawExplain] = useState(false);

  // Named SQL parameter bindings
  const [paramValues, setParamValues] = useState<Record<string, SqlParamBinding>>({});

  // Explicit transaction session state (real Rust SqlTransactionManager)
  const [autoCommit, setAutoCommit] = useState(true);
  const [txStatus, setTxStatus] = useState<SqlTxStatusDto>({
    active: false,
    connId: tab.connId,
    generation,
    ownerId: tab.id,
    startedAt: null,
    statementCount: 0,
    savepoints: [],
  });
  const [txBusy, setTxBusy] = useState(false);
  const [savepointInput, setSavepointInput] = useState('');
  const [showSavepointInput, setShowSavepointInput] = useState(false);

  // Direct query result export dialog state
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportFormat, setExportFormat] = useState<'csv' | 'json' | 'sql'>('csv');
  const [exportMaskMode, setExportMaskMode] = useState<'masked' | 'unmaskedAuthorized'>('masked');
  const [exportFileName, setExportFileName] = useState('query_result.csv');
  const [exportRunning, setExportRunning] = useState(false);
  const [exportResultMsg, setExportResultMsg] = useState<string | null>(null);

  // Persistent + in-memory searchable query history
  const [persistedHistory, setPersistedHistory] = useState<QueryHistoryDto[]>([]);
  const [historySearch, setHistorySearch] = useState('');
  const [historyStatusFilter, setHistoryStatusFilter] = useState<string>('all');

  const editorRef = useRef<SqlEditorHandle | null>(null);
  const batchCancelRef = useRef(false);
  const activeBatchTaskRef = useRef<{ taskId: string; connId: string; generation: number } | null>(
    null,
  );

  const updateTabSql = useWorkspaceStore((s) => s.updateTabSql);
  const beginTaskStart = useWorkspaceStore((s) => s.beginTaskStart);
  const endTaskStart = useWorkspaceStore((s) => s.endTaskStart);
  const registerTask = useWorkspaceStore((s) => s.registerTask);
  const handleStreamEvent = useWorkspaceStore((s) => s.handleStreamEvent);
  const setTabError = useWorkspaceStore((s) => s.setTabError);
  const recordHistory = useWorkspaceStore((s) => s.recordHistory);
  const storeHistory = useWorkspaceStore((s) => s.history);
  const activeTask = useWorkspaceStore((s) =>
    tab.activeTaskId ? s.tasks.byId[tab.activeTaskId] ?? null : null,
  );

  const isRunning =
    writingExec ||
    batchRunning ||
    txBusy ||
    activeTask?.status === 'Running' ||
    activeTask?.status === 'Cancelling';

  // Detect named parameters in current SQL
  const detectedParams = useMemo(() => extractSqlParameters(tab.sqlText), [tab.sqlText]);

  useEffect(() => {
    if (detectedParams.length === 0) return;
    setParamValues((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const name of detectedParams) {
        if (!next[name]) {
          next[name] = { name, type: 'string', value: '' };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [detectedParams]);

  // Debounced Rust `sql_analyze` for live CodeMirror diagnostics
  useEffect(() => {
    if (!isTauriRuntime || !tab.sqlText.trim() || connectionState !== 'ready') {
      setDiagnostics([]);
      setAnalysis(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void analyzeSqlConsole({
        connId: tab.connId,
        generation,
        sql: tab.sqlText,
      })
        .then((res) => {
          if (cancelled) return;
          setAnalysis(res);
          setDiagnostics(res.diagnostics);
        })
        .catch(() => {
          // Non-fatal if connection is reconnecting or stale
        });
    }, 320);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [connectionState, generation, tab.connId, tab.sqlText]);

  // Sync backend transaction status when connection or generation changes
  useEffect(() => {
    if (!isTauriRuntime) return;
    let cancelled = false;
    void getSqlTxStatus(tab.connId, generation, tab.id)
      .then((st) => {
        if (cancelled) return;
        setTxStatus(st);
        setAutoCommit(!st.active);
      })
      .catch(() => {
        if (!cancelled) {
          setTxStatus({
            active: false,
            connId: tab.connId,
            generation,
            ownerId: tab.id,
            startedAt: null,
            statementCount: 0,
            savepoints: [],
          });
          setAutoCommit(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [generation, tab.connId, tab.id]);

  // Hydrate persisted redacted query history from rivet_meta.db
  const refreshPersistedHistory = useCallback(async () => {
    if (!isTauriRuntime) return;
    try {
      const items = await listQueryHistory(tab.connId, 100);
      setPersistedHistory(items);
    } catch {
      // Ignore in preview/offline mode
    }
  }, [tab.connId]);

  useEffect(() => {
    void refreshPersistedHistory();
  }, [refreshPersistedHistory]);

  const persistHistoryEntry = useCallback(
    (entry: {
      sql: string;
      status: 'completed' | 'cancelled' | 'failed' | 'blocked';
      durationMs?: number;
      rowsReturned: number;
      taskId?: string;
    }) => {
      const redacted = redactSqlForHistory(entry.sql);
      recordHistory({
        connId: tab.connId,
        generation,
        statementHash: redacted.statementHash,
        sqlRedacted: redacted.sqlRedacted,
        status: entry.status,
        rowsReturned: entry.rowsReturned,
      });
      if (isTauriRuntime) {
        void recordQueryHistory({
          connId: tab.connId,
          taskId: entry.taskId ?? null,
          generation,
          engine,
          sql: entry.sql,
          status: entry.status,
          durationMs: entry.durationMs ?? null,
          rowsReturned: entry.rowsReturned,
        })
          .then((saved) => {
            setPersistedHistory((prev) => [saved, ...prev.filter((p) => p.id !== saved.id)].slice(0, 100));
          })
          .catch(() => {});
      }
    },
    [engine, generation, recordHistory, tab.connId],
  );

  const activeResultSet = useMemo<ResultSetTab | null>(() => {
    if (resultSets.length === 0) return null;
    return resultSets.find((r) => r.id === activeResultId) ?? resultSets[0] ?? null;
  }, [activeResultId, resultSets]);

  const explainPlan = useMemo(
    () =>
      parseNativeExplainResult(
        engine,
        explainResult.columns.length > 0 ? explainResult.columns : tab.result.columns,
        explainResult.rows.length > 0 ? explainResult.rows : tab.result.rows,
      ),
    [engine, explainResult.columns, explainResult.rows, tab.result.columns, tab.result.rows],
  );

  // Dynamic SQL templates based on live schemaSnapshot
  const templateOptions = useMemo(() => {
    const firstTable = schemaSnapshot?.tables[0]?.name ?? 'orders';
    const secondTable = schemaSnapshot?.tables[1]?.name ?? 'users';
    const q = (id: string) => (engine === 'mysql' ? `\`${id}\`` : `"${id}"`);
    return [
      {
        value: `SELECT *\nFROM ${q(firstTable)}\nLIMIT 100;`,
        label: `快速查询 ${firstTable} (100 行)`,
      },
      {
        value: `SELECT COUNT(*) AS total_rows\nFROM ${q(firstTable)};\n\nSELECT *\nFROM ${q(secondTable)}\nLIMIT 50;`,
        label: `多语句只读脚本 (2 个结果 Tab)`,
      },
      {
        value: `SELECT *\nFROM ${q(firstTable)}\nWHERE id >= :min_id\nLIMIT 50;`,
        label: `命名参数绑定模板 (:min_id)`,
      },
      {
        value: buildReadOnlyExplainSql(engine, `SELECT * FROM ${q(firstTable)} LIMIT 50`),
        label: `${engine.toUpperCase()} 原生 EXPLAIN`,
      },
    ];
  }, [engine, schemaSnapshot]);

  // Execute a single read-only statement via streaming `query_v1_start` and return collected rows
  const streamSingleStatement = useCallback(
    async (
      sql: string,
      onProgress?: (cols: string[], rows: ValueEnvelopeV2[][], totalRows: number) => void,
    ): Promise<{
      columns: string[];
      rows: ValueEnvelopeV2[][];
      totalRows: number;
      elapsedMs: number;
      status: 'completed' | 'cancelled' | 'failed';
      error: string | null;
      taskId: string;
    }> => {
      const t0 = performance.now();
      let columns: string[] = [];
      let rows: ValueEnvelopeV2[][] = [];
      let totalRows = 0;

      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (
          status: 'completed' | 'cancelled' | 'failed',
          errMsg: string | null,
          taskId: string,
        ) => {
          if (settled) return;
          settled = true;
          activeBatchTaskRef.current = null;
          resolve({
            columns,
            rows,
            totalRows,
            elapsedMs: Math.max(1, Math.round(performance.now() - t0)),
            status,
            error: errMsg,
            taskId,
          });
        };

        void startQueryV1(
          {
            protocolVersion: QUERY_PROTOCOL_VERSION,
            connId: tab.connId,
            generation,
            ownerId: tab.id,
            sql,
            page: buildKeysetPageRequest(pageState),
            readOnly: true,
            ackTimeoutMs: 15_000,
            maxRowsPerChunk: pageState.limit,
          },
          (event: QueryStreamEventV1) => {
            if (event.event === 'chunk') {
              if (columns.length === 0 && event.columns.length > 0) {
                columns = event.columns;
              }
              rows = rows.concat(event.rows);
              totalRows += event.rows.length;
              onProgress?.(columns, rows, totalRows);
              void ackQueryV1({
                protocolVersion: QUERY_PROTOCOL_VERSION,
                taskId: event.taskId,
                connId: event.connId,
                generation: event.connGeneration,
                ownerId: tab.id,
                ackSeq: event.seq,
              }).catch(() => {});
            } else if (event.event === 'terminal') {
              if (event.status === 'Completed') {
                finish('completed', null, event.taskId);
              } else if (event.status === 'Cancelled') {
                finish('cancelled', event.reason ?? '查询已取消', event.taskId);
              } else {
                finish('failed', event.reason ?? '查询执行失败', event.taskId);
              }
            }
          },
        )
          .then((startRes) => {
            activeBatchTaskRef.current = {
              taskId: startRes.taskId,
              connId: startRes.connId,
              generation: startRes.generation,
            };
          })
          .catch((err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
      });
    },
    [generation, pageState, tab.connId, tab.id],
  );

  // Execute a write or DDL statement (either auto-commit via `sql_execute_write` or inside active tx via `sql_tx_exec`)
  const runWriteSql = useCallback(
    async (sql: string, confirmedTargetName?: string, forceInTx?: boolean) => {
      const inTx = forceInTx ?? txStatus.active;
      setWritingExec(true);
      setTabError(tab.id, null);
      setLastWriteResult(null);
      const t0 = performance.now();
      try {
        if (inTx) {
          const res = await execInSqlTx({
            connId: tab.connId,
            generation,
            ownerId: tab.id,
            sql,
            writeCapability: capabilityToken ?? null,
            confirmedTargetName: confirmedTargetName ?? null,
            rowLimit: pageState.limit,
          });
          setTxStatus(res.txStatus);
          setElapsedMs(res.elapsedMs || Math.max(1, Math.round(performance.now() - t0)));
          setDangerousConfirm(null);
          setConfirmInput('');
          if (res.isWrite || res.isDdl) {
            setLastWriteResult({
              auditId: res.auditId ?? 'tx-session',
              rowsAffected: res.rowsAffected,
              elapsedMs: res.elapsedMs,
              statementKind: res.statementKind,
              isDdl: res.isDdl,
              message: res.message,
            });
            toast.success(res.message);
            if (res.isDdl) onSchemaChanged?.();
          } else {
            const rsId = `tx-res-${Date.now()}`;
            setResultSets([
              {
                id: rsId,
                label: `事务结果 #1`,
                sql,
                columns: res.columns,
                rows: res.rows,
                totalRows: res.rows.length,
                elapsedMs: res.elapsedMs,
                status: 'completed',
                error: null,
                truncated: res.truncated,
              },
            ]);
            setActiveResultId(rsId);
            setSubTab('results');
          }
          persistHistoryEntry({
            sql,
            status: 'completed',
            durationMs: res.elapsedMs,
            rowsReturned: res.isWrite ? res.rowsAffected : res.rows.length,
          });
          return;
        }

        const res = await executeSqlWrite({
          connId: tab.connId,
          generation,
          ownerId: tab.id,
          sql,
          writeCapability: capabilityToken ?? null,
          confirmedTargetName: confirmedTargetName ?? null,
        });
        setElapsedMs(res.elapsedMs || Math.max(1, Math.round(performance.now() - t0)));
        setLastWriteResult(res);
        setDangerousConfirm(null);
        setConfirmInput('');
        toast.success(res.message);
        persistHistoryEntry({
          sql,
          status: 'completed',
          durationMs: res.elapsedMs,
          rowsReturned: res.rowsAffected,
        });
        if (res.isDdl) {
          onSchemaChanged?.();
        }
      } catch (err) {
        const apiErr = err as Partial<ApiErrorShape> | null;
        if (apiErr && apiErr.code === 'DANGEROUS_SQL_CONFIRMATION_REQUIRED') {
          const targetName =
            typeof apiErr.details?.targetName === 'string' ? apiErr.details.targetName : '';
          const statementKind =
            typeof apiErr.details?.statementKind === 'string'
              ? apiErr.details.statementKind
              : 'DANGEROUS';
          if (targetName) {
            setDangerousConfirm({
              sql,
              targetName,
              statementKind,
              message: apiErr.message ?? '高危 SQL 需要输入目标表名二次确认',
              inTransaction: inTx,
            });
            setConfirmInput('');
            return;
          }
        }
        const msg = formatIpcError(err);
        const dur = Math.max(1, Math.round(performance.now() - t0));
        setElapsedMs(dur);
        setTabError(tab.id, msg);
        toast.error(msg);
        persistHistoryEntry({
          sql,
          status: 'blocked',
          durationMs: dur,
          rowsReturned: 0,
        });
      } finally {
        setWritingExec(false);
      }
    },
    [
      capabilityToken,
      generation,
      onSchemaChanged,
      pageState.limit,
      persistHistoryEntry,
      setTabError,
      tab.connId,
      tab.id,
      txStatus.active,
    ],
  );

  // Main execute entrypoint: supports parameter binding, Rust sql_analyze multi-statement readonly,
  // active explicit transaction routing, single guarded writes, and streaming query_v1.
  const executeQuery = useCallback(
    async (sqlOverride?: string, targetSubTab: 'results' | 'explain' = 'results') => {
      const editorSelection =
        sqlOverride === undefined ? editorRef.current?.getSelectedSql() ?? selectedSql : '';
      const rawSql = (sqlOverride ?? (editorSelection || tab.sqlText)).trim();
      if (!rawSql) return;
      setResultPaneCollapsed(false);

      // Apply named parameter bindings if present in the target SQL
      let sql = rawSql;
      const neededParams = extractSqlParameters(rawSql);
      if (neededParams.length > 0) {
        try {
          sql = bindSqlParameters(rawSql, paramValues);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setTabError(tab.id, msg);
          toast.warn(msg);
          return;
        }
      }

      // If an explicit transaction is open, route single statement through `sql_tx_exec`
      if (txStatus.active && targetSubTab !== 'explain') {
        await runWriteSql(sql, undefined, true);
        return;
      }

      // Authoritative Rust analysis to plan multi-statement read-only vs single write
      if (isTauriRuntime && targetSubTab !== 'explain') {
        try {
          const analyzed = await analyzeSqlConsole({
            connId: tab.connId,
            generation,
            sql,
          });
          setAnalysis(analyzed);
          setDiagnostics(analyzed.diagnostics);

          const syntaxErr = analyzed.diagnostics.find((d) => d.severity === 'error');
          if (syntaxErr && analyzed.statements.length === 0) {
            const msg = `${syntaxErr.code} (行 ${syntaxErr.line}:${syntaxErr.col}): ${syntaxErr.message}`;
            setTabError(tab.id, msg);
            toast.error(msg);
            return;
          }

          // Multi-statement script handling
          if (analyzed.statements.length > 1) {
            if (!analyzed.allReadOnly || !analyzed.canExecuteMultiReadonly) {
              const msg =
                'MULTI_STATEMENT_BLOCKED: 含写入或 DDL 的多语句脚本禁止批量执行；请选中单条写语句后按 Ctrl+Enter 单独执行。';
              setTabError(tab.id, msg);
              toast.error(msg);
              persistHistoryEntry({ sql, status: 'blocked', rowsReturned: 0 });
              return;
            }

            // Execute each read-only statement sequentially, creating independent result tabs!
            batchCancelRef.current = false;
            setBatchRunning(true);
            setTabError(tab.id, null);
            setLastWriteResult(null);
            setSubTab('results');
            const initialTabs: ResultSetTab[] = analyzed.statements.map((st, idx) => ({
              id: `rs-${Date.now()}-${idx}`,
              label: `结果 #${idx + 1}`,
              sql: st.sql,
              columns: [],
              rows: [],
              totalRows: 0,
              elapsedMs: null,
              status: 'running',
              error: null,
            }));
            setResultSets(initialTabs);
            setActiveResultId(initialTabs[0]?.id ?? null);
            const batchT0 = performance.now();

            try {
              for (let idx = 0; idx < analyzed.statements.length; idx += 1) {
                const st = analyzed.statements[idx]!;
                const tabEntry = initialTabs[idx]!;
                if (batchCancelRef.current) {
                  setResultSets((prev) =>
                    prev.map((r) =>
                      r.id === tabEntry.id
                        ? { ...r, status: 'cancelled', error: '已被用户取消' }
                        : r,
                    ),
                  );
                  continue;
                }
                try {
                  const res = await streamSingleStatement(st.sql, (cols, rows, totalRows) => {
                    setResultSets((prev) =>
                      prev.map((r) =>
                        r.id === tabEntry.id ? { ...r, columns: cols, rows, totalRows } : r,
                      ),
                    );
                  });
                  setResultSets((prev) =>
                    prev.map((r) =>
                      r.id === tabEntry.id
                        ? {
                            ...r,
                            columns: res.columns,
                            rows: res.rows,
                            totalRows: res.totalRows,
                            elapsedMs: res.elapsedMs,
                            status: res.status,
                            error: res.error,
                          }
                        : r,
                    ),
                  );
                  persistHistoryEntry({
                    sql: st.sql,
                    status: res.status,
                    durationMs: res.elapsedMs,
                    rowsReturned: res.totalRows,
                    taskId: res.taskId,
                  });
                  if (res.status === 'cancelled') {
                    batchCancelRef.current = true;
                  }
                } catch (err) {
                  const errMsg = formatIpcError(err);
                  setResultSets((prev) =>
                    prev.map((r) =>
                      r.id === tabEntry.id
                        ? { ...r, status: 'failed', error: errMsg }
                        : r,
                    ),
                  );
                  persistHistoryEntry({
                    sql: st.sql,
                    status: 'failed',
                    rowsReturned: 0,
                  });
                }
              }
            } finally {
              setElapsedMs(Math.max(1, Math.round(performance.now() - batchT0)));
              setBatchRunning(false);
            }
            return;
          }

          // Single statement classified by Rust SqlGuard
          const single = analyzed.statements[0];
          if (single && (single.isWrite || single.isDdl)) {
            await runWriteSql(single.sql);
            return;
          }
        } catch {
          // Fallback to direct execution path (Rust still enforces DefaultSqlGuard on execution!)
        }
      }

      if (targetSubTab !== 'explain' && isLikelyWriteOrDdlSql(sql)) {
        await runWriteSql(sql);
        return;
      }

      // Single read-only query (or EXPLAIN) via streaming query_v1_start
      if (!beginTaskStart(tab.id)) return;
      setTabError(tab.id, null);
      setLastWriteResult(null);
      const isExplainSql =
        targetSubTab === 'explain' || /^EXPLAIN\b/i.test(stripLeadingSqlComments(sql));
      setSubTab(isExplainSql ? 'explain' : 'results');
      const t0 = performance.now();

      const singleResId = `rs-${Date.now()}-0`;
      if (!isExplainSql) {
        setResultSets([
          {
            id: singleResId,
            label: '结果 #1',
            sql,
            columns: [],
            rows: [],
            totalRows: 0,
            elapsedMs: null,
            status: 'running',
            error: null,
          },
        ]);
        setActiveResultId(singleResId);
      } else {
        setExplainResult({ columns: [], rows: [], sql, elapsedMs: null });
      }

      let accCols: string[] = [];
      let accRows: ValueEnvelopeV2[][] = [];

      const finalizeEvent = (event: QueryStreamEventV1) => {
        if (event.event === 'chunk') {
          if (accCols.length === 0 && event.columns.length > 0) {
            accCols = event.columns;
          }
          accRows = accRows.concat(event.rows);
          if (isExplainSql) {
            setExplainResult({
              columns: accCols,
              rows: accRows,
              sql,
              elapsedMs: Math.max(1, Math.round(performance.now() - t0)),
            });
          } else {
            setResultSets((prev) =>
              prev.map((r) =>
                r.id === singleResId
                  ? { ...r, columns: accCols, rows: accRows, totalRows: accRows.length }
                  : r,
              ),
            );
          }
          void ackQueryV1({
            protocolVersion: QUERY_PROTOCOL_VERSION,
            taskId: event.taskId,
            connId: event.connId,
            generation: event.connGeneration,
            ownerId: tab.id,
            ackSeq: event.seq,
          }).catch(() => {});
        } else if (event.event === 'terminal') {
          const dur = Math.max(1, Math.round(performance.now() - t0));
          setElapsedMs(dur);
          const termStatus =
            event.status === 'Completed'
              ? 'completed'
              : event.status === 'Cancelled'
                ? 'cancelled'
                : 'failed';
          if (isExplainSql) {
            setExplainResult((prev) => ({ ...prev, elapsedMs: dur }));
          } else {
            setResultSets((prev) =>
              prev.map((r) =>
                r.id === singleResId
                  ? {
                      ...r,
                      totalRows: event.totalRows,
                      elapsedMs: dur,
                      status: termStatus,
                      error: event.reason ?? null,
                    }
                  : r,
              ),
            );
          }
          persistHistoryEntry({
            sql,
            status: termStatus,
            durationMs: dur,
            rowsReturned: event.totalRows,
            taskId: event.taskId,
          });
        }
      };

      try {
        const startRes = await startQueryV1(
          {
            protocolVersion: QUERY_PROTOCOL_VERSION,
            connId: tab.connId,
            generation,
            ownerId: tab.id,
            sql,
            page: buildKeysetPageRequest(pageState),
            readOnly: true,
            ackTimeoutMs: 15_000,
            maxRowsPerChunk: pageState.limit,
          },
          (event) => {
            const verdict = handleStreamEvent(tab.id, event);
            if (verdict === 'accepted') {
              finalizeEvent(event);
            }
          },
        );

        const reg = registerTask({
          taskId: startRes.taskId,
          connId: startRes.connId,
          generation: startRes.generation,
          ownerId: tab.id,
          protocol: 'query_v1',
          status: 'Running',
        });
        if (reg.accepted) {
          for (const ev of reg.drainedEvents) {
            finalizeEvent(ev);
          }
        }
      } catch (err) {
        const msg = formatIpcError(err);
        const dur = Math.max(1, Math.round(performance.now() - t0));
        setElapsedMs(dur);
        setTabError(tab.id, msg);
        if (!isExplainSql) {
          setResultSets((prev) =>
            prev.map((r) =>
              r.id === singleResId ? { ...r, status: 'failed', error: msg, elapsedMs: dur } : r,
            ),
          );
        }
        persistHistoryEntry({
          sql,
          status: 'blocked',
          durationMs: dur,
          rowsReturned: 0,
        });
      } finally {
        endTaskStart(tab.id);
      }
    },
    [
      beginTaskStart,
      endTaskStart,
      generation,
      handleStreamEvent,
      pageState,
      paramValues,
      persistHistoryEntry,
      registerTask,
      runWriteSql,
      selectedSql,
      setTabError,
      streamSingleStatement,
      tab.connId,
      tab.id,
      tab.sqlText,
      txStatus.active,
    ],
  );

  const cancelRunning = useCallback(async () => {
    batchCancelRef.current = true;
    const target = activeBatchTaskRef.current ?? activeTask;
    if (!target) return;
    try {
      await cancelQueryV1({
        protocolVersion: QUERY_PROTOCOL_VERSION,
        taskId: target.taskId,
        connId: target.connId,
        generation: target.generation,
        ownerId: tab.id,
        reason: 'cancelled by SQL console user',
      });
      toast.warn('已发送 SQL 查询取消信号');
    } catch (err) {
      setTabError(tab.id, formatIpcError(err));
    }
  }, [activeTask, setTabError, tab.id]);

  // Explicit transaction actions
  const handleToggleAutoCommit = async () => {
    if (txBusy) return;
    if (autoCommit) {
      setTxBusy(true);
      try {
        const st = await beginSqlTx({
          connId: tab.connId,
          generation,
          ownerId: tab.id,
          writeCapability: capabilityToken ?? null,
        });
        setTxStatus(st);
        setAutoCommit(false);
        toast.info('已开启显式事务（手动 Commit / Rollback 模式）');
      } catch (err) {
        toast.error(`开启事务失败: ${formatIpcError(err)}`);
      } finally {
        setTxBusy(false);
      }
    } else if (txStatus.active) {
      toast.warn('当前仍有未提交事务，请先点击 Commit 或 Rollback 再切回 Auto-commit');
    } else {
      setAutoCommit(true);
    }
  };

  const handleCommitTx = async () => {
    if (!txStatus.active || txBusy) return;
    setTxBusy(true);
    try {
      const st = await commitSqlTx({
        connId: tab.connId,
        generation,
        ownerId: tab.id,
      });
      setTxStatus(st);
      setAutoCommit(true);
      toast.success('事务已 COMMIT 提交');
      onSchemaChanged?.();
    } catch (err) {
      toast.error(`COMMIT 失败: ${formatIpcError(err)}`);
    } finally {
      setTxBusy(false);
    }
  };

  const handleRollbackTx = async (savepoint?: string) => {
    if (!txStatus.active || txBusy) return;
    setTxBusy(true);
    try {
      const st = await rollbackSqlTx({
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        savepoint: savepoint ?? null,
      });
      setTxStatus(st);
      if (!st.active) {
        setAutoCommit(true);
        toast.info('事务已 ROLLBACK 回滚');
      } else {
        toast.info(`已回滚至 Savepoint "${savepoint}"`);
      }
    } catch (err) {
      toast.error(`ROLLBACK 失败: ${formatIpcError(err)}`);
    } finally {
      setTxBusy(false);
    }
  };

  const handleCreateSavepoint = async () => {
    const name = savepointInput.trim() || `sp_${txStatus.savepoints.length + 1}`;
    if (!txStatus.active || txBusy) return;
    setTxBusy(true);
    try {
      const st = await manageSqlTxSavepoint({
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        name,
        action: 'create',
      });
      setTxStatus(st);
      setSavepointInput('');
      setShowSavepointInput(false);
      toast.success(`已创建 Savepoint "${name}"`);
    } catch (err) {
      toast.error(`创建 Savepoint 失败: ${formatIpcError(err)}`);
    } finally {
      setTxBusy(false);
    }
  };

  const handleReleaseSavepoint = async (name: string) => {
    if (!txStatus.active || txBusy) return;
    setTxBusy(true);
    try {
      const st = await manageSqlTxSavepoint({
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        name,
        action: 'release',
      });
      setTxStatus(st);
      toast.info(`已释放 Savepoint "${name}"`);
    } catch (err) {
      toast.error(`释放 Savepoint 失败: ${formatIpcError(err)}`);
    } finally {
      setTxBusy(false);
    }
  };

  // Direct query result export via Rust Scoped FS + MaskingPolicy + atomic export
  const handleOpenExportResult = () => {
    const sqlToExport = activeResultSet?.sql || tab.sqlText.trim();
    if (!sqlToExport) {
      toast.warn('当前没有可导出的只读查询结果');
      return;
    }
    const ext = exportFormat;
    setExportFileName(`query_result_${Date.now()}.${ext}`);
    setExportResultMsg(null);
    setExportModalOpen(true);
  };

  const handleStartDirectExport = async () => {
    const sqlToExport = (activeResultSet?.sql || tab.sqlText).trim();
    if (!sqlToExport || exportRunning) return;
    setExportRunning(true);
    setExportResultMsg(null);
    try {
      const safeRel = exportFileName.trim() || `query_result.${exportFormat}`;
      const handle = await registerScopedTransferFile(safeRel);
      const res = await startExport({
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        table: { schema: null, name: 'query_result' },
        sql: sqlToExport,
        destinationHandle: handle,
        format: exportFormat,
        maskMode: exportMaskMode,
        writeCapability: capabilityToken ?? null,
        includeUtf8Bom: exportFormat === 'csv',
        csvNullToken: '\\N',
      });
      if (res.cancelled) {
        setExportResultMsg('导出已取消，临时文件已自动清理。');
        toast.warn('查询结果导出已取消');
      } else {
        const msg = `导出成功：${res.rowsWritten.toLocaleString()} 行（${res.bytesWritten.toLocaleString()} B）→ ${res.destinationPath ?? safeRel}`;
        setExportResultMsg(msg);
        toast.success(msg);
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setExportResultMsg(`导出失败：${msg}`);
      toast.error(`导出失败: ${msg}`);
    } finally {
      setExportRunning(false);
    }
  };

  const handlePageSizeChange = (size: PageSize) => {
    setPageState((prev) => ({ ...prev, limit: size }));
  };

  const handleResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = editorHeight;
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(480, Math.max(110, startHeight + (ev.clientY - startY)));
      setEditorHeight(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const lastExecSignalRef = useRef(executeSignal);
  useEffect(() => {
    if (executeSignal > lastExecSignalRef.current && !isRunning) {
      lastExecSignalRef.current = executeSignal;
      void executeQuery();
    } else {
      lastExecSignalRef.current = executeSignal;
    }
  }, [executeQuery, executeSignal, isRunning]);

  const handleRunExplain = () => {
    const raw = (editorRef.current?.getSelectedSql() || selectedSql || tab.sqlText)
      .trim()
      .replace(/;+\s*$/, '');
    if (!raw) return;
    let bound = raw;
    if (extractSqlParameters(raw).length > 0) {
      try {
        bound = bindSqlParameters(raw, paramValues);
      } catch (err) {
        toast.warn(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    const explainSql = buildReadOnlyExplainSql(engine, bound);
    void executeQuery(explainSql, 'explain');
  };

  // Merge persisted history (rivet_meta.db) with in-memory history for browser preview fallback
  const mergedHistory = useMemo(() => {
    const source =
      persistedHistory.length > 0
        ? persistedHistory
        : storeHistory
            .filter((h) => h.connId === tab.connId)
            .map((h) => ({
              id: h.id,
              connId: h.connId,
              generation: h.generation,
              statementHash: h.statementHash,
              sqlRedacted: h.sqlRedacted,
              status: h.status,
              durationMs: null,
              rowsReturned: h.rowsReturned,
              createdAt: h.createdAt,
            }));
    const q = historySearch.trim().toLowerCase();
    return source.filter((item) => {
      if (historyStatusFilter !== 'all' && item.status !== historyStatusFilter) return false;
      if (!q) return true;
      return (
        item.sqlRedacted.toLowerCase().includes(q) ||
        item.statementHash.toLowerCase().includes(q) ||
        item.status.toLowerCase().includes(q)
      );
    });
  }, [historySearch, historyStatusFilter, persistedHistory, storeHistory, tab.connId]);

  const displayedColumns = activeResultSet ? activeResultSet.columns : tab.result.columns;
  const displayedRows = activeResultSet ? activeResultSet.rows : tab.result.rows;
  const displayedTotalRows = activeResultSet ? activeResultSet.totalRows : tab.result.totalRows;
  const activeResultSql = activeResultSet?.sql || tab.sqlText;
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  // Load real database / schema catalog for the active SQL tab connection
  useEffect(() => {
    let cancelled = false;
    if (!isTauriRuntime || connectionState !== 'ready') {
      setCatalog(null);
      return;
    }
    void discoverConnectionCatalog({ connId: tab.connId, generation })
      .then((res) => {
        if (!cancelled) setCatalog(res);
      })
      .catch(() => {
        if (!cancelled) setCatalog(null);
      });
    return () => {
      cancelled = true;
    };
  }, [connectionState, generation, tab.connId]);

  const dbSelectorChoices = useMemo(() => {
    if (engine === 'postgres' && catalog && catalog.schemas.length > 0) {
      return catalog.schemas;
    }
    if (catalog && catalog.databases.length > 0) {
      return catalog.databases;
    }
    const fallback = databaseName ? databaseName.split(/[\\/]/).pop() || databaseName : engine;
    return [fallback];
  }, [catalog, databaseName, engine]);

  const currentDbSelectorValue = useMemo(() => {
    if (engine === 'postgres') {
      return catalog?.currentSchema ?? databaseName ?? dbSelectorChoices[0] ?? 'public';
    }
    if (engine === 'mysql') {
      return catalog?.currentDatabase ?? databaseName ?? dbSelectorChoices[0] ?? '';
    }
    return catalog?.currentDatabase ?? (databaseName ? databaseName.split(/[\\/]/).pop() || 'main' : 'main');
  }, [catalog?.currentDatabase, catalog?.currentSchema, databaseName, dbSelectorChoices, engine]);

  // Resolve whether current SQL result set supports Navicat-style quick inline editing
  const editTarget = useMemo(
    () => resolveEditableResultTarget(activeResultSql, displayedColumns, schemaSnapshot),
    [activeResultSql, displayedColumns, schemaSnapshot],
  );

  // Reset staged edits whenever result set identity, rows, or connection changes
  useEffect(() => {
    setResultStagedRows({});
    setResultInsertedRows([]);
  }, [activeResultSet?.id, displayedRows, generation, tab.connId]);

  const resultStagedCounts = useMemo(
    () => countStagedChanges(resultStagedRows, resultInsertedRows),
    [resultInsertedRows, resultStagedRows],
  );

  const buildResultTypedEnvelope = useCallback(
    (raw: string, isNull: boolean, orig?: ValueEnvelopeV2, declaredType?: string): ValueEnvelopeV2 => {
      if (isNull) return { kind: 'null', nullable: true };
      const dt = (declaredType ?? '').toUpperCase();
      if (orig?.kind === 'int64' || dt.includes('INT')) {
        return { kind: 'int64', text: raw.trim(), signed: true };
      }
      if (orig?.kind === 'uInt64') {
        return { kind: 'uInt64', text: raw.trim() };
      }
      if (orig?.kind === 'decimal' || dt.includes('DECIMAL') || dt.includes('NUMERIC')) {
        const trimmed = raw.trim();
        const dotIdx = trimmed.indexOf('.');
        const scale = dotIdx >= 0 ? trimmed.length - dotIdx - 1 : 0;
        const precision = Math.max(1, trimmed.replace(/[-+.]/g, '').length);
        return { kind: 'decimal', text: trimmed, precision, scale };
      }
      if (orig?.kind === 'json' || dt.includes('JSON')) {
        return { kind: 'json', text: raw, binary: false };
      }
      return { kind: 'text', text: raw };
    },
    [],
  );

  const handleResultStageEdit = useCallback(
    (rowIndex: number, colIndex: number, nextRaw: string, isNull: boolean) => {
      if (!editTarget.editable || !editTarget.tableMeta) return;
      const origRow = displayedRows[rowIndex];
      const colName = displayedColumns[colIndex];
      if (!origRow || !colName) return;
      if (editTarget.readOnlyColumns.has(colName)) {
        toast.info(`列「${colName}」来自关联表，仅主表 ${editTarget.tableMeta.name} 的列可快速编辑`);
        return;
      }
      const meta = editTarget.tableMeta.columns.find((c) => c.name === colName);
      const nextVal = buildResultTypedEnvelope(nextRaw, isNull, origRow[colIndex], meta?.dataType);
      setResultStagedRows((prev) => {
        const res = stageCellEditOnSnapshots(prev, {
          connId: tab.connId,
          generation,
          tableName: editTarget.tableMeta!.name,
          columns: displayedColumns,
          pkCols: editTarget.pkColumns,
          row: origRow,
          colName,
          nextVal,
        });
        if (res.error) {
          toast.error(res.error);
          return prev;
        }
        return res.next;
      });
    },
    [buildResultTypedEnvelope, displayedColumns, displayedRows, editTarget, generation, tab.connId],
  );

  const handleResultToggleDelete = useCallback(
    (rowIndex: number) => {
      if (!editTarget.editable || !editTarget.tableMeta) return;
      const origRow = displayedRows[rowIndex];
      if (!origRow) return;
      setResultStagedRows((prev) => {
        const res = toggleStageDeleteOnSnapshots(prev, {
          connId: tab.connId,
          generation,
          tableName: editTarget.tableMeta!.name,
          columns: displayedColumns,
          pkCols: editTarget.pkColumns,
          row: origRow,
        });
        if (res.error) {
          toast.error(res.error);
          return prev;
        }
        return res.next;
      });
    },
    [displayedColumns, displayedRows, editTarget, generation, tab.connId],
  );

  const handleResultAddInsert = useCallback(() => {
    if (!editTarget.editable || !editTarget.tableMeta || editTarget.isJoinBaseOnly) return;
    const tempId = `sql-ins-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setResultInsertedRows((prev) => [
      {
        tempId,
        connId: tab.connId,
        generation,
        tableName: editTarget.tableMeta!.name,
        cells: {},
      },
      ...prev,
    ]);
  }, [editTarget, generation, tab.connId]);

  const handleResultUpdateInsertCell = useCallback(
    (tempId: string, colName: string, nextRaw: string, isNull: boolean) => {
      const meta = editTarget.tableMeta?.columns.find((c) => c.name === colName);
      const nextVal = buildResultTypedEnvelope(nextRaw, isNull, undefined, meta?.dataType);
      setResultInsertedRows((prev) =>
        prev.map((row) =>
          row.tempId === tempId ? { ...row, cells: { ...row.cells, [colName]: nextVal } } : row,
        ),
      );
    },
    [buildResultTypedEnvelope, editTarget.tableMeta],
  );

  const handleResultRemoveInsert = useCallback((tempId: string) => {
    setResultInsertedRows((prev) => prev.filter((r) => r.tempId !== tempId));
  }, []);

  const handleCommitResultEdits = useCallback(async () => {
    if (committingResultEdits || !editTarget.editable || !editTarget.tableMeta) return;
    const tableName = editTarget.tableMeta.name;
    const ins = buildInsertChangesFromDrafts(
      resultInsertedRows,
      tab.connId,
      generation,
      tableName,
      editTarget.pkColumns,
    );
    if (ins.error) {
      toast.error(ins.error);
      return;
    }
    const upd = buildRowChangesFromSnapshots(resultStagedRows, tab.connId, generation, tableName);
    if (upd.error) {
      toast.error(upd.error);
      return;
    }
    // Strip any non-base-table columns from expectedValues snapshots for JOIN result commits
    const allowedColsLower = new Set(editTarget.tableMeta.columns.map((c) => c.name.toLowerCase()));
    const sanitizedUpd = upd.changes.map((ch) => ({
      ...ch,
      edits: ch.edits.filter((e) => allowedColsLower.has(e.column.toLowerCase())),
      expectedValues: ch.expectedValues.filter((ev) =>
        allowedColsLower.has(ev.column.toLowerCase()),
      ),
    }));
    const changes = [...ins.changes, ...sanitizedUpd];
    if (changes.length === 0) return;

    setCommittingResultEdits(true);
    try {
      const res = await commitGridTx({
        connId: tab.connId,
        generation,
        ownerId: tab.id,
        table: { schema: editTarget.tableMeta.schema ?? null, name: tableName },
        primaryKeyColumns: editTarget.pkColumns,
        changes,
        atomic: true,
        writeCapability: capabilityToken ?? '',
      });
      const committed = Number(res.committed ?? 0);
      const conflicts = Array.isArray(res.conflicts) ? res.conflicts.length : 0;
      if (conflicts > 0) {
        toast.warn(`快速编辑触发乐观锁冲突（conflicts=${conflicts}），已自动回滚，请刷新后重试`);
        return;
      }
      toast.success(
        `已原子提交 ${committed} 行更改到 ${tableName}（审计 ${String(res.auditId ?? '').slice(0, 8)}）`,
      );
      setResultStagedRows({});
      setResultInsertedRows([]);
      void executeQuery(activeResultSql);
    } catch (err) {
      toast.error(`提交更改失败: ${formatIpcError(err)}`);
    } finally {
      setCommittingResultEdits(false);
    }
  }, [
    activeResultSql,
    capabilityToken,
    committingResultEdits,
    editTarget,
    executeQuery,
    generation,
    resultInsertedRows,
    resultStagedRows,
    tab.connId,
    tab.id,
  ]);

  const lastCommitSignalRef = useRef(commitSignal);
  useEffect(() => {
    if (commitSignal > lastCommitSignalRef.current) {
      lastCommitSignalRef.current = commitSignal;
      if (resultStagedCounts.total > 0) {
        void handleCommitResultEdits();
      }
    } else {
      lastCommitSignalRef.current = commitSignal;
    }
  }, [commitSignal, handleCommitResultEdits, resultStagedCounts.total]);

  const handleEditorContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();

      const ed = editorRef.current;
      const hasSelection = ed?.hasSelection() ?? Boolean(selectedSql);
      const selectedText = ed?.getSelectedSql() || selectedSql;
      const currentStmt = ed?.getCurrentStatement() ?? null;
      const canUndo = ed?.canUndo() ?? false;
      const canRedo = ed?.canRedo() ?? false;
      const hasDocText = tab.sqlText.length > 0;
      const hasSql = tab.sqlText.trim().length > 0;
      const canRun = !isRunning && connectionState !== 'degraded' && connectionState !== 'closed' && hasSql;
      const canExplain = !isRunning && connectionState === 'ready' && hasSql;
      const copyTargetText = hasSelection ? selectedText : (currentStmt?.text ?? tab.sqlText.trim());

      const copyWithQuotes = (style: SqlQuoteCopyStyle, label: string) => {
        if (!copyTargetText) return;
        const quoted = quoteSqlForCopy(copyTargetText, style);
        void navigator.clipboard
          ?.writeText(quoted)
          .then(() => toast.success(`已复制为${label}`))
          .catch(() => toast.warn('复制受剪贴板权限限制'));
      };

      const applyFormatMode = (mode: SqlFormatMode, label: string) => {
        const scope = editorRef.current?.formatSelectionOrAll((s) =>
          formatSqlScript(s, { mode }),
        );
        toast.info(scope === 'selection' ? `已对选中内容应用：${label}` : `已应用：${label}`);
      };

      const items: ContextMenuItem[] = [
        {
          id: 'sql-run',
          label: hasSelection ? '运行已选择的' : '运行当前语句',
          shortcut: 'Ctrl+Enter',
          disabled: !canRun,
          onSelect: () => {
            if (hasSelection) {
              void executeQuery();
            } else if (currentStmt?.text) {
              void executeQuery(currentStmt.text);
            } else {
              void executeQuery();
            }
          },
        },
      ];

      if (onSaveQuery) {
        items.push({
          id: 'sql-save-query',
          label: '保存查询',
          shortcut: 'Ctrl+S',
          disabled: !hasSql,
          onSelect: () => {
            setShowSaveBar(true);
            if (!saveTitle) setSaveTitle(tab.title || '常用查询');
          },
        });
      }

      items.push(
        { id: 'sep-sql-1', label: '', separator: true },
        {
          id: 'sql-undo',
          label: '撤销',
          shortcut: 'Ctrl+Z',
          disabled: !canUndo,
          onSelect: () => editorRef.current?.undo(),
        },
        {
          id: 'sql-redo',
          label: '重做',
          shortcut: 'Ctrl+Y',
          disabled: !canRedo,
          onSelect: () => editorRef.current?.redo(),
        },
        { id: 'sep-sql-2', label: '', separator: true },
        {
          id: 'sql-cut',
          label: '剪切',
          shortcut: 'Ctrl+X',
          disabled: !hasSelection,
          onSelect: () => {
            void editorRef.current?.cutSelection().then((ok) => {
              if (!ok) toast.warn('剪切受浏览器剪贴板限制，请使用 Ctrl+X');
            });
          },
        },
        {
          id: 'sql-copy',
          label: '复制',
          shortcut: 'Ctrl+C',
          disabled: !hasSelection,
          onSelect: () => {
            void editorRef.current?.copySelection().then((ok) => {
              if (!ok) toast.warn('复制受浏览器剪贴板限制，请使用 Ctrl+C');
            });
          },
        },
        {
          id: 'sql-copy-quoted',
          label: '含引号复制',
          disabled: !copyTargetText,
          children: [
            {
              id: 'sql-quote-single',
              label: "单引号 ('...')",
              onSelect: () => copyWithQuotes('single', '单引号字符串'),
            },
            {
              id: 'sql-quote-double',
              label: '双引号 ("...")',
              onSelect: () => copyWithQuotes('double', '双引号字符串'),
            },
            {
              id: 'sql-quote-backtick',
              label: '反引号 (`...`)',
              onSelect: () => copyWithQuotes('backtick', '反引号标识符'),
            },
            {
              id: 'sql-quote-code',
              label: '代码字符串 ("..." +)',
              onSelect: () => copyWithQuotes('code-string', '代码字符串'),
            },
          ],
        },
        {
          id: 'sql-paste',
          label: '粘贴',
          shortcut: 'Ctrl+V',
          onSelect: () => {
            void editorRef.current?.pasteFromClipboard().then((ok) => {
              if (!ok) toast.warn('粘贴受浏览器剪贴板限制，请使用 Ctrl+V');
            });
          },
        },
        { id: 'sep-sql-3', label: '', separator: true },
        {
          id: 'sql-format-beautify',
          label: '美化 SQL',
          disabled: !hasSql,
          onSelect: () => applyFormatMode('standard', '标准美化'),
        },
        {
          id: 'sql-format-options',
          label: '美化 SQL 选项',
          disabled: !hasSql,
          children: [
            {
              id: 'sql-fmt-standard',
              label: '标准美化（多列自动换行）',
              onSelect: () => applyFormatMode('standard', '标准美化'),
            },
            {
              id: 'sql-fmt-expanded',
              label: '展开全部列（每列独立缩进）',
              onSelect: () => applyFormatMode('expanded', '展开全部列'),
            },
            {
              id: 'sql-fmt-compact',
              label: '压缩为单行 SQL',
              onSelect: () => applyFormatMode('compact', '压缩单行'),
            },
          ],
        },
        {
          id: 'sql-format-compact',
          label: '简化 SQL',
          disabled: !hasSql,
          onSelect: () => applyFormatMode('compact', '简化 SQL'),
        },
        {
          id: 'sql-refactor',
          label: '重构',
          disabled: !hasDocText,
          children: [
            {
              id: 'sql-toggle-comment',
              label: '注释 / 取消注释',
              shortcut: 'Ctrl+/',
              onSelect: () => editorRef.current?.toggleComment(),
            },
            { id: 'sep-refactor-1', label: '', separator: true },
            {
              id: 'sql-to-upper',
              label: '转为大写',
              disabled: !hasSelection,
              onSelect: () => editorRef.current?.transformSelectionCase('upper'),
            },
            {
              id: 'sql-to-lower',
              label: '转为小写',
              disabled: !hasSelection,
              onSelect: () => editorRef.current?.transformSelectionCase('lower'),
            },
          ],
        },
        { id: 'sep-sql-4', label: '', separator: true },
      );

      if (onOpenAiAssistant) {
        items.push({
          id: 'sql-ask-ai',
          label: '询问 AI...',
          shortcut: 'Ctrl+I',
          onSelect: () => onOpenAiAssistant(),
        });
      }

      items.push(
        {
          id: 'sql-explain',
          label: '解释 (EXPLAIN)',
          disabled: !canExplain,
          onSelect: () => handleRunExplain(),
        },
        {
          id: 'sql-find-replace',
          label: '查找 / 替换...',
          shortcut: 'Ctrl+F',
          onSelect: () => editorRef.current?.openFindReplace(),
        },
        { id: 'sep-sql-5', label: '', separator: true },
        {
          id: 'sql-completion',
          label: '代码补全',
          shortcut: 'Ctrl+Space',
          onSelect: () => editorRef.current?.triggerCompletion(),
        },
        { id: 'sep-sql-6', label: '', separator: true },
        {
          id: 'sql-select-stmt',
          label: '选择当前语句',
          disabled: !currentStmt,
          onSelect: () => editorRef.current?.selectCurrentStatement(),
        },
        {
          id: 'sql-select-all',
          label: '全选',
          shortcut: 'Ctrl+A',
          disabled: !hasDocText,
          onSelect: () => editorRef.current?.selectAll(),
        },
      );

      setEditorMenu({
        x: e.clientX,
        y: e.clientY,
        items,
      });
    },
    [
      connectionState,
      executeQuery,
      handleRunExplain,
      isRunning,
      onOpenAiAssistant,
      onSaveQuery,
      saveTitle,
      selectedSql,
      tab.sqlText,
      tab.title,
    ],
  );

  return (
    <div className="rv-sql-workspace">
      {/* Navicat Row 1: Action & Authoring Strip (保存 | 美化 SQL | 代码段 | 询问 AI | 查找 | 模板) */}
      <div className="rv-sql-toolbar rv-sql-toolbar-top">
        <div className="rv-grid-toolbar-group">
          {onSaveQuery && (
            <button
              type="button"
              className={`rv-sql-flat-btn ${showSaveBar ? 'is-active' : ''}`}
              onClick={() => {
                setShowSaveBar((s) => !s);
                if (!saveTitle) setSaveTitle(tab.title || '常用查询');
              }}
              title="保存当前 SQL 到已保存查询"
            >
              <IconSave size={13} />
              <span>保存</span>
            </button>
          )}
          <div className="rv-sql-split-wrap">
            <button
              type="button"
              className="rv-sql-flat-btn"
              onClick={() => {
                updateTabSql(tab.id, formatSqlScript(tab.sqlText, { mode: 'standard' }));
                setShowFormatMenu(false);
                toast.info('已美化 SQL（保留数值、参数与字面量）');
              }}
              title="美化 SQL（标准缩进，自动整理多列与子句）"
            >
              <IconFileCode size={13} />
              <span>美化 SQL</span>
            </button>
            <button
              type="button"
              className={`rv-sql-split-caret ${showFormatMenu ? 'is-active' : ''}`}
              onClick={() => setShowFormatMenu((v) => !v)}
              title="选择美化模式（标准 / 逐列展开 / 压缩单行）"
              aria-label="选择 SQL 美化模式"
            >
              <IconChevronDown size={11} />
            </button>
            {showFormatMenu && (
              <div className="rv-sql-format-menu" onMouseLeave={() => setShowFormatMenu(false)}>
                {(
                  [
                    ['standard', '标准美化（多列自动换行）'],
                    ['expanded', '展开全部列（每列独立缩进）'],
                    ['compact', '压缩为单行 SQL'],
                  ] as Array<[SqlFormatMode, string]>
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className="rv-sql-format-menu-item"
                    onClick={() => {
                      updateTabSql(tab.id, formatSqlScript(tab.sqlText, { mode }));
                      setShowFormatMenu(false);
                      toast.info(`已应用：${label}`);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
          {onToggleSnippets && (
            <button
              type="button"
              className={`rv-sql-flat-btn ${snippetsOpen ? 'is-active' : ''}`}
              onClick={onToggleSnippets}
              title="打开/收起右侧 SQL 代码段面板"
            >
              <IconCode size={13} />
              <span>代码段</span>
            </button>
          )}
          {onOpenAiAssistant && (
            <button
              type="button"
              className="rv-sql-flat-btn"
              onClick={onOpenAiAssistant}
              title="打开 Schema-Only AI SQL 助手"
            >
              <IconSparkles size={13} />
              <span>询问 AI</span>
            </button>
          )}
          <button
            type="button"
            className="rv-sql-flat-btn"
            onClick={() => editorRef.current?.openFindReplace()}
            title="查找与替换 (Ctrl+F / Ctrl+H)"
          >
            <IconSearch size={13} />
            <span>查找</span>
          </button>
          <div className="rv-sql-split-wrap">
            <button
              type="button"
              className={`rv-sql-flat-btn ${showTemplateMenu ? 'is-active' : ''}`}
              onClick={() => {
                setShowFormatMenu(false);
                setShowTemplateMenu((v) => !v);
              }}
              title="插入常用 SQL 查询模板"
            >
              <span>SQL 模板</span>
              <IconChevronDown size={11} />
            </button>
            {showTemplateMenu && (
              <div className="rv-sql-format-menu" onMouseLeave={() => setShowTemplateMenu(false)}>
                {templateOptions.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    className="rv-sql-format-menu-item"
                    onClick={() => {
                      updateTabSql(tab.id, opt.value);
                      setShowTemplateMenu(false);
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="rv-sql-toolbar-right">
          <span className="rv-muted mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
            {errorCount > 0 && <span className="rv-diag-pill is-err">{errorCount} 错误</span>}
            {warningCount > 0 && <span className="rv-diag-pill is-warn">{warningCount} 警告</span>}
            {elapsedMs !== null && <span>{elapsedMs} ms</span>}
          </span>
          <button
            type="button"
            className={`rv-icon-btn-xs ${!resultPaneCollapsed ? 'is-active-blue' : ''}`}
            onClick={() => setResultPaneCollapsed((v) => !v)}
            title={resultPaneCollapsed ? '展开底部结果面板' : '收起底部结果面板（专注编写 SQL）'}
            aria-label={resultPaneCollapsed ? '展开结果面板' : '收起结果面板'}
          >
            <span style={{ display: 'inline-flex', transform: 'rotate(90deg)' }}>
              <IconPanelRight size={13} />
            </span>
          </button>
        </div>
      </div>

      {/* Navicat Row 2: Live Connection & Database/Schema Selectors + Run / Stop / Explain + Tx */}
      <div className={`rv-sql-tx-bar ${txStatus.active ? 'is-in-tx' : ''}`}>
        <div className="rv-sql-tx-group">
          <CustomSelect
            size="sm"
            className="rv-sql-picker mono"
            style={{ width: 176 }}
            menuMinWidth={232}
            searchable
            ariaLabel="选择数据库连接"
            title={`当前连接：${connName ?? tab.connId} (${engine.toUpperCase()})`}
            leadingIcon={<span className="rv-db-green-icon"><IconDatabase size={12} /></span>}
            value={tab.connId}
            disabled={isRunning || txStatus.active || connections.length === 0}
            options={
              connections.length > 0
                ? connections.map((c) => ({
                    value: c.id,
                    label: c.name,
                    badge: c.engine.toUpperCase(),
                    icon: <span className="rv-db-green-icon"><IconDatabase size={12} /></span>,
                  }))
                : [
                    {
                      value: tab.connId,
                      label: connName ?? tab.connId,
                      badge: engine.toUpperCase(),
                      icon: <span className="rv-db-green-icon"><IconDatabase size={12} /></span>,
                    },
                  ]
            }
            onChange={(nextId) => {
              if (nextId && nextId !== tab.connId) {
                onSelectConnection?.(nextId);
              }
            }}
          />

          <CustomSelect
            size="sm"
            className="rv-sql-picker mono"
            style={{ width: 146 }}
            menuMinWidth={204}
            searchable
            ariaLabel="选择数据库或 Schema"
            title={
              engine === 'postgres'
                ? '切换当前连接的 Schema (search_path)'
                : engine === 'mysql'
                  ? '切换当前连接的数据库'
                  : 'SQLite 当前数据库'
            }
            leadingIcon={<span className="rv-db-green-icon"><IconDatabase size={12} /></span>}
            value={currentDbSelectorValue}
            disabled={
              isRunning ||
              txStatus.active ||
              switchingCatalog ||
              engine === 'sqlite' ||
              dbSelectorChoices.length <= 1
            }
            options={dbSelectorChoices.map((db) => {
              const isSystemDb = [
                'information_schema',
                'performance_schema',
                'mysql',
                'sys',
                'pg_catalog',
              ].includes(db.toLowerCase());
              return {
                value: db,
                label: db,
                badge: isSystemDb ? 'SYS' : undefined,
                muted: isSystemDb,
                icon: (
                  <span className={isSystemDb ? 'rv-db-sys-icon' : 'rv-db-green-icon'}>
                    <IconDatabase size={12} />
                  </span>
                ),
              };
            })}
            onChange={(nextVal) => {
              if (!nextVal || nextVal === currentDbSelectorValue || !onSwitchDatabaseOrSchema) return;
              setSwitchingCatalog(true);
              void onSwitchDatabaseOrSchema(nextVal).finally(() => setSwitchingCatalog(false));
            }}
          />

          <span className="rv-sql-vsep" />

          <button
            type="button"
            className="rv-sql-run-btn"
            disabled={isRunning || connectionState === 'degraded' || connectionState === 'closed'}
            title={selectedSql ? '运行当前选中的 SQL (Ctrl+Enter)' : '运行 SQL / 多语句只读脚本 (Ctrl+Enter)'}
            onClick={() => void executeQuery()}
          >
            <IconPlay size={12} />
            <span>
              {selectedSql
                ? '运行选中'
                : analysis && analysis.statements.length > 1 && analysis.allReadOnly
                  ? `运行 ${analysis.statements.length} 条`
                  : '运行'}
            </span>
          </button>
          <button
            type="button"
            className="rv-sql-flat-btn"
            disabled={!isRunning}
            onClick={() => void cancelRunning()}
            title="停止当前执行中的查询"
          >
            <IconSquare size={11} />
            <span>停止</span>
          </button>
          <button
            type="button"
            className="rv-sql-flat-btn"
            disabled={isRunning || connectionState !== 'ready'}
            title={`执行 ${engine.toUpperCase()} 原生只读 EXPLAIN 计划`}
            onClick={handleRunExplain}
          >
            <IconCpu size={13} />
            <span>解释</span>
          </button>

          <span className="rv-sql-vsep" />

          <label className="rv-tx-toggle mono" title="关闭 Auto-commit 将立即在后端开启独立数据库事务">
            <input
              type="checkbox"
              checked={autoCommit}
              disabled={txBusy || connectionState !== 'ready'}
              onChange={() => void handleToggleAutoCommit()}
            />
            <span>Auto-commit</span>
          </label>
          {!txStatus.active ? (
            <button
              type="button"
              className="rv-sql-flat-btn"
              disabled={txBusy || connectionState !== 'ready'}
              onClick={() => void handleToggleAutoCommit()}
              title="开启显式事务 (BEGIN)"
            >
              BEGIN
            </button>
          ) : (
            <>
              <span className="rv-tx-active-badge mono">
                事务中 · {txStatus.statementCount} 条语句
              </span>
              <button
                type="button"
                className="btn btn-primary rv-btn-xs"
                disabled={txBusy}
                onClick={() => void handleCommitTx()}
              >
                <IconCheck size={11} />
                <span>Commit</span>
              </button>
              <button
                type="button"
                className="btn btn-danger rv-btn-xs"
                disabled={txBusy}
                onClick={() => void handleRollbackTx()}
              >
                <IconX size={11} />
                <span>Rollback</span>
              </button>
              {showSavepointInput ? (
                <span className="rv-tx-sp-form">
                  <input
                    className="rv-input mono"
                    style={{ width: 110, height: 22, fontSize: 11 }}
                    placeholder={`sp_${txStatus.savepoints.length + 1}`}
                    value={savepointInput}
                    onChange={(e) => setSavepointInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleCreateSavepoint();
                      if (e.key === 'Escape') setShowSavepointInput(false);
                    }}
                    autoFocus
                  />
                  <button
                    type="button"
                    className="btn rv-btn-xs"
                    disabled={txBusy}
                    onClick={() => void handleCreateSavepoint()}
                  >
                    确认
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="btn rv-btn-xs"
                  disabled={txBusy}
                  onClick={() => setShowSavepointInput(true)}
                >
                  + Savepoint
                </button>
              )}
              {txStatus.savepoints.map((sp) => (
                <span key={sp} className="rv-tx-sp-chip mono">
                  <span>{sp}</span>
                  <button
                    type="button"
                    title={`回滚到 Savepoint ${sp}`}
                    onClick={() => void handleRollbackTx(sp)}
                  >
                    回滚
                  </button>
                  <button
                    type="button"
                    title={`释放 Savepoint ${sp}`}
                    onClick={() => void handleReleaseSavepoint(sp)}
                  >
                    ×
                  </button>
                </span>
              ))}
            </>
          )}
        </div>
      </div>

      {/* Named Parameter Binding Bar */}
      {detectedParams.length > 0 && (
        <div className="rv-sql-param-bar">
          <span className="rv-muted mono" style={{ fontSize: 11, flexShrink: 0 }}>
            参数绑定 ({detectedParams.length}):
          </span>
          <div className="rv-sql-param-list">
            {detectedParams.map((name) => {
              const binding = paramValues[name] ?? { name, type: 'string' as SqlParamValueType, value: '' };
              return (
                <div key={name} className="rv-sql-param-chip">
                  <span className="mono" style={{ color: 'var(--accent)', fontSize: 11.5 }}>
                    :{name}
                  </span>
                  <select
                    className="rv-param-type-select mono"
                    value={binding.type}
                    onChange={(e) =>
                      setParamValues((prev) => ({
                        ...prev,
                        [name]: { ...binding, type: e.target.value as SqlParamValueType },
                      }))
                    }
                  >
                    <option value="string">STR</option>
                    <option value="number">NUM</option>
                    <option value="boolean">BOOL</option>
                    <option value="null">NULL</option>
                  </select>
                  {binding.type !== 'null' && (
                    <input
                      className="rv-input mono"
                      style={{ width: 110, height: 22, fontSize: 11.5 }}
                      placeholder={binding.type === 'number' ? '1871549203847192576' : '输入参数值'}
                      value={binding.value}
                      onChange={(e) =>
                        setParamValues((prev) => ({
                          ...prev,
                          [name]: { ...binding, value: e.target.value },
                        }))
                      }
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {showSaveBar && onSaveQuery && (
        <form
          className="rv-where-bar"
          onSubmit={(e) => {
            e.preventDefault();
            if (!saveTitle.trim() || !tab.sqlText.trim() || savingQuery) return;
            setSavingQuery(true);
            void onSaveQuery(saveTitle.trim(), tab.sqlText, false)
              .then(() => {
                setShowSaveBar(false);
                setSaveTitle('');
              })
              .finally(() => setSavingQuery(false));
          }}
        >
          <span className="rv-muted">{tab.savedQueryId ? '更新名称' : '保存名称'}</span>
          <input
            className="rv-input"
            style={{ width: 220, height: 26 }}
            placeholder="例如：高价值订单前 100 条"
            value={saveTitle}
            onChange={(e) => setSaveTitle(e.target.value)}
            autoFocus
          />
          <button
            type="submit"
            className="btn btn-primary"
            style={{ height: 26 }}
            disabled={savingQuery || !saveTitle.trim() || !tab.sqlText.trim()}
          >
            {savingQuery ? '保存中...' : tab.savedQueryId ? '覆盖更新' : '确认保存'}
          </button>
          {tab.savedQueryId && (
            <button
              type="button"
              className="btn"
              style={{ height: 26 }}
              disabled={savingQuery || !saveTitle.trim() || !tab.sqlText.trim()}
              onClick={() => {
                if (!saveTitle.trim() || !tab.sqlText.trim() || savingQuery) return;
                setSavingQuery(true);
                void onSaveQuery(saveTitle.trim(), tab.sqlText, true)
                  .then(() => {
                    setShowSaveBar(false);
                    setSaveTitle('');
                  })
                  .finally(() => setSavingQuery(false));
              }}
            >
              另存为新查询
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost"
            style={{ height: 26 }}
            onClick={() => setShowSaveBar(false)}
          >
            取消
          </button>
        </form>
      )}

      {/* CodeMirror 6 Professional SQL Editor */}
      <div
        className="rv-sql-editor-shell"
        style={resultPaneCollapsed ? { flex: 1, minHeight: 140 } : { height: editorHeight }}
      >
        <SqlEditor
          ref={editorRef}
          value={tab.sqlText}
          engine={engine}
          schemaSnapshot={schemaSnapshot}
          diagnostics={diagnostics}
          onChange={(next) => updateTabSql(tab.id, next)}
          onSelectionChange={setSelectedSql}
          onRunShortcut={() => void executeQuery()}
          onContextMenu={handleEditorContextMenu}
        />
      </div>

      {!resultPaneCollapsed && (
        <div
          className="rv-split-handle"
          onMouseDown={handleResizeMouseDown}
          title="拖拽调整 SQL 编辑器高度"
        />
      )}

      {/* Sleek Navicat-style Result Sub-Tab Bar + Integrated Quick-Edit & Export */}
      <div className={`rv-sql-result-bar ${resultPaneCollapsed ? 'is-collapsed' : ''}`}>
        <div className="rv-result-tabs">
          <button
            type="button"
            className={`rv-result-tab ${!resultPaneCollapsed && subTab === 'results' ? 'is-active' : ''}`}
            onClick={() => {
              setSubTab('results');
              setResultPaneCollapsed(false);
            }}
          >
            <IconTable size={12} />
            <span>结果集</span>
            {(resultSets.length > 1 || displayedTotalRows > 0) && (
              <span className="rv-result-tab-count mono">
                {resultSets.length > 1 ? `${resultSets.length} 组` : displayedTotalRows.toLocaleString()}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`rv-result-tab ${!resultPaneCollapsed && subTab === 'explain' ? 'is-active' : ''}`}
            onClick={() => {
              setSubTab('explain');
              setResultPaneCollapsed(false);
            }}
          >
            <IconCpu size={12} />
            <span>EXPLAIN</span>
            {explainPlan.nodes.length > 0 && (
              <span className="rv-result-tab-count mono">{explainPlan.nodes.length}</span>
            )}
          </button>
          <button
            type="button"
            className={`rv-result-tab ${!resultPaneCollapsed && subTab === 'history' ? 'is-active' : ''}`}
            onClick={() => {
              setSubTab('history');
              setResultPaneCollapsed(false);
              void refreshPersistedHistory();
            }}
          >
            <IconHistory size={12} />
            <span>历史</span>
            {mergedHistory.length > 0 && (
              <span className="rv-result-tab-count mono">{mergedHistory.length}</span>
            )}
          </button>
        </div>

        <div className="rv-sql-result-actions">
          {!resultPaneCollapsed && subTab === 'results' && displayedColumns.length > 0 && (
            <>
              {editTarget.editable && editTarget.tableMeta ? (
                readOnly ? (
                  <>
                    <span className="rv-qe-pill is-ro" title={`只读连接 · 无法直接编辑 ${editTarget.tableMeta.name}`}>
                      只读
                    </span>
                    {onRequestUnlockProd && (
                      <button
                        type="button"
                        className="rv-sql-flat-btn rv-sql-mini-btn"
                        onClick={onRequestUnlockProd}
                      >
                        <IconUnlock size={11} />
                        <span>解锁</span>
                      </button>
                    )}
                  </>
                ) : (
                  <span
                    className="rv-qe-pill is-editable"
                    title={
                      editTarget.isJoinBaseOnly && editTarget.readOnlyColumns.size > 0
                        ? `双击主表列可快速编辑（关联列 ${Array.from(editTarget.readOnlyColumns).join(', ')} 只读）`
                        : `双击单元格快速编辑 · 主键 ${editTarget.pkColumns.join(', ')}`
                    }
                  >
                    可编辑 · {editTarget.tableMeta.name}
                  </span>
                )
              ) : (
                <span
                  className="rv-muted"
                  style={{ fontSize: 11 }}
                  title={editTarget.reason ?? '当前查询结果不支持直接编辑'}
                >
                  只读结果
                </span>
              )}

              {resultStagedCounts.total > 0 && (
                <div className="rv-sql-quickedit-actions">
                  <span className="rv-qe-dirty-count mono">
                    待提交 {resultStagedCounts.total} 项
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary rv-btn-xs"
                    disabled={committingResultEdits}
                    onClick={() => void handleCommitResultEdits()}
                    title="原子提交暂存修改到数据库 (Ctrl+S)"
                  >
                    <IconCheck size={11} />
                    <span>{committingResultEdits ? '提交中...' : '应用更改'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn rv-btn-xs"
                    disabled={committingResultEdits}
                    onClick={() => {
                      setResultStagedRows({});
                      setResultInsertedRows([]);
                    }}
                  >
                    <IconX size={11} />
                    <span>放弃</span>
                  </button>
                </div>
              )}

              <button
                type="button"
                className="rv-sql-flat-btn rv-sql-mini-btn"
                disabled={isRunning || !isTauriRuntime}
                title="将当前结果集通过 Rust 脱敏流式导出为 CSV / JSON / SQL"
                onClick={handleOpenExportResult}
              >
                <IconTransfer size={12} />
                <span>导出</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Multi-Statement Independent Result Set Strip */}
      {subTab === 'results' && resultSets.length > 1 && (
        <div className="rv-sql-multiset-bar">
          {resultSets.map((rs) => (
            <button
              key={rs.id}
              type="button"
              className={`rv-multiset-tab mono ${activeResultSet?.id === rs.id ? 'is-active' : ''} is-${rs.status}`}
              onClick={() => setActiveResultId(rs.id)}
              title={rs.sql}
            >
              <span>{rs.label}</span>
              <span className="rv-muted">
                {rs.status === 'running'
                  ? '运行中...'
                  : rs.status === 'failed'
                    ? '失败'
                    : rs.status === 'cancelled'
                      ? '已取消'
                      : `${rs.totalRows} 行${rs.elapsedMs != null ? ` · ${rs.elapsedMs}ms` : ''}`}
              </span>
            </button>
          ))}
        </div>
      )}

      {lastWriteResult && (
        <div className="rv-sql-write-banner mono">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <IconCheck size={13} />
            <span>{lastWriteResult.message}</span>
          </span>
          <span className="rv-muted">审计 {lastWriteResult.auditId.slice(0, 8)}</span>
        </div>
      )}

      {(tab.result.lastError || activeResultSet?.error) && (
        <div className="rv-error-banner mono" style={{ justifyContent: 'space-between' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <IconZap size={13} />
            <span>{activeResultSet?.error ?? tab.result.lastError}</span>
          </span>
          {readOnly &&
            onRequestUnlockProd &&
            (activeResultSet?.error ?? tab.result.lastError ?? '').includes('FORBIDDEN') && (
              <button type="button" className="btn" onClick={onRequestUnlockProd}>
                <IconUnlock size={12} />
                <span>临时解锁</span>
              </button>
            )}
        </div>
      )}

      {/* Dangerous SQL Confirmation Modal */}
      {dangerousConfirm && (
        <div className="rv-modal-backdrop" onClick={() => setDangerousConfirm(null)}>
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label="高危 SQL 二次确认"
            style={{ maxWidth: 480 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: 'var(--danger)' }}>
                <IconAlertTriangle size={15} />
                <span>高危 SQL 静态安全拦截 ({dangerousConfirm.statementKind})</span>
              </h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setDangerousConfirm(null)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="rv-warn-banner" style={{ borderRadius: 6 }}>
                <IconAlertTriangle size={13} />
                <span>{dangerousConfirm.message}</span>
              </div>
              <pre
                className="rv-history-sql mono"
                style={{
                  margin: 0,
                  whiteSpace: 'pre-wrap',
                  padding: 8,
                  background: 'var(--bg-canvas)',
                  borderRadius: 6,
                }}
              >
                {dangerousConfirm.sql}
              </pre>
              <label className="rv-field">
                <span>
                  请输入目标对象名 <strong className="mono">{dangerousConfirm.targetName}</strong> 以确认执行：
                </span>
                <input
                  className="rv-input mono"
                  autoFocus
                  placeholder={dangerousConfirm.targetName}
                  value={confirmInput}
                  onChange={(e) => setConfirmInput(e.target.value)}
                />
              </label>
            </div>
            <div className="rv-modal-footer">
              <button type="button" className="btn" onClick={() => setDangerousConfirm(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={confirmInput.trim() !== dangerousConfirm.targetName || writingExec}
                onClick={() =>
                  void runWriteSql(
                    dangerousConfirm.sql,
                    confirmInput.trim(),
                    dangerousConfirm.inTransaction,
                  )
                }
              >
                {writingExec ? '执行中...' : '确认执行高危 SQL'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Direct Query Result Export Modal */}
      {exportModalOpen && (
        <div className="rv-modal-backdrop" onClick={() => !exportRunning && setExportModalOpen(false)}>
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label="导出查询结果集"
            style={{ maxWidth: 480 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <IconTransfer size={15} />
                <span>直接导出当前 SQL 结果集</span>
              </h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                disabled={exportRunning}
                onClick={() => setExportModalOpen(false)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="rv-muted" style={{ fontSize: 12 }}>
                由 Rust 后端以只读 SQL Guard 重新流式执行并经 MaskingPolicy + 原子临时文件写出，绝不信任前端内存数据。
              </div>
              <pre
                className="rv-history-sql mono"
                style={{
                  margin: 0,
                  maxHeight: 90,
                  overflow: 'auto',
                  padding: 8,
                  background: 'var(--bg-canvas)',
                  borderRadius: 6,
                }}
              >
                {activeResultSet?.sql || tab.sqlText}
              </pre>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <label className="rv-field">
                  <span>导出格式</span>
                  <select
                    className="rv-input"
                    value={exportFormat}
                    onChange={(e) => {
                      const fmt = e.target.value as 'csv' | 'json' | 'sql';
                      setExportFormat(fmt);
                      setExportFileName((prev) => prev.replace(/\.(csv|json|sql)$/i, '') + `.${fmt}`);
                    }}
                  >
                    <option value="csv">CSV (RFC-4180 + UTF-8 BOM)</option>
                    <option value="json">JSON Array (无损高精度)</option>
                    <option value="sql">SQL INSERT 语句</option>
                  </select>
                </label>
                <label className="rv-field">
                  <span>PII 脱敏策略</span>
                  <select
                    className="rv-input"
                    value={exportMaskMode}
                    onChange={(e) =>
                      setExportMaskMode(e.target.value as 'masked' | 'unmaskedAuthorized')
                    }
                  >
                    <option value="masked">脱敏导出（默认推荐）</option>
                    <option value="unmaskedAuthorized">明文授权导出（需 WriteCapability）</option>
                  </select>
                </label>
              </div>
              <label className="rv-field">
                <span>目标文件名（写入受控导出目录）</span>
                <input
                  className="rv-input mono"
                  value={exportFileName}
                  onChange={(e) => setExportFileName(e.target.value)}
                />
              </label>
              {exportResultMsg && (
                <div className="rv-muted mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                  {exportResultMsg}
                </div>
              )}
            </div>
            <div className="rv-modal-footer">
              {exportRunning && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => void cancelTransferTask()}
                >
                  取消导出
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={exportRunning}
                onClick={() => setExportModalOpen(false)}
              >
                关闭
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={exportRunning || !exportFileName.trim()}
                onClick={() => void handleStartDirectExport()}
              >
                {exportRunning ? '流式导出中...' : '开始原子导出'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Output Area */}
      {!resultPaneCollapsed && (
      <div className="rv-sql-output">
        {subTab === 'results' ? (
          <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            <DataGrid
              chromeMode="result"
              emptyStateHint={
                elapsedMs !== null
                  ? '查询已执行，返回 0 行'
                  : '按 Ctrl+Enter 或点击上方「运行」执行当前 SQL'
              }
              connId={tab.connId}
              generation={generation}
              ownerId={tab.id}
              engine={engine}
              tableSchema={editTarget.tableMeta?.schema ?? null}
              tableName={editTarget.tableMeta?.name ?? 'query_result'}
              columns={displayedColumns}
              columnMeta={editTarget.tableMeta?.columns}
              foreignKeys={editTarget.tableMeta?.foreignKeys}
              pkCols={editTarget.pkColumns}
              rows={displayedRows}
              totalRows={displayedTotalRows}
              pageState={pageState}
              isLoading={isRunning}
              editable={editTarget.editable && !readOnly}
              readOnlyColumns={editTarget.readOnlyColumns}
              stagedRowsByKey={resultStagedRows}
              insertedRows={resultInsertedRows}
              onStageCellEdit={handleResultStageEdit}
              onToggleStageDelete={handleResultToggleDelete}
              onAddInsertRow={
                editTarget.editable && !readOnly && !editTarget.isJoinBaseOnly
                  ? handleResultAddInsert
                  : undefined
              }
              onUpdateInsertCell={handleResultUpdateInsertCell}
              onRemoveInsertRow={handleResultRemoveInsert}
              onChangePageSize={handlePageSizeChange}
              onRefresh={() => void executeQuery(activeResultSet?.sql)}
            />
          </div>
        ) : subTab === 'explain' ? (
          <div className="rv-explain-list">
            {explainPlan.nodes.length === 0 ? (
              <div className="rv-grid-empty">
                <IconCpu size={22} />
                <span>
                  点击上方「EXPLAIN」查看 {engine.toUpperCase()} 原生只读执行计划（绝不触发 EXPLAIN ANALYZE 写入）
                </span>
                <button
                  type="button"
                  className="btn"
                  onClick={handleRunExplain}
                  disabled={isRunning || connectionState !== 'ready'}
                >
                  立即分析当前 SQL
                </button>
              </div>
            ) : (
              <>
                <div className="rv-explain-summary-bar">
                  <span className="mono" style={{ fontSize: 12 }}>
                    {explainPlan.summary}
                    {explainResult.elapsedMs != null ? ` · ${explainResult.elapsedMs} ms` : ''}
                  </span>
                  <button
                    type="button"
                    className="btn rv-btn-xs"
                    onClick={() => setShowRawExplain((v) => !v)}
                  >
                    {showRawExplain ? '结构化视图' : '原始 JSON / 文本'}
                  </button>
                </div>
                {showRawExplain ? (
                  <pre className="rv-explain-raw mono">{explainPlan.rawText}</pre>
                ) : (
                  explainPlan.nodes.map((node) => (
                    <div
                      key={node.id}
                      className="rv-explain-card"
                      style={{ marginLeft: `${Math.min(node.depth, 6) * 18}px` }}
                    >
                      <div className="rv-explain-head">
                        <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                          {node.title}
                        </span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          {node.cost && (
                            <span className="rv-muted mono" style={{ fontSize: 11 }}>
                              cost={node.cost}
                            </span>
                          )}
                          {node.rowsEstimate && (
                            <span className="rv-muted mono" style={{ fontSize: 11 }}>
                              rows≈{node.rowsEstimate}
                            </span>
                          )}
                          <span
                            className={`rv-explain-badge mono ${
                              node.badge === 'index'
                                ? 'is-index'
                                : node.badge === 'scan'
                                  ? 'is-scan'
                                  : node.badge === 'sort'
                                    ? 'is-sort'
                                    : 'is-info'
                            }`}
                          >
                            {node.badgeLabel}
                          </span>
                        </div>
                      </div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                        {node.detail}
                      </div>
                    </div>
                  ))
                )}
              </>
            )}
          </div>
        ) : (
          <div className="rv-history-list">
            <div className="rv-history-filter-bar">
              <div className="rv-search-box" style={{ flex: 1, maxWidth: 320 }}>
                <IconSearch size={12} />
                <input
                  className="rv-search-input"
                  placeholder="搜索已持久化脱敏 SQL 或哈希..."
                  value={historySearch}
                  onChange={(e) => setHistorySearch(e.target.value)}
                />
              </div>
              <select
                className="rv-param-type-select mono"
                value={historyStatusFilter}
                onChange={(e) => setHistoryStatusFilter(e.target.value)}
              >
                <option value="all">全部状态</option>
                <option value="completed">completed</option>
                <option value="cancelled">cancelled</option>
                <option value="failed">failed</option>
                <option value="blocked">blocked</option>
              </select>
            </div>
            {mergedHistory.length === 0 ? (
              <div className="rv-grid-empty">尚无匹配的脱敏执行历史（字面量已在 Rust 侧脱敏）</div>
            ) : (
              mergedHistory.map((item) => (
                <div
                  key={item.id}
                  className="rv-history-item is-clickable"
                  title="点击回填到当前 SQL 编辑器"
                  onClick={() => {
                    updateTabSql(tab.id, item.sqlRedacted);
                    toast.info('已将脱敏 SQL 回填到编辑器');
                  }}
                >
                  <div className="rv-history-meta mono">
                    <span className={`rv-status-pill rv-status-${item.status}`}>{item.status}</span>
                    <span>{item.statementHash}</span>
                    {item.rowsReturned != null && <span>{item.rowsReturned} rows</span>}
                    {item.durationMs != null && <span>{item.durationMs} ms</span>}
                    <span className="rv-muted">{item.createdAt.slice(0, 19).replace('T', ' ')}</span>
                  </div>
                  <div className="rv-history-sql mono">{item.sqlRedacted}</div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
      )}
      <ContextMenu menu={editorMenu} onClose={() => setEditorMenu(null)} />
    </div>
  );
};
