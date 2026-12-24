import { describe, expect, it } from 'vitest';
import {
  ALLOWED_PAGE_SIZES,
  advanceKeysetCursor,
  buildKeysetPageRequest,
  createInitialKeysetState,
  normalizePageSize,
  rewindKeysetCursor,
} from './keyset';
import { formatEnvelopeForGrid } from './masking';

describe('DataGrid Keyset & ValueEnvelopeV2 Display (T1-05)', () => {
  it('enforces allowed page sizes 50/100/500/1000 and opaque keyset cursors', () => {
    expect([...ALLOWED_PAGE_SIZES]).toEqual([50, 100, 500, 1000]);
    expect(normalizePageSize(250)).toBe(500);
    expect(normalizePageSize(1000)).toBe(1000);

    const s0 = createInitialKeysetState(100);
    expect(buildKeysetPageRequest(s0)).toEqual({
      mode: 'keyset',
      limit: 100,
      cursor: null,
    });

    const s1 = advanceKeysetCursor({ ...s0, nextCursor: 'opaque_tok_p2' });
    expect(s1.cursor).toBe('opaque_tok_p2');
    expect(s1.prevCursors).toEqual([null]);

    const sBack = rewindKeysetCursor(s1);
    expect(sBack.cursor).toBeNull();
    expect(sBack.nextCursor).toBe('opaque_tok_p2');
  });

  it('preserves 19-digit BIGINT, 38-digit DECIMAL, NULL vs empty string, and precisionUnknown', () => {
    const sf = formatEnvelopeForGrid({
      kind: 'int64',
      text: '1871549203847192576',
      signed: true,
    });
    expect(sf.text).toBe('1871549203847192576');
    expect(sf.isNumeric).toBe(true);
    expect(sf.precisionUnknown).toBe(false);

    const dec = formatEnvelopeForGrid({
      kind: 'decimal',
      text: '99999999999999999999.999999999999999999',
      precision: 38,
      scale: 18,
    });
    expect(dec.text).toBe('99999999999999999999.999999999999999999');

    const realApprox = formatEnvelopeForGrid({
      kind: 'float64',
      text: '12345.6789',
      special: null,
      precisionUnknown: true,
    });
    expect(realApprox.precisionUnknown).toBe(true);
    expect(realApprox.badge).toBe('REAL?');

    const nullCell = formatEnvelopeForGrid({ kind: 'null', nullable: true });
    const emptyStr = formatEnvelopeForGrid({ kind: 'text', text: '' });
    expect(nullCell.isNull).toBe(true);
    expect(nullCell.text).toBe('NULL');
    expect(emptyStr.isNull).toBe(false);
    expect(emptyStr.isEmptyString).toBe(true);
    expect(emptyStr.text).toBe('""');
  });
});
