import { describe, expect, it } from 'vitest';
import type { SchemaSnapshotDto } from '../ipc/query_v1';
import { buildSchemaCompletions, extractTableAliases } from './completion';
import {
  findCurrentStatementRange,
  quoteSqlForCopy,
  toggleSqlLineComments,
  transformSqlTextCase,
} from './editor';
import { buildReadOnlyExplainSql, parseNativeExplainResult } from './explain';
import { formatSqlScript } from './formatter';
import { bindSqlParameters, extractSqlParameters } from './parameters';
import { resolveEditableResultTarget } from './resultEdit';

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

  it('formats multi-statement SQL while preserving numbers, operators, params, literals, and comments', () => {
    const raw =
      "-- keep comment\nselect o.id, o.snowflake_id, o.order_no, u.username, 'from where select' as msg from orders o join users u on u.id = o.user_id where o.status = 'PAID' and o.id >= 100 and o.amount != 12.34 and o.snowflake_id = :sf_id and o.id::bigint > 1871549203847192576 order by o.id asc limit 100; select count(*) from users;";
    const formatted = formatSqlScript(raw);
    expect(formatted).toContain('-- keep comment');
    expect(formatted).toContain("'from where select'");
    expect(formatted).toContain('LIMIT 100;');
    expect(formatted).not.toContain('1 0 0');
    expect(formatted).toContain('o.id >= 100');
    expect(formatted).toContain('o.amount != 12.34');
    expect(formatted).toContain(':sf_id');
    expect(formatted).toContain('o.id::bigint > 1871549203847192576');
    expect(formatted).toContain('SELECT\n  o.id,\n  o.snowflake_id,');
    expect(formatted).toContain('\nFROM orders o');
    expect(formatted).toContain('\n  ON u.id = o.user_id');
    expect(formatted).toContain('\nWHERE o.status');
    expect(formatted).toContain(';\n\nSELECT COUNT(*)');

    const compact = formatSqlScript(formatted, { mode: 'compact' });
    expect(compact).toContain('LIMIT 100;');
    expect(compact).not.toContain('\nFROM');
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

  it('resolves Navicat-style editable SQL results safely for single-table and JOIN base columns', () => {
    const single = resolveEditableResultTarget(
      'SELECT id, snowflake_id, user_id FROM orders ORDER BY id ASC LIMIT 50;',
      ['id', 'snowflake_id', 'user_id'],
      SAMPLE_SNAP,
    );
    expect(single.editable).toBe(true);
    expect(single.isJoinBaseOnly).toBe(false);
    expect(single.pkColumns).toEqual(['id']);
    expect(single.editableColumns.has('snowflake_id')).toBe(true);
    expect(single.readOnlyColumns.size).toBe(0);

    // JOIN query: base table orders columns are editable, joined users.email is strictly read-only
    const joined = resolveEditableResultTarget(
      'SELECT o.id, o.snowflake_id, u.email FROM orders o JOIN users u ON u.id = o.user_id LIMIT 100;',
      ['id', 'snowflake_id', 'email'],
      SAMPLE_SNAP,
    );
    expect(joined.editable).toBe(true);
    expect(joined.isJoinBaseOnly).toBe(true);
    expect(joined.tableMeta?.name).toBe('orders');
    expect(joined.editableColumns.has('snowflake_id')).toBe(true);
    expect(joined.readOnlyColumns.has('email')).toBe(true);

    // Missing primary key or GROUP BY must be read-only
    const noPk = resolveEditableResultTarget(
      'SELECT snowflake_id FROM orders;',
      ['snowflake_id'],
      SAMPLE_SNAP,
    );
    expect(noPk.editable).toBe(false);

    const agg = resolveEditableResultTarget(
      'SELECT user_id, COUNT(*) AS cnt FROM orders GROUP BY user_id;',
      ['user_id', 'cnt'],
      SAMPLE_SNAP,
    );
    expect(agg.editable).toBe(false);
  });

  it('toggles SQL line comments and transforms selection case cleanly', () => {
    const raw = '  SELECT id\n  FROM orders\n\n  WHERE id = 1;';
    const commented = toggleSqlLineComments(raw);
    expect(commented).toBe('  -- SELECT id\n  -- FROM orders\n\n  -- WHERE id = 1;');
    expect(toggleSqlLineComments(commented)).toBe(raw);

    // Mixed commented + uncommented lines should comment all non-empty lines first
    const mixed = '-- SELECT id\nFROM orders';
    expect(toggleSqlLineComments(mixed)).toBe('-- -- SELECT id\n-- FROM orders');

    expect(transformSqlTextCase('select id from Orders', 'upper')).toBe('SELECT ID FROM ORDERS');
    expect(transformSqlTextCase('SELECT ID FROM ORDERS', 'lower')).toBe('select id from orders');
  });

  it('finds current SQL statement range around cursor and quotes SQL cleanly for copy', () => {
    const script =
      "SELECT 'a;b' AS s FROM orders;\n-- semicolon ; in comment\nSELECT * FROM users WHERE id = 1;";
    const firstEnd = script.indexOf(';');
    // Cursor inside first statement (even near string literal semicolon)
    const stmt1 = findCurrentStatementRange(script, 10);
    expect(stmt1?.text).toBe("SELECT 'a;b' AS s FROM orders;");

    // Cursor inside second statement
    const secondStart = script.indexOf('SELECT * FROM users');
    const stmt2 = findCurrentStatementRange(script, secondStart + 5);
    expect(stmt2?.text).toBe('-- semicolon ; in comment\nSELECT * FROM users WHERE id = 1;');
    expect(stmt2?.from).toBeGreaterThan(firstEnd);

    // Quote copy styles
    expect(quoteSqlForCopy("O'Reilly", 'single')).toBe("'O''Reilly'");
    expect(quoteSqlForCopy('a"b', 'double')).toBe('"a""b"');
    expect(quoteSqlForCopy('my_table', 'backtick')).toBe('`my_table`');
    expect(quoteSqlForCopy('SELECT 1\nFROM t', 'code-string')).toBe(
      '"SELECT 1 \\n" +\n"FROM t"',
    );
  });
});
