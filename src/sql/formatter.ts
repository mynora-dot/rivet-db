export type SqlFormatMode = 'standard' | 'expanded' | 'compact';

export interface SqlFormatOptions {
  mode?: SqlFormatMode;
  indent?: string;
  keywordCase?: 'upper' | 'lower' | 'preserve';
}

const NEWLINE_CLAUSES = [
  'UNION ALL',
  'LEFT OUTER JOIN',
  'RIGHT OUTER JOIN',
  'FULL OUTER JOIN',
  'INNER JOIN',
  'LEFT JOIN',
  'RIGHT JOIN',
  'FULL JOIN',
  'CROSS JOIN',
  'ORDER BY',
  'GROUP BY',
  'INSERT INTO',
  'DELETE FROM',
  'ON CONFLICT',
  'ON DUPLICATE KEY UPDATE',
  'CREATE TABLE',
  'ALTER TABLE',
  'DROP TABLE',
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'VALUES',
  'SET',
  'RETURNING',
  'WITH',
];

const INDENT_CONTINUATION = new Set(['AND', 'OR', 'ON']);

const UPPERCASE_KEYWORDS = new Set([
  'SELECT',
  'DISTINCT',
  'ALL',
  'FROM',
  'WHERE',
  'AS',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'CROSS',
  'ON',
  'USING',
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'NULL',
  'TRUE',
  'FALSE',
  'BETWEEN',
  'LIKE',
  'ILIKE',
  'EXISTS',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'GROUP',
  'BY',
  'HAVING',
  'ORDER',
  'ASC',
  'DESC',
  'NULLS',
  'FIRST',
  'LAST',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'WITH',
  'RECURSIVE',
  'INSERT',
  'INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'RETURNING',
  'CREATE',
  'ALTER',
  'DROP',
  'TABLE',
  'VIEW',
  'INDEX',
  'TRIGGER',
  'IF',
  'PRIMARY',
  'KEY',
  'FOREIGN',
  'REFERENCES',
  'UNIQUE',
  'CHECK',
  'DEFAULT',
  'CONSTRAINT',
  'CASCADE',
  'RESTRICT',
  'CONFLICT',
  'DO',
  'NOTHING',
  'OVER',
  'PARTITION',
  'CAST',
  'COALESCE',
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
]);

const FUNCTION_LIKE_KEYWORDS = new Set([
  'IN',
  'AS',
  'VALUES',
  'OVER',
  'EXISTS',
  'NOT',
  'AND',
  'OR',
  'ON',
  'WHERE',
  'SET',
  'SELECT',
  'FROM',
  'WHEN',
  'THEN',
  'ELSE',
  'CASE',
  'RETURN',
  'RETURNING',
]);

const MULTI_CHAR_OPS = [
  '<=>',
  '->>',
  '#>>',
  '<=',
  '>=',
  '<>',
  '!=',
  '::',
  '||',
  '->',
  '#>',
  '@>',
  '<@',
  '?&',
  '?|',
  ':=',
  '&&',
];

const NO_SPACE_AROUND_OPS = new Set(['::', '->', '->>', '#>', '#>>']);

type FormatTokenKind =
  | 'word'
  | 'number'
  | 'param'
  | 'string'
  | 'ident'
  | 'comment'
  | 'operator'
  | 'punct'
  | 'ws';

interface FormatToken {
  kind: FormatTokenKind;
  text: string;
}

function lexForFormat(sql: string): FormatToken[] {
  const tokens: FormatToken[] = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;

    // 1. Whitespace
    if (/\s/.test(ch)) {
      const start = i;
      while (i < len && /\s/.test(sql[i]!)) i += 1;
      tokens.push({ kind: 'ws', text: sql.slice(start, i) });
      continue;
    }

    // 2. Line comment (-- ...)
    if (ch === '-' && sql[i + 1] === '-') {
      const start = i;
      while (i < len && sql[i] !== '\n') i += 1;
      tokens.push({ kind: 'comment', text: sql.slice(start, i) });
      continue;
    }

    // 3. Block comment (/* ... */)
    if (ch === '/' && sql[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      tokens.push({ kind: 'comment', text: sql.slice(start, i) });
      continue;
    }

    // 4. Single-quoted string ('...')
    if (ch === "'") {
      const start = i;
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
        if (sql[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        i += 1;
      }
      tokens.push({ kind: 'string', text: sql.slice(start, i) });
      continue;
    }

    // 5. Quoted identifiers ("...", `...`, [...])
    if (ch === '"' || ch === '`') {
      const q = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (sql[i] === q) {
          if (sql[i + 1] === q) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: 'ident', text: sql.slice(start, i) });
      continue;
    }
    if (ch === '[') {
      const start = i;
      i += 1;
      while (i < len && sql[i] !== ']') i += 1;
      i = Math.min(len, i + 1);
      tokens.push({ kind: 'ident', text: sql.slice(start, i) });
      continue;
    }

    // 6. Template parameter ({{param_name}})
    if (ch === '{' && sql[i + 1] === '{') {
      const closeIdx = sql.indexOf('}}', i + 2);
      if (closeIdx !== -1) {
        tokens.push({ kind: 'param', text: sql.slice(i, closeIdx + 2) });
        i = closeIdx + 2;
        continue;
      }
    }

    // 7. PostgreSQL dollar-quoted string ($$...$$ or $tag$...$tag$) or positional param ($1)
    if (ch === '$') {
      if (i + 1 < len && /[0-9]/.test(sql[i + 1]!)) {
        const start = i;
        i += 1;
        while (i < len && /[0-9]/.test(sql[i]!)) i += 1;
        tokens.push({ kind: 'param', text: sql.slice(start, i) });
        continue;
      }
      const nextDollar = sql.indexOf('$', i + 1);
      if (nextDollar !== -1) {
        const inner = sql.slice(i + 1, nextDollar);
        if (inner.length === 0 || /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
          const tag = sql.slice(i, nextDollar + 1);
          const endTag = sql.indexOf(tag, nextDollar + 1);
          if (endTag !== -1) {
            tokens.push({ kind: 'string', text: sql.slice(i, endTag + tag.length) });
            i = endTag + tag.length;
            continue;
          }
        }
      }
    }

    // 8. Named parameter (:param) — skip PostgreSQL cast `::`
    if (ch === ':' && sql[i + 1] !== ':' && i + 1 < len && /[A-Za-z_]/.test(sql[i + 1]!)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_]/.test(sql[i]!)) i += 1;
      tokens.push({ kind: 'param', text: sql.slice(start, i) });
      continue;
    }

    // 9. Numeric literals (integers, decimals, scientific notation, hex literals)
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(sql[i + 1]!))) {
      const start = i;
      if (ch === '0' && (sql[i + 1] === 'x' || sql[i + 1] === 'X')) {
        i += 2;
        while (i < len && /[0-9a-fA-F]/.test(sql[i]!)) i += 1;
      } else {
        while (i < len && /[0-9]/.test(sql[i]!)) i += 1;
        if (sql[i] === '.' && i + 1 < len && /[0-9]/.test(sql[i + 1]!)) {
          i += 1;
          while (i < len && /[0-9]/.test(sql[i]!)) i += 1;
        }
        if ((sql[i] === 'e' || sql[i] === 'E') && i + 1 < len) {
          let expEnd = i + 1;
          if (sql[expEnd] === '+' || sql[expEnd] === '-') expEnd += 1;
          if (expEnd < len && /[0-9]/.test(sql[expEnd]!)) {
            i = expEnd;
            while (i < len && /[0-9]/.test(sql[i]!)) i += 1;
          }
        }
      }
      tokens.push({ kind: 'number', text: sql.slice(start, i) });
      continue;
    }

    // 10. Multi-character SQL operators
    let matchedOp: string | null = null;
    for (const op of MULTI_CHAR_OPS) {
      if (sql.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push({ kind: 'operator', text: matchedOp });
      i += matchedOp.length;
      continue;
    }

    // 11. Words / keywords / identifiers
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i]!)) i += 1;
      tokens.push({ kind: 'word', text: sql.slice(start, i) });
      continue;
    }

    // 12. Single-character punctuation or operator
    tokens.push({ kind: 'punct', text: ch });
    i += 1;
  }

  return tokens;
}

function applyKeywordCase(
  word: string,
  prev: FormatToken | null,
  keywordCase: 'upper' | 'lower' | 'preserve',
): string {
  if (keywordCase === 'preserve') return word;
  // Never change casing of a column/member right after `.` (e.g. `o.status`, `o.order`)
  if (prev && prev.kind === 'punct' && prev.text === '.') return word;
  const upper = word.toUpperCase();
  if (!UPPERCASE_KEYWORDS.has(upper)) return word;
  return keywordCase === 'upper' ? upper : word.toLowerCase();
}

function countTopLevelCommasBeforeClause(nonWs: FormatToken[], startIdx: number): number {
  let depth = 0;
  let commas = 0;
  for (let k = startIdx; k < nonWs.length; k += 1) {
    const t = nonWs[k]!;
    if (t.kind === 'punct') {
      if (t.text === '(') depth += 1;
      else if (t.text === ')') depth = Math.max(0, depth - 1);
      else if (t.text === ';' && depth === 0) break;
      else if (t.text === ',' && depth === 0) commas += 1;
    } else if (t.kind === 'word' && depth === 0) {
      const u = t.text.toUpperCase();
      if (u === 'FROM' || u === 'WHERE' || u === 'UNION' || u === 'INTO' || u === 'LIMIT') {
        break;
      }
    }
  }
  return commas;
}

function isUnarySignContext(prev: FormatToken | null): boolean {
  if (!prev) return true;
  if (prev.kind === 'operator') return true;
  if (prev.kind === 'punct') {
    return ['(', ',', '=', '<', '>', '+', '-', '*', '/', '%'].includes(prev.text);
  }
  if (prev.kind === 'word') {
    return /^(SELECT|WHERE|AND|OR|ON|HAVING|LIMIT|OFFSET|VALUES|SET|RETURN|CASE|WHEN|THEN|ELSE|IN|BETWEEN|LIKE)$/i.test(
      prev.text,
    );
  }
  return false;
}

/**
 * Minifies SQL into a single clean statement per line while preserving strings,
 * quoted identifiers, numbers, operators, and comments safely.
 */
export function minifySqlScript(raw: string): string {
  if (!raw.trim()) return raw;
  const tokens = lexForFormat(raw);
  const nonWs = tokens.filter((t) => t.kind !== 'ws');
  if (nonWs.length === 0) return raw.trim();

  const out: string[] = [];
  for (let i = 0; i < nonWs.length; i += 1) {
    const tok = nonWs[i]!;
    const prev = i > 0 ? nonWs[i - 1]! : null;
    if (tok.kind === 'comment') {
      if (out.length > 0 && !out[out.length - 1]!.endsWith('\n')) out.push('\n');
      out.push(tok.text, '\n');
      continue;
    }
    if (tok.kind === 'punct') {
      if (tok.text === ';') {
        out.push(';');
        if (i + 1 < nonWs.length) out.push('\n');
        continue;
      }
      if (tok.text === ',') {
        out.push(', ');
        continue;
      }
      if (tok.text === '.') {
        out.push('.');
        continue;
      }
      if (tok.text === ')') {
        out.push(')');
        continue;
      }
      if (tok.text === '(') {
        const attach =
          prev && prev.kind === 'word' && !FUNCTION_LIKE_KEYWORDS.has(prev.text.toUpperCase());
        if (!attach && out.length > 0 && !/[\s(.]$/.test(out[out.length - 1]!)) {
          out.push(' ');
        }
        out.push('(');
        continue;
      }
    }
    if (tok.kind === 'operator' && NO_SPACE_AROUND_OPS.has(tok.text)) {
      out.push(tok.text);
      continue;
    }
    const prevNoSpace =
      prev &&
      ((prev.kind === 'punct' && (prev.text === '(' || prev.text === '.')) ||
        (prev.kind === 'operator' && NO_SPACE_AROUND_OPS.has(prev.text)));
    if (!prevNoSpace && out.length > 0 && !/[\s(\n]$/.test(out[out.length - 1]!)) {
      out.push(' ');
    }
    out.push(tok.text);
  }
  return out.join('').replace(/[ \t]+\n/g, '\n').trim();
}

/**
 * Navicat-grade dialect-safe multi-statement SQL formatter:
 * - Preserves numbers (including 19-digit BIGINT & 38-digit DECIMAL), named params (`:p`, `{{p}}`, `$1`),
 *   multi-char operators (`>=`, `!=`, `::`, `->>`), string literals, quoted identifiers, and comments verbatim.
 * - Normalizes SQL keyword casing and clause line breaks (`SELECT`, `FROM`, `JOIN`, `ON`, `WHERE`, `AND/OR`, `ORDER BY`, `LIMIT`).
 * - Expands multi-column `SELECT` / `SET` lists cleanly with indentation in `standard` (>= 4 cols) or `expanded` mode.
 */
export function formatSqlScript(raw: string, options: SqlFormatOptions = {}): string {
  if (!raw.trim()) return raw;
  const mode = options.mode ?? 'standard';
  if (mode === 'compact') {
    return minifySqlScript(raw);
  }
  const indent = options.indent ?? '  ';
  const keywordCase = options.keywordCase ?? 'upper';

  const tokens = lexForFormat(raw);
  const nonWs = tokens.filter((t) => t.kind !== 'ws');
  if (nonWs.length === 0) return raw.trim();

  const out: string[] = [];
  let depth = 0;
  let activeClause = '';
  let expandCurrentList = false;
  let i = 0;

  const lastChunk = () => (out.length > 0 ? out[out.length - 1]! : '');
  const endsWithNewline = () => lastChunk().endsWith('\n');

  const pushSpaceIfNeeded = (prevTok: FormatToken | null) => {
    if (out.length === 0) return;
    const last = lastChunk();
    if (
      last.endsWith('\n') ||
      last.endsWith(' ') ||
      last.endsWith('(') ||
      last.endsWith('.')
    ) {
      return;
    }
    if (prevTok && prevTok.kind === 'operator' && NO_SPACE_AROUND_OPS.has(prevTok.text)) {
      return;
    }
    if (
      prevTok &&
      prevTok.kind === 'punct' &&
      (prevTok.text === '-' || prevTok.text === '+') &&
      isUnarySignContext(i >= 2 ? nonWs[i - 2]! : null)
    ) {
      return;
    }
    out.push(' ');
  };

  while (i < nonWs.length) {
    const tok = nonWs[i]!;
    const prev = i > 0 ? nonWs[i - 1]! : null;

    if (tok.kind === 'comment') {
      if (out.length > 0 && !endsWithNewline()) {
        out.push('\n');
      }
      out.push(tok.text, '\n');
      i += 1;
      continue;
    }

    if (tok.kind === 'operator') {
      if (NO_SPACE_AROUND_OPS.has(tok.text)) {
        out.push(tok.text);
      } else {
        pushSpaceIfNeeded(prev);
        out.push(tok.text);
      }
      i += 1;
      continue;
    }

    if (tok.kind === 'punct') {
      if (tok.text === ';') {
        out.push(';');
        depth = 0;
        activeClause = '';
        expandCurrentList = false;
        if (i + 1 < nonWs.length) {
          out.push('\n\n');
        }
      } else if (tok.text === ',') {
        if (depth === 0 && expandCurrentList) {
          out.push(`,\n${indent}`);
        } else {
          out.push(', ');
        }
      } else if (tok.text === '(') {
        const attachToFn =
          prev &&
          prev.kind === 'word' &&
          !FUNCTION_LIKE_KEYWORDS.has(prev.text.toUpperCase());
        if (!attachToFn) {
          pushSpaceIfNeeded(prev);
        }
        out.push('(');
        depth += 1;
      } else if (tok.text === ')') {
        depth = Math.max(0, depth - 1);
        out.push(')');
      } else if (tok.text === '.') {
        out.push('.');
      } else if (tok.text === '*' && prev && prev.kind === 'punct' && (prev.text === '(' || prev.text === '.')) {
        out.push('*');
      } else {
        pushSpaceIfNeeded(prev);
        out.push(tok.text);
      }
      i += 1;
      continue;
    }

    if (tok.kind === 'word' && depth === 0) {
      let matchedClause: string | null = null;
      let matchedWordCount = 0;
      for (const clause of NEWLINE_CLAUSES) {
        const parts = clause.split(' ');
        if (i + parts.length <= nonWs.length) {
          let ok = true;
          for (let k = 0; k < parts.length; k += 1) {
            const candidate = nonWs[i + k]!;
            if (candidate.kind !== 'word' || candidate.text.toUpperCase() !== parts[k]) {
              ok = false;
              break;
            }
          }
          if (ok) {
            matchedClause = clause;
            matchedWordCount = parts.length;
            break;
          }
        }
      }

      if (matchedClause) {
        if (out.length > 0 && !endsWithNewline()) {
          out.push('\n');
        }
        const formattedClause =
          keywordCase === 'lower'
            ? matchedClause.toLowerCase()
            : keywordCase === 'preserve'
              ? nonWs
                  .slice(i, i + matchedWordCount)
                  .map((t) => t.text)
                  .join(' ')
              : matchedClause;
        out.push(formattedClause);
        activeClause = matchedClause;
        i += matchedWordCount;

        if (matchedClause === 'SELECT' || matchedClause === 'SET') {
          const commaCount = countTopLevelCommasBeforeClause(nonWs, i);
          expandCurrentList = mode === 'expanded' ? commaCount >= 1 : commaCount >= 3;
          if (expandCurrentList) {
            out.push(`\n${indent}`);
          }
        } else {
          expandCurrentList = false;
        }
        continue;
      }

      const upper = tok.text.toUpperCase();
      if (INDENT_CONTINUATION.has(upper)) {
        if (out.length > 0 && !endsWithNewline()) {
          out.push(`\n${indent}`);
        } else if (endsWithNewline()) {
          out.push(indent);
        }
        const kw =
          keywordCase === 'lower'
            ? tok.text.toLowerCase()
            : keywordCase === 'preserve'
              ? tok.text
              : upper;
        out.push(kw);
        i += 1;
        continue;
      }

      // Indent CASE WHEN / ELSE nicely when inside SELECT/WHERE
      if (upper === 'WHEN' || upper === 'ELSE') {
        if (activeClause === 'SELECT' && expandCurrentList) {
          out.push(`\n${indent}${indent}`);
        } else {
          pushSpaceIfNeeded(prev);
        }
        out.push(applyKeywordCase(tok.text, prev, keywordCase));
        i += 1;
        continue;
      }
    }

    pushSpaceIfNeeded(prev);
    if (tok.kind === 'word') {
      out.push(applyKeywordCase(tok.text, prev, keywordCase));
    } else {
      out.push(tok.text);
    }
    i += 1;
  }

  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
