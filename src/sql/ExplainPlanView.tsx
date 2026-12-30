import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconCpu,
  IconRefresh,
  IconSettings,
  IconSparkles,
} from '../components/Icons';
import { ExplainAiReport } from './ExplainAiReport';
import { toast } from '../components/Toast';
import {
  explainPlanWithAi,
  formatIpcError,
  type AiExplainPlanResponseDto,
} from '../ipc/query_v1';
import {
  buildReadOnlyExplainSql,
  type ExplainNode,
  type ParsedExplainPlan,
} from './explain';
import {
  buildBrowserPreviewExplainInterpretation,
  buildExplainPlanTextForAi,
  extractPlanTableNames,
  formatExplainAiAsMarkdown,
} from './explainAi';
import {
  formatElapsedMs,
  ResultSubToolbar,
  SqlHighlight,
  StatusBadge,
} from './resultPanelPrimitives';

const isTauriRuntime =
  typeof window !== 'undefined' &&
  Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

export interface ExplainStatementTabItem {
  id: string;
  label: string;
  sql: string;
  elapsedMs: number | null;
  error?: string | null;
}

export interface ExplainPlanViewProps {
  connId?: string;
  generation?: number;
  plan: ParsedExplainPlan;
  sqlText: string;
  elapsedMs: number | null;
  isRunning: boolean;
  canRun: boolean;
  statements?: ExplainStatementTabItem[];
  activeStatementIndex?: number;
  onSelectStatement?: (index: number) => void;
  onRerunExplain: () => void;
  onAskAiOptimize?: (prompt: string) => void;
  onAppendSql?: (sql: string) => void;
  onOpenAiSettings?: () => void;
}

type NavicatExplainTab = 'visual' | 'json' | 'grid' | 'stats' | 'info' | 'ai';

function isNumericCol(colName: string): boolean {
  const lower = colName.toLowerCase();
  return ['id', 'parent', 'notused', 'key_len', 'rows', 'filtered', 'width'].includes(lower);
}

function renderExtraCell(val: string | null): React.ReactNode {
  if (val === null) return <span className="rv-explain-null">(NULL)</span>;
  const parts = val
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return <span className="rv-explain-null">(NULL)</span>;

  return (
    <span className="rv-explain-extra-wrap">
      {parts.map((part, idx) => {
        if (/using filesort|using temporary/i.test(part)) {
          return (
            <StatusBadge key={`${part}-${idx}`} tone="warn">
              {part}
            </StatusBadge>
          );
        }
        if (/^using index$/i.test(part)) {
          return (
            <StatusBadge key={`${part}-${idx}`} tone="ok">
              {part}
            </StatusBadge>
          );
        }
        return (
          <span key={`${part}-${idx}`} className="rv-explain-extra-plain">
            {part}
          </span>
        );
      })}
    </span>
  );
}

function renderTypeCell(val: string | null): React.ReactNode {
  if (val === null) return <span className="rv-explain-null">(NULL)</span>;
  const u = val.toUpperCase();
  if (u === 'ALL') return <StatusBadge tone="danger">{val}</StatusBadge>;
  if (u === 'INDEX') return <StatusBadge tone="warn">{val}</StatusBadge>;
  if (['CONST', 'SYSTEM', 'EQ_REF', 'REF', 'RANGE'].includes(u)) {
    return <StatusBadge tone="ok">{val}</StatusBadge>;
  }
  return <span>{val}</span>;
}

export const ExplainPlanView: React.FC<ExplainPlanViewProps> = ({
  connId,
  generation = 1,
  plan,
  sqlText,
  elapsedMs,
  isRunning,
  canRun,
  statements = [],
  activeStatementIndex = 0,
  onSelectStatement,
  onRerunExplain,
  onAskAiOptimize,
  onAppendSql,
  onOpenAiSettings,
}) => {
  const [subTab, setSubTab] = useState<NavicatExplainTab>('grid');
  const [selectedRowIdx, setSelectedRowIdx] = useState<number>(-1);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [aiCache, setAiCache] = useState<Record<string, AiExplainPlanResponseDto>>({});
  const [aiLoadingKey, setAiLoadingKey] = useState<string | null>(null);
  const [aiErrorByKey, setAiErrorByKey] = useState<Record<string, string>>({});
  const aiReqSeqRef = useRef(0);

  const planCacheKey = useMemo(
    () => `${connId ?? 'preview'}|${generation}|${sqlText.trim()}|${plan.rawText}`,
    [connId, generation, plan.rawText, sqlText],
  );
  const aiReport = aiCache[planCacheKey] ?? null;
  const aiLoading = aiLoadingKey === planCacheKey;
  const aiError = aiErrorByKey[planCacheKey] ?? null;

  useEffect(() => {
    setSelectedRowIdx(-1);
    if (plan.nodes.length === 0) {
      setSelectedNodeId(null);
      return;
    }
    const first =
      plan.nodes.find((n) => n.badge === 'scan') ??
      plan.nodes.find((n) => n.relation) ??
      plan.nodes[0];
    setSelectedNodeId(first?.id ?? null);
  }, [plan]);

  const selectedNode: ExplainNode | null = useMemo(
    () => plan.nodes.find((n) => n.id === selectedNodeId) ?? plan.nodes[0] ?? null,
    [plan.nodes, selectedNodeId],
  );

  const executedExplainSql = useMemo(
    () => buildReadOnlyExplainSql(plan.engine, sqlText),
    [plan.engine, sqlText],
  );

  const warningInsights = useMemo(
    () => plan.insights.filter((i) => i.severity === 'warn' || i.severity === 'danger'),
    [plan.insights],
  );

  const activeStmtError = statements[activeStatementIndex]?.error ?? null;

  const runAiInterpretation = useCallback(
    async (force = false) => {
      if (activeStmtError) return;
      if (!force && aiCache[planCacheKey]) return;
      const reqId = ++aiReqSeqRef.current;
      setAiLoadingKey(planCacheKey);
      setAiErrorByKey((prev) => {
        if (!(planCacheKey in prev)) return prev;
        const next = { ...prev };
        delete next[planCacheKey];
        return next;
      });
      try {
        let result: AiExplainPlanResponseDto;
        if (!isTauriRuntime || !connId) {
          result = buildBrowserPreviewExplainInterpretation(plan, sqlText);
        } else {
          result = await explainPlanWithAi({
            connId,
            generation,
            sql: sqlText.trim(),
            explainText: buildExplainPlanTextForAi(plan),
            explainSummary: plan.summary,
            detectedInsights: plan.insights.map(
              (ins) => `[${ins.severity.toUpperCase()}] ${ins.title}: ${ins.detail}`,
            ),
            selectedTables: extractPlanTableNames(plan),
          });
        }
        if (aiReqSeqRef.current !== reqId) return;
        setAiCache((prev) => ({ ...prev, [planCacheKey]: result }));
      } catch (err) {
        if (aiReqSeqRef.current !== reqId) return;
        setAiErrorByKey((prev) => ({ ...prev, [planCacheKey]: formatIpcError(err) }));
      } finally {
        if (aiReqSeqRef.current === reqId) {
          setAiLoadingKey((cur) => (cur === planCacheKey ? null : cur));
        }
      }
    },
    [activeStmtError, aiCache, connId, generation, plan, planCacheKey, sqlText],
  );

  useEffect(() => {
    if (
      subTab === 'ai' &&
      !activeStmtError &&
      !aiReport &&
      !aiLoading &&
      !aiError
    ) {
      void runAiInterpretation(false);
    }
  }, [activeStmtError, aiError, aiLoading, aiReport, runAiInterpretation, subTab]);

  const handleCopyContent = () => {
    if (subTab === 'ai' && aiReport) {
      const md = formatExplainAiAsMarkdown(aiReport, sqlText);
      void navigator.clipboard
        ?.writeText(md)
        .then(() => toast.success('已复制 AI 解读报告 (Markdown)'))
        .catch(() => toast.warn('无法写入剪贴板'));
      return;
    }
    let text = plan.rawText;
    if (subTab === 'grid' && plan.gridColumns.length > 0) {
      const header = plan.gridColumns.join('\t');
      const body = plan.gridRows
        .map((r) => r.map((v) => (v === null ? 'NULL' : v)).join('\t'))
        .join('\n');
      text = `${header}\n${body}`;
    }
    void navigator.clipboard
      ?.writeText(text)
      .then(() =>
        toast.success(subTab === 'grid' ? '已复制 EXPLAIN 网格 (TSV)' : '已复制执行计划'),
      )
      .catch(() => toast.warn('无法写入剪贴板'));
  };

  const handleAskAi = () => {
    if (!onAskAiOptimize) return;
    const gridPreview =
      plan.gridColumns.length > 0
        ? [
            plan.gridColumns.join(' | '),
            ...plan.gridRows.map((r) => r.map((v) => v ?? '(NULL)').join(' | ')),
          ].join('\n')
        : plan.nodes.map((n) => `- ${n.title} [${n.badgeLabel}] ${n.detail}`).join('\n');
    const insightLines = plan.insights
      .map((i) => `- [${i.severity.toUpperCase()}] ${i.title}: ${i.detail}`)
      .join('\n');
    onAskAiOptimize(
      `请分析以下 ${plan.engine.toUpperCase()} SQL 的执行计划，给出索引创建建议（CREATE INDEX）或 SQL 优化方案：\n\nSQL：\n${sqlText.trim()}\n\nEXPLAIN 结果：\n${gridPreview}\n\n诊断摘要：\n${insightLines}`,
    );
  };

  if (plan.nodes.length === 0 && plan.gridRows.length === 0 && !activeStmtError) {
    return (
      <div className="rv-grid-empty">
        <IconCpu size={22} />
        <span>点击上方「解释」查看 {plan.engine.toUpperCase()} 原生只读执行计划</span>
        <button
          type="button"
          className="btn"
          onClick={onRerunExplain}
          disabled={isRunning || !canRun}
        >
          立即分析当前 SQL
        </button>
      </div>
    );
  }

  return (
    <div className="rv-explain-navicat">
      {/* Standardized 36px SubToolbar with multi-statement switcher + Primary Blue segmented tabs */}
      <ResultSubToolbar
        left={
          <>
            {statements.length > 1 && onSelectStatement && (
              <div className="rv-rp-stmt-switcher" role="tablist" aria-label="切换 EXPLAIN 语句">
                {statements.map((st, idx) => (
                  <button
                    key={st.id}
                    type="button"
                    role="tab"
                    aria-selected={activeStatementIndex === idx}
                    className={`rv-rp-pill-tab mono ${
                      activeStatementIndex === idx ? 'is-active' : ''
                    } ${st.error ? 'is-error' : ''}`}
                    onClick={() => onSelectStatement(idx)}
                    title={st.sql}
                  >
                    <span>{st.label}</span>
                    {st.elapsedMs != null && (
                      <span className="rv-rp-pill-meta">{formatElapsedMs(st.elapsedMs)}</span>
                    )}
                  </button>
                ))}
                <span className="rv-rp-vsep" />
              </div>
            )}

            <div className="rv-segmented rv-rp-segmented" role="tablist" aria-label="执行计划视图">
              {(
                [
                  { id: 'visual', label: '可视化' },
                  { id: 'json', label: plan.engine === 'sqlite' ? '文本' : 'JSON' },
                  { id: 'grid', label: '网格' },
                  { id: 'stats', label: '统计信息', warnCount: warningInsights.length },
                  { id: 'info', label: '信息' },
                  { id: 'ai', label: 'AI 解读', isAi: true },
                ] as Array<{
                  id: NavicatExplainTab;
                  label: string;
                  warnCount?: number;
                  isAi?: boolean;
                }>
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={subTab === t.id}
                  className={`rv-seg-btn ${subTab === t.id ? 'is-active' : ''} ${
                    t.isAi ? 'is-ai-tab' : ''
                  }`}
                  onClick={() => setSubTab(t.id)}
                  title={
                    t.isAi
                      ? '结合表结构与索引元数据，使用 AI 深度解读当前执行计划'
                      : t.warnCount && t.warnCount > 0
                        ? warningInsights.map((w) => w.title).join('；')
                        : undefined
                  }
                >
                  {t.isAi && (
                    <IconSparkles
                      size={11}
                      className={`rv-explain-ai-tab-icon ${aiLoading ? 'rv-spin' : ''}`}
                    />
                  )}
                  <span>{t.label}</span>
                  {t.warnCount != null && t.warnCount > 0 && (
                    <span
                      className={`rv-explain-warn-count mono ${
                        plan.metrics.health === 'critical' ? 'is-danger' : 'is-warn'
                      }`}
                    >
                      <IconAlertTriangle size={10} />
                      <span>{t.warnCount}</span>
                    </span>
                  )}
                </button>
              ))}
            </div>
          </>
        }
        right={
          <>
            {elapsedMs != null && (
              <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                {formatElapsedMs(elapsedMs)}
              </span>
            )}
            <button
              type="button"
              className="rv-sql-flat-btn rv-sql-mini-btn"
              onClick={onRerunExplain}
              disabled={isRunning || !canRun}
              title="重新运行 EXPLAIN"
            >
              <IconRefresh size={11} />
              <span>重新解释</span>
            </button>
            <button
              type="button"
              className="rv-sql-flat-btn rv-sql-mini-btn"
              onClick={handleCopyContent}
              disabled={subTab === 'ai' && !aiReport}
              title="复制当前视图内容"
            >
              <IconCopy size={11} />
              <span>复制</span>
            </button>
            {onAskAiOptimize && (
              <button
                type="button"
                className="rv-rp-ai-btn"
                onClick={handleAskAi}
                title="将执行计划发送给 AI 获取索引/改写优化建议"
              >
                <IconSparkles size={12} />
                <span>AI 优化</span>
              </button>
            )}
          </>
        }
      />

      {activeStmtError ? (
        <div style={{ padding: 14 }}>
          <div className="rv-error-banner mono">
            <IconAlertTriangle size={14} />
            <span>{activeStmtError}</span>
          </div>
        </div>
      ) : subTab === 'grid' ? (
        <div className="rv-explain-nav-grid-wrap">
          <table className="rv-explain-nav-grid">
            <thead>
              <tr>
                <th className="rv-explain-nav-gutter">#</th>
                {plan.gridColumns.map((col) => (
                  <th key={col} className={isNumericCol(col) ? 'is-num' : ''}>
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {plan.gridRows.map((row, rIdx) => (
                <tr
                  key={rIdx}
                  className={selectedRowIdx === rIdx ? 'is-selected' : ''}
                  onClick={() => setSelectedRowIdx(selectedRowIdx === rIdx ? -1 : rIdx)}
                >
                  <td className="rv-explain-nav-gutter mono">{rIdx + 1}</td>
                  {plan.gridColumns.map((col, cIdx) => {
                    const val = row[cIdx] ?? null;
                    const lower = col.toLowerCase();
                    return (
                      <td
                        key={`${rIdx}-${col}`}
                        className={`mono ${isNumericCol(col) ? 'is-num' : ''} ${
                          val === null ? 'is-null' : ''
                        }`}
                        title={val ?? '(NULL)'}
                      >
                        {lower === 'type'
                          ? renderTypeCell(val)
                          : lower === 'extra'
                            ? renderExtraCell(val)
                            : val === null
                              ? '(NULL)'
                              : val}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : subTab === 'visual' ? (
        <div className="rv-explain-split">
          <div className="rv-explain-tree">
            {plan.nodes.map((node, idx) => {
              const isSelected = selectedNode?.id === node.id;
              return (
                <div
                  key={node.id}
                  className={`rv-explain-node ${isSelected ? 'is-selected' : ''} is-badge-${node.badge}`}
                  style={{ marginLeft: `${Math.min(node.depth, 6) * 20}px` }}
                  onClick={() => setSelectedNodeId(node.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedNodeId(node.id);
                    }
                  }}
                >
                  {node.depth > 0 && <span className="rv-explain-connector" aria-hidden="true" />}
                  <div className="rv-explain-head">
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                      <span className="rv-explain-step-num mono">{idx + 1}</span>
                      <span className="mono rv-truncate" style={{ fontSize: 12, fontWeight: 600 }}>
                        {node.title}
                      </span>
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      {node.cost && (
                        <span className="rv-explain-metric-chip mono">cost {node.cost}</span>
                      )}
                      {node.rowsEstimate && (
                        <span className="rv-explain-metric-chip mono">
                          rows {node.rowsEstimate}
                        </span>
                      )}
                      <span className={`rv-explain-badge mono is-${node.badge}`}>
                        {node.badgeLabel}
                      </span>
                    </div>
                  </div>
                  <div className="rv-explain-node-detail mono">{node.detail}</div>
                  {node.costPercent != null && (
                    <div className="rv-explain-cost-bar" title={`成本占比约 ${node.costPercent}%`}>
                      <div
                        className={`rv-explain-cost-fill is-${node.badge}`}
                        style={{ width: `${node.costPercent}%` }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {selectedNode && (
            <aside className="rv-explain-inspector" aria-label="节点详情">
              <div className="rv-explain-inspector-head">
                <strong className="mono" style={{ fontSize: 12 }}>
                  {selectedNode.title}
                </strong>
                <span className={`rv-explain-badge mono is-${selectedNode.badge}`}>
                  {selectedNode.badgeLabel}
                </span>
              </div>
              {selectedNode.metrics && selectedNode.metrics.length > 0 && (
                <div className="rv-explain-kv-grid">
                  {selectedNode.metrics.map((m) => (
                    <div key={m.label} className="rv-explain-kv-card">
                      <span className="rv-muted">{m.label}</span>
                      <strong className="mono">{m.value}</strong>
                    </div>
                  ))}
                </div>
              )}
              <div className="rv-explain-detail-list">
                {selectedNode.indexName && (
                  <div className="rv-explain-detail-item">
                    <span className="rv-explain-detail-k">命中索引</span>
                    <span className="mono ok">{selectedNode.indexName}</span>
                  </div>
                )}
                {selectedNode.usedKeyParts && selectedNode.usedKeyParts.length > 0 && (
                  <div className="rv-explain-detail-item">
                    <span className="rv-explain-detail-k">生效索引列</span>
                    <span className="mono">{selectedNode.usedKeyParts.join(', ')}</span>
                  </div>
                )}
                {selectedNode.possibleKeys && selectedNode.possibleKeys.length > 0 && (
                  <div className="rv-explain-detail-item">
                    <span className="rv-explain-detail-k">候选索引</span>
                    <span className="mono">{selectedNode.possibleKeys.join(', ')}</span>
                  </div>
                )}
                {selectedNode.condition && (
                  <div className="rv-explain-detail-item is-block">
                    <span className="rv-explain-detail-k">过滤 / 关联条件</span>
                    <code className="rv-explain-cond mono">{selectedNode.condition}</code>
                  </div>
                )}
                {selectedNode.usedColumns && selectedNode.usedColumns.length > 0 && (
                  <div className="rv-explain-detail-item is-block">
                    <span className="rv-explain-detail-k">
                      涉及列（{selectedNode.usedColumns.length}）
                    </span>
                    <div className="rv-explain-col-chips">
                      {selectedNode.usedColumns.map((col) => (
                        <span key={col} className="rv-explain-col-chip mono">
                          {col}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </aside>
          )}
        </div>
      ) : subTab === 'json' ? (
        <pre
          className="rv-explain-raw mono"
          style={{ flex: 1, margin: 0, border: 'none', borderRadius: 0 }}
        >
          {plan.rawText}
        </pre>
      ) : subTab === 'stats' ? (
        <div className="rv-explain-stats-pane">
          <div className="rv-explain-stats-cards">
            <div className="rv-explain-kv-card">
              <span className="rv-muted">健康评估</span>
              <strong
                className={
                  plan.metrics.health === 'critical'
                    ? 'rv-kpi-danger'
                    : plan.metrics.health === 'warn'
                      ? 'warn'
                      : 'rv-kpi-ok'
                }
              >
                {plan.metrics.health === 'critical'
                  ? '发现瓶颈'
                  : plan.metrics.health === 'warn'
                    ? '有优化空间'
                    : '良好'}
              </strong>
            </div>
            <div className="rv-explain-kv-card">
              <span className="rv-muted">查询总成本</span>
              <strong className="mono">
                {plan.metrics.totalCost != null ? plan.metrics.totalCost.toFixed(2) : '—'}
              </strong>
            </div>
            <div className="rv-explain-kv-card">
              <span className="rv-muted">预估扫描行数</span>
              <strong className="mono">
                {plan.metrics.totalRowsEstimate != null
                  ? `${plan.metrics.totalRowsEstimate.toLocaleString()} 行`
                  : '—'}
              </strong>
            </div>
            <div className="rv-explain-kv-card">
              <span className="rv-muted">执行节点数</span>
              <strong className="mono">{plan.metrics.nodeCount}</strong>
            </div>
            <div className="rv-explain-kv-card">
              <span className="rv-muted">全表扫描</span>
              <strong className={plan.metrics.hasFullScan ? 'rv-kpi-danger' : 'rv-kpi-ok'}>
                {plan.metrics.hasFullScan ? '是' : '否'}
              </strong>
            </div>
            <div className="rv-explain-kv-card">
              <span className="rv-muted">Filesort / 临时表</span>
              <strong
                className={
                  plan.metrics.hasFilesort || plan.metrics.hasTempTable ? 'warn' : 'rv-kpi-ok'
                }
              >
                {plan.metrics.hasFilesort || plan.metrics.hasTempTable
                  ? [
                      plan.metrics.hasFilesort ? 'Filesort' : null,
                      plan.metrics.hasTempTable ? 'Temp' : null,
                    ]
                      .filter(Boolean)
                      .join(' + ')
                  : '无'}
              </strong>
            </div>
          </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {plan.insights.map((ins) => (
              <div key={ins.id} className={`rv-explain-insight is-${ins.severity}`}>
                <span className="rv-explain-insight-icon">
                  {ins.severity === 'ok' ? (
                    <IconCheck size={12} />
                  ) : (
                    <IconAlertTriangle size={12} />
                  )}
                </span>
                <span className="rv-explain-insight-body">
                  <strong>{ins.title}</strong>
                  <span className="rv-explain-insight-sep">·</span>
                  <span>{ins.detail}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : subTab === 'ai' ? (
        <div className="rv-explain-ai-pane" key={planCacheKey}>
          {aiReport ? (
            <ExplainAiReport
              report={aiReport}
              plan={plan}
              refreshing={aiLoading}
              error={aiError}
              onRefresh={() => void runAiInterpretation(true)}
              onOpenAiSettings={onOpenAiSettings}
              onAppendSql={onAppendSql}
            />
          ) : aiLoading ? (
            <div className="rv-explain-ai-loading" role="status">
              <div className="rv-explain-ai-loading-head">
                <IconSparkles size={14} className="rv-explain-ai-sparkle rv-spin" />
                <span>正在结合表结构与索引元数据解读执行计划...</span>
              </div>
              <div className="rv-explain-ai-skeleton-grid">
                <div className="rv-explain-ai-skeleton-card">
                  <span className="rv-explain-ai-skel-line is-w40" />
                  <span className="rv-explain-ai-skel-line is-w90" />
                  <span className="rv-explain-ai-skel-line is-w75" />
                </div>
                <div className="rv-explain-ai-skeleton-card">
                  <span className="rv-explain-ai-skel-line is-w35" />
                  <span className="rv-explain-ai-skel-line is-w85" />
                  <span className="rv-explain-ai-skel-line is-w65" />
                </div>
              </div>
            </div>
          ) : aiError ? (
            <div className="rv-explain-ai-error">
              <div className="rv-explain-ai-error-head">
                <IconAlertTriangle size={14} />
                <strong>AI 解读失败</strong>
              </div>
              <p className="rv-explain-ai-error-detail mono">{aiError}</p>
              <div className="rv-explain-ai-error-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
                  onClick={() => void runAiInterpretation(true)}
                >
                  <IconRefresh size={11} />
                  <span>重试解读</span>
                </button>
                {onOpenAiSettings && (
                  <button
                    type="button"
                    className="btn"
                    style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
                    onClick={onOpenAiSettings}
                  >
                    <IconSettings size={11} />
                    <span>AI 模型设置</span>
                  </button>
                )}
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="rv-explain-info-pane">
          <table className="rv-explain-info-table">
            <tbody>
              <tr>
                <th>引擎</th>
                <td className="mono">{plan.engine.toUpperCase()}</td>
              </tr>
              <tr>
                <th>摘要</th>
                <td className="mono">{plan.summary}</td>
              </tr>
              <tr>
                <th>解释耗时</th>
                <td className="mono">{elapsedMs != null ? formatElapsedMs(elapsedMs) : '—'}</td>
              </tr>
              <tr>
                <th>执行语句</th>
                <td>
                  <pre className="rv-explain-info-sql mono">
                    <SqlHighlight sql={executedExplainSql} />
                  </pre>
                </td>
              </tr>
              <tr>
                <th>原始 SQL</th>
                <td>
                  <pre className="rv-explain-info-sql mono">
                    <SqlHighlight sql={sqlText} />
                  </pre>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
