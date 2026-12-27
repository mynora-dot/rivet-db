import type { ReadBlobResponseDto, ValueEnvelopeV2 } from '../ipc/query_v1';

/**
 * Decodes an inline `ValueEnvelopeV2` BLOB preview into a `ReadBlobResponseDto`
 * so SQL console results, JOIN/GROUP BY projections, and small non-truncated BLOBs
 * can be inspected (HEX / UTF-8 / image) without requiring a table primary key.
 */
export function buildInlineBlobResponse(
  column: string,
  cell: Extract<ValueEnvelopeV2, { kind: 'blob' }>,
): ReadBlobResponseDto {
  const cleanHex = cell.previewHex.trim().toLowerCase();
  const pairs = cleanHex.match(/[0-9a-f]{2}/g) ?? [];
  const bytes = new Uint8Array(pairs.map((h) => parseInt(h, 16)));

  let utf8Preview: string | null = null;
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!decoded.includes('\u0000')) {
      utf8Preview = decoded;
    }
  } catch {
    utf8Preview = null;
  }

  let mimeHint: string | null = null;
  if (cleanHex.startsWith('89504e470d0a1a0a')) {
    mimeHint = 'image/png';
  } else if (cleanHex.startsWith('ffd8ff')) {
    mimeHint = 'image/jpeg';
  } else if (cleanHex.startsWith('47494638')) {
    mimeHint = 'image/gif';
  } else if (cleanHex.startsWith('52494646') && cleanHex.slice(16, 24) === '57454250') {
    mimeHint = 'image/webp';
  } else if (utf8Preview !== null) {
    mimeHint = 'text/plain; charset=utf-8';
  }

  return {
    column,
    byteLen: cell.byteLen,
    returnedBytes: bytes.length,
    truncated: cell.truncated,
    hex: cleanHex,
    utf8Preview,
    mimeHint,
  };
}

export interface DisplayCell {
  text: string;
  rawText?: string;
  isNull: boolean;
  isEmptyString: boolean;
  isNumeric: boolean;
  precisionUnknown: boolean;
  badge: string | null;
}

export interface DisplayFormatOptions {
  nullDisplay?: string;
  datetimeFormat?: 'raw' | 'local' | 'utc';
}

function formatDatePartsLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function formatTimestampDisplay(raw: string, mode: 'raw' | 'local' | 'utc'): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  if (mode === 'raw') {
    // Friendly human-readable default: remove ISO `T` separator and trailing `.000Z`/`Z`
    // while keeping full raw ISO value available in `rawText` for tooltips & lossless edits.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(trimmed)) {
      const parsed = new Date(trimmed);
      if (!Number.isNaN(parsed.getTime())) {
        return formatDatePartsLocal(parsed);
      }
      return trimmed.replace('T', ' ').replace(/(?:\.0+)?Z$/i, '');
    }
    return trimmed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return raw;
  if (mode === 'utc') {
    return parsed.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
  }
  return formatDatePartsLocal(parsed);
}

/**
 * Lossless display adapter for `ValueEnvelopeV2`.
 * Never invokes JS `Number()` or `parseFloat()` on BIGINT / UInt64 / DECIMAL values.
 * Note: PII masking is enforced in Rust Core (`MaskingPolicy`); this module only renders DTOs.
 */
export function formatEnvelopeForGrid(
  value: ValueEnvelopeV2 | undefined,
  options?: DisplayFormatOptions,
): DisplayCell {
  const nullText = options?.nullDisplay ?? 'NULL';
  const dtMode = options?.datetimeFormat ?? 'raw';

  if (!value || value.kind === 'null') {
    return {
      text: nullText,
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
      return {
        text: value.text,
        isNull: false,
        isEmptyString: false,
        isNumeric: false,
        precisionUnknown: false,
        badge: null,
      };
    case 'timestamp':
      return {
        text: formatTimestampDisplay(value.text, dtMode),
        rawText: value.text,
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
