import { describe, expect, it } from 'vitest';
import type { SchemaSnapshotDto } from '../ipc/query_v1';
import { buildSchemaCompletions, extractTableAliases } from './completion';
import { buildReadOnlyExplainSql, parseNativeExplainResult } from './explain';
import { formatSqlScript } from './formatter';
import { bindSqlParameters, extractSqlParameters } from './parameters';

const SAMPLE_SNAP: SchemaSnapshotDto = {
  connId: 'sqlite-default',
  generation: 1,
  schemaHash: 'hash-1',
  schemas: ['main'],
  tables: [
    {
      schema: 'main',
      name: 'orders',
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
        { name: 'snowflake_id', dataType: 'BIGINT', nullable: false, isPrimaryKey: false },
        { name: 'user_id', dataType: 'INTEGER', nullable: false, isPrimaryKey: false },
      ],
      foreignKeys: [],
    },
    {
      schema: 'main',
      name: 'users',
      columns: [
        { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
        { name: 'email', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
      ],
      foreignKeys: [],
    },
  ],
  views: [
    {
      schema: 'main',
      name: 'v_vip_orders',
      isMaterialized: false,
      columns: [{ name: 'order_no', dataType: 'TEXT', nullable: true, isPrimaryKey: false }],
    },
  ],
  indexes: [],
  triggers: [],
  routines: [
    {
      schema: 'main',
      name: 'calc_total',
      kind: 'function',
      returnType: 'NUMERIC',
    },
  ],
};

describe('P0-C SQL Console v2 helpers', () => {
  it('resolves table aliases and provides schema-aware completions for tables, views, columns, and routines', () => {
    const sql = 'SELECT o. FROM orders o JOIN users AS u ON u.id = o.user_id';
    const aliases = extractTableAliases(sql);
    expect(aliases.o).toBe('orders');
    expect(aliases.u).toBe('users');

    const dotPos = sql.indexOf('o.') + 2;
    const dotRes = buildSchemaCompletions(SAMPLE_SNAP, 'sqlite', sql, dotPos);
    expect(dotRes).not.toBeNull();
    const labels = dotRes!.options.map((o) => o.label);
    expect(labels).toContain('snowflake_id');
    expect(labels).toContain('user_id');

    const generalRes = buildSchemaCompletions(SAMPLE_SNAP, 'postgres', 'SELECT v_', 9);
    expect(generalRes!.options.some((o) => o.label === 'v_vip_orders')).toBe(true);
    expect(generalRes!.options.some((o) => o.label === 'calc_total')).toBe(true);
  });

  it('formats multi-statement SQL while preserving string literals and comments', () => {
    const raw =
      "-- keep comment\nselect id, 'from where select' as msg from orders where status = 'PAID' and id > 10; select count(*) from users;";
    const formatted = formatSqlScript(raw);
    expect(formatted).toContain('-- keep comment');
    expect(formatted).toContain("'from where select'");
    expect(formatted).toContain('\nFROM orders');
    expect(formatted).toContain('\nWHERE status');
    expect(formatted).toContain(';\n\nSELECT');
  });

  it('extracts and losslessly binds named parameters without JS Number precision loss', () => {
    const sql =
      "SELECT ':ignored', id::bigint FROM orders WHERE snowflake_id = :sf_id AND status = {{status}} -- :commented";
    const names = extractSqlParameters(sql);
    expect(names).toEqual(['sf_id', 'status']);

    const bound = bindSqlParameters(sql, {
      sf_id: { name: 'sf_id', type: 'number', value: '1871549203847192576' },
      status: { name: 'status', type: 'string', value: "O'Brien" },
    });
    expect(bound).toContain('1871549203847192576');
    expect(bound).toContain("'O''Brien'");
    expect(bound).toContain("':ignored'");
    expect(bound).toContain('id::bigint');

    expect(() =>
      bindSqlParameters('SELECT :n', {
        n: { name: 'n', type: 'number', value: '1; DROP TABLE orders' },
      }),
    ).toThrow();
  });

  it('builds strictly read-only EXPLAIN SQL and parses SQLite, Postgres JSON, and MySQL JSON plans', () => {
    expect(buildReadOnlyExplainSql('sqlite', 'SELECT 1;')).toBe('EXPLAIN QUERY PLAN SELECT 1');
    expect(buildReadOnlyExplainSql('postgres', 'SELECT 1')).toBe(
      'EXPLAIN (FORMAT JSON, COSTS TRUE) SELECT 1',
    );
    expect(buildReadOnlyExplainSql('mysql', 'SELECT 1')).toBe('EXPLAIN FORMAT=JSON SELECT 1');

    const sqPlan = parseNativeExplainResult(
      'sqlite',
      ['id', 'parent', 'notused', 'detail'],
      [
        [
          { kind: 'int64', text: '3', signed: true },
          { kind: 'int64', text: '0', signed: true },
          { kind: 'int64', text: '0', signed: true },
          { kind: 'text', text: 'SEARCH orders USING INDEX idx_orders_user_status (user_id=?)' },
        ],
      ],
    );
    expect(sqPlan.nodes[0]?.badge).toBe('index');

    const pgJson = JSON.stringify([
      {
        Plan: {
          'Node Type': 'Hash Join',
          'Startup Cost': 1.2,
          'Total Cost': 14.5,
          'Plan Rows': 10,
          Plans: [
            {
              'Node Type': 'Seq Scan',
              'Relation Name': 'orders',
              'Startup Cost': 0,
              'Total Cost': 8.0,
              'Plan Rows': 100,
            },
          ],
        },
      },
    ]);
    const pgPlan = parseNativeExplainResult('postgres', ['QUERY PLAN'], [[{ kind: 'json', text: pgJson, binary: false }]]);
    expect(pgPlan.nodes.length).toBe(2);
    expect(pgPlan.nodes[1]?.badge).toBe('scan');
    expect(pgPlan.nodes[1]?.depth).toBe(1);

    const myJson = JSON.stringify({
      query_block: {
        table: {
          table_name: 'orders',
          access_type: 'ref',
          key: 'idx_orders_user_status',
          rows_examined_per_scan: 4,
        },
      },
    });
    const myPlan = parseNativeExplainResult('mysql', ['EXPLAIN'], [[{ kind: 'json', text: myJson, binary: false }]]);
    expect(myPlan.nodes[0]?.badge).toBe('index');
    expect(myPlan.nodes[0]?.indexName).toBe('idx_orders_user_status');
  });
});
