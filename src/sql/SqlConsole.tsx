import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconCpu,
  IconFileCode,
  IconHistory,
  IconLock,
  IconPlay,
  IconSave,
  IconSparkles,
  IconSquare,
  IconTable,
  IconUnlock,
  IconX,
  IconZap,
} from '../components/Icons';
import { CustomSelect } from '../components/Select';
import { toast } from '../components/Toast';
import {
  ackQueryV1,
  cancelQueryV1,
  executeSqlWrite,
  formatIpcError,
  QUERY_PROTOCOL_VERSION,
  startQueryV1,
  type ApiErrorShape,
  type SqlExecuteWriteResponse,
} from '../ipc/query_v1';
import { DataGrid } from '../grid/DataGrid';
import {
  buildKeysetPageRequest,
  createInitialKeysetState,
  type PageSize,
} from '../grid/keyset';
import { useWorkspaceStore, type TabView } from '../store/workspace';
import { redactSqlForHistory } from './editor';

export interface SqlConsoleProps {
  tab: TabView;
  engine?: 'sqlite' | 'mysql' | 'postgres';
  generation: number;
  readOnly: boolean;
  capabilityToken?: string | null;
  executeSignal?: number;
  onSaveQuery?: (title: string, sqlText: string, saveAsNew?: boolean) => Promise<void>;
  onOpenAiAssistant?: () => void;
  onSchemaChanged?: () => void;
  onRequestUnlockProd?: () => void;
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
  if (['INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'REPLACE', 'MERGE'].includes(firstWord)) {
    return true;
  }
  if (firstWord === 'WITH' && /\b(INSERT|UPDATE|DELETE)\b/i.test(cleaned)) {
    return true;
  }
  return false;
}

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET',
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'AS', 'AND',
  'OR', 'NOT', 'IN', 'IS', 'NULL', 'ASC', 'DESC', 'DISTINCT', 'UNION', 'ALL',
  'WITH', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'INSERT', 'INTO', 'VALUES',
  'UPDATE', 'SET', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW',
  'EXPLAIN', 'QUERY', 'PLAN', 'PRAGMA', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX',
  'COALESCE', 'CAST', 'LIKE', 'BETWEEN', 'EXISTS',
]);

function renderHighlightedSql(sql: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRegex = /(--[^\n]*|'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRegex.exec(sql)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(sql.slice(lastIndex, match.index));
    }
    const tok = match[0];
    if (tok.startsWith('--')) {
      nodes.push(
        <span key={key++} className="rv-tok-com">
          {tok}
        </span>,
      );
    } else if (tok.startsWith("'")) {
      nodes.push(
        <span key={key++} className="rv-tok-str">
          {tok}
        </span>,
      );
    } else if (/^\d/.test(tok)) {
      nodes.push(
        <span key={key++} className="rv-tok-num">
          {tok}
        </span>,
      );
    } else if (SQL_KEYWORDS.has(tok.toUpperCase())) {
      nodes.push(
        <span key={key++} className="rv-tok-kw">
          {tok}
        </span>,
      );
    } else {
      nodes.push(tok);
    }
    lastIndex = match.index + tok.length;
  }

  if (lastIndex < sql.length) {
    nodes.push(sql.slice(lastIndex));
  }
  // Ensure trailing newline keeps scroll height aligned with textarea
  nodes.push('\n');
  return nodes;
}

function formatBasicSql(raw: string): string {
  const collapsed = raw.trim().replace(/\s+/g, ' ');
  if (!collapsed) return raw;
  return collapsed
    .replace(/\b(SELECT|FROM|WHERE|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|GROUP BY|ORDER BY|HAVING|LIMIT|OFFSET|UNION ALL|UNION)\b/gi, (m) => `\n${m.toUpperCase()}`)
    .replace(/^\n/, '');
}

export const SqlConsole: React.FC<SqlConsoleProps> = ({
  tab,
  engine = 'sqlite',
  generation,
  readOnly,
  capabilityToken = null,
  executeSignal = 0,
  onSaveQuery,
  onOpenAiAssistant,
  onSchemaChanged,
  onRequestUnlockProd,
}) => {
  const [pageState, setPageState] = useState(() => createInitialKeysetState(500));
  const [subTab, setSubTab] = useState<'results' | 'explain' | 'history'>('results');
  const [editorHeight, setEditorHeight] = useState(190);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [showSaveBar, setShowSaveBar] = useState(false);
  const [saveTitle, setSaveTitle] = useState('');
  const [savingQuery, setSavingQuery] = useState(false);
  const [selectedSql, setSelectedSql] = useState('');
  const [writingExec, setWritingExec] = useState(false);
  const [lastWriteResult, setLastWriteResult] = useState<SqlExecuteWriteResponse | null>(null);
  const [dangerousConfirm, setDangerousConfirm] = useState<{
    sql: string;
    targetName: string;
    statementKind: string;
    message: string;
  } | null>(null);
  const [confirmInput, setConfirmInput] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const highlightRef = useRef<HTMLPreElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);

  const updateTabSql = useWorkspaceStore((s) => s.updateTabSql);
  const beginTaskStart = useWorkspaceStore((s) => s.beginTaskStart);
  const endTaskStart = useWorkspaceStore((s) => s.endTaskStart);
  const registerTask = useWorkspaceStore((s) => s.registerTask);
  const handleStreamEvent = useWorkspaceStore((s) => s.handleStreamEvent);
  const setTabError = useWorkspaceStore((s) => s.setTabError);
  const recordHistory = useWorkspaceStore((s) => s.recordHistory);
  const history = useWorkspaceStore((s) => s.history);
  const activeTask = useWorkspaceStore((s) =>
    tab.activeTaskId ? s.tasks.byId[tab.activeTaskId] ?? null : null,
  );

  const isRunning =
    writingExec || activeTask?.status === 'Running' || activeTask?.status === 'Cancelling';

  const lineNumbers = useMemo(() => {
    const count = Math.max(1, tab.sqlText.split('\n').length);
    return Array.from({ length: count }, (_, i) => i + 1);
  }, [tab.sqlText]);

  const highlightedNodes = useMemo(() => renderHighlightedSql(tab.sqlText), [tab.sqlText]);

  const syncSelection = () => {
    const el = textareaRef.current;
    if (!el) return;
    const raw = el.value.slice(el.selectionStart, el.selectionEnd).trim();
    setSelectedSql(raw);
  };

  const runWriteSql = useCallback(
    async (sql: string, confirmedTargetName?: string) => {
      const redacted = redactSqlForHistory(sql);
      setWritingExec(true);
      setTabError(tab.id, null);
      setLastWriteResult(null);
      const t0 = performance.now();
      try {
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
        recordHistory({
          connId: tab.connId,
          generation,
          statementHash: redacted.statementHash,
          sqlRedacted: redacted.sqlRedacted,
          status: 'completed',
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
            });
            setConfirmInput('');
            return;
          }
        }
        const msg = formatIpcError(err);
        setElapsedMs(Math.max(1, Math.round(performance.now() - t0)));
        setTabError(tab.id, msg);
        toast.error(msg);
        recordHistory({
          connId: tab.connId,
          generation,
          statementHash: redacted.statementHash,
          sqlRedacted: redacted.sqlRedacted,
          status: 'blocked',
          rowsReturned: 0,
        });
      } finally {
        setWritingExec(false);
      }
    },
    [capabilityToken, generation, onSchemaChanged, recordHistory, setTabError, tab.connId, tab.id],
  );

  const executeQuery = useCallback(
    async (sqlOverride?: string, targetSubTab: 'results' | 'explain' = 'results') => {
      const effectiveSelection =
        sqlOverride === undefined && textareaRef.current
          ? textareaRef.current.value
              .slice(textareaRef.current.selectionStart, textareaRef.current.selectionEnd)
              .trim()
          : '';
      const sql = (sqlOverride ?? (effectiveSelection || tab.sqlText)).trim();
      if (!sql) return;

      if (targetSubTab !== 'explain' && isLikelyWriteOrDdlSql(sql)) {
        await runWriteSql(sql);
        return;
      }

      const redacted = redactSqlForHistory(sql);
      if (!beginTaskStart(tab.id)) return;
      setTabError(tab.id, null);
      setLastWriteResult(null);
      const isExplainSql = /^EXPLAIN\b/i.test(stripLeadingSqlComments(sql));
      setSubTab(isExplainSql ? 'explain' : targetSubTab);
      const t0 = performance.now();

    const finalizeEvent = (event: import('../ipc/query_v1').QueryStreamEventV1) => {
      if (event.event === 'chunk') {
        void ackQueryV1({
          protocolVersion: QUERY_PROTOCOL_VERSION,
          taskId: event.taskId,
          connId: event.connId,
          generation: event.connGeneration,
          ownerId: tab.id,
          ackSeq: event.seq,
        }).catch(() => {});
      } else if (event.event === 'terminal') {
        setElapsedMs(Math.max(1, Math.round(performance.now() - t0)));
        recordHistory({
          connId: tab.connId,
          generation: event.connGeneration,
          statementHash: redacted.statementHash,
          sqlRedacted: redacted.sqlRedacted,
          status:
            event.status === 'Completed'
              ? 'completed'
              : event.status === 'Cancelled'
                ? 'cancelled'
                : 'failed',
          rowsReturned: event.totalRows,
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
      setElapsedMs(Math.max(1, Math.round(performance.now() - t0)));
      setTabError(tab.id, msg);
      recordHistory({
        connId: tab.connId,
        generation,
        statementHash: redacted.statementHash,
        sqlRedacted: redacted.sqlRedacted,
        status: 'blocked',
        rowsReturned: 0,
      });
    } finally {
      endTaskStart(tab.id);
    }
  }, [
    beginTaskStart,
    endTaskStart,
    generation,
    handleStreamEvent,
    pageState,
    recordHistory,
    registerTask,
    runWriteSql,
    setTabError,
    tab.connId,
    tab.id,
    tab.sqlText,
  ]);

  const cancelRunning = useCallback(async () => {
    if (!activeTask) return;
    try {
      await cancelQueryV1({
        protocolVersion: QUERY_PROTOCOL_VERSION,
        taskId: activeTask.taskId,
        connId: activeTask.connId,
        generation: activeTask.generation,
        ownerId: activeTask.ownerId,
        reason: 'cancelled by SQL console user',
      });
      toast.warn('已发送 SQL 查询取消信号');
    } catch (err) {
      setTabError(tab.id, formatIpcError(err));
    }
  }, [activeTask, setTabError, tab.id]);

  const handlePageSizeChange = (size: PageSize) => {
    setPageState((prev) => ({ ...prev, limit: size }));
  };

  const handleResizeMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = editorHeight;
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(440, Math.max(100, startHeight + (ev.clientY - startY)));
      setEditorHeight(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const lastExecSignalRef = React.useRef(executeSignal);
  React.useEffect(() => {
    if (executeSignal > lastExecSignalRef.current && !isRunning) {
      lastExecSignalRef.current = executeSignal;
      void executeQuery();
    } else {
      lastExecSignalRef.current = executeSignal;
    }
  }, [executeQuery, executeSignal, isRunning]);

  const explainPlanSteps = useMemo(() => {
    const detailIdx = tab.result.columns.findIndex((c) => c.toLowerCase() === 'detail');
    if (detailIdx < 0) {
      // Fallback: if single-column EXPLAIN text (e.g. Postgres EXPLAIN)
      if (
        tab.result.columns.length === 1 &&
        tab.result.columns[0]?.toLowerCase().includes('plan')
      ) {
        return tab.result.rows.map((r, idx) => {
          const text = r[0] && 'text' in r[0] ? r[0].text : '';
          return {
            step: idx + 1,
            detail: text,
            usesIndex: /index/i.test(text),
            isFullScan: /seq scan|\bscan\b/i.test(text) && !/index/i.test(text),
          };
        });
      }
      return [];
    }
    return tab.result.rows.map((r, idx) => {
      const detailCell = r[detailIdx];
      const text = detailCell && 'text' in detailCell ? detailCell.text : '';
      return {
        step: idx + 1,
        detail: text,
        usesIndex: /using\s+(?:covering\s+)?index|search\b/i.test(text),
        isFullScan: /\bscan\b/i.test(text) && !/using\s+(?:covering\s+)?index/i.test(text),
      };
    });
  }, [tab.result.columns, tab.result.rows]);

  const handleRunExplain = () => {
    const raw = (selectedSql || tab.sqlText).trim().replace(/;+\s*$/, '');
    if (!raw) return;
    const prefix = engine === 'sqlite' ? 'EXPLAIN QUERY PLAN' : 'EXPLAIN';
    const explainSql = /^EXPLAIN\b/i.test(stripLeadingSqlComments(raw))
      ? raw
      : `${prefix} ${raw}`;
    void executeQuery(explainSql, 'explain');
  };

  return (
    <div className="rv-sql-workspace">
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          <button
            type="button"
            className="btn btn-primary"
            disabled={isRunning}
            title={selectedSql ? '运行当前选中的 SQL (Ctrl+Enter)' : '运行 SQL (Ctrl+Enter)'}
            onClick={() => void executeQuery()}
          >
            <IconPlay size={12} />
            <span>{selectedSql ? '运行选中' : '运行'}</span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={isRunning}
            title="分析当前 SQL 的 EXPLAIN QUERY PLAN 执行计划"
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
            onClick={() => {
              updateTabSql(tab.id, formatBasicSql(tab.sqlText));
              toast.info('已格式化 SQL');
            }}
            title="格式化 SQL"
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
            style={{ width: 136 }}
            ariaLabel="快捷 SQL 模板"
            value=""
            placeholder="快捷模板"
            options={[
              {
                value:
                  'SELECT id, snowflake_id, amount_val, payload\nFROM spike_records\nORDER BY id ASC\nLIMIT 100;',
                label: '雪花 ID 精确查询 (100 行)',
              },
              {
                value:
                  'SELECT COUNT(*) AS total_rows,\n       MIN(id) AS min_id,\n       MAX(id) AS max_id\nFROM spike_records;',
                label: '行数与主键边界统计',
              },
              {
                value:
                  'EXPLAIN QUERY PLAN\nSELECT id, snowflake_id, amount_val\nFROM spike_records\nWHERE id > 50000\nORDER BY id ASC\nLIMIT 50;',
                label: 'EXPLAIN QUERY PLAN 执行计划',
              },
            ]}
            onChange={(tpl) => {
              if (!tpl) return;
              updateTabSql(tab.id, tpl);
            }}
          />
        </div>

        <span className="rv-muted mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          {readOnly ? <IconLock size={12} /> : <IconUnlock size={12} />}
          <span>{readOnly ? 'Rust SQL Guard 只读' : '读写会话'}</span>
          {elapsedMs !== null && <span>· {elapsedMs} ms</span>}
        </span>
      </div>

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

      <div className="rv-sql-editor-shell" style={{ height: editorHeight }}>
        <div ref={gutterRef} className="rv-sql-gutter mono">
          {lineNumbers.map((n) => (
            <div key={n}>{n}</div>
          ))}
          <div aria-hidden="true">&nbsp;</div>
        </div>
        <div className="rv-sql-editor-layer">
          <pre
            ref={highlightRef}
            className="rv-sql-highlight"
            aria-hidden="true"
          >
            {highlightedNodes}
          </pre>
          <textarea
            ref={textareaRef}
            className="rv-sql-textarea"
            data-rivet-sql-editor="true"
            value={tab.sqlText}
            onChange={(e) => {
              updateTabSql(tab.id, e.target.value);
              syncSelection();
            }}
            onSelect={syncSelection}
            onKeyUp={syncSelection}
            onMouseUp={syncSelection}
            onScroll={(e) => {
              const el = e.currentTarget;
              if (gutterRef.current) {
                gutterRef.current.scrollTop = el.scrollTop;
              }
              if (highlightRef.current) {
                highlightRef.current.scrollTop = el.scrollTop;
                highlightRef.current.scrollLeft = el.scrollLeft;
              }
            }}
            spellCheck={false}
            wrap="off"
            placeholder="输入 SQL（支持 SELECT / CREATE TABLE / INSERT / UPDATE / DELETE，选中局部 SQL 按 Ctrl+Enter 单独运行）..."
          />
        </div>
      </div>

      <div
        className="rv-split-handle"
        onMouseDown={handleResizeMouseDown}
        title="拖拽调整 SQL 编辑器高度"
      />

      <div className="rv-sql-result-bar">
        <div className="rv-segmented">
          <button
            type="button"
            className={`rv-seg-btn ${subTab === 'results' ? 'is-active' : ''}`}
            onClick={() => setSubTab('results')}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <IconTable size={12} />
              结果集 ({tab.result.totalRows.toLocaleString()})
            </span>
          </button>
          <button
            type="button"
            className={`rv-seg-btn ${subTab === 'explain' ? 'is-active' : ''}`}
            onClick={() => setSubTab('explain')}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <IconCpu size={12} />
              EXPLAIN 执行计划 ({explainPlanSteps.length})
            </span>
          </button>
          <button
            type="button"
            className={`rv-seg-btn ${subTab === 'history' ? 'is-active' : ''}`}
            onClick={() => setSubTab('history')}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <IconHistory size={12} />
              消息与历史 ({history.length})
            </span>
          </button>
        </div>
        <span className="rv-muted mono" style={{ fontSize: 11 }}>
          Ctrl+Enter 运行 · EXPLAIN 分析扫描方式
        </span>
      </div>

      {lastWriteResult && (
        <div className="rv-sql-write-banner mono">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <IconCheck size={13} />
            <span>{lastWriteResult.message}</span>
          </span>
          <span className="rv-muted">审计 {lastWriteResult.auditId.slice(0, 8)}</span>
        </div>
      )}

      {tab.result.lastError && (
        <div className="rv-error-banner mono" style={{ justifyContent: 'space-between' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <IconZap size={13} />
            <span>{tab.result.lastError}</span>
          </span>
          {readOnly && onRequestUnlockProd && tab.result.lastError.includes('FORBIDDEN') && (
            <button type="button" className="btn" onClick={onRequestUnlockProd}>
              <IconUnlock size={12} />
              <span>临时解锁</span>
            </button>
          )}
        </div>
      )}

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
              <pre className="rv-history-sql mono" style={{ margin: 0, whiteSpace: 'pre-wrap', padding: 8, background: 'var(--bg-canvas)', borderRadius: 6 }}>
                {dangerousConfirm.sql}
              </pre>
              <label className="rv-field">
                <span>
                  请输入目标表名 <strong className="mono">{dangerousConfirm.targetName}</strong> 以确认执行：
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
                onClick={() => void runWriteSql(dangerousConfirm.sql, confirmInput.trim())}
              >
                {writingExec ? '执行中...' : '确认执行高危 SQL'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="rv-sql-output">
        {subTab === 'results' ? (
          <DataGrid
            columns={tab.result.columns}
            rows={tab.result.rows}
            totalRows={tab.result.totalRows}
            pageState={pageState}
            isLoading={isRunning}
            onChangePageSize={handlePageSizeChange}
            onRefresh={() => void executeQuery()}
          />
        ) : subTab === 'explain' ? (
          <div className="rv-explain-list">
            {explainPlanSteps.length === 0 ? (
              <div className="rv-grid-empty">
                <IconCpu size={22} />
                <span>点击上方「EXPLAIN」按钮或执行 EXPLAIN QUERY PLAN 查看可视化执行计划</span>
                <button type="button" className="btn" onClick={handleRunExplain} disabled={isRunning}>
                  立即分析当前 SQL
                </button>
              </div>
            ) : (
              explainPlanSteps.map((s) => (
                <div key={s.step} className="rv-explain-card">
                  <div className="rv-explain-head">
                    <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      Step #{s.step}
                    </span>
                    <span
                      className={`rv-explain-badge mono ${
                        s.usesIndex ? 'is-index' : s.isFullScan ? 'is-scan' : 'is-info'
                      }`}
                    >
                      {s.usesIndex ? 'INDEX / SEARCH' : s.isFullScan ? 'FULL TABLE SCAN' : 'PLAN STEP'}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                    {s.detail}
                  </div>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="rv-history-list">
            {history.length === 0 ? (
              <div className="rv-grid-empty">尚无执行历史（历史仅保存脱敏语句与哈希）</div>
            ) : (
              history.map((item) => (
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
                    <span>{item.rowsReturned} rows</span>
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
