import type { ValueEnvelopeV2 } from '../ipc/query_v1';

export interface DisplayCell {
  text: string;
  isNull: boolean;
  isEmptyString: boolean;
  isNumeric: boolean;
  precisionUnknown: boolean;
  badge: string | null;
}

/**
 * Lossless display adapter for `ValueEnvelopeV2`.
 * Never invokes JS `Number()` or `parseFloat()` on BIGINT / UInt64 / DECIMAL values.
 * Note: PII masking is enforced in Rust Core (`MaskingPolicy`); this module only renders DTOs.
 */
export function formatEnvelopeForGrid(value: ValueEnvelopeV2 | undefined): DisplayCell {
  if (!value || value.kind === 'null') {
    return {
      text: 'NULL',
      isNull: true,
      isEmptyString: false,
      isNumeric: false,
      precisionUnknown: false,
      badge: null,
    };
  }

  switch (value.kind) {
    case 'int64':
    case 'uInt64':
      return {
        text: value.text,
        isNull: false,
        isEmptyString: false,
        isNumeric: true,
        precisionUnknown: false,
        badge: null,
      };
    case 'decimal':
      return {
        text: value.text,
        isNull: false,
        isEmptyString: false,
        isNumeric: true,
        precisionUnknown: false,
        badge: null,
      };
    case 'float64':
      return {
        text: value.special ?? value.text,
        isNull: false,
        isEmptyString: false,
        isNumeric: true,
        precisionUnknown: value.precisionUnknown,
        badge: value.precisionUnknown ? 'REAL?' : null,
      };
    case 'text': {
      const isMasked =
        value.text === '[MASKED_SECRET]' ||
        value.text === '[MASKED]' ||
        value.text.includes('***');
      return {
        text: value.text.length === 0 ? '""' : value.text,
        isNull: false,
        isEmptyString: value.text.length === 0,
        isNumeric: false,
        precisionUnknown: false,
        badge: isMasked ? 'PII' : null,
      };
    }
    case 'uuid':
    case 'timestamp':
      return {
        text: value.text,
        isNull: false,
        isEmptyString: false,
        isNumeric: false,
        precisionUnknown: false,
        badge: null,
      };
    case 'json':
      return {
        text: value.text,
        isNull: false,
        isEmptyString: false,
        isNumeric: false,
        precisionUnknown: false,
        badge: value.binary ? 'JSONB' : 'JSON',
      };
    case 'blob':
      return {
        text: `0x${value.previewHex}${value.truncated ? '…' : ''}`,
        isNull: false,
        isEmptyString: false,
        isNumeric: false,
        precisionUnknown: false,
        badge: `${value.byteLen} B`,
      };
  }
}
