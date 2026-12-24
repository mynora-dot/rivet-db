import React, { useMemo, useRef } from 'react';
import { useTable } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { ValueEnvelopeV2 } from '../ipc/query_v1';
import { buildGridColumns, GRID_FEATURES, type GridFeatures, type GridRowRecord } from './columns';
import {
  ALLOWED_PAGE_SIZES,
  type KeysetPageState,
  type PageSize,
  type SortDirection,
} from './keyset';
import { formatEnvelopeForGrid } from './masking';

export interface DataGridProps {
  columns: string[];
  rows: ValueEnvelopeV2[][];
  totalRows: number;
  pageState: KeysetPageState;
  isLoading: boolean;
  onChangePageSize: (size: PageSize) => void;
  onSortChange?: (column: string, direction: SortDirection) => void;
  onPrevPage?: () => void;
  onNextPage?: () => void;
  onRefresh?: () => void;
}

const ROW_HEIGHT = 30;
const COL_MIN_WIDTH = 160;

export const DataGrid: React.FC<DataGridProps> = ({
  columns,
  rows,
  totalRows,
  pageState,
  isLoading,
  onChangePageSize,
  onSortChange,
  onPrevPage,
  onNextPage,
  onRefresh,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const records = useMemo<GridRowRecord[]>(
    () => rows.map((cells, rowIndex) => ({ rowIndex, cells })),
    [rows],
  );

  const columnDefs = useMemo(() => buildGridColumns(columns), [columns]);

  const table = useTable<GridFeatures, GridRowRecord>({
    features: GRID_FEATURES,
    data: records,
    columns: columnDefs,
  });

  const tableRows = table.getRowModel().rows;

  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const gridTemplateColumns = useMemo(() => {
    const colCount = Math.max(columns.length, 1);
    return `56px repeat(${colCount}, minmax(${COL_MIN_WIDTH}px, 1fr))`;
  }, [columns.length]);

  const handleHeaderClick = (colName: string) => {
    if (!onSortChange) return;
    const nextDir: SortDirection =
      pageState.sortColumn === colName && pageState.sortDirection === 'asc' ? 'desc' : 'asc';
    onSortChange(colName, nextDir);
  };

  return (
    <div className="rv-grid-shell">
      <div className="rv-grid-toolbar">
        <div className="rv-grid-toolbar-group">
          <span className="rv-muted mono">
            已加载 {rows.length.toLocaleString()} / {totalRows.toLocaleString()} 行
          </span>
          <label className="rv-inline-label">
            <span>页大小</span>
            <select
              className="rv-select mono"
              value={pageState.limit}
              onChange={(e) => onChangePageSize(Number(e.target.value) as PageSize)}
              aria-label="页大小"
            >
              {ALLOWED_PAGE_SIZES.map((sz) => (
                <option key={sz} value={sz}>
                  {sz}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="rv-grid-toolbar-group">
          <button
            type="button"
            className="btn"
            disabled={isLoading || pageState.prevCursors.length === 0}
            onClick={onPrevPage}
          >
            上一页
          </button>
          <button
            type="button"
            className="btn"
            disabled={isLoading || !pageState.nextCursor}
            onClick={onNextPage}
          >
            下一页
          </button>
          {onRefresh && (
            <button type="button" className="btn" disabled={isLoading} onClick={onRefresh}>
              {isLoading ? '加载中...' : '刷新'}
            </button>
          )}
        </div>
      </div>

      {/* Horizontal and vertical scrolling stays strictly inside .rv-grid-viewport */}
      <div ref={scrollRef} className="rv-grid-viewport" role="grid" aria-rowcount={tableRows.length}>
        <div
          className="rv-grid-inner"
          style={{ minWidth: `${56 + Math.max(columns.length, 1) * COL_MIN_WIDTH}px` }}
        >
          <div className="rv-grid-header" style={{ gridTemplateColumns }} role="row">
            <div className="rv-grid-th rv-grid-rownum mono" role="columnheader">
              #
            </div>
            {table.getHeaderGroups()[0]?.headers.map((header, idx) => {
              const colName = columns[idx] ?? header.id;
              const isSorted = pageState.sortColumn === colName;
              return (
                <button
                  key={header.id}
                  type="button"
                  className="rv-grid-th rv-grid-th-btn mono"
                  onClick={() => handleHeaderClick(colName)}
                  role="columnheader"
                >
                  <span className="rv-truncate">{colName}</span>
                  {isSorted && (
                    <span className="rv-sort-indicator">
                      {pageState.sortDirection === 'asc' ? 'ASC' : 'DESC'}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {tableRows.length === 0 ? (
            <div className="rv-grid-empty">
              {isLoading ? '正在通过 query_v1 流式读取数据...' : '暂无结果行'}
            </div>
          ) : (
            <div style={{ height: `${totalHeight}px`, position: 'relative' }}>
              {virtualItems.map((vRow) => {
                const row = tableRows[vRow.index];
                if (!row) return null;
                return (
                  <div
                    key={row.id}
                    className="rv-grid-row"
                    role="row"
                    style={{
                      gridTemplateColumns,
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                  >
                    <div className="rv-grid-td rv-grid-rownum mono" role="gridcell">
                      {vRow.index + 1}
                    </div>
                    {row.original.cells.map((rawVal, colIdx) => {
                      const formatted = formatEnvelopeForGrid(rawVal);
                      return (
                        <div
                          key={colIdx}
                          className={`rv-grid-td mono ${formatted.isNull ? 'rv-cell-null' : ''} ${
                            formatted.isNumeric ? 'rv-cell-num' : ''
                          } ${formatted.precisionUnknown ? 'rv-cell-warn' : ''}`}
                          title={formatted.text}
                          role="gridcell"
                        >
                          <span className="rv-truncate">{formatted.text}</span>
                          {formatted.badge && <span className="rv-cell-badge">{formatted.badge}</span>}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
