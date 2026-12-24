import { tableFeatures, type ColumnDef } from '@tanstack/react-table';
import type { ValueEnvelopeV2 } from '../ipc/query_v1';
import { formatEnvelopeForGrid } from './masking';

export const GRID_FEATURES = tableFeatures({});
export type GridFeatures = typeof GRID_FEATURES;

export interface GridRowRecord {
  rowIndex: number;
  cells: ValueEnvelopeV2[];
}

/**
 * Builds TanStack Table v9 column definitions from result-set column names.
 * Leaves original `ValueEnvelopeV2` payloads completely untouched.
 */
export function buildGridColumns(
  columnNames: string[],
): ColumnDef<GridFeatures, GridRowRecord, unknown>[] {
  return columnNames.map((name, colIdx) => ({
    id: `col_${colIdx}_${name}`,
    header: name,
    accessorFn: (row: GridRowRecord) => row.cells[colIdx],
    cell: (info) => formatEnvelopeForGrid(info.getValue() as ValueEnvelopeV2 | undefined),
  }));
}
