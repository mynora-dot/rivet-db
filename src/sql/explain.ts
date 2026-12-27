import type { ValueEnvelopeV2 } from '../ipc/query_v1';
import type { SqlEngineKind } from './completion';

export type ExplainSeverity = 'good' | 'warn' | 'critical';

export interface ExplainInsight {
  id: string;
  severity: 'ok' | 'warn' | 'danger';
  title: string;
  detail: string;
}

export interface ExplainNode {
  id: string;
  depth: number;
  title: string;
  detail: string;
  operation?: string;
  relation?: string;
  alias?: string;
  accessType?: string;
  indexName?: string;
  possibleKeys?: string[];
  usedKeyParts?: string[];
  keyLength?: string;
  cost?: string;
  costNumeric?: number;
  costPercent?: number;
  rowsEstimate?: string;
  rowsNumeric?: number;
  filteredPercent?: number;
  dataReadPerJoin?: string;
  condition?: string;
  usedColumns?: string[];
  extraFlags?: string[];
  metrics?: Array<{ label: string; value: string }>;
  badge: 'index' | 'scan' | 'sort' | 'info';
  badgeLabel: string;
}

export interface ExplainSummaryMetrics {
  health: ExplainSeverity;
  totalCost?: number;
  totalRowsEstimate?: number;
  nodeCount: number;
  hasFullScan: boolean;
  hasFilesort: boolean;
  hasTempTable: boolean;
  hasCoveringIndex: boolean;
}

export interface ParsedExplainPlan {
  engine: SqlEngineKind;
  summary: string;
  nodes: ExplainNode[];
  gridColumns: string[];
  gridRows: Array<Array<string | null>>;
  rawText: string;
  metrics: ExplainSummaryMetrics;
  insights: ExplainInsight[];
}

/**
 * Builds a strictly read-only native EXPLAIN statement for the given engine.
 * Intentionally NEVER emits `EXPLAIN ANALYZE` so Rust `DefaultSqlGuard` ReadOnly mode permits it.
 */
export function buildReadOnlyExplainSql(engine: SqlEngineKind, rawSql: string): string {
  const cleaned = rawSql.trim().replace(/;+\s*$/, '');
  if (!cleaned) return '';
  if (/^\s*EXPLAIN\b/i.test(cleaned)) return cleaned;
  if (engine === 'postgres') return `EXPLAIN (FORMAT JSON, COSTS TRUE) ${cleaned}`;
  if (engine === 'mysql') return `EXPLAIN FORMAT=JSON ${cleaned}`;
  return `EXPLAIN QUERY PLAN ${cleaned}`;
}

function cellText(cell: ValueEnvelopeV2 | undefined): string {
  if (!cell || cell.kind === 'null') return '';
  if (cell.kind === 'blob') return `0x${cell.previewHex}`;
  return cell.text;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const arr = value.map((v) => String(v)).filter(Boolean);
  return arr.length > 0 ? arr : undefined;
}

function walkPgPlanNode(node: Record<string, unknown>, depth: number, out: ExplainNode[]) {
  const nodeType = String(node['Node Type'] ?? 'Plan Node');
  const relation = typeof node['Relation Name'] === 'string' ? node['Relation Name'] : undefined;
  const alias = typeof node['Alias'] === 'string' ? node['Alias'] : undefined;
  const indexName = typeof node['Index Name'] === 'string' ? node['Index Name'] : undefined;
  const joinType = typeof node['Join Type'] === 'string' ? node['Join Type'] : undefined;
  const startup = toFiniteNumber(node['Startup Cost']);
  const total = toFiniteNumber(node['Total Cost']);
  const rows = toFiniteNumber(node['Plan Rows']);
  const width = toFiniteNumber(node['Plan Width']);
  const filter = typeof node['Filter'] === 'string' ? node['Filter'] : undefined;
  const idxCond = typeof node['Index Cond'] === 'string' ? node['Index Cond'] : undefined;
  const hashCond = typeof node['Hash Cond'] === 'string' ? node['Hash Cond'] : undefined;
  const mergeCond = typeof node['Merge Cond'] === 'string' ? node['Merge Cond'] : undefined;
  const sortKey = toStringArray(node['Sort Key']);
  const groupKey = toStringArray(node['Group Key']);
  const outputCols = toStringArray(node['Output']);
  const parallelAware = node['Parallel Aware'] === true;

  const isIndexOnly = /index only scan/i.test(nodeType);
  const isIndex = /index/i.test(nodeType);
  const isFullScan = /seq scan/i.test(nodeType);
  const isSort = /sort|hash|aggregate|materialize/i.test(nodeType);

  const extraFlags: string[] = [];
  if (isIndexOnly) extraFlags.push('覆盖索引 (Index Only)');
  if (parallelAware) extraFlags.push('并行执行');
  if (joinType) extraFlags.push(`${joinType} Join`);
  if (sortKey) extraFlags.push(`Sort: ${sortKey.join(', ')}`);
  if (groupKey) extraFlags.push(`Group: ${groupKey.join(', ')}`);

  const condition = [idxCond, hashCond, mergeCond, filter].filter(Boolean).join(' AND ') || undefined;

  const detailParts: string[] = [];
  if (relation) detailParts.push(`relation=${relation}${alias && alias !== relation ? ` (${alias})` : ''}`);
  if (indexName) detailParts.push(`index=${indexName}`);
  if (idxCond) detailParts.push(`index_cond=${idxCond}`);
  if (hashCond) detailParts.push(`hash_cond=${hashCond}`);
  if (filter) detailParts.push(`filter=${filter}`);
  if (sortKey) detailParts.push(`sort_key=${sortKey.join(', ')}`);

  const metrics: Array<{ label: string; value: string }> = [];
  if (startup != null) metrics.push({ label: '启动成本 (Startup)', value: startup.toFixed(2) });
  if (total != null) metrics.push({ label: '总成本 (Total)', value: total.toFixed(2) });
  if (rows != null) metrics.push({ label: '预估行数 (Plan Rows)', value: rows.toLocaleString() });
  if (width != null) metrics.push({ label: '平均行宽 (Width)', value: `${width} B` });

  out.push({
    id: `pg-${out.length}`,
    depth,
    title: relation ? `${nodeType} on ${relation}` : nodeType,
    detail: detailParts.join(' · ') || nodeType,
    operation: nodeType,
    relation,
    alias,
    accessType: nodeType,
    indexName,
    cost: startup != null && total != null ? `${startup.toFixed(2)}..${total.toFixed(2)}` : undefined,
    costNumeric: total,
    rowsEstimate: rows != null ? String(rows) : undefined,
    rowsNumeric: rows,
    condition,
    usedColumns: outputCols,
    extraFlags: extraFlags.length > 0 ? extraFlags : undefined,
    metrics: metrics.length > 0 ? metrics : undefined,
    badge: isIndex ? 'index' : isFullScan ? 'scan' : isSort ? 'sort' : 'info',
    badgeLabel: isIndexOnly
      ? 'INDEX ONLY'
      : isIndex
        ? 'INDEX SCAN'
        : isFullScan
          ? 'SEQ SCAN'
          : isSort
            ? nodeType.toUpperCase()
            : 'PLAN',
  });

  if (Array.isArray(node['Plans'])) {
    for (const child of node['Plans']) {
      if (child && typeof child === 'object') {
        walkPgPlanNode(child as Record<string, unknown>, depth + 1, out);
      }
    }
  }
}

function walkMysqlPlanObject(
  obj: unknown,
  depth: number,
  out: ExplainNode[],
  context?: { queryCost?: number },
) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) walkMysqlPlanObject(item, depth, out, context);
    return;
  }
  const rec = obj as Record<string, unknown>;

  // Capture query_block root cost if present
  if (rec['query_block'] && typeof rec['query_block'] === 'object') {
    const qb = rec['query_block'] as Record<string, unknown>;
    const qbCostInfo = qb['cost_info'] as Record<string, unknown> | undefined;
    const queryCost = toFiniteNumber(qbCostInfo?.['query_cost']);
    walkMysqlPlanObject(qb, depth, out, { queryCost });
    return;
  }

  // Emit explicit MySQL ordering_operation node (Filesort / Temp table)
  if (rec['ordering_operation'] && typeof rec['ordering_operation'] === 'object') {
    const op = rec['ordering_operation'] as Record<string, unknown>;
    const usingFilesort = op['using_filesort'] === true;
    const usingTemp = op['using_temporary_table'] === true;
    const opCostInfo = op['cost_info'] as Record<string, unknown> | undefined;
    const sortCost = toFiniteNumber(opCostInfo?.['sort_cost']);
    const flags: string[] = [];
    if (usingTemp) flags.push('Using temporary');
    if (usingFilesort) flags.push('Using filesort');
    const metrics: Array<{ label: string; value: string }> = [];
    if (sortCost != null) metrics.push({ label: '排序成本 (Sort Cost)', value: sortCost.toFixed(2) });
    if (context?.queryCost != null) {
      metrics.push({ label: '查询总成本 (Query Cost)', value: context.queryCost.toFixed(2) });
    }

    out.push({
      id: `my-order-${out.length}`,
      depth,
      title: usingTemp
        ? 'ORDER BY · 临时表 + 文件排序'
        : usingFilesort
          ? 'ORDER BY · 文件排序 (Filesort)'
          : 'ORDER BY 排序算子',
      detail: flags.length > 0 ? flags.join(' · ') : '按索引顺序直接输出，无需额外文件排序',
      operation: 'ordering_operation',
      accessType: usingFilesort ? 'filesort' : 'order',
      cost: sortCost != null ? sortCost.toFixed(2) : undefined,
      costNumeric: sortCost,
      extraFlags: flags.length > 0 ? flags : ['索引有序'],
      metrics: metrics.length > 0 ? metrics : undefined,
      badge: usingFilesort || usingTemp ? 'sort' : 'info',
      badgeLabel: usingTemp
        ? 'TEMP + FILESORT'
        : usingFilesort
          ? 'FILESORT'
          : 'ORDER',
    });

    walkMysqlPlanObject(op, depth + 1, out, context);
    return;
  }

  // Emit explicit MySQL grouping_operation node
  if (rec['grouping_operation'] && typeof rec['grouping_operation'] === 'object') {
    const op = rec['grouping_operation'] as Record<string, unknown>;
    const usingFilesort = op['using_filesort'] === true;
    const usingTemp = op['using_temporary_table'] === true;
    const flags: string[] = [];
    if (usingTemp) flags.push('Using temporary');
    if (usingFilesort) flags.push('Using filesort');

    out.push({
      id: `my-group-${out.length}`,
      depth,
      title: usingTemp ? 'GROUP BY · 临时表分组' : 'GROUP BY 分组算子',
      detail: flags.length > 0 ? flags.join(' · ') : '流式/索引分组聚合',
      operation: 'grouping_operation',
      accessType: usingTemp ? 'temporary' : 'group',
      extraFlags: flags.length > 0 ? flags : undefined,
      badge: usingTemp || usingFilesort ? 'sort' : 'info',
      badgeLabel: usingTemp ? 'TEMP TABLE' : usingFilesort ? 'GROUP FILESORT' : 'GROUP BY',
    });

    walkMysqlPlanObject(op, depth + 1, out, context);
    return;
  }

  // Emit explicit MySQL duplicates_removal node (DISTINCT)
  if (rec['duplicates_removal'] && typeof rec['duplicates_removal'] === 'object') {
    const op = rec['duplicates_removal'] as Record<string, unknown>;
    const usingTemp = op['using_temporary_table'] === true;
    const usingFilesort = op['using_filesort'] === true;
    const flags: string[] = [];
    if (usingTemp) flags.push('Using temporary');
    if (usingFilesort) flags.push('Using filesort');

    out.push({
      id: `my-dedup-${out.length}`,
      depth,
      title: 'DISTINCT 去重算子',
      detail: flags.length > 0 ? flags.join(' · ') : '去重扫描',
      operation: 'duplicates_removal',
      extraFlags: flags.length > 0 ? flags : undefined,
      badge: usingTemp || usingFilesort ? 'sort' : 'info',
      badgeLabel: usingTemp ? 'DISTINCT TEMP' : 'DISTINCT',
    });

    walkMysqlPlanObject(op, depth + 1, out, context);
    return;
  }

  // Emit Nested Loop Join container when joining multiple tables
  if (Array.isArray(rec['nested_loop'])) {
    const loopItems = rec['nested_loop'];
    if (loopItems.length > 1) {
      out.push({
        id: `my-nl-${out.length}`,
        depth,
        title: `Nested Loop Join (${loopItems.length} 表关联)`,
        detail: `按顺序执行 ${loopItems.length} 层嵌套循环连接`,
        operation: 'nested_loop',
        badge: 'info',
        badgeLabel: 'NESTED LOOP',
      });
      for (const item of loopItems) {
        walkMysqlPlanObject(item, depth + 1, out, context);
      }
      return;
    }
    for (const item of loopItems) {
      walkMysqlPlanObject(item, depth, out, context);
    }
    return;
  }

  // Table access node
  if (typeof rec['table_name'] === 'string') {
    const tableName = rec['table_name'];
    const accessType = String(rec['access_type'] ?? 'UNKNOWN');
    const accessUpper = accessType.toUpperCase();
    const key = typeof rec['key'] === 'string' ? rec['key'] : undefined;
    const keyLength = rec['key_length'] != null ? String(rec['key_length']) : undefined;
    const possibleKeys = toStringArray(rec['possible_keys']);
    const usedKeyParts = toStringArray(rec['used_key_parts']);
    const usedColumns = toStringArray(rec['used_columns']);
    const refCols = toStringArray(rec['ref']);
    const rowsExamined = toFiniteNumber(rec['rows_examined_per_scan']);
    const rowsProduced = toFiniteNumber(rec['rows_produced_per_join']);
    const filtered = toFiniteNumber(rec['filtered']);
    const attachedCond =
      typeof rec['attached_condition'] === 'string' ? rec['attached_condition'] : undefined;
    const usingIndex = rec['using_index'] === true;
    const usingIcp = rec['using_index_condition'] === true;
    const usingJoinBuf =
      typeof rec['using_join_buffer'] === 'string' ? rec['using_join_buffer'] : undefined;

    const costInfo = rec['cost_info'] as Record<string, unknown> | undefined;
    const readCost = toFiniteNumber(costInfo?.['read_cost']);
    const evalCost = toFiniteNumber(costInfo?.['eval_cost']);
    const prefixCost = toFiniteNumber(costInfo?.['prefix_cost']);
    const dataRead =
      typeof costInfo?.['data_read_per_join'] === 'string'
        ? costInfo['data_read_per_join']
        : undefined;

    const isFullScan = accessUpper === 'ALL';
    const isFullIndexScan = accessUpper === 'INDEX';
    const isIndex = ['CONST', 'SYSTEM', 'EQ_REF', 'REF', 'REF_OR_NULL', 'RANGE', 'INDEX', 'FULLTEXT', 'INDEX_MERGE'].includes(
      accessUpper,
    );

    const extraFlags: string[] = [];
    if (usingIndex) extraFlags.push('覆盖索引 (Using index)');
    if (usingIcp) extraFlags.push('索引下推 (ICP)');
    if (usingJoinBuf) extraFlags.push(`Join Buffer (${usingJoinBuf})`);
    if (isFullScan) extraFlags.push('全表扫描');
    if (isFullIndexScan && !usingIndex) extraFlags.push('全索引扫描');
    if (filtered != null && filtered < 25) extraFlags.push(`低过滤率 ${filtered.toFixed(1)}%`);

    const detailParts = [`access_type=${accessType}`];
    if (key) detailParts.push(`key=${key}`);
    if (usedKeyParts && usedKeyParts.length > 0) {
      detailParts.push(`parts=(${usedKeyParts.join(', ')})`);
    }
    if (filtered != null) detailParts.push(`filtered=${filtered.toFixed(0)}%`);
    if (attachedCond) detailParts.push(`cond=${attachedCond}`);

    const metrics: Array<{ label: string; value: string }> = [];
    if (readCost != null) metrics.push({ label: 'I/O 读取成本 (Read Cost)', value: readCost.toFixed(2) });
    if (evalCost != null) metrics.push({ label: 'CPU 评估成本 (Eval Cost)', value: evalCost.toFixed(2) });
    if (prefixCost != null) metrics.push({ label: '累计成本 (Prefix Cost)', value: prefixCost.toFixed(2) });
    if (rowsExamined != null) {
      metrics.push({ label: '预估扫描行数', value: rowsExamined.toLocaleString() });
    }
    if (rowsProduced != null) {
      metrics.push({ label: '预估产出行数', value: rowsProduced.toLocaleString() });
    }
    if (filtered != null) metrics.push({ label: '过滤效率 (Filtered)', value: `${filtered.toFixed(2)}%` });
    if (keyLength) metrics.push({ label: '索引键长度 (key_length)', value: `${keyLength} B` });
    if (refCols) metrics.push({ label: '引用列/常量 (ref)', value: refCols.join(', ') });
    if (dataRead) metrics.push({ label: '每轮读取数据量', value: dataRead });

    const effectiveCost = prefixCost ?? readCost;

    out.push({
      id: `my-${out.length}`,
      depth,
      title: `Table ${tableName} (${accessType})`,
      detail: detailParts.join(' · '),
      operation: 'table_access',
      relation: tableName,
      accessType,
      indexName: key,
      possibleKeys,
      usedKeyParts,
      keyLength,
      cost: readCost != null ? readCost.toFixed(2) : prefixCost != null ? prefixCost.toFixed(2) : undefined,
      costNumeric: effectiveCost,
      rowsEstimate: rowsExamined != null ? String(rowsExamined) : undefined,
      rowsNumeric: rowsExamined,
      filteredPercent: filtered,
      dataReadPerJoin: dataRead,
      condition: attachedCond,
      usedColumns,
      extraFlags: extraFlags.length > 0 ? extraFlags : undefined,
      metrics: metrics.length > 0 ? metrics : undefined,
      badge: isFullScan ? 'scan' : isIndex ? 'index' : 'info',
      badgeLabel: isFullScan
        ? 'FULL TABLE SCAN'
        : usingIndex
          ? `COVERING INDEX (${accessUpper})`
          : isIndex
            ? `INDEX (${accessUpper})`
            : accessUpper,
    });
  }

  for (const [k, v] of Object.entries(rec)) {
    if (
      k === 'table_name' ||
      k === 'cost_info' ||
      k === 'used_columns' ||
      k === 'possible_keys' ||
      k === 'used_key_parts' ||
      k === 'ref' ||
      k === 'ordering_operation' ||
      k === 'grouping_operation' ||
      k === 'duplicates_removal' ||
      k === 'nested_loop'
    ) {
      continue;
    }
    if (v && typeof v === 'object') {
      const nextDepth = ['table', 'materialized_from_subquery', 'attached_subqueries'].includes(k)
        ? depth
        : depth + 1;
      walkMysqlPlanObject(v, nextDepth, out, context);
    }
  }
}

const MYSQL_GRID_COLUMNS = [
  'id',
  'select_type',
  'table',
  'partitions',
  'type',
  'possible_keys',
  'key',
  'key_len',
  'ref',
  'rows',
  'filtered',
  'Extra',
];

interface MysqlWalkContext {
  queryCost?: number;
  selectId: number;
  selectType: string;
  pendingExtras: string[];
  gridRows: Array<Array<string | null>>;
}

function collectMysqlGridRows(obj: unknown, ctx: MysqlWalkContext) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) collectMysqlGridRows(item, ctx);
    return;
  }
  const rec = obj as Record<string, unknown>;

  if (rec['query_block'] && typeof rec['query_block'] === 'object') {
    const qb = rec['query_block'] as Record<string, unknown>;
    const sid = toFiniteNumber(qb['select_id']) ?? ctx.selectId;
    const hasSubquery =
      Boolean(qb['attached_subqueries']) ||
      Boolean(qb['materialized_from_subquery']) ||
      Boolean(qb['union_result']);
    const selectType =
      ctx.selectId === 1 && sid === 1
        ? hasSubquery
          ? 'PRIMARY'
          : 'SIMPLE'
        : ctx.selectType;
    collectMysqlGridRows(qb, {
      ...ctx,
      selectId: sid,
      selectType,
    });
    return;
  }

  if (rec['ordering_operation'] && typeof rec['ordering_operation'] === 'object') {
    const op = rec['ordering_operation'] as Record<string, unknown>;
    const extras = [...ctx.pendingExtras];
    if (op['using_temporary_table'] === true && !extras.includes('Using temporary')) {
      extras.push('Using temporary');
    }
    if (op['using_filesort'] === true && !extras.includes('Using filesort')) {
      extras.push('Using filesort');
    }
    collectMysqlGridRows(op, { ...ctx, pendingExtras: extras });
    return;
  }

  if (rec['grouping_operation'] && typeof rec['grouping_operation'] === 'object') {
    const op = rec['grouping_operation'] as Record<string, unknown>;
    const extras = [...ctx.pendingExtras];
    if (op['using_temporary_table'] === true && !extras.includes('Using temporary')) {
      extras.push('Using temporary');
    }
    if (op['using_filesort'] === true && !extras.includes('Using filesort')) {
      extras.push('Using filesort');
    }
    collectMysqlGridRows(op, { ...ctx, pendingExtras: extras });
    return;
  }

  if (rec['duplicates_removal'] && typeof rec['duplicates_removal'] === 'object') {
    const op = rec['duplicates_removal'] as Record<string, unknown>;
    const extras = [...ctx.pendingExtras];
    if (op['using_temporary_table'] === true && !extras.includes('Using temporary')) {
      extras.push('Using temporary');
    }
    if (op['using_filesort'] === true && !extras.includes('Using filesort')) {
      extras.push('Using filesort');
    }
    collectMysqlGridRows(op, { ...ctx, pendingExtras: extras });
    return;
  }

  if (Array.isArray(rec['nested_loop'])) {
    const items = rec['nested_loop'];
    items.forEach((item, idx) => {
      // MySQL displays query-block level Using temporary / Using filesort on the driving (first) table row
      collectMysqlGridRows(item, {
        ...ctx,
        pendingExtras: idx === 0 ? ctx.pendingExtras : [],
      });
    });
    return;
  }

  if (typeof rec['table_name'] === 'string') {
    const tableName = rec['table_name'];
    const partitions = toStringArray(rec['partitions'])?.join(',') ?? null;
    const accessType = typeof rec['access_type'] === 'string' ? rec['access_type'] : null;
    const possibleKeys = toStringArray(rec['possible_keys'])?.join(',') ?? null;
    const key = typeof rec['key'] === 'string' ? rec['key'] : null;
    const keyLen = rec['key_length'] != null ? String(rec['key_length']) : null;
    const refVal = toStringArray(rec['ref'])?.join(',') ?? null;
    const rowsNum = toFiniteNumber(rec['rows_examined_per_scan']);
    const rowsStr = rowsNum != null ? String(rowsNum) : null;
    const filteredNum = toFiniteNumber(rec['filtered']);
    const filteredStr = filteredNum != null ? filteredNum.toFixed(2) : null;

    const extras: string[] = [];
    if (rec['using_index_condition'] === true) extras.push('Using index condition');
    if (typeof rec['attached_condition'] === 'string' && rec['attached_condition'].trim()) {
      extras.push('Using where');
    }
    if (rec['using_index'] === true) extras.push('Using index');
    if (rec['using_MRR'] === true) extras.push('Using MRR');
    if (typeof rec['using_join_buffer'] === 'string') {
      extras.push(`Using join buffer (${rec['using_join_buffer']})`);
    }
    if (rec['distinct'] === true) extras.push('Distinct');
    for (const pe of ctx.pendingExtras) {
      if (!extras.includes(pe)) extras.push(pe);
    }
    if (typeof rec['message'] === 'string' && rec['message'].trim()) {
      extras.push(rec['message'].trim());
    }

    ctx.gridRows.push([
      String(ctx.selectId),
      ctx.selectType,
      tableName,
      partitions,
      accessType,
      possibleKeys,
      key,
      keyLen,
      refVal,
      rowsStr,
      filteredStr,
      extras.length > 0 ? extras.join('; ') : null,
    ]);
  }

  for (const [k, v] of Object.entries(rec)) {
    if (
      k === 'table_name' ||
      k === 'cost_info' ||
      k === 'used_columns' ||
      k === 'possible_keys' ||
      k === 'used_key_parts' ||
      k === 'ref' ||
      k === 'partitions' ||
      k === 'ordering_operation' ||
      k === 'grouping_operation' ||
      k === 'duplicates_removal' ||
      k === 'nested_loop'
    ) {
      continue;
    }
    if (v && typeof v === 'object') {
      const nextSelectType =
        k === 'materialized_from_subquery'
          ? 'DERIVED'
          : k === 'attached_subqueries'
            ? 'SUBQUERY'
            : k === 'union_result'
              ? 'UNION RESULT'
              : ctx.selectType;
      collectMysqlGridRows(v, {
        ...ctx,
        selectType: nextSelectType,
        pendingExtras: k === 'table' ? ctx.pendingExtras : [],
      });
    }
  }
}

function finalizePlanAnalysis(
  engine: SqlEngineKind,
  summary: string,
  nodes: ExplainNode[],
  gridColumns: string[],
  gridRows: Array<Array<string | null>>,
  rawText: string,
  rootTotalCost?: number,
): ParsedExplainPlan {
  const maxNodeCost = nodes.reduce((acc, n) => Math.max(acc, n.costNumeric ?? 0), 0);
  const totalCost = rootTotalCost ?? (maxNodeCost > 0 ? maxNodeCost : undefined);

  if (totalCost && totalCost > 0) {
    for (const node of nodes) {
      if (node.costNumeric != null) {
        node.costPercent = Math.min(100, Math.max(2, Math.round((node.costNumeric / totalCost) * 100)));
      }
    }
  }

  const totalRowsEstimate = nodes.reduce((sum, n) => sum + (n.rowsNumeric ?? 0), 0);
  const hasFullScan = nodes.some((n) => n.badge === 'scan');
  const hasFilesort = nodes.some(
    (n) =>
      /filesort|temp b-tree.*order|sort/i.test(n.badgeLabel) ||
      (n.extraFlags ?? []).some((f) => /filesort/i.test(f)),
  );
  const hasTempTable = nodes.some(
    (n) =>
      /temp/i.test(n.badgeLabel) ||
      (n.extraFlags ?? []).some((f) => /temporary|temp b-tree/i.test(f)),
  );
  const hasCoveringIndex = nodes.some(
    (n) =>
      /covering|index only/i.test(n.badgeLabel) ||
      (n.extraFlags ?? []).some((f) => /覆盖索引|index only/i.test(f)),
  );

  const insights: ExplainInsight[] = [];

  for (const node of nodes) {
    if (node.badge === 'scan') {
      insights.push({
        id: `ins-scan-${node.id}`,
        severity: 'danger',
        title: `全表扫描：${node.relation ?? node.title}`,
        detail: `未命中有效索引${node.rowsNumeric != null ? `（预估扫描 ${node.rowsNumeric.toLocaleString()} 行）` : ''}，建议为 WHERE / JOIN 条件列建立合适索引。`,
      });
    }
  }

  if (hasFilesort) {
    const indexedTable = nodes.find((n) => n.indexName && n.relation);
    insights.push({
      id: 'ins-filesort',
      severity: 'warn',
      title: '检测到额外排序开销（Filesort / Sort）',
      detail: indexedTable
        ? `表 ${indexedTable.relation} 命中了索引 ${indexedTable.indexName}，但未能避免 ORDER BY 排序；可考虑建立「过滤列 + 排序列」联合索引消除 Filesort。`
        : '查询未能直接利用索引顺序输出，需额外执行内存或磁盘排序；大数据量时建议优化索引顺序。',
    });
  }

  if (hasTempTable) {
    insights.push({
      id: 'ins-temp',
      severity: 'warn',
      title: '检测到临时表（Using temporary）',
      detail: 'GROUP BY / DISTINCT / 子查询触发了临时表物化，建议核查分组列与索引前缀是否一致。',
    });
  }

  const lowFilterNode = nodes.find(
    (n) => n.filteredPercent != null && n.filteredPercent < 25 && (n.rowsNumeric ?? 0) >= 50,
  );
  if (lowFilterNode) {
    insights.push({
      id: `ins-filter-${lowFilterNode.id}`,
      severity: 'warn',
      title: `低过滤效率：${lowFilterNode.relation ?? lowFilterNode.title}（filtered=${lowFilterNode.filteredPercent?.toFixed(1)}%）`,
      detail: '扫描了大量行但仅保留少量结果，建议将高区分度过滤条件纳入联合索引。',
    });
  }

  if (hasCoveringIndex) {
    insights.push({
      id: 'ins-covering',
      severity: 'ok',
      title: '命中覆盖索引（Covering Index）',
      detail: '直接从索引完成查询，无需回表读取完整数据行，I/O 效率极佳。',
    });
  }

  if (insights.length === 0 && nodes.length > 0) {
    insights.push({
      id: 'ins-healthy',
      severity: 'ok',
      title: '执行计划结构健康',
      detail: '未检测到全表扫描、文件排序或临时表物化等常见性能瓶颈。',
    });
  }

  const health: ExplainSeverity = hasFullScan
    ? 'critical'
    : hasFilesort || hasTempTable || Boolean(lowFilterNode)
      ? 'warn'
      : 'good';

  return {
    engine,
    summary,
    nodes,
    gridColumns,
    gridRows,
    rawText,
    metrics: {
      health,
      totalCost,
      totalRowsEstimate: totalRowsEstimate > 0 ? totalRowsEstimate : undefined,
      nodeCount: nodes.length,
      hasFullScan,
      hasFilesort,
      hasTempTable,
      hasCoveringIndex,
    },
    insights,
  };
}

export function parseNativeExplainResult(
  engine: SqlEngineKind,
  columns: string[],
  rows: ValueEnvelopeV2[][],
): ParsedExplainPlan {
  if (rows.length === 0) {
    return {
      engine,
      summary: '暂无执行计划输出',
      nodes: [],
      gridColumns: [],
      gridRows: [],
      rawText: '',
      metrics: {
        health: 'good',
        nodeCount: 0,
        hasFullScan: false,
        hasFilesort: false,
        hasTempTable: false,
        hasCoveringIndex: false,
      },
      insights: [],
    };
  }

  const rawText = rows.map((r) => r.map((c) => cellText(c)).join(' | ')).join('\n');

  // 1. Try JSON explain payload (PostgreSQL EXPLAIN (FORMAT JSON) / MySQL EXPLAIN FORMAT=JSON)
  const firstText = cellText(rows[0]?.[0]).trim();
  if (firstText.startsWith('[') || firstText.startsWith('{')) {
    try {
      const parsed = JSON.parse(firstText) as unknown;
      const nodes: ExplainNode[] = [];
      if (
        Array.isArray(parsed) &&
        parsed[0] &&
        typeof parsed[0] === 'object' &&
        'Plan' in (parsed[0] as Record<string, unknown>)
      ) {
        const rootPlan = (parsed[0] as Record<string, unknown>)['Plan'] as Record<string, unknown>;
        walkPgPlanNode(rootPlan, 0, nodes);
        const rootCost = toFiniteNumber(rootPlan['Total Cost']);
        const pgGridCols = [
          'id',
          'node_type',
          'relation',
          'alias',
          'index_name',
          'cost',
          'rows',
          'extra',
        ];
        const pgGridRows = nodes.map((n, idx) => [
          String(idx + 1),
          n.operation ?? n.title,
          n.relation ?? null,
          n.alias ?? null,
          n.indexName ?? null,
          n.cost ?? null,
          n.rowsEstimate ?? null,
          [...(n.extraFlags ?? []), n.condition].filter(Boolean).join('; ') || null,
        ]);
        return finalizePlanAnalysis(
          'postgres',
          `PostgreSQL JSON Plan · ${nodes.length} 个算子节点`,
          nodes,
          pgGridCols,
          pgGridRows,
          JSON.stringify(parsed, null, 2),
          rootCost,
        );
      }
      if (parsed && typeof parsed === 'object' && 'query_block' in (parsed as Record<string, unknown>)) {
        const qb = (parsed as Record<string, unknown>)['query_block'] as Record<string, unknown>;
        const qbCost = toFiniteNumber(
          (qb['cost_info'] as Record<string, unknown> | undefined)?.['query_cost'],
        );
        walkMysqlPlanObject(parsed, 0, nodes);
        const gridRows: Array<Array<string | null>> = [];
        collectMysqlGridRows(parsed, {
          queryCost: qbCost,
          selectId: 1,
          selectType: 'SIMPLE',
          pendingExtras: [],
          gridRows,
        });
        return finalizePlanAnalysis(
          'mysql',
          `MySQL JSON Plan · ${nodes.length} 个执行节点`,
          nodes,
          MYSQL_GRID_COLUMNS,
          gridRows,
          JSON.stringify(parsed, null, 2),
          qbCost,
        );
      }
    } catch {
      // Fall through to tabular/text parser
    }
  }

  // 2. SQLite EXPLAIN QUERY PLAN (id, parent, notused, detail)
  const detailIdx = columns.findIndex((c) => c.toLowerCase() === 'detail');
  if (detailIdx >= 0) {
    const idIdx = columns.findIndex((c) => c.toLowerCase() === 'id');
    const parentIdx = columns.findIndex((c) => c.toLowerCase() === 'parent');
    const depthById = new Map<string, number>();
    const nodes: ExplainNode[] = rows.map((r, i) => {
      const idVal = idIdx >= 0 ? cellText(r[idIdx]) : String(i + 1);
      const parentVal = parentIdx >= 0 ? cellText(r[parentIdx]) : '0';
      const depth =
        parentVal && parentVal !== '0' && depthById.has(parentVal)
          ? (depthById.get(parentVal) ?? 0) + 1
          : 0;
      depthById.set(idVal, depth);
      const detail = cellText(r[detailIdx]);
      const isCovering = /using\s+covering\s+index/i.test(detail);
      const usesIndex = isCovering || /using\s+index|search\b/i.test(detail);
      const isTempSort = /temp\s+b-tree/i.test(detail);
      const isFullScan = /\bscan\b/i.test(detail) && !usesIndex;
      const tblMatch = detail.match(/\b(?:SCAN|SEARCH)\s+([A-Za-z0-9_"`]+)/i);
      const idxMatch = detail.match(/INDEX\s+([A-Za-z0-9_"`]+)/i);
      const relation = tblMatch?.[1]?.replace(/["`]/g, '');
      const indexName = idxMatch?.[1]?.replace(/["`]/g, '');
      const flags: string[] = [];
      if (isCovering) flags.push('覆盖索引');
      if (isTempSort) flags.push('Temp B-Tree');
      if (isFullScan) flags.push('全表扫描');

      return {
        id: `sq-${i}`,
        depth,
        title: relation ? `${isFullScan ? 'SCAN' : 'SEARCH'} ${relation}` : `Step #${i + 1}`,
        detail,
        relation,
        indexName,
        accessType: isTempSort ? 'TEMP B-TREE' : isCovering ? 'COVERING INDEX' : usesIndex ? 'SEARCH' : isFullScan ? 'SCAN' : 'STEP',
        extraFlags: flags.length > 0 ? flags : undefined,
        badge: isTempSort ? 'sort' : usesIndex ? 'index' : isFullScan ? 'scan' : 'info',
        badgeLabel: isTempSort
          ? 'TEMP B-TREE'
          : isCovering
            ? 'COVERING INDEX'
            : usesIndex
              ? 'INDEX / SEARCH'
              : isFullScan
                ? 'FULL TABLE SCAN'
                : 'PLAN STEP',
      };
    });
    const sqGridCols = columns.length > 0 ? columns : ['id', 'parent', 'notused', 'detail'];
    const sqGridRows = rows.map((r) =>
      r.map((cell) => (!cell || cell.kind === 'null' ? null : cellText(cell))),
    );
    return finalizePlanAnalysis(
      'sqlite',
      `SQLite Query Plan · ${nodes.length} 个步骤`,
      nodes,
      sqGridCols,
      sqGridRows,
      rawText,
    );
  }

  // 3. MySQL tabular EXPLAIN or PostgreSQL text EXPLAIN fallback
  const nodes: ExplainNode[] = rows.map((r, i) => {
    const line = r.map((c, idx) => `${columns[idx] ?? `col${idx}`}=${cellText(c)}`).join(' · ');
    const usesIndex = /index|ref|range|const/i.test(line);
    const isFullScan = /seq scan|type=ALL/i.test(line);
    return {
      id: `txt-${i}`,
      depth: 0,
      title: `Step #${i + 1}`,
      detail: line,
      badge: isFullScan ? 'scan' : usesIndex ? 'index' : 'info',
      badgeLabel: isFullScan ? 'FULL SCAN' : usesIndex ? 'INDEX' : 'PLAN',
    };
  });
  const fallbackGridRows = rows.map((r) =>
    r.map((cell) => (!cell || cell.kind === 'null' ? null : cellText(cell))),
  );
  return finalizePlanAnalysis(
    engine,
    `${engine.toUpperCase()} Execution Plan · ${nodes.length} 行`,
    nodes,
    columns,
    fallbackGridRows,
    rawText,
  );
}
