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
): SqlStatementRange | null {
  const len = doc.length;
  if (len === 0) return null;

  const segments: Array<{ rawStart: number; rawEnd: number }> = [];
  let segStart = 0;
  let i = 0;
  let quote: "'" | '"' | '`' | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < len) {
    const ch = doc[i]!;
    const next = doc[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      i += 1;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        if (next === quote) {
          i += 2;
          continue;
        }
        quote = null;
      } else if (ch === '\\' && quote !== '`' && i + 1 < len) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === ';') {
      segments.push({ rawStart: segStart, rawEnd: i + 1 });
      segStart = i + 1;
      i += 1;
      continue;
    }
    i += 1;
  }

  if (segStart < len) {
    segments.push({ rawStart: segStart, rawEnd: len });
  }

  const trimmed = segments
    .map(({ rawStart, rawEnd }) => {
      let s = rawStart;
      let e = rawEnd;
      while (s < e && /\s/.test(doc[s]!)) s += 1;
      while (e > s && /\s/.test(doc[e - 1]!)) e -= 1;
      return { rawStart, rawEnd, from: s, to: e, text: doc.slice(s, e) };
    })
    .filter((seg) => seg.text.length > 0);

  if (trimmed.length === 0) return null;

  const clamped = Math.max(0, Math.min(cursorOffset, len));
  // Prefer the statement whose raw span contains the cursor
  const direct = trimmed.find((seg) => clamped >= seg.rawStart && clamped <= seg.rawEnd);
  if (direct) {
    return { from: direct.from, to: direct.to, text: direct.text };
  }
  // Fallback to the nearest preceding statement (e.g. cursor on trailing blank lines after `;`)
  for (let idx = trimmed.length - 1; idx >= 0; idx -= 1) {
    if (clamped >= trimmed[idx]!.from) {
      const target = trimmed[idx]!;
      return { from: target.from, to: target.to, text: target.text };
    }
  }
  const first = trimmed[0]!;
  return { from: first.from, to: first.to, text: first.text };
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
