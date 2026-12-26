import React, { useMemo, useRef, useState } from 'react';
import { useTable } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ContextMenu, type ContextMenuState } from '../components/ContextMenu';
import {
  IconArrowDown,
  IconArrowUp,
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconFilter,
  IconKey,
  IconLink,
  IconPanelRight,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconX,
} from '../components/Icons';
import { CustomSelect } from '../components/Select';
import { toast } from '../components/Toast';
import type { ForeignKeyMetaDto, SchemaColumnDto, ValueEnvelopeV2 } from '../ipc/query_v1';
import { buildGridColumns, GRID_FEATURES, type GridFeatures, type GridRowRecord } from './columns';
import {
  ALLOWED_PAGE_SIZES,
  type KeysetPageState,
  type PageSize,
  type SortDirection,
} from './keyset';
import { formatEnvelopeForGrid } from './masking';
import { buildRowPkIdentity, type StagedInsertRow, type StagedRowSnapshot } from './staging';

export interface DataGridProps {
  tableName?: string;
  engine?: 'sqlite' | 'mysql' | 'postgres';
  columns: string[];
  columnMeta?: SchemaColumnDto[];
  foreignKeys?: ForeignKeyMetaDto[];
  pkCols?: string[];
  rows: ValueEnvelopeV2[][];
  totalRows: number;
  pageState: KeysetPageState;
  isLoading: boolean;
  editable?: boolean;
  stagedRowsByKey?: Record<string, StagedRowSnapshot>;
  insertedRows?: StagedInsertRow[];
  selectedRowIndex?: number | null;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  onSelectRow?: (rowIndex: number) => void;
  onStageCellEdit?: (rowIndex: number, colIndex: number, nextRaw: string, isNull: boolean) => void;
  onToggleStageDelete?: (rowIndex: number) => void;
  onAddInsertRow?: () => void;
  onUpdateInsertCell?: (tempId: string, colName: string, nextRaw: string, isNull: boolean) => void;
  onRemoveInsertRow?: (tempId: string) => void;
  onCloneRow?: (rowIndex: number) => void;
  onQuickFilterByValue?: (colName: string, value: ValueEnvelopeV2) => void;
  onChangePageSize: (size: PageSize) => void;
  onSortChange?: (column: string, direction: SortDirection) => void;
  onPrevPage?: () => void;
  onNextPage?: () => void;
  onRefresh?: () => void;
}

const ROW_HEIGHT = 31;
const COL_MIN_WIDTH = 152;

function compactTypeName(dataType: string): string {
  const up = dataType.trim().toUpperCase();
  if (!up) return '';
  if (up === 'INTEGER' || up === 'INT') return 'INT';
  if (up.startsWith('BIGINT')) return 'BIGINT';
  if (up.startsWith('SMALLINT') || up.startsWith('TINYINT')) return up.slice(0, 5);
  if (up.startsWith('CHARACTER VARYING') || up.startsWith('VARCHAR')) return 'VARCHAR';
  if (up.startsWith('TIMESTAMP')) return 'TIMESTMP';
  if (up.startsWith('NUMERIC') || up.startsWith('DECIMAL')) return 'DECIMAL';
  return up.slice(0, 8);
}

function columnMinWidth(colName: string): number {
  const lower = colName.toLowerCase();
  if (lower === 'id' || lower === 'version' || lower === 'qty' || lower === 'stock') return 92;
  if (lower.includes('snowflake') || lower.includes('metadata') || lower.includes('specs')) return 196;
  if (lower.includes('created_at') || lower.includes('email') || lower.includes('order_no')) return 168;
  return COL_MIN_WIDTH;
}

export const DataGrid: React.FC<DataGridProps> = ({
  tableName,
  engine = 'sqlite',
  columns,
  columnMeta,
  foreignKeys,
  pkCols = ['id'],
  rows,
  totalRows,
  pageState,
  isLoading,
  editable = false,
  stagedRowsByKey,
  insertedRows = [],
  selectedRowIndex = null,
  inspectorOpen = false,
  onToggleInspector,
  onSelectRow,
  onStageCellEdit,
  onToggleStageDelete,
  onAddInsertRow,
  onUpdateInsertCell,
  onRemoveInsertRow,
  onCloneRow,
  onQuickFilterByValue,
  onChangePageSize,
  onSortChange,
  onPrevPage,
  onNextPage,
  onRefresh,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [filterText, setFilterText] = useState('');
  const [editingCell, setEditingCell] = useState<{
    rowIndex: number;
    colIndex: number;
    draft: string;
  } | null>(null);
  const [editingInsertCell, setEditingInsertCell] = useState<{
    tempId: string;
    colName: string;
    draft: string;
  } | null>(null);
  const [cellMenu, setCellMenu] = useState<ContextMenuState | null>(null);

  const metaByName = useMemo(() => {
    const map = new Map<string, SchemaColumnDto>();
    for (const c of columnMeta ?? []) {
      map.set(c.name, c);
    }
    return map;
  }, [columnMeta]);

  const fkByColumn = useMemo(() => {
    const map = new Map<string, ForeignKeyMetaDto>();
    for (const fk of foreignKeys ?? []) {
      if (!map.has(fk.fromColumn)) {
        map.set(fk.fromColumn, fk);
      }
    }
    return map;
  }, [foreignKeys]);

  const records = useMemo<GridRowRecord[]>(() => {
    const q = filterText.trim().toLowerCase();
    const out: GridRowRecord[] = [];
    for (let i = 0; i < rows.length; i++) {
      const cells = rows[i]!;
      if (!q) {
        out.push({ rowIndex: i, cells });
        continue;
      }
      const pkId = buildRowPkIdentity(cells, columns, pkCols);
      const snap = pkId ? stagedRowsByKey?.[pkId.rowKey] : undefined;
      const matched = cells.some((cell, cIdx) => {
        const colName = columns[cIdx] ?? '';
        const effective = snap?.edits[colName] ?? cell;
        const formatted = formatEnvelopeForGrid(effective);
        return formatted.text.toLowerCase().includes(q);
      });
      if (matched) {
        out.push({ rowIndex: i, cells });
      }
    }
    return out;
  }, [columns, filterText, pkCols, rows, stagedRowsByKey]);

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
  const { gridTemplateColumns, totalMinWidth } = useMemo(() => {
    if (columns.length === 0) {
      return { gridTemplateColumns: `62px minmax(${COL_MIN_WIDTH}px, 1fr)`, totalMinWidth: 62 + COL_MIN_WIDTH };
    }
    const widths = columns.map(columnMinWidth);
    const tracks = widths.map((w) => `minmax(${w}px, 1fr)`).join(' ');
    const sum = widths.reduce((acc, w) => acc + w, 62);
    return { gridTemplateColumns: `62px ${tracks}`, totalMinWidth: sum };
  }, [columns]);

  const handleHeaderClick = (colName: string) => {
    if (!onSortChange) return;
    const nextDir: SortDirection =
      pageState.sortColumn === colName && pageState.sortDirection === 'asc' ? 'desc' : 'asc';
    onSortChange(colName, nextDir);
  };

  const commitInlineEdit = (asNull = false) => {
    if (!editingCell || !onStageCellEdit) return;
    onStageCellEdit(editingCell.rowIndex, editingCell.colIndex, editingCell.draft, asNull);
    setEditingCell(null);
  };

  const commitInsertEdit = (asNull = false) => {
    if (!editingInsertCell || !onUpdateInsertCell) return;
    onUpdateInsertCell(editingInsertCell.tempId, editingInsertCell.colName, editingInsertCell.draft, asNull);
    setEditingInsertCell(null);
  };

  const formatInsertSqlForRow = (rowCells: ValueEnvelopeV2[]) => {
    const qIdent = (name: string) =>
      engine === 'mysql' ? `\`${name.replace(/`/g, '``')}\`` : `"${name.replace(/"/g, '""')}"`;
    const tbl = qIdent(tableName || 'table_name');
    const colsSql = columns.map(qIdent).join(', ');
    const valsSql = columns
      .map((_, i) => {
        const cell = rowCells[i];
        if (!cell) return 'NULL';
        const fmt = formatEnvelopeForGrid(cell);
        if (fmt.isNull) return 'NULL';
        if (fmt.isNumeric && !fmt.precisionUnknown) return fmt.text;
        return `'${(fmt.isEmptyString ? '' : fmt.text).replace(/'/g, "''")}'`;
      })
      .join(', ');
    return `INSERT INTO ${tbl} (${colsSql}) VALUES (${valsSql});`;
  };

  return (
    <div className="rv-grid-shell">
      <div className="rv-grid-toolbar">
        <div className="rv-grid-toolbar-group">
          <div className="rv-search-box" style={{ width: 170 }}>
            <IconSearch size={12} />
            <input
              className="rv-search-input"
              placeholder="筛选当前页..."
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
          </div>
          <span className="rv-muted mono">
            {filterText.trim()
              ? `${records.length} / ${rows.length} 行`
              : `${rows.length.toLocaleString()} / ${totalRows.toLocaleString()} 行`}
          </span>
          <label className="rv-inline-label">
            <span>页大小</span>
            <CustomSelect
              className="mono"
              style={{ width: 76 }}
              ariaLabel="页大小"
              value={String(pageState.limit)}
              options={ALLOWED_PAGE_SIZES.map((sz) => ({
                value: String(sz),
                label: String(sz),
              }))}
              onChange={(v) => onChangePageSize(Number(v) as PageSize)}
            />
          </label>
        </div>

        <div className="rv-grid-toolbar-group">
          {editable && onAddInsertRow && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={isLoading || columns.length === 0}
              onClick={onAddInsertRow}
              title="新增一行数据（暂存后按 Ctrl+S 原子提交）"
            >
              <IconPlus size={12} />
              <span>新增行</span>
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={isLoading || pageState.prevCursors.length === 0}
            onClick={onPrevPage}
            title="上一页"
          >
            <IconChevronLeft size={13} />
            <span>上一页</span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={isLoading || !pageState.nextCursor}
            onClick={onNextPage}
            title="下一页"
          >
            <span>下一页</span>
            <IconChevronRight size={13} />
          </button>
          {onRefresh && (
            <button type="button" className="btn" disabled={isLoading} onClick={onRefresh}>
              <IconRefresh size={12} />
              <span>{isLoading ? '加载中' : '刷新'}</span>
            </button>
          )}
          {onToggleInspector && (
            <button
              type="button"
              className={`rv-icon-btn ${inspectorOpen ? 'is-active' : ''}`}
              onClick={onToggleInspector}
              title={inspectorOpen ? '收起行详情抽屉' : '展开行详情抽屉'}
            >
              <IconPanelRight size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Horizontal and vertical scrolling stays strictly inside .rv-grid-viewport */}
      <div ref={scrollRef} className="rv-grid-viewport" role="grid" aria-rowcount={tableRows.length}>
        <div
          className="rv-grid-inner"
          style={{ minWidth: `${totalMinWidth}px` }}
        >
          <div className="rv-grid-header" style={{ gridTemplateColumns }} role="row">
            <div className="rv-grid-th rv-grid-rownum mono" role="columnheader">
              <span>#</span>
            </div>
            {table.getHeaderGroups()[0]?.headers.map((header, idx) => {
              const colName = columns[idx] ?? header.id;
              const isSorted = pageState.sortColumn === colName;
              const meta = metaByName.get(colName);
              const fk = fkByColumn.get(colName);
              const shortType = meta?.dataType ? compactTypeName(meta.dataType) : '';
              return (
                <button
                  key={header.id}
                  type="button"
                  className="rv-grid-th rv-grid-th-btn"
                  onClick={() => handleHeaderClick(colName)}
                  role="columnheader"
                  title={`${colName}${meta?.dataType ? ` (${meta.dataType})` : ''}${meta?.isPrimaryKey ? ' · PRIMARY KEY' : ''}${fk ? ` · FK → ${fk.toTable}(${fk.toColumn})` : ''}`}
                >
                  <span className="rv-th-left">
                    {meta?.isPrimaryKey && <IconKey size={11} className="rv-th-pk-icon" />}
                    {fk && <IconLink size={11} className="rv-th-fk-icon" />}
                    <span className="rv-truncate">{colName}</span>
                  </span>
                  <span className="rv-th-left" style={{ gap: 4 }}>
                    {shortType && <span className="rv-th-type mono">{shortType}</span>}
                    {isSorted && (
                      <span className="rv-sort-indicator">
                        {pageState.sortDirection === 'asc' ? (
                          <IconArrowUp size={11} />
                        ) : (
                          <IconArrowDown size={11} />
                        )}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          {insertedRows.map((draftRow, dIdx) => (
            <div
              key={draftRow.tempId}
              className="rv-grid-row rv-grid-row-inserted"
              role="row"
              style={{
                position: 'relative',
                gridTemplateColumns,
                height: `${ROW_HEIGHT}px`,
              }}
            >
              <div className="rv-grid-td rv-grid-rownum mono" role="gridcell">
                <span className="ok">+{dIdx + 1}</span>
                {onRemoveInsertRow && (
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    title="移除该新增行"
                    onClick={() => onRemoveInsertRow(draftRow.tempId)}
                  >
                    <IconX size={11} />
                  </button>
                )}
              </div>
              {columns.map((colName) => {
                const cellVal = draftRow.cells[colName];
                const isEditing =
                  editingInsertCell?.tempId === draftRow.tempId &&
                  editingInsertCell?.colName === colName;
                const formatted = cellVal ? formatEnvelopeForGrid(cellVal) : null;
                return (
                  <div
                    key={colName}
                    className="rv-grid-td mono is-editable is-dirty-insert"
                    role="gridcell"
                    title="单击或双击填写新增行字段值"
                    onClick={() => {
                      if (!onUpdateInsertCell || isEditing) return;
                      const init =
                        !formatted || formatted.isNull || formatted.isEmptyString
                          ? ''
                          : formatted.text;
                      setEditingInsertCell({ tempId: draftRow.tempId, colName, draft: init });
                    }}
                  >
                    {isEditing ? (
                      <div
                        className="rv-inline-cell-editor"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          autoFocus
                          className="rv-inline-cell-input mono"
                          value={editingInsertCell.draft}
                          onChange={(e) =>
                            setEditingInsertCell({ ...editingInsertCell, draft: e.target.value })
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              commitInsertEdit(false);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingInsertCell(null);
                            }
                          }}
                          onBlur={() => commitInsertEdit(false)}
                        />
                        <button
                          type="button"
                          className="rv-cell-badge"
                          title="设为 SQL NULL"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            commitInsertEdit(true);
                          }}
                        >
                          NULL
                        </button>
                      </div>
                    ) : !formatted ? (
                      <span className="rv-val-null" style={{ opacity: 0.65 }}>DEFAULT</span>
                    ) : formatted.isNull ? (
                      <span className="rv-val-null">NULL</span>
                    ) : formatted.isEmptyString ? (
                      <span className="rv-val-empty">""</span>
                    ) : (
                      <span className="rv-truncate">{formatted.text}</span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}

          {tableRows.length === 0 && insertedRows.length === 0 ? (
            <div className="rv-grid-empty">
              <span>
                {isLoading
                  ? '正在通过 query_v1 流式读取数据...'
                  : filterText.trim()
                    ? '当前页没有匹配筛选条件的行'
                    : '暂无结果行'}
              </span>
            </div>
          ) : (
            <div style={{ height: `${totalHeight}px`, position: 'relative' }}>
              {virtualItems.map((vRow) => {
                const row = tableRows[vRow.index];
                if (!row) return null;
                const origRowIdx = row.original.rowIndex;
                const rowPkId = buildRowPkIdentity(row.original.cells, columns, pkCols);
                const stagedSnap = rowPkId ? stagedRowsByKey?.[rowPkId.rowKey] : undefined;
                const isSelected = selectedRowIndex === origRowIdx;
                const isDeleted = Boolean(stagedSnap?.deleted);
                return (
                  <div
                    key={row.id}
                    className={`rv-grid-row ${isSelected ? 'is-selected' : ''} ${
                      isDeleted ? 'is-staged-delete' : ''
                    }`}
                    role="row"
                    onClick={() => onSelectRow?.(origRowIdx)}
                    style={{
                      gridTemplateColumns,
                      height: `${vRow.size}px`,
                      transform: `translateY(${vRow.start}px)`,
                    }}
                  >
                    <div className="rv-grid-td rv-grid-rownum mono" role="gridcell">
                      <span>{origRowIdx + 1}</span>
                      {editable && onToggleStageDelete && (
                        <button
                          type="button"
                          className="rv-icon-btn-xs"
                          title={isDeleted ? '撤销删除标记' : '标记删除此行'}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleStageDelete(origRowIdx);
                          }}
                        >
                          <IconTrash size={11} />
                        </button>
                      )}
                    </div>
                    {row.original.cells.map((rawVal, colIdx) => {
                      const colName = columns[colIdx] ?? '';
                      const meta = metaByName.get(colName);
                      const stagedVal = stagedSnap?.edits[colName];
                      const effectiveVal = stagedVal ?? rawVal;
                      const isDirty = Boolean(stagedVal);
                      const formatted = formatEnvelopeForGrid(effectiveVal);
                      const cellEditable = editable && !isDeleted && !meta?.isPrimaryKey && Boolean(rowPkId);
                      const isEditing =
                        editingCell?.rowIndex === origRowIdx && editingCell?.colIndex === colIdx;

                      return (
                        <div
                          key={colIdx}
                          className={`rv-grid-td mono ${formatted.isNull ? 'rv-cell-null' : ''} ${
                            formatted.isNumeric ? 'rv-cell-num' : ''
                          } ${formatted.precisionUnknown ? 'rv-cell-warn' : ''} ${
                            cellEditable ? 'is-editable' : ''
                          } ${isDirty ? 'is-dirty' : ''}`}
                          title={
                            cellEditable
                              ? `${formatted.text}（双击原地编辑，右键复制）`
                              : `${formatted.text}（右键复制）`
                          }
                          role="gridcell"
                          onDoubleClick={() => {
                            if (!cellEditable || !onStageCellEdit) return;
                            const initDraft = formatted.isNull
                              ? ''
                              : formatted.isEmptyString
                                ? ''
                                : formatted.text;
                            setEditingCell({
                              rowIndex: origRowIdx,
                              colIndex: colIdx,
                              draft: initDraft,
                            });
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onSelectRow?.(origRowIdx);
                            const textToCopy = formatted.isNull
                              ? 'NULL'
                              : formatted.isEmptyString
                                ? ''
                                : formatted.text;
                            const effectiveRow = row.original.cells.map(
                              (c, ci) => stagedSnap?.edits[columns[ci] ?? ''] ?? c,
                            );
                            setCellMenu({
                              x: e.clientX,
                              y: e.clientY,
                              title: `${colName || '单元格'} · 行 #${origRowIdx + 1}`,
                              items: [
                                {
                                  id: 'copy-val',
                                  label: '复制单元格值',
                                  icon: <IconCopy size={13} />,
                                  onSelect: () => {
                                    void navigator.clipboard
                                      ?.writeText(textToCopy)
                                      .then(() => toast.success(`已复制 ${colName || '单元格'}`))
                                      .catch(() => toast.warn('无法访问系统剪贴板'));
                                  },
                                },
                                {
                                  id: 'copy-insert',
                                  label: '复制整行为 INSERT SQL',
                                  icon: <IconCopy size={13} />,
                                  onSelect: () => {
                                    void navigator.clipboard
                                      ?.writeText(formatInsertSqlForRow(effectiveRow))
                                      .then(() => toast.success('已复制 INSERT 语句'))
                                      .catch(() => toast.warn('无法访问系统剪贴板'));
                                  },
                                },
                                ...(onQuickFilterByValue && colName
                                  ? [
                                      {
                                        id: 'filter-val',
                                        label: `按此值筛选 (${colName})`,
                                        icon: <IconFilter size={13} />,
                                        onSelect: () => onQuickFilterByValue(colName, effectiveVal),
                                      },
                                    ]
                                  : []),
                                ...(editable
                                  ? [
                                      { id: 'sep-edit', label: '', separator: true },
                                      ...(cellEditable && onStageCellEdit
                                        ? [
                                            {
                                              id: 'set-null',
                                              label: '设为 SQL NULL',
                                              icon: <IconX size={13} />,
                                              onSelect: () => onStageCellEdit(origRowIdx, colIdx, '', true),
                                            },
                                          ]
                                        : []),
                                      ...(onCloneRow
                                        ? [
                                            {
                                              id: 'clone-row',
                                              label: '克隆此行（新增草稿）',
                                              icon: <IconPlus size={13} />,
                                              onSelect: () => onCloneRow(origRowIdx),
                                            },
                                          ]
                                        : []),
                                      ...(onToggleStageDelete
                                        ? [
                                            {
                                              id: 'del-row',
                                              label: isDeleted ? '撤销删除标记' : '标记删除此行',
                                              icon: <IconTrash size={13} />,
                                              danger: !isDeleted,
                                              onSelect: () => onToggleStageDelete(origRowIdx),
                                            },
                                          ]
                                        : []),
                                    ]
                                  : []),
                              ],
                            });
                          }}
                        >
                          {isEditing ? (
                            <div
                              className="rv-inline-cell-editor"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                autoFocus
                                className="rv-inline-cell-input mono"
                                value={editingCell.draft}
                                onChange={(e) =>
                                  setEditingCell({ ...editingCell, draft: e.target.value })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    commitInlineEdit(false);
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    setEditingCell(null);
                                  }
                                }}
                                onBlur={() => commitInlineEdit(false)}
                              />
                              <button
                                type="button"
                                className="rv-cell-badge"
                                title="设为 SQL NULL"
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  commitInlineEdit(true);
                                }}
                              >
                                NULL
                              </button>
                            </div>
                          ) : (
                            (() => {
                              const trimmed = formatted.text.trim();
                              const looksJson =
                                effectiveVal.kind === 'json' ||
                                (!formatted.isNull &&
                                  ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
                                    (trimmed.startsWith('[') && trimmed.endsWith(']'))));
                              const isStatusCol =
                                colName.toLowerCase() === 'status' ||
                                colName.toLowerCase() === 'tier';
                              const statusClass = (() => {
                                if (!isStatusCol || formatted.isNull) return null;
                                const up = trimmed.toUpperCase();
                                if (['PAID', 'SETTLED', 'COMPLETED', 'VIP', 'ACTIVE'].includes(up)) {
                                  return 'is-ok';
                                }
                                if (['SHIPPED', 'PRO', 'PROCESSING'].includes(up)) return 'is-info';
                                if (['PENDING', 'STANDARD'].includes(up)) return 'is-warn';
                                if (['REFUNDED', 'FAILED', 'CANCELLED', 'BLOCKED'].includes(up)) {
                                  return 'is-danger';
                                }
                                return null;
                              })();

                              return (
                                <>
                                  {formatted.isNull ? (
                                    <span className="rv-val-null">NULL</span>
                                  ) : formatted.isEmptyString ? (
                                    <span className="rv-val-empty">""</span>
                                  ) : statusClass ? (
                                    <span className={`rv-val-status ${statusClass}`}>
                                      {formatted.text}
                                    </span>
                                  ) : (
                                    <span className={`rv-truncate ${looksJson ? 'rv-val-json' : ''}`}>
                                      {formatted.text}
                                    </span>
                                  )}
                                  {formatted.badge && (
                                    <span className="rv-cell-badge">{formatted.badge}</span>
                                  )}
                                  {!formatted.badge && isSelected && !formatted.isNull && (
                                    <button
                                      type="button"
                                      className="rv-icon-btn-xs"
                                      title="复制"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void navigator.clipboard
                                          ?.writeText(formatted.isEmptyString ? '' : formatted.text)
                                          .then(() => toast.success(`已复制 ${colName}`));
                                      }}
                                    >
                                      <IconCopy size={10} />
                                    </button>
                                  )}
                                </>
                              );
                            })()
                          )}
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
      <ContextMenu menu={cellMenu} onClose={() => setCellMenu(null)} />
    </div>
  );
};
