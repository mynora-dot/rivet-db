import type { ValueEnvelopeV2 } from '../ipc/query_v1';
import type { SqlEngineKind } from './completion';

export interface ExplainNode {
  id: string;
  depth: number;
  title: string;
  detail: string;
  relation?: string;
  indexName?: string;
  cost?: string;
  rowsEstimate?: string;
  badge: 'index' | 'scan' | 'sort' | 'info';
  badgeLabel: string;
}

export interface ParsedExplainPlan {
  engine: SqlEngineKind;
  summary: string;
  nodes: ExplainNode[];
  rawText: string;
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

function walkPgPlanNode(node: Record<string, unknown>, depth: number, out: ExplainNode[]) {
  const nodeType = String(node['Node Type'] ?? 'Plan Node');
  const relation = typeof node['Relation Name'] === 'string' ? node['Relation Name'] : undefined;
  const indexName = typeof node['Index Name'] === 'string' ? node['Index Name'] : undefined;
  const startup = node['Startup Cost'];
  const total = node['Total Cost'];
  const rows = node['Plan Rows'];
  const filter = typeof node['Filter'] === 'string' ? node['Filter'] : undefined;
  const idxCond = typeof node['Index Cond'] === 'string' ? node['Index Cond'] : undefined;

  const isIndex = /index/i.test(nodeType);
  const isFullScan = /seq scan/i.test(nodeType);
  const isSort = /sort|hash|aggregate/i.test(nodeType);

  const detailParts: string[] = [];
  if (relation) detailParts.push(`relation=${relation}`);
  if (indexName) detailParts.push(`index=${indexName}`);
  if (idxCond) detailParts.push(`cond=${idxCond}`);
  if (filter) detailParts.push(`filter=${filter}`);

  out.push({
    id: `pg-${out.length}`,
    depth,
    title: relation ? `${nodeType} on ${relation}` : nodeType,
    detail: detailParts.join(' · ') || nodeType,
    relation,
    indexName,
    cost: startup != null && total != null ? `${startup}..${total}` : undefined,
    rowsEstimate: rows != null ? String(rows) : undefined,
    badge: isIndex ? 'index' : isFullScan ? 'scan' : isSort ? 'sort' : 'info',
    badgeLabel: isIndex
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

function walkMysqlPlanObject(obj: unknown, depth: number, out: ExplainNode[]) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) walkMysqlPlanObject(item, depth, out);
    return;
  }
  const rec = obj as Record<string, unknown>;
  if (typeof rec['table_name'] === 'string') {
    const tableName = rec['table_name'];
    const accessType = String(rec['access_type'] ?? 'UNKNOWN');
    const key = typeof rec['key'] === 'string' ? rec['key'] : undefined;
    const rowsExamined = rec['rows_examined_per_scan'];
    const costInfo = rec['cost_info'] as Record<string, unknown> | undefined;
    const readCost = costInfo?.['read_cost'];
    const isFullScan = accessType.toUpperCase() === 'ALL';
    const isIndex = ['CONST', 'EQ_REF', 'REF', 'RANGE', 'INDEX', 'FULLTEXT'].includes(
      accessType.toUpperCase(),
    );

    const detailParts = [`access_type=${accessType}`];
    if (key) detailParts.push(`key=${key}`);
    if (typeof rec['attached_condition'] === 'string') {
      detailParts.push(`cond=${rec['attached_condition']}`);
    }
    out.push({
      id: `my-${out.length}`,
      depth,
      title: `Table ${tableName} (${accessType})`,
      detail: detailParts.join(' · '),
      relation: tableName,
      indexName: key,
      cost: readCost != null ? String(readCost) : undefined,
      rowsEstimate: rowsExamined != null ? String(rowsExamined) : undefined,
      badge: isFullScan ? 'scan' : isIndex ? 'index' : 'info',
      badgeLabel: isFullScan ? 'FULL TABLE SCAN' : isIndex ? `INDEX (${accessType.toUpperCase()})` : accessType.toUpperCase(),
    });
  }

  for (const [k, v] of Object.entries(rec)) {
    if (k === 'table_name' || k === 'cost_info' || k === 'used_columns' || k === 'possible_keys') {
      continue;
    }
    if (v && typeof v === 'object') {
      const nextDepth = ['nested_loop', 'ordering_operation', 'grouping_operation', 'table'].includes(k)
        ? depth + 1
        : depth;
      walkMysqlPlanObject(v, nextDepth, out);
    }
  }
}

export function parseNativeExplainResult(
  engine: SqlEngineKind,
  columns: string[],
  rows: ValueEnvelopeV2[][],
): ParsedExplainPlan {
  if (rows.length === 0) {
    return { engine, summary: '暂无执行计划输出', nodes: [], rawText: '' };
  }

  const rawText = rows
    .map((r) => r.map((c) => cellText(c)).join(' | '))
    .join('\n');

  // 1. Try JSON explain payload (PostgreSQL EXPLAIN (FORMAT JSON) / MySQL EXPLAIN FORMAT=JSON)
  const firstText = cellText(rows[0]?.[0]).trim();
  if (firstText.startsWith('[') || firstText.startsWith('{')) {
    try {
      const parsed = JSON.parse(firstText) as unknown;
      const nodes: ExplainNode[] = [];
      if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === 'object' && 'Plan' in (parsed[0] as Record<string, unknown>)) {
        walkPgPlanNode((parsed[0] as Record<string, unknown>)['Plan'] as Record<string, unknown>, 0, nodes);
        return {
          engine: 'postgres',
          summary: `PostgreSQL JSON Plan · ${nodes.length} 个算子节点`,
          nodes,
          rawText: JSON.stringify(parsed, null, 2),
        };
      }
      if (parsed && typeof parsed === 'object' && 'query_block' in (parsed as Record<string, unknown>)) {
        walkMysqlPlanObject(parsed, 0, nodes);
        return {
          engine: 'mysql',
          summary: `MySQL JSON Plan · ${nodes.length} 个访问节点`,
          nodes,
          rawText: JSON.stringify(parsed, null, 2),
        };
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
      const depth = parentVal && parentVal !== '0' && depthById.has(parentVal)
        ? (depthById.get(parentVal) ?? 0) + 1
        : 0;
      depthById.set(idVal, depth);
      const detail = cellText(r[detailIdx]);
      const usesIndex = /using\s+(?:covering\s+)?index|search\b/i.test(detail);
      const isTempSort = /temp\s+b-tree/i.test(detail);
      const isFullScan = /\bscan\b/i.test(detail) && !usesIndex;
      return {
        id: `sq-${i}`,
        depth,
        title: `Step #${i + 1}`,
        detail,
        badge: isTempSort ? 'sort' : usesIndex ? 'index' : isFullScan ? 'scan' : 'info',
        badgeLabel: isTempSort
          ? 'TEMP B-TREE'
          : usesIndex
            ? 'INDEX / SEARCH'
            : isFullScan
              ? 'FULL TABLE SCAN'
              : 'PLAN STEP',
      };
    });
    return {
      engine: 'sqlite',
      summary: `SQLite Query Plan · ${nodes.length} 个步骤`,
      nodes,
      rawText,
    };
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
  return {
    engine,
    summary: `${engine.toUpperCase()} Execution Plan · ${nodes.length} 行`,
    nodes,
    rawText,
  };
}
