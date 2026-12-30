import type { SchemaTableDto } from '../ipc/query_v1';
import type { EngineKind } from '../store/connection';

export interface ConnectionColorPreset {
  id: string;
  label: string;
  hex: string | null;
}

export const CONNECTION_COLOR_PRESETS: ConnectionColorPreset[] = [
  { id: 'none', label: '无颜色', hex: null },
  { id: 'red', label: '红色', hex: '#EF4444' },
  { id: 'orange', label: '橙色', hex: '#F97316' },
  { id: 'yellow', label: '黄色', hex: '#EAB308' },
  { id: 'green', label: '绿色', hex: '#22C55E' },
  { id: 'cyan', label: '青色', hex: '#06B6D4' },
  { id: 'blue', label: '蓝色', hex: '#3B82F6' },
  { id: 'purple', label: '紫色', hex: '#8B5CF6' },
];

export type TableMaintenanceOp = 'analyze' | 'check' | 'optimize' | 'repair';

export function quoteIdent(engine: EngineKind, name: string): string {
  if (engine === 'mysql') {
    return `\`${name.replace(/`/g, '``')}\``;
  }
  return `"${name.replace(/"/g, '""')}"`;
}

export function qualifyTableName(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
): string {
  const qTable = quoteIdent(engine, tableName);
  if (!schema || engine === 'sqlite') return qTable;
  return `${quoteIdent(engine, schema)}.${qTable}`;
}

export function buildCreateDatabaseSql(
  engine: EngineKind,
  dbName: string,
  charset = 'utf8mb4',
  collation = 'utf8mb4_0900_ai_ci',
): string {
  const name = dbName.trim();
  if (engine === 'mysql') {
    const cs = charset.trim() ? ` CHARACTER SET ${charset.trim()}` : '';
    const col = collation.trim() ? ` COLLATE ${collation.trim()}` : '';
    return `CREATE DATABASE ${quoteIdent(engine, name)}${cs}${col};`;
  }
  if (engine === 'postgres') {
    const enc = charset.trim() ? ` WITH ENCODING '${charset.trim().replace(/'/g, "''")}'` : '';
    return `CREATE DATABASE ${quoteIdent(engine, name)}${enc};`;
  }
  return `-- SQLite 数据库由本地文件管理；请在「新建连接」中创建新的 .db 文件。\nATTACH DATABASE '${name.replace(/'/g, "''")}.db' AS ${quoteIdent(engine, name)};`;
}

export function buildAlterDatabaseSql(
  engine: EngineKind,
  dbName: string,
  charset = 'utf8mb4',
  collation = 'utf8mb4_0900_ai_ci',
): string {
  const name = dbName.trim();
  if (engine === 'mysql') {
    const cs = charset.trim() ? ` CHARACTER SET ${charset.trim()}` : '';
    const col = collation.trim() ? ` COLLATE ${collation.trim()}` : '';
    return `ALTER DATABASE ${quoteIdent(engine, name)}${cs}${col};`;
  }
  if (engine === 'postgres') {
    return `ALTER DATABASE ${quoteIdent(engine, name)} SET timezone TO 'UTC';`;
  }
  return `PRAGMA encoding;`;
}

export function buildDropDatabaseSql(engine: EngineKind, dbName: string): string {
  const name = dbName.trim();
  if (engine === 'sqlite') {
    return `DETACH DATABASE ${quoteIdent(engine, name)};`;
  }
  return `DROP DATABASE ${quoteIdent(engine, name)};`;
}

export function buildClearTableSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
): string {
  return `DELETE FROM ${qualifyTableName(engine, schema, tableName)};`;
}

export function buildTruncateTableSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
): string {
  const target = qualifyTableName(engine, schema, tableName);
  if (engine === 'sqlite') {
    return `DELETE FROM ${target};`;
  }
  return `TRUNCATE TABLE ${target};`;
}

export function buildCopyTableSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
  mode: 'structure_and_data' | 'structure_only',
  targetName?: string,
): string {
  const src = qualifyTableName(engine, schema, tableName);
  const dstName = (targetName?.trim() || `${tableName}_copy`);
  const dst = qualifyTableName(engine, schema, dstName);
  if (mode === 'structure_only') {
    if (engine === 'mysql') {
      return `CREATE TABLE ${dst} LIKE ${src};`;
    }
    if (engine === 'postgres') {
      return `CREATE TABLE ${dst} (LIKE ${src} INCLUDING ALL);`;
    }
    return `CREATE TABLE ${dst} AS\nSELECT * FROM ${src}\nWHERE 1 = 0;`;
  }
  if (engine === 'mysql') {
    return `CREATE TABLE ${dst} LIKE ${src};\nINSERT INTO ${dst} SELECT * FROM ${src};`;
  }
  return `CREATE TABLE ${dst} AS\nSELECT * FROM ${src};`;
}

export function buildTableMaintenanceSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
  op: TableMaintenanceOp,
): string {
  const target = qualifyTableName(engine, schema, tableName);
  if (engine === 'mysql') {
    switch (op) {
      case 'analyze':
        return `ANALYZE TABLE ${target};`;
      case 'check':
        return `CHECK TABLE ${target};`;
      case 'optimize':
        return `OPTIMIZE TABLE ${target};`;
      case 'repair':
        return `REPAIR TABLE ${target};`;
    }
  }
  if (engine === 'postgres') {
    switch (op) {
      case 'analyze':
        return `ANALYZE ${target};`;
      case 'check':
        return `SELECT pg_relation_size('${tableName.replace(/'/g, "''")}') AS relation_bytes, pg_total_relation_size('${tableName.replace(/'/g, "''")}') AS total_bytes;`;
      case 'optimize':
        return `VACUUM (ANALYZE) ${target};`;
      case 'repair':
        return `REINDEX TABLE ${target};`;
    }
  }
  switch (op) {
    case 'analyze':
      return `ANALYZE ${target};`;
    case 'check':
      return `PRAGMA integrity_check;`;
    case 'optimize':
      return `VACUUM;`;
    case 'repair':
      return `REINDEX ${target};`;
  }
}

export function buildGrantTemplateSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
): string {
  const target = qualifyTableName(engine, schema, tableName);
  if (engine === 'mysql') {
    return `-- 修改用户名与主机后执行\nGRANT SELECT, INSERT, UPDATE, DELETE ON ${target} TO 'app_user'@'%';\nFLUSH PRIVILEGES;`;
  }
  if (engine === 'postgres') {
    return `-- 修改目标角色名后执行\nGRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${target} TO app_role;`;
  }
  return `-- SQLite 使用操作系统文件权限，不支持 SQL GRANT 语句。\nSELECT * FROM ${target} LIMIT 10;`;
}

export function buildDropColumnSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
  colName: string,
): string {
  return `ALTER TABLE ${qualifyTableName(engine, schema, tableName)} DROP COLUMN ${quoteIdent(engine, colName)};`;
}

export function buildRenameColumnSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
  oldColName: string,
  newColName: string,
): string {
  return `ALTER TABLE ${qualifyTableName(engine, schema, tableName)} RENAME COLUMN ${quoteIdent(engine, oldColName)} TO ${quoteIdent(engine, newColName)};`;
}

export function buildRenameIndexSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
  oldIndexName: string,
  newIndexName: string,
): string {
  if (engine === 'mysql') {
    return `ALTER TABLE ${qualifyTableName(engine, schema, tableName)} RENAME INDEX ${quoteIdent(engine, oldIndexName)} TO ${quoteIdent(engine, newIndexName)};`;
  }
  if (engine === 'postgres') {
    const qualifiedIdx = schema
      ? `${quoteIdent(engine, schema)}.${quoteIdent(engine, oldIndexName)}`
      : quoteIdent(engine, oldIndexName);
    return `ALTER INDEX ${qualifiedIdx} RENAME TO ${quoteIdent(engine, newIndexName)};`;
  }
  return `-- SQLite 不支持直接 RENAME INDEX，请先 DROP INDEX 再重新 CREATE INDEX。\nDROP INDEX ${quoteIdent(engine, oldIndexName)};`;
}

export function buildDropForeignKeySql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
  fkName: string,
): string {
  const target = qualifyTableName(engine, schema, tableName);
  if (engine === 'mysql') {
    return `ALTER TABLE ${target} DROP FOREIGN KEY ${quoteIdent(engine, fkName)};`;
  }
  if (engine === 'postgres') {
    return `ALTER TABLE ${target} DROP CONSTRAINT ${quoteIdent(engine, fkName)};`;
  }
  return `-- SQLite 删除外键需要通过「设计表」重建表结构。`;
}

export function buildCreateCheckTemplateSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
  firstCol = 'id',
): string {
  const target = qualifyTableName(engine, schema, tableName);
  const checkName = `chk_${tableName}_${firstCol}`;
  if (engine === 'sqlite') {
    return `-- SQLite 添加 CHECK 约束建议通过「设计表 -> 检查」可视化完成。`;
  }
  return `ALTER TABLE ${target}\nADD CONSTRAINT ${quoteIdent(engine, checkName)} CHECK (${quoteIdent(engine, firstCol)} IS NOT NULL);`;
}

export function buildCreateTriggerTemplateSql(
  engine: EngineKind,
  schema: string | null | undefined,
  tableName: string,
): string {
  const target = qualifyTableName(engine, schema, tableName);
  const trName = `trg_${tableName}_before_update`;
  if (engine === 'mysql') {
    return `CREATE TRIGGER ${quoteIdent(engine, trName)}\nBEFORE UPDATE ON ${target}\nFOR EACH ROW\nBEGIN\n  -- 在此编写触发器逻辑\nEND;`;
  }
  if (engine === 'postgres') {
    return `CREATE TRIGGER ${quoteIdent(engine, trName)}\nBEFORE UPDATE ON ${target}\nFOR EACH ROW\nEXECUTE FUNCTION your_trigger_fn();`;
  }
  return `CREATE TRIGGER ${quoteIdent(engine, trName)}\nAFTER UPDATE ON ${target}\nBEGIN\n  -- 在此编写触发器逻辑\nEND;`;
}

export function buildSampleInsertSql(
  engine: EngineKind,
  schema: string | null | undefined,
  table: SchemaTableDto,
  rowCount = 3,
): string {
  const target = qualifyTableName(engine, schema, table.name);
  const cols = table.columns.filter((c) => !(c.isPrimaryKey && /int|serial/i.test(c.dataType)));
  const useCols = cols.length > 0 ? cols : table.columns;
  const colList = useCols.map((c) => quoteIdent(engine, c.name)).join(', ');

  const sampleVal = (colName: string, dataType: string, idx: number): string => {
    const dt = dataType.toLowerCase();
    const nm = colName.toLowerCase();
    if (dt.includes('bool')) return idx % 2 === 0 ? 'TRUE' : 'FALSE';
    if (dt.includes('int') || dt.includes('serial')) return String(100 + idx);
    if (dt.includes('dec') || dt.includes('num') || dt.includes('float') || dt.includes('double') || dt.includes('real')) {
      return (99.5 * idx).toFixed(2);
    }
    if (dt.includes('json')) return `'{"sample":true,"seq":${idx}}'`;
    if (dt.includes('timestamp') || dt.includes('datetime')) return `'2026-12-30 12:00:0${idx}'`;
    if (dt.includes('date')) return `'2026-12-30'`;
    if (nm.includes('email')) return `'user${idx}@example.com'`;
    if (nm.includes('status')) return `'active'`;
    return `'sample_${colName}_${idx}'`;
  };

  const rows: string[] = [];
  for (let i = 1; i <= rowCount; i += 1) {
    const vals = useCols.map((c) => sampleVal(c.name, c.dataType || 'TEXT', i)).join(', ');
    rows.push(`  (${vals})`);
  }
  return `-- 自动生成的测试数据脚本 (${table.name})\nINSERT INTO ${target} (${colList})\nVALUES\n${rows.join(',\n')};`;
}

export function buildDataDictionaryMarkdown(params: {
  connName: string;
  engine: EngineKind;
  schema: string;
  tables: SchemaTableDto[];
}): string {
  const { connName, engine, schema, tables } = params;
  const lines: string[] = [
    `# 数据字典 · ${schema}`,
    '',
    `- **连接**: ${connName} (${engine.toUpperCase()})`,
    `- **数据库 / Schema**: \`${schema}\``,
    `- **表数量**: ${tables.length}`,
    '',
    '## 表清单',
    '',
    '| 表名 | 引擎 | 估计行数 | 列数 | 注释 |',
    '| --- | --- | ---: | ---: | --- |',
  ];

  for (const t of tables) {
    lines.push(
      `| \`${t.name}\` | ${t.engine ?? engine.toUpperCase()} | ${t.rowCountEstimate ?? '-'} | ${t.columns.length} | ${(t.comment ?? '').replace(/\|/g, '\\|')} |`,
    );
  }

  for (const t of tables) {
    lines.push('', `## 表 \`${t.name}\``);
    if (t.comment) {
      lines.push('', `> ${t.comment}`);
    }
    lines.push('', '| 列名 | 数据类型 | 主键 | 可空 |');
    lines.push('| --- | --- | :---: | :---: |');
    for (const c of t.columns) {
      lines.push(
        `| \`${c.name}\` | \`${c.dataType || 'TEXT'}\` | ${c.isPrimaryKey ? 'PK' : ''} | ${c.nullable ? 'YES' : 'NO'} |`,
      );
    }
    if (t.foreignKeys && t.foreignKeys.length > 0) {
      lines.push('', '**外键约束**:');
      for (const fk of t.foreignKeys) {
        lines.push(`- \`${fk.fromColumn}\` → \`${fk.toTable}.${fk.toColumn}\`${fk.onDelete ? ` (ON DELETE ${fk.onDelete})` : ''}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export function buildConnectionShareText(conn: {
  name: string;
  engine: EngineKind;
  host?: string | null;
  port?: number | null;
  database: string;
  defaultSchema?: string | null;
  username?: string | null;
  environment: string;
}, schemaOverride?: string | null): string {
  const db = schemaOverride || conn.database;
  if (conn.engine === 'sqlite') {
    return `sqlite://${db}`;
  }
  const scheme = conn.engine === 'postgres' ? 'postgresql' : 'mysql';
  const userPart = conn.username ? `${conn.username}@` : '';
  const host = conn.host || '127.0.0.1';
  const port = conn.port ?? (conn.engine === 'postgres' ? 5432 : 3306);
  const schemaQuery = conn.engine === 'postgres' && conn.defaultSchema ? `?schema=${conn.defaultSchema}` : '';
  return `${scheme}://${userPart}${host}:${port}/${db}${schemaQuery}`;
}
