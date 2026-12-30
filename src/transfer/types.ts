export type ImportCell =
  | { state: 'missing' }
  | { state: 'sqlNull' }
  | { state: 'emptyString'; value: string }
  | { state: 'value'; value: string };

export type ConflictMode = 'insert' | 'upsert' | 'ignore';
export type ExportFormat = 'csv' | 'json' | 'sql';
export type ExportMaskMode = 'masked' | 'unmaskedAuthorized';

export interface CsvImportOptions {
  literalNullAsSqlNull: boolean;
  nullTokens: string[];
  delimiter: number;
  batchSize: number;
}

export interface ImportRowError {
  rowNumber: number;
  column?: string | null;
  errorCode: string;
  message: string;
  retryable: boolean;
}

export interface ImportResult {
  imported: number;
  updated: number;
  skipped: number;
  failed: number;
  cancelled: boolean;
  errors: ImportRowError[];
}

export interface ExportResult {
  rowsWritten: number;
  bytesWritten: number;
  cancelled: boolean;
  destinationPath?: string | null;
}

export interface CsvPreviewResult {
  headers: string[];
  rows: Record<string, ImportCell>[];
  parseError: string | null;
}

/**
 * Pure RFC-4180 client-side preview parser for the Import Wizard.
 * - Handles BOM, CRLF/LF, commas inside quotes, escaped `""`, and embedded newlines.
 * - Masks email/token previews in UI so sensitive sample data is never displayed raw.
 * - Never acts as execution authority; Rust Core re-parses the scoped file handle.
 */
export function previewCsvFourState(
  rawText: string,
  tableColumns: string[],
  options: Pick<CsvImportOptions, 'literalNullAsSqlNull' | 'nullTokens'> & { delimiter?: number },
  maxPreviewRows = 10,
): CsvPreviewResult {
  const delimChar = String.fromCharCode(options.delimiter ?? 44);
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const records: { text: string; quoted: boolean }[][] = [];
  let i = 0;
  const len = text.length;

  while (i < len && records.length <= maxPreviewRows) {
    while (i < len && (text[i] === '\r' || text[i] === '\n')) {
      i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1;
    }
    if (i >= len) break;

    const fields: { text: string; quoted: boolean }[] = [];
    while (true) {
      if (text[i] === '"') {
        i += 1;
        let val = '';
        let closed = false;
        while (i < len) {
          if (text[i] === '"') {
            if (text[i + 1] === '"') {
              val += '"';
              i += 2;
              continue;
            }
            i += 1;
            closed = true;
            break;
          }
          val += text[i];
          i += 1;
        }
        if (!closed) {
          return { headers: [], rows: [], parseError: '存在未闭合的双引号字段 (RFC-4180)' };
        }
        fields.push({ text: val, quoted: true });
        if (text[i] === delimChar) {
          i += 1;
          if (i >= len || text[i] === '\r' || text[i] === '\n') {
            fields.push({ text: '', quoted: false });
            break;
          }
          continue;
        }
        break;
      } else {
        const start = i;
        while (i < len && text[i] !== delimChar && text[i] !== '\r' && text[i] !== '\n') {
          if (text[i] === '"') {
            return { headers: [], rows: [], parseError: '非引号字段中出现非法双引号' };
          }
          i += 1;
        }
        fields.push({ text: text.slice(start, i), quoted: false });
        if (text[i] === delimChar) {
          i += 1;
          if (i >= len || text[i] === '\r' || text[i] === '\n') {
            fields.push({ text: '', quoted: false });
            break;
          }
          continue;
        }
        break;
      }
    }
    if (text[i] === '\r') i += 1;
    if (text[i] === '\n') i += 1;
    records.push(fields);
  }

  if (records.length === 0) {
    return { headers: [], rows: [], parseError: null };
  }

  const headers = records[0]!.map((f) => f.text);
  const seenHeaders = new Set<string>();
  for (const h of headers) {
    if (h.trim().length === 0) {
      return { headers: [], rows: [], parseError: 'CSV 表头包含空列名' };
    }
    if (seenHeaders.has(h)) {
      return { headers: [], rows: [], parseError: `CSV 表头存在重复列名: ${h}` };
    }
    seenHeaders.add(h);
  }
  const hdrIdx = new Map<string, number>(headers.map((h, idx) => [h, idx]));
  const rows: Record<string, ImportCell>[] = [];

  for (let r = 1; r < records.length; r += 1) {
    const rec = records[r]!;
    const mapped: Record<string, ImportCell> = {};
    for (const col of tableColumns) {
      const idx = hdrIdx.get(col);
      if (idx === undefined || idx >= rec.length) {
        mapped[col] = { state: 'missing' };
        continue;
      }
      const field = rec[idx]!;
      if (field.text === '') {
        mapped[col] = { state: 'emptyString', value: '' };
      } else if (
        !field.quoted &&
        ((options.literalNullAsSqlNull && field.text.toUpperCase() === 'NULL') ||
          options.nullTokens.includes(field.text))
      ) {
        mapped[col] = { state: 'sqlNull' };
      } else {
        mapped[col] = { state: 'value', value: maskPreviewSensitiveValue(field.text) };
      }
    }
    rows.push(mapped);
  }

  return { headers, rows, parseError: null };
}

function maskPreviewSensitiveValue(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('sk-') || t.startsWith('ghp_') || t.startsWith('Bearer ')) {
    return '[MASKED_SECRET]';
  }
  const at = t.indexOf('@');
  if (at > 0 && t.indexOf('.', at) > at + 1 && !t.includes(' ')) {
    const prefix = t.slice(0, Math.min(2, at));
    return `${prefix}***${t.slice(at)}`;
  }
  return raw;
}
