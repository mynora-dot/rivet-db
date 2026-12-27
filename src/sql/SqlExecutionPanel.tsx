import React, { useEffect, useMemo, useState } from 'react';
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconEye,
  IconSparkles,
  IconTable,
  IconUnlock,
  IconX,
} from '../components/Icons';
import { toast } from '../components/Toast';
import {
  buildExecutionMessagesLog,
  type SqlExecutionEntry,
  type SqlExecutionRun,
} from './executionSummary';
import {
  formatElapsedMs,
  formatTimestampLocal,
  ResultSubToolbar,
  SqlHighlight,
  StatusBadge,
  stripLeadingOkPrefix,
} from './resultPanelPrimitives';

export interface SqlExecutionPanelProps {
  mode: 'summary' | 'messages';
  run: SqlExecutionRun | null;
  readOnly?: boolean;
  resultSetCount?: number;
  onJumpToResult?: (resultIndex: number) => void;
  onRequestUnlockProd?: () => void;
  onAskAi?: (initialPrompt: string) => void;
}

export const SqlExecutionPanel: React.FC<SqlExecutionPanelProps> = ({
  mode,
  run,
  readOnly = false,
  resultSetCount = 0,
  onJumpToResult,
  onRequestUnlockProd,
  onAskAi,
}) => {
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [collapseSql, setCollapseSql] = useState(false);
  const [expandedRowIds, setExpandedRowIds] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailEntry, setDetailEntry] = useState<SqlExecutionEntry | null>(null);

  useEffect(() => {
    if (!run || run.entries.length === 0) {
      setSelectedId(null);
      setExpandedRowIds({});
      return;
    }
    const firstErr = run.entries.find((e) => e.status === 'error');
    setSelectedId(firstErr?.id ?? run.entries[0]?.id ?? null);
    setExpandedRowIds({});
  }, [run]);

  const visibleEntries = useMemo(() => {
    if (!run) return [];
    if (!errorsOnly) return run.entries;
    return run.entries.filter((e) => e.status === 'error');
  }, [errorsOnly, run]);

  const messagesLog = useMemo(() => (run ? buildExecutionMessagesLog(run) : ''), [run]);

  const copyText = (text: string, label: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success(`已复制${label}`))
      .catch(() => toast.warn('复制受剪贴板权限限制'));
  };

  const toggleRowExpand = (id: string) => {
    setExpandedRowIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  if (!run) {
    return (
      <div className="rv-grid-empty-centered">
        <span>{mode === 'summary' ? '尚无查询执行摘要' : '尚无执行消息日志'}</span>
      </div>
    );
  }

  const startLocal = formatTimestampLocal(run.startedAt);
  const endLocal = formatTimestampLocal(run.endedAt);

  if (mode === 'messages') {
    return (
      <div className="rv-exec-messages-panel">
        <ResultSubToolbar
          left={
            <div className="rv-rp-kpi-strip mono">
              <span className="rv-muted" title={`开始 ${startLocal} · 结束 ${endLocal}`}>
                {startLocal}
              </span>
              <span className="rv-rp-dot">·</span>
              <span>共 {run.totalQueries} 条</span>
              <span className="rv-rp-dot">·</span>
              <span className="rv-kpi-ok">成功 {run.successCount}</span>
              <span className="rv-rp-dot">·</span>
              <span className={run.errorCount > 0 ? 'rv-kpi-danger' : 'rv-muted'}>
                错误 {run.errorCount}
              </span>
              <span className="rv-rp-dot">·</span>
              <span>总耗时 {formatElapsedMs(run.totalTimeMs)}</span>
            </div>
          }
          right={
            <>
              <button
                type="button"
                className={`rv-sql-flat-btn rv-sql-mini-btn ${errorsOnly ? 'is-active' : ''}`}
                onClick={() => setErrorsOnly((v) => !v)}
              >
                <span>仅看错误</span>
              </button>
              <button
                type="button"
                className="rv-sql-flat-btn rv-sql-mini-btn"
                onClick={() => setCollapseSql((v) => !v)}
              >
                <span>{collapseSql ? '展开 SQL' : '折叠 SQL'}</span>
              </button>
              <button
                type="button"
                className="rv-sql-flat-btn rv-sql-mini-btn"
                onClick={() => copyText(messagesLog, '全部日志')}
              >
                <IconCopy size={11} />
                <span>复制全部日志</span>
              </button>
            </>
          }
        />

        <div className="rv-exec-messages-body">
          {visibleEntries.length === 0 ? (
            <div className="rv-exec-table-empty">
              {errorsOnly ? '本次执行没有错误日志' : '暂无日志记录'}
            </div>
          ) : (
            visibleEntries.map((entry) => {
              const isErr = entry.status === 'error';
              const isCancelled = entry.status === 'cancelled';
              const cleanMessage =
                entry.status === 'ok' ? stripLeadingOkPrefix(entry.message) : entry.message;
              const canJumpResult =
                entry.status === 'ok' &&
                onJumpToResult &&
                resultSetCount > 0 &&
                entry.index - 1 < resultSetCount;

              return (
                <div
                  key={entry.id}
                  className={`rv-log-card ${isErr ? 'is-error' : ''}`}
                >
                  <div className="rv-log-card-head">
                    <div className="rv-log-head-left">
                      <span className="rv-log-seq mono">#{entry.index}</span>
                      <StatusBadge tone={isErr ? 'danger' : isCancelled ? 'warn' : 'ok'}>
                        {isErr ? '错误' : isCancelled ? '已取消' : 'OK'}
                      </StatusBadge>
                      <span
                        className={`rv-log-summary mono ${isErr ? 'is-err' : ''}`}
                        title={entry.message}
                      >
                        {cleanMessage}
                      </span>
                      <span className="rv-log-timing mono">
                        查询 {formatElapsedMs(entry.queryTimeMs)} · 获取{' '}
                        {formatElapsedMs(entry.fetchTimeMs)}
                      </span>
                    </div>

                    <div className="rv-log-hover-actions">
                      <button
                        type="button"
                        className="rv-sql-flat-btn rv-sql-mini-btn"
                        onClick={() => copyText(entry.sql.trim(), 'SQL')}
                        title="复制此条 SQL"
                      >
                        <IconCopy size={11} />
                        <span>复制 SQL</span>
                      </button>
                      {canJumpResult && (
                        <button
                          type="button"
                          className="rv-sql-flat-btn rv-sql-mini-btn"
                          onClick={() => onJumpToResult(entry.index - 1)}
                          title="跳转到对应的结果集"
                        >
                          <IconTable size={11} />
                          <span>查看结果</span>
                        </button>
                      )}
                      {isErr && onAskAi && (
                        <button
                          type="button"
                          className="rv-sql-flat-btn rv-sql-mini-btn rv-rp-ai-btn"
                          onClick={() =>
                            onAskAi(
                              `请解释以下数据库报错原因并给出修改建议：\n错误信息：${entry.message}\nSQL：\n${entry.sql.trim()}`,
                            )
                          }
                        >
                          <IconSparkles size={11} />
                          <span>AI 修复</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="rv-log-sql-body">
                    <SqlHighlight sql={entry.sql} singleLine={collapseSql} />
                  </div>

                  {isErr && (entry.hint || entry.rolledBack) && (
                    <div className="rv-exec-hint-line" style={{ marginTop: 4 }}>
                      {entry.rolledBack && (
                        <StatusBadge tone="warn">事务已回滚</StatusBadge>
                      )}
                      {entry.hint && <span>{entry.hint}</span>}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="rv-exec-summary-panel">
      {/* Compact single-row 36px SubToolbar replacing 3-row form header */}
      <ResultSubToolbar
        left={
          <div className="rv-rp-kpi-strip mono">
            <span>共 {run.totalQueries} 条</span>
            <span className="rv-rp-dot">·</span>
            <span className="rv-kpi-ok">成功 {run.successCount}</span>
            <span className="rv-rp-dot">·</span>
            <span className={run.errorCount > 0 ? 'rv-kpi-danger' : 'rv-muted'}>
              错误 {run.errorCount}
            </span>
            <span className="rv-rp-dot">·</span>
            <span>总耗时 {formatElapsedMs(run.totalTimeMs)}</span>
            <span className="rv-rp-dot">·</span>
            <span
              className="rv-muted"
              title={`开始时间: ${startLocal}\n结束时间: ${endLocal}`}
            >
              {startLocal}
            </span>
          </div>
        }
        right={
          <label className="rv-rp-checkbox">
            <input
              type="checkbox"
              checked={errorsOnly}
              onChange={(e) => setErrorsOnly(e.target.checked)}
            />
            <span>仅显示错误</span>
          </label>
        }
      />

      {/* Full-width edge-to-edge compact summary table */}
      <div className="rv-exec-table-wrap">
        <table className="rv-compact-table rv-summary-table">
          <thead>
            <tr>
              <th className="col-seq">#</th>
              <th className="col-sql">查询</th>
              <th className="col-status">状态 / 结果</th>
              <th className="col-time is-num">查询时间</th>
              <th className="col-time is-num">获取时间</th>
            </tr>
          </thead>
          <tbody>
            {visibleEntries.length === 0 ? (
              <tr>
                <td colSpan={5} className="rv-exec-table-empty">
                  {errorsOnly ? '本次执行没有错误记录' : '暂无查询记录'}
                </td>
              </tr>
            ) : (
              visibleEntries.map((entry) => {
                const isErr = entry.status === 'error';
                const isCancelled = entry.status === 'cancelled';
                const isSelected = selectedId === entry.id;
                const isExpanded = Boolean(expandedRowIds[entry.id]);
                const cleanMsg =
                  entry.status === 'ok' ? stripLeadingOkPrefix(entry.message) : entry.message;
                const canJumpResult =
                  entry.status === 'ok' &&
                  onJumpToResult &&
                  resultSetCount > 0 &&
                  entry.index - 1 < resultSetCount;

                return (
                  <tr
                    key={entry.id}
                    className={`rv-compact-row ${isErr ? 'is-error' : ''} ${
                      isSelected ? 'is-selected' : ''
                    }`}
                    onClick={() => setSelectedId(entry.id)}
                    onDoubleClick={() => setDetailEntry(entry)}
                  >
                    <td className="col-seq mono rv-muted">{entry.index}</td>

                    <td className="col-sql">
                      <div className="rv-summary-sql-cell">
                        <button
                          type="button"
                          className="rv-expand-chevron"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleRowExpand(entry.id);
                          }}
                          title={isExpanded ? '收起完整 SQL' : '展开完整 SQL'}
                          aria-label={isExpanded ? '收起 SQL' : '展开 SQL'}
                        >
                          {isExpanded ? (
                            <IconChevronDown size={12} />
                          ) : (
                            <IconChevronRight size={12} />
                          )}
                        </button>
                        <div
                          className="rv-summary-sql-text"
                          title={isExpanded ? undefined : entry.sql.trim()}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleRowExpand(entry.id);
                          }}
                        >
                          <SqlHighlight sql={entry.sql} singleLine={!isExpanded} />
                        </div>
                      </div>
                      {isErr && (entry.hint || entry.rolledBack) && (
                        <div className="rv-exec-hint-line" style={{ marginTop: 4, paddingLeft: 20 }}>
                          {entry.rolledBack && <StatusBadge tone="warn">事务已回滚</StatusBadge>}
                          {entry.hint && <span>{entry.hint}</span>}
                        </div>
                      )}
                    </td>

                    <td className="col-status">
                      <div className="rv-summary-status-cell">
                        <StatusBadge tone={isErr ? 'danger' : isCancelled ? 'warn' : 'ok'}>
                          {isErr ? '失败' : isCancelled ? '已取消' : '成功'}
                        </StatusBadge>
                        <span
                          className={`rv-truncate mono ${isErr ? 'rv-kpi-danger' : ''}`}
                          style={{ fontSize: 11.5 }}
                          title={entry.message}
                        >
                          {cleanMsg}
                        </span>
                        <div className="rv-row-hover-actions">
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="查看完整消息详情"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDetailEntry(entry);
                            }}
                          >
                            <IconEye size={12} />
                          </button>
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="复制 SQL"
                            onClick={(e) => {
                              e.stopPropagation();
                              copyText(entry.sql.trim(), 'SQL');
                            }}
                          >
                            <IconCopy size={12} />
                          </button>
                          {canJumpResult && (
                            <button
                              type="button"
                              className="rv-icon-btn-xs"
                              title="查看结果集"
                              onClick={(e) => {
                                e.stopPropagation();
                                onJumpToResult(entry.index - 1);
                              }}
                            >
                              <IconTable size={12} />
                            </button>
                          )}
                          {isErr && readOnly && entry.errorCode === 'FORBIDDEN' && onRequestUnlockProd && (
                            <button
                              type="button"
                              className="rv-icon-btn-xs"
                              title="申请生产临时解锁"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRequestUnlockProd();
                              }}
                            >
                              <IconUnlock size={12} />
                            </button>
                          )}
                          {isErr && onAskAi && (
                            <button
                              type="button"
                              className="rv-icon-btn-xs rv-rp-ai-icon"
                              title="调用 AI 修复此报错 SQL"
                              onClick={(e) => {
                                e.stopPropagation();
                                onAskAi(
                                  `请修复以下 SQL 执行报错：\n错误信息：${entry.message}\nSQL：\n${entry.sql.trim()}`,
                                );
                              }}
                            >
                              <IconSparkles size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    </td>

                    <td className="col-time is-num mono">
                      {formatElapsedMs(entry.queryTimeMs)}
                    </td>
                    <td className="col-time is-num mono">
                      {formatElapsedMs(entry.fetchTimeMs)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Full Message & SQL Detail Modal */}
      {detailEntry && (
        <div className="rv-modal-backdrop" onClick={() => setDetailEntry(null)}>
          <div
            className="rv-modal rv-exec-detail-modal"
            role="dialog"
            aria-modal="true"
            aria-label="查询消息详情"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <span>查询消息详情</span>
                <StatusBadge
                  tone={
                    detailEntry.status === 'error'
                      ? 'danger'
                      : detailEntry.status === 'cancelled'
                        ? 'warn'
                        : 'ok'
                  }
                >
                  {detailEntry.status === 'error'
                    ? '失败'
                    : detailEntry.status === 'cancelled'
                      ? '已取消'
                      : '成功'}
                </StatusBadge>
                {detailEntry.rolledBack && <StatusBadge tone="warn">事务已回滚</StatusBadge>}
              </h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setDetailEntry(null)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>

            <div className="rv-modal-body" style={{ padding: '14px 16px', gap: 12 }}>
              <div className="rv-exec-detail-meta mono">
                <span>
                  <strong style={{ color: 'var(--text-primary)' }}>语句 #{detailEntry.index}</strong>
                </span>
                {detailEntry.startLine != null && <span>第 {detailEntry.startLine} 行</span>}
                <span>查询时间: {formatElapsedMs(detailEntry.queryTimeMs)}</span>
                <span>获取时间: {formatElapsedMs(detailEntry.fetchTimeMs)}</span>
                {detailEntry.dbCode && <span>错误码: {detailEntry.dbCode}</span>}
              </div>

              <div className="rv-field">
                <span>消息</span>
                <pre
                  className={`rv-exec-detail-pre mono ${
                    detailEntry.status === 'error'
                      ? 'is-error'
                      : detailEntry.status === 'ok'
                        ? 'is-ok'
                        : ''
                  }`}
                >
                  {detailEntry.status === 'ok'
                    ? stripLeadingOkPrefix(detailEntry.message)
                    : detailEntry.message}
                </pre>
              </div>

              {detailEntry.hint && (
                <div className="rv-field">
                  <span>诊断建议</span>
                  <div className="rv-exec-detail-hint">{detailEntry.hint}</div>
                </div>
              )}

              {detailEntry.rawError && detailEntry.rawError !== detailEntry.message && (
                <div className="rv-field">
                  <span>原始驱动返回</span>
                  <pre className="rv-exec-detail-pre mono is-muted">{detailEntry.rawError}</pre>
                </div>
              )}

              <div className="rv-field">
                <span>SQL 语句</span>
                <pre className="rv-exec-detail-pre mono">
                  <SqlHighlight sql={detailEntry.sql} />
                </pre>
              </div>
            </div>

            <div className="rv-modal-footer">
              {detailEntry.status === 'error' && onAskAi && (
                <button
                  type="button"
                  className="btn"
                  style={{ marginRight: 'auto' }}
                  onClick={() => {
                    onAskAi(
                      `请解释以下数据库报错原因并给出修改建议：\n错误信息：${detailEntry.message}\nSQL：\n${detailEntry.sql.trim()}`,
                    );
                    setDetailEntry(null);
                  }}
                >
                  <IconSparkles size={12} />
                  <span>询问 AI 修复</span>
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={() => copyText(detailEntry.message, '消息内容')}
              >
                <IconCopy size={12} />
                <span>复制消息</span>
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => copyText(detailEntry.sql.trim(), 'SQL')}
              >
                <IconCopy size={12} />
                <span>复制 SQL</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setDetailEntry(null)}
              >
                <IconCheck size={12} />
                <span>确定</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
