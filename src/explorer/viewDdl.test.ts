import { describe, expect, it } from 'vitest';
import {
  buildViewDdl,
  buildViewPreviewSql,
  inferColumnsFromSelectSql,
  parseViewDdl,
} from './viewDdl';

describe('viewDdl parser & generator (Navicat View Designer)', () => {
  const mysqlRaw =
    "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `v_order_summary` AS select `o`.`id` AS `order_id`,`o`.`order_no` AS `order_no`,`u`.`username` AS `username`,`o`.`status` AS `status`,`o`.`total_amount` AS `total_amount`,count(`oi`.`id`) AS `item_lines`,coalesce(sum(`oi`.`quantity`),0) AS `total_qty`,`o`.`remark` AS `remark`,`o`.`created_at` AS `created_at` from ((`orders` `o` join `users` `u` on((`u`.`id` = `o`.`user_id`))) left join `order_items` `oi` on((`oi`.`order_id` = `o`.`id`))) group by `o`.`id`,`o`.`order_no`,`u`.`username`,`o`.`status`,`o`.`total_amount`,`o`.`remark`,`o`.`created_at`";

  it('extracts MySQL algorithm, definer, security, and formatted SELECT body', () => {
    const parsed = parseViewDdl('mysql', mysqlRaw);
    expect(parsed.algorithm).toBe('UNDEFINED');
    expect(parsed.definer).toBe('`root`@`localhost`');
    expect(parsed.sqlSecurity).toBe('DEFINER');
    expect(parsed.checkOption).toBe('NONE');
    expect(parsed.selectSql).toContain('SELECT');
    expect(parsed.selectSql).toContain('FROM');
    expect(parsed.selectSql).toContain('GROUP BY');
    expect(parsed.selectSql).not.toContain('CREATE ALGORITHM');
  });

  it('infers all aliased output columns from MySQL view SELECT body', () => {
    const parsed = parseViewDdl('mysql', mysqlRaw);
    const cols = inferColumnsFromSelectSql(parsed.selectSql);
    expect(cols.map((c) => c.name)).toEqual([
      'order_id',
      'order_no',
      'username',
      'status',
      'total_amount',
      'item_lines',
      'total_qty',
      'remark',
      'created_at',
    ]);
  });

  it('generates dialect-accurate DDL for MySQL, PostgreSQL, and SQLite', () => {
    const mysqlDdl = buildViewDdl({
      engine: 'mysql',
      name: 'v_order_summary',
      selectSql: 'SELECT id FROM orders',
      algorithm: 'MERGE',
      definer: '`root`@`localhost`',
      sqlSecurity: 'INVOCATOR',
      checkOption: 'LOCAL',
    });
    expect(mysqlDdl).toContain('CREATE OR REPLACE');
    expect(mysqlDdl).toContain('ALGORITHM = MERGE');
    expect(mysqlDdl).toContain('DEFINER = `root`@`localhost`');
    expect(mysqlDdl).toContain('SQL SECURITY INVOCATOR');
    expect(mysqlDdl).toContain('WITH LOCAL CHECK OPTION;');

    const pgDdl = buildViewDdl({
      engine: 'postgres',
      schema: 'public',
      name: 'v_orders',
      selectSql: 'SELECT id FROM orders;',
      checkOption: 'CASCADED',
    });
    expect(pgDdl).toBe(
      'CREATE OR REPLACE VIEW "public"."v_orders" AS\nSELECT id FROM orders\nWITH CASCADED CHECK OPTION;',
    );

    const sqliteDdl = buildViewDdl({
      engine: 'sqlite',
      schema: 'main',
      name: 'v_orders',
      selectSql: 'SELECT id FROM orders',
    });
    expect(sqliteDdl).toBe(
      'DROP VIEW IF EXISTS "v_orders";\nCREATE VIEW "v_orders" AS\nSELECT id FROM orders;',
    );
  });

  it('wraps preview SELECT with LIMIT unless already limited', () => {
    expect(buildViewPreviewSql('mysql', 'SELECT * FROM orders')).toContain('LIMIT 100;');
    expect(buildViewPreviewSql('mysql', 'SELECT * FROM orders LIMIT 10')).toBe(
      'SELECT * FROM orders LIMIT 10;',
    );
  });
});
