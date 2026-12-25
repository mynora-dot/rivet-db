import { describe, expect, it } from 'vitest';
import { formatIpcError } from '../ipc/query_v1';
import { previewCsvFourState } from './types';

describe('Frontend Import/Export Transfer Wizard Preview (T3-06)', () => {
  it('formats structured IPC errors cleanly without [object Object]', () => {
    expect(
      formatIpcError({ code: 'FORBIDDEN', message: 'write denied', requestId: 'req-1' }),
    ).toBe('[FORBIDDEN] write denied');
    expect(formatIpcError(new Error('network timeout'))).toBe('network timeout');
    expect(formatIpcError('raw error')).toBe('raw error');
  });

  it('parses RFC-4180 commas, escaped quotes, embedded newlines, four-state cells, and masks PII preview', () => {
    const sample =
      '\uFEFFid,email,note\r\n1,ops.admin@acme.cn,"hello, ""world"""\r\n2,"line1\nline2",NULL\r\n3,"",sk-live-secret99\r\n';
    const cols = ['id', 'email', 'note', 'amount'];

    const res = previewCsvFourState(sample, cols, {
      literalNullAsSqlNull: true,
      nullTokens: [],
    });
    expect(res.parseError).toBeNull();
    expect(res.rows.length).toBe(3);

    // Missing column (`amount`) is explicitly Missing
    expect(res.rows[0]?.amount).toEqual({ state: 'missing' });
    // Email is masked in UI preview
    expect(res.rows[0]?.email).toEqual({ state: 'value', value: 'op***@acme.cn' });
    // Escaped quotes & commas preserved
    expect(res.rows[0]?.note).toEqual({ state: 'value', value: 'hello, "world"' });
    // Embedded newline & SQL NULL preserved
    expect(res.rows[1]?.email).toEqual({ state: 'value', value: 'line1\nline2' });
    expect(res.rows[1]?.note).toEqual({ state: 'sqlNull' });
    // Empty quoted string vs Secret token masked
    expect(res.rows[2]?.email).toEqual({ state: 'emptyString', value: '' });
    expect(res.rows[2]?.note).toEqual({ state: 'value', value: '[MASKED_SECRET]' });

    // Unclosed quote fails closed
    const bad = previewCsvFourState('id,note\n1,"unterminated', cols, {
      literalNullAsSqlNull: false,
      nullTokens: [],
    });
    expect(bad.parseError).toBeTruthy();

    // Duplicate & empty CSV headers fail closed (matching Rust core)
    const dup = previewCsvFourState('id,note,note\n1,a,b', cols, {
      literalNullAsSqlNull: false,
      nullTokens: [],
    });
    expect(dup.parseError).toContain('重复列名');

    const emptyHdr = previewCsvFourState('id,,note\n1,a,b', cols, {
      literalNullAsSqlNull: false,
      nullTokens: [],
    });
    expect(emptyHdr.parseError).toContain('空列名');
  });
});
