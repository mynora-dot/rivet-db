import { describe, expect, it } from 'vitest';
import {
  buildLiveTablePreviewSql,
  classifyNavicatTypeGroup,
  composeColumnDataType,
  defaultLengthForType,
  getEngineTypeOptions,
  parseColumnDataType,
} from './navicatTableModel';

describe('navicatTableModel helpers', () => {
  it('parses and composes length, decimals, unsigned, zerofill, and enum values cleanly', () => {
    const parsedVarchar = parseColumnDataType('VARCHAR(128)');
    expect(parsedVarchar).toEqual({
      baseType: 'varchar',
      length: '128',
      decimals: '',
      unsigned: false,
      zerofill: false,
      enumValues: '',
    });

    const parsedDec = parseColumnDataType('DECIMAL(12, 2) UNSIGNED');
    expect(parsedDec.baseType).toBe('decimal');
    expect(parsedDec.length).toBe('12');
    expect(parsedDec.decimals).toBe('2');
    expect(parsedDec.unsigned).toBe(true);
    expect(composeColumnDataType(parsedDec, 'mysql')).toBe('decimal(12,2) UNSIGNED');
    expect(composeColumnDataType(parsedDec, 'postgres')).toBe('decimal(12,2)');

    const parsedEnum = parseColumnDataType(`ENUM('pending','paid')`);
    expect(parsedEnum.baseType).toBe('enum');
    expect(parsedEnum.enumValues).toBe(`'pending','paid'`);
    expect(composeColumnDataType(parsedEnum, 'mysql')).toBe(`enum('pending','paid')`);
  });

  it('classifies type groups and provides dialect-specific defaults', () => {
    expect(classifyNavicatTypeGroup('bigint')).toBe('integer');
    expect(classifyNavicatTypeGroup('decimal')).toBe('decimal');
    expect(classifyNavicatTypeGroup('varchar')).toBe('string');
    expect(classifyNavicatTypeGroup('timestamp')).toBe('datetime');
    expect(classifyNavicatTypeGroup('enum')).toBe('enum');
    expect(defaultLengthForType('varchar', 'mysql')).toEqual({ length: '255', decimals: '' });
    expect(defaultLengthForType('decimal', 'mysql')).toEqual({ length: '10', decimals: '2' });
    expect(getEngineTypeOptions('postgres')).toContain('jsonb');
    expect(getEngineTypeOptions('mysql')).toContain('enum');
  });

  it('generates real-time Navicat CREATE TABLE preview SQL with PK, indexes, FKs, checks, options, partitions, and comments', () => {
    const sql = buildLiveTablePreviewSql({
      engine: 'mysql',
      schemaName: 'rivet_test',
      tableName: 'orders',
      columns: [
        { name: 'id', dataType: 'bigint(20) UNSIGNED', nullable: false, isPrimaryKey: true, autoIncrement: true, defaultExpr: null, comment: '主键ID' },
        { name: 'amount', dataType: 'decimal(10,2)', nullable: false, isPrimaryKey: false, autoIncrement: false, defaultExpr: '0.00', comment: '金额' },
      ],
      indexes: [{ name: 'idx_amount', columns: ['amount'], unique: false, method: 'BTREE', whereClause: null }],
      extendedIndexByIdx: { 0: { indexType: 'NORMAL', comment: '金额索引', keyBlockSize: '8', invisible: true } },
      checks: [{ name: 'chk_amount', expression: 'amount >= 0' }],
      extendedCheckByIdx: { 0: { notEnforced: true } },
      tableOptions: {
        engineName: 'InnoDB',
        charset: 'utf8mb4',
        collation: 'utf8mb4_0900_ai_ci',
        comment: '订单表',
        partitionBy: 'HASH',
        partitionExpr: 'id',
        partitionCount: '4',
      },
    });

    expect(sql).toContain('CREATE TABLE `rivet_test`.`orders`');
    expect(sql).toContain('`id` bigint(20) UNSIGNED NOT NULL AUTO_INCREMENT COMMENT \'主键ID\'');
    expect(sql).toContain('PRIMARY KEY (`id`)');
    expect(sql).toContain('INDEX `idx_amount`(`amount`) USING BTREE KEY_BLOCK_SIZE = 8 COMMENT \'金额索引\' INVISIBLE');
    expect(sql).toContain('CONSTRAINT `chk_amount` CHECK (amount >= 0) NOT ENFORCED');
    expect(sql).toContain('ENGINE = InnoDB');
    expect(sql).toContain('COMMENT = \'订单表\'');
    expect(sql).toContain('PARTITION BY HASH (id) PARTITIONS 4');
  });
});
