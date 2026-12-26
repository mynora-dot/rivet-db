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
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'VALUES',
  'SET',
  'RETURNING',
];

const INDENT_CONTINUATION = new Set(['AND', 'OR']);

interface FormatToken {
  kind: 'word' | 'string' | 'ident' | 'comment' | 'punct' | 'ws';
  text: string;
}

function lexForFormat(sql: string): FormatToken[] {
  const tokens: FormatToken[] = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      const start = i;
      while (i < len && /\s/.test(sql[i]!)) i += 1;
      tokens.push({ kind: 'ws', text: sql.slice(start, i) });
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const start = i;
      while (i < len && sql[i] !== '\n') i += 1;
      tokens.push({ kind: 'comment', text: sql.slice(start, i) });
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      tokens.push({ kind: 'comment', text: sql.slice(start, i) });
      continue;
    }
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
        i += 1;
      }
      tokens.push({ kind: 'string', text: sql.slice(start, i) });
      continue;
    }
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
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i]!)) i += 1;
      tokens.push({ kind: 'word', text: sql.slice(start, i) });
      continue;
    }
    tokens.push({ kind: 'punct', text: ch });
    i += 1;
  }
  return tokens;
}

/**
 * Dialect-safe multi-statement SQL formatter that preserves string literals, comments,
 * and quoted identifiers verbatim while normalizing clause line breaks and spacing.
 */
export function formatSqlScript(raw: string): string {
  if (!raw.trim()) return raw;
  const tokens = lexForFormat(raw);
  const nonWs = tokens.filter((t) => t.kind !== 'ws');
  if (nonWs.length === 0) return raw.trim();

  const out: string[] = [];
  let depth = 0;
  let i = 0;

  const pushSpaceIfNeeded = () => {
    if (out.length === 0) return;
    const last = out[out.length - 1]!;
    if (last.endsWith('\n') || last.endsWith(' ') || last.endsWith('(') || last.endsWith('.')) {
      return;
    }
    out.push(' ');
  };

  while (i < nonWs.length) {
    const tok = nonWs[i]!;

    if (tok.kind === 'comment') {
      if (out.length > 0 && !out[out.length - 1]!.endsWith('\n')) {
        out.push('\n');
      }
      out.push(tok.text, '\n');
      i += 1;
      continue;
    }

    if (tok.kind === 'punct') {
      if (tok.text === ';') {
        out.push(';');
        if (i + 1 < nonWs.length) {
          out.push('\n\n');
        }
      } else if (tok.text === ',') {
        out.push(', ');
      } else if (tok.text === '(') {
        const prev = i > 0 ? nonWs[i - 1] : null;
        if (prev && prev.kind === 'word' && !/^(IN|AS|VALUES|OVER|EXISTS|NOT)$/i.test(prev.text)) {
          // Function call: COUNT(*) without space
        } else {
          pushSpaceIfNeeded();
        }
        out.push('(');
        depth += 1;
      } else if (tok.text === ')') {
        depth = Math.max(0, depth - 1);
        out.push(')');
      } else if (tok.text === '.') {
        out.push('.');
      } else {
        pushSpaceIfNeeded();
        out.push(tok.text);
      }
      i += 1;
      continue;
    }

    if (tok.kind === 'word' && depth === 0) {
      // Check multi-word clauses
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
        if (out.length > 0 && !out[out.length - 1]!.endsWith('\n')) {
          out.push('\n');
        }
        out.push(matchedClause);
        i += matchedWordCount;
        continue;
      }
      if (INDENT_CONTINUATION.has(tok.text.toUpperCase())) {
        if (out.length > 0 && !out[out.length - 1]!.endsWith('\n')) {
          out.push('\n  ');
        }
        out.push(tok.text.toUpperCase());
        i += 1;
        continue;
      }
    }

    pushSpaceIfNeeded();
    out.push(tok.text);
    i += 1;
  }

  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
