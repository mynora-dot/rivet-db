import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconCpu,
  IconFileCode,
  IconHistory,
  IconLock,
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
  commitSqlTx,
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
import type { ConnectionState } from '../store/connection';
import { useWorkspaceStore, type TabView } from '../store/workspace';
import { redactSqlForHistory } from './editor';
import { buildReadOnlyExplainSql, parseNativeExplainResult } from './explain';
import { formatSqlScript } from './formatter';
import {
  bindSqlParameters,
  extractSqlParameters,
  type SqlParamBinding,
  type SqlParamValueType,
} from './parameters';
import { SqlEditor, type SqlEditorHandle } from './SqlEditor';

const isTauriRuntime =
  typeof window !== 'undefined' &&
  Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

export interface SqlConsoleProps {
  tab: TabView;
  engine?: 'sqlite' | 'mysql' | 'postgres';
  generation: number;
  readOnly: boolean;
  connectionState?: ConnectionState;
  schemaSnapshot?: SchemaSnapshotDto | null;
  capabilityToken?: string | null;
  executeSignal?: number;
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
  generation,
  readOnly,
  connectionState = 'ready',
  schemaSnapshot = null,
  capabilityToken = null,
  executeSignal = 0,
  onSaveQuery,
  onOpenAiAssistant,
  onSchemaChanged,
  onRequestUnlockProd,
}) => {
  const [pageState, setPageState] = useState(() => createInitialKeysetState(500));
  const [subTab, setSubTab] = useState<'results' | 'explain' | 'history'>('results');
  const [editorHeight, setEditorHeight] = useState(215);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [showSaveBar, setShowSaveBar] = useState(false);
  const [saveTitle, setSaveTitle] = useState('');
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
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  return (
    <div className="rv-sql-workspace">
      {/* Primary SQL Action Toolbar */}
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          <button
            type="button"
            className="btn btn-primary"
            disabled={isRunning || connectionState === 'degraded' || connectionState === 'closed'}
            title={selectedSql ? '运行当前选中的 SQL (Ctrl+Enter)' : '运行 SQL / 多语句只读脚本 (Ctrl+Enter)'}
            onClick={() => void executeQuery()}
          >
            <IconPlay size={12} />
            <span>
              {selectedSql
                ? '运行选中'
                : analysis && analysis.statements.length > 1 && analysis.allReadOnly
                  ? `运行 ${analysis.statements.length} 条只读`
                  : '运行'}
            </span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={isRunning || connectionState !== 'ready'}
            title={`执行 ${engine.toUpperCase()} 原生只读 EXPLAIN 计划`}
            onClick={handleRunExplain}
          >
            <IconCpu size={13} />
            <span>EXPLAIN</span>
          </button>
          {isRunning && (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void cancelRunning()}
            >
              <IconSquare size={11} />
              <span>取消</span>
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => editorRef.current?.openFindReplace()}
            title="查找与替换 (Ctrl+F / Ctrl+H)"
          >
            <IconSearch size={13} />
            <span>查找</span>
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              updateTabSql(tab.id, formatSqlScript(tab.sqlText));
              toast.info('已按方言安全格式化 SQL');
            }}
            title="格式化 SQL（保留字面量与注释）"
          >
            <IconFileCode size={13} />
            <span>格式化</span>
          </button>
          {onSaveQuery && (
            <button
              type="button"
              className={`btn ${showSaveBar ? 'btn-active' : ''}`}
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
          {onOpenAiAssistant && (
            <button
              type="button"
              className="btn"
              onClick={onOpenAiAssistant}
              title="打开 Schema-Only AI SQL 助手"
            >
              <IconSparkles size={13} />
              <span>AI 助手</span>
            </button>
          )}
          <CustomSelect
            style={{ width: 152 }}
            ariaLabel="快捷 SQL 模板"
            value=""
            placeholder="SQL 模板"
            options={templateOptions}
            onChange={(tpl) => {
              if (!tpl) return;
              updateTabSql(tab.id, tpl);
            }}
          />
        </div>

        <span className="rv-muted mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
          <span
            className={`rv-tx-conn-dot ${
              connectionState === 'ready'
                ? 'is-ready'
                : connectionState === 'connecting'
                  ? 'is-connecting'
                  : 'is-degraded'
            }`}
            title={`连接状态：${connectionState}`}
          />
          {readOnly ? <IconLock size={12} /> : <IconUnlock size={12} />}
          <span>{readOnly ? 'Rust SQL Guard 只读' : '读写会话'}</span>
          {errorCount > 0 && <span className="rv-diag-pill is-err">{errorCount} 错误</span>}
          {warningCount > 0 && <span className="rv-diag-pill is-warn">{warningCount} 警告</span>}
          {elapsedMs !== null && <span>· {elapsedMs} ms</span>}
        </span>
      </div>

      {/* Explicit Transaction Control Bar */}
      <div className={`rv-sql-tx-bar ${txStatus.active ? 'is-in-tx' : ''}`}>
        <div className="rv-sql-tx-group">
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
              className="btn rv-btn-xs"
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
        <span className="rv-muted mono" style={{ fontSize: 11 }}>
          {engine.toUpperCase()} · Gen #{generation} ·{' '}
          {schemaSnapshot ? `${schemaSnapshot.tables.length} 表补全就绪` : '等待元数据'}
        </span>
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
      <div className="rv-sql-editor-shell" style={{ height: editorHeight }}>
        <SqlEditor
          ref={editorRef}
          value={tab.sqlText}
          engine={engine}
          schemaSnapshot={schemaSnapshot}
          diagnostics={diagnostics}
          onChange={(next) => updateTabSql(tab.id, next)}
          onSelectionChange={setSelectedSql}
          onRunShortcut={() => void executeQuery()}
        />
      </div>

      <div
        className="rv-split-handle"
        onMouseDown={handleResizeMouseDown}
        title="拖拽调整 SQL 编辑器高度"
      />

      {/* Result Sub-tabs + Direct Export */}
      <div className="rv-sql-result-bar">
        <div className="rv-segmented">
          <button
            type="button"
            className={`rv-seg-btn ${subTab === 'results' ? 'is-active' : ''}`}
            onClick={() => setSubTab('results')}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <IconTable size={12} />
              结果集 ({resultSets.length > 1 ? `${resultSets.length} 组` : displayedTotalRows.toLocaleString()})
            </span>
          </button>
          <button
            type="button"
            className={`rv-seg-btn ${subTab === 'explain' ? 'is-active' : ''}`}
            onClick={() => setSubTab('explain')}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <IconCpu size={12} />
              EXPLAIN ({explainPlan.nodes.length})
            </span>
          </button>
          <button
            type="button"
            className={`rv-seg-btn ${subTab === 'history' ? 'is-active' : ''}`}
            onClick={() => {
              setSubTab('history');
              void refreshPersistedHistory();
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <IconHistory size={12} />
              历史 ({mergedHistory.length})
            </span>
          </button>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          {subTab === 'results' && (displayedColumns.length > 0 || activeResultSet) && (
            <button
              type="button"
              className="btn rv-btn-xs"
              disabled={isRunning || !isTauriRuntime}
              title="将当前结果集对应只读 SQL 通过 Rust 脱敏流式导出为 CSV / JSON / SQL"
              onClick={handleOpenExportResult}
            >
              <IconTransfer size={12} />
              <span>导出结果</span>
            </button>
          )}
          <span className="rv-muted mono" style={{ fontSize: 11 }}>
            Ctrl+Enter 运行 · Ctrl+F 查找替换 · Ctrl+Space 补全
          </span>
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
      <div className="rv-sql-output">
        {subTab === 'results' ? (
          <DataGrid
            connId={tab.connId}
            generation={generation}
            ownerId={tab.id}
            engine={engine}
            tableName="query_result"
            columns={displayedColumns}
            rows={displayedRows}
            totalRows={displayedTotalRows}
            pageState={pageState}
            isLoading={isRunning}
            onChangePageSize={handlePageSizeChange}
            onRefresh={() => void executeQuery(activeResultSet?.sql)}
          />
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
    </div>
  );
};
