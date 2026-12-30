import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ExplainAiReport } from './ExplainAiReport';
import type { ParsedExplainPlan } from './explain';
import {
  buildBrowserPreviewExplainInterpretation,
  buildExplainPlanTextForAi,
  extractPlanTableNames,
  formatExplainAiAsMarkdown,
} from './explainAi';

const SAMPLE_MYSQL_PLAN: ParsedExplainPlan = {
  engine: 'mysql',
  summary: '1 个执行节点 · 命中索引 fk_orders_user · Using filesort',
  nodes: [
    {
      id: 'node-1',
      depth: 0,
      title: 'o (orders)',
      detail: 'type=ref, key=fk_orders_user, rows=2, Extra=Using filesort',
      relation: 'orders',
      alias: 'o',
      accessType: 'ref',
      indexName: 'fk_orders_user',
      rowsEstimate: '2',
      badge: 'sort',
      badgeLabel: 'Filesort',
    },
  ],
  gridColumns: ['id', 'select_type', 'table', 'type', 'key', 'rows', 'Extra'],
  gridRows: [['1', 'SIMPLE', 'o', 'ref', 'fk_orders_user', '2', 'Using filesort']],
  rawText: '{"query_block":{"select_id":1,"ordering_operation":{"using_filesort":true}}}',
  metrics: {
    health: 'warn',
    totalCost: 0.7,
    totalRowsEstimate: 2,
    nodeCount: 1,
    hasFullScan: false,
    hasFilesort: true,
    hasTempTable: false,
    hasCoveringIndex: false,
  },
  insights: [
    {
      id: 'ins-1',
      severity: 'warn',
      title: '触发额外排序 (Using filesort)',
      detail: 'ORDER BY 无法直接利用索引顺序。',
    },
  ],
};

describe('Explain AI Interpretation helpers', () => {
  it('preserves evidence and Guard decisions in the panel and copied report', () => {
    const report = buildBrowserPreviewExplainInterpretation(SAMPLE_MYSQL_PLAN, 'SELECT 1');
    report.suggestions = [
      { title: '联合索引', rationale: '减少排序', sql: 'CREATE INDEX i ON orders (user_id, created_at);',
        guardVerdict: 'writeRequiresUnlock', guardWarnings: ['请检查已有索引'] },
      { title: '危险变更', rationale: '', sql: 'DROP TABLE orders;', guardVerdict: 'dangerousBlocked' },
      { title: '未经校验', rationale: '', sql: 'SELECT 1' },
    ];
    const html = renderToStaticMarkup(createElement(ExplainAiReport, {
      report, plan: SAMPLE_MYSQL_PLAN, refreshing: true, error: null,
      onRefresh: () => {}, onAppendSql: () => {},
    }));
    expect(html).toContain('fk_orders_user');
    expect(html).toContain('额外排序');
    expect(html).toContain('请检查已有索引');
    expect(html.match(/追加到编辑器/g)).toHaveLength(1);
    expect(html.match(/复制 SQL/g)).toHaveLength(3);
    const md = formatExplainAiAsMarkdown(report, '');
    expect(md).toContain('请检查已有索引');
    expect(md).toContain('已拦截');
    expect(md).not.toContain('1. 1.');
  });

  it('builds combined grid and raw EXPLAIN text and extracts unique table names', () => {
    const text = buildExplainPlanTextForAi(SAMPLE_MYSQL_PLAN);
    expect(text).toContain('EXPLAIN Grid:');
    expect(text).toContain('fk_orders_user');
    expect(text).toContain('Using filesort');
    expect(text).toContain('Raw EXPLAIN:');

    expect(extractPlanTableNames(SAMPLE_MYSQL_PLAN)).toEqual(['orders']);
  });

  it('produces browser-preview interpretation and formats clean Markdown report', () => {
    const sql = 'SELECT o.id FROM orders AS o WHERE o.user_id = 71 ORDER BY o.created_at DESC;';
    const report = buildBrowserPreviewExplainInterpretation(SAMPLE_MYSQL_PLAN, sql);

    expect(report.rating).toBe('warn');
    expect(report.promptAudit.schemaOnly).toBe(true);
    expect(report.promptAudit.includedTables).toEqual(['orders']);
    expect(report.suggestions.some((s) => s.title.includes('联合索引'))).toBe(true);

    const md = formatExplainAiAsMarkdown(report, sql);
    expect(md).toContain('# SQL 执行计划 AI 解读（有优化空间）');
    expect(md).toContain('Schema-Only（0 行真实数据）');
    expect(md).toContain('## 优化建议');
    expect(md).toContain('SELECT o.id FROM orders AS o');
  });
});
