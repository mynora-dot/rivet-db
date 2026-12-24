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
