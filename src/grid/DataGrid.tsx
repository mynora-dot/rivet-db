import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTable } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ContextMenu, type ContextMenuState } from '../components/ContextMenu';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconColumns,
  IconCopy,
  IconDownload,
  IconEdit,
  IconEye,
  IconFilter,
  IconKey,
  IconLink,
  IconPanelRight,
  IconPlus,
  IconRefresh,
  IconRotateCcw,
  IconSearch,
  IconTrash,
  IconX,
} from '../components/Icons';
import { CustomSelect } from '../components/Select';
import { toast } from '../components/Toast';
import {
  formatIpcError,
  peekForeignKeyRow,
  readGridBlobCell,
  type FkPeekResponseDto,
  type ForeignKeyMetaDto,
  type ReadBlobResponseDto,
  type SchemaColumnDto,
  type ValueEnvelopeV2,
} from '../ipc/query_v1';
import {
  formatSelectionAs,
  isCellInSelection,
  normalizeSelectionRange,
  parseClipboardGrid,
  type CellSelectionRange,
  type GridCopyFormat,
} from './clipboard';
import { buildGridColumns, GRID_FEATURES, type GridFeatures, type GridRowRecord } from './columns';
import {
  ALLOWED_PAGE_SIZES,
  type KeysetPageState,
  type PageSize,
  type SortDirection,
} from './keyset';
import { buildInlineBlobResponse, formatEnvelopeForGrid } from './masking';
import { useSettingsStore } from '../store/settings';
import { buildRowPkIdentity, type StagedInsertRow, type StagedRowSnapshot } from './staging';
import {
  classifyColumnEditorKind,
  parseEnumOptions,
  validateTypedCellInput,
} from './typeEditors';

const isTauriRuntime =
  typeof window !== 'undefined' &&
  Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

export interface DataGridProps {
  connId?: string;
  generation?: number;
  ownerId?: string;
  tableSchema?: string | null;
  tableName?: string;
  engine?: 'sqlite' | 'mysql' | 'postgres';
  columns: string[];
  columnMeta?: SchemaColumnDto[];
  foreignKeys?: ForeignKeyMetaDto[];
  pkCols?: string[];
  rows: ValueEnvelopeV2[][];
  totalRows: number;
  exactTotalRows?: number | null;
  pageIndex?: number;
  staleHint?: string | null;
  pageState: KeysetPageState;
  isLoading: boolean;
  chromeMode?: 'table' | 'result';
  externalFilterText?: string;
  emptyStateHint?: string;
  editable?: boolean;
  readOnlyColumns?: ReadonlySet<string>;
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
  onFkJump?: (targetTable: string, targetColumn: string, value: ValueEnvelopeV2) => void;
  onJumpToPage?: (targetPageIndex: number) => void;
  onChangePageSize: (size: PageSize) => void;
  onSortChange?: (column: string, direction: SortDirection) => void;
  onPrevPage?: () => void;
  onNextPage?: () => void;
  onRefresh?: () => void;
  hasServerFilter?: boolean;
  serverFilterOpen?: boolean;
  serverFilterActiveCount?: number;
  serverFilterSummary?: string | null;
  onToggleServerFilter?: () => void;
  onClearServerFilter?: () => void;
  serverFilterPanel?: React.ReactNode;
  stagedChangeCount?: number;
  committing?: boolean;
  onCommitStaged?: () => void;
  onDiscardStaged?: () => void;
  onExport?: () => void;
  resultStatusBadge?: React.ReactNode;
}

const ROW_HEIGHT = 27;
const COL_MIN_WIDTH = 104;
const COL_MAX_AUTO_WIDTH = 320;
const ROWNUM_WIDTH = 48;

function compactTypeName(dataType: string): string {
  const up = dataType.trim().toUpperCase();
  if (!up) return '';
  if (up === 'INTEGER' || up === 'INT') return 'INT';
  if (up.startsWith('BIGINT')) return 'BIGINT';
  if (up.startsWith('SMALLINT')) return 'SMALLINT';
  if (up.startsWith('TINYINT')) return 'TINYINT';
  if (up.startsWith('CHARACTER VARYING')) return 'VARCHAR';
  if (up.startsWith('VARCHAR')) return 'VARCHAR';
  if (up.startsWith('TIMESTAMP WITH TIME ZONE') || up.startsWith('TIMESTAMPTZ')) {
    return 'TIMESTAMPTZ';
  }
  if (up.startsWith('TIMESTAMP')) return 'TIMESTAMP';
  if (up.startsWith('DATETIME')) return 'DATETIME';
  if (up.startsWith('NUMERIC')) return 'NUMERIC';
  if (up.startsWith('DECIMAL')) return 'DECIMAL';
  return up;
}

function visualTextUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += ch.charCodeAt(0) > 0x7f ? 1.85 : 1;
  }
  return units;
}

function estimateAutoColumnWidth(
  colName: string,
  meta: SchemaColumnDto | undefined,
  sampleTexts: string[],
  hasIcon: boolean,
): number {
  const nameUnits = visualTextUnits(colName) + (hasIcon ? 2.5 : 0);
  const typeStr = meta?.dataType ? compactTypeName(meta.dataType) : '';
  const typeUnits = Math.min(visualTextUnits(typeStr), 18);
  let maxSampleUnits = 0;
  for (const s of sampleTexts) {
    const u = visualTextUnits(s);
    if (u > maxSampleUnits) maxSampleUnits = u;
  }

  const headerPx = Math.ceil(Math.max(nameUnits * 8.2, typeUnits * 6.8) + 28);
  const dataPx = maxSampleUnits > 0 ? Math.ceil(maxSampleUnits * 7.8 + 26) : 0;
  const lower = colName.toLowerCase();
  const minForCol =
    lower === 'id' || lower === 'qty' || lower === 'version' || lower === 'stock'
      ? 88
      : lower.includes('created_at') || lower.includes('updated_at') || lower.includes('time')
        ? 182
        : COL_MIN_WIDTH;

  return Math.max(minForCol, Math.min(COL_MAX_AUTO_WIDTH, Math.max(headerPx, dataPx)));
}

export const DataGrid: React.FC<DataGridProps> = ({
  connId,
  generation = 1,
  ownerId = 'grid',
  tableSchema = null,
  tableName,
  engine = 'sqlite',
  columns,
  columnMeta,
  foreignKeys,
  pkCols = ['id'],
  rows,
  totalRows,
  exactTotalRows = null,
  pageIndex = 0,
  staleHint = null,
  pageState,
  isLoading,
  chromeMode = 'table',
  externalFilterText,
  emptyStateHint,
  editable = false,
  readOnlyColumns,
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
  onFkJump,
  onJumpToPage,
  onChangePageSize,
  onSortChange,
  onPrevPage,
  onNextPage,
  onRefresh,
  hasServerFilter = false,
  serverFilterOpen = false,
  serverFilterActiveCount = 0,
  serverFilterSummary = null,
  onToggleServerFilter,
  onClearServerFilter,
  serverFilterPanel,
  stagedChangeCount = 0,
  committing = false,
  onCommitStaged,
  onDiscardStaged,
  onExport,
  resultStatusBadge,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const defaultCopyFormat = useSettingsStore((s) => s.settings.gridDefaultCopyFormat);
  const gridNullDisplay = useSettingsStore((s) => s.settings.gridNullDisplay);
  const gridDatetimeFormat = useSettingsStore((s) => s.settings.gridDatetimeFormat);
  const cellFormatOptions = useMemo(
    () => ({ nullDisplay: gridNullDisplay, datetimeFormat: gridDatetimeFormat }),
    [gridNullDisplay, gridDatetimeFormat],
  );
  const [filterText, setFilterText] = useState('');
  const [scrolledX, setScrolledX] = useState(false);
  const effectiveFilterText = externalFilterText !== undefined ? externalFilterText : filterText;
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

  // Column visibility, order, pinned/frozen columns, and custom widths
  const [showColConfig, setShowColConfig] = useState(false);
  const [hiddenCols, setHiddenCols] = useState<Record<string, boolean>>({});
  const [pinnedCols, setPinnedCols] = useState<Record<string, boolean>>({});
  const [colOrder, setColOrder] = useState<string[]>([]);
  const [colWidths, setColWidths] = useState<Record<string, number>>({});

  // Multi-cell rectangular range selection + drag state
  const [selection, setSelection] = useState<CellSelectionRange | null>(null);
  const isDraggingRef = useRef(false);

  // Batch fill modal for multi-cell selection
  const [batchFillModal, setBatchFillModal] = useState<{
    open: boolean;
    draft: string;
    asNull: boolean;
  }>({ open: false, draft: '', asNull: false });

  // Formatted JSON modal editor
  const [jsonEditorModal, setJsonEditorModal] = useState<{
    rowIndex: number;
    colIndex: number;
    colName: string;
    draft: string;
    error: string | null;
  } | null>(null);

  // On-demand full BLOB viewer modal
  const [blobViewer, setBlobViewer] = useState<{
    loading: boolean;
    colName: string;
    data: ReadBlobResponseDto | null;
    error: string | null;
    note?: string | null;
    mode: 'hex' | 'utf8' | 'image';
  } | null>(null);

  // Foreign-Key Peek popover (real Rust MaskingPolicy enforced)
  const [fkPeek, setFkPeek] = useState<{
    loading: boolean;
    fk: ForeignKeyMetaDto;
    lookupValue: ValueEnvelopeV2;
    data: FkPeekResponseDto | null;
    error: string | null;
  } | null>(null);

  // Direct page jump input
  const [pageJumpDraft, setPageJumpDraft] = useState('');

  useEffect(() => {
    const onMouseUp = () => {
      isDraggingRef.current = false;
    };
    window.addEventListener('mouseup', onMouseUp);
    return () => window.removeEventListener('mouseup', onMouseUp);
  }, []);

  // Reconcile column order when `columns` prop changes
  useEffect(() => {
    setColOrder((prev) => {
      if (columns.length === 0) return [];
      const kept = prev.filter((c) => columns.includes(c));
      const added = columns.filter((c) => !kept.includes(c));
      if (kept.length === prev.length && added.length === 0) return prev;
      return [...kept, ...added];
    });
  }, [columns]);

  const colIndexByName = useMemo(() => {
    const map = new Map<string, number>();
    columns.forEach((c, idx) => map.set(c, idx));
    return map;
  }, [columns]);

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

  // Detect columns containing PII-masked values so we show one clean badge in the header
  // instead of repeating [PII] boxes inside every cell.
  const piiColumns = useMemo(() => {
    const set = new Set<string>();
    const sampleLimit = Math.min(rows.length, 60);
    for (let c = 0; c < columns.length; c += 1) {
      const colName = columns[c]!;
      for (let r = 0; r < sampleLimit; r += 1) {
        const cell = rows[r]?.[c];
        if (!cell || cell.kind === 'null') continue;
        if (formatEnvelopeForGrid(cell, cellFormatOptions).badge === 'PII') {
          set.add(colName);
          break;
        }
      }
    }
    return set;
  }, [cellFormatOptions, columns, rows]);

  // Detect numeric columns so column headers align cleanly with right-aligned numeric values.
  const numericColumns = useMemo(() => {
    const set = new Set<string>();
    const sampleLimit = Math.min(rows.length, 30);
    for (let c = 0; c < columns.length; c += 1) {
      const colName = columns[c]!;
      const meta = metaByName.get(colName);
      if (meta?.dataType) {
        const dt = meta.dataType.trim().toUpperCase();
        if (
          /(^|\b)(BIGINT|INT|INTEGER|SMALLINT|TINYINT|MEDIUMINT|DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL|SERIAL|BIGSERIAL|SMALLSERIAL|NUMBER|MONEY)\b/.test(
            dt,
          )
        ) {
          set.add(colName);
          continue;
        }
      }
      for (let r = 0; r < sampleLimit; r += 1) {
        const cell = rows[r]?.[c];
        if (!cell || cell.kind === 'null') continue;
        if (formatEnvelopeForGrid(cell, cellFormatOptions).isNumeric) {
          set.add(colName);
        }
        break;
      }
    }
    return set;
  }, [cellFormatOptions, columns, metaByName, rows]);

  // Visible ordered columns: pinned columns first, then unpinned columns in user order
  const orderedAllCols = useMemo(
    () => (colOrder.length > 0 ? colOrder.filter((c) => colIndexByName.has(c)) : columns),
    [colIndexByName, colOrder, columns],
  );

  const visibleCols = useMemo(() => {
    const vis = orderedAllCols.filter((c) => !hiddenCols[c]);
    const pinned = vis.filter((c) => pinnedCols[c]);
    const rest = vis.filter((c) => !pinnedCols[c]);
    return [...pinned, ...rest];
  }, [hiddenCols, orderedAllCols, pinnedCols]);

  // Auto-computed column widths from header name, type, and first 30 rows
  const autoColWidths = useMemo(() => {
    const map: Record<string, number> = {};
    const sampleLimit = Math.min(rows.length, 30);
    for (const colName of visibleCols) {
      const colIdx = colIndexByName.get(colName) ?? -1;
      const samples: string[] = [];
      if (colIdx >= 0) {
        for (let r = 0; r < sampleLimit; r += 1) {
          const cell = rows[r]?.[colIdx];
          if (cell) {
            const fmt = formatEnvelopeForGrid(cell, cellFormatOptions);
            if (!fmt.isNull && fmt.text) {
              samples.push(fmt.text);
            }
          }
        }
      }
      const meta = metaByName.get(colName);
      const hasIcon = Boolean(meta?.isPrimaryKey || fkByColumn.has(colName));
      map[colName] = estimateAutoColumnWidth(colName, meta, samples, hasIcon);
    }
    return map;
  }, [cellFormatOptions, colIndexByName, fkByColumn, metaByName, rows, visibleCols]);

  // Sticky left offsets for pinned columns
  const stickyLeftByCol = useMemo(() => {
    const map: Record<string, number> = {};
    let acc = ROWNUM_WIDTH;
    for (const colName of visibleCols) {
      if (!pinnedCols[colName]) break;
      map[colName] = acc;
      acc += colWidths[colName] ?? autoColWidths[colName] ?? COL_MIN_WIDTH;
    }
    return map;
  }, [autoColWidths, colWidths, pinnedCols, visibleCols]);

  const records = useMemo<GridRowRecord[]>(() => {
    const q = effectiveFilterText.trim().toLowerCase();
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
        const formatted = formatEnvelopeForGrid(effective, cellFormatOptions);
        return (
          formatted.text.toLowerCase().includes(q) ||
          (formatted.rawText?.toLowerCase().includes(q) ?? false)
        );
      });
      if (matched) {
        out.push({ rowIndex: i, cells });
      }
    }
    return out;
  }, [cellFormatOptions, columns, effectiveFilterText, pkCols, rows, stagedRowsByKey]);

  const columnDefs = useMemo(() => buildGridColumns(visibleCols), [visibleCols]);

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
    if (visibleCols.length === 0) {
      return {
        gridTemplateColumns: `${ROWNUM_WIDTH}px minmax(${COL_MIN_WIDTH}px, 1fr)`,
        totalMinWidth: ROWNUM_WIDTH + COL_MIN_WIDTH,
      };
    }
    const widths = visibleCols.map((c) => colWidths[c] ?? autoColWidths[c] ?? COL_MIN_WIDTH);
    const tracks = widths.map((w) => `${w}px`).join(' ');
    const sum = widths.reduce((acc, w) => acc + w, ROWNUM_WIDTH);
    return { gridTemplateColumns: `${ROWNUM_WIDTH}px ${tracks}`, totalMinWidth: sum };
  }, [autoColWidths, colWidths, visibleCols]);

  const handleHeaderClick = (colName: string) => {
    if (!onSortChange) return;
    const nextDir: SortDirection =
      pageState.sortColumn === colName && pageState.sortDirection === 'asc' ? 'desc' : 'asc';
    onSortChange(colName, nextDir);
  };

  const startResizeColumn = (e: React.MouseEvent, colName: string) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = colWidths[colName] ?? autoColWidths[colName] ?? COL_MIN_WIDTH;
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(72, Math.min(640, startW + (ev.clientX - startX)));
      setColWidths((prev) => ({ ...prev, [colName]: next }));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const stageValidatedEdit = useCallback(
    (rowIndex: number, colIndex: number, nextRaw: string, isNull: boolean): boolean => {
      if (!onStageCellEdit) return false;
      const colName = columns[colIndex] ?? '';
      if (readOnlyColumns?.has(colName)) {
        toast.info(`列「${colName}」为关联表或只读字段，无法直接编辑`);
        return false;
      }
      const meta = metaByName.get(colName);
      const cell = rows[rowIndex]?.[colIndex];
      const editorKind = classifyColumnEditorKind(meta, cell, colName);
      const verdict = validateTypedCellInput(editorKind, nextRaw, isNull, meta);
      if (!verdict.ok) {
        toast.error(verdict.error ?? '输入值不符合列类型要求');
        return false;
      }
      onStageCellEdit(rowIndex, colIndex, verdict.normalized, isNull);
      return true;
    },
    [columns, metaByName, onStageCellEdit, readOnlyColumns, rows],
  );

  const commitInlineEdit = (asNull = false) => {
    if (!editingCell) return;
    if (stageValidatedEdit(editingCell.rowIndex, editingCell.colIndex, editingCell.draft, asNull)) {
      setEditingCell(null);
    }
  };

  const commitInsertEdit = (asNull = false) => {
    if (!editingInsertCell || !onUpdateInsertCell) return;
    const meta = metaByName.get(editingInsertCell.colName);
    const kind = classifyColumnEditorKind(meta, undefined, editingInsertCell.colName);
    const verdict = validateTypedCellInput(kind, editingInsertCell.draft, asNull, meta);
    if (!verdict.ok) {
      toast.error(verdict.error ?? '输入值不符合列类型要求');
      return;
    }
    onUpdateInsertCell(editingInsertCell.tempId, editingInsertCell.colName, verdict.normalized, asNull);
    setEditingInsertCell(null);
  };

  // Helper to get effective cell (staged edit or raw) at `(visibleRowIdx, visibleColIdx)`
  const getEffectiveMatrixForSelection = useCallback(
    (range: CellSelectionRange): { cols: string[]; matrix: ValueEnvelopeV2[][] } => {
      const norm = normalizeSelectionRange(range);
      const cols = visibleCols.slice(norm.minCol, norm.maxCol + 1);
      const matrix: ValueEnvelopeV2[][] = [];
      for (let r = norm.minRow; r <= norm.maxRow; r += 1) {
        const tRow = tableRows[r];
        if (!tRow) continue;
        const pkId = buildRowPkIdentity(tRow.original.cells, columns, pkCols);
        const snap = pkId ? stagedRowsByKey?.[pkId.rowKey] : undefined;
        const rowCells: ValueEnvelopeV2[] = [];
        for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
          const colName = visibleCols[c] ?? '';
          const origColIdx = colIndexByName.get(colName) ?? -1;
          const raw = origColIdx >= 0 ? tRow.original.cells[origColIdx] : undefined;
          const eff = snap?.edits[colName] ?? raw ?? { kind: 'null', nullable: true };
          rowCells.push(eff);
        }
        matrix.push(rowCells);
      }
      return { cols, matrix };
    },
    [colIndexByName, columns, pkCols, stagedRowsByKey, tableRows, visibleCols],
  );

  const copySelectionWithFormat = useCallback(
    (format: GridCopyFormat, rangeOverride?: CellSelectionRange) => {
      const target = rangeOverride ?? selection;
      if (!target) return;
      const { cols, matrix } = getEffectiveMatrixForSelection(target);
      if (cols.length === 0 || matrix.length === 0) return;
      const text = formatSelectionAs(format, {
        columns: cols,
        rows: matrix,
        tableName: tableName || 'query_result',
        engine,
        includeHeaders: true,
      });
      void navigator.clipboard
        ?.writeText(text)
        .then(() =>
          toast.success(
            `已复制 ${matrix.length}×${cols.length} 选区为 ${format.toUpperCase()}（与当前脱敏视图一致）`,
          ),
        )
        .catch(() => toast.warn('无法访问系统剪贴板'));
    },
    [engine, getEffectiveMatrixForSelection, selection, tableName],
  );

  const handleApplyBatchFill = () => {
    if (!selection || !editable || !onStageCellEdit) return;
    const norm = normalizeSelectionRange(selection);
    let applied = 0;
    let skipped = 0;
    for (let r = norm.minRow; r <= norm.maxRow; r += 1) {
      const tRow = tableRows[r];
      if (!tRow) continue;
      const origRowIdx = tRow.original.rowIndex;
      for (let c = norm.minCol; c <= norm.maxCol; c += 1) {
        const colName = visibleCols[c] ?? '';
        const origColIdx = colIndexByName.get(colName) ?? -1;
        const meta = metaByName.get(colName);
        if (origColIdx < 0 || meta?.isPrimaryKey) {
          skipped += 1;
          continue;
        }
        const ok = stageValidatedEdit(
          origRowIdx,
          origColIdx,
          batchFillModal.draft,
          batchFillModal.asNull,
        );
        if (ok) applied += 1;
        else skipped += 1;
      }
    }
    setBatchFillModal({ open: false, draft: '', asNull: false });
    if (applied > 0) {
      toast.success(
        `批量填充完成：已暂存 ${applied} 个单元格${skipped > 0 ? `（跳过 ${skipped} 个主键或无效单元）` : ''}`,
      );
    }
  };

  const handlePasteAtSelection = useCallback(
    (rawText: string) => {
      if (!editable || !selection || !onStageCellEdit) return;
      const matrix = parseClipboardGrid(rawText);
      if (matrix.length === 0) return;
      const norm = normalizeSelectionRange(selection);
      let applied = 0;
      let skipped = 0;
      for (let dr = 0; dr < matrix.length; dr += 1) {
        const tRow = tableRows[norm.minRow + dr];
        if (!tRow) break;
        const origRowIdx = tRow.original.rowIndex;
        const rowVals = matrix[dr]!;
        for (let dc = 0; dc < rowVals.length; dc += 1) {
          const colName = visibleCols[norm.minCol + dc];
          if (!colName) break;
          const origColIdx = colIndexByName.get(colName) ?? -1;
          const meta = metaByName.get(colName);
          if (origColIdx < 0 || meta?.isPrimaryKey) {
            skipped += 1;
            continue;
          }
          const rawVal = rowVals[dc] ?? '';
          const isNull = rawVal === 'NULL' || rawVal === '\\N';
          const ok = stageValidatedEdit(origRowIdx, origColIdx, isNull ? '' : rawVal, isNull);
          if (ok) applied += 1;
          else skipped += 1;
        }
      }
      if (applied > 0) {
        toast.success(
          `已粘贴并暂存 ${applied} 个单元格${skipped > 0 ? `（跳过 ${skipped} 个主键或校验失败单元）` : ''}`,
        );
      }
    },
    [colIndexByName, editable, metaByName, onStageCellEdit, selection, stageValidatedEdit, tableRows, visibleCols],
  );

  // Trigger real Rust `grid_fk_peek`
  const openFkPeek = useCallback(
    async (fk: ForeignKeyMetaDto, lookupValue: ValueEnvelopeV2) => {
      if (!connId || !isTauriRuntime) {
        toast.info(`外键目标：${fk.toTable}.${fk.toColumn}`);
        return;
      }
      setFkPeek({ loading: true, fk, lookupValue, data: null, error: null });
      try {
        const res = await peekForeignKeyRow({
          connId,
          generation,
          ownerId,
          targetSchema: tableSchema,
          targetTable: fk.toTable,
          targetColumn: fk.toColumn,
          lookupValue,
          limit: 5,
        });
        setFkPeek({ loading: false, fk, lookupValue, data: res, error: null });
      } catch (err) {
        setFkPeek({ loading: false, fk, lookupValue, data: null, error: formatIpcError(err) });
      }
    },
    [connId, generation, ownerId, tableSchema],
  );

  // Open BLOB inspector: use inline bytes directly when complete or when result lacks a table PK,
  // and fetch full BLOB via Rust `grid_read_blob` when truncated on a keyed table view.
  const openBlobViewer = useCallback(
    async (rowIndex: number, colName: string) => {
      const rowCells = rows[rowIndex];
      if (!rowCells) return;
      const colIdx = columns.indexOf(colName);
      const cell = colIdx >= 0 ? rowCells[colIdx] : undefined;
      const inlineBlob = cell?.kind === 'blob' ? buildInlineBlobResponse(colName, cell) : null;
      const pickDefaultMode = (res: ReadBlobResponseDto): 'hex' | 'utf8' | 'image' =>
        res.mimeHint?.startsWith('image/') && !res.truncated
          ? 'image'
          : res.utf8Preview != null
            ? 'utf8'
            : 'hex';

      // Fast path: full BLOB bytes are already present inline (e.g. <= 32 B)
      if (inlineBlob && !inlineBlob.truncated) {
        setBlobViewer({
          loading: false,
          colName,
          data: inlineBlob,
          error: null,
          note: null,
          mode: pickDefaultMode(inlineBlob),
        });
        return;
      }

      const canFetchFull =
        Boolean(connId) &&
        Boolean(tableName) &&
        tableName !== 'query_result' &&
        isTauriRuntime;
      const pkId = canFetchFull ? buildRowPkIdentity(rowCells, columns, pkCols) : null;

      if (!canFetchFull || !pkId) {
        if (inlineBlob) {
          setBlobViewer({
            loading: false,
            colName,
            data: inlineBlob,
            error: null,
            note: `当前结果集缺少主键或来源表，仅展示前 ${inlineBlob.returnedBytes} B 预览内容`,
            mode: pickDefaultMode(inlineBlob),
          });
          return;
        }
        toast.info('当前结果集缺少主键，无法按需加载完整 BLOB');
        return;
      }

      setBlobViewer({ loading: true, colName, data: null, error: null, note: null, mode: 'hex' });
      try {
        const res = await readGridBlobCell({
          connId: connId!,
          generation,
          ownerId,
          table: { schema: tableSchema, name: tableName! },
          primaryKey: pkId.primaryKey,
          column: colName,
        });
        setBlobViewer({
          loading: false,
          colName,
          data: res,
          error: null,
          note: null,
          mode: pickDefaultMode(res),
        });
      } catch (err) {
        setBlobViewer({
          loading: false,
          colName,
          data: inlineBlob,
          error: inlineBlob ? null : formatIpcError(err),
          note: inlineBlob ? `按需读取完整 BLOB 失败（${formatIpcError(err)}），已回退显示内联预览` : null,
          mode: inlineBlob ? pickDefaultMode(inlineBlob) : 'hex',
        });
      }
    },
    [columns, connId, generation, ownerId, pkCols, rows, tableName, tableSchema],
  );

  const selectionSummary = useMemo(() => {
    if (!selection) return null;
    const norm = normalizeSelectionRange(selection);
    const rCount = norm.maxRow - norm.minRow + 1;
    const cCount = norm.maxCol - norm.minCol + 1;
    return { rCount, cCount, total: rCount * cCount };
  }, [selection]);

  const totalPages =
    exactTotalRows != null
      ? Math.max(1, Math.ceil(exactTotalRows / pageState.limit))
      : null;

  const moveColOrder = (colName: string, delta: -1 | 1) => {
    setColOrder((prev) => {
      const list = prev.length > 0 ? [...prev] : [...columns];
      const idx = list.indexOf(colName);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= list.length) return list;
      const [moved] = list.splice(idx, 1);
      list.splice(target, 0, moved!);
      return list;
    });
  };

  const renderColumnConfigControl = (openUpward: boolean, variant: 'toolbar' | 'footer') => (
    <div style={{ position: 'relative' }}>
      <button
        type="button"
        className={
          variant === 'footer'
            ? `rv-grid-footer-btn ${showColConfig ? 'is-active' : ''}`
            : `rv-grid-tb-btn ${showColConfig ? 'is-active' : ''}`
        }
        onClick={() => setShowColConfig((v) => !v)}
        title="列显示 / 隐藏 / 重排 / 冻结配置"
      >
        <IconColumns size={12} />
        <span>列 {visibleCols.length}/{columns.length}</span>
      </button>
      {showColConfig && (
        <div
          className={`rv-col-config-popover ${openUpward ? 'is-upward' : ''}`}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="rv-col-config-head">
            <strong style={{ fontSize: 12 }}>列显示 / 重排 / 冻结</strong>
            <div style={{ display: 'inline-flex', gap: 4 }}>
              <button
                type="button"
                className="btn rv-btn-xs"
                onClick={() => {
                  setHiddenCols({});
                  setPinnedCols({});
                  setColWidths({});
                  setColOrder([...columns]);
                }}
              >
                重置
              </button>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setShowColConfig(false)}
              >
                <IconX size={12} />
              </button>
            </div>
          </div>
          <div className="rv-col-config-list">
            {orderedAllCols.map((col, idx) => (
              <div key={col} className="rv-col-config-row mono">
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flex: 1, minWidth: 0 }}>
                  <input
                    type="checkbox"
                    checked={!hiddenCols[col]}
                    onChange={(e) =>
                      setHiddenCols((prev) => ({ ...prev, [col]: !e.target.checked }))
                    }
                  />
                  <span className="rv-truncate">{col}</span>
                </label>
                <button
                  type="button"
                  className={`rv-col-pin-btn ${pinnedCols[col] ? 'is-pinned' : ''}`}
                  title={pinnedCols[col] ? '取消左侧冻结' : '冻结到左侧'}
                  onClick={() =>
                    setPinnedCols((prev) => ({ ...prev, [col]: !prev[col] }))
                  }
                >
                  {pinnedCols[col] ? '已冻' : '冻结'}
                </button>
                <button
                  type="button"
                  className="rv-icon-btn-xs"
                  disabled={idx === 0}
                  title="左移"
                  onClick={() => moveColOrder(col, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="rv-icon-btn-xs"
                  disabled={idx === orderedAllCols.length - 1}
                  title="右移"
                  onClick={() => moveColOrder(col, 1)}
                >
                  ↓
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div
      className={`rv-grid-shell ${chromeMode === 'result' ? 'is-result-mode' : ''}`}
      tabIndex={0}
      onKeyDown={(e) => {
        if (editingCell || editingInsertCell || jsonEditorModal || batchFillModal.open) return;
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key.toLowerCase() === 'c' && selection) {
          e.preventDefault();
          copySelectionWithFormat(defaultCopyFormat);
        }
      }}
      onPaste={(e) => {
        if (editingCell || editingInsertCell || jsonEditorModal || batchFillModal.open) return;
        const target = e.target as HTMLElement | null;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
        if (!editable || !selection) return;
        const text = e.clipboardData?.getData('text/plain');
        if (text) {
          e.preventDefault();
          handlePasteAtSelection(text);
        }
      }}
    >
      {staleHint && (
        <div className="rv-grid-stale-bar mono">
          <span>{staleHint}</span>
          {onRefresh && (
            <button type="button" className="btn rv-btn-xs" onClick={onRefresh}>
              立即刷新
            </button>
          )}
        </div>
      )}

      {chromeMode === 'table' && (
        <div className="rv-grid-toolbar is-table-bar">
          <div className="rv-grid-tb-group">
            <div className="rv-grid-tb-search">
              <IconSearch size={12} />
              <input
                className="rv-grid-tb-search-input"
                placeholder="搜索当前页..."
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
              />
              {filterText && (
                <button
                  type="button"
                  className="rv-icon-btn-xs"
                  onClick={() => setFilterText('')}
                  title="清除页内搜索"
                  aria-label="清除页内搜索"
                >
                  <IconX size={10} />
                </button>
              )}
            </div>

            {hasServerFilter && onToggleServerFilter && (
              <button
                type="button"
                className={`rv-grid-tb-btn ${
                  serverFilterOpen || serverFilterActiveCount > 0 ? 'is-active' : ''
                }`}
                onClick={onToggleServerFilter}
                title={
                  serverFilterSummary
                    ? `服务端 WHERE 筛选已生效：${serverFilterSummary}`
                    : '展开或收起服务端 WHERE 条件筛选'
                }
              >
                <IconFilter size={12} />
                <span>
                  {serverFilterActiveCount > 0 ? `筛选 (${serverFilterActiveCount})` : '筛选'}
                </span>
              </button>
            )}

            {selectionSummary && selectionSummary.total > 1 && (
              <span className="rv-grid-sel-badge mono">
                已选 {selectionSummary.rCount}×{selectionSummary.cCount}
                <button
                  type="button"
                  title={`复制选区 (${defaultCopyFormat.toUpperCase()})`}
                  onClick={() => copySelectionWithFormat(defaultCopyFormat)}
                >
                  复制
                </button>
                {editable && (
                  <button
                    type="button"
                    title="批量填充选区"
                    onClick={() => setBatchFillModal({ open: true, draft: '', asNull: false })}
                  >
                    填充
                  </button>
                )}
              </span>
            )}
          </div>

          <div className="rv-grid-tb-group">
            {editable && onAddInsertRow && (
              <button
                type="button"
                className="rv-grid-tb-btn is-primary"
                disabled={isLoading || columns.length === 0}
                onClick={onAddInsertRow}
                title="新增一行数据（暂存后按 Ctrl+S 原子提交）"
              >
                <IconPlus size={12} />
                <span>新增行</span>
              </button>
            )}
            {onRefresh && (
              <button
                type="button"
                className="rv-grid-tb-btn"
                disabled={isLoading}
                onClick={onRefresh}
                title="刷新当前页数据"
              >
                <IconRefresh size={12} />
                <span>{isLoading ? '加载中' : '刷新'}</span>
              </button>
            )}
            <span className="rv-grid-tb-sep" aria-hidden="true" />
            {renderColumnConfigControl(false, 'toolbar')}
            {onToggleInspector && (
              <button
                type="button"
                className={`rv-grid-tb-btn is-icon-only ${inspectorOpen ? 'is-active' : ''}`}
                onClick={onToggleInspector}
                title={inspectorOpen ? '收起表单/行详情抽屉' : '展开表单/行详情抽屉'}
                aria-label="切换表单/行详情抽屉"
              >
                <IconPanelRight size={13} />
              </button>
            )}
          </div>
        </div>
      )}

      {chromeMode === 'table' && serverFilterOpen && serverFilterPanel}

      {/* Horizontal and vertical scrolling stays strictly inside .rv-grid-viewport */}
      <div
        ref={scrollRef}
        className={`rv-grid-viewport ${scrolledX ? 'is-scrolled-x' : ''}`}
        onScroll={(e) => {
          const next = e.currentTarget.scrollLeft > 0;
          if (next !== scrolledX) setScrolledX(next);
        }}
        role="grid"
        aria-rowcount={tableRows.length}
      >
        {columns.length === 0 ? (
          <div className="rv-grid-empty rv-grid-empty-centered">
            <span>
              {isLoading
                ? '正在通过 query_v1 流式读取数据...'
                : emptyStateHint ?? '暂无结果行'}
            </span>
          </div>
        ) : (
          <div className="rv-grid-inner" style={{ minWidth: `${totalMinWidth}px` }}>
            <div className="rv-grid-header" style={{ gridTemplateColumns }} role="row">
            <div
              className="rv-grid-th rv-grid-rownum mono is-sticky-col"
              style={{ left: 0 }}
              role="columnheader"
            >
              <span>#</span>
            </div>
            {visibleCols.map((colName) => {
              const isSorted = pageState.sortColumn === colName;
              const meta = metaByName.get(colName);
              const fk = fkByColumn.get(colName);
              const shortType = meta?.dataType ? compactTypeName(meta.dataType) : '';
              const stickyLeft = stickyLeftByCol[colName];
              const isNumCol = numericColumns.has(colName);
              const isPiiCol = piiColumns.has(colName);
              return (
                <div
                  key={colName}
                  className={`rv-grid-th rv-grid-th-wrap ${stickyLeft != null ? 'is-sticky-col' : ''}`}
                  style={stickyLeft != null ? { left: `${stickyLeft}px` } : undefined}
                  role="columnheader"
                >
                  <button
                    type="button"
                    className={`rv-grid-th-btn rv-grid-th-stacked ${isNumCol ? 'is-col-num' : ''}`}
                    onClick={() => handleHeaderClick(colName)}
                    title={`${colName}${meta?.dataType ? ` (${meta.dataType})` : ''}${meta?.isPrimaryKey ? ' · PRIMARY KEY' : ''}${fk ? ` · FK → ${fk.toTable}(${fk.toColumn})` : ''}${isPiiCol ? ' · 已按 PII 安全策略脱敏' : ''}`}
                  >
                    <span className="rv-th-top-row">
                      <span className="rv-th-left">
                        {meta?.isPrimaryKey && <IconKey size={11} className="rv-th-pk-icon" />}
                        {fk && <IconLink size={11} className="rv-th-fk-icon" />}
                        <span className="rv-th-name rv-truncate">{colName}</span>
                      </span>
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
                    {(shortType || isPiiCol) && (
                      <span className="rv-th-sub-row">
                        {shortType && (
                          <span className="rv-th-type-line mono rv-truncate" title={meta?.dataType}>
                            {shortType}
                          </span>
                        )}
                        {isPiiCol && (
                          <span className="rv-th-pii-badge mono" title="已按 PII 安全策略脱敏">
                            PII
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                  <span
                    className="rv-col-resizer"
                    title="拖拽调整列宽"
                    onMouseDown={(e) => startResizeColumn(e, colName)}
                  />
                </div>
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
              <div
                className={`rv-grid-td rv-grid-rownum mono is-sticky-col ${onRemoveInsertRow ? 'has-action' : ''}`}
                style={{ left: 0 }}
                role="gridcell"
              >
                <span className="rv-rownum-label ok">+{dIdx + 1}</span>
                {onRemoveInsertRow && (
                  <button
                    type="button"
                    className="rv-rownum-action-btn"
                    title="移除该新增行"
                    onClick={() => onRemoveInsertRow(draftRow.tempId)}
                  >
                    <IconX size={12} />
                  </button>
                )}
              </div>
              {visibleCols.map((colName) => {
                const cellVal = draftRow.cells[colName];
                const isEditing =
                  editingInsertCell?.tempId === draftRow.tempId &&
                  editingInsertCell?.colName === colName;
                const formatted = cellVal ? formatEnvelopeForGrid(cellVal, cellFormatOptions) : null;
                const stickyLeft = stickyLeftByCol[colName];
                return (
                  <div
                    key={colName}
                    className={`rv-grid-td mono is-editable is-dirty-insert ${stickyLeft != null ? 'is-sticky-col' : ''}`}
                    style={stickyLeft != null ? { left: `${stickyLeft}px` } : undefined}
                    role="gridcell"
                    title="单击填写新增行字段值"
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
                      <div className="rv-inline-cell-editor" onClick={(e) => e.stopPropagation()}>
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
                      <span className="rv-val-null" style={{ opacity: 0.65 }}>
                        DEFAULT
                      </span>
                    ) : formatted.isNull ? (
                      <span className="rv-val-null">{formatted.text}</span>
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
                    <div
                      className={`rv-grid-td rv-grid-rownum mono is-sticky-col ${
                        editable && onToggleStageDelete ? 'has-action' : ''
                      } ${isDeleted ? 'is-deleted' : ''}`}
                      style={{ left: 0 }}
                      role="gridcell"
                    >
                      <span className="rv-rownum-label">{origRowIdx + 1}</span>
                      {editable && onToggleStageDelete && (
                        <button
                          type="button"
                          className="rv-rownum-action-btn"
                          title={isDeleted ? '撤销删除标记' : '标记删除此行'}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleStageDelete(origRowIdx);
                          }}
                        >
                          <IconTrash size={12} />
                        </button>
                      )}
                    </div>
                    {visibleCols.map((colName, visColIdx) => {
                      const colIdx = colIndexByName.get(colName) ?? -1;
                      const rawVal: ValueEnvelopeV2 =
                        colIdx >= 0 && row.original.cells[colIdx]
                          ? row.original.cells[colIdx]!
                          : { kind: 'null', nullable: true };
                      const meta = metaByName.get(colName);
                      const fk = fkByColumn.get(colName);
                      const stagedVal = stagedSnap?.edits[colName];
                      const effectiveVal = stagedVal ?? rawVal;
                      const isDirty = Boolean(stagedVal);
                      const formatted = formatEnvelopeForGrid(effectiveVal, cellFormatOptions);
                      const editorKind = classifyColumnEditorKind(meta, effectiveVal, colName);
                      const isReadOnlyCol = Boolean(readOnlyColumns?.has(colName));
                      const cellEditable =
                        editable &&
                        !isDeleted &&
                        !isReadOnlyCol &&
                        !meta?.isPrimaryKey &&
                        Boolean(rowPkId) &&
                        editorKind !== 'blob';
                      const isEditing =
                        editingCell?.rowIndex === origRowIdx && editingCell?.colIndex === colIdx;
                      const isRangeSelected = isCellInSelection(selection, vRow.index, visColIdx);
                      const stickyLeft = stickyLeftByCol[colName];

                      const openEditorForCell = () => {
                        if (editorKind === 'blob') {
                          void openBlobViewer(origRowIdx, colName);
                          return;
                        }
                        if (editable && isReadOnlyCol) {
                          toast.info(`列「${colName}」来自关联表或计算字段，仅主表列支持快速编辑`);
                          return;
                        }
                        if (!cellEditable || !onStageCellEdit) return;
                        const initDraft =
                          formatted.isNull || formatted.isEmptyString
                            ? ''
                            : (formatted.rawText ?? formatted.text);
                        if (editorKind === 'json') {
                          let pretty = initDraft;
                          try {
                            if (initDraft.trim()) {
                              pretty = JSON.stringify(JSON.parse(initDraft), null, 2);
                            }
                          } catch {
                            // keep raw
                          }
                          setJsonEditorModal({
                            rowIndex: origRowIdx,
                            colIndex: colIdx,
                            colName,
                            draft: pretty,
                            error: null,
                          });
                          return;
                        }
                        setEditingCell({
                          rowIndex: origRowIdx,
                          colIndex: colIdx,
                          draft: initDraft,
                        });
                      };

                      return (
                        <div
                          key={colName}
                          className={`rv-grid-td mono ${formatted.isNull ? 'rv-cell-null' : ''} ${
                            formatted.isNumeric ? 'rv-cell-num' : ''
                          } ${formatted.precisionUnknown ? 'rv-cell-warn' : ''} ${
                            cellEditable ? 'is-editable' : ''
                          } ${isDirty ? 'is-dirty' : ''} ${
                            isRangeSelected ? 'is-range-selected' : ''
                          } ${stickyLeft != null ? 'is-sticky-col' : ''}`}
                          style={stickyLeft != null ? { left: `${stickyLeft}px` } : undefined}
                          title={
                            editorKind === 'blob'
                              ? '双击查看完整 BLOB 内容（按需从 Rust 读取）'
                              : formatted.badge === 'PII'
                                ? `${formatted.text}（已按 PII 安全策略脱敏）`
                                : formatted.rawText && formatted.rawText !== formatted.text
                                  ? `${formatted.text}（原始值: ${formatted.rawText}）`
                                  : cellEditable
                                    ? `${formatted.text}（双击编辑，Shift+点击多选，右键多格式复制）`
                                    : `${formatted.text}（Shift+点击多选，右键多格式复制）`
                          }
                          role="gridcell"
                          onMouseDown={(e) => {
                            if (e.button !== 0 || isEditing) return;
                            onSelectRow?.(origRowIdx);
                            if (e.shiftKey && selection) {
                              setSelection({
                                anchor: selection.anchor,
                                focus: { rowIndex: vRow.index, colIndex: visColIdx },
                              });
                            } else {
                              isDraggingRef.current = true;
                              setSelection({
                                anchor: { rowIndex: vRow.index, colIndex: visColIdx },
                                focus: { rowIndex: vRow.index, colIndex: visColIdx },
                              });
                            }
                          }}
                          onMouseEnter={() => {
                            if (!isDraggingRef.current) return;
                            setSelection((prev) =>
                              prev
                                ? {
                                    anchor: prev.anchor,
                                    focus: { rowIndex: vRow.index, colIndex: visColIdx },
                                  }
                                : null,
                            );
                          }}
                          onDoubleClick={openEditorForCell}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onSelectRow?.(origRowIdx);
                            const menuRange: CellSelectionRange = isRangeSelected && selection
                              ? selection
                              : {
                                  anchor: { rowIndex: vRow.index, colIndex: visColIdx },
                                  focus: { rowIndex: vRow.index, colIndex: visColIdx },
                                };
                            if (!isRangeSelected) {
                              setSelection(menuRange);
                            }
                            const selNorm = normalizeSelectionRange(menuRange);
                            const selMulti =
                              selNorm.maxRow > selNorm.minRow || selNorm.maxCol > selNorm.minCol;
                            const labelPrefix = selMulti ? '复制选区为' : '复制为';

                            setCellMenu({
                              x: e.clientX,
                              y: e.clientY,
                              title: `${colName} · 行 #${origRowIdx + 1}${selMulti ? ` (${selNorm.maxRow - selNorm.minRow + 1}×${selNorm.maxCol - selNorm.minCol + 1})` : ''}`,
                              items: [
                                {
                                  id: 'copy-tsv',
                                  label: `${labelPrefix} TSV (Excel)`,
                                  icon: <IconCopy size={13} />,
                                  onSelect: () => copySelectionWithFormat('tsv', menuRange),
                                },
                                {
                                  id: 'copy-csv',
                                  label: `${labelPrefix} CSV`,
                                  icon: <IconCopy size={13} />,
                                  onSelect: () => copySelectionWithFormat('csv', menuRange),
                                },
                                {
                                  id: 'copy-json',
                                  label: `${labelPrefix} JSON`,
                                  icon: <IconCopy size={13} />,
                                  onSelect: () => copySelectionWithFormat('json', menuRange),
                                },
                                {
                                  id: 'copy-md',
                                  label: `${labelPrefix} Markdown 表格`,
                                  icon: <IconCopy size={13} />,
                                  onSelect: () => copySelectionWithFormat('markdown', menuRange),
                                },
                                {
                                  id: 'copy-sql',
                                  label: `${labelPrefix} INSERT SQL`,
                                  icon: <IconCopy size={13} />,
                                  onSelect: () => copySelectionWithFormat('sql', menuRange),
                                },
                                ...(fk && !formatted.isNull
                                  ? [
                                      { id: 'sep-fk', label: '', separator: true },
                                      {
                                        id: 'fk-peek',
                                        label: `FK Peek · 预览 ${fk.toTable}(${fk.toColumn})`,
                                        icon: <IconEye size={13} />,
                                        onSelect: () => void openFkPeek(fk, effectiveVal),
                                      },
                                      ...(onFkJump
                                        ? [
                                            {
                                              id: 'fk-jump',
                                              label: `FK Jump · 跳转到 ${fk.toTable}`,
                                              icon: <IconLink size={13} />,
                                              onSelect: () =>
                                                onFkJump(fk.toTable, fk.toColumn, effectiveVal),
                                            },
                                          ]
                                        : []),
                                    ]
                                  : []),
                                ...(editorKind === 'blob'
                                  ? [
                                      { id: 'sep-blob', label: '', separator: true },
                                      {
                                        id: 'read-blob',
                                        label: '按需加载完整 BLOB...',
                                        icon: <IconEye size={13} />,
                                        onSelect: () => void openBlobViewer(origRowIdx, colName),
                                      },
                                    ]
                                  : []),
                                ...(onQuickFilterByValue && colName
                                  ? [
                                      { id: 'sep-flt', label: '', separator: true },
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
                                      ...(cellEditable
                                        ? [
                                            {
                                              id: 'edit-typed',
                                              label:
                                                editorKind === 'json'
                                                  ? '在 JSON 编辑器中编辑...'
                                                  : '编辑单元格',
                                              icon: <IconEdit size={13} />,
                                              onSelect: openEditorForCell,
                                            },
                                            {
                                              id: 'set-null',
                                              label: '设为 SQL NULL',
                                              icon: <IconX size={13} />,
                                              onSelect: () =>
                                                void stageValidatedEdit(origRowIdx, colIdx, '', true),
                                            },
                                          ]
                                        : []),
                                      ...(selMulti
                                        ? [
                                            {
                                              id: 'batch-fill',
                                              label: '批量填充选区...',
                                              icon: <IconEdit size={13} />,
                                              onSelect: () =>
                                                setBatchFillModal({
                                                  open: true,
                                                  draft: '',
                                                  asNull: false,
                                                }),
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
                              onMouseDown={(e) => e.stopPropagation()}
                            >
                              {editorKind === 'boolean' ? (
                                <select
                                  autoFocus
                                  className="rv-inline-cell-input mono"
                                  value={
                                    ['1', 'true'].includes(editingCell.draft.toLowerCase())
                                      ? '1'
                                      : '0'
                                  }
                                  onChange={(e) => {
                                    if (
                                      stageValidatedEdit(
                                        editingCell.rowIndex,
                                        editingCell.colIndex,
                                        e.target.value,
                                        false,
                                      )
                                    ) {
                                      setEditingCell(null);
                                    }
                                  }}
                                  onBlur={() => setEditingCell(null)}
                                >
                                  <option value="1">true (1)</option>
                                  <option value="0">false (0)</option>
                                </select>
                              ) : editorKind === 'enum' && parseEnumOptions(meta?.dataType).length > 0 ? (
                                <select
                                  autoFocus
                                  className="rv-inline-cell-input mono"
                                  value={editingCell.draft}
                                  onChange={(e) => {
                                    if (
                                      stageValidatedEdit(
                                        editingCell.rowIndex,
                                        editingCell.colIndex,
                                        e.target.value,
                                        false,
                                      )
                                    ) {
                                      setEditingCell(null);
                                    }
                                  }}
                                  onBlur={() => setEditingCell(null)}
                                >
                                  {parseEnumOptions(meta?.dataType).map((opt) => (
                                    <option key={opt} value={opt}>
                                      {opt}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <input
                                  autoFocus
                                  type={editorKind === 'date' ? 'date' : 'text'}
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
                              )}
                              {meta?.nullable !== false && (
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
                              )}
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
                                    <span className="rv-val-null">{formatted.text}</span>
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
                                  {formatted.badge &&
                                    !(formatted.badge === 'PII' && piiColumns.has(colName)) && (
                                      <span className="rv-cell-badge">{formatted.badge}</span>
                                    )}
                                  {fk && !formatted.isNull && (
                                    <button
                                      type="button"
                                      className="rv-icon-btn-xs rv-fk-cell-btn"
                                      title={`FK Peek → ${fk.toTable}.${fk.toColumn}`}
                                      onMouseDown={(e) => e.stopPropagation()}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void openFkPeek(fk, effectiveVal);
                                      }}
                                    >
                                      <IconLink size={10} />
                                    </button>
                                  )}
                                  {editorKind === 'blob' && !formatted.isNull && (
                                    <button
                                      type="button"
                                      className="rv-icon-btn-xs"
                                      title="查看完整 BLOB"
                                      onMouseDown={(e) => e.stopPropagation()}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void openBlobViewer(origRowIdx, colName);
                                      }}
                                    >
                                      <IconEye size={10} />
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
        )}
      </div>

      {/* Navicat 17 Bottom Control Bar (CRUD + Record Count + Pagination) for Table Data View */}
      {chromeMode === 'table' && (
        <div className="rv-grid-result-footer is-table-footer">
          <div className="rv-grid-result-footer-group mono">
            <div className="rv-grid-nv-crud" role="group" aria-label="记录快捷操作">
              <button
                type="button"
                className="rv-grid-nv-crud-btn"
                disabled={!editable || !onAddInsertRow || isLoading || columns.length === 0}
                onClick={() => onAddInsertRow?.()}
                title={editable ? '新增记录 (+)' : '新增记录（当前连接为只读）'}
                aria-label="新增记录"
              >
                <IconPlus size={12} />
              </button>
              <button
                type="button"
                className="rv-grid-nv-crud-btn is-danger"
                disabled={!editable || !onToggleStageDelete || isLoading || selectedRowIndex == null}
                onClick={() => selectedRowIndex != null && onToggleStageDelete?.(selectedRowIndex)}
                title={editable ? '标记删除选中记录 (-)' : '删除记录（当前连接为只读）'}
                aria-label="标记删除选中记录"
              >
                <IconTrash size={11} />
              </button>
              <button
                type="button"
                className="rv-grid-nv-crud-btn is-commit"
                disabled={!editable || !onCommitStaged || committing || stagedChangeCount === 0}
                onClick={() => onCommitStaged?.()}
                title="应用全部暂存变更 (Ctrl+S)"
                aria-label="应用全部暂存变更"
              >
                <IconCheck size={12} />
              </button>
              <button
                type="button"
                className="rv-grid-nv-crud-btn is-danger"
                disabled={!editable || !onDiscardStaged || committing || stagedChangeCount === 0}
                onClick={() => onDiscardStaged?.()}
                title="放弃全部暂存变更"
                aria-label="放弃全部暂存变更"
              >
                <IconRotateCcw size={11} />
              </button>
              {onRefresh && (
                <button
                  type="button"
                  className="rv-grid-nv-crud-btn"
                  disabled={isLoading}
                  onClick={onRefresh}
                  title="刷新当前页"
                  aria-label="刷新当前页"
                >
                  <IconRefresh size={11} />
                </button>
              )}
            </div>
            <span className="rv-grid-tb-sep" aria-hidden="true" />
            <span className="rv-muted">
              {filterText.trim()
                ? `匹配 ${records.length} / ${rows.length} 行`
                : exactTotalRows != null
                  ? `共 ${exactTotalRows.toLocaleString()} 行`
                  : `${rows.length.toLocaleString()} / ${totalRows.toLocaleString()} 行`}
            </span>
            {serverFilterSummary && (
              <span className="rv-grid-footer-where" title={`WHERE ${serverFilterSummary}`}>
                <IconFilter size={10} />
                <span className="rv-truncate">{serverFilterSummary}</span>
                {onClearServerFilter && (
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    title="清除 WHERE 筛选"
                    aria-label="清除 WHERE 筛选"
                    onClick={onClearServerFilter}
                  >
                    <IconX size={10} />
                  </button>
                )}
              </span>
            )}
          </div>

          <div className="rv-grid-result-footer-group mono">
            <label className="rv-grid-footer-size">
              <span className="rv-muted">每页</span>
              <CustomSelect
                size="xs"
                placement="up"
                className="mono"
                style={{ width: 64 }}
                menuMinWidth={80}
                ariaLabel="页大小"
                value={String(pageState.limit)}
                options={ALLOWED_PAGE_SIZES.map((sz) => ({
                  value: String(sz),
                  label: String(sz),
                }))}
                onChange={(v) => onChangePageSize(Number(v) as PageSize)}
              />
            </label>
            <span className="rv-grid-tb-sep" aria-hidden="true" />
            <div className="rv-grid-footer-pager">
              <button
                type="button"
                className="rv-grid-footer-btn is-icon-only"
                disabled={isLoading || pageState.prevCursors.length === 0}
                onClick={onPrevPage}
                title="上一页"
                aria-label="上一页"
              >
                <IconChevronLeft size={12} />
              </button>
              {onJumpToPage && totalPages != null && totalPages > 1 ? (
                <form
                  className="rv-grid-footer-jump"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const parsed = Number.parseInt(pageJumpDraft, 10);
                    if (!Number.isFinite(parsed) || parsed < 1 || parsed > totalPages) {
                      toast.warn(`请输入 1 ~ ${totalPages} 之间的页码`);
                      return;
                    }
                    setPageJumpDraft('');
                    onJumpToPage(parsed - 1);
                  }}
                >
                  <input
                    className="rv-grid-footer-jump-input mono"
                    placeholder={`${pageIndex + 1}`}
                    title={`输入页码 (1-${totalPages}) 后回车跳转`}
                    value={pageJumpDraft}
                    onChange={(e) => setPageJumpDraft(e.target.value)}
                  />
                  <span className="rv-muted">/ {totalPages}</span>
                </form>
              ) : (
                <span className="rv-grid-footer-page-label">
                  {pageIndex + 1} / {totalPages ?? 1}
                </span>
              )}
              <button
                type="button"
                className="rv-grid-footer-btn is-icon-only"
                disabled={isLoading || !pageState.nextCursor}
                onClick={onNextPage}
                title="下一页"
                aria-label="下一页"
              >
                <IconChevronRight size={12} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Navicat 17 Unified Bottom Result Control Bar (CRUD + Columns + Export + Filter + Count) */}
      {chromeMode === 'result' && (columns.length > 0 || isLoading) && (
        <div className="rv-grid-result-footer">
          <div className="rv-grid-result-footer-group">
            <div className="rv-grid-nv-crud" role="group" aria-label="结果集记录操作">
              <button
                type="button"
                className="rv-grid-nv-crud-btn"
                disabled={!editable || !onAddInsertRow || isLoading || columns.length === 0}
                onClick={() => onAddInsertRow?.()}
                title={editable ? '新增记录 (+)' : '当前结果集只读'}
                aria-label="新增记录"
              >
                <IconPlus size={12} />
              </button>
              <button
                type="button"
                className="rv-grid-nv-crud-btn is-danger"
                disabled={!editable || !onToggleStageDelete || isLoading || selectedRowIndex == null}
                onClick={() => selectedRowIndex != null && onToggleStageDelete?.(selectedRowIndex)}
                title={editable ? '标记删除选中记录 (-)' : '当前结果集只读'}
                aria-label="标记删除选中记录"
              >
                <IconTrash size={11} />
              </button>
              <button
                type="button"
                className="rv-grid-nv-crud-btn is-commit"
                disabled={!editable || !onCommitStaged || committing || stagedChangeCount === 0}
                onClick={() => onCommitStaged?.()}
                title="应用暂存变更 (Ctrl+S)"
                aria-label="应用暂存变更"
              >
                <IconCheck size={12} />
              </button>
              <button
                type="button"
                className="rv-grid-nv-crud-btn is-danger"
                disabled={!editable || !onDiscardStaged || committing || stagedChangeCount === 0}
                onClick={() => onDiscardStaged?.()}
                title="放弃暂存变更"
                aria-label="放弃暂存变更"
              >
                <IconRotateCcw size={11} />
              </button>
              {onRefresh && (
                <button
                  type="button"
                  className="rv-grid-nv-crud-btn"
                  disabled={isLoading}
                  onClick={onRefresh}
                  title="重新执行并刷新当前结果"
                  aria-label="刷新当前结果"
                >
                  <IconRefresh size={11} />
                </button>
              )}
            </div>
            {!(selectionSummary && selectionSummary.total > 1) && resultStatusBadge}
            {columns.length > 0 && renderColumnConfigControl(true, 'footer')}
            {onExport && (
              <button
                type="button"
                className="rv-grid-footer-btn is-export-btn"
                disabled={isLoading}
                onClick={onExport}
                title="导出当前结果集 (CSV / JSON / SQL)"
              >
                <IconDownload size={11} />
                <span>导出</span>
              </button>
            )}
            {columns.length > 0 && (
              <div className="rv-grid-footer-search">
                <IconSearch size={11} />
                <input
                  className="rv-grid-footer-input"
                  placeholder="过滤结果..."
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                />
                {filterText && (
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    onClick={() => setFilterText('')}
                    aria-label="清除过滤"
                  >
                    <IconX size={10} />
                  </button>
                )}
              </div>
            )}
            {selectionSummary && selectionSummary.total > 1 && (
              <span className="rv-grid-sel-badge mono">
                <span className="rv-grid-sel-count">
                  已选 {selectionSummary.rCount}×{selectionSummary.cCount}
                </span>
                <button
                  type="button"
                  title={`复制选区 (${defaultCopyFormat.toUpperCase()})`}
                  onClick={() => copySelectionWithFormat(defaultCopyFormat)}
                >
                  复制
                </button>
                {editable && (
                  <button
                    type="button"
                    title="批量填充选区"
                    onClick={() => setBatchFillModal({ open: true, draft: '', asNull: false })}
                  >
                    填充
                  </button>
                )}
              </span>
            )}
          </div>

          <div className="rv-grid-result-footer-group is-footer-right mono">
            <span className="rv-muted rv-grid-footer-count">
              {filterText.trim()
                ? `${records.length} / ${rows.length} 行`
                : `共 ${rows.length.toLocaleString()} 行`}
            </span>
            <label className="rv-grid-footer-size" title="每页显示上限">
              <span className="rv-muted rv-grid-footer-size-label">上限</span>
              <CustomSelect
                size="xs"
                placement="up"
                className="mono"
                style={{ width: 58 }}
                menuMinWidth={76}
                ariaLabel="页大小"
                value={String(pageState.limit)}
                options={ALLOWED_PAGE_SIZES.map((sz) => ({
                  value: String(sz),
                  label: String(sz),
                }))}
                onChange={(v) => onChangePageSize(Number(v) as PageSize)}
              />
            </label>
            {(onPrevPage || onNextPage) && (
              <>
                <button
                  type="button"
                  className="rv-grid-footer-btn"
                  disabled={isLoading || pageState.prevCursors.length === 0}
                  onClick={onPrevPage}
                  title="上一页"
                  aria-label="上一页"
                >
                  <IconChevronLeft size={12} />
                </button>
                <button
                  type="button"
                  className="rv-grid-footer-btn"
                  disabled={isLoading || !pageState.nextCursor}
                  onClick={onNextPage}
                  title="下一页"
                  aria-label="下一页"
                >
                  <IconChevronRight size={12} />
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Batch Fill Modal */}
      {batchFillModal.open && selectionSummary && (
        <div
          className="rv-modal-backdrop"
          onClick={() => setBatchFillModal({ open: false, draft: '', asNull: false })}
        >
          <div className="rv-modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="rv-modal-header">
              <h3>批量填充选区 ({selectionSummary.rCount}×{selectionSummary.cCount})</h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setBatchFillModal({ open: false, draft: '', asNull: false })}
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={batchFillModal.asNull}
                  onChange={(e) =>
                    setBatchFillModal((prev) => ({ ...prev, asNull: e.target.checked }))
                  }
                />
                <span>填充为 SQL NULL</span>
              </label>
              {!batchFillModal.asNull && (
                <input
                  autoFocus
                  className="rv-input mono"
                  placeholder="输入要填充的值（按每列类型校验后暂存）"
                  value={batchFillModal.draft}
                  onChange={(e) =>
                    setBatchFillModal((prev) => ({ ...prev, draft: e.target.value }))
                  }
                />
              )}
            </div>
            <div className="rv-modal-footer">
              <button
                type="button"
                className="btn"
                onClick={() => setBatchFillModal({ open: false, draft: '', asNull: false })}
              >
                取消
              </button>
              <button type="button" className="btn btn-primary" onClick={handleApplyBatchFill}>
                应用批量填充
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Structured JSON Cell Editor Modal */}
      {jsonEditorModal && (
        <div className="rv-modal-backdrop" onClick={() => setJsonEditorModal(null)}>
          <div className="rv-modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
            <div className="rv-modal-header">
              <h3 className="mono">编辑 JSON · {jsonEditorModal.colName}</h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setJsonEditorModal(null)}
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <textarea
                className="rv-sql-editor mono"
                rows={10}
                value={jsonEditorModal.draft}
                onChange={(e) =>
                  setJsonEditorModal({ ...jsonEditorModal, draft: e.target.value, error: null })
                }
              />
              {jsonEditorModal.error && (
                <div className="rv-error-banner mono">{jsonEditorModal.error}</div>
              )}
            </div>
            <div className="rv-modal-footer">
              <button
                type="button"
                className="btn"
                onClick={() => {
                  try {
                    const pretty = JSON.stringify(JSON.parse(jsonEditorModal.draft), null, 2);
                    setJsonEditorModal({ ...jsonEditorModal, draft: pretty, error: null });
                  } catch (err) {
                    setJsonEditorModal({
                      ...jsonEditorModal,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }}
              >
                美化 JSON
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  if (stageValidatedEdit(jsonEditorModal.rowIndex, jsonEditorModal.colIndex, '', true)) {
                    setJsonEditorModal(null);
                  }
                }}
              >
                设为 NULL
              </button>
              <button type="button" className="btn" onClick={() => setJsonEditorModal(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  try {
                    const compact = jsonEditorModal.draft.trim()
                      ? JSON.stringify(JSON.parse(jsonEditorModal.draft))
                      : '';
                    if (
                      stageValidatedEdit(
                        jsonEditorModal.rowIndex,
                        jsonEditorModal.colIndex,
                        compact,
                        false,
                      )
                    ) {
                      setJsonEditorModal(null);
                    }
                  } catch (err) {
                    setJsonEditorModal({
                      ...jsonEditorModal,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  }
                }}
              >
                暂存修改
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Foreign-Key Peek Modal (Rust MaskingPolicy enforced) */}
      {fkPeek && (
        <div className="rv-modal-backdrop" onClick={() => setFkPeek(null)}>
          <div className="rv-modal" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()}>
            <div className="rv-modal-header">
              <h3 className="mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <IconLink size={14} />
                <span>
                  FK Peek · {fkPeek.fk.toTable}.{fkPeek.fk.toColumn} ={' '}
                  {formatEnvelopeForGrid(fkPeek.lookupValue).text}
                </span>
              </h3>
              <button type="button" className="rv-icon-btn-xs" onClick={() => setFkPeek(null)}>
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ maxHeight: 380, overflow: 'auto' }}>
              {fkPeek.loading ? (
                <div className="rv-muted">正在通过 Rust 后端查询关联行（应用 MaskingPolicy）...</div>
              ) : fkPeek.error ? (
                <div className="rv-error-banner mono">{fkPeek.error}</div>
              ) : fkPeek.data && fkPeek.data.rows.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="rv-muted mono" style={{ fontSize: 11 }}>
                    命中 {fkPeek.data.totalMatched} 行 · {fkPeek.data.elapsedMs} ms · 所有 PII 字段已按 ForeignKeyPeek 策略脱敏
                  </div>
                  {fkPeek.data.rows.map((r, rIdx) => (
                    <div key={rIdx} className="rv-fk-peek-card">
                      {fkPeek.data!.columns.map((c, cIdx) => {
                        const fmt = formatEnvelopeForGrid(
                          r[cIdx] ?? { kind: 'null', nullable: true },
                        );
                        return (
                          <div key={c.name} className="rv-fk-peek-row mono">
                            <span className="rv-muted">{c.name}</span>
                            <span>{fmt.isNull ? 'NULL' : fmt.text}</span>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rv-muted">未在目标表 {fkPeek.fk.toTable} 中找到匹配记录。</div>
              )}
            </div>
            <div className="rv-modal-footer">
              <button type="button" className="btn" onClick={() => setFkPeek(null)}>
                关闭
              </button>
              {onFkJump && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    const { fk, lookupValue } = fkPeek;
                    setFkPeek(null);
                    onFkJump(fk.toTable, fk.toColumn, lookupValue);
                  }}
                >
                  <IconLink size={12} />
                  <span>跳转到 {fkPeek.fk.toTable}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Full BLOB On-Demand Viewer Modal */}
      {blobViewer && (
        <div className="rv-modal-backdrop" onClick={() => setBlobViewer(null)}>
          <div className="rv-modal" style={{ maxWidth: 620 }} onClick={(e) => e.stopPropagation()}>
            <div className="rv-modal-header">
              <h3 className="mono">BLOB 检查器 · {blobViewer.colName}</h3>
              <button type="button" className="rv-icon-btn-xs" onClick={() => setBlobViewer(null)}>
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {blobViewer.loading ? (
                <div className="rv-muted">正在从 Rust 按主键读取完整 BLOB...</div>
              ) : blobViewer.error ? (
                <div className="rv-error-banner mono">{blobViewer.error}</div>
              ) : blobViewer.data ? (
                <>
                  <div className="rv-muted mono" style={{ fontSize: 11.5, display: 'flex', justifyContent: 'space-between' }}>
                    <span>
                      大小 {blobViewer.data.byteLen.toLocaleString()} B · 已读取 {blobViewer.data.returnedBytes.toLocaleString()} B
                      {blobViewer.data.truncated ? ' (已按上限截断)' : ''}
                    </span>
                    <span>{blobViewer.data.mimeHint ?? 'application/octet-stream'}</span>
                  </div>
                  {blobViewer.note && (
                    <div className="rv-info-banner" style={{ fontSize: 11.5 }}>
                      {blobViewer.note}
                    </div>
                  )}
                  <div className="rv-segmented">
                    <button
                      type="button"
                      className={`rv-seg-btn ${blobViewer.mode === 'hex' ? 'is-active' : ''}`}
                      onClick={() => setBlobViewer({ ...blobViewer, mode: 'hex' })}
                    >
                      HEX
                    </button>
                    {blobViewer.data.utf8Preview != null && (
                      <button
                        type="button"
                        className={`rv-seg-btn ${blobViewer.mode === 'utf8' ? 'is-active' : ''}`}
                        onClick={() => setBlobViewer({ ...blobViewer, mode: 'utf8' })}
                      >
                        UTF-8 文本
                      </button>
                    )}
                    {blobViewer.data.mimeHint?.startsWith('image/') && !blobViewer.data.truncated && (
                      <button
                        type="button"
                        className={`rv-seg-btn ${blobViewer.mode === 'image' ? 'is-active' : ''}`}
                        onClick={() => setBlobViewer({ ...blobViewer, mode: 'image' })}
                      >
                        图片预览
                      </button>
                    )}
                  </div>
                  {blobViewer.mode === 'hex' ? (
                    <pre className="rv-explain-raw mono" style={{ maxHeight: 280 }}>
                      {blobViewer.data.hex.match(/.{1,32}/g)?.join('\n') ?? '(empty)'}
                    </pre>
                  ) : blobViewer.mode === 'utf8' ? (
                    <pre className="rv-explain-raw mono" style={{ maxHeight: 280 }}>
                      {blobViewer.data.utf8Preview}
                    </pre>
                  ) : (
                    <div style={{ padding: 12, textAlign: 'center', background: 'var(--bg-canvas)', borderRadius: 6 }}>
                      <img
                        alt={blobViewer.colName}
                        style={{ maxWidth: '100%', maxHeight: 260 }}
                        src={`data:${blobViewer.data.mimeHint};base64,${btoa(
                          (blobViewer.data.hex.match(/.{1,2}/g) ?? [])
                            .map((h) => String.fromCharCode(parseInt(h, 16)))
                            .join(''),
                        )}`}
                      />
                    </div>
                  )}
                </>
              ) : null}
            </div>
            <div className="rv-modal-footer">
              {blobViewer.data?.utf8Preview != null && (
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(blobViewer.data!.utf8Preview!)
                      .then(() => toast.success('已复制 UTF-8 文本'))
                  }
                >
                  <IconCopy size={12} />
                  <span>复制文本</span>
                </button>
              )}
              {blobViewer.data && (
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(`0x${blobViewer.data!.hex}`)
                      .then(() => toast.success('已复制 HEX'))
                  }
                >
                  <IconCopy size={12} />
                  <span>复制 HEX</span>
                </button>
              )}
              <button type="button" className="btn btn-primary" onClick={() => setBlobViewer(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      <ContextMenu menu={cellMenu} onClose={() => setCellMenu(null)} />
    </div>
  );
};
