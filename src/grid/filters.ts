import type { SchemaColumnDto } from '../ipc/query_v1';

export type GridFilterOperator =
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'LIKE'
  | 'NOT LIKE'
  | 'IN'
  | 'IS NULL'
  | 'IS NOT NULL';

export type FilterCombinator = 'AND' | 'OR';

export interface GridFilterCondition {
  id: string;
  column: string;
  op: GridFilterOperator;
  value: string;
  enabled: boolean;
}

export const GRID_FILTER_OPERATORS: GridFilterOperator[] = [
  '=',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'LIKE',
  'NOT LIKE',
  'IN',
  'IS NULL',
  'IS NOT NULL',
];

function quoteIdent(engine: 'sqlite' | 'mysql' | 'postgres', name: string): string {
  if (engine === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

function isNumericColumnType(dataType?: string): boolean {
  if (!dataType) return false;
  return /INT|DEC|NUM|REAL|FLOAT|DOUBLE/i.test(dataType);
}

function formatSqlLiteral(raw: string, isNumeric: boolean, op: GridFilterOperator): string {
  const trimmed = raw.trim();
  if (
    isNumeric &&
    op !== 'LIKE' &&
    op !== 'NOT LIKE' &&
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    return trimmed;
  }
  return `'${raw.replace(/'/g, "''")}'`;
}

/**
 * Builds a dialect-safe server-side WHERE clause from multiple filter conditions combined
 * with `AND` or `OR`. Preserves 64-bit integers and high-precision decimals as exact text literals
 * without ever converting through JavaScript `Number`.
 */
export function buildServerWhereSql(
  engine: 'sqlite' | 'mysql' | 'postgres',
  conditions: GridFilterCondition[],
  combinator: FilterCombinator,
  columnMeta?: SchemaColumnDto[],
): string | null {
  const metaMap = new Map<string, SchemaColumnDto>();
  for (const col of columnMeta ?? []) {
    metaMap.set(col.name, col);
  }

  const clauses: string[] = [];
  for (const cond of conditions) {
    if (!cond.enabled) continue;
    const colName = cond.column.trim();
    if (!colName) continue;
    const qCol = quoteIdent(engine, colName);

    if (cond.op === 'IS NULL' || cond.op === 'IS NOT NULL') {
      clauses.push(`${qCol} ${cond.op}`);
      continue;
    }

    const colMeta = metaMap.get(colName);
    const isNum = isNumericColumnType(colMeta?.dataType);

    if (cond.op === 'IN') {
      const items = cond.value
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (items.length === 0) continue;
      const formattedItems = items.map((item) => formatSqlLiteral(item, isNum, '='));
      clauses.push(`${qCol} IN (${formattedItems.join(', ')})`);
      continue;
    }

    const literal = formatSqlLiteral(cond.value, isNum, cond.op);
    clauses.push(`${qCol} ${cond.op} ${literal}`);
  }

  if (clauses.length === 0) return null;
  if (clauses.length === 1) return clauses[0]!;
  return clauses.map((c) => `(${c})`).join(` ${combinator} `);
}

export function createFilterCondition(
  column: string,
  op: GridFilterOperator = '=',
  value = '',
): GridFilterCondition {
  return {
    id: `flt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    column,
    op,
    value,
    enabled: true,
  };
}
