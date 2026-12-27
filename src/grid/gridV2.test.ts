import { describe, expect, it } from 'vitest';
import type { SchemaColumnDto, ValueEnvelopeV2 } from '../ipc/query_v1';
import {
  formatSelectionAs,
  normalizeSelectionRange,
  parseClipboardGrid,
} from './clipboard';
import { buildServerWhereSql, createFilterCondition } from './filters';
import { buildInlineBlobResponse } from './masking';
import {
  classifyColumnEditorKind,
  parseEnumOptions,
  validateTypedCellInput,
} from './typeEditors';

const COLS: SchemaColumnDto[] = [
  { name: 'id', dataType: 'BIGINT', nullable: false, isPrimaryKey: true },
  { name: 'status', dataType: "ENUM('PENDING','PAID','SHIPPED')", nullable: false, isPrimaryKey: false },
  { name: 'active', dataType: 'BOOLEAN', nullable: false, isPrimaryKey: false },
  { name: 'metadata', dataType: 'JSONB', nullable: true, isPrimaryKey: false },
  { name: 'amount', dataType: 'DECIMAL(18,2)', nullable: false, isPrimaryKey: false },
];

describe('P0-D DataGrid v2 helpers', () => {
  it('builds multi-column AND/OR server WHERE clauses while keeping BIGINT precision intact', () => {
    const c1 = createFilterCondition('id', '>=', '1871549203847192576');
    const c2 = createFilterCondition('status', 'IN', 'PAID, SHIPPED');
    const c3 = createFilterCondition('metadata', 'IS NOT NULL', '');

    const andSql = buildServerWhereSql('postgres', [c1, c2, c3], 'AND', COLS);
    expect(andSql).toBe(
      `("id" >= 1871549203847192576) AND ("status" IN ('PAID', 'SHIPPED')) AND ("metadata" IS NOT NULL)`,
    );

    const orSql = buildServerWhereSql('mysql', [c1, c2], 'OR', COLS);
    expect(orSql).toBe("(`id` >= 1871549203847192576) OR (`status` IN ('PAID', 'SHIPPED'))");
  });

  it('formats multi-cell selections as TSV, CSV, JSON, Markdown, and SQL INSERT without losing 19-digit precision', () => {
    const norm = normalizeSelectionRange({
      anchor: { rowIndex: 3, colIndex: 2 },
      focus: { rowIndex: 1, colIndex: 0 },
    });
    expect(norm).toEqual({ minRow: 1, maxRow: 3, minCol: 0, maxCol: 2 });

    const rows: ValueEnvelopeV2[][] = [
      [
        { kind: 'int64', text: '1871549203847192576', signed: true },
        { kind: 'text', text: 'li***@acme.dev' },
        { kind: 'null', nullable: true },
      ],
    ];
    const columns = ['snowflake_id', 'email', 'note'];

    expect(formatSelectionAs('tsv', { columns, rows })).toBe(
      '1871549203847192576\tli***@acme.dev\tNULL',
    );
    expect(formatSelectionAs('csv', { columns, rows })).toContain(
      '1871549203847192576,li***@acme.dev,\\N',
    );
    expect(formatSelectionAs('json', { columns, rows })).toContain('"1871549203847192576"');
    expect(formatSelectionAs('markdown', { columns, rows })).toContain(
      '| 1871549203847192576 | li***@acme.dev | NULL |',
    );
    expect(
      formatSelectionAs('sql', { columns, rows, tableName: 'orders', engine: 'postgres' }),
    ).toBe(
      `INSERT INTO "orders" ("snowflake_id", "email", "note") VALUES (1871549203847192576, 'li***@acme.dev', NULL);`,
    );

    expect(parseClipboardGrid('a\tb\r\nc\td\r\n')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('classifies column editor kinds and validates JSON, ENUM, boolean, BIGINT/DECIMAL, and NOT NULL', () => {
    expect(classifyColumnEditorKind(COLS[0], undefined, 'id')).toBe('integer');
    expect(classifyColumnEditorKind(COLS[1], undefined, 'status')).toBe('enum');
    expect(classifyColumnEditorKind(COLS[2], undefined, 'active')).toBe('boolean');
    expect(classifyColumnEditorKind(COLS[3], undefined, 'metadata')).toBe('json');
    expect(classifyColumnEditorKind(COLS[4], undefined, 'amount')).toBe('decimal');
    expect(parseEnumOptions(COLS[1]!.dataType)).toEqual(['PENDING', 'PAID', 'SHIPPED']);

    expect(validateTypedCellInput('integer', '1871549203847192576', false, COLS[0]).ok).toBe(true);
    expect(validateTypedCellInput('integer', '12.34', false, COLS[0]).ok).toBe(false);
    expect(validateTypedCellInput('integer', '', true, COLS[0]).ok).toBe(false);
    expect(validateTypedCellInput('enum', 'PAID', false, COLS[1]).ok).toBe(true);
    expect(validateTypedCellInput('enum', 'INVALID', false, COLS[1]).ok).toBe(false);
    expect(validateTypedCellInput('json', '{"a":1}', false, COLS[3]).ok).toBe(true);
    expect(validateTypedCellInput('json', '{broken', false, COLS[3]).ok).toBe(false);
    expect(validateTypedCellInput('boolean', 'true', false, COLS[2]).normalized).toBe('1');
  });

  it('decodes inline BLOB previews to UTF-8 text or binary metadata without needing a table PK', () => {
    const cityBlob = buildInlineBlobResponse('city', {
      kind: 'blob',
      byteLen: 6,
      previewHex: 'e4b88ae6b5b7',
      truncated: false,
    });
    expect(cityBlob.utf8Preview).toBe('上海');
    expect(cityBlob.returnedBytes).toBe(6);
    expect(cityBlob.truncated).toBe(false);
    expect(cityBlob.mimeHint).toBe('text/plain; charset=utf-8');

    const pngBlob = buildInlineBlobResponse('avatar', {
      kind: 'blob',
      byteLen: 1024,
      previewHex: '89504e470d0a1a0a0000000d',
      truncated: true,
    });
    expect(pngBlob.utf8Preview).toBeNull();
    expect(pngBlob.mimeHint).toBe('image/png');
    expect(pngBlob.returnedBytes).toBe(12);
    expect(pngBlob.truncated).toBe(true);
  });
});
