import type { ValueEnvelopeV2 } from '../ipc/query_v1';
import { formatEnvelopeForGrid } from './masking';

export interface CellCoord {
  rowIndex: number;
  colIndex: number;
}

export interface CellSelectionRange {
  anchor: CellCoord;
  focus: CellCoord;
}

export interface NormalizedSelectionRange {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
}

export type GridCopyFormat = 'tsv' | 'csv' | 'json' | 'markdown' | 'sql';

export function normalizeSelectionRange(range: CellSelectionRange): NormalizedSelectionRange {
  return {
    minRow: Math.min(range.anchor.rowIndex, range.focus.rowIndex),
    maxRow: Math.max(range.anchor.rowIndex, range.focus.rowIndex),
    minCol: Math.min(range.anchor.colIndex, range.focus.colIndex),
    maxCol: Math.max(range.anchor.colIndex, range.focus.colIndex),
  };
}

export function isCellInSelection(
  range: CellSelectionRange | null,
  rowIndex: number,
  colIndex: number,
): boolean {
  if (!range) return false;
  const norm = normalizeSelectionRange(range);
  return (
    rowIndex >= norm.minRow &&
    rowIndex <= norm.maxRow &&
    colIndex >= norm.minCol &&
    colIndex <= norm.maxCol
  );
}

function cellPlainText(cell: ValueEnvelopeV2 | undefined): string {
  if (!cell) return '';
  const fmt = formatEnvelopeForGrid(cell);
  if (fmt.isNull) return 'NULL';
  if (fmt.isEmptyString) return '';
  return fmt.text;
}

function escapeCsvCell(text: string): string {
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function quoteIdent(engine: 'sqlite' | 'mysql' | 'postgres', name: string): string {
  if (engine === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

function envelopeToSqlLiteral(engine: 'sqlite' | 'mysql' | 'postgres', cell: ValueEnvelopeV2 | undefined): string {
  if (!cell || cell.kind === 'null') return 'NULL';
  if (cell.kind === 'int64' || cell.kind === 'uInt64' || cell.kind === 'decimal') {
    return cell.text;
  }
  if (cell.kind === 'blob') {
    return engine === 'postgres'
      ? `decode('${cell.previewHex}', 'hex')`
      : `X'${cell.previewHex}'`;
  }
  const text = 'text' in cell ? cell.text : '';
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * Formats a rectangular selection of already-masked `ValueEnvelopeV2` grid cells into
 * TSV, CSV, JSON, Markdown table, or SQL INSERT statements without ever converting
 * BIGINT / UNSIGNED BIGINT / DECIMAL through JS `Number`.
 */
export function formatSelectionAs(
  format: GridCopyFormat,
  params: {
    columns: string[];
    rows: ValueEnvelopeV2[][];
    tableName?: string;
    engine?: 'sqlite' | 'mysql' | 'postgres';
    includeHeaders?: boolean;
  },
): string {
  const { columns, rows, tableName = 'table_name', engine = 'sqlite', includeHeaders = true } = params;
  if (columns.length === 0 || rows.length === 0) return '';

  if (format === 'tsv') {
    const lines = rows.map((row) =>
      columns.map((_, ci) => cellPlainText(row[ci]).replace(/\t/g, ' ').replace(/\r?\n/g, ' ')).join('\t'),
    );
    return lines.join('\n');
  }

  if (format === 'csv') {
    const lines: string[] = [];
    if (includeHeaders) {
      lines.push(columns.map(escapeCsvCell).join(','));
    }
    for (const row of rows) {
      lines.push(
        columns
          .map((_, ci) => {
            const cell = row[ci];
            if (!cell || cell.kind === 'null') return '\\N';
            const txt = cellPlainText(cell);
            return txt === '' ? '""' : escapeCsvCell(txt);
          })
          .join(','),
      );
    }
    return lines.join('\r\n');
  }

  if (format === 'json') {
    const objects = rows.map((row) => {
      const obj: Record<string, string | null> = {};
      columns.forEach((col, ci) => {
        const cell = row[ci];
        obj[col] = !cell || cell.kind === 'null' ? null : cellPlainText(cell);
      });
      return obj;
    });
    return JSON.stringify(objects, null, 2);
  }

  if (format === 'markdown') {
    const header = `| ${columns.map(escapeMarkdownCell).join(' | ')} |`;
    const divider = `| ${columns.map(() => '---').join(' | ')} |`;
    const body = rows.map(
      (row) => `| ${columns.map((_, ci) => escapeMarkdownCell(cellPlainText(row[ci]))).join(' | ')} |`,
    );
    return [header, divider, ...body].join('\n');
  }

  // SQL INSERT statements
  const tbl = quoteIdent(engine, tableName);
  const colsSql = columns.map((c) => quoteIdent(engine, c)).join(', ');
  return rows
    .map((row) => {
      const vals = columns.map((_, ci) => envelopeToSqlLiteral(engine, row[ci])).join(', ');
      return `INSERT INTO ${tbl} (${colsSql}) VALUES (${vals});`;
    })
    .join('\n');
}

/**
 * Parses clipboard text (TSV or single-column multiline) into a 2D string grid for multi-cell paste.
 */
export function parseClipboardGrid(rawText: string): string[][] {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (!trimmed) return [];
  return trimmed.split('\n').map((line) => line.split('\t'));
}
