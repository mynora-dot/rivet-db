import { describe, expect, it } from 'vitest';
import type { SchemaSnapshotDto } from '../ipc/query_v1';
import {
  buildSchemaCompletions,
  detectSqlClause,
  extractCteNames,
  extractTableAliases,
} from './completion';
import {
  findCurrentStatementRange,
  quoteSqlForCopy,
  toggleSqlLineComments,
  transformSqlTextCase,
} from './editor';
import { buildReadOnlyExplainSql, parseNativeExplainResult } from './explain';
import { formatSqlScript } from './formatter';
import { bindSqlParameters, extractSqlParameters } from './parameters';
import {
  buildExecutionMessagesLog,
  buildExecutionRunFromWriteError,
  buildExecutionRunFromWriteSuccess,
  formatDurationSeconds,
  normalizeDatabaseErrorMessage,
  parseSqlErrorDisplay,
} from './executionSummary';
import { resolveEditableResultTarget } from './resultEdit';
import {
  formatElapsedMs,
  formatExecutionStatusZh,
  formatTimestampLocal,
  stripLeadingOkPrefix,
  tokenizeSqlForDisplay,
} from './resultPanelPrimitives';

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

  it('ranks SELECT above SAVEPOINT at statement start, isolates multi-statement aliases, and recommends FK JOIN ON conditions', () => {
    const snapWithFk: SchemaSnapshotDto = {
      ...SAMPLE_SNAP,
      tables: [
        {
          ...SAMPLE_SNAP.tables[0]!,
          foreignKeys: [{ fromColumn: 'user_id', toTable: 'users', toColumn: 'id' }],
        },
        SAMPLE_SNAP.tables[1]!,
      ],
    };

    // 1. Typing `s` after a finished previous query: SELECT must massively outrank SAVEPOINT
    const multiDoc = 'SELECT o.id FROM orders o JOIN users u ON u.id = o.user_id;\ns';
    const startRes = buildSchemaCompletions(snapWithFk, 'sqlite', multiDoc, multiDoc.length)!;
    const selectOpt = startRes.options.find((o) => o.label === 'SELECT')!;
    const savepointOpt = startRes.options.find((o) => o.label === 'SAVEPOINT')!;
    expect((selectOpt.boost ?? 0)).toBeGreaterThan((savepointOpt.boost ?? 0) + 40);
    // Navicat-style snippets present at statement start
    expect(startRes.options.some((o) => o.label === 'sel')).toBe(true);
    expect(startRes.options.some((o) => o.label === 'sf')).toBe(true);

    // 2. Multi-statement isolation: `o.` in statement #2 must NOT inherit alias `o` from statement #1
    const isolatedDoc = 'SELECT o.id FROM orders o;\nSELECT o.';
    const isolatedRes = buildSchemaCompletions(snapWithFk, 'sqlite', isolatedDoc, isolatedDoc.length);
    expect(isolatedRes).toBeNull();

    // 3. Clause detection & table-only filtering after FROM
    expect(detectSqlClause('SELECT * FROM ')).toBe('table_ref');
    const fromRes = buildSchemaCompletions(snapWithFk, 'postgres', 'SELECT * FROM ', 14)!;
    expect(fromRes.options.some((o) => o.label === 'orders' && o.type === 'class')).toBe(true);
    expect(fromRes.options.some((o) => o.label === 'snowflake_id')).toBe(false);

    // 4. Smart FK JOIN ON recommendation
    const joinSql = 'SELECT * FROM orders o JOIN users u ON ';
    expect(detectSqlClause(joinSql)).toBe('join_on');
    const onRes = buildSchemaCompletions(snapWithFk, 'sqlite', joinSql, joinSql.length)!;
    expect(onRes.options.some((o) => o.label === 'u.id = o.user_id')).toBe(true);

    // 5. CTE extraction
    expect(extractCteNames('WITH active_orders AS (SELECT * FROM orders) SELECT * FROM ')).toEqual([
      'active_orders',
    ]);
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

    // MySQL JSON with ordering_operation (Filesort) + ref index + cost metrics + insights
    const mysqlJson = JSON.stringify({
      query_block: {
        select_id: 1,
        cost_info: { query_cost: '1.25' },
        ordering_operation: {
          using_filesort: true,
          table: {
            table_name: 'o',
            access_type: 'ref',
            possible_keys: ['fk_orders_user'],
            key: 'fk_orders_user',
            used_key_parts: ['user_id'],
            key_length: '8',
            rows_examined_per_scan: 2,
            rows_produced_per_join: 2,
            filtered: '100.00',
            cost_info: { read_cost: '0.50', eval_cost: '0.20', prefix_cost: '0.70' },
            used_columns: ['id', 'order_no', 'user_id', 'created_at'],
          },
        },
      },
    });
    const mySortPlan = parseNativeExplainResult('mysql', ['EXPLAIN'], [[{ kind: 'text', text: mysqlJson }]]);
    expect(mySortPlan.nodes.length).toBe(2);
    expect(mySortPlan.nodes[0]?.badge).toBe('sort');
    expect(mySortPlan.nodes[0]?.badgeLabel).toBe('FILESORT');
    expect(mySortPlan.nodes[1]?.indexName).toBe('fk_orders_user');
    expect(mySortPlan.nodes[1]?.usedColumns).toEqual(['id', 'order_no', 'user_id', 'created_at']);
    expect(mySortPlan.metrics.hasFilesort).toBe(true);
    expect(mySortPlan.metrics.health).toBe('warn');
    expect(mySortPlan.insights.some((i) => i.title.includes('Filesort'))).toBe(true);
    expect(mySortPlan.gridColumns).toEqual([
      'id',
      'select_type',
      'table',
      'partitions',
      'type',
      'possible_keys',
      'key',
      'key_len',
      'ref',
      'rows',
      'filtered',
      'Extra',
    ]);
    expect(mySortPlan.gridRows[0]).toEqual([
      '1',
      'SIMPLE',
      'o',
      null,
      'ref',
      'fk_orders_user',
      'fk_orders_user',
      '8',
      null,
      '2',
      '100.00',
      'Using filesort',
    ]);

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

  it('formats MySQL, PostgreSQL, and SQLite errors into Navicat-style summary messages', () => {
    expect(formatDurationSeconds(3)).toBe('0.003s');
    expect(formatDurationSeconds(95)).toBe('0.095s');
    expect(formatDurationSeconds(0)).toBe('0.000s');

    const wrappedMysql =
      `[INVALID_SQL] SQL执行失败，事务已回滚。JSON 格式无效，请检查引号转义，或使用 JSON_OBJECT / JSON_ARRAY 构造值。 ` +
      `error returned from database: 3140 (22032): Invalid JSON text: "Missing a comma or '}' after an object member." at position 29 in value for column 'users.profile'.`;
    const norm = normalizeDatabaseErrorMessage(wrappedMysql);
    expect(norm.message).toBe(
      `3140 - Invalid JSON text: "Missing a comma or '}' after an object member." at position 29 in value for column 'users.profile'.`,
    );
    expect(norm.dbCode).toBe('3140');
    expect(norm.rolledBack).toBe(true);
    expect(norm.hint).toContain('JSON_OBJECT');

    const streamMysql =
      `connection failed: error returned from database: 1146 (42S02): Table 'rivet_test.missing' doesn't exist`;
    const normStream = normalizeDatabaseErrorMessage(streamMysql);
    expect(normStream.message).toBe("1146 - Table 'rivet_test.missing' doesn't exist");
    expect(normStream.dbCode).toBe('1146');

    const sqliteErr = normalizeDatabaseErrorMessage('sqlite error: no such table: ghosts');
    expect(sqliteErr.message).toBe('no such table: ghosts');

    // Structured ApiErrorShape with per-statement details from Rust backend
    const start = new Date(2026, 11, 27, 14, 53, 37);
    const { run, parsed } = buildExecutionRunFromWriteError(
      'INSERT INTO users VALUES (1); INSERT INTO users VALUES (1);',
      {
        code: 'INVALID_SQL',
        message: '第 2 条语句（脚本第 2 行）执行失败，事务已回滚。...',
        requestId: 'req-1',
        details: {
          navicatMessage: "1062 - Duplicate entry '1' for key 'users.PRIMARY'",
          dbCode: '1062',
          hint: '主键或唯一键重复，请检查已有记录或脚本中的重复值。',
          rolledBack: true,
          queryTimeMs: 3,
          totalElapsedMs: 95,
          statements: [
            {
              index: 1,
              startLine: 1,
              sql: 'INSERT INTO users VALUES (1)',
              status: 'ok',
              rowsAffected: 1,
              queryTimeMs: 2,
              message: 'Affected rows: 1',
            },
            {
              index: 2,
              startLine: 2,
              sql: 'INSERT INTO users VALUES (1)',
              status: 'error',
              rowsAffected: 0,
              queryTimeMs: 3,
              message: "1062 - Duplicate entry '1' for key 'users.PRIMARY'",
              hint: '主键或唯一键重复，请检查已有记录或脚本中的重复值。',
              dbCode: '1062',
            },
          ],
        },
      },
      start,
      start,
      95,
    );
    expect(parsed.message).toBe("1062 - Duplicate entry '1' for key 'users.PRIMARY'");
    expect(run.totalQueries).toBe(2);
    expect(run.successCount).toBe(1);
    expect(run.errorCount).toBe(1);
    expect(run.startedAt).toBe('2026-12-27 14:53:37');
    expect(run.entries[0]?.message).toContain('已随事务回滚');
    expect(run.entries[1]?.status).toBe('error');

    const logText = buildExecutionMessagesLog(run);
    expect(logText).toContain("[Err] 1062 - Duplicate entry '1' for key 'users.PRIMARY'");
    expect(logText).toContain('已处理的查询: 2  成功: 1  错误: 1');

    const okRun = buildExecutionRunFromWriteSuccess(
      'UPDATE users SET is_vip = 1 WHERE id = 1',
      {
        auditId: 'a1',
        rowsAffected: 1,
        elapsedMs: 4,
        statementKind: 'Update',
        isDdl: false,
        message: 'Update 执行成功，影响 1 行 (4 ms)',
      },
      start,
      start,
      4,
    );
    expect(okRun.successCount).toBe(1);
    expect(okRun.errorCount).toBe(0);
    expect(okRun.entries[0]?.message).toBe('Affected rows: 1');

    const directParsed = parseSqlErrorDisplay(new Error('sqlite error: UNIQUE constraint failed'));
    expect(directParsed.message).toBe('UNIQUE constraint failed');
  });

  it('formats elapsed durations, local timestamps, localized statuses, and SQL highlights consistently', () => {
    expect(formatElapsedMs(21)).toBe('21ms');
    expect(formatElapsedMs(0)).toBe('0ms');
    expect(formatElapsedMs(999)).toBe('999ms');
    expect(formatElapsedMs(1000)).toBe('1.00s');
    expect(formatElapsedMs(1243)).toBe('1.24s');

    // UTC RFC3339 from Rust history converts to local YYYY-MM-DD HH:mm:ss matching Date local methods
    const utcIso = '2026-12-27T08:39:43Z';
    const expectedDate = new Date(utcIso);
    const pad = (n: number) => String(n).padStart(2, '0');
    const expectedLocal =
      `${expectedDate.getFullYear()}-${pad(expectedDate.getMonth() + 1)}-${pad(expectedDate.getDate())} ` +
      `${pad(expectedDate.getHours())}:${pad(expectedDate.getMinutes())}:${pad(expectedDate.getSeconds())}`;
    expect(formatTimestampLocal(utcIso)).toBe(expectedLocal);
    expect(formatTimestampLocal('2026-12-27 16:39:43')).toBe('2026-12-27 16:39:43');

    // Localized Chinese statuses
    expect(formatExecutionStatusZh('COMPLETED')).toEqual({ label: '成功', tone: 'ok' });
    expect(formatExecutionStatusZh('failed')).toEqual({ label: '失败', tone: 'danger' });
    expect(formatExecutionStatusZh('cancelled')).toEqual({ label: '已取消', tone: 'warn' });
    expect(formatExecutionStatusZh('blocked')).toEqual({ label: '已拦截', tone: 'danger' });

    // Strip redundant leading OK prefix so `[OK] OK · 返回 2 行` never occurs
    expect(stripLeadingOkPrefix('OK · 返回 2 行')).toBe('返回 2 行');
    expect(stripLeadingOkPrefix('OK')).toBe('执行成功');

    // SQL tokenizer highlights keywords, strings, numbers, and params
    const tokens = tokenizeSqlForDisplay("SELECT COUNT(*) FROM orders WHERE user_id = 71 AND status = 'paid'");
    expect(tokens.some((t) => t.kind === 'kw' && t.text === 'SELECT')).toBe(true);
    expect(tokens.some((t) => t.kind === 'fn' && t.text === 'COUNT')).toBe(true);
    expect(tokens.some((t) => t.kind === 'num' && t.text === '71')).toBe(true);
    expect(tokens.some((t) => t.kind === 'str' && t.text === "'paid'")).toBe(true);
  });
});
