import type { SqlEngineKind } from './completion';
import { sqlStatementRanges } from './lexical.ts';

export interface RedactedSqlResult {
  sqlRedacted: string;
  statementHash: string;
}

/**
 * Redacts string and numeric literals from SQL text before storing in query history,
 * ensuring raw passwords, emails, tokens, and PII literals never persist in history.
 */
export function redactSqlForHistory(sql: string): RedactedSqlResult {
  let out = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];

    // Line comment -- ...
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < len && sql[i] !== '\n') i += 1;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }

    // Single-quoted string literal -> '?'
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += "'?'";
      continue;
    }

    // Standalone numeric literal -> ?
    if (
      ch >= '0' &&
      ch <= '9' &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? ''))
    ) {
      while (i < len && /[0-9._]/.test(sql[i] ?? '')) i += 1;
      out += '?';
      continue;
    }

    out += ch;
    i += 1;
  }

  const normalized = out.replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
  const statementHash = fnv1a64Hex(normalized.toUpperCase());
  return {
    sqlRedacted: normalized,
    statementHash,
  };
}

function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i) & 0xff);
    hash = (hash * prime) & mask;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, '0')}`;
}

/**
 * Toggles `-- ` SQL line comments across one or more lines.
 * If every non-empty line is already commented with `--`, uncomments all lines;
 * otherwise prepends `-- ` to each non-empty line (or to a single empty line).
 */
export function toggleSqlLineComments(text: string): string {
  const lines = text.split('\n');
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  const allCommented =
    nonEmpty.length > 0 && nonEmpty.every((line) => /^\s*--/.test(line));

  if (allCommented) {
    return lines
      .map((line) => line.replace(/^(\s*)--\s?/, '$1'))
      .join('\n');
  }

  if (nonEmpty.length === 0) {
    return lines.map((line) => `-- ${line}`).join('\n');
  }

  return lines
    .map((line) => (line.trim().length === 0 ? line : line.replace(/^(\s*)/, '$1-- ')))
    .join('\n');
}

export function transformSqlTextCase(text: string, mode: 'upper' | 'lower'): string {
  return mode === 'upper' ? text.toUpperCase() : text.toLowerCase();
}

export interface SqlStatementRange {
  from: number;
  to: number;
  text: string;
}

/**
 * Locates the trimmed SQL statement surrounding `cursorOffset`, respecting
 * quoted strings/identifiers and `--` / `/* ... *\/` comments.
 */
export function findCurrentStatementRange(
  doc: string,
  cursorOffset: number,
  engine: SqlEngineKind = 'postgres',
): SqlStatementRange | null {
  const ranges = sqlStatementRanges(doc, engine);
  const range = ranges.find((r) => cursorOffset >= r.from && cursorOffset < r.to)
    ?? ranges.filter((r) => r.from <= cursorOffset).pop() ?? ranges[0];
  if (!range) return null;
  const raw = doc.slice(range.from, range.to);
  const from = range.from + raw.length - raw.trimStart().length;
  const text = raw.trim();
  return { from, to: from + text.length, text };
}

export type SqlQuoteCopyStyle = 'single' | 'double' | 'backtick' | 'code-string';

export function quoteSqlForCopy(text: string, style: SqlQuoteCopyStyle): string {
  if (style === 'single') {
    return `'${text.replace(/'/g, "''")}'`;
  }
  if (style === 'double') {
    return `"${text.replace(/"/g, '""')}"`;
  }
  if (style === 'backtick') {
    return `\`${text.replace(/`/g, '``')}\``;
  }
  const lines = text.split(/\r?\n/);
  return lines
    .map((line, idx) => {
      const escaped = line.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const suffix = idx < lines.length - 1 ? ' \\n" +' : '"';
      return `"${escaped}${suffix}`;
    })
    .join('\n');
}
