import { aiSqlGuardState } from '../ai/chatUtils';
import {
  IconCopy, IconPlus, IconRefresh, IconSettings, IconShield, IconSparkles,
} from '../components/Icons';
import { toast } from '../components/Toast';
import type { AiExplainPlanResponseDto, ExplainAiSuggestionDto } from '../ipc/query_v1';
import type { ParsedExplainPlan } from './explain';
import { planRatings, stepText } from './explainAi';
import { formatElapsedMs, SqlHighlight, StatusBadge } from './resultPanelPrimitives';

interface Props {
  report: AiExplainPlanResponseDto;
  plan: ParsedExplainPlan;
  refreshing: boolean;
  error: string | null;
  onRefresh: () => void;
  onOpenAiSettings?: () => void;
  onAppendSql?: (sql: string) => void;
}

const severity = {
  high: ['danger', '高风险'],
  medium: ['warn', '需关注'],
  low: ['info', '提示'],
  ok: ['ok', '良好'],
} as const;

// Render a small, safe subset of Markdown as text nodes, never model-provided HTML.
function inline(text: string) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((part, i) => {
    if (i % 2 === 0) return part;
    return part.startsWith('`')
      ? <code key={i}>{part.slice(1, -1)}</code>
      : <strong key={i}>{part.slice(2, -2)}</strong>;
  });
}

function Suggestion({ item, onAppendSql }: {
  item: ExplainAiSuggestionDto;
  onAppendSql: Props['onAppendSql'];
}) {
  const { sql } = item;
  const guard = aiSqlGuardState(item.guardVerdict ?? undefined);
  const tone = guard.tone === 'safe' ? 'ok' : guard.tone === 'warn' ? 'warn' : 'danger';
  return (
    <div className="rv-explain-ai-sug-card">
      <div className="rv-explain-ai-sug-head">
        <strong>{inline(item.title)}</strong>
        {sql && <StatusBadge tone={tone}>{guard.label}</StatusBadge>}
      </div>
      {item.rationale && <p className="rv-explain-ai-sug-rationale">{inline(item.rationale)}</p>}
      {sql && (
        <div className="rv-explain-ai-sql-box">
          <pre className="rv-explain-ai-sql-code mono"><SqlHighlight sql={sql} /></pre>
          {item.guardWarnings?.map((warning, i) => (
            <p key={i} className={`rv-explain-ai-caution is-${tone}`}>{warning}</p>
          ))}
          <div className="rv-explain-ai-sql-actions">
            <button type="button" className="rv-explain-ai-mini-btn"
              onClick={() => void navigator.clipboard?.writeText(sql)
                .then(() => toast.success('已复制建议 SQL'))
                .catch(() => toast.warn('无法写入剪贴板'))}>
              <IconCopy size={12} />复制 SQL
            </button>
            {onAppendSql && guard.canInsert && (
              <button type="button" className="rv-explain-ai-mini-btn is-primary"
                onClick={() => {
                  onAppendSql(sql);
                  toast.success('已追加到编辑器，尚未执行');
                }}>
                <IconPlus size={12} />追加到编辑器
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function PlanFacts({ plan }: { plan: ParsedExplainPlan }) {
  const { metrics } = plan;
  const indexes = [...new Set(plan.nodes.map((n) => n.indexName).filter(Boolean))];
  return (
    <div className="rv-explain-ai-facts" aria-label="执行计划指标">
      {indexes.length > 0 && <span>命中索引 <code>{indexes.join('、')}</code></span>}
      {metrics.totalRowsEstimate != null && (
        <span>预估行数 <b>{metrics.totalRowsEstimate.toLocaleString('zh-CN')}</b></span>
      )}
      {metrics.totalCost != null && <span>预估成本 <b>{metrics.totalCost}</b></span>}
      {metrics.hasFullScan && <strong>全表扫描</strong>}
      {metrics.hasFilesort && <strong>额外排序</strong>}
      {metrics.hasTempTable && <strong>临时表</strong>}
    </div>
  );
}

export function ExplainAiReport({
  report, plan, refreshing, error, onRefresh, onAppendSql, onOpenAiSettings,
}: Props) {
  const { rating, summary, findings, suggestions, executionFlow, promptAudit, rawMarkdown } = report;
  return (
    <>
      <div className={`rv-explain-ai-hero is-${rating}`}>
        <div className="rv-explain-ai-hero-main">
          <span className={`rv-explain-ai-rating is-${rating}`}>{planRatings[rating]}</span>
          <div className="rv-explain-ai-hero-meta">
            <span className="rv-explain-ai-model" title={report.modelUsed}>
              <IconSparkles size={12} />{report.modelUsed}
            </span>
            <span className="mono">{formatElapsedMs(report.latencyMs)}</span>
            <button type="button" className="rv-explain-ai-mini-btn" onClick={onRefresh} disabled={refreshing}>
              <IconRefresh size={12} className={refreshing ? 'rv-spin' : ''} />
              {refreshing ? '解读中…' : '重新解读'}
            </button>
            {report.providerUsed === 'localOffline' && onOpenAiSettings && (
              <button type="button" className="rv-explain-ai-mini-btn" onClick={onOpenAiSettings}>
                <IconSettings size={12} />切换模型
              </button>
            )}
          </div>
        </div>
        <p className="rv-explain-ai-summary">{inline(summary)}</p>
        <PlanFacts plan={plan} />
        {error && <div role="alert" className="rv-explain-ai-error">重新解读失败，仍显示上次结果。{error}</div>}
      </div>

      {(findings.length > 0 || suggestions.length > 0) && (
        <div className="rv-explain-ai-grid">
          {findings.length > 0 && (
            <section className="rv-explain-ai-section">
              <h4 className="rv-explain-ai-section-title">关键发现</h4>
              <div className="rv-explain-ai-findings">
                {findings.map((item, i) => {
                  const [tone, label] = severity[item.severity as keyof typeof severity] ?? severity.low;
                  return (
                    <div key={i} className="rv-explain-ai-finding">
                      <div className="rv-explain-ai-finding-head">
                        <StatusBadge tone={tone}>{label}</StatusBadge>
                        <strong>{inline(item.title)}</strong>
                      </div>
                      {item.detail && <p className="rv-explain-ai-finding-detail">{inline(item.detail)}</p>}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {suggestions.length > 0 && (
            <section className="rv-explain-ai-section">
              <h4 className="rv-explain-ai-section-title">优化建议</h4>
              <div className="rv-explain-ai-suggestions">
                {suggestions.map((item, i) => <Suggestion key={i} item={item} onAppendSql={onAppendSql} />)}
              </div>
            </section>
          )}
        </div>
      )}

      {executionFlow.length > 0 && (
        <section className="rv-explain-ai-section">
          <h4 className="rv-explain-ai-section-title">执行路径</h4>
          <ol className="rv-explain-ai-flow">
            {executionFlow.map((step, i) => (
              <li key={i}>
                <span className="rv-explain-ai-step-idx mono" aria-hidden>{i + 1}</span>
                <span>{inline(stepText(step))}</span>
              </li>
            ))}
          </ol>
        </section>
      )}
      {rawMarkdown && (
        <section className="rv-explain-ai-section">
          <div className="rv-explain-ai-raw-md">
            {rawMarkdown.split(/\r?\n/).map((line, i) => {
              const heading = line.replace(/^#{1,6}\s+/, '');
              if (!i && heading.trim() === summary) return null;
              return heading === line
                ? <div key={i}>{inline(line)}</div>
                : <h4 key={i} className="rv-explain-ai-section-title">{inline(heading)}</h4>;
            })}
          </div>
        </section>
      )}
      <details className="rv-explain-ai-audit">
        <summary className="rv-explain-ai-audit-toggle">
          <IconShield size={12} />查看解读上下文 · {promptAudit.includedTables.length} 张表 · 0 行业务数据
        </summary>
        <pre className="rv-explain-ai-audit-preview mono">{promptAudit.promptPreview}</pre>
      </details>
    </>
  );
}
