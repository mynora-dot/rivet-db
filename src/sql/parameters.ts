export type SqlParamValueType = 'string' | 'number' | 'boolean' | 'null';

export interface SqlParamBinding {
  name: string;
  type: SqlParamValueType;
  value: string;
}

const DECIMAL_OR_INT_RX = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * Extracts unique named SQL parameters (`:param_name` or `{{param_name}}`) while ignoring
 * string literals, comments, quoted identifiers, and PostgreSQL `::type` casts.
 */
export function extractSqlParameters(sql: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    // Line comment
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < len && sql[i] !== '\n') i += 1;
      continue;
    }
    // Block comment
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    // Single-quoted string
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
      continue;
    }
    // Quoted identifier
    if (ch === '"' || ch === '`') {
      const q = ch;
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
      continue;
    }
    // Skip Postgres ::type cast
    if (ch === ':' && sql[i + 1] === ':') {
      i += 2;
      continue;
    }
    // :param_name (must not be preceded by word char or colon)
    if (ch === ':' && (i === 0 || !/[A-Za-z0-9_:]/.test(sql[i - 1]!))) {
      const m = sql.slice(i + 1).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
      if (m) {
        const name = m[1]!;
        if (!seen.has(name)) {
          seen.add(name);
          ordered.push(name);
        }
        i += 1 + name.length;
        continue;
      }
    }
    // {{param_name}}
    if (ch === '{' && sql[i + 1] === '{') {
      const m = sql.slice(i).match(/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/);
      if (m) {
        const name = m[1]!;
        if (!seen.has(name)) {
          seen.add(name);
          ordered.push(name);
        }
        i += m[0].length;
        continue;
      }
    }
    i += 1;
  }

  return ordered;
}

/**
 * Formats a typed parameter binding into a lossless SQL literal without ever converting
 * BIGINT or DECIMAL values through IEEE-754 JavaScript `Number`.
 */
export function formatSqlParamLiteral(binding: SqlParamBinding): string {
  if (binding.type === 'null') return 'NULL';
  if (binding.type === 'boolean') {
    return binding.value.trim().toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
  }
  if (binding.type === 'number') {
    const trimmed = binding.value.trim();
    if (!DECIMAL_OR_INT_RX.test(trimmed)) {
      throw new Error(`参数 :${binding.name} 不是合法的整数或高精度十进制数值：${binding.value}`);
    }
    return trimmed;
  }
  return `'${binding.value.replace(/'/g, "''")}'`;
}

/**
 * Substitutes `:param` and `{{param}}` outside strings/comments/quoted identifiers.
 * Always validates numeric literals strictly to avoid injection and precision loss.
 */
export function bindSqlParameters(
  sql: string,
  bindings: Record<string, SqlParamBinding>,
): string {
  let out = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    if (ch === '-' && sql[i + 1] === '-') {
      const start = i;
      while (i < len && sql[i] !== '\n') i += 1;
      out += sql.slice(start, i);
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      out += sql.slice(start, i);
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
      out += sql.slice(start, i);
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
      out += sql.slice(start, i);
      continue;
    }
    if (ch === ':' && sql[i + 1] === ':') {
      out += '::';
      i += 2;
      continue;
    }
    if (ch === ':' && (i === 0 || !/[A-Za-z0-9_:]/.test(sql[i - 1]!))) {
      const m = sql.slice(i + 1).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
      if (m) {
        const name = m[1]!;
        const b = bindings[name];
        if (!b) throw new Error(`缺少命名参数值：:${name}`);
        out += formatSqlParamLiteral(b);
        i += 1 + name.length;
        continue;
      }
    }
    if (ch === '{' && sql[i + 1] === '{') {
      const m = sql.slice(i).match(/^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/);
      if (m) {
        const name = m[1]!;
        const b = bindings[name];
        if (!b) throw new Error(`缺少模板参数值：{{${name}}}`);
        out += formatSqlParamLiteral(b);
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  return out;
}
