import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import type { SchemaSnapshotDto } from '../ipc/query_v1';

export type SqlEngineKind = 'sqlite' | 'mysql' | 'postgres';

const COMMON_SQL_KEYWORDS = [
  'SELECT', 'DISTINCT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL',
  'AS', 'JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN', 'CROSS JOIN',
  'ON', 'USING', 'GROUP BY', 'HAVING', 'ORDER BY', 'ASC', 'DESC', 'LIMIT', 'OFFSET',
  'UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT', 'WITH', 'RECURSIVE', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'BETWEEN', 'LIKE', 'EXISTS', 'CAST', 'COALESCE', 'NULLIF',
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'INSERT INTO', 'VALUES', 'UPDATE', 'SET',
  'DELETE FROM', 'CREATE TABLE', 'ALTER TABLE', 'DROP TABLE', 'CREATE INDEX',
  'CREATE VIEW', 'EXPLAIN', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT',
];

const ENGINE_EXTRA_KEYWORDS: Record<SqlEngineKind, string[]> = {
  sqlite: ['EXPLAIN QUERY PLAN', 'PRAGMA', 'GLOB', 'INSERT OR REPLACE', 'INSERT OR IGNORE', 'WITHOUT ROWID'],
  postgres: ['ILIKE', 'RETURNING', 'ON CONFLICT', 'DO NOTHING', 'DO UPDATE', 'JSONB', 'TIMESTAMPTZ', 'LATERAL', 'MATERIALIZED'],
  mysql: ['ON DUPLICATE KEY UPDATE', 'INSERT IGNORE', 'SHOW TABLES', 'SHOW CREATE TABLE', 'DESCRIBE', 'STRAIGHT_JOIN', 'JSON_EXTRACT'],
};

/**
 * Extracts table/view alias mappings from FROM / JOIN clauses, e.g.:
 * `FROM orders o JOIN users AS u ON ...` -> `{ o: 'orders', u: 'users' }`
 */
export function extractTableAliases(sql: string): Record<string, string> {
  const aliases: Record<string, string> = {};
  const rx =
    /\b(?:FROM|JOIN)\s+(?:(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))\s*\.\s*)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))(?:\s+(?:AS\s+)?(?:"([^"]+)"|`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*)))?/gi;
  const reserved = new Set([
    'ON', 'WHERE', 'GROUP', 'ORDER', 'LIMIT', 'OFFSET', 'HAVING', 'UNION',
    'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'JOIN', 'SET', 'VALUES', 'USING',
    'EXCEPT', 'INTERSECT', 'WINDOW', 'FETCH', 'FOR', 'RETURNING',
  ]);

  let m: RegExpExecArray | null;
  while ((m = rx.exec(sql)) !== null) {
    const tableName = (m[4] || m[5] || m[6] || '').trim();
    const alias = (m[7] || m[8] || m[9] || '').trim();
    if (!tableName) continue;
    const lowerTable = tableName.toLowerCase();
    aliases[lowerTable] = tableName;
    if (alias && !reserved.has(alias.toUpperCase())) {
      aliases[alias.toLowerCase()] = tableName;
    }
  }
  return aliases;
}

/**
 * Builds CodeMirror completion items given the active `SchemaSnapshotDto`, engine dialect,
 * full SQL document, and cursor offset.
 */
export function buildSchemaCompletions(
  snapshot: SchemaSnapshotDto | null | undefined,
  engine: SqlEngineKind,
  docText: string,
  cursorPos: number,
): { from: number; options: Completion[] } | null {
  const before = docText.slice(0, cursorPos);

  // 1. Qualified dot completion: `alias.col` or `table.col` or `schema.table`
  const dotMatch = before.match(/(?:["`]?([A-Za-z_][A-Za-z0-9_$]*)["`]?)\.([A-Za-z0-9_$]*)$/);
  if (dotMatch) {
    const qualifier = dotMatch[1] ?? '';
    const prefix = dotMatch[2] ?? '';
    const from = cursorPos - prefix.length;
    const options: Completion[] = [];

    if (snapshot) {
      const aliases = extractTableAliases(docText);
      const resolvedName = (aliases[qualifier.toLowerCase()] ?? qualifier).toLowerCase();

      // Match table columns
      const table = snapshot.tables.find((t) => t.name.toLowerCase() === resolvedName);
      if (table) {
        for (const col of table.columns) {
          options.push({
            label: col.name,
            type: 'property',
            detail: `${col.dataType}${col.isPrimaryKey ? ' · PK' : ''}`,
            info: `${table.name}.${col.name} (${col.dataType}${col.nullable ? ', NULL' : ', NOT NULL'})`,
            boost: col.isPrimaryKey ? 90 : 80,
          });
        }
      }

      // Match view columns
      const view = (snapshot.views ?? []).find((v) => v.name.toLowerCase() === resolvedName);
      if (view) {
        for (const col of view.columns) {
          options.push({
            label: col.name,
            type: 'property',
            detail: `${col.dataType} · VIEW`,
            info: `${view.name}.${col.name} (${col.dataType})`,
            boost: 75,
          });
        }
      }

      // Match schema -> tables & views & routines
      const lowerQual = qualifier.toLowerCase();
      for (const t of snapshot.tables) {
        if ((t.schema ?? '').toLowerCase() === lowerQual) {
          options.push({
            label: t.name,
            type: 'class',
            detail: `TABLE (${t.columns.length} cols)`,
            boost: 70,
          });
        }
      }
      for (const v of snapshot.views ?? []) {
        if ((v.schema ?? '').toLowerCase() === lowerQual) {
          options.push({
            label: v.name,
            type: 'interface',
            detail: v.isMaterialized ? 'MATVIEW' : 'VIEW',
            boost: 68,
          });
        }
      }
      for (const r of snapshot.routines ?? []) {
        if ((r.schema ?? '').toLowerCase() === lowerQual) {
          options.push({
            label: r.name,
            type: 'function',
            detail: `${r.kind.toUpperCase()}${r.returnType ? ` → ${r.returnType}` : ''}`,
            apply: `${r.name}()`,
            boost: 60,
          });
        }
      }
    }

    if (options.length === 0) return null;
    return { from, options };
  }

  // 2. General identifier / keyword completion
  const wordMatch = before.match(/([A-Za-z_][A-Za-z0-9_$]*)$/);
  if (!wordMatch) return null;
  const word = wordMatch[1] ?? '';
  if (word.length < 1) return null;
  const from = cursorPos - word.length;
  const options: Completion[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: Completion) => {
    const key = `${item.type ?? ''}:${item.label.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    options.push(item);
  };

  if (snapshot) {
    const aliases = extractTableAliases(docText);
    const activeTables = new Set(Object.values(aliases).map((t) => t.toLowerCase()));

    for (const s of snapshot.schemas ?? []) {
      pushUnique({ label: s, type: 'namespace', detail: 'SCHEMA', boost: 55 });
    }

    for (const t of snapshot.tables) {
      pushUnique({
        label: t.name,
        type: 'class',
        detail: `TABLE${t.schema ? ` · ${t.schema}` : ''}`,
        info: `${t.columns.length} 列${t.rowCountEstimate != null ? ` · ~${t.rowCountEstimate} 行` : ''}`,
        boost: 85,
      });
      const colBoost = activeTables.has(t.name.toLowerCase()) ? 78 : 50;
      for (const col of t.columns) {
        pushUnique({
          label: col.name,
          type: 'property',
          detail: `${t.name}.${col.dataType}${col.isPrimaryKey ? ' · PK' : ''}`,
          boost: colBoost,
        });
      }
    }

    for (const v of snapshot.views ?? []) {
      pushUnique({
        label: v.name,
        type: 'interface',
        detail: v.isMaterialized ? 'MATVIEW' : 'VIEW',
        boost: 80,
      });
      for (const col of v.columns) {
        pushUnique({
          label: col.name,
          type: 'property',
          detail: `${v.name}.${col.dataType}`,
          boost: 45,
        });
      }
    }

    for (const r of snapshot.routines ?? []) {
      pushUnique({
        label: r.name,
        type: 'function',
        detail: `${r.kind.toUpperCase()}${r.returnType ? ` → ${r.returnType}` : ''}`,
        boost: 65,
      });
    }
  }

  for (const kw of [...COMMON_SQL_KEYWORDS, ...ENGINE_EXTRA_KEYWORDS[engine]]) {
    pushUnique({
      label: kw,
      type: 'keyword',
      detail: 'SQL',
      boost: 30,
    });
  }

  return { from, options };
}

export function createSchemaCompletionSource(
  getSnapshot: () => SchemaSnapshotDto | null | undefined,
  getEngine: () => SqlEngineKind,
) {
  return (context: CompletionContext): CompletionResult | null => {
    const docText = context.state.doc.toString();
    const res = buildSchemaCompletions(getSnapshot(), getEngine(), docText, context.pos);
    if (!res) return null;
    if (!context.explicit && res.from === context.pos && !docText.slice(0, context.pos).endsWith('.')) {
      return null;
    }
    return {
      from: res.from,
      options: res.options,
      validFor: /^[A-Za-z0-9_$]*$/,
    };
  };
}
