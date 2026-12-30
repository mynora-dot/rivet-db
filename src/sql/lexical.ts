import type { SqlEngineKind } from './completion';

interface Region {
  kind: 'comment' | 'string' | 'ident';
  end: number;
  closed: boolean;
}

// Every editor operation that skips SQL text must agree about where code resumes.
export function sqlRegionAt(sql: string, start: number, engine: SqlEngineKind): Region | null {
  const ch = sql[start];
  const mysql = engine === 'mysql';
  if ((ch === '-' && sql[start + 1] === '-' &&
      (!mysql || start + 2 === sql.length || /[\x00-\x20\x7f]/.test(sql[start + 2]!))) ||
      (mysql && ch === '#')) {
    let end = start + 1;
    while (end < sql.length && sql[end] !== '\n' && !(engine === 'postgres' && sql[end] === '\r')) end++;
    return { kind: 'comment', end, closed: true };
  }
  if (ch === '/' && sql[start + 1] === '*') {
    let depth = 1;
    let i = start + 2;
    while (i < sql.length && depth) {
      if (engine === 'postgres' && sql.startsWith('/*', i)) { depth++; i += 2; }
      else if (sql.startsWith('*/', i)) { depth--; i += 2; }
      else i++;
    }
    return { kind: 'comment', end: i, closed: depth === 0 };
  }
  if (engine === 'postgres' && ch === '$' && !/[\p{L}\p{N}_$]/u.test(sql[start - 1] ?? '')) {
    const tag = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(start))?.[0];
    if (tag) {
      const end = sql.indexOf(tag, start + tag.length);
      return { kind: 'string', end: end < 0 ? sql.length : end + tag.length, closed: end >= 0 };
    }
  }
  const escapeString = engine === 'postgres' && (ch === 'E' || ch === 'e') &&
    sql[start + 1] === "'" && !/[\p{L}\p{N}_$]/u.test(sql[start - 1] ?? '');
  const bracket = ch === '[' && engine === 'sqlite';
  if (!escapeString && !bracket && ch !== "'" && ch !== '"' && ch !== '`') return null;
  const quote = escapeString ? "'" : bracket ? ']' : ch;
  const backslash = escapeString || (mysql && (quote === "'" || quote === '"'));
  const kind = quote === "'" || (mysql && quote === '"') ? 'string' : 'ident';
  let i = start + (escapeString ? 2 : 1);
  while (i < sql.length) {
    if (backslash && sql[i] === '\\') { i += 2; continue; }
    if (sql[i++] !== quote) continue;
    if (!bracket && sql[i] === quote) { i++; continue; }
    return { kind, end: i, closed: true };
  }
  return { kind, end: sql.length, closed: false };
}

export interface StatementRange {
  from: number;
  to: number;
  codeFrom: number;
  codeTo: number;
}

export function sqlStatementRanges(doc: string, engine: SqlEngineKind): StatementRange[] {
  const ranges: StatementRange[] = [];
  let from = 0;
  let codeFrom = -1;
  let codeTo = 0;
  const finish = (to: number) => {
    if (codeFrom >= 0) ranges.push({ from, to, codeFrom, codeTo });
    from = to;
    codeFrom = -1;
  };
  for (let i = 0; i < doc.length;) {
    if (doc[i] === ';') { finish(++i); continue; }
    if (/\s/.test(doc[i]!)) { i++; continue; }
    const region = sqlRegionAt(doc, i, engine);
    if (region?.kind !== 'comment') {
      if (codeFrom < 0) codeFrom = i;
      codeTo = region?.end ?? i + 1;
    }
    i = region?.end ?? i + 1;
  }
  finish(doc.length);
  return ranges;
}

export interface SqlRunRange {
  doc: string;
  from: number;
  to: number;
}

// Check both ends against the full document, not the possibly valid prefix.
// The semicolon and surrounding comments/whitespace need not be selected.
export function completeWriteRange(range: SqlRunRange, engine: SqlEngineKind, count: number): boolean {
  const { doc, from, to } = range;
  if (from === 0 && to === doc.length) return true;
  const whole = sqlStatementRanges(doc, engine).filter((s) => s.codeTo > from && s.codeFrom < to);
  const selected = sqlStatementRanges(doc.slice(from, to), engine);
  return whole.length === count && selected.length === count && whole.every((s, i) =>
    s.codeFrom === selected[i]!.codeFrom + from && s.codeTo === selected[i]!.codeTo + from,
  );
}
