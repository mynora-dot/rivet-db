import React from 'react';

export type StatusTone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';

/**
 * Unified elapsed duration formatter used across ALL 5 Result Panel tabs and StatusBar:
 * - `< 1000ms` -> `21ms`
 * - `>= 1000ms` -> `1.24s`
 */
export function formatElapsedMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '0ms';
  const clamped = Math.max(0, ms);
  if (clamped < 1000) {
    return `${Math.round(clamped)}ms`;
  }
  return `${(clamped / 1000).toFixed(2)}s`;
}

/**
 * Converts any ISO/RFC3339/UTC string, naive datetime string, or Date into
 * browser local time formatted as `YYYY-MM-DD HH:mm:ss`.
 * Fixes UTC vs Local (+8h) discrepancies between Rust `Utc::now()` history and frontend execution runs.
 */
export function formatTimestampLocal(input: string | Date | null | undefined): string {
  if (!input) return '—';
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return '—';
    return formatDatePartsLocal(input);
  }
  const trimmed = input.trim();
  if (!trimmed) return '—';

  // Already local formatted `YYYY-MM-DD HH:mm:ss` without timezone suffix
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return formatDatePartsLocal(parsed);
  }
  return trimmed.replace('T', ' ').replace(/\.\d+Z?$/, '');
}

function formatDatePartsLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/**
 * Unified Chinese execution status mapping (eliminates raw English `COMPLETED` / `FAILED` badges).
 */
export function formatExecutionStatusZh(status: string): { label: string; tone: StatusTone } {
  const lower = status.trim().toLowerCase();
  switch (lower) {
    case 'ok':
    case 'completed':
      return { label: '成功', tone: 'ok' };
    case 'error':
    case 'failed':
      return { label: '失败', tone: 'danger' };
    case 'cancelled':
      return { label: '已取消', tone: 'warn' };
    case 'blocked':
      return { label: '已拦截', tone: 'danger' };
    case 'running':
      return { label: '运行中', tone: 'info' };
    default:
      return { label: status || '未知', tone: 'neutral' };
  }
}

/**
 * Strips redundant leading `OK` / `OK · ` prefix from success messages so
 * rendering a green `OK` badge alongside message text never produces `OK OK · 返回 2 行`.
 */
export function stripLeadingOkPrefix(message: string): string {
  const trimmed = message.trim();
  if (/^ok$/i.test(trimmed)) return '执行成功';
  const stripped = trimmed.replace(/^ok\s*[·:：\-–—]\s*/i, '').trim();
  return stripped || '执行成功';
}

const SQL_KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL',
  'AS', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'ON', 'USING',
  'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'UNION', 'ALL',
  'WITH', 'RECURSIVE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'BETWEEN', 'LIKE', 'ILIKE',
  'EXISTS', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'ALTER',
  'DROP', 'TABLE', 'INDEX', 'VIEW', 'EXPLAIN', 'FORMAT', 'JSON', 'QUERY', 'PLAN',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RETURNING', 'CONFLICT', 'DUPLICATE', 'KEY',
]);

const SQL_FUNCTIONS = new Set([
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'NULLIF', 'IFNULL', 'CAST',
  'JSON_EXTRACT', 'JSON_UNQUOTE', 'JSON_OBJECT', 'JSON_ARRAY', 'NOW', 'CURDATE',
  'DATE_FORMAT', 'DATE_TRUNC', 'STRFTIME', 'CONCAT', 'CONCAT_WS', 'LOWER', 'UPPER',
  'TRIM', 'SUBSTR', 'LENGTH', 'ROUND', 'ABS', 'ROW_NUMBER', 'OVER', 'PARTITION',
]);

interface SqlToken {
  kind: 'kw' | 'fn' | 'str' | 'num' | 'com' | 'param' | 'plain';
  text: string;
}

export function tokenizeSqlForDisplay(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const rx =
    /(--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b|:[A-Za-z_][A-Za-z0-9_]*|\?|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = rx.exec(sql)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'plain', text: sql.slice(lastIndex, match.index) });
    }
    const val = match[0]!;
    if (val.startsWith('--') || val.startsWith('/*')) {
      tokens.push({ kind: 'com', text: val });
    } else if (val.startsWith("'")) {
      tokens.push({ kind: 'str', text: val });
    } else if (val === '?' || val.startsWith(':')) {
      tokens.push({ kind: 'param', text: val });
    } else if (/^\d/.test(val)) {
      tokens.push({ kind: 'num', text: val });
    } else {
      const upper = val.toUpperCase();
      if (SQL_KEYWORDS.has(upper)) {
        tokens.push({ kind: 'kw', text: val });
      } else if (SQL_FUNCTIONS.has(upper)) {
        tokens.push({ kind: 'fn', text: val });
      } else {
        tokens.push({ kind: 'plain', text: val });
      }
    }
    lastIndex = rx.lastIndex;
  }
  if (lastIndex < sql.length) {
    tokens.push({ kind: 'plain', text: sql.slice(lastIndex) });
  }
  return tokens;
}

/**
 * Lightweight SQL syntax highlighter for Messages, Summary, and History views.
 */
export const SqlHighlight: React.FC<{
  sql: string;
  singleLine?: boolean;
  className?: string;
}> = ({ sql, singleLine = false, className = '' }) => {
  const normalized = singleLine ? sql.replace(/\s+/g, ' ').trim() : sql.trim();
  const tokens = React.useMemo(() => tokenizeSqlForDisplay(normalized), [normalized]);
  return (
    <span className={`rv-sql-hl mono ${singleLine ? 'is-single-line' : ''} ${className}`}>
      {tokens.map((tok, i) =>
        tok.kind === 'plain' ? (
          <React.Fragment key={i}>{tok.text}</React.Fragment>
        ) : (
          <span key={i} className={`rv-hl-${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
    </span>
  );
};

/**
 * Standardized 36px secondary toolbar shared across all 5 Result Panel tabs
 * (Messages, Summary, Results, EXPLAIN, History) to guarantee zero layout jitter.
 */
export const ResultSubToolbar: React.FC<{
  left?: React.ReactNode;
  right?: React.ReactNode;
  className?: string;
}> = ({ left, right, className = '' }) => (
  <div className={`rv-rp-subtoolbar ${className}`}>
    <div className="rv-rp-subtoolbar-left">{left}</div>
    {right && <div className="rv-rp-subtoolbar-right">{right}</div>}
  </div>
);

/**
 * Standardized semantic status badge shared across the Result Panel & StatusBar.
 */
export const StatusBadge: React.FC<{
  tone: StatusTone;
  children: React.ReactNode;
  title?: string;
  className?: string;
}> = ({ tone, children, title, className = '' }) => (
  <span className={`rv-rp-badge is-${tone} ${className}`} title={title}>
    {children}
  </span>
);

/**
 * Unified tabular-nums monospace text wrapper with modern CJK sans-serif fallback.
 */
export const MonospaceText: React.FC<{
  children: React.ReactNode;
  title?: string;
  className?: string;
}> = ({ children, title, className = '' }) => (
  <span className={`mono ${className}`} title={title}>
    {children}
  </span>
);
