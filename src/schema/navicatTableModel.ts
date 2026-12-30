import type {
  CheckConstraintDraftDto,
  ColumnDraftDto,
  ForeignKeyMetaDto,
  IndexDraftDto,
  TableOptionsDraftDto,
} from '../ipc/query_v1';
import type { EngineKind } from '../store/connection';

export type NavicatTypeGroup =
  | 'integer'
  | 'decimal'
  | 'string'
  | 'datetime'
  | 'enum'
  | 'binary'
  | 'other';

export interface ParsedColumnType {
  baseType: string;
  length: string;
  decimals: string;
  unsigned: boolean;
  zerofill: boolean;
  enumValues: string;
}

export interface TriggerDraft {
  name: string;
  timing: 'BEFORE' | 'AFTER';
  onInsert: boolean;
  onUpdate: boolean;
  onDelete: boolean;
  body: string;
}

export interface ExtendedColumnMeta {
  virtual?: boolean;
  virtualType?: 'VIRTUAL' | 'STORED';
  virtualExpr?: string;
  charset?: string;
  collation?: string;
  binary?: boolean;
  onUpdateCurrentTimestamp?: boolean;
}

export interface ExtendedIndexMeta {
  indexType?: 'NORMAL' | 'UNIQUE' | 'FULLTEXT' | 'SPATIAL';
  comment?: string;
  keyBlockSize?: string;
  parser?: string;
  invisible?: boolean;
}

export interface ExtendedFkMeta {
  name?: string;
  refSchema?: string;
}

export interface ExtendedCheckMeta {
  notEnforced?: boolean;
}

export interface ExtendedTableOptions extends TableOptionsDraftDto {
  engineName?: string | null;
  tablespace?: string | null;
  rowFormat?: string | null;
  avgRowLength?: string | null;
  maxRows?: string | null;
  minRows?: string | null;
  keyBlockSize?: string | null;
  autoIncrementValue?: string | null;
  partitionBy?: '' | 'HASH' | 'KEY' | 'RANGE' | 'LIST';
  partitionExpr?: string | null;
  partitionCount?: string | null;
}

export const MYSQL_TYPES = [
  'bigint',
  'int',
  'integer',
  'smallint',
  'tinyint',
  'mediumint',
  'varchar',
  'char',
  'text',
  'mediumtext',
  'longtext',
  'decimal',
  'numeric',
  'double',
  'float',
  'datetime',
  'timestamp',
  'date',
  'time',
  'year',
  'json',
  'enum',
  'set',
  'boolean',
  'bit',
  'binary',
  'varbinary',
  'blob',
  'longblob',
];

export const POSTGRES_TYPES = [
  'bigserial',
  'serial',
  'smallserial',
  'bigint',
  'integer',
  'smallint',
  'varchar',
  'char',
  'text',
  'numeric',
  'decimal',
  'double precision',
  'real',
  'boolean',
  'timestamptz',
  'timestamp',
  'date',
  'time',
  'uuid',
  'jsonb',
  'json',
  'bytea',
  'inet',
];

export const SQLITE_TYPES = [
  'integer',
  'text',
  'real',
  'blob',
  'numeric',
  'varchar',
  'bigint',
  'decimal',
  'boolean',
  'datetime',
];

export function getEngineTypeOptions(engine: EngineKind): string[] {
  if (engine === 'mysql') return MYSQL_TYPES;
  if (engine === 'postgres') return POSTGRES_TYPES;
  return SQLITE_TYPES;
}

export function classifyNavicatTypeGroup(baseType: string): NavicatTypeGroup {
  const t = baseType.trim().toLowerCase();
  if (
    ['bigint', 'int', 'integer', 'smallint', 'tinyint', 'mediumint', 'serial', 'bigserial', 'smallserial'].includes(
      t,
    )
  ) {
    return 'integer';
  }
  if (['decimal', 'numeric', 'float', 'double', 'double precision', 'real'].includes(t)) {
    return 'decimal';
  }
  if (['varchar', 'char', 'character varying', 'text', 'mediumtext', 'longtext', 'tinytext'].includes(t)) {
    return 'string';
  }
  if (['datetime', 'timestamp', 'timestamptz', 'date', 'time', 'year'].includes(t)) {
    return 'datetime';
  }
  if (t === 'enum' || t === 'set') {
    return 'enum';
  }
  if (['blob', 'longblob', 'mediumblob', 'tinyblob', 'binary', 'varbinary', 'bytea'].includes(t)) {
    return 'binary';
  }
  return 'other';
}

export function parseColumnDataType(rawType: string): ParsedColumnType {
  const trimmed = (rawType || '').trim();
  if (!trimmed) {
    return {
      baseType: '',
      length: '',
      decimals: '',
      unsigned: false,
      zerofill: false,
      enumValues: '',
    };
  }

  let working = trimmed;
  const unsigned = /\bunsigned\b/i.test(working);
  const zerofill = /\bzerofill\b/i.test(working);
  working = working
    .replace(/\bunsigned\b/gi, '')
    .replace(/\bzerofill\b/gi, '')
    .trim();

  const parenMatch = /^([a-zA-Z][a-zA-Z0-9_ ]*?)\s*\((.*)\)\s*$/.exec(working);
  if (!parenMatch) {
    return {
      baseType: working.toLowerCase(),
      length: '',
      decimals: '',
      unsigned,
      zerofill,
      enumValues: '',
    };
  }

  const baseType = parenMatch[1]!.trim().toLowerCase();
  const inside = parenMatch[2]!.trim();

  if (baseType === 'enum' || baseType === 'set') {
    return {
      baseType,
      length: '',
      decimals: '',
      unsigned,
      zerofill,
      enumValues: inside,
    };
  }

  const parts = inside.split(',').map((p) => p.trim());
  return {
    baseType,
    length: parts[0] ?? '',
    decimals: parts[1] ?? '',
    unsigned,
    zerofill,
    enumValues: '',
  };
}

export function composeColumnDataType(parts: ParsedColumnType, engine: EngineKind): string {
  const base = parts.baseType.trim();
  if (!base) return '';

  const lower = base.toLowerCase();
  let result = base;

  if ((lower === 'enum' || lower === 'set') && parts.enumValues.trim()) {
    result = `${base}(${parts.enumValues.trim()})`;
  } else if (parts.length.trim()) {
    if (parts.decimals.trim()) {
      result = `${base}(${parts.length.trim()},${parts.decimals.trim()})`;
    } else {
      result = `${base}(${parts.length.trim()})`;
    }
  }

  if (engine === 'mysql') {
    const grp = classifyNavicatTypeGroup(lower);
    if (grp === 'integer' || grp === 'decimal') {
      if (parts.unsigned) result += ' UNSIGNED';
      if (parts.zerofill) result += ' ZEROFILL';
    }
  }

  return result;
}

export function defaultLengthForType(baseType: string, engine: EngineKind): { length: string; decimals: string } {
  const t = baseType.trim().toLowerCase();
  if (t === 'varchar' || t === 'char' || t === 'varbinary') return { length: '255', decimals: '' };
  if (t === 'decimal' || t === 'numeric') return { length: '10', decimals: '2' };
  if (engine === 'mysql' && t === 'int') return { length: '11', decimals: '' };
  if (engine === 'mysql' && t === 'bigint') return { length: '20', decimals: '' };
  if (engine === 'mysql' && t === 'tinyint') return { length: '4', decimals: '' };
  return { length: '', decimals: '' };
}

function quoteIdent(engine: EngineKind, ident: string): string {
  if (engine === 'mysql') return `\`${ident.replace(/`/g, '``')}\``;
  return `"${ident.replace(/"/g, '""')}"`;
}

function escapeSqlStr(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

export function buildLiveTablePreviewSql(params: {
  engine: EngineKind;
  schemaName?: string | null;
  tableName: string;
  columns: ColumnDraftDto[];
  extendedByIndex?: Record<number, ExtendedColumnMeta>;
  indexes?: IndexDraftDto[];
  extendedIndexByIdx?: Record<number, ExtendedIndexMeta>;
  foreignKeys?: ForeignKeyMetaDto[];
  extendedFkByIdx?: Record<number, ExtendedFkMeta>;
  checks?: CheckConstraintDraftDto[];
  extendedCheckByIdx?: Record<number, ExtendedCheckMeta>;
  triggers?: TriggerDraft[];
  tableOptions?: ExtendedTableOptions;
}): string {
  const {
    engine,
    schemaName,
    tableName,
    columns,
    extendedByIndex = {},
    indexes = [],
    extendedIndexByIdx = {},
    foreignKeys = [],
    extendedFkByIdx = {},
    checks = [],
    extendedCheckByIdx = {},
    triggers = [],
    tableOptions = {},
  } = params;

  const cleanName = tableName.trim() || 'Untitled';
  const qTbl =
    schemaName && engine !== 'sqlite'
      ? `${quoteIdent(engine, schemaName)}.${quoteIdent(engine, cleanName)}`
      : quoteIdent(engine, cleanName);

  const indexedCols = columns
    .map((col, origIdx) => ({ col, origIdx }))
    .filter(({ col }) => col.name.trim().length > 0);
  const pkCols = indexedCols
    .filter(({ col }) => col.isPrimaryKey)
    .map(({ col }) => quoteIdent(engine, col.name.trim()));

  const lines: string[] = [];

  for (const { col, origIdx } of indexedCols) {
    const ext = extendedByIndex[origIdx] ?? {};
    const qCol = quoteIdent(engine, col.name.trim());
    const typeText = (col.dataType || (engine === 'sqlite' ? 'TEXT' : 'varchar(255)')).trim();
    const parts: string[] = [`  ${qCol} ${typeText}`];

    if (engine === 'mysql' && ext.charset) {
      parts.push(`CHARACTER SET ${ext.charset}`);
    }
    if (engine === 'mysql' && ext.collation) {
      parts.push(`COLLATE ${ext.collation}`);
    } else if (engine === 'postgres' && ext.collation) {
      parts.push(`COLLATE ${quoteIdent(engine, ext.collation)}`);
    }

    if (ext.virtual && ext.virtualExpr?.trim()) {
      const storage = ext.virtualType === 'STORED' ? 'STORED' : engine === 'postgres' ? 'STORED' : 'VIRTUAL';
      parts.push(`GENERATED ALWAYS AS (${ext.virtualExpr.trim()}) ${storage}`);
    }

    if (!col.nullable || col.isPrimaryKey) {
      parts.push('NOT NULL');
    } else if (engine === 'mysql' && !ext.virtual) {
      parts.push('NULL');
    }

    if (!ext.virtual && col.defaultExpr != null && col.defaultExpr.trim() !== '') {
      parts.push(`DEFAULT ${col.defaultExpr.trim()}`);
    }

    if (engine === 'mysql' && ext.onUpdateCurrentTimestamp) {
      parts.push('ON UPDATE CURRENT_TIMESTAMP');
    }

    if (col.autoIncrement) {
      if (engine === 'mysql') {
        parts.push('AUTO_INCREMENT');
      } else if (engine === 'sqlite' && col.isPrimaryKey && pkCols.length === 1) {
        parts.push('PRIMARY KEY AUTOINCREMENT');
      }
    }

    if (engine === 'mysql' && col.comment?.trim()) {
      parts.push(`COMMENT ${escapeSqlStr(col.comment.trim())}`);
    }

    lines.push(parts.join(' '));
  }

  const singleSqliteAutoPk =
    engine === 'sqlite' &&
    pkCols.length === 1 &&
    indexedCols.some(({ col }) => col.isPrimaryKey && col.autoIncrement);

  if (pkCols.length > 0 && !singleSqliteAutoPk) {
    lines.push(`  PRIMARY KEY (${pkCols.join(', ')})`);
  }

  indexes.forEach((ix, i) => {
    const extIdx = extendedIndexByIdx[i] ?? {};
    const colsSql = ix.columns
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => quoteIdent(engine, c))
      .join(', ');
    if (engine === 'mysql') {
      const kw =
        extIdx.indexType === 'FULLTEXT'
          ? 'FULLTEXT INDEX'
          : extIdx.indexType === 'SPATIAL'
            ? 'SPATIAL INDEX'
            : ix.unique || extIdx.indexType === 'UNIQUE'
              ? 'UNIQUE INDEX'
              : 'INDEX';
      const namePart = ix.name.trim() ? ` ${quoteIdent(engine, ix.name.trim())}` : '';
      const using = ix.method && extIdx.indexType !== 'FULLTEXT' ? ` USING ${ix.method.toUpperCase()}` : '';
      const kbs =
        extIdx.keyBlockSize && Number(extIdx.keyBlockSize) > 0
          ? ` KEY_BLOCK_SIZE = ${Number(extIdx.keyBlockSize)}`
          : '';
      const parser = extIdx.parser?.trim() ? ` WITH PARSER ${extIdx.parser.trim()}` : '';
      const comment = extIdx.comment?.trim() ? ` COMMENT ${escapeSqlStr(extIdx.comment.trim())}` : '';
      const vis = extIdx.invisible ? ' INVISIBLE' : '';
      lines.push(`  ${kw}${namePart}(${colsSql})${using}${kbs}${parser}${comment}${vis}`);
    }
  });

  foreignKeys.forEach((fk, i) => {
    if (!fk.fromColumn || !fk.toTable || !fk.toColumn) return;
    const extFk = extendedFkByIdx[i] ?? {};
    const fkName = extFk.name?.trim() || `fk_${cleanName}_${fk.fromColumn}`;
    const refTarget =
      extFk.refSchema?.trim() && engine !== 'sqlite'
        ? `${quoteIdent(engine, extFk.refSchema.trim())}.${quoteIdent(engine, fk.toTable)}`
        : quoteIdent(engine, fk.toTable);
    const onDel = fk.onDelete && fk.onDelete !== 'NO ACTION' ? ` ON DELETE ${fk.onDelete}` : '';
    const onUpd = fk.onUpdate && fk.onUpdate !== 'NO ACTION' ? ` ON UPDATE ${fk.onUpdate}` : '';
    lines.push(
      `  CONSTRAINT ${quoteIdent(engine, fkName)} FOREIGN KEY (${quoteIdent(engine, fk.fromColumn)}) REFERENCES ${refTarget} (${quoteIdent(engine, fk.toColumn)})${onDel}${onUpd}`,
    );
  });

  checks.forEach((chk, i) => {
    if (!chk.expression.trim()) return;
    const extChk = extendedCheckByIdx[i] ?? {};
    const prefix = chk.name.trim() ? `CONSTRAINT ${quoteIdent(engine, chk.name.trim())} ` : '';
    const enforced = engine === 'mysql' && extChk.notEnforced ? ' NOT ENFORCED' : '';
    lines.push(`  ${prefix}CHECK (${chk.expression.trim()})${enforced}`);
  });

  const tailParts: string[] = [];
  if (engine === 'mysql') {
    if (tableOptions.engineName) tailParts.push(`ENGINE = ${tableOptions.engineName}`);
    if (tableOptions.tablespace?.trim()) tailParts.push(`TABLESPACE = ${tableOptions.tablespace.trim()}`);
    if (tableOptions.autoIncrementValue?.trim()) {
      tailParts.push(`AUTO_INCREMENT = ${tableOptions.autoIncrementValue.trim()}`);
    }
    if (tableOptions.charset) tailParts.push(`CHARACTER SET = ${tableOptions.charset}`);
    if (tableOptions.collation) tailParts.push(`COLLATE = ${tableOptions.collation}`);
    if (tableOptions.rowFormat) tailParts.push(`ROW_FORMAT = ${tableOptions.rowFormat}`);
    if (tableOptions.avgRowLength && Number(tableOptions.avgRowLength) > 0) {
      tailParts.push(`AVG_ROW_LENGTH = ${Number(tableOptions.avgRowLength)}`);
    }
    if (tableOptions.maxRows && Number(tableOptions.maxRows) > 0) {
      tailParts.push(`MAX_ROWS = ${Number(tableOptions.maxRows)}`);
    }
    if (tableOptions.minRows && Number(tableOptions.minRows) > 0) {
      tailParts.push(`MIN_ROWS = ${Number(tableOptions.minRows)}`);
    }
    if (tableOptions.keyBlockSize && Number(tableOptions.keyBlockSize) > 0) {
      tailParts.push(`KEY_BLOCK_SIZE = ${Number(tableOptions.keyBlockSize)}`);
    }
    if (tableOptions.comment?.trim()) tailParts.push(`COMMENT = ${escapeSqlStr(tableOptions.comment.trim())}`);
    if (tableOptions.partitionBy && tableOptions.partitionExpr?.trim()) {
      const pCount =
        tableOptions.partitionCount && Number(tableOptions.partitionCount) > 0
          ? ` PARTITIONS ${Number(tableOptions.partitionCount)}`
          : '';
      tailParts.push(
        `\nPARTITION BY ${tableOptions.partitionBy} (${tableOptions.partitionExpr.trim()})${pCount}`,
      );
    }
  }

  const bodyBlock = lines.length > 0 ? `\n${lines.join(',\n')}\n` : '\n';
  const statements: string[] = [
    `CREATE TABLE ${qTbl} (${bodyBlock})${tailParts.length ? ` ${tailParts.join(' ')}` : ''};`,
  ];

  // Non-MySQL indexes as separate CREATE INDEX statements
  if (engine !== 'mysql') {
    indexes.forEach((ix) => {
      if (!ix.name.trim() || ix.columns.length === 0) return;
      const kw = ix.unique ? 'CREATE UNIQUE INDEX' : 'CREATE INDEX';
      const colsSql = ix.columns.map((c) => quoteIdent(engine, c.trim())).join(', ');
      const using = engine === 'postgres' && ix.method ? ` USING ${ix.method}` : '';
      const whereSql = ix.whereClause?.trim() ? ` WHERE ${ix.whereClause.trim()}` : '';
      statements.push(`${kw} ${quoteIdent(engine, ix.name.trim())} ON ${qTbl}${using} (${colsSql})${whereSql};`);
    });
  }

  // PostgreSQL table & column comments
  if (engine === 'postgres') {
    if (tableOptions.comment?.trim()) {
      statements.push(`COMMENT ON TABLE ${qTbl} IS ${escapeSqlStr(tableOptions.comment.trim())};`);
    }
    for (const { col } of indexedCols) {
      if (col.comment?.trim()) {
        statements.push(
          `COMMENT ON COLUMN ${qTbl}.${quoteIdent(engine, col.name.trim())} IS ${escapeSqlStr(col.comment.trim())};`,
        );
      }
    }
  }

  // Triggers
  for (const tr of triggers) {
    if (!tr.name.trim()) continue;
    const events = [
      tr.onInsert ? 'INSERT' : null,
      tr.onUpdate ? 'UPDATE' : null,
      tr.onDelete ? 'DELETE' : null,
    ].filter(Boolean);
    const evSql = events.length > 0 ? events.join(' OR ') : 'INSERT';
    const body = tr.body.trim() || 'BEGIN\n  -- trigger body\nEND;';
    statements.push(
      `CREATE TRIGGER ${quoteIdent(engine, tr.name.trim())}\n${tr.timing} ${evSql} ON ${qTbl}\nFOR EACH ROW\n${body}`,
    );
  }

  return statements.join('\n\n');
}
