import {
  snippetCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import type { SchemaSnapshotDto, SchemaTableDto } from '../ipc/query_v1';
import { findCurrentStatementRange } from './editor';

export type SqlEngineKind = 'sqlite' | 'mysql' | 'postgres';

export type SqlClauseContext =
  | 'statement_start'
  | 'table_ref'
  | 'join_on'
  | 'column_expr'
  | 'general';

interface WeightedKeyword {
  label: string;
  boost: number;
  startBoost?: number;
}

/**
 * Tiered SQL keywords so high-frequency clauses (SELECT, FROM, WHERE, JOIN)
 * always outrank rare keywords (SAVEPOINT, ROLLBACK, WITHOUT ROWID).
 */
const WEIGHTED_SQL_KEYWORDS: WeightedKeyword[] = [
  // Tier 1: core statement starters & high-frequency clauses
  { label: 'SELECT', boost: 58, startBoost: 98 },
  { label: 'WITH', boost: 44, startBoost: 90 },
  { label: 'INSERT INTO', boost: 40, startBoost: 88 },
  { label: 'UPDATE', boost: 40, startBoost: 86 },
  { label: 'DELETE FROM', boost: 38, startBoost: 84 },
  { label: 'EXPLAIN', boost: 36, startBoost: 78 },
  { label: 'CREATE TABLE', boost: 32, startBoost: 74 },
  { label: 'ALTER TABLE', boost: 30, startBoost: 72 },
  { label: 'CREATE INDEX', boost: 26, startBoost: 66 },
  { label: 'CREATE VIEW', boost: 26, startBoost: 66 },
  { label: 'DROP TABLE', boost: 20, startBoost: 55 },

  // Core mid-query clauses
  { label: 'FROM', boost: 62 },
  { label: 'WHERE', boost: 60 },
  { label: 'AND', boost: 58 },
  { label: 'OR', boost: 56 },
  { label: 'LEFT JOIN', boost: 56 },
  { label: 'INNER JOIN', boost: 54 },
  { label: 'JOIN', boost: 55 },
  { label: 'ON', boost: 55 },
  { label: 'ORDER BY', boost: 54 },
  { label: 'GROUP BY', boost: 54 },
  { label: 'LIMIT', boost: 54 },
  { label: 'AS', boost: 52 },
  { label: 'DISTINCT', boost: 52 },
  { label: 'IN', boost: 50 },
  { label: 'NOT', boost: 48 },
  { label: 'IS NULL', boost: 50 },
  { label: 'IS NOT NULL', boost: 50 },
  { label: 'IS', boost: 45 },
  { label: 'NULL', boost: 45 },
  { label: 'SET', boost: 46 },
  { label: 'VALUES', boost: 44 },
  { label: 'HAVING', boost: 44 },
  { label: 'OFFSET', boost: 44 },
  { label: 'ASC', boost: 44 },
  { label: 'DESC', boost: 46 },
  { label: 'LIKE', boost: 46 },
  { label: 'BETWEEN', boost: 44 },
  { label: 'EXISTS', boost: 44 },
  { label: 'CASE', boost: 44 },
  { label: 'WHEN', boost: 42 },
  { label: 'THEN', boost: 42 },
  { label: 'ELSE', boost: 40 },
  { label: 'END', boost: 40 },
  { label: 'RIGHT JOIN', boost: 40 },
  { label: 'FULL JOIN', boost: 36 },
  { label: 'CROSS JOIN', boost: 36 },
  { label: 'USING', boost: 34 },
  { label: 'UNION ALL', boost: 40 },
  { label: 'UNION', boost: 38 },
  { label: 'RECURSIVE', boost: 28 },
  { label: 'INTERSECT', boost: 22 },
  { label: 'EXCEPT', boost: 22 },

  // Rare transaction keywords (intentionally low boost so SELECT always beats SAVEPOINT!)
  { label: 'BEGIN', boost: 12, startBoost: 42 },
  { label: 'COMMIT', boost: 12, startBoost: 42 },
  { label: 'ROLLBACK', boost: 10, startBoost: 38 },
  { label: 'SAVEPOINT', boost: 6, startBoost: 24 },
];

const ENGINE_EXTRA_KEYWORDS: Record<SqlEngineKind, WeightedKeyword[]> = {
  sqlite: [
    { label: 'EXPLAIN QUERY PLAN', boost: 32, startBoost: 76 },
    { label: 'PRAGMA', boost: 24, startBoost: 62 },
    { label: 'INSERT OR REPLACE', boost: 26, startBoost: 64 },
    { label: 'INSERT OR IGNORE', boost: 26, startBoost: 64 },
    { label: 'GLOB', boost: 22 },
    { label: 'WITHOUT ROWID', boost: 8 },
  ],
  postgres: [
    { label: 'ILIKE', boost: 46 },
    { label: 'RETURNING', boost: 44 },
    { label: 'ON CONFLICT', boost: 38 },
    { label: 'DO NOTHING', boost: 34 },
    { label: 'DO UPDATE', boost: 34 },
    { label: 'JSONB', boost: 30 },
    { label: 'TIMESTAMPTZ', boost: 28 },
    { label: 'LATERAL', boost: 22 },
    { label: 'MATERIALIZED', boost: 22 },
  ],
  mysql: [
    { label: 'SHOW TABLES', boost: 34, startBoost: 76 },
    { label: 'SHOW CREATE TABLE', boost: 30, startBoost: 70 },
    { label: 'DESCRIBE', boost: 30, startBoost: 68 },
    { label: 'ON DUPLICATE KEY UPDATE', boost: 34 },
    { label: 'INSERT IGNORE', boost: 28, startBoost: 64 },
    { label: 'STRAIGHT_JOIN', boost: 10 },
  ],
};

interface SqlFunctionSpec {
  name: string;
  template: string;
  detail: string;
  info: string;
  boost: number;
}

const COMMON_SQL_FUNCTIONS: SqlFunctionSpec[] = [
  { name: 'COUNT', template: 'COUNT(${*})', detail: 'AGG · 计数', info: 'COUNT(expr) 统计非空行数', boost: 76 },
  { name: 'SUM', template: 'SUM(${col})', detail: 'AGG · 求和', info: 'SUM(expr) 计算数值列总和', boost: 74 },
  { name: 'AVG', template: 'AVG(${col})', detail: 'AGG · 均值', info: 'AVG(expr) 计算平均值', boost: 72 },
  { name: 'MIN', template: 'MIN(${col})', detail: 'AGG · 最小值', info: 'MIN(expr) 返回最小值', boost: 70 },
  { name: 'MAX', template: 'MAX(${col})', detail: 'AGG · 最大值', info: 'MAX(expr) 返回最大值', boost: 70 },
  { name: 'COALESCE', template: 'COALESCE(${a}, ${b})', detail: 'FN · 空值回退', info: 'COALESCE(a, b, ...) 返回首个非 NULL 值', boost: 74 },
  { name: 'NULLIF', template: 'NULLIF(${a}, ${b})', detail: 'FN · 相等置空', info: 'NULLIF(a, b) 两者相等时返回 NULL', boost: 64 },
  { name: 'CAST', template: 'CAST(${expr} AS ${TEXT})', detail: 'FN · 类型转换', info: 'CAST(expr AS type) 显式类型转换', boost: 70 },
  { name: 'LOWER', template: 'LOWER(${col})', detail: 'STR · 转小写', info: 'LOWER(str) 转为小写字符串', boost: 64 },
  { name: 'UPPER', template: 'UPPER(${col})', detail: 'STR · 转大写', info: 'UPPER(str) 转为大写字符串', boost: 64 },
  { name: 'TRIM', template: 'TRIM(${col})', detail: 'STR · 去首尾空格', info: 'TRIM(str) 去除首尾空白字符', boost: 62 },
  { name: 'LENGTH', template: 'LENGTH(${col})', detail: 'STR · 长度', info: 'LENGTH(str) 返回字符/字节长度', boost: 62 },
  { name: 'ROUND', template: 'ROUND(${col}, ${2})', detail: 'NUM · 四舍五入', info: 'ROUND(x, digits) 保留小数位数', boost: 66 },
  { name: 'ABS', template: 'ABS(${col})', detail: 'NUM · 绝对值', info: 'ABS(x) 返回绝对值', boost: 60 },
  { name: 'ROW_NUMBER', template: 'ROW_NUMBER() OVER (PARTITION BY ${col} ORDER BY ${ord})', detail: 'WIN · 行号', info: '窗口函数：按分区生成递增序号', boost: 66 },
];

const ENGINE_SQL_FUNCTIONS: Record<SqlEngineKind, SqlFunctionSpec[]> = {
  sqlite: [
    { name: 'IFNULL', template: 'IFNULL(${col}, ${fallback})', detail: 'SQLite · 空值替代', info: 'IFNULL(x, y) 若 x 为 NULL 则返回 y', boost: 72 },
    { name: 'STRFTIME', template: "STRFTIME('%Y-%m-%d', ${col})", detail: 'SQLite · 日期格式化', info: 'STRFTIME(format, timestring)', boost: 70 },
    { name: 'JSON_EXTRACT', template: "JSON_EXTRACT(${col}, '$.${key}')", detail: 'SQLite · JSON 提取', info: 'JSON_EXTRACT(json, path)', boost: 70 },
    { name: 'GROUP_CONCAT', template: "GROUP_CONCAT(${col}, ',')", detail: 'SQLite · 分组拼接', info: 'GROUP_CONCAT(expr, sep)', boost: 68 },
    { name: 'SUBSTR', template: 'SUBSTR(${col}, ${1}, ${10})', detail: 'SQLite · 子串', info: 'SUBSTR(str, start, len)', boost: 64 },
    { name: 'DATETIME', template: "DATETIME('now')", detail: 'SQLite · 当前时间', info: 'DATETIME(timestring, ...)', boost: 66 },
  ],
  mysql: [
    { name: 'IFNULL', template: 'IFNULL(${col}, ${fallback})', detail: 'MySQL · 空值替代', info: 'IFNULL(expr1, expr2)', boost: 74 },
    { name: 'DATE_FORMAT', template: "DATE_FORMAT(${col}, '%Y-%m-%d %H:%i:%s')", detail: 'MySQL · 日期格式化', info: 'DATE_FORMAT(date, format)', boost: 74 },
    { name: 'NOW', template: 'NOW()', detail: 'MySQL · 当前时间', info: 'NOW() 返回当前日期时间', boost: 72 },
    { name: 'CURDATE', template: 'CURDATE()', detail: 'MySQL · 当前日期', info: 'CURDATE() 返回当前日期', boost: 68 },
    { name: 'CONCAT_WS', template: "CONCAT_WS('-', ${a}, ${b})", detail: 'MySQL · 分隔符拼接', info: 'CONCAT_WS(sep, str1, str2, ...)', boost: 68 },
    { name: 'GROUP_CONCAT', template: "GROUP_CONCAT(${col} SEPARATOR ',')", detail: 'MySQL · 分组拼接', info: 'GROUP_CONCAT(expr SEPARATOR sep)', boost: 68 },
    { name: 'JSON_EXTRACT', template: "JSON_EXTRACT(${col}, '$.${key}')", detail: 'MySQL · JSON 提取', info: 'JSON_EXTRACT(json_doc, path)', boost: 70 },
    { name: 'JSON_UNQUOTE', template: 'JSON_UNQUOTE(${expr})', detail: 'MySQL · 去引号', info: 'JSON_UNQUOTE(json_val)', boost: 66 },
  ],
  postgres: [
    { name: 'DATE_TRUNC', template: "DATE_TRUNC('day', ${col})", detail: 'PG · 时间截断', info: "DATE_TRUNC('day'|'hour'|'month', ts)", boost: 74 },
    { name: 'TO_CHAR', template: "TO_CHAR(${col}, 'YYYY-MM-DD HH24:MI:SS')", detail: 'PG · 格式化', info: 'TO_CHAR(value, format)', boost: 72 },
    { name: 'NOW', template: 'NOW()', detail: 'PG · 当前时间', info: 'NOW() 返回当前带时区时间戳', boost: 72 },
    { name: 'STRING_AGG', template: "STRING_AGG(${col}, ',')", detail: 'PG · 分组拼接', info: 'STRING_AGG(expr, delimiter)', boost: 70 },
    { name: 'ARRAY_AGG', template: 'ARRAY_AGG(${col})', detail: 'PG · 聚合为数组', info: 'ARRAY_AGG(expr)', boost: 66 },
    { name: 'JSONB_EXTRACT_PATH_TEXT', template: "JSONB_EXTRACT_PATH_TEXT(${col}, '${key}')", detail: 'PG · JSONB 提取', info: 'JSONB_EXTRACT_PATH_TEXT(from_json, path)', boost: 68 },
    { name: 'GENERATE_SERIES', template: 'GENERATE_SERIES(${1}, ${10})', detail: 'PG · 序列生成', info: 'GENERATE_SERIES(start, stop)', boost: 64 },
  ],
};

function buildSqlSnippets(): Completion[] {
  return [
    snippetCompletion('SELECT ${*}\nFROM ${table}\nWHERE ${condition}\nLIMIT 100;', {
      label: 'sel',
      type: 'text',
      detail: 'Snippet · SELECT 查询模板',
      info: 'SELECT * FROM table WHERE ... LIMIT 100;',
      boost: 92,
    }),
    snippetCompletion('SELECT * FROM ${table} LIMIT 100;', {
      label: 'sf',
      type: 'text',
      detail: 'Snippet · 快速查表前 100 行',
      info: 'SELECT * FROM table LIMIT 100;',
      boost: 90,
    }),
    snippetCompletion('SELECT COUNT(*) AS total FROM ${table};', {
      label: 'sc',
      type: 'text',
      detail: 'Snippet · 统计总行数',
      info: 'SELECT COUNT(*) AS total FROM table;',
      boost: 84,
    }),
    snippetCompletion('SELECT ${group_col}, COUNT(*) AS cnt\nFROM ${table}\nGROUP BY ${group_col}\nORDER BY cnt DESC\nLIMIT 50;', {
      label: 'grp',
      type: 'text',
      detail: 'Snippet · 分组统计模板',
      info: 'GROUP BY + COUNT(*) 分组降序统计',
      boost: 82,
    }),
    snippetCompletion('LEFT JOIN ${table} ${alias} ON ${alias}.${id} = ${left_alias}.${fk_col}', {
      label: 'lj',
      type: 'text',
      detail: 'Snippet · LEFT JOIN',
      info: 'LEFT JOIN table alias ON ...',
      boost: 82,
    }),
    snippetCompletion('INNER JOIN ${table} ${alias} ON ${alias}.${id} = ${left_alias}.${fk_col}', {
      label: 'ij',
      type: 'text',
      detail: 'Snippet · INNER JOIN',
      info: 'INNER JOIN table alias ON ...',
      boost: 80,
    }),
    snippetCompletion('WITH ${cte_name} AS (\n  SELECT ${*}\n  FROM ${table}\n)\nSELECT *\nFROM ${cte_name}\nLIMIT 100;', {
      label: 'cte',
      type: 'text',
      detail: 'Snippet · WITH CTE 公用表表达式',
      info: 'WITH cte AS (...) SELECT * FROM cte;',
      boost: 82,
    }),
    snippetCompletion('INSERT INTO ${table} (${col1}, ${col2})\nVALUES (${val1}, ${val2});', {
      label: 'ins',
      type: 'text',
      detail: 'Snippet · INSERT INTO',
      info: 'INSERT INTO table (cols) VALUES (...);',
      boost: 78,
    }),
    snippetCompletion('UPDATE ${table}\nSET ${col} = ${val}\nWHERE ${id} = ${target_id};', {
      label: 'upd',
      type: 'text',
      detail: 'Snippet · 带 WHERE 的安全 UPDATE',
      info: 'UPDATE table SET col = val WHERE id = ...;',
      boost: 78,
    }),
    snippetCompletion('DELETE FROM ${table}\nWHERE ${id} = ${target_id};', {
      label: 'del',
      type: 'text',
      detail: 'Snippet · 带 WHERE 的安全 DELETE',
      info: 'DELETE FROM table WHERE id = ...;',
      boost: 76,
    }),
    snippetCompletion('CASE\n  WHEN ${cond} THEN ${val1}\n  ELSE ${val2}\nEND', {
      label: 'case',
      type: 'text',
      detail: 'Snippet · CASE WHEN 表达式',
      info: 'CASE WHEN ... THEN ... ELSE ... END',
      boost: 74,
    }),
  ];
}

const SQL_SNIPPETS = buildSqlSnippets();

/**
 * Strips comments and single-quoted string literals (replacing with spaces of equal length)
 * so regex-based clause and alias extraction never misreads keywords inside comments or strings.
 */
function stripCommentsAndStrings(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n) {
        if (sql[i] === '*' && sql[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += sql[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      out += ' ';
      i += 1;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += '  ';
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          out += ' ';
          i += 1;
          break;
        }
        out += ' ';
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export interface TableRefEntry {
  tableName: string;
  alias: string;
  hasExplicitAlias: boolean;
}

const RESERVED_ALIAS_WORDS = new Set([
  'ON', 'WHERE', 'GROUP', 'ORDER', 'LIMIT', 'OFFSET', 'HAVING', 'UNION',
  'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'JOIN', 'SET', 'VALUES', 'USING',
  'EXCEPT', 'INTERSECT', 'WINDOW', 'FETCH', 'FOR', 'RETURNING', 'INTO', 'AS',
  'SELECT', 'FROM', 'AND', 'OR', 'WHEN', 'THEN', 'ELSE', 'END',
]);

/**
 * Extracts ordered table/view references (including explicit aliases) from FROM / JOIN / UPDATE / INTO.
 */
export function extractTableRefs(sql: string): TableRefEntry[] {
  const clean = stripCommentsAndStrings(sql);
  const refs: TableRefEntry[] = [];
  const rx =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))\s*\.\s*)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))(?:\s+(?:AS\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*)))?/gi;

  let m: RegExpExecArray | null;
  while ((m = rx.exec(clean)) !== null) {
    const tableName = (m[4] || m[5] || m[6] || '').trim();
    const aliasRaw = (m[7] || m[8] || m[9] || '').trim();
    if (!tableName) continue;
    const hasExplicitAlias =
      Boolean(aliasRaw) && !RESERVED_ALIAS_WORDS.has(aliasRaw.toUpperCase());
    refs.push({
      tableName,
      alias: hasExplicitAlias ? aliasRaw : tableName,
      hasExplicitAlias,
    });
  }
  return refs;
}

/**
 * Extracts table/view alias mappings from FROM / JOIN / UPDATE / INTO clauses, e.g.:
 * `FROM orders o JOIN users AS u ON ...` -> `{ orders: 'orders', o: 'orders', users: 'users', u: 'users' }`
 */
export function extractTableAliases(sql: string): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const ref of extractTableRefs(sql)) {
    aliases[ref.tableName.toLowerCase()] = ref.tableName;
    if (ref.hasExplicitAlias) {
      aliases[ref.alias.toLowerCase()] = ref.tableName;
    }
  }
  return aliases;
}

/**
 * Extracts CTE names defined via `WITH [RECURSIVE] cte_name AS (...)`.
 */
export function extractCteNames(sql: string): string[] {
  const clean = stripCommentsAndStrings(sql);
  const names: string[] = [];
  const rx = /(?:WITH\s+(?:RECURSIVE\s+)?|,\s*)([A-Za-z_][A-Za-z0-9_$]*)\s+AS\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(clean)) !== null) {
    const name = m[1]?.trim();
    if (name && !RESERVED_ALIAS_WORDS.has(name.toUpperCase())) {
      names.push(name);
    }
  }
  return names;
}

/**
 * Determines the SQL clause immediately governing the cursor position within the current statement.
 */
export function detectSqlClause(statementBeforeCursor: string): SqlClauseContext {
  const cleanRaw = stripCommentsAndStrings(statementBeforeCursor);
  if (!cleanRaw.trim()) return 'statement_start';

  // Only strip a trailing identifier when the cursor is mid-word (not after trailing whitespace!)
  const endsWithSpace = /\s$/.test(cleanRaw);
  const withoutTrailingWord = (
    endsWithSpace ? cleanRaw : cleanRaw.replace(/[A-Za-z_][A-Za-z0-9_$]*$/, '')
  ).trim();
  if (!withoutTrailingWord || withoutTrailingWord.endsWith(';') || withoutTrailingWord.endsWith('(')) {
    // Inside `WITH cte AS (` or fresh statement after `;`
    return 'statement_start';
  }

  const upper = withoutTrailingWord.toUpperCase();

  // Check if right after ON (JOIN condition)
  if (/\bON\s*$/.test(upper)) {
    return 'join_on';
  }
  // Check if right after FROM / JOIN / INTO / UPDATE / TABLE / DESCRIBE
  if (
    /\b(?:FROM|(?:(?:INNER|LEFT|RIGHT|FULL|CROSS)\s+(?:OUTER\s+)?)?JOIN|INTO|UPDATE|TABLE|DESCRIBE|DESC|TRUNCATE)\s*$/.test(
      upper,
    )
  ) {
    return 'table_ref';
  }

  // Scan the last major SQL clause token in the statement prefix
  const clauseRegex =
    /\b(SELECT|FROM|(?:(?:INNER|LEFT|RIGHT|FULL|CROSS)\s+(?:OUTER\s+)?)?JOIN|ON|WHERE|GROUP\s+BY|ORDER\s+BY|HAVING|SET|VALUES|INTO|UPDATE|LIMIT|OFFSET|RETURNING)\b/gi;
  let lastClause = '';
  let lastMatchEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = clauseRegex.exec(upper)) !== null) {
    lastClause = match[1]!.replace(/\s+/g, ' ');
    lastMatchEnd = match.index + match[0].length;
  }

  if (!lastClause) {
    return 'statement_start';
  }

  const tailAfterClause = upper.slice(lastMatchEnd).trim();

  if (
    lastClause === 'FROM' ||
    lastClause.endsWith('JOIN') ||
    lastClause === 'INTO' ||
    lastClause === 'UPDATE'
  ) {
    // If user already typed a table name + space (e.g. `FROM orders `), we're ready for clauses/aliases
    if (!tailAfterClause || tailAfterClause.endsWith(',')) {
      return 'table_ref';
    }
    return 'general';
  }

  if (lastClause === 'ON') {
    // Still inside ON condition before WHERE/JOIN/etc.
    if (!tailAfterClause || /\b(?:AND|OR)$/.test(tailAfterClause)) {
      return 'join_on';
    }
    return 'column_expr';
  }

  if (
    lastClause === 'SELECT' ||
    lastClause === 'WHERE' ||
    lastClause === 'GROUP BY' ||
    lastClause === 'ORDER BY' ||
    lastClause === 'HAVING' ||
    lastClause === 'SET' ||
    lastClause === 'VALUES' ||
    lastClause === 'RETURNING'
  ) {
    return 'column_expr';
  }

  return 'general';
}

function singularize(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('ies') && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 2) {
    return lower.slice(0, -1);
  }
  return lower;
}

/**
 * Generates Navicat/DataGrip-style smart JOIN ON condition recommendations
 * from real `foreignKeys` metadata first, then naming heuristics (`<singular>_id = id`).
 */
export function buildJoinConditionSuggestions(
  snapshot: SchemaSnapshotDto,
  refs: TableRefEntry[],
): Completion[] {
  if (refs.length < 2) return [];
  const rightRef = refs[refs.length - 1]!;
  const leftRefs = refs.slice(0, -1);

  const tableMap = new Map<string, SchemaTableDto>();
  for (const t of snapshot.tables) {
    tableMap.set(t.name.toLowerCase(), t);
  }

  const rightTable = tableMap.get(rightRef.tableName.toLowerCase());
  if (!rightTable) return [];

  const suggestions: Completion[] = [];
  const seen = new Set<string>();
  const addCond = (expr: string, detail: string, boost: number) => {
    const key = expr.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    suggestions.push({
      label: expr,
      type: 'keyword',
      detail,
      info: `智能 JOIN 条件推荐：${expr}`,
      boost,
    });
  };

  for (const leftRef of leftRefs) {
    const leftTable = tableMap.get(leftRef.tableName.toLowerCase());
    if (!leftTable) continue;

    // 1. Real FK: left -> right (e.g. orders.user_id -> users.id)
    for (const fk of leftTable.foreignKeys ?? []) {
      if (fk.toTable.toLowerCase() === rightTable.name.toLowerCase()) {
        addCond(
          `${rightRef.alias}.${fk.toColumn} = ${leftRef.alias}.${fk.fromColumn}`,
          'FK 推荐',
          99,
        );
      }
    }

    // 2. Real FK: right -> left
    for (const fk of rightTable.foreignKeys ?? []) {
      if (fk.toTable.toLowerCase() === leftTable.name.toLowerCase()) {
        addCond(
          `${rightRef.alias}.${fk.fromColumn} = ${leftRef.alias}.${fk.toColumn}`,
          'FK 推荐',
          99,
        );
      }
    }

    // 3. Heuristic fallback when schema lacks explicit FK constraints
    const leftCols = new Set(leftTable.columns.map((c) => c.name.toLowerCase()));
    const rightCols = new Set(rightTable.columns.map((c) => c.name.toLowerCase()));
    const rightFkGuess = `${singularize(rightTable.name)}_id`;
    const leftFkGuess = `${singularize(leftTable.name)}_id`;

    if (leftCols.has(rightFkGuess) && rightCols.has('id')) {
      addCond(
        `${rightRef.alias}.id = ${leftRef.alias}.${rightFkGuess}`,
        '智能关联',
        95,
      );
    }
    if (rightCols.has(leftFkGuess) && leftCols.has('id')) {
      addCond(
        `${rightRef.alias}.${leftFkGuess} = ${leftRef.alias}.id`,
        '智能关联',
        95,
      );
    }
  }

  return suggestions;
}

function getCurrentStatementSlice(
  docText: string,
  engine: SqlEngineKind,
  cursorPos: number,
): { stmtText: string; stmtBeforeCursor: string } {
  const range = findCurrentStatementRange(docText, cursorPos, engine);
  if (range && cursorPos >= range.from && cursorPos <= range.to) {
    return {
      stmtText: docText.slice(range.from, range.to),
      stmtBeforeCursor: docText.slice(range.from, cursorPos),
    };
  }
  // If cursor is on an empty line after a semicolon (like typing `s` in a fresh query),
  // isolate strictly after the last semicolon before cursor!
  const before = docText.slice(0, cursorPos);
  const lastSemi = before.lastIndexOf(';');
  const start = lastSemi >= 0 ? lastSemi + 1 : 0;
  const nextSemiRel = docText.slice(cursorPos).indexOf(';');
  const end = nextSemiRel >= 0 ? cursorPos + nextSemiRel : docText.length;
  return {
    stmtText: docText.slice(start, end),
    stmtBeforeCursor: docText.slice(start, cursorPos),
  };
}

/**
 * Builds Navicat/DataGrip-class CodeMirror completion items given the active `SchemaSnapshotDto`,
 * engine dialect, full SQL document, and cursor offset.
 */
export function buildSchemaCompletions(
  snapshot: SchemaSnapshotDto | null | undefined,
  engine: SqlEngineKind,
  docText: string,
  cursorPos: number,
): { from: number; options: Completion[] } | null {
  const before = docText.slice(0, cursorPos);
  const { stmtText, stmtBeforeCursor } = getCurrentStatementSlice(docText, engine, cursorPos);
  const tableRefs = extractTableRefs(stmtText);
  const aliases = extractTableAliases(stmtText);
  const cteNames = extractCteNames(stmtText);

  // 1. Qualified dot completion: `alias.col` or `table.col` or `schema.table`
  const dotMatch = before.match(/(?:["`]?([A-Za-z_][A-Za-z0-9_$]*)["`]?)\.([A-Za-z0-9_$]*)$/);
  if (dotMatch) {
    const qualifier = dotMatch[1] ?? '';
    const prefix = dotMatch[2] ?? '';
    const from = cursorPos - prefix.length;
    const options: Completion[] = [];

    if (snapshot) {
      const resolvedName = (aliases[qualifier.toLowerCase()] ?? qualifier).toLowerCase();

      // Match table columns
      const table = snapshot.tables.find((t) => t.name.toLowerCase() === resolvedName);
      if (table) {
        const fkByCol = new Map((table.foreignKeys ?? []).map((fk) => [fk.fromColumn.toLowerCase(), fk]));
        for (const col of table.columns) {
          const fk = fkByCol.get(col.name.toLowerCase());
          const tags = [
            col.dataType,
            col.isPrimaryKey ? 'PK' : null,
            fk ? `FK→${fk.toTable}.${fk.toColumn}` : null,
          ]
            .filter(Boolean)
            .join(' · ');
          options.push({
            label: col.name,
            type: 'property',
            detail: tags,
            info: `${table.name}.${col.name} (${col.dataType}${col.nullable ? ', NULL' : ', NOT NULL'})`,
            boost: col.isPrimaryKey ? 96 : fk ? 94 : 88,
          });
        }
        // Quick expand all columns: `o.*` -> `o.id, o.snowflake_id, ...`
        if (table.columns.length > 0 && prefix.length === 0) {
          const expanded = table.columns.map((c) => `${qualifier}.${c.name}`).join(', ');
          options.push({
            label: '*',
            displayLabel: '* (展开全部列)',
            type: 'text',
            detail: `${table.columns.length} 列`,
            info: expanded,
            apply: (view, _completion, applyFrom, applyTo) => {
              // Replace `qualifier.` + prefix with expanded qualified list
              const startPos = Math.max(0, applyFrom - qualifier.length - 1);
              view.dispatch({
                changes: { from: startPos, to: applyTo, insert: expanded },
                selection: { anchor: startPos + expanded.length },
              });
            },
            boost: 70,
          });
        }
      }

      // Match view columns
      const view = (snapshot.views ?? []).find((v) => v.name.toLowerCase() === resolvedName);
      if (view) {
        for (const col of view.columns) {
          options.push({
            label: col.name,
            type: 'property',
            detail: `${col.dataType} · VIEW`,
            info: `${view.name}.${col.name} (${col.dataType})`,
            boost: 84,
          });
        }
      }

      // Match schema -> tables & views & routines
      const lowerQual = qualifier.toLowerCase();
      for (const t of snapshot.tables) {
        if ((t.schema ?? '').toLowerCase() === lowerQual) {
          options.push({
            label: t.name,
            type: 'class',
            detail: `TABLE (${t.columns.length} 列)`,
            boost: 82,
          });
        }
      }
      for (const v of snapshot.views ?? []) {
        if ((v.schema ?? '').toLowerCase() === lowerQual) {
          options.push({
            label: v.name,
            type: 'interface',
            detail: v.isMaterialized ? 'MATVIEW' : 'VIEW',
            boost: 78,
          });
        }
      }
      for (const r of snapshot.routines ?? []) {
        if ((r.schema ?? '').toLowerCase() === lowerQual) {
          options.push({
            label: r.name,
            type: 'function',
            detail: `${r.kind.toUpperCase()}${r.returnType ? ` → ${r.returnType}` : ''}`,
            apply: `${r.name}()`,
            boost: 72,
          });
        }
      }
    }

    if (options.length === 0) return null;
    return { from, options };
  }

  // 2. Clause-aware completion
  const clause = detectSqlClause(stmtBeforeCursor);
  const wordMatch = before.match(/([A-Za-z_][A-Za-z0-9_$]*)$/);
  const word = wordMatch?.[1] ?? '';
  const from = cursorPos - word.length;

  // Allow empty-word trigger right after `ON ` or `FROM ` / `JOIN `
  const allowEmptyTrigger =
    word.length === 0 &&
    (clause === 'join_on' || clause === 'table_ref') &&
    /\s$/.test(before);

  if (word.length < 1 && !allowEmptyTrigger) {
    return null;
  }

  const options: Completion[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: Completion) => {
    const key = `${item.type ?? ''}:${item.label.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    options.push(item);
  };

  // Smart JOIN ON suggestions (boost 99!)
  if (clause === 'join_on' && snapshot) {
    for (const cond of buildJoinConditionSuggestions(snapshot, tableRefs)) {
      pushUnique(cond);
    }
  }

  // Active table aliases as quick prefix completions inside expressions / ON
  if (clause === 'column_expr' || clause === 'join_on') {
    for (const ref of tableRefs) {
      if (ref.hasExplicitAlias) {
        pushUnique({
          label: ref.alias,
          type: 'variable',
          detail: `ALIAS → ${ref.tableName}`,
          boost: 91,
        });
      }
    }
  }

  // CTE virtual tables
  for (const cte of cteNames) {
    pushUnique({
      label: cte,
      type: 'class',
      detail: 'CTE',
      boost: clause === 'table_ref' ? 99 : 76,
    });
  }

  // Schema objects with clause-aware boosting
  if (snapshot) {
    const activeTables = new Set(Object.values(aliases).map((t) => t.toLowerCase()));

    const tableBoost =
      clause === 'table_ref' ? 98 : clause === 'statement_start' ? 50 : 66;
    const viewBoost =
      clause === 'table_ref' ? 94 : clause === 'statement_start' ? 46 : 64;
    const schemaBoost = clause === 'table_ref' ? 88 : 42;

    for (const s of snapshot.schemas ?? []) {
      pushUnique({ label: s, type: 'namespace', detail: 'SCHEMA', boost: schemaBoost });
    }

    for (const t of snapshot.tables) {
      pushUnique({
        label: t.name,
        type: 'class',
        detail: `TABLE${t.schema ? ` · ${t.schema}` : ''}`,
        info: `${t.columns.length} 列${t.rowCountEstimate != null ? ` · ~${t.rowCountEstimate} 行` : ''}`,
        boost: tableBoost,
      });

      // Suppress column spam when cursor expects a table name (`FROM ` / `JOIN `)
      if (clause !== 'table_ref') {
        const isActive = activeTables.has(t.name.toLowerCase());
        const fkCols = new Set((t.foreignKeys ?? []).map((fk) => fk.fromColumn.toLowerCase()));
        for (const col of t.columns) {
          const baseColBoost = isActive
            ? col.isPrimaryKey
              ? 96
              : fkCols.has(col.name.toLowerCase())
                ? 94
                : 92
            : clause === 'statement_start'
              ? 28
              : 42;
          pushUnique({
            label: col.name,
            type: 'property',
            detail: `${t.name}.${col.dataType}${col.isPrimaryKey ? ' · PK' : ''}`,
            info: `${t.name}.${col.name} (${col.dataType}${col.nullable ? ', NULL' : ', NOT NULL'})`,
            boost: baseColBoost,
          });
        }
      }
    }

    for (const v of snapshot.views ?? []) {
      pushUnique({
        label: v.name,
        type: 'interface',
        detail: v.isMaterialized ? 'MATVIEW' : 'VIEW',
        boost: viewBoost,
      });
      if (clause !== 'table_ref') {
        const isActive = activeTables.has(v.name.toLowerCase());
        for (const col of v.columns) {
          pushUnique({
            label: col.name,
            type: 'property',
            detail: `${v.name}.${col.dataType}`,
            boost: isActive ? 88 : 38,
          });
        }
      }
    }

    if (clause !== 'table_ref') {
      for (const r of snapshot.routines ?? []) {
        pushUnique({
          label: r.name,
          type: 'function',
          detail: `${r.kind.toUpperCase()}${r.returnType ? ` → ${r.returnType}` : ''}`,
          apply: `${r.name}()`,
          boost: clause === 'column_expr' ? 74 : 58,
        });
      }
    }
  }

  // Built-in SQL functions (dialect-aware)
  if (clause === 'column_expr' || clause === 'general' || clause === 'join_on') {
    for (const fn of [...COMMON_SQL_FUNCTIONS, ...ENGINE_SQL_FUNCTIONS[engine]]) {
      pushUnique(
        snippetCompletion(fn.template, {
          label: fn.name,
          type: 'function',
          detail: fn.detail,
          info: fn.info,
          boost: clause === 'column_expr' ? fn.boost : fn.boost - 18,
        }),
      );
    }
  }

  // Navicat-style SQL Snippets
  if (clause === 'statement_start' || clause === 'general') {
    for (const snip of SQL_SNIPPETS) {
      pushUnique(snip);
    }
  }

  // Tiered SQL Keywords
  const allKeywords = [...WEIGHTED_SQL_KEYWORDS, ...ENGINE_EXTRA_KEYWORDS[engine]];
  for (const kw of allKeywords) {
    let boost = kw.boost;
    if (clause === 'statement_start') {
      boost = kw.startBoost ?? Math.min(kw.boost, 25);
    } else if (clause === 'table_ref') {
      boost = Math.min(kw.boost, 20);
    } else if (clause === 'column_expr') {
      if (kw.label === 'DISTINCT' || kw.label === 'AS' || kw.label === 'CASE' || kw.label === 'AND' || kw.label === 'OR' || kw.label === 'IN' || kw.label === 'IS NULL' || kw.label === 'IS NOT NULL') {
        boost = Math.max(boost, 66);
      }
    }
    pushUnique({
      label: kw.label,
      type: 'keyword',
      detail: 'SQL',
      boost,
    });
  }

  if (options.length === 0) return null;
  return { from, options };
}

export function createSchemaCompletionSource(
  getSnapshot: () => SchemaSnapshotDto | null | undefined,
  getEngine: () => SqlEngineKind,
) {
  return (context: CompletionContext): CompletionResult | null => {
    const docText = context.state.doc.toString();
    const res = buildSchemaCompletions(getSnapshot(), getEngine(), docText, context.pos);
    if (!res) return null;
    const before = docText.slice(0, context.pos);
    const isEmptyTrigger =
      res.from === context.pos &&
      !before.endsWith('.') &&
      !/\b(?:ON|FROM|JOIN)\s+$/i.test(before);
    if (!context.explicit && isEmptyTrigger) {
      return null;
    }
    return {
      from: res.from,
      options: res.options,
      validFor: /^[A-Za-z0-9_$]*$/,
    };
  };
}
