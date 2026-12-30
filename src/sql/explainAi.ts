import { aiSqlGuardState } from '../ai/chatUtils';
import type { AiExplainPlanResponseDto } from '../ipc/query_v1';
import type { ParsedExplainPlan } from './explain';

/**
 * Produces a concise, rich text snapshot of the parsed EXPLAIN plan
 * suitable for LLM/backend analysis (prefers grid + raw text when concise).
 */
export function buildExplainPlanTextForAi(plan: ParsedExplainPlan): string {
  const parts: string[] = [];
  if (plan.gridColumns.length > 0 && plan.gridRows.length > 0) {
    const header = plan.gridColumns.join(' | ');
    const rows = plan.gridRows
      .slice(0, 40)
      .map((row) => row.map((cell) => cell ?? '(NULL)').join(' | '));
    parts.push(`EXPLAIN Grid:\n${header}\n${rows.join('\n')}`);
  }
  if (plan.rawText.trim()) {
    parts.push(`Raw EXPLAIN:\n${plan.rawText.trim().slice(0, 4500)}`);
  }
  return parts.join('\n\n').trim();
}

/**
 * Extracts table names referenced directly by EXPLAIN nodes so backend prompt
 * assembly prioritizes the exact tables involved in this plan.
 */
export function extractPlanTableNames(plan: ParsedExplainPlan): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const node of plan.nodes) {
    const rel = node.relation?.trim();
    if (!rel) continue;
    const key = rel.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(rel);
    }
  }
  return out;
}

export const planRatings = { good: '性能良好', warn: '有优化空间', critical: '存在明显瓶颈' };

export function stepText(step: string): string {
  return step.replace(/^\s*\d+[.、)）．]\s*/, '');
}

/** Copy the same interpretation and SQL review notes that the panel shows. */
export function formatExplainAiAsMarkdown(
  report: AiExplainPlanResponseDto,
  sqlText: string,
): string {
  const ratingText = planRatings[report.rating];

  const lines: string[] = [
    `# SQL 执行计划 AI 解读（${ratingText}）`,
    '',
    `> 模型：${report.modelUsed} · Schema-Only（0 行真实数据）· 耗时 ${report.latencyMs}ms`,
    '',
    '## 总体结论',
    report.summary,
  ];

  if (report.executionFlow.length > 0) {
    lines.push('', '## 执行路径解读');
    report.executionFlow.forEach((step, i) => lines.push(`${i + 1}. ${stepText(step)}`));
  }

  if (report.findings.length > 0) {
    lines.push('', '## 关键发现');
    for (const f of report.findings) {
      lines.push(`- **[${f.severity.toUpperCase()}] ${f.title}**：${f.detail}`);
    }
  }

  if (report.suggestions.length > 0) {
    lines.push('', '## 优化建议');
    for (const s of report.suggestions) {
      lines.push(`### ${s.title}`, s.rationale);
      if (s.sql) {
        const guard = aiSqlGuardState(s.guardVerdict ?? undefined);
        lines.push('', `> ${[guard.label, ...(s.guardWarnings ?? [])].join(' · ')}`, '', '```sql', s.sql, '```');
      }
      lines.push('');
    }
  }

  if (report.rawMarkdown) {
    lines.push('', '## 详细解读', report.rawMarkdown);
  }

  if (sqlText.trim()) {
    lines.push('', '## 原始 SQL', '```sql', sqlText.trim(), '```');
  }

  return lines.join('\n').trim();
}

/**
 * Local browser-preview fallback when running without Tauri runtime.
 */
export function buildBrowserPreviewExplainInterpretation(
  plan: ParsedExplainPlan,
  sqlText: string,
): AiExplainPlanResponseDto {
  const started = performance.now();
  const rating =
    plan.metrics.health === 'critical'
      ? 'critical'
      : plan.metrics.health === 'warn'
        ? 'warn'
        : 'good';

  const executionFlow = plan.nodes.slice(0, 6).map((node, idx) => {
    const parts = [
      `${idx + 1}. ${node.title}（${node.badgeLabel}）`,
      node.indexName ? `命中索引 ${node.indexName}` : null,
      node.rowsEstimate ? `预估扫描 ${node.rowsEstimate} 行` : null,
    ].filter(Boolean);
    return parts.join('，');
  });

  const findings = plan.insights.map((ins) => ({
    severity:
      ins.severity === 'danger' ? 'high' : ins.severity === 'warn' ? 'medium' : 'ok',
    title: ins.title,
    detail: ins.detail,
  }));

  const suggestions: AiExplainPlanResponseDto['suggestions'] = [];
  if (plan.metrics.hasFilesort) {
    suggestions.push({
      title: '使用联合索引覆盖过滤与排序列',
      rationale:
        '将 WHERE 等值过滤列置于联合索引前导列，ORDER BY 排序列置于后续列，可避免 Using filesort 带来的额外排序开销。',
      sql: null,
      guardVerdict: null,
      guardWarnings: [],
    });
  }
  if (plan.metrics.hasFullScan) {
    suggestions.push({
      title: '为高频过滤条件补充索引',
      rationale: '当前存在全表扫描节点，建议针对 WHERE / JOIN 关联列建立合适的二级索引。',
      sql: null,
      guardVerdict: null,
      guardWarnings: [],
    });
  }
  if (suggestions.length === 0) {
    suggestions.push({
      title: '当前执行路径健康',
      rationale: '未发现全表扫描或额外排序瓶颈，数据量增长后可结合慢日志持续观察。',
      sql: null,
      guardVerdict: null,
      guardWarnings: [],
    });
  }

  const summary =
    rating === 'critical'
      ? '执行计划存在明显全表扫描瓶颈，建议优先补充索引以降低扫描成本。'
      : rating === 'warn'
        ? '查询已利用索引定位数据，但存在额外排序或临时表开销，仍有进一步优化空间。'
        : '当前执行计划整体表现良好，索引命中合理，未见明显性能风险。';

  return {
    rating,
    summary,
    executionFlow,
    findings,
    suggestions,
    rawMarkdown: null,
    promptAudit: {
      provider: 'localOffline',
      endpointHost: 'local-preview',
      schemaOnly: true,
      includedTables: extractPlanTableNames(plan),
      totalColumns: 0,
      redactedUserInput: false,
      promptPreview: `SQL:\n${sqlText.trim()}\n\n${plan.summary}`,
    },
    providerUsed: 'localOffline',
    modelUsed: '本地预览引擎',
    latencyMs: Math.max(1, Math.round(performance.now() - started)),
  };
}
