import type { SchemaColumnDto, ValueEnvelopeV2 } from '../ipc/query_v1';

export type CellEditorKind =
  | 'boolean'
  | 'enum'
  | 'json'
  | 'blob'
  | 'date'
  | 'datetime'
  | 'integer'
  | 'decimal'
  | 'text';

const INT_REGEX = /^-?\d+$/;
const DEC_REGEX = /^-?\d+(?:\.\d+)?$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Extracts ENUM options from MySQL/SQL type definitions like `enum('PENDING','PAID','SHIPPED')`.
 */
export function parseEnumOptions(dataType?: string | null): string[] {
  if (!dataType) return [];
  const m = dataType.match(/^enum\s*\((.+)\)$/i);
  if (!m?.[1]) return [];
  const options: string[] = [];
  const rx = /'((?:''|[^'])*)'/g;
  let hit: RegExpExecArray | null;
  while ((hit = rx.exec(m[1])) !== null) {
    options.push(hit[1]!.replace(/''/g, "'"));
  }
  return options;
}

export function classifyColumnEditorKind(
  colMeta?: SchemaColumnDto,
  cell?: ValueEnvelopeV2,
  colName = '',
): CellEditorKind {
  const dt = (colMeta?.dataType ?? '').trim().toUpperCase();
  const lowerName = colName.toLowerCase();

  if (cell?.kind === 'blob' || dt.includes('BLOB') || dt.includes('BYTEA') || dt.includes('BINARY')) {
    return 'blob';
  }
  if (dt.startsWith('ENUM(') || dt.startsWith('ENUM (')) {
    return 'enum';
  }
  if (dt === 'BOOL' || dt === 'BOOLEAN' || dt === 'TINYINT(1)') {
    return 'boolean';
  }
  if (
    cell?.kind === 'json' ||
    dt.includes('JSON') ||
    lowerName === 'metadata' ||
    lowerName === 'specs' ||
    lowerName.endsWith('_json')
  ) {
    return 'json';
  }
  if (dt === 'DATE') {
    return 'date';
  }
  if (dt.includes('TIMESTAMP') || dt.includes('DATETIME') || cell?.kind === 'timestamp') {
    return 'datetime';
  }
  if (dt.includes('DEC') || dt.includes('NUM') || cell?.kind === 'decimal') {
    return 'decimal';
  }
  if (dt.includes('INT') || cell?.kind === 'int64' || cell?.kind === 'uInt64') {
    return 'integer';
  }
  return 'text';
}

export interface CellValidationResult {
  ok: boolean;
  normalized: string;
  error?: string;
}

/**
 * Validates user cell input before staging an optimistic edit, keeping BIGINT and DECIMAL
 * as exact decimal strings without using JavaScript `Number`.
 */
export function validateTypedCellInput(
  kind: CellEditorKind,
  raw: string,
  isNull: boolean,
  colMeta?: SchemaColumnDto,
): CellValidationResult {
  if (isNull) {
    if (colMeta && !colMeta.nullable) {
      return { ok: false, normalized: '', error: `列 "${colMeta.name}" 不允许为 NULL (NOT NULL)` };
    }
    return { ok: true, normalized: '' };
  }

  const trimmed = raw.trim();

  if (kind === 'integer') {
    if (!INT_REGEX.test(trimmed)) {
      return { ok: false, normalized: raw, error: `无效的整数值 "${raw}"（需为精确整数）` };
    }
    return { ok: true, normalized: trimmed };
  }

  if (kind === 'decimal') {
    if (!DEC_REGEX.test(trimmed)) {
      return { ok: false, normalized: raw, error: `无效的高精度数值 "${raw}"` };
    }
    return { ok: true, normalized: trimmed };
  }

  if (kind === 'boolean') {
    const low = trimmed.toLowerCase();
    if (['true', 'false', '1', '0'].includes(low)) {
      return { ok: true, normalized: low === 'true' || low === '1' ? '1' : '0' };
    }
    return { ok: false, normalized: raw, error: `布尔列仅接受 true / false / 1 / 0` };
  }

  if (kind === 'enum') {
    const allowed = parseEnumOptions(colMeta?.dataType);
    if (allowed.length > 0 && !allowed.includes(raw)) {
      return { ok: false, normalized: raw, error: `值 "${raw}" 不在允许的枚举集合中 (${allowed.join(', ')})` };
    }
    return { ok: true, normalized: raw };
  }

  if (kind === 'json') {
    if (trimmed.length > 0) {
      try {
        JSON.parse(trimmed);
      } catch (err) {
        return {
          ok: false,
          normalized: raw,
          error: `JSON 语法无效: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    return { ok: true, normalized: trimmed };
  }

  if (kind === 'date') {
    if (trimmed && !DATE_REGEX.test(trimmed)) {
      return { ok: false, normalized: raw, error: `日期格式需为 YYYY-MM-DD（收到 "${raw}"）` };
    }
    return { ok: true, normalized: trimmed };
  }

  return { ok: true, normalized: raw };
}
