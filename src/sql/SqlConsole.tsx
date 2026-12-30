import { writeNotice } from '../ipc/writeOutcome';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from '../components/ContextMenu';
import {
  IconAlertTriangle,
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCode,
  IconCpu,
  IconDatabase,
  IconDownload,
  IconFileCode,
  IconHistory,
  IconInfo,
  IconLayoutGrid,
  IconList,
  IconLock,
  IconPlay,
  IconSave,
  IconSearch,
  IconSquare,
  IconTable,
  IconTerminal,
  IconUnlock,
  IconX,
  IconZap,
} from '../components/Icons';
import { NvMiniConn, NvMiniDb } from '../components/NavicatIcons';
import { CustomSelect, type SelectOption } from '../components/Select';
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
  getAiConfig,
  getSqlTxStatus,
  inlineCompleteSql,
  listQueryHistory,
  manageSqlTxSavepoint,
  QUERY_PROTOCOL_VERSION,
  recordQueryHistory,
  registerScopedTransferFile,
  rollbackSqlTx,
  startExport,
  startQueryV1,
  type AiConfigViewDto,
  type AiInlineCompletionModeDto,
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
import { completeWriteRange } from './lexical';
import { formatSqlScript, type SqlFormatMode } from './formatter';
import {
  bindSqlParameters,
  extractSqlParameters,
  type SqlParamBinding,
  type SqlParamValueType,
} from './parameters';
import { resolveEditableResultTarget } from './resultEdit';
import {
  buildExecutionRunFromWriteError,
  buildExecutionRunFromWriteSuccess,
  createExecutionRun,
  parseSqlErrorDisplay,
  type SqlExecutionEntry,
  type SqlExecutionRun,
} from './executionSummary';
import { SqlExecutionPanel } from './SqlExecutionPanel';
import { ExplainPlanView } from './ExplainPlanView';
import {
  formatElapsedMs,
  formatExecutionStatusZh,
  formatTimestampLocal,
  ResultSubToolbar,
  SqlHighlight,
  StatusBadge,
} from './resultPanelPrimitives';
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
  onConnectConnection?: () => void;
  schemaSnapshot?: SchemaSnapshotDto | null;
  capabilityToken?: string | null;
  executeSignal?: number;
  commitSignal?: number;
  snippetsOpen?: boolean;
  onToggleSnippets?: () => void;
  onSelectConnection?: (nextConnId: string) => void;
  onSwitchDatabaseOrSchema?: (nextValue: string) => Promise<void>;
  onSaveQuery?: (title: string, sqlText: string, saveAsNew?: boolean) => Promise<void>;
  onOpenAudit?: () => void;
  onOpenAiAssistant?: (initialPrompt?: string) => void;
  onOpenAiSettings?: () => void;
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

interface ExplainResultEntry {
  id: string;
  label: string;
  sql: string;
  columns: string[];
  rows: ValueEnvelopeV2[][];
  elapsedMs: number | null;
  error?: string | null;
}

function splitSqlStatementsFallback(sql: string): string[] {
  const statements: string[] = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? '';

    if (inLineComment) {
      buf += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      buf += ch;
      if (ch === '*' && next === '/') {
        buf += '/';
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (inSingle) {
      buf += ch;
      if (ch === "'" && next === "'") {
        buf += "'";
        i += 1;
      } else if (ch === "'" && sql[i - 1] !== '\\') {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      buf += ch;
      if (ch === '"' && next === '"') {
        buf += '"';
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      buf += ch;
      if (ch === '`') inBacktick = false;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      buf += '--';
      i += 1;
      continue;
    }
    if (ch === '#') {
      inLineComment = true;
      buf += ch;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      buf += '/*';
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      buf += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      buf += ch;
      continue;
    }
    if (ch === ';') {
      const trimmed = buf.trim();
      if (trimmed && stripLeadingSqlComments(trimmed).length > 0) {
        statements.push(trimmed);
      }
      buf = '';
      continue;
    }
    buf += ch;
  }

  const tail = buf.trim();
  if (tail && stripLeadingSqlComments(tail).length > 0) {
    statements.push(tail);
  }
  return statements;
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
  onConnectConnection,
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
  onOpenAiSettings,
  onOpenAudit,
  onSchemaChanged,
  onRequestUnlockProd,
}) => {
  const [pageState, setPageState] = useState(() => createInitialKeysetState(500));
  const [subTab, setSubTab] = useState<'messages' | 'summary' | 'results' | 'explain' | 'history'>('results');
  const [executionRun, setExecutionRun] = useState<SqlExecutionRun | null>(null);
  const [editorHeight, setEditorHeight] = useState<number>(() => {
    if (typeof window === 'undefined') return 220;
    const workspaceAvail = Math.max(360, window.innerHeight - 196);
    return Math.round(Math.max(186, Math.min(246, workspaceAvail * 0.36)));
  });
  const [resultPaneCollapsed, setResultPaneCollapsed] = useState(false);
  const [resultPaneMaximized, setResultPaneMaximized] = useState(false);
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Record<string, boolean>>({});
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [showSaveBar, setShowSaveBar] = useState(false);
  const [showRunMenu, setShowRunMenu] = useState(false);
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
    connId: string;
    generation: number;
    draft: string;
    params: Record<string, SqlParamBinding>;
  } | null>(null);
  const [confirmInput, setConfirmInput] = useState('');

  // Authoritative Rust diagnostics from `sql_analyze`
  const [analysis, setAnalysis] = useState<SqlAnalyzeResponseDto | null>(null);
  const [diagnostics, setDiagnostics] = useState<SqlDiagnosticDto[]>([]);

  // Multi-statement independent result sets & EXPLAIN entries
  const [resultSets, setResultSets] = useState<ResultSetTab[]>([]);
  const [activeResultId, setActiveResultId] = useState<string | null>(null);
  const [explainResults, setExplainResults] = useState<ExplainResultEntry[]>([]);
  const [activeExplainIdx, setActiveExplainIdx] = useState<number>(0);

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

  // A table-name confirmation cannot follow a draft across connections or edits.
  const staleConfirmation = Boolean(dangerousConfirm && (
    dangerousConfirm.connId !== tab.connId || dangerousConfirm.generation !== generation ||
    dangerousConfirm.draft !== tab.sqlText || dangerousConfirm.params !== paramValues ||
    dangerousConfirm.inTransaction !== txStatus.active || connectionState !== 'ready'
  ));
  useEffect(() => {
    if (!staleConfirmation) return;
    setDangerousConfirm(null);
    setConfirmInput('');
    toast.warn('SQL、参数或连接已变化，原确认已失效。');
  }, [staleConfirmation]);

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
  const [aiInlineMode, setAiInlineMode] = useState<AiInlineCompletionModeDto>('manual');
  const [aiInlineBusy, setAiInlineBusy] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime) return;
    void getAiConfig()
      .then((cfg) => {
        setAiInlineMode(cfg.enabled ? cfg.inlineCompletionMode : 'off');
      })
      .catch(() => {});
    const onChanged = (ev: Event) => {
      const custom = ev as CustomEvent<AiConfigViewDto>;
      if (custom.detail) {
        setAiInlineMode(custom.detail.enabled ? custom.detail.inlineCompletionMode : 'off');
      }
    };
    window.addEventListener('rivet:ai-config-changed', onChanged);
    return () => window.removeEventListener('rivet:ai-config-changed', onChanged);
  }, []);

  const handleRequestAiInlineComplete = useCallback(
    async (input: { prefixSql: string; suffixSql: string; activeTables: string[] }) => {
      if (!isTauriRuntime) return null;
      if (connectionState && connectionState !== 'ready') {
        return null;
      }
      setAiInlineBusy(true);
      try {
        return await inlineCompleteSql({
          connId: tab.connId,
          generation,
          prefixSql: input.prefixSql,
          suffixSql: input.suffixSql,
          activeTables: input.activeTables,
        });
      } catch (err) {
        if (aiInlineMode === 'manual') {
          toast.error(`AI 行内补全失败: ${formatIpcError(err)}`);
        }
        return null;
      } finally {
        setAiInlineBusy(false);
      }
    },
    [aiInlineMode, connectionState, generation, tab.connId],
  );

  const editorRef = useRef<SqlEditorHandle | null>(null);
  const runMenuRef = useRef<HTMLDivElement | null>(null);
  const formatMenuRef = useRef<HTMLDivElement | null>(null);
  const templateMenuRef = useRef<HTMLDivElement | null>(null);
  const batchCancelRef = useRef(false);

  useEffect(() => {
    if (!showRunMenu && !showFormatMenu && !showTemplateMenu) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (showRunMenu && !runMenuRef.current?.contains(target)) setShowRunMenu(false);
      if (showFormatMenu && !formatMenuRef.current?.contains(target)) setShowFormatMenu(false);
      if (showTemplateMenu && !templateMenuRef.current?.contains(target)) setShowTemplateMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowRunMenu(false);
        setShowFormatMenu(false);
        setShowTemplateMenu(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [showFormatMenu, showRunMenu, showTemplateMenu]);
  const activeBatchTaskRef = useRef<{ taskId: string; connId: string; generation: number } | null>(
    null,
  );

  const updateTabSql = useWorkspaceStore((s) => s.updateTabSql);
  const beginTaskStart = useWorkspaceStore((s) => s.beginTaskStart);
  const endTaskStart = useWorkspaceStore((s) => s.endTaskStart);
  const registerTask = useWorkspaceStore((s) => s.registerTask);
  const handleStreamEvent = useWorkspaceStore((s) => s.handleStreamEvent);
  const setWriteNotice = useWorkspaceStore((s) => s.setWriteNotice);
  const setTabError = useWorkspaceStore((s) => s.setTabError);
  const recordHistory = useWorkspaceStore((s) => s.recordHistory);
  const openTab = useWorkspaceStore((s) => s.openTab);
  const markSqlReviewed = useWorkspaceStore((s) => s.markSqlReviewed);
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
  const detectedParams = useMemo(() => extractSqlParameters(tab.sqlText, engine), [tab.sqlText, engine]);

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
    if (!isTauriRuntime || connectionState !== 'ready') {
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
      return;
    }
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
  }, [connectionState, generation, tab.connId, tab.id]);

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
  const executionError =
    tab.result.lastError ?? (lastWriteResult || writingExec ? null : activeResultSet?.error);

  const activeExplainEntry = useMemo<ExplainResultEntry | null>(() => {
    if (explainResults.length === 0) return null;
    return explainResults[activeExplainIdx] ?? explainResults[0] ?? null;
  }, [activeExplainIdx, explainResults]);

  const explainPlan = useMemo(
    () =>
      parseNativeExplainResult(
        engine,
        activeExplainEntry ? activeExplainEntry.columns : [],
        activeExplainEntry ? activeExplainEntry.rows : [],
      ),
    [engine, activeExplainEntry],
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
      queryTimeMs: number;
      fetchTimeMs: number;
      status: 'completed' | 'cancelled' | 'failed';
      error: string | null;
      taskId: string;
    }> => {
      const t0 = performance.now();
      let firstChunkAt: number | null = null;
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
          const endPerf = performance.now();
          const totalMs = Math.max(1, Math.round(endPerf - t0));
          const queryTimeMs =
            firstChunkAt !== null ? Math.max(0, Math.round(firstChunkAt - t0)) : totalMs;
          const fetchTimeMs =
            firstChunkAt !== null ? Math.max(0, Math.round(endPerf - firstChunkAt)) : 0;
          resolve({
            columns,
            rows,
            totalRows,
            elapsedMs: totalMs,
            queryTimeMs,
            fetchTimeMs,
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
              if (firstChunkAt === null) {
                firstChunkAt = performance.now();
              }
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

  // The script mode is opt-in and submitted once, as a single backend transaction.
  const runWriteSql = useCallback(
    async (
      sql: string,
      confirmedTargetName?: string,
      mode: 'single' | 'script' | 'transaction' = txStatus.active ? 'transaction' : 'single',
    ) => {
      if (tab.sqlReview) return;
      if (tab.writeNotice) { toast.warn(tab.writeNotice.message); return; }
      const inTx = mode === 'transaction';
      setWritingExec(true);
      setTabError(tab.id, null);
      setLastWriteResult(null);
      const startedAtDate = new Date();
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
          const dur = res.elapsedMs || Math.max(1, Math.round(performance.now() - t0));
          setElapsedMs(dur);
          setDangerousConfirm(null);
          setConfirmInput('');
          setExecutionRun(
            createExecutionRun(
              [
                {
                  id: `tx-stmt-${Date.now()}`,
                  index: 1,
                  sql,
                  status: 'ok',
                  message:
                    res.isWrite || res.isDdl
                      ? res.isDdl
                        ? 'OK'
                        : `Affected rows: ${res.rowsAffected}`
                      : `OK · 返回 ${res.rows.length} 行`,
                  rowsAffected: res.isWrite ? res.rowsAffected : null,
                  rowsReturned: !res.isWrite && !res.isDdl ? res.rows.length : null,
                  queryTimeMs: dur,
                  fetchTimeMs: 0,
                },
              ],
              startedAtDate,
              new Date(),
              dur,
            ),
          );
          if (res.isWrite || res.isDdl) {
            setLastWriteResult({
              auditId: res.auditId ?? 'tx-session',
              rowsAffected: res.rowsAffected,
              elapsedMs: res.elapsedMs,
              statementKind: res.statementKind,
              isDdl: res.isDdl,
              message: res.message,
            });
            setSubTab('summary');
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

        const res = await executeSqlWrite(
          {
            connId: tab.connId,
            generation,
            ownerId: tab.id,
            sql,
            writeCapability: capabilityToken ?? null,
            confirmedTargetName: confirmedTargetName ?? null,
          },
          mode,
        );
        const dur = res.elapsedMs || Math.max(1, Math.round(performance.now() - t0));
        setElapsedMs(dur);
        setLastWriteResult(res);
        setExecutionRun(
          buildExecutionRunFromWriteSuccess(sql, res, startedAtDate, new Date(), dur),
        );
        setSubTab('summary');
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
        const notice = writeNotice(err);
        if (notice) {
          setDangerousConfirm(null);
          setExecutionRun(null);
          setWriteNotice(tab.id, notice);
          return;
        }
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
              connId: tab.connId, generation, draft: tab.sqlText, params: paramValues,
            });
            setConfirmInput('');
            return;
          }
        }
        const dur = Math.max(1, Math.round(performance.now() - t0));
        const { run, parsed } = buildExecutionRunFromWriteError(
          sql,
          err,
          startedAtDate,
          new Date(),
          dur,
        );
        setExecutionRun(run);
        setSubTab('summary');
        setElapsedMs(run.totalTimeMs);
        setTabError(tab.id, parsed.message);
        toast.error(parsed.message);
        persistHistoryEntry({
          sql,
          status: apiErr?.code === 'INVALID_SQL' ? 'failed' : 'blocked',
          durationMs: run.totalTimeMs,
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
      tab.writeNotice,
      tab.sqlText,
      paramValues,
      tab.sqlReview,
      setWriteNotice,
    ],
  );

  // Analyze the complete selection before routing any statement to a driver.
  const executeQuery = useCallback(
    async (sqlOverride?: string, targetSubTab: 'results' | 'explain' = 'results',
      scope: 'auto' | 'current' | 'selection' | 'all' = 'auto') => {
      if (dangerousConfirm) return;
      if (tab.sqlReview) {
        toast.warn('请先核对并补全 SQL，当前草稿不能直接运行。');
        return;
      }
      const range = sqlOverride === undefined ? editorRef.current?.getRunRange(scope) : null;
      if (!range && sqlOverride === undefined && (scope !== 'all' || editorRef.current)) {
        toast.warn('没有可运行的语句，请检查编辑器和选区。');
        return;
      }
      const rawSql = range ? range.doc.slice(range.from, range.to) : sqlOverride ?? tab.sqlText;
      if (isRunning || !rawSql.trim()) return;
      if (isTauriRuntime && connectionState !== 'ready') {
        toast.warn(
          connectionState === 'connecting'
            ? '正在连接数据库，请稍候...'
            : '当前连接尚未打开，请先手动打开连接后再运行 SQL',
        );
        return;
      }
      setResultPaneCollapsed(false);
      setLastWriteResult(null);

      // Apply named parameter bindings if present in the target SQL
      let sql = rawSql;
      const neededParams = extractSqlParameters(rawSql, engine);
      if (neededParams.length > 0) {
        try {
          sql = bindSqlParameters(rawSql, paramValues, engine);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const now = new Date();
          setExecutionRun(
            createExecutionRun(
              [
                {
                  id: `param-err-${Date.now()}`,
                  index: 1,
                  sql: rawSql,
                  status: 'error',
                  message: msg,
                  queryTimeMs: 0,
                  fetchTimeMs: 0,
                },
              ],
              now,
              now,
              0,
            ),
          );
          setSubTab('summary');
          setTabError(tab.id, msg);
          toast.warn(msg);
          return;
        }
      }

      if (isTauriRuntime && targetSubTab !== 'explain') {
        const analyzeStartedAt = new Date();
        try {
          const analyzed = await analyzeSqlConsole({
            connId: tab.connId,
            generation,
            sql,
          });
          setAnalysis(analyzed);
          setDiagnostics(analyzed.diagnostics);

          const syntaxErr = analyzed.diagnostics.find((d) => d.severity === 'error');
          if (syntaxErr) {
            const msg = `${syntaxErr.code} (行 ${syntaxErr.line}:${syntaxErr.col}): ${syntaxErr.message}`;
            const now = new Date();
            setExecutionRun(
              createExecutionRun(
                [
                  {
                    id: `syntax-err-${Date.now()}`,
                    index: 1,
                    startLine: syntaxErr.line,
                    sql,
                    status: 'error',
                    message: msg,
                    errorCode: syntaxErr.code,
                    queryTimeMs: 0,
                    fetchTimeMs: 0,
                  },
                ],
                analyzeStartedAt,
                now,
                0,
              ),
            );
            setSubTab('summary');
            setTabError(tab.id, msg);
            toast.error(msg);
            persistHistoryEntry({ sql, status: 'blocked', rowsReturned: 0 });
            return;
          }

          if (analyzed.statements.some((stmt) => stmt.isWrite || stmt.isDdl)) {
            // Overrides are read-only result refreshes, never a second entry point for DML.
            if (sqlOverride !== undefined || (range && !completeWriteRange(range, engine, analyzed.statements.length))) {
              const msg = '选区未覆盖完整写入语句。请选中整条 SQL（含全部条件）或运行当前语句。';
              setTabError(tab.id, msg);
              toast.warn(msg);
              return;
            }
            const current = useWorkspaceStore.getState().tabs.tabs.find((t) => t.id === tab.id);
            if (!current || current.connId !== tab.connId || current.sqlReview ||
                current.sqlText !== tab.sqlText || (range && range.doc !== tab.sqlText.replace(/\r\n?/g, '\n'))) {
              toast.warn('SQL 或连接已变化，请核对后重新运行。');
              return;
            }
          }

          if (txStatus.active) {
            if (analyzed.statements.length > 1) {
              const msg = '手动事务中请选中单条语句执行。要整段运行，请先提交或回滚当前事务。';
              const now = new Date();
              setExecutionRun(
                createExecutionRun(
                  [
                    {
                      id: `tx-multi-${Date.now()}`,
                      index: 1,
                      sql,
                      status: 'error',
                      message: msg,
                      queryTimeMs: 0,
                      fetchTimeMs: 0,
                    },
                  ],
                  analyzeStartedAt,
                  now,
                  0,
                ),
              );
              setSubTab('summary');
              setTabError(tab.id, msg);
              toast.warn(msg);
              return;
            }
            await runWriteSql(sql, undefined, 'transaction');
            return;
          }

          // Multi-statement script handling
          if (analyzed.statements.length > 1) {
            if (analyzed.canExecuteMultiWrite) {
              setSubTab('summary');
              await runWriteSql(sql, undefined, 'script');
              return;
            }
            if (!analyzed.allReadOnly || !analyzed.canExecuteMultiReadonly) {
              const msg = 'MULTI_STATEMENT_BLOCKED: 无法安全批量执行，请选中单条语句执行。';
              const now = new Date();
              setExecutionRun(
                createExecutionRun(
                  [
                    {
                      id: `multi-block-${Date.now()}`,
                      index: 1,
                      sql,
                      status: 'error',
                      message: msg,
                      errorCode: 'MULTI_STATEMENT_BLOCKED',
                      queryTimeMs: 0,
                      fetchTimeMs: 0,
                    },
                  ],
                  analyzeStartedAt,
                  now,
                  0,
                ),
              );
              setSubTab('summary');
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
            const batchStartedAt = new Date();
            const batchT0 = performance.now();
            const batchEntries: SqlExecutionEntry[] = [];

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
                  batchEntries.push({
                    id: tabEntry.id,
                    index: idx + 1,
                    startLine: st.startLine,
                    sql: st.sql,
                    status: 'cancelled',
                    message: '已被用户取消',
                    queryTimeMs: 0,
                    fetchTimeMs: 0,
                  });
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
                  const parsedErr =
                    res.status === 'failed'
                      ? parseSqlErrorDisplay(res.error ?? '查询执行失败')
                      : null;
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
                            error: parsedErr ? parsedErr.message : res.error,
                          }
                        : r,
                    ),
                  );
                  batchEntries.push({
                    id: tabEntry.id,
                    index: idx + 1,
                    startLine: st.startLine,
                    sql: st.sql,
                    status:
                      res.status === 'completed'
                        ? 'ok'
                        : res.status === 'cancelled'
                          ? 'cancelled'
                          : 'error',
                    message:
                      res.status === 'completed'
                        ? res.totalRows > 0
                          ? `OK · 返回 ${res.totalRows.toLocaleString()} 行`
                          : 'OK'
                        : parsedErr
                          ? parsedErr.message
                          : (res.error ?? '已取消'),
                    hint: parsedErr?.hint ?? null,
                    rawError: parsedErr?.rawError ?? null,
                    errorCode: parsedErr?.errorCode ?? null,
                    dbCode: parsedErr?.dbCode ?? null,
                    rowsReturned: res.status === 'completed' ? res.totalRows : null,
                    queryTimeMs: res.queryTimeMs,
                    fetchTimeMs: res.fetchTimeMs,
                  });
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
                  const parsedErr = parseSqlErrorDisplay(err);
                  setResultSets((prev) =>
                    prev.map((r) =>
                      r.id === tabEntry.id
                        ? { ...r, status: 'failed', error: parsedErr.message }
                        : r,
                    ),
                  );
                  batchEntries.push({
                    id: tabEntry.id,
                    index: idx + 1,
                    startLine: st.startLine,
                    sql: st.sql,
                    status: 'error',
                    message: parsedErr.message,
                    hint: parsedErr.hint,
                    rawError: parsedErr.rawError,
                    errorCode: parsedErr.errorCode,
                    dbCode: parsedErr.dbCode,
                    queryTimeMs: 0,
                    fetchTimeMs: 0,
                  });
                  persistHistoryEntry({
                    sql: st.sql,
                    status: 'failed',
                    rowsReturned: 0,
                  });
                }
              }
            } finally {
              const totalMs = Math.max(1, Math.round(performance.now() - batchT0));
              setElapsedMs(totalMs);
              const run = createExecutionRun(batchEntries, batchStartedAt, new Date(), totalMs);
              setExecutionRun(run);
              if (run.successCount === 0 && run.errorCount > 0) {
                setSubTab('summary');
              }
              setBatchRunning(false);
            }
            return;
          }

          // Single statement classified by Rust SqlGuard
          const single = analyzed.statements[0];
          if (single && (single.isWrite || single.isDdl)) {
            await runWriteSql(sql);
            return;
          }
        } catch (err) {
          const parsed = parseSqlErrorDisplay(err);
          setExecutionRun(
            createExecutionRun(
              [
                {
                  id: `analyze-err-${Date.now()}`,
                  index: 1,
                  sql,
                  status: 'error',
                  message: parsed.message,
                  hint: parsed.hint,
                  rawError: parsed.rawError,
                  errorCode: parsed.errorCode,
                  dbCode: parsed.dbCode,
                  queryTimeMs: 0,
                  fetchTimeMs: 0,
                },
              ],
              analyzeStartedAt,
              new Date(),
              0,
            ),
          );
          setSubTab('summary');
          setTabError(tab.id, parsed.message);
          toast.error(parsed.message);
          return;
        }
      }

      if (!isTauriRuntime && targetSubTab !== 'explain' && isLikelyWriteOrDdlSql(sql)) {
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
      const startedAtDate = new Date();
      const t0 = performance.now();
      let firstChunkAt: number | null = null;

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
        const expId = `exp-${Date.now()}-0`;
        setExplainResults([
          {
            id: expId,
            label: 'SQL #1',
            sql,
            columns: [],
            rows: [],
            elapsedMs: null,
            error: null,
          },
        ]);
        setActiveExplainIdx(0);
      }

      let accCols: string[] = [];
      let accRows: ValueEnvelopeV2[][] = [];

      const finalizeEvent = (event: QueryStreamEventV1) => {
        if (event.event === 'chunk') {
          if (firstChunkAt === null) {
            firstChunkAt = performance.now();
          }
          if (accCols.length === 0 && event.columns.length > 0) {
            accCols = event.columns;
          }
          accRows = accRows.concat(event.rows);
          if (isExplainSql) {
            const liveMs = Math.max(1, Math.round(performance.now() - t0));
            setExplainResults((prev) =>
              prev.length === 0
                ? [
                    {
                      id: `exp-${Date.now()}-0`,
                      label: 'SQL #1',
                      sql,
                      columns: accCols,
                      rows: accRows,
                      elapsedMs: liveMs,
                      error: null,
                    },
                  ]
                : prev.map((entry, idx) =>
                    idx === 0
                      ? { ...entry, columns: accCols, rows: accRows, elapsedMs: liveMs }
                      : entry,
                  ),
            );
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
          const endPerf = performance.now();
          const dur = Math.max(1, Math.round(endPerf - t0));
          const queryTimeMs =
            firstChunkAt !== null ? Math.max(0, Math.round(firstChunkAt - t0)) : dur;
          const fetchTimeMs =
            firstChunkAt !== null ? Math.max(0, Math.round(endPerf - firstChunkAt)) : 0;
          setElapsedMs(dur);
          const termStatus =
            event.status === 'Completed'
              ? 'completed'
              : event.status === 'Cancelled'
                ? 'cancelled'
                : 'failed';
          const parsedErr =
            termStatus === 'failed'
              ? parseSqlErrorDisplay(event.reason ?? '查询执行失败')
              : null;
          if (isExplainSql) {
            setExplainResults((prev) =>
              prev.map((entry, idx) =>
                idx === 0
                  ? {
                      ...entry,
                      elapsedMs: dur,
                      error: parsedErr ? parsedErr.message : (event.reason ?? null),
                    }
                  : entry,
              ),
            );
          } else {
            setResultSets((prev) =>
              prev.map((r) =>
                r.id === singleResId
                  ? {
                      ...r,
                      totalRows: event.totalRows,
                      elapsedMs: dur,
                      status: termStatus,
                      error: parsedErr ? parsedErr.message : (event.reason ?? null),
                    }
                  : r,
              ),
            );
          }
          setExecutionRun(
            createExecutionRun(
              [
                {
                  id: singleResId,
                  index: 1,
                  sql,
                  status:
                    termStatus === 'completed'
                      ? 'ok'
                      : termStatus === 'cancelled'
                        ? 'cancelled'
                        : 'error',
                  message:
                    termStatus === 'completed'
                      ? event.totalRows > 0
                        ? `OK · 返回 ${event.totalRows.toLocaleString()} 行`
                        : 'OK'
                      : parsedErr
                        ? parsedErr.message
                        : (event.reason ?? '查询已取消'),
                  hint: parsedErr?.hint ?? null,
                  rawError: parsedErr?.rawError ?? null,
                  errorCode: parsedErr?.errorCode ?? null,
                  dbCode: parsedErr?.dbCode ?? null,
                  rowsReturned: termStatus === 'completed' ? event.totalRows : null,
                  queryTimeMs,
                  fetchTimeMs,
                },
              ],
              startedAtDate,
              new Date(),
              dur,
            ),
          );
          if (termStatus === 'failed') {
            setTabError(tab.id, parsedErr?.message ?? event.reason ?? '查询执行失败');
            setSubTab('summary');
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
        const parsed = parseSqlErrorDisplay(err);
        const dur = Math.max(1, Math.round(performance.now() - t0));
        setElapsedMs(dur);
        setTabError(tab.id, parsed.message);
        setExecutionRun(
          createExecutionRun(
            [
              {
                id: singleResId,
                index: 1,
                sql,
                status: 'error',
                message: parsed.message,
                hint: parsed.hint,
                rawError: parsed.rawError,
                errorCode: parsed.errorCode,
                dbCode: parsed.dbCode,
                rolledBack: parsed.rolledBack,
                queryTimeMs: parsed.queryTimeMs ?? dur,
                fetchTimeMs: 0,
              },
            ],
            startedAtDate,
            new Date(),
            dur,
          ),
        );
        setSubTab('summary');
        if (!isExplainSql) {
          setResultSets((prev) =>
            prev.map((r) =>
              r.id === singleResId
                ? { ...r, status: 'failed', error: parsed.message, elapsedMs: dur }
                : r,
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
      connectionState,
      dangerousConfirm,
      engine,
      endTaskStart,
      generation,
      handleStreamEvent,
      isRunning,
      pageState,
      paramValues,
      persistHistoryEntry,
      registerTask,
      runWriteSql,
      tab.sqlReview,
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
    if (tab.writeNotice) { toast.warn(tab.writeNotice.message); return; }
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
      const notice = writeNotice(err);
      if (notice) setWriteNotice(tab.id, notice);
      else toast.error(formatIpcError(err));
      // A failed precheck can leave the session open for rollback. Never
      // leave controls active based on stale state after a lost COMMIT reply.
      const current = await getSqlTxStatus(tab.connId, generation, tab.id).catch(() => null);
      setTxStatus(current ?? { ...txStatus, active: false, startedAt: null, statementCount: 0, savepoints: [] });
      setAutoCommit(!current?.active);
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

  const exportTaskId = useRef('');
  const handleStartDirectExport = async () => {
    const sqlToExport = (activeResultSet?.sql || tab.sqlText).trim();
    if (!sqlToExport || exportRunning) return;
    setExportRunning(true);
    setExportResultMsg(null);
    try {
      const safeRel = exportFileName.trim() || `query_result.${exportFormat}`;
      const handle = await registerScopedTransferFile(safeRel);
      exportTaskId.current = crypto.randomUUID();
      const res = await startExport({
        taskId: exportTaskId.current,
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
      const maxH = typeof window !== 'undefined' ? Math.max(360, window.innerHeight - 260) : 520;
      const next = Math.min(maxH, Math.max(100, startHeight + (ev.clientY - startY)));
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

  const handleRunExplain = async () => {
    if (tab.sqlReview) { toast.warn('请先核对并补全 SQL。'); return; }
    const raw = (editorRef.current?.getSelectedSql() || selectedSql || tab.sqlText).trim();
    if (!raw || isRunning) return;
    if (isTauriRuntime && connectionState !== 'ready') {
      toast.warn(
        connectionState === 'connecting'
          ? '正在连接数据库，请稍候...'
          : '当前连接尚未打开，请先手动打开连接后再解释 SQL',
      );
      return;
    }

    let bound = raw;
    if (extractSqlParameters(raw, engine).length > 0) {
      try {
        bound = bindSqlParameters(raw, paramValues, engine);
      } catch (err) {
        toast.warn(err instanceof Error ? err.message : String(err));
        return;
      }
    }

    let statements: string[] = [];
    if (isTauriRuntime) {
      try {
        const analyzed = await analyzeSqlConsole({
          connId: tab.connId,
          generation,
          sql: bound,
        });
        if (analyzed.statements.length > 0) {
          statements = analyzed.statements.map((s) => s.sql.trim().replace(/;+\s*$/, ''));
        }
      } catch {
        // fallback to client splitter below
      }
    }
    if (statements.length === 0) {
      statements = splitSqlStatementsFallback(bound).map((s) => s.replace(/;+\s*$/, ''));
    }
    if (statements.length === 0) return;

    if (statements.length === 1) {
      const singleSql = statements[0]!;
      const explainSql = buildReadOnlyExplainSql(engine, singleSql);
      void executeQuery(explainSql, 'explain');
      return;
    }

    // Multi-statement EXPLAIN: run each statement sequentially and populate switcher tabs
    setResultPaneCollapsed(false);
    setSubTab('explain');
    batchCancelRef.current = false;
    setBatchRunning(true);
    const initialEntries: ExplainResultEntry[] = statements.map((stmt, idx) => ({
      id: `exp-${Date.now()}-${idx}`,
      label: `SQL #${idx + 1}`,
      sql: stmt,
      columns: [],
      rows: [],
      elapsedMs: null,
      error: null,
    }));
    setExplainResults(initialEntries);
    setActiveExplainIdx(0);

    try {
      for (let idx = 0; idx < statements.length; idx += 1) {
        if (batchCancelRef.current) break;
        const stmt = statements[idx]!;
        const entry = initialEntries[idx]!;
        const explainSql = buildReadOnlyExplainSql(engine, stmt);
        try {
          const res = await streamSingleStatement(explainSql);
          setExplainResults((prev) =>
            prev.map((item) =>
              item.id === entry.id
                ? {
                    ...item,
                    columns: res.columns,
                    rows: res.rows,
                    elapsedMs: res.elapsedMs,
                    error:
                      res.status === 'failed'
                        ? parseSqlErrorDisplay(res.error ?? 'EXPLAIN 执行失败').message
                        : res.status === 'cancelled'
                          ? '已被用户取消'
                          : null,
                  }
                : item,
            ),
          );
          if (res.status === 'cancelled') {
            batchCancelRef.current = true;
          }
        } catch (err) {
          const parsedErr = parseSqlErrorDisplay(err);
          setExplainResults((prev) =>
            prev.map((item) =>
              item.id === entry.id
                ? { ...item, error: parsedErr.message, elapsedMs: 0 }
                : item,
            ),
          );
        }
      }
    } finally {
      setBatchRunning(false);
    }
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
    if (engine === 'sqlite') {
      return ['main'];
    }
    if (catalog && catalog.databases.length > 0) {
      return catalog.databases;
    }
    const fallback = databaseName ? databaseName.split(/[\\/]/).pop() || databaseName : engine;
    return [fallback];
  }, [catalog, databaseName, engine]);

  const currentDbSelectorValue = useMemo(() => {
    if (engine === 'sqlite') {
      return 'main';
    }
    if (engine === 'postgres') {
      return catalog?.currentSchema ?? databaseName ?? dbSelectorChoices[0] ?? 'public';
    }
    if (engine === 'mysql') {
      return catalog?.currentDatabase ?? databaseName ?? dbSelectorChoices[0] ?? '';
    }
    return catalog?.currentDatabase ?? (databaseName ? databaseName.split(/[\\/]/).pop() || 'main' : 'main');
  }, [catalog?.currentDatabase, catalog?.currentSchema, databaseName, dbSelectorChoices, engine]);

  const isSystemDatabaseName = useCallback((name: string) => {
    return ['information_schema', 'performance_schema', 'mysql', 'sys', 'pg_catalog'].includes(
      name.toLowerCase(),
    );
  }, []);

  const connectionSelectOptions = useMemo<Array<SelectOption<string>>>(() => {
    if (connections.length === 0) {
      return [
        {
          value: tab.connId,
          label: connName ?? tab.connId,
          badge: engine.toUpperCase(),
          icon: <NvMiniDb size={13} connected={connectionState === 'ready'} />,
        },
      ];
    }
    const isConnLive = (c: ConnectionView) => c.state !== 'closed' && c.state !== 'degraded';
    const liveConns = connections.filter(isConnLive);
    const offlineConns = connections.filter((c) => !isConnLive(c));
    const showGroups = liveConns.length > 0 && offlineConns.length > 0;
    const ordered = [...liveConns, ...offlineConns];
    return ordered.map((c) => {
      const connected = isConnLive(c);
      return {
        value: c.id,
        label: c.name,
        badge: c.engine.toUpperCase(),
        badgeTone: !connected ? 'muted' : c.environment === 'PROD' ? 'warn' : 'default',
        group: showGroups ? (connected ? '已连接' : '未连接') : undefined,
        muted: !connected,
        icon: <NvMiniDb size={13} connected={connected} prod={c.environment === 'PROD'} />,
      };
    });
  }, [connName, connectionState, connections, engine, tab.connId]);

  const dbSelectOptions = useMemo<Array<SelectOption<string>>>(() => {
    const userDbs = dbSelectorChoices.filter((db) => !isSystemDatabaseName(db));
    const sysDbs = dbSelectorChoices.filter((db) => isSystemDatabaseName(db));
    const showGroups = userDbs.length > 0 && sysDbs.length > 0;
    const userGroupLabel = engine === 'postgres' ? '用户 Schema' : '用户数据库';
    const sysGroupLabel = engine === 'postgres' ? '系统 Schema' : '系统数据库';
    const ordered = [...userDbs, ...sysDbs];
    return ordered.map((db) => {
      const isSys = isSystemDatabaseName(db);
      return {
        value: db,
        label: db,
        badge: isSys ? 'SYS' : undefined,
        badgeTone: isSys ? 'muted' : 'default',
        group: showGroups ? (isSys ? sysGroupLabel : userGroupLabel) : undefined,
        muted: isSys,
        icon: (
          <span className={isSys ? 'rv-db-sys-icon' : 'rv-db-green-icon'}>
            <IconDatabase size={12} />
          </span>
        ),
      };
    });
  }, [dbSelectorChoices, engine, isSystemDatabaseName]);

  const isCurrentDbSystem = isSystemDatabaseName(currentDbSelectorValue);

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
    if (tab.writeNotice) { toast.warn(tab.writeNotice.message); return; }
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
      const notice = writeNotice(err);
      if (notice) setWriteNotice(tab.id, notice);
      else toast.error(`提交更改失败: ${formatIpcError(err)}`);
    } finally {
      setCommittingResultEdits(false);
    }
  }, [
    activeResultSql,
    capabilityToken,
    committingResultEdits,
    tab.writeNotice,
    setWriteNotice,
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
      const canRun = !isRunning && connectionState === 'ready' && hasSql;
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
          formatSqlScript(s, { mode, engine }),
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
              void executeQuery(undefined, 'results', 'current');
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
      engine,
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
      {/* Navicat 17 Row 1: Authoring & Utility Bar (保存 / 美化 SQL / 查找 / SQL 模板 / 代码段 / AI 续写) */}
      <div className="rv-sql-toolbar rv-nv-bar-secondary">
        <div className="rv-nv-bar-group">
          {onSaveQuery && (
            <button
              type="button"
              className={`rv-nv-util-btn ${showSaveBar ? 'is-active' : ''}`}
              onClick={() => {
                setShowSaveBar((s) => !s);
                if (!saveTitle) setSaveTitle(tab.title || '常用查询');
              }}
              title="保存当前 SQL 到已保存查询"
            >
              <IconSave size={12} />
              <span>保存</span>
            </button>
          )}

          <span className="rv-nv-vsep-sm" />

          <div ref={formatMenuRef} className={`rv-nv-split-util ${showFormatMenu ? 'is-open' : ''}`}>
            <button
              type="button"
              className="rv-nv-util-btn rv-nv-split-util-main"
              onClick={() => {
                updateTabSql(tab.id, formatSqlScript(tab.sqlText, { mode: 'standard', engine }));
                setShowFormatMenu(false);
                toast.info('已美化 SQL（保留数值、参数与字面量）');
              }}
              title="美化 SQL（标准缩进，自动整理多列与子句）"
            >
              <IconFileCode size={12} />
              <span>美化 SQL</span>
            </button>
            <button
              type="button"
              className={`rv-nv-split-util-caret ${showFormatMenu ? 'is-active' : ''}`}
              aria-haspopup="menu"
              aria-expanded={showFormatMenu}
              onClick={() => {
                setShowRunMenu(false);
                setShowTemplateMenu(false);
                setShowFormatMenu((v) => !v);
              }}
              title="选择美化模式（标准 / 逐列展开 / 压缩单行）"
              aria-label="选择 SQL 美化模式"
            >
              <IconChevronDown size={11} />
            </button>
            {showFormatMenu && (
              <div className="rv-sql-format-menu" role="menu">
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
                    role="menuitem"
                    className="rv-sql-format-menu-item"
                    onClick={() => {
                      updateTabSql(tab.id, formatSqlScript(tab.sqlText, { mode, engine }));
                      setShowFormatMenu(false);
                      toast.info(`已应用：${label}`);
                    }}
                  >
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            className="rv-nv-util-btn"
            onClick={() => editorRef.current?.openFindReplace()}
            title="查找与替换 (Ctrl+F / Ctrl+H)"
          >
            <IconSearch size={12} />
            <span>查找</span>
          </button>

          <span className="rv-nv-vsep-sm" />

          <div ref={templateMenuRef} className="rv-sql-split-wrap">
            <button
              type="button"
              className={`rv-nv-util-btn ${showTemplateMenu ? 'is-active' : ''}`}
              aria-haspopup="menu"
              aria-expanded={showTemplateMenu}
              onClick={() => {
                setShowRunMenu(false);
                setShowFormatMenu(false);
                setShowTemplateMenu((v) => !v);
              }}
              title="插入常用 SQL 查询模板"
            >
              <IconLayoutGrid size={12} />
              <span>SQL 模板</span>
              <IconChevronDown size={11} className={`rv-nv-util-chevron ${showTemplateMenu ? 'is-open' : ''}`} />
            </button>
            {showTemplateMenu && (
              <div className="rv-sql-format-menu" role="menu">
                {templateOptions.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    role="menuitem"
                    className="rv-sql-format-menu-item"
                    onClick={() => {
                      updateTabSql(tab.id, opt.value);
                      setShowTemplateMenu(false);
                    }}
                  >
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {onToggleSnippets && (
            <button
              type="button"
              className={`rv-nv-util-btn ${snippetsOpen ? 'is-active' : ''}`}
              onClick={onToggleSnippets}
              title="打开/收起右侧 SQL 代码段面板"
            >
              <IconCode size={12} />
              <span>代码段</span>
            </button>
          )}

          {aiInlineMode !== 'off' && (
            <button
              type="button"
              className="rv-nv-util-btn"
              disabled={aiInlineBusy || (connectionState !== undefined && connectionState !== 'ready')}
              onClick={() => editorRef.current?.triggerAiCompletion()}
              title="AI 行内幽灵续写 (Alt+\\)，按 Tab 采纳 / Esc 取消"
            >
              <IconZap size={12} />
              <span>{aiInlineBusy ? 'AI 思考中…' : 'AI 续写'}</span>
            </button>
          )}
        </div>

        <div className="rv-nv-bar-right">
          {(errorCount > 0 || warningCount > 0) && (
            <span className="rv-muted mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11 }}>
              {errorCount > 0 && <span className="rv-diag-pill is-err">{errorCount} 错误</span>}
              {warningCount > 0 && <span className="rv-diag-pill is-warn">{warningCount} 警告</span>}
            </span>
          )}
        </div>
      </div>

      {/* Navicat 17 Row 2: Separate Connection & Database Dropdowns + Execution Controls (Directly Above SQL) */}
      <div className="rv-sql-toolbar rv-nv-bar-primary">
        <div className="rv-nv-bar-group">
          <div className="rv-nv-ctx-pair" title="切换当前查询使用的连接与数据库">
            <CustomSelect
              size="sm"
              className="rv-nv-ctx-select is-conn"
              menuMinWidth={248}
              searchable
              searchPlaceholder="筛选连接…"
              ariaLabel="选择数据库连接"
              title={`当前连接：${connName ?? tab.connId} (${engine.toUpperCase()})`}
              leadingIcon={
                <NvMiniConn
                  size={14}
                  engine={engine}
                  connected={connectionState === 'ready'}
                />
              }
              value={tab.connId}
              disabled={isRunning || txStatus.active || connections.length === 0}
              options={connectionSelectOptions}
              onChange={(nextId) => {
                if (nextId && nextId !== tab.connId) {
                  onSelectConnection?.(nextId);
                }
              }}
            />

            <CustomSelect
              size="sm"
              className="rv-nv-ctx-select is-db"
              menuMinWidth={216}
              searchable
              searchPlaceholder="筛选数据库…"
              ariaLabel="选择数据库或 Schema"
              title={
                engine === 'postgres'
                  ? '切换当前连接的 Schema (search_path)'
                  : engine === 'mysql'
                    ? '切换当前连接的数据库'
                    : 'SQLite 当前数据库'
              }
              leadingIcon={
                <NvMiniDb
                  size={14}
                  connected={connectionState === 'ready' && !isCurrentDbSystem}
                />
              }
              value={currentDbSelectorValue}
              disabled={
                isRunning ||
                txStatus.active ||
                switchingCatalog ||
                engine === 'sqlite' ||
                dbSelectorChoices.length <= 1
              }
              options={dbSelectOptions}
              onChange={(nextVal) => {
                if (!nextVal || nextVal === currentDbSelectorValue || !onSwitchDatabaseOrSchema) return;
                setSwitchingCatalog(true);
                void onSwitchDatabaseOrSchema(nextVal).finally(() => setSwitchingCatalog(false));
              }}
            />
          </div>

          {/* Navicat Run Split Button */}
          <div ref={runMenuRef} className={`rv-nv-run-split ${showRunMenu ? 'is-open' : ''}`}>
            <button
              type="button"
              className="rv-nv-run-main"
              disabled={isRunning || connectionState !== 'ready'}
              title={
                connectionState !== 'ready'
                  ? '当前连接尚未打开，请先手动打开连接'
                  : selectedSql
                    ? '运行当前选中的 SQL (Ctrl+Enter)'
                    : '运行 SQL；多条普通写入在同一事务中执行，出错回滚 (Ctrl+Enter)'
              }
              onClick={() => {
                setShowRunMenu(false);
                void executeQuery();
              }}
            >
              <IconPlay size={11} filled />
              <span>
                {isRunning
                  ? '运行中…'
                  : selectedSql
                    ? '运行选中'
                    : analysis &&
                        analysis.statements.length > 1 &&
                        (analysis.canExecuteMultiReadonly || analysis.canExecuteMultiWrite)
                      ? `运行 ${analysis.statements.length} 条`
                      : '运行'}
              </span>
            </button>
            <button
              type="button"
              className={`rv-nv-run-caret ${showRunMenu ? 'is-open' : ''}`}
              disabled={isRunning || connectionState !== 'ready'}
              aria-haspopup="menu"
              aria-expanded={showRunMenu}
              onClick={() => {
                setShowFormatMenu(false);
                setShowTemplateMenu(false);
                setShowRunMenu((v) => !v);
              }}
              title="选择运行方式（运行全部 / 当前语句 / 选中语句）"
              aria-label="选择运行方式"
            >
              <IconChevronDown size={11} />
            </button>
            {showRunMenu && (
              <div className="rv-sql-format-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="rv-sql-format-menu-item"
                  onClick={() => {
                    setShowRunMenu(false);
                    void executeQuery(undefined, 'results', 'all');
                  }}
                >
                  <span>运行全部脚本</span>
                  <span className="rv-menu-shortcut mono">Ctrl+Enter</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-sql-format-menu-item"
                  onClick={() => {
                    setShowRunMenu(false);
                    void executeQuery(undefined, 'results', 'current');
                  }}
                >
                  <span>运行当前语句</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rv-sql-format-menu-item"
                  disabled={!selectedSql}
                  onClick={() => {
                    setShowRunMenu(false);
                    void executeQuery(undefined, 'results', 'selection');
                  }}
                >
                  <span>运行已选择的 SQL</span>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className={`rv-sql-flat-btn rv-nv-stop-btn ${isRunning && !writingExec && !txBusy ? 'is-running' : ''}`}
            disabled={!isRunning || writingExec || txBusy}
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
            title={`执行 ${engine.toUpperCase()} 原生只读执行计划 (EXPLAIN)`}
            onClick={handleRunExplain}
          >
            <IconCpu size={13} />
            <span>解释</span>
          </button>

          {(connectionState === 'closed' || connectionState === 'degraded') && onConnectConnection && (
            <button
              type="button"
              className="rv-sql-flat-btn rv-nv-connect-btn"
              onClick={onConnectConnection}
              title="手动打开当前数据库连接"
            >
              <IconPlay size={11} />
              <span>打开连接</span>
            </button>
          )}
        </div>

        <div className="rv-nv-bar-right">
          <button
            type="button"
            className={`rv-sql-tx-pill ${txStatus.active ? 'is-in-tx' : ''}`}
            disabled={isRunning || connectionState !== 'ready'}
            onClick={() => void handleToggleAutoCommit()}
            title={
              txStatus.active
                ? '当前处于手动事务中；请在下方事务条提交或回滚'
                : '当前为自动提交模式；点击立即开启手动事务 (BEGIN)'
            }
          >
            <span className={`rv-sql-tx-dot ${txStatus.active ? 'is-tx' : 'is-auto'}`} />
            <span>{txStatus.active || !autoCommit ? '手动事务' : '自动提交'}</span>
          </button>
        </div>
      </div>

      {tab.writeNotice && (
        <div role="alert" className="rv-error-banner" style={{ overflowWrap: 'anywhere', maxHeight: 120, overflowY: 'auto' }}>
          {tab.writeNotice.message}{' '}
          <button type="button" className="btn btn-ghost" onClick={() => {
            if (!navigator.clipboard) { toast.warn('请手动复制请求号'); return; }
            void navigator.clipboard.writeText(tab.writeNotice!.requestId).catch(() => toast.warn('复制失败，请手动复制请求号'));
          }}>复制请求号</button>
          <button type="button" className="btn btn-ghost" onClick={onOpenAudit}>查看审计</button>
          <button type="button" className="btn btn-ghost" onClick={() => {
            setResultStagedRows({});
            setResultInsertedRows([]);
            setWriteNotice(tab.id);
          }}>{resultStagedCounts.total ? '已核对，放弃结果草稿' : '已核对'}</button>
        </div>
      )}
      {/* Contextual Active Transaction Strip (only rendered when an explicit transaction is active) */}
      {txStatus.active && (
        <div className="rv-sql-tx-strip">
          <div className="rv-sql-tx-strip-left">
            <span className="rv-tx-active-badge mono">
              <IconLock size={11} />
              <span>事务进行中 · {txStatus.statementCount} 条语句</span>
            </span>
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
          </div>
          <div className="rv-sql-tx-strip-right">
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
                + 保存点
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary rv-btn-xs"
              disabled={txBusy}
              onClick={() => void handleCommitTx()}
            >
              <IconCheck size={11} />
              <span>提交</span>
            </button>
            <button
              type="button"
              className="btn btn-danger rv-btn-xs"
              disabled={txBusy}
              onClick={() => void handleRollbackTx()}
            >
              <IconX size={11} />
              <span>回滚</span>
            </button>
          </div>
        </div>
      )}

      {tab.sqlReview && (
        <div className="rv-warn-banner" role="alert">
          <IconAlertTriangle size={14} />
          <span style={{ flex: 1 }}>
            {tab.sqlReview === 'history'
              ? '这是脱敏历史。请替换全部 ? 占位符，核对写入值及条件后再运行。'
              : '此草稿可能被截断，已禁止运行。请对照原文补全 SQL，尤其是 WHERE 及末尾条件。'}
          </span>
          <button type="button" className="btn" disabled={!tab.sqlText.trim() ||
            (tab.sqlReview === 'history' && tab.sqlText.includes('?'))}
            onClick={() => markSqlReviewed(tab.id, tab.sqlText)}>已核对完整 SQL</button>
        </div>
      )}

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
      {!(resultPaneMaximized && !resultPaneCollapsed) && (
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
            aiInlineMode={aiInlineMode}
            onRequestAiInlineComplete={handleRequestAiInlineComplete}
            onChange={(next) => updateTabSql(tab.id, next)}
            onSelectionChange={setSelectedSql}
            onRunShortcut={() => void executeQuery()}
            onContextMenu={handleEditorContextMenu}
          />
        </div>
      )}

      {!resultPaneCollapsed && !resultPaneMaximized && (
        <div
          className="rv-split-handle"
          onMouseDown={handleResizeMouseDown}
          title="拖拽调整 SQL 编辑器高度"
        />
      )}

      {/* Navicat 17 Connected Sheet-Tab Result Bar (direct multi-result tabs, zero nested tab strip) */}
      <div className={`rv-sql-result-bar ${resultPaneCollapsed ? 'is-collapsed' : ''}`}>
        <div className="rv-result-tabs" role="tablist" aria-label="查询结果面板">
          <button
            type="button"
            role="tab"
            aria-selected={!resultPaneCollapsed && subTab === 'messages'}
            className={`rv-result-tab ${!resultPaneCollapsed && subTab === 'messages' ? 'is-active' : ''}`}
            onClick={() => {
              setSubTab('messages');
              setResultPaneCollapsed(false);
            }}
          >
            <IconTerminal size={12} />
            <span>信息</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!resultPaneCollapsed && subTab === 'summary'}
            className={`rv-result-tab ${!resultPaneCollapsed && subTab === 'summary' ? 'is-active' : ''}`}
            onClick={() => {
              setSubTab('summary');
              setResultPaneCollapsed(false);
            }}
          >
            <IconList size={12} />
            <span>摘要</span>
            {executionRun && executionRun.errorCount > 0 ? (
              <span className="rv-result-tab-count is-error mono">{executionRun.errorCount}</span>
            ) : executionRun && executionRun.totalQueries > 0 ? (
              <span className="rv-result-tab-count mono">{executionRun.totalQueries}</span>
            ) : null}
          </button>

          {resultSets.length > 0 ? (
            resultSets.map((rs, idx) => {
              const isSelectedResult =
                !resultPaneCollapsed && subTab === 'results' && activeResultSet?.id === rs.id;
              return (
                <button
                  key={rs.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelectedResult}
                  className={`rv-result-tab ${isSelectedResult ? 'is-active' : ''} ${rs.status === 'failed' ? 'is-tab-error' : ''}`}
                  title={rs.sql}
                  onClick={() => {
                    setActiveResultId(rs.id);
                    setSubTab('results');
                    setResultPaneCollapsed(false);
                  }}
                >
                  <IconTable size={12} />
                  <span>{resultSets.length > 1 ? `结果 ${idx + 1}` : '结果'}</span>
                  {rs.status === 'running' ? (
                    <span className="rv-result-tab-count mono">…</span>
                  ) : rs.status === 'failed' ? (
                    <span className="rv-result-tab-count is-error">!</span>
                  ) : (
                    <span className="rv-result-tab-count mono">
                      {rs.totalRows.toLocaleString()}
                    </span>
                  )}
                </button>
              );
            })
          ) : (
            <button
              type="button"
              role="tab"
              aria-selected={!resultPaneCollapsed && subTab === 'results'}
              className={`rv-result-tab ${!resultPaneCollapsed && subTab === 'results' ? 'is-active' : ''}`}
              onClick={() => {
                setSubTab('results');
                setResultPaneCollapsed(false);
              }}
            >
              <IconTable size={12} />
              <span>结果</span>
              {displayedTotalRows > 0 && (
                <span className="rv-result-tab-count mono">
                  {displayedTotalRows.toLocaleString()}
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            role="tab"
            aria-selected={!resultPaneCollapsed && subTab === 'explain'}
            className={`rv-result-tab ${!resultPaneCollapsed && subTab === 'explain' ? 'is-active' : ''}`}
            onClick={() => {
              setSubTab('explain');
              setResultPaneCollapsed(false);
            }}
          >
            <IconCpu size={12} />
            <span>解释</span>
            {(explainResults.length > 1 || explainPlan.nodes.length > 0) && (
              <span className="rv-result-tab-count mono">
                {explainResults.length > 1 ? explainResults.length : explainPlan.nodes.length}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!resultPaneCollapsed && subTab === 'history'}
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
          {isRunning ? (
            <span className="rv-result-meta-pill is-running mono">
              <span className="rv-result-meta-dot" />
              <span>执行中…</span>
            </span>
          ) : executionError ? (
            <span className="rv-result-meta-summary is-error mono" title={executionError}>
              <span className="rv-result-meta-dot" />
              <span className="rv-result-meta-label">失败</span>
              {elapsedMs !== null && (
                <>
                  <span className="rv-rp-dot">·</span>
                  <span>{formatElapsedMs(elapsedMs)}</span>
                </>
              )}
            </span>
          ) : (resultSets.length > 0 || displayedTotalRows > 0 || elapsedMs !== null || lastWriteResult) ? (
            <span className="rv-result-meta-summary is-ok mono">
              <span className="rv-result-meta-dot" />
              <span className="rv-result-meta-label">成功</span>
              {displayedTotalRows > 0 && (
                <>
                  <span className="rv-rp-dot">·</span>
                  <span>{displayedTotalRows.toLocaleString()} 行</span>
                </>
              )}
              {(activeResultSet?.elapsedMs ?? elapsedMs) !== null && (
                <>
                  <span className="rv-rp-dot">·</span>
                  <span>{formatElapsedMs(activeResultSet?.elapsedMs ?? elapsedMs)}</span>
                </>
              )}
            </span>
          ) : null}

          {(isRunning || executionError || resultSets.length > 0 || displayedTotalRows > 0 || elapsedMs !== null || lastWriteResult) && (
            <span className="rv-rp-vsep" />
          )}

          <button
            type="button"
            className={`rv-icon-btn-xs rv-result-ctrl-btn ${resultPaneMaximized && !resultPaneCollapsed ? 'is-active-blue' : ''}`}
            onClick={() => {
              if (resultPaneCollapsed) {
                setResultPaneCollapsed(false);
                setResultPaneMaximized(true);
              } else {
                setResultPaneMaximized((v) => !v);
              }
            }}
            title={resultPaneMaximized && !resultPaneCollapsed ? '还原结果面板高度' : '最大化结果面板'}
            aria-label={resultPaneMaximized && !resultPaneCollapsed ? '还原结果面板高度' : '最大化结果面板'}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {resultPaneMaximized && !resultPaneCollapsed ? (
                <>
                  <polyline points="4 14 10 14 10 20" />
                  <polyline points="20 10 14 10 14 4" />
                  <line x1="14" y1="10" x2="21" y2="3" />
                  <line x1="3" y1="21" x2="10" y2="14" />
                </>
              ) : (
                <>
                  <polyline points="15 3 21 3 21 9" />
                  <polyline points="9 21 3 21 3 15" />
                  <line x1="21" y1="3" x2="14" y2="10" />
                  <line x1="3" y1="21" x2="10" y2="14" />
                </>
              )}
            </svg>
          </button>
          <button
            type="button"
            className="rv-icon-btn-xs rv-result-ctrl-btn"
            onClick={() => {
              setResultPaneCollapsed((v) => {
                if (!v) setResultPaneMaximized(false);
                return !v;
              });
            }}
            title={resultPaneCollapsed ? '展开底部面板' : '收起底部面板'}
            aria-label={resultPaneCollapsed ? '展开底部面板' : '收起底部面板'}
          >
            {resultPaneCollapsed ? <IconArrowUp size={12} /> : <IconArrowDown size={12} />}
          </button>
        </div>
      </div>

      {!resultPaneCollapsed && executionError && !executionRun && (
        <div className="rv-error-banner mono" style={{ justifyContent: 'space-between' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <IconZap size={13} />
            <span>{executionError}</span>
          </span>
          {readOnly &&
            onRequestUnlockProd &&
            executionError.includes('FORBIDDEN') && (
              <button type="button" className="btn" onClick={onRequestUnlockProd}>
                <IconUnlock size={12} />
                <span>临时解锁</span>
              </button>
            )}
        </div>
      )}

      {/* Dangerous SQL Confirmation Modal */}
      {dangerousConfirm && !staleConfirmation && (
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
                    dangerousConfirm.inTransaction ? 'transaction' : 'single',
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
                <IconDownload size={15} />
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
                  onClick={() => void cancelTransferTask(exportTaskId.current)}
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
        {subTab === 'summary' || subTab === 'messages' ? (
          <SqlExecutionPanel
            mode={subTab}
            run={executionRun}
            readOnly={readOnly}
            resultSetCount={resultSets.length}
            onJumpToResult={(idx) => {
              const target = resultSets[idx];
              if (target) {
                setActiveResultId(target.id);
                setSubTab('results');
              }
            }}
            onRequestUnlockProd={onRequestUnlockProd}
            onAskAi={onOpenAiAssistant ? (prompt) => onOpenAiAssistant(prompt) : undefined}
          />
        ) : subTab === 'results' ? (
          <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
            {/* Contextual Staging / Read-Only Unlock Strip ONLY when needed (zero redundant double toolbar) */}
            {displayedColumns.length > 0 && (resultStagedCounts.total > 0 || (editTarget.editable && readOnly && onRequestUnlockProd)) && (
              <div className="rv-sql-result-context-strip">
                {resultStagedCounts.total > 0 ? (
                  <div className="rv-sql-quickedit-actions">
                    <span className="rv-qe-dirty-count mono">
                      待提交 {resultStagedCounts.total} 项变更（{editTarget.tableMeta?.name ?? '当前表'}）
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
                ) : (
                  <div className="rv-sql-quickedit-actions">
                    <StatusBadge tone="warn">只读连接 · 无法直接编辑 {editTarget.tableMeta?.name}</StatusBadge>
                    {onRequestUnlockProd && (
                      <button
                        type="button"
                        className="btn rv-btn-xs"
                        onClick={onRequestUnlockProd}
                      >
                        <IconUnlock size={11} />
                        <span>临时解锁</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            <DataGrid
              chromeMode="result"
              emptyStateHint={
                connectionState === 'connecting'
                  ? '正在连接数据库，请稍候...'
                  : connectionState === 'closed' || connectionState === 'degraded'
                    ? '当前连接尚未打开，请在左侧双击连接或点击上方「打开连接」后再运行 SQL'
                    : executionError
                      ? '上次查询执行失败，请切换到「摘要」或「消息」查看详情'
                      : lastWriteResult
                        ? '写入语句已执行，请查看「摘要」或「消息」'
                        : elapsedMs !== null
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
              stagedChangeCount={resultStagedCounts.total}
              committing={committingResultEdits}
              onCommitStaged={() => void handleCommitResultEdits()}
              onDiscardStaged={() => {
                setResultStagedRows({});
                setResultInsertedRows([]);
              }}
              onExport={isTauriRuntime ? handleOpenExportResult : undefined}
              resultStatusBadge={
                editTarget.editable && editTarget.tableMeta && !readOnly ? (
                  <span
                    className="rv-nv-result-edit-chip mono"
                    title={
                      editTarget.isJoinBaseOnly && editTarget.readOnlyColumns.size > 0
                        ? `双击主表列可快速编辑（关联列 ${Array.from(editTarget.readOnlyColumns).join(', ')} 只读）`
                        : `双击单元格快速编辑 · 主键 ${editTarget.pkColumns.join(', ')}`
                    }
                  >
                    {editTarget.tableMeta.name}
                  </span>
                ) : null
              }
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
          <ExplainPlanView
            connId={tab.connId}
            generation={generation}
            plan={explainPlan}
            sqlText={activeExplainEntry?.sql || tab.sqlText}
            elapsedMs={activeExplainEntry?.elapsedMs ?? null}
            isRunning={isRunning}
            canRun={connectionState === 'ready' || !isTauriRuntime}
            statements={explainResults.map((e) => ({
              id: e.id,
              label: e.label,
              sql: e.sql,
              elapsedMs: e.elapsedMs,
              error: e.error,
            }))}
            activeStatementIndex={activeExplainIdx}
            onSelectStatement={setActiveExplainIdx}
            onRerunExplain={() => void handleRunExplain()}
            onAskAiOptimize={onOpenAiAssistant ? (prompt) => onOpenAiAssistant(prompt) : undefined}
            onAppendSql={(suggestedSql) => {
              const base = tab.sqlText.trimEnd();
              const next = base
                ? `${base}\n\n-- AI 执行计划优化建议\n${suggestedSql.trim()}\n`
                : `${suggestedSql.trim()}\n`;
              updateTabSql(tab.id, next);
            }}
            onOpenAiSettings={onOpenAiSettings}
          />
        ) : (
          <div className="rv-history-panel">
            <ResultSubToolbar
              left={
                <>
                  <div className="rv-rp-search-compact is-wide">
                    <IconSearch size={12} />
                    <input
                      className="rv-rp-search-input"
                      placeholder="搜索历史 SQL..."
                      value={historySearch}
                      onChange={(e) => setHistorySearch(e.target.value)}
                    />
                    {historySearch && (
                      <button
                        type="button"
                        className="rv-icon-btn-xs"
                        onClick={() => setHistorySearch('')}
                        aria-label="清空搜索"
                      >
                        <IconX size={10} />
                      </button>
                    )}
                  </div>
                  <span
                    className="rv-history-info-hint"
                    title="本地历史由 Rust 侧自动对字面量脱敏持久化；除 SQL 文本外，也支持直接输入 statement hash 检索。"
                  >
                    <IconInfo size={13} />
                  </span>
                  <select
                    className="rv-rp-select"
                    value={historyStatusFilter}
                    onChange={(e) => setHistoryStatusFilter(e.target.value)}
                    aria-label="按执行状态筛选历史"
                  >
                    <option value="all">全部状态</option>
                    <option value="completed">成功</option>
                    <option value="failed">失败</option>
                    <option value="cancelled">已取消</option>
                    <option value="blocked">已拦截</option>
                  </select>
                </>
              }
              right={
                <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                  共 {mergedHistory.length} 条
                </span>
              }
            />

            <div className="rv-history-table-wrap">
              {mergedHistory.length === 0 ? (
                <div className="rv-grid-empty-centered">
                  <span>尚无匹配的执行历史记录</span>
                </div>
              ) : (
                mergedHistory.map((item) => {
                  const statusInfo = formatExecutionStatusZh(item.status);
                  const isExpanded = Boolean(expandedHistoryIds[item.id]);
                  const localTime = formatTimestampLocal(item.createdAt);
                  const rowsText =
                    item.rowsReturned != null
                      ? `${item.rowsReturned.toLocaleString()} 行`
                      : '—';
                  const durText =
                    item.durationMs != null ? formatElapsedMs(item.durationMs) : '—';

                  return (
                    <div
                      key={item.id}
                      className={`rv-history-row ${isExpanded ? 'is-expanded' : ''}`}
                      title={`执行时间: ${localTime}\n语句哈希: ${item.statementHash}`}
                      onClick={() =>
                        setExpandedHistoryIds((prev) => ({
                          ...prev,
                          [item.id]: !prev[item.id],
                        }))
                      }
                    >
                      <div className="rv-history-row-main">
                        <span className="rv-expand-chevron" aria-hidden="true">
                          {isExpanded ? (
                            <IconChevronDown size={12} />
                          ) : (
                            <IconChevronRight size={12} />
                          )}
                        </span>
                        <StatusBadge tone={statusInfo.tone}>{statusInfo.label}</StatusBadge>
                        <div className="rv-history-sql-cell">
                          <SqlHighlight sql={item.sqlRedacted} singleLine={!isExpanded} />
                        </div>
                      </div>

                      <div className="rv-history-row-right">
                        <div
                          className="rv-history-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="作为脱敏模板在新标签打开，补全后才能运行"
                            aria-label="打开脱敏 SQL 模板"
                            onClick={() => openTab({ kind: 'sql', title: '历史 SQL', connId: tab.connId,
                              sqlText: item.sqlRedacted, sqlReview: 'history' })}
                          >
                            <IconFileCode size={12} />
                          </button>
                        </div>

                        <span className="rv-history-col-rows mono">{rowsText}</span>
                        <span className="rv-history-col-dur mono">{durText}</span>
                        <span className="rv-history-col-time mono">{localTime}</span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
      )}
      <ContextMenu menu={editorMenu} onClose={() => setEditorMenu(null)} />
    </div>
  );
};
