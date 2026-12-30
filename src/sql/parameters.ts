import type { SqlEngineKind } from './completion';
import { sqlRegionAt } from './lexical.ts';

export type SqlParamValueType = 'string' | 'number' | 'boolean' | 'null';

export interface SqlParamBinding {
  name: string;
  type: SqlParamValueType;
  value: string;
}

const DECIMAL_OR_INT_RX = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

// Extraction and substitution intentionally walk the same source offsets.
function* parameters(sql: string, engine: SqlEngineKind) {
  const token = /:([A-Za-z_][A-Za-z0-9_]*)|\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/y;
  for (let i = 0; i < sql.length;) {
    const region = sqlRegionAt(sql, i, engine);
    if (region) { i = region.end; continue; }
    const next = sql[i];
    if ((next !== ':' && next !== '{') || (next === ':' && /[A-Za-z0-9_:]/.test(sql[i - 1] ?? ''))) {
      i++;
      continue;
    }
    token.lastIndex = i;
    const match = token.exec(sql);
    if (!match) { i++; continue; }
    yield { from: i, to: token.lastIndex, name: (match[1] ?? match[2])! };
    i = token.lastIndex;
  }
}

export function extractSqlParameters(sql: string, engine: SqlEngineKind = 'postgres'): string[] {
  return [...new Set(Array.from(parameters(sql, engine), ({ name }) => name))];
}

/**
 * Formats a typed parameter binding into a lossless SQL literal without ever converting
 * BIGINT or DECIMAL values through IEEE-754 JavaScript `Number`.
 */
export function formatSqlParamLiteral(binding: SqlParamBinding, engine: SqlEngineKind = 'postgres'): string {
  if (binding.type === 'null') return 'NULL';
  if (binding.type === 'boolean') {
    return binding.value.trim().toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
  }
  if (binding.type === 'number') {
    const trimmed = binding.value.trim();
    if (!DECIMAL_OR_INT_RX.test(trimmed)) {
      throw new Error(`参数 :${binding.name} 不是合法的整数或高精度十进制数值：${binding.value}`);
    }
    // A negative parameter after subtraction must never form a -- comment.
    return /^[+-]/.test(trimmed) ? `(${trimmed})` : trimmed;
  }
  if (binding.value.includes('\0')) throw new Error(`参数 :${binding.name} 含有空字符`);
  // MySQL backslash handling depends on sql_mode. Hex preserves the exact UTF-8 bytes in either mode.
  if (engine === 'mysql' && binding.value.includes('\\')) {
    const hex = Array.from(new TextEncoder().encode(binding.value), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `CONVERT(X'${hex}' USING utf8mb4)`;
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
  engine: SqlEngineKind = 'postgres',
): string {
  let out = '';
  let pos = 0;
  for (const { from, to, name } of parameters(sql, engine)) {
    const binding = Object.prototype.hasOwnProperty.call(bindings, name) ? bindings[name] : null;
    if (!binding) throw new Error(`缺少命名参数值：:${name}`);
    const literal = formatSqlParamLiteral(binding, engine);
    out += sql.slice(pos, from) + literal;
    pos = to;
  }
  return out + sql.slice(pos);
}
