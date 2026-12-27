import { describe, expect, it } from 'vitest';
import {
  buildIndexDdl,
  buildRoutineCallSql,
  buildRoutineDdl,
  buildTriggerDdl,
  parseIndexDraft,
  parseRoutineDraft,
  parseTriggerDraft,
} from './objectDdl';

describe('objectDdl parsers & generators (Navicat Index / Trigger / Routine Designers)', () => {
  it('parses and rebuilds MySQL and PostgreSQL index DDL', () => {
    const mysqlDraft = parseIndexDraft(
      'mysql',
      {
        schema: 'rivet_test',
        name: 'idx_orders_user_status',
        tableName: 'orders',
        columns: ['user_id', 'status'],
        unique: true,
        isPrimary: false,
        method: 'BTREE',
      },
      "CREATE UNIQUE INDEX `idx_orders_user_status` ON `orders` (`user_id`, `status`) USING BTREE COMMENT 'user order lookup';",
    );
    expect(mysqlDraft.indexType).toBe('UNIQUE');
    expect(mysqlDraft.method).toBe('BTREE');
    expect(mysqlDraft.comment).toBe('user order lookup');
    expect(mysqlDraft.columns.map((c) => c.name)).toEqual(['user_id', 'status']);

    const generated = buildIndexDdl({
      engine: 'mysql',
      name: 'idx_orders_user_status',
      draft: mysqlDraft,
      includeDrop: true,
    });
    expect(generated).toContain('DROP INDEX `idx_orders_user_status` ON `orders`;');
    expect(generated).toContain(
      "CREATE UNIQUE INDEX `idx_orders_user_status` ON `orders` (`user_id`, `status`) USING BTREE COMMENT 'user order lookup';",
    );

    const pgDraft = parseIndexDraft(
      'postgres',
      {
        schema: 'public',
        name: 'idx_orders_paid',
        tableName: 'orders',
        columns: ['created_at'],
        unique: false,
        isPrimary: false,
        method: 'gin',
      },
      'CREATE INDEX idx_orders_paid ON public.orders USING gin (created_at) WHERE status = \'PAID\';',
    );
    expect(pgDraft.whereClause).toBe("status = 'PAID'");
    const pgDdl = buildIndexDdl({
      engine: 'postgres',
      schema: 'public',
      name: 'idx_orders_paid',
      draft: pgDraft,
    });
    expect(pgDdl).toContain('USING gin ("created_at")');
    expect(pgDdl).toContain("WHERE status = 'PAID';");
  });

  it('parses and rebuilds MySQL trigger DDL cleanly', () => {
    const rawTrigger =
      "CREATE DEFINER=`root`@`localhost` TRIGGER `trg_orders_audit` AFTER UPDATE ON `orders` FOR EACH ROW BEGIN INSERT INTO audit_log(order_id) VALUES (NEW.id); END";
    const draft = parseTriggerDraft(
      'mysql',
      {
        schema: 'rivet_test',
        name: 'trg_orders_audit',
        tableName: 'orders',
        timing: 'AFTER',
        events: ['UPDATE'],
      },
      rawTrigger,
    );
    expect(draft.tableName).toBe('orders');
    expect(draft.timing).toBe('AFTER');
    expect(draft.events).toEqual(['UPDATE']);
    expect(draft.definer).toBe('`root`@`localhost`');
    expect(draft.bodySql).toContain('INSERT INTO audit_log');

    const rebuilt = buildTriggerDdl({
      engine: 'mysql',
      name: 'trg_orders_audit',
      draft,
      includeDrop: true,
    });
    expect(rebuilt).toContain('DROP TRIGGER IF EXISTS `trg_orders_audit`;');
    expect(rebuilt).toContain('CREATE DEFINER = `root`@`localhost` TRIGGER `trg_orders_audit`');
    expect(rebuilt).toContain('AFTER UPDATE ON `orders`');
  });

  it('parses MySQL function DDL into Parameters + Options + Definition and builds callable SQL', () => {
    const rawFn =
      "CREATE DEFINER=`root`@`localhost` FUNCTION `calc_discount`(p_amount DECIMAL(14,2), p_vip TINYINT) RETURNS decimal(14,2) DETERMINISTIC NO SQL SQL SECURITY DEFINER COMMENT 'VIP discount' BEGIN RETURN IF(p_vip = 1, p_amount * 0.9, p_amount); END";
    const draft = parseRoutineDraft(
      'mysql',
      'function',
      {
        schema: 'rivet_test',
        name: 'calc_discount',
        kind: 'function',
        language: 'SQL',
        returnType: 'decimal(14,2)',
      },
      rawFn,
    );
    expect(draft.params.map((p) => `${p.name}:${p.dataType}`)).toEqual([
      'p_amount:DECIMAL(14,2)',
      'p_vip:TINYINT',
    ]);
    expect(draft.deterministic).toBe(true);
    expect(draft.dataAccess).toBe('NO SQL');
    expect(draft.comment).toBe('VIP discount');
    expect(draft.bodySql).toContain('RETURN IF(p_vip = 1');

    const ddl = buildRoutineDdl({
      engine: 'mysql',
      name: 'calc_discount',
      draft,
      includeDrop: true,
    });
    expect(ddl).toContain('DROP FUNCTION IF EXISTS `calc_discount`;');
    expect(ddl).toContain('CREATE DEFINER = `root`@`localhost` FUNCTION `calc_discount`');
    expect(ddl).toContain('RETURNS decimal(14,2)');
    expect(ddl).toContain('DETERMINISTIC');

    const callSql = buildRoutineCallSql({
      engine: 'mysql',
      name: 'calc_discount',
      routineKind: 'function',
      args: [
        { param: draft.params[0]!, value: '100.50', isNull: false, rawMode: false },
        { param: draft.params[1]!, value: '1', isNull: false, rawMode: false },
      ],
    });
    expect(callSql).toBe('SELECT `calc_discount`(100.50, 1) AS result;');
  });
});
