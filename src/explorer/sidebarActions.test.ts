import { describe, expect, it } from 'vitest';
import {
  buildAlterDatabaseSql,
  buildClearTableSql,
  buildConnectionShareText,
  buildCopyTableSql,
  buildCreateCheckTemplateSql,
  buildCreateDatabaseSql,
  buildCreateTriggerTemplateSql,
  buildDataDictionaryMarkdown,
  buildDropColumnSql,
  buildDropDatabaseSql,
  buildDropForeignKeySql,
  buildGrantTemplateSql,
  buildRenameColumnSql,
  buildRenameIndexSql,
  buildSampleInsertSql,
  buildTableMaintenanceSql,
  buildTruncateTableSql,
  CONNECTION_COLOR_PRESETS,
} from './sidebarActions';

describe('sidebarActions SQL & dictionary helpers', () => {
  it('generates dialect-aware database DDL', () => {
    expect(buildCreateDatabaseSql('mysql', 'shop_db', 'utf8mb4', 'utf8mb4_0900_ai_ci')).toBe(
      'CREATE DATABASE `shop_db` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;',
    );
    expect(buildCreateDatabaseSql('postgres', 'shop_db', 'UTF8')).toBe(
      `CREATE DATABASE "shop_db" WITH ENCODING 'UTF8';`,
    );
    expect(buildAlterDatabaseSql('mysql', 'shop_db', 'utf8mb4', 'utf8mb4_unicode_ci')).toContain(
      'ALTER DATABASE `shop_db`',
    );
    expect(buildDropDatabaseSql('mysql', 'shop_db')).toBe('DROP DATABASE `shop_db`;');
    expect(buildDropDatabaseSql('sqlite', 'aux')).toBe('DETACH DATABASE "aux";');
  });

  it('distinguishes clear (DELETE) vs truncate (TRUNCATE) and copy table modes', () => {
    expect(buildClearTableSql('mysql', 'rivet_test', 'orders')).toBe(
      'DELETE FROM `rivet_test`.`orders`;',
    );
    expect(buildTruncateTableSql('mysql', 'rivet_test', 'orders')).toBe(
      'TRUNCATE TABLE `rivet_test`.`orders`;',
    );
    expect(buildTruncateTableSql('sqlite', 'main', 'orders')).toBe('DELETE FROM "orders";');
    expect(buildCopyTableSql('mysql', 'rivet_test', 'orders', 'structure_only')).toBe(
      'CREATE TABLE `rivet_test`.`orders_copy` LIKE `rivet_test`.`orders`;',
    );
    expect(buildCopyTableSql('postgres', 'public', 'orders', 'structure_only')).toBe(
      'CREATE TABLE "public"."orders_copy" (LIKE "public"."orders" INCLUDING ALL);',
    );
    expect(buildCopyTableSql('mysql', 'rivet_test', 'orders', 'structure_and_data')).toContain(
      'INSERT INTO `rivet_test`.`orders_copy` SELECT * FROM `rivet_test`.`orders`;',
    );
  });

  it('generates maintenance, grant, column, index, FK, check, and trigger SQL', () => {
    expect(buildTableMaintenanceSql('mysql', 'rivet_test', 'orders', 'optimize')).toBe(
      'OPTIMIZE TABLE `rivet_test`.`orders`;',
    );
    expect(buildTableMaintenanceSql('postgres', 'public', 'orders', 'optimize')).toBe(
      'VACUUM (ANALYZE) "public"."orders";',
    );
    expect(buildTableMaintenanceSql('sqlite', 'main', 'orders', 'check')).toBe(
      'PRAGMA integrity_check;',
    );
    expect(buildGrantTemplateSql('mysql', 'rivet_test', 'orders')).toContain('GRANT SELECT');
    expect(buildDropColumnSql('postgres', 'public', 'orders', 'legacy_col')).toBe(
      'ALTER TABLE "public"."orders" DROP COLUMN "legacy_col";',
    );
    expect(buildRenameColumnSql('mysql', 'rivet_test', 'orders', 'old_c', 'new_c')).toBe(
      'ALTER TABLE `rivet_test`.`orders` RENAME COLUMN `old_c` TO `new_c`;',
    );
    expect(buildRenameIndexSql('mysql', 'rivet_test', 'orders', 'idx_a', 'idx_b')).toBe(
      'ALTER TABLE `rivet_test`.`orders` RENAME INDEX `idx_a` TO `idx_b`;',
    );
    expect(buildDropForeignKeySql('mysql', 'rivet_test', 'order_items', 'fk_items_order')).toBe(
      'ALTER TABLE `rivet_test`.`order_items` DROP FOREIGN KEY `fk_items_order`;',
    );
    expect(buildDropForeignKeySql('postgres', 'public', 'order_items', 'fk_items_order')).toBe(
      'ALTER TABLE "public"."order_items" DROP CONSTRAINT "fk_items_order";',
    );
    expect(buildCreateCheckTemplateSql('mysql', 'rivet_test', 'orders', 'total_amount')).toContain(
      'ADD CONSTRAINT `chk_orders_total_amount` CHECK',
    );
    expect(buildCreateTriggerTemplateSql('mysql', 'rivet_test', 'orders')).toContain(
      'CREATE TRIGGER `trg_orders_before_update`',
    );
  });

  it('builds Markdown data dictionary, sample inserts, and password-free share URI', () => {
    const sampleTable = {
      schema: 'rivet_test',
      name: 'orders',
      engine: 'InnoDB',
      rowCountEstimate: 5,
      comment: '订单主表',
      columns: [
        { name: 'id', dataType: 'BIGINT', nullable: false, isPrimaryKey: true },
        { name: 'order_no', dataType: 'VARCHAR(64)', nullable: false, isPrimaryKey: false },
        { name: 'total_amount', dataType: 'DECIMAL(12,2)', nullable: false, isPrimaryKey: false },
      ],
      foreignKeys: [{ fromColumn: 'user_id', toTable: 'users', toColumn: 'id', onDelete: 'RESTRICT' }],
    };

    const md = buildDataDictionaryMarkdown({
      connName: 'localhost',
      engine: 'mysql',
      schema: 'rivet_test',
      tables: [sampleTable],
    });
    expect(md).toContain('# 数据字典 · rivet_test');
    expect(md).toContain('`orders`');
    expect(md).toContain('订单主表');
    expect(md).toContain('`user_id` → `users.id`');

    const insertSql = buildSampleInsertSql('mysql', 'rivet_test', sampleTable, 2);
    expect(insertSql).toContain('INSERT INTO `rivet_test`.`orders` (`order_no`, `total_amount`)');

    const shareUri = buildConnectionShareText({
      name: 'localhost',
      engine: 'mysql',
      host: '127.0.0.1',
      port: 3306,
      database: 'rivet_test',
      username: 'root',
      environment: 'DEV',
    });
    expect(shareUri).toBe('mysql://root@127.0.0.1:3306/rivet_test');
    expect(CONNECTION_COLOR_PRESETS.length).toBeGreaterThanOrEqual(8);
  });
});
