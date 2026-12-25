import React, { useCallback, useState } from 'react';
import {
  ackQueryV1,
  cancelQueryV1,
  QUERY_PROTOCOL_VERSION,
  startQueryV1,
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
  generation: number;
  readOnly: boolean;
  executeSignal?: number;
}

export const SqlConsole: React.FC<SqlConsoleProps> = ({
  tab,
  generation,
  readOnly,
  executeSignal = 0,
}) => {
  const [pageState, setPageState] = useState(() => createInitialKeysetState(500));
  const [subTab, setSubTab] = useState<'results' | 'history'>('results');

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

  const isRunning = activeTask?.status === 'Running' || activeTask?.status === 'Cancelling';

  const executeQuery = useCallback(async () => {
    const sql = tab.sqlText.trim();
    if (!sql) return;

    const redacted = redactSqlForHistory(sql);
    if (!beginTaskStart(tab.id)) return;
    setTabError(tab.id, null);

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
      const msg = typeof err === 'object' && err && 'message' in err ? String((err as { message: unknown }).message) : String(err);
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
    } catch (err) {
      setTabError(tab.id, String(err));
    }
  }, [activeTask, setTabError, tab.id]);

  const handlePageSizeChange = (size: PageSize) => {
    setPageState((prev) => ({ ...prev, limit: size }));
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

  return (
    <div className="rv-sql-workspace">
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          <button
            type="button"
            className="btn btn-primary"
            disabled={isRunning}
            onClick={() => void executeQuery()}
          >
            运行 (Ctrl+Enter)
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={!isRunning}
            onClick={() => void cancelRunning()}
          >
            取消
          </button>
          <span className="rv-muted mono">
            {readOnly ? '只读保护已启用 (Rust SQL Guard)' : '读写会话'} · Gen #{generation}
          </span>
        </div>

        <div className="rv-grid-toolbar-group">
          <button
            type="button"
            className={`btn ${subTab === 'results' ? 'btn-active' : ''}`}
            onClick={() => setSubTab('results')}
          >
            结果集 ({tab.result.totalRows.toLocaleString()})
          </button>
          <button
            type="button"
            className={`btn ${subTab === 'history' ? 'btn-active' : ''}`}
            onClick={() => setSubTab('history')}
          >
            脱敏历史 ({history.length})
          </button>
        </div>
      </div>

      <textarea
        className="rv-sql-editor mono"
        data-rivet-sql-editor="true"
        value={tab.sqlText}
        onChange={(e) => updateTabSql(tab.id, e.target.value)}
        spellCheck={false}
        placeholder="输入只读 SQL（如 SELECT id, snowflake_id, amount_val FROM spike_records LIMIT 500）..."
      />

      {tab.result.lastError && (
        <div className="rv-error-banner mono">Error: {tab.result.lastError}</div>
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
        ) : (
          <div className="rv-history-list">
            {history.length === 0 ? (
              <div className="rv-grid-empty">尚无执行历史（历史仅保存脱敏语句与哈希）</div>
            ) : (
              history.map((item) => (
                <div key={item.id} className="rv-history-item">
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
