import type {
  SchemaIndexDto,
  SchemaObjectDetailDto,
  SchemaObjectKindDto,
  SchemaRoutineDto,
  SchemaSnapshotDto,
  SchemaTableDto,
  SchemaTriggerDto,
  SchemaViewDto,
} from '../ipc/query_v1';

export type ObjectCategoryKey = 'tables' | 'views' | 'indexes' | 'triggers' | 'routines';

export interface SearchableObjectEntry {
  key: string;
  schema: string;
  kind: SchemaObjectKindDto;
  name: string;
  tableName?: string;
  matchHint?: string;
}

export interface SchemaBucket {
  schema: string;
  tables: Array<SchemaTableDto & { matchHint?: string }>;
  views: Array<SchemaViewDto & { matchHint?: string }>;
  indexes: Array<SchemaIndexDto & { matchHint?: string }>;
  triggers: Array<SchemaTriggerDto & { matchHint?: string }>;
  routines: Array<SchemaRoutineDto & { matchHint?: string }>;
}

const DEFAULT_SCHEMA_BY_ENGINE = (engine?: string) =>
  engine === 'sqlite' ? 'main' : engine === 'postgres' ? 'public' : 'default';

export function groupSnapshotBySchema(
  snapshot: SchemaSnapshotDto | undefined,
  engine?: string,
): SchemaBucket[] {
  if (!snapshot) return [];
  const fallback = DEFAULT_SCHEMA_BY_ENGINE(engine);
  const map = new Map<string, SchemaBucket>();
  const ensure = (raw?: string | null): SchemaBucket => {
    const schema = raw?.trim() || fallback;
    let bucket = map.get(schema);
    if (!bucket) {
      bucket = {
        schema,
        tables: [],
        views: [],
        indexes: [],
        triggers: [],
        routines: [],
      };
      map.set(schema, bucket);
    }
    return bucket;
  };

  for (const s of snapshot.schemas ?? []) {
    if (s.trim()) ensure(s);
  }
  for (const t of snapshot.tables ?? []) {
    ensure(t.schema).tables.push({ ...t });
  }
  for (const v of snapshot.views ?? []) {
    ensure(v.schema).views.push({ ...v });
  }
  for (const i of snapshot.indexes ?? []) {
    ensure(i.schema).indexes.push({ ...i });
  }
  for (const tr of snapshot.triggers ?? []) {
    ensure(tr.schema).triggers.push({ ...tr });
  }
  for (const r of snapshot.routines ?? []) {
    ensure(r.schema).routines.push({ ...r });
  }

  return Array.from(map.values()).sort((a, b) => a.schema.localeCompare(b.schema));
}

function matchColumns(
  columns: Array<{ name: string; dataType: string }>,
  q: string,
): string | undefined {
  for (const c of columns) {
    if (c.name.toLowerCase().includes(q)) {
      return `列 ${c.name} · ${c.dataType || 'TEXT'}`;
    }
    if (c.dataType.toLowerCase().includes(q)) {
      return `类型 ${c.name} · ${c.dataType}`;
    }
  }
  return undefined;
}

/**
 * Filters a `SchemaBucket` across object name, column name, column data type,
 * parent table name, and object kind keywords (`table`, `view`, `index`, `trigger`, `function`, `procedure`).
 */
export function filterSchemaBucket(
  bucket: SchemaBucket,
  rawQuery: string,
  forceIncludeAll = false,
): SchemaBucket | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q || forceIncludeAll) return bucket;

  const schemaMatches = bucket.schema.toLowerCase().includes(q);
  if (schemaMatches) return bucket;

  const tables: SchemaBucket['tables'] = [];
  for (const t of bucket.tables) {
    if (t.name.toLowerCase().includes(q) || 'table'.includes(q)) {
      tables.push({ ...t });
      continue;
    }
    const colHint = matchColumns(t.columns, q);
    if (colHint) {
      tables.push({ ...t, matchHint: colHint });
    }
  }

  const views: SchemaBucket['views'] = [];
  for (const v of bucket.views) {
    const kindLabel = v.isMaterialized ? 'materialized view' : 'view';
    if (v.name.toLowerCase().includes(q) || kindLabel.includes(q)) {
      views.push({ ...v });
      continue;
    }
    const colHint = matchColumns(v.columns, q);
    if (colHint) {
      views.push({ ...v, matchHint: colHint });
    }
  }

  const indexes: SchemaBucket['indexes'] = [];
  for (const idx of bucket.indexes) {
    if (
      idx.name.toLowerCase().includes(q) ||
      idx.tableName.toLowerCase().includes(q) ||
      'index'.includes(q) ||
      (idx.unique && 'unique'.includes(q))
    ) {
      indexes.push({ ...idx });
      continue;
    }
    const hitCol = idx.columns.find((c) => c.toLowerCase().includes(q));
    if (hitCol) {
      indexes.push({ ...idx, matchHint: `索引列 ${hitCol}` });
    }
  }

  const triggers: SchemaBucket['triggers'] = [];
  for (const tr of bucket.triggers) {
    if (
      tr.name.toLowerCase().includes(q) ||
      tr.tableName.toLowerCase().includes(q) ||
      'trigger'.includes(q) ||
      (tr.timing && tr.timing.toLowerCase().includes(q)) ||
      tr.events.some((ev) => ev.toLowerCase().includes(q))
    ) {
      triggers.push({ ...tr });
    }
  }

  const routines: SchemaBucket['routines'] = [];
  for (const r of bucket.routines) {
    if (
      r.name.toLowerCase().includes(q) ||
      r.kind.toLowerCase().includes(q) ||
      'routine'.includes(q) ||
      (r.returnType && r.returnType.toLowerCase().includes(q))
    ) {
      routines.push({ ...r });
    }
  }

  if (
    tables.length === 0 &&
    views.length === 0 &&
    indexes.length === 0 &&
    triggers.length === 0 &&
    routines.length === 0
  ) {
    return null;
  }

  return { schema: bucket.schema, tables, views, indexes, triggers, routines };
}

/**
 * Patches ONLY a single refreshed object inside an existing `SchemaSnapshotDto`
 * without replacing or reloading unrelated objects in the connection.
 */
export function patchSingleObjectInSnapshot(
  prev: SchemaSnapshotDto,
  detail: SchemaObjectDetailDto,
): SchemaSnapshotDto {
  const next: SchemaSnapshotDto = {
    ...prev,
    tables: [...prev.tables],
    views: [...(prev.views ?? [])],
    indexes: [...(prev.indexes ?? [])],
    triggers: [...(prev.triggers ?? [])],
    routines: [...(prev.routines ?? [])],
  };

  const matchSchema = (a?: string | null, b?: string | null) =>
    (a ?? '') === (b ?? '');

  if (detail.kind === 'table' && detail.table) {
    const idx = next.tables.findIndex(
      (t) => t.name === detail.name && matchSchema(t.schema, detail.schema),
    );
    if (idx >= 0) next.tables[idx] = detail.table;
    else next.tables.push(detail.table);
  } else if (detail.kind === 'view' && detail.view) {
    const idx = next.views!.findIndex(
      (v) => v.name === detail.name && matchSchema(v.schema, detail.schema),
    );
    if (idx >= 0) next.views![idx] = detail.view;
    else next.views!.push(detail.view);
  } else if (detail.kind === 'index' && detail.index) {
    const idx = next.indexes!.findIndex(
      (i) =>
        i.name === detail.name &&
        i.tableName === detail.index!.tableName &&
        matchSchema(i.schema, detail.schema),
    );
    if (idx >= 0) next.indexes![idx] = detail.index;
    else next.indexes!.push(detail.index);
  } else if (detail.kind === 'trigger' && detail.trigger) {
    const idx = next.triggers!.findIndex(
      (t) =>
        t.name === detail.name &&
        t.tableName === detail.trigger!.tableName &&
        matchSchema(t.schema, detail.schema),
    );
    if (idx >= 0) next.triggers![idx] = detail.trigger;
    else next.triggers!.push(detail.trigger);
  } else if (
    (detail.kind === 'function' || detail.kind === 'procedure') &&
    detail.routine
  ) {
    const idx = next.routines!.findIndex(
      (r) =>
        r.name === detail.name &&
        r.kind === detail.routine!.kind &&
        matchSchema(r.schema, detail.schema),
    );
    if (idx >= 0) next.routines![idx] = detail.routine;
    else next.routines!.push(detail.routine);
  }

  return next;
}

function quoteIdent(engine: 'sqlite' | 'mysql' | 'postgres', ident: string): string {
  return engine === 'mysql'
    ? `\`${ident.replace(/`/g, '``')}\``
    : `"${ident.replace(/"/g, '""')}"`;
}

/**
 * Generates a dialect-correct DROP statement for any schema object.
 * Execution still goes strictly through Rust `DefaultSqlGuard`, exact name confirmation,
 * PROD `WriteCapability`, and AEAD auditing.
 */
export function buildDropObjectSql(
  engine: 'sqlite' | 'mysql' | 'postgres',
  params: {
    kind: SchemaObjectKindDto;
    schema?: string | null;
    name: string;
    tableName?: string | null;
    isMaterialized?: boolean;
  },
): string {
  const q = (s: string) => quoteIdent(engine, s);
  const qualified =
    engine === 'postgres' && params.schema
      ? `${q(params.schema)}.${q(params.name)}`
      : q(params.name);

  switch (params.kind) {
    case 'table':
      return `DROP TABLE ${qualified};`;
    case 'view':
      return params.isMaterialized && engine === 'postgres'
        ? `DROP MATERIALIZED VIEW ${qualified};`
        : `DROP VIEW ${qualified};`;
    case 'index':
      if (engine === 'mysql' && params.tableName) {
        return `DROP INDEX ${q(params.name)} ON ${q(params.tableName)};`;
      }
      return `DROP INDEX ${qualified};`;
    case 'trigger':
      if (engine === 'postgres' && params.tableName) {
        const tblQual = params.schema
          ? `${q(params.schema)}.${q(params.tableName)}`
          : q(params.tableName);
        return `DROP TRIGGER ${q(params.name)} ON ${tblQual};`;
      }
      return `DROP TRIGGER ${qualified};`;
    case 'function':
      return `DROP FUNCTION ${qualified};`;
    case 'procedure':
      return `DROP PROCEDURE ${qualified};`;
  }
}

/**
 * Determines whether a schema / database node in the explorer tree should
 * default to collapsed when the user has not explicitly toggled it.
 *
 * For MySQL connections that list multiple server databases, only the active
 * database (when one is selected) defaults to expanded so sibling databases
 * stay visible without all exploding open at once.
 */
export function shouldDefaultCollapseSchema(
  engine: string | undefined,
  activeDatabase: string | undefined,
  schema: string,
  totalBuckets: number,
): boolean {
  if (engine !== 'mysql' || totalBuckets <= 1) return false;
  const active = (activeDatabase ?? '').trim();
  return schema !== active;
}

/**
 * Updates `collapsedSchemas` after switching the active database on a
 * connection: clears stale per-schema toggle overrides for that connection
 * (so non-active databases collapse back to default instead of appearing open
 * with empty objects after the snapshot refreshes) and explicitly keeps the
 * newly activated database expanded.
 */
export function collapseOtherSchemasForConnection(
  prev: Record<string, boolean>,
  connId: string,
  expandedSchema: string,
): Record<string, boolean> {
  const prefix = `${connId}:`;
  const next: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (!k.startsWith(prefix)) {
      next[k] = v;
    }
  }
  const target = expandedSchema.trim();
  if (target) {
    next[`${connId}:${target}`] = false;
  }
  return next;
}
