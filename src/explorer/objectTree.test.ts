import { describe, expect, it } from 'vitest';
import type { SchemaSnapshotDto } from '../ipc/query_v1';
import {
  buildDropObjectSql,
  collapseOtherSchemasForConnection,
  filterSchemaBucket,
  groupSnapshotBySchema,
  patchSingleObjectInSnapshot,
  shouldDefaultCollapseSchema,
} from './objectTree';

const SAMPLE_SNAPSHOT: SchemaSnapshotDto = {
  connId: 'c1',
  generation: 1,
  schemaHash: 'h1',
  schemas: ['main'],
  tables: [
    {
      schema: 'main',
      name: 'users',
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
        { name: 'email', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
      ],
    },
    {
      schema: 'main',
      name: 'orders',
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
        { name: 'total_amount', dataType: 'DECIMAL(18,2)', nullable: false, isPrimaryKey: false },
      ],
    },
  ],
  views: [
    {
      schema: 'main',
      name: 'v_vip_orders',
      isMaterialized: false,
      columns: [{ name: 'order_no', dataType: 'TEXT', nullable: false, isPrimaryKey: false }],
    },
  ],
  indexes: [
    {
      schema: 'main',
      name: 'idx_users_email',
      tableName: 'users',
      columns: ['email'],
      unique: true,
      isPrimary: false,
      method: 'btree',
    },
  ],
  triggers: [
    {
      schema: 'main',
      name: 'trg_orders_audit',
      tableName: 'orders',
      timing: 'AFTER',
      events: ['UPDATE'],
    },
  ],
  routines: [],
};

describe('Object Explorer v2 helpers (P0-B)', () => {
  it('groups objects by schema and searches across name, column, type, and kind', () => {
    const buckets = groupSnapshotBySchema(SAMPLE_SNAPSHOT, 'sqlite');
    expect(buckets).toHaveLength(1);
    const main = buckets[0]!;
    expect(main.tables).toHaveLength(2);
    expect(main.views).toHaveLength(1);
    expect(main.indexes).toHaveLength(1);
    expect(main.triggers).toHaveLength(1);

    // Search by column name hits both `users` table and `idx_users_email` index
    const byCol = filterSchemaBucket(main, 'email');
    expect(byCol?.tables.map((t) => t.name)).toEqual(['users']);
    expect(byCol?.tables[0]?.matchHint).toContain('email');
    expect(byCol?.indexes.map((i) => i.name)).toEqual(['idx_users_email']);

    // Search by column data type
    const byType = filterSchemaBucket(main, 'decimal');
    expect(byType?.tables.map((t) => t.name)).toEqual(['orders']);
    expect(byType?.tables[0]?.matchHint).toContain('DECIMAL');

    // Search by object kind keyword
    const byKind = filterSchemaBucket(main, 'trigger');
    expect(byKind?.triggers.map((t) => t.name)).toEqual(['trg_orders_audit']);
    expect(byKind?.tables).toHaveLength(0);
  });

  it('patches a single refreshed object without altering unrelated objects', () => {
    const updated = patchSingleObjectInSnapshot(SAMPLE_SNAPSHOT, {
      connId: 'c1',
      generation: 1,
      kind: 'view',
      schema: 'main',
      name: 'v_vip_orders',
      ddlSql: 'CREATE VIEW v_vip_orders AS SELECT 2;',
      view: {
        schema: 'main',
        name: 'v_vip_orders',
        isMaterialized: false,
        columns: [],
        definitionSql: 'CREATE VIEW v_vip_orders AS SELECT 2;',
      },
    });
    expect(updated.views?.[0]?.definitionSql).toContain('SELECT 2');
    expect(updated.tables).toEqual(SAMPLE_SNAPSHOT.tables);
    expect(updated.indexes).toEqual(SAMPLE_SNAPSHOT.indexes);
    expect(updated.triggers).toEqual(SAMPLE_SNAPSHOT.triggers);
  });

  it('builds dialect-correct DROP SQL for views, materialized views, indexes, triggers, and routines', () => {
    expect(
      buildDropObjectSql('postgres', {
        kind: 'view',
        schema: 'analytics',
        name: 'mv_sales',
        isMaterialized: true,
      }),
    ).toBe('DROP MATERIALIZED VIEW "analytics"."mv_sales";');
    expect(
      buildDropObjectSql('mysql', {
        kind: 'index',
        name: 'idx_sku',
        tableName: 'products',
      }),
    ).toBe('DROP INDEX `idx_sku` ON `products`;');
    expect(
      buildDropObjectSql('postgres', {
        kind: 'trigger',
        schema: 'public',
        name: 'trg_bump',
        tableName: 'orders',
      }),
    ).toBe('DROP TRIGGER "trg_bump" ON "public"."orders";');
    expect(
      buildDropObjectSql('sqlite', {
        kind: 'view',
        name: 'v_vip_orders',
      }),
    ).toBe('DROP VIEW "v_vip_orders";');
  });

  it('keeps sibling MySQL databases visible and defaults only the active database to expanded', () => {
    const mysqlSnap: SchemaSnapshotDto = {
      connId: 'mysql-1',
      generation: 2,
      schemaHash: 'mysql-h1',
      schemas: ['information_schema', 'mysql', 'performance_schema', 'rivet_test', 'sys'],
      tables: [
        {
          schema: 'rivet_test',
          name: 'orders',
          columns: [{ name: 'id', dataType: 'bigint', nullable: false, isPrimaryKey: true }],
        },
      ],
      views: [],
      indexes: [],
      triggers: [],
      routines: [],
    };

    const buckets = groupSnapshotBySchema(mysqlSnap, 'mysql');
    expect(buckets.map((b) => b.schema)).toEqual([
      'information_schema',
      'mysql',
      'performance_schema',
      'rivet_test',
      'sys',
    ]);
    expect(buckets.find((b) => b.schema === 'rivet_test')?.tables.map((t) => t.name)).toEqual([
      'orders',
    ]);

    // Server-level MySQL (no active database yet): all databases start collapsed.
    for (const b of buckets) {
      expect(shouldDefaultCollapseSchema('mysql', '', b.schema, buckets.length)).toBe(true);
    }

    // Active database selected: only the active database defaults to expanded; siblings stay collapsed.
    expect(shouldDefaultCollapseSchema('mysql', 'rivet_test', 'rivet_test', buckets.length)).toBe(
      false,
    );
    expect(shouldDefaultCollapseSchema('mysql', 'rivet_test', 'mysql', buckets.length)).toBe(true);
    expect(shouldDefaultCollapseSchema('mysql', 'rivet_test', 'sys', buckets.length)).toBe(true);

    // Single-database MySQL and non-MySQL engines remain expanded by default.
    expect(shouldDefaultCollapseSchema('mysql', 'rivet_test', 'rivet_test', 1)).toBe(false);
    expect(shouldDefaultCollapseSchema('postgres', 'app', 'public', 3)).toBe(false);
    expect(shouldDefaultCollapseSchema('sqlite', 'main', 'main', 1)).toBe(false);
  });

  it('collapses stale per-schema overrides on the switched connection while keeping the target expanded', () => {
    const prev = {
      'mysql-1:rivet_test': true,
      'mysql-1:mysql': false,
      'pg-1:public': false,
    };
    expect(collapseOtherSchemasForConnection(prev, 'mysql-1', 'rivet_test')).toEqual({
      'pg-1:public': false,
      'mysql-1:rivet_test': false,
    });
  });
});
