import React, { useEffect, useMemo, useState } from 'react';
import { ContextMenu, type ContextMenuState } from '../components/ContextMenu';
import {
  IconColumns,
  IconDatabase,
  IconEdit,
  IconLayoutGrid,
  IconList,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTerminal,
  IconTransfer,
  IconTrash,
  IconX,
} from '../components/Icons';
import {
  NvIconFunction,
  NvIconSavedQuery,
  NvIconTable,
  NvIconView,
  NvMiniFunction,
  NvMiniIndex,
  NvMiniQuery,
  NvMiniTable,
  NvMiniTrigger,
  NvMiniView,
} from '../components/NavicatIcons';
import type {
  SavedQueryDto,
  SchemaObjectKindDto,
  SchemaSnapshotDto,
  SchemaTableDto,
} from '../ipc/query_v1';
import type { ConnectionState, ConnectionView } from '../store/connection';

export type ObjectsCategory =
  | 'tables'
  | 'views'
  | 'functions'
  | 'indexes'
  | 'triggers'
  | 'queries';

export type ObjectsViewMode = 'details' | 'list' | 'grid';

interface NormalizedObjectItem {
  id: string;
  category: ObjectsCategory;
  objectKind?: SchemaObjectKindDto;
  name: string;
  schema: string;
  typeLabel: string;
  detailPrimary: string;
  detailSecondary: string;
  rowCountText?: string;
  dataLengthText?: string;
  engineText?: string;
  updateTimeText?: string;
  commentText?: string;
  tableName?: string | null;
  isMaterialized?: boolean;
  tableDto?: SchemaTableDto;
  savedQuery?: SavedQueryDto;
}

function formatDataLength(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 10 || Number.isInteger(kb) ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export interface ObjectsBrowserPaneProps {
  activeConn: ConnectionView | null;
  connectionState: ConnectionState;
  readOnly?: boolean;
  activeSchema?: string | null;
  schemaSnapshot: SchemaSnapshotDto | null;
  savedQueries: SavedQueryDto[];
  category: ObjectsCategory;
  onChangeCategory: (next: ObjectsCategory) => void;
  selectedTableName: string | null;
  onSelectTable: (tableName: string | null) => void;
  onConnectConnection: () => void;
  onRefreshSchema: () => void;
  onOpenTableData: (tableName: string) => void;
  onDesignTable: (tableName: string) => void;
  onCreateTable: () => void;
  onCreateObject?: (category: Exclude<ObjectsCategory, 'tables' | 'queries'>) => void;
  onRequestDropTable: (table: SchemaTableDto) => void;
  onOpenObjectInspector: (opts: {
    kind: SchemaObjectKindDto;
    schema?: string | null;
    name: string;
    tableName?: string | null;
  }) => void;
  onRequestDropObject: (opts: {
    kind: SchemaObjectKindDto;
    schema?: string | null;
    name: string;
    tableName?: string | null;
    isMaterialized?: boolean;
  }) => void;
  onNewQuery: (sqlText?: string, title?: string) => void;
  onOpenSavedQuery: (q: SavedQueryDto) => void;
  onDeleteSavedQuery: (q: SavedQueryDto) => void;
  onOpenTransferModal: () => void;
}

const CATEGORY_LABELS: Record<ObjectsCategory, string> = {
  tables: '表',
  views: '视图',
  functions: '函数',
  indexes: '索引',
  triggers: '触发器',
  queries: '查询',
};

export const ObjectsBrowserPane: React.FC<ObjectsBrowserPaneProps> = ({
  activeConn,
  connectionState,
  readOnly = false,
  activeSchema = null,
  schemaSnapshot,
  savedQueries,
  category,
  selectedTableName,
  onSelectTable,
  onConnectConnection,
  onRefreshSchema,
  onOpenTableData,
  onDesignTable,
  onCreateTable,
  onCreateObject,
  onRequestDropTable,
  onOpenObjectInspector,
  onRequestDropObject,
  onNewQuery,
  onOpenSavedQuery,
  onDeleteSavedQuery,
  onOpenTransferModal,
}) => {
  const [viewMode, setViewMode] = useState<ObjectsViewMode>('details');
  const [filterText, setFilterText] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(
    selectedTableName ? `table:${activeSchema ?? 'main'}:${selectedTableName}` : null,
  );
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  useEffect(() => {
    if (category === 'tables' && selectedTableName) {
      const schemaKey =
        activeSchema ||
        (activeConn?.engine === 'sqlite'
          ? 'main'
          : activeConn?.database || activeConn?.defaultSchema) ||
        'main';
      setSelectedId(`table:${schemaKey}:${selectedTableName}`);
    } else if (!selectedTableName) {
      setSelectedId(null);
    }
  }, [activeConn?.database, activeConn?.defaultSchema, activeConn?.engine, activeSchema, category, selectedTableName]);

  const connSavedQueries = useMemo(() => {
    if (!activeConn) return savedQueries;
    return savedQueries.filter((q) => !q.connId || q.connId === activeConn.id);
  }, [activeConn, savedQueries]);

  const effectiveSchema = useMemo(() => {
    const raw = (
      activeSchema ||
      (activeConn?.engine === 'sqlite'
        ? 'main'
        : activeConn?.database || activeConn?.defaultSchema) ||
      ''
    ).trim();
    if (!raw || !schemaSnapshot) return null;
    const lower = raw.toLowerCase();
    const knownSchemas = new Set<string>();
    for (const s of schemaSnapshot.schemas ?? []) knownSchemas.add(s.toLowerCase());
    for (const t of schemaSnapshot.tables ?? []) if (t.schema) knownSchemas.add(t.schema.toLowerCase());
    for (const v of schemaSnapshot.views ?? []) if (v.schema) knownSchemas.add(v.schema.toLowerCase());
    for (const r of schemaSnapshot.routines ?? []) if (r.schema) knownSchemas.add(r.schema.toLowerCase());
    return knownSchemas.has(lower) ? raw : null;
  }, [activeConn?.database, activeConn?.defaultSchema, activeSchema, schemaSnapshot]);

  const matchesActiveSchema = (itemSchema?: string | null): boolean => {
    if (!effectiveSchema) return true;
    const normalized = (itemSchema || '').trim();
    if (!normalized) return true;
    return normalized.toLowerCase() === effectiveSchema.toLowerCase();
  };

  const items = useMemo<NormalizedObjectItem[]>(() => {
    const q = filterText.trim().toLowerCase();
    let list: NormalizedObjectItem[] = [];

    if (category === 'tables') {
      list = (schemaSnapshot?.tables ?? [])
        .filter((t) => matchesActiveSchema(t.schema))
        .map((t) => {
          const pkCount = t.columns.filter((c) => c.isPrimaryKey).length;
          const fkCount = t.foreignKeys?.length ?? 0;
          const parts = [`${t.columns.length} 列`];
          if (pkCount > 0) parts.push(`${pkCount} PK`);
          if (fkCount > 0) parts.push(`${fkCount} FK`);
          return {
            id: `table:${t.schema ?? 'main'}:${t.name}`,
            category: 'tables',
            objectKind: 'table',
            name: t.name,
            schema: t.schema || effectiveSchema || activeConn?.defaultSchema || 'main',
            typeLabel: '表',
            detailPrimary: parts.join(' · '),
            detailSecondary:
              t.rowCountEstimate != null ? t.rowCountEstimate.toLocaleString() : '',
            rowCountText:
              t.rowCountEstimate != null ? t.rowCountEstimate.toLocaleString() : '',
            dataLengthText: formatDataLength(t.dataLengthBytes),
            engineText: t.engine || (activeConn?.engine === 'sqlite' ? 'SQLite' : ''),
            updateTimeText: t.updateTime || '',
            commentText: t.comment || '',
            tableDto: t,
          };
        });
    } else if (category === 'views') {
      list = (schemaSnapshot?.views ?? [])
        .filter((v) => matchesActiveSchema(v.schema))
        .map((v) => ({
          id: `view:${v.schema ?? 'main'}:${v.name}`,
          category: 'views',
          objectKind: 'view',
          name: v.name,
          schema: v.schema || effectiveSchema || activeConn?.defaultSchema || 'main',
          typeLabel: v.isMaterialized ? '物化视图' : '视图',
          detailPrimary: `${v.columns.length} 列`,
          detailSecondary: v.isMaterialized ? 'MATERIALIZED' : 'VIEW',
          isMaterialized: v.isMaterialized,
        }));
    } else if (category === 'functions') {
      list = (schemaSnapshot?.routines ?? [])
        .filter((r) => matchesActiveSchema(r.schema))
        .map((r) => ({
          id: `routine:${r.schema ?? 'main'}:${r.kind}:${r.name}`,
          category: 'functions',
          objectKind: r.kind,
          name: r.name,
          schema: r.schema || effectiveSchema || activeConn?.defaultSchema || 'main',
          typeLabel: r.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION',
          detailPrimary: r.arguments ? `(${r.arguments})` : '()',
          detailSecondary: r.returnType || r.language || '—',
        }));
    } else if (category === 'indexes') {
      list = (schemaSnapshot?.indexes ?? [])
        .filter((idx) => matchesActiveSchema(idx.schema))
        .map((idx) => ({
          id: `index:${idx.schema ?? 'main'}:${idx.tableName}:${idx.name}`,
          category: 'indexes',
          objectKind: 'index',
          name: idx.name,
          schema: idx.schema || effectiveSchema || activeConn?.defaultSchema || 'main',
          typeLabel: idx.isPrimary ? '主键索引' : idx.unique ? '唯一索引' : '普通索引',
          detailPrimary: idx.columns.join(', ') || '—',
          detailSecondary: idx.tableName,
          tableName: idx.tableName,
        }));
    } else if (category === 'triggers') {
      list = (schemaSnapshot?.triggers ?? [])
        .filter((trg) => matchesActiveSchema(trg.schema))
        .map((trg) => ({
          id: `trigger:${trg.schema ?? 'main'}:${trg.tableName}:${trg.name}`,
          category: 'triggers',
          objectKind: 'trigger',
          name: trg.name,
          schema: trg.schema || effectiveSchema || activeConn?.defaultSchema || 'main',
          typeLabel: '触发器',
          detailPrimary: [trg.timing, trg.events.join('/')].filter(Boolean).join(' ') || '—',
          detailSecondary: trg.tableName,
          tableName: trg.tableName,
        }));
    } else {
      list = connSavedQueries.map((sq) => ({
        id: `query:${sq.id}`,
        category: 'queries',
        name: sq.title,
        schema: sq.folder || '默认目录',
        typeLabel: sq.pinned ? '置顶查询' : 'SQL 查询',
        detailPrimary: sq.sqlText.replace(/\s+/g, ' ').trim().slice(0, 72),
        detailSecondary: sq.updatedAt ? sq.updatedAt.slice(0, 16).replace('T', ' ') : '—',
        savedQuery: sq,
      }));
    }

    if (!q) return list;
    return list.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.schema.toLowerCase().includes(q) ||
        item.detailPrimary.toLowerCase().includes(q) ||
        item.detailSecondary.toLowerCase().includes(q) ||
        (item.engineText?.toLowerCase().includes(q) ?? false) ||
        (item.commentText?.toLowerCase().includes(q) ?? false),
    );
  }, [activeConn?.defaultSchema, category, connSavedQueries, effectiveSchema, filterText, schemaSnapshot]);

  const selectedItem = useMemo(
    () => items.find((it) => it.id === selectedId) ?? null,
    [items, selectedId],
  );

  const handleSelectItem = (item: NormalizedObjectItem) => {
    setSelectedId(item.id);
    if (item.category === 'tables') {
      onSelectTable(item.name);
    } else if (item.tableName) {
      onSelectTable(item.tableName);
    } else {
      onSelectTable(null);
    }
  };

  const handleOpenItem = (item: NormalizedObjectItem) => {
    if (item.category === 'tables') {
      onOpenTableData(item.name);
      return;
    }
    if (item.category === 'queries' && item.savedQuery) {
      onOpenSavedQuery(item.savedQuery);
      return;
    }
    if (item.objectKind) {
      onOpenObjectInspector({
        kind: item.objectKind,
        schema: item.schema,
        name: item.name,
        tableName: item.tableName,
      });
    }
  };

  const handleDeleteItem = (item: NormalizedObjectItem) => {
    if (item.category === 'tables' && item.tableDto) {
      onRequestDropTable(item.tableDto);
      return;
    }
    if (item.category === 'queries' && item.savedQuery) {
      onDeleteSavedQuery(item.savedQuery);
      return;
    }
    if (item.objectKind) {
      onRequestDropObject({
        kind: item.objectKind,
        schema: item.schema,
        name: item.name,
        tableName: item.tableName,
        isMaterialized: item.isMaterialized,
      });
    }
  };

  const renderCategoryIcon = (cat: ObjectsCategory, size = 15) => {
    if (size >= 22) {
      switch (cat) {
        case 'tables':
          return <NvIconTable size={size} />;
        case 'views':
          return <NvIconView size={size} />;
        case 'functions':
          return <NvIconFunction size={size} />;
        case 'indexes':
          return <NvMiniIndex size={size} />;
        case 'triggers':
          return <NvMiniTrigger size={size} />;
        case 'queries':
          return <NvIconSavedQuery size={size} />;
      }
    }
    switch (cat) {
      case 'tables':
        return <NvMiniTable size={size} />;
      case 'views':
        return <NvMiniView size={size} />;
      case 'functions':
        return <NvMiniFunction size={size} />;
      case 'indexes':
        return <NvMiniIndex size={size} />;
      case 'triggers':
        return <NvMiniTrigger size={size} />;
      case 'queries':
        return <NvMiniQuery size={size} />;
    }
  };

  const openContextMenuForItem = (e: React.MouseEvent, item: NormalizedObjectItem) => {
    e.preventDefault();
    e.stopPropagation();
    handleSelectItem(item);
    const menuItems =
      item.category === 'tables'
        ? [
            {
              id: 'obj-open-table',
              label: '打开表',
              onSelect: () => onOpenTableData(item.name),
            },
            {
              id: 'obj-design-table',
              label: '设计表',
              onSelect: () => onDesignTable(item.name),
            },
            {
              id: 'obj-select-sql',
              label: '新建 SELECT 查询',
              onSelect: () =>
                onNewQuery(`SELECT *\nFROM ${item.name}\nLIMIT 100;`, `查询 · ${item.name}`),
            },
            { id: 'sep-1', label: '', separator: true },
            {
              id: 'obj-new-table',
              label: '新建表',
              onSelect: onCreateTable,
            },
            {
              id: 'obj-drop-table',
              label: '删除表...',
              danger: true,
              onSelect: () => handleDeleteItem(item),
            },
          ]
        : item.category === 'queries' && item.savedQuery
          ? [
              {
                id: 'obj-open-query',
                label: '在 SQL 控制台打开',
                onSelect: () => onOpenSavedQuery(item.savedQuery!),
              },
              { id: 'sep-q', label: '', separator: true },
              {
                id: 'obj-del-query',
                label: '删除保存的查询',
                danger: true,
                onSelect: () => onDeleteSavedQuery(item.savedQuery!),
              },
            ]
          : [
              {
                id: 'obj-inspect',
                label: '查看定义 / DDL',
                onSelect: () => handleOpenItem(item),
              },
              ...(item.category === 'views'
                ? [
                    {
                      id: 'obj-view-data',
                      label: '打开视图数据',
                      onSelect: () => onOpenTableData(item.name),
                    },
                  ]
                : []),
              { id: 'sep-o', label: '', separator: true },
              {
                id: 'obj-drop',
                label: '删除对象...',
                danger: true,
                onSelect: () => handleDeleteItem(item),
              },
            ];

    setCtxMenu({ x: e.clientX, y: e.clientY, items: menuItems });
  };

  const isDisconnected = category !== 'queries' && (!activeConn || connectionState !== 'ready');
  const isTransferDisabled = !activeConn || connectionState !== 'ready';
  const isReadOnlyCategory = Boolean(readOnly && category !== 'queries');
  const isSqliteTables = category === 'tables' && activeConn?.engine === 'sqlite';
  const catLabel = CATEGORY_LABELS[category];
  const createActionLabel =
    category === 'tables'
      ? '新建表'
      : category === 'queries'
        ? '新建查询'
        : `新建${catLabel}`;
  const handleCreateCategoryObject = () => {
    if (isReadOnlyCategory) return;
    if (category === 'tables') {
      onCreateTable();
      return;
    }
    if (category === 'queries') {
      onNewQuery();
      return;
    }
    if (onCreateObject) {
      onCreateObject(category);
      return;
    }
    onNewQuery();
  };

  const handleBodyKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isDisconnected || items.length === 0) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    const currentIdx = selectedId ? items.findIndex((it) => it.id === selectedId) : -1;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIdx = currentIdx < items.length - 1 ? currentIdx + 1 : 0;
      const target = items[nextIdx];
      if (target) handleSelectItem(target);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIdx = currentIdx > 0 ? currentIdx - 1 : items.length - 1;
      const target = items[prevIdx];
      if (target) handleSelectItem(target);
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      if (items[0]) handleSelectItem(items[0]);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      const last = items[items.length - 1];
      if (last) handleSelectItem(last);
      return;
    }
    if (e.key === 'Enter' && selectedItem) {
      e.preventDefault();
      handleOpenItem(selectedItem);
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && selectedItem && !isReadOnlyCategory) {
      e.preventDefault();
      handleDeleteItem(selectedItem);
      return;
    }
    if (e.key === 'Escape') {
      if (filterText) {
        setFilterText('');
      } else {
        setSelectedId(null);
        onSelectTable(null);
      }
    }
  };

  return (
    <section className="rv-objects-pane" aria-label="对象浏览器">
      {/* Single-Row Pure-White Navicat 17 Object Action Bar */}
      <div className="rv-objects-toolbar">
        <div className="rv-objects-tb-group">
          <button
            type="button"
            className="rv-objects-act-btn"
            disabled={isDisconnected || !selectedItem}
            onClick={() => selectedItem && handleOpenItem(selectedItem)}
            title={
              category === 'tables'
                ? '打开选中表数据'
                : category === 'queries'
                  ? '打开选中查询'
                  : '查看选中对象定义'
            }
          >
            <IconPlay size={12} />
            <span>
              {category === 'tables'
                ? '打开表'
                : category === 'queries'
                  ? '打开查询'
                  : `打开${catLabel}`}
            </span>
          </button>

          {category === 'tables' && (
            <button
              type="button"
              className="rv-objects-act-btn"
              disabled={isDisconnected || !selectedItem}
              onClick={() => selectedItem && onDesignTable(selectedItem.name)}
              title="设计表结构 (列 / 索引 / 外键)"
            >
              <IconEdit size={12} />
              <span>设计表</span>
            </button>
          )}

          <button
            type="button"
            className="rv-objects-act-btn"
            disabled={(category !== 'queries' && isDisconnected) || isReadOnlyCategory}
            onClick={handleCreateCategoryObject}
            title={
              isReadOnlyCategory
                ? '当前连接处于只读模式'
                : category === 'queries'
                  ? '新建 SQL 查询 (Ctrl+T)'
                  : `在当前数据库${createActionLabel}`
            }
          >
            <IconPlus size={12} />
            <span>{createActionLabel}</span>
          </button>

          <button
            type="button"
            className="rv-objects-act-btn is-danger is-compact-label"
            disabled={isDisconnected || !selectedItem || isReadOnlyCategory}
            onClick={() => selectedItem && handleDeleteItem(selectedItem)}
            title={isReadOnlyCategory ? '当前连接处于只读模式' : '删除选中的对象 (Delete)'}
            aria-label="删除选中的对象"
          >
            <IconTrash size={12} />
            <span>删除{category === 'tables' ? '表' : ''}</span>
          </button>

          <button
            type="button"
            className="rv-objects-act-btn is-compact-label"
            disabled={isTransferDisabled}
            onClick={onOpenTransferModal}
            title="导入 / 导出向导 (CSV / JSON / SQL)"
            aria-label="导入导出向导"
          >
            <IconTransfer size={12} />
            <span>导入/导出</span>
          </button>

          <button
            type="button"
            className="rv-objects-act-btn is-compact-label"
            disabled={isDisconnected}
            onClick={onRefreshSchema}
            title="刷新当前连接对象列表"
            aria-label="刷新对象列表"
          >
            <IconRefresh size={12} />
            <span>刷新</span>
          </button>
        </div>

        <div className="rv-objects-tb-group">
          {isReadOnlyCategory && !isDisconnected && (
            <span
              className="rv-grid-readonly-chip"
              title="当前连接处于只读模式，新建与删除对象操作已禁用"
            >
              只读
            </span>
          )}
          <div className={`rv-objects-search ${isDisconnected ? 'is-disabled' : ''}`}>
            <IconSearch size={12} />
            <input
              type="text"
              placeholder="筛选..."
              aria-label="筛选对象"
              disabled={isDisconnected}
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
            {filterText && !isDisconnected && (
              <button
                type="button"
                className="rv-icon-btn-xs"
                aria-label="清除筛选"
                onClick={() => setFilterText('')}
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Main Content Area */}
      <div
        className="rv-objects-body"
        tabIndex={0}
        onKeyDown={handleBodyKeyDown}
        onClick={() => {
          setSelectedId(null);
          onSelectTable(null);
        }}
      >
        {isDisconnected ? (
          <div className="rv-objects-empty">
            <IconDatabase size={28} />
            <div className="rv-objects-empty-title">
              {!activeConn
                ? '尚未选择活动连接'
                : connectionState === 'connecting'
                  ? `正在连接「${activeConn.name}」...`
                  : `连接「${activeConn.name}」尚未打开`}
            </div>
            {!activeConn ? (
              <div className="rv-objects-empty-hint">
                请在左侧连接列表中选择或双击一个连接以浏览数据库对象
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={connectionState === 'connecting'}
                onClick={(e) => {
                  e.stopPropagation();
                  onConnectConnection();
                }}
              >
                <IconPlay size={12} />
                <span>{connectionState === 'connecting' ? '连接中...' : '打开连接'}</span>
              </button>
            )}
          </div>
        ) : items.length === 0 ? (
          <div className="rv-objects-empty">
            {renderCategoryIcon(category, 26)}
            <div className="rv-objects-empty-title">
              {filterText.trim() ? '无匹配的数据库对象' : `当前没有${catLabel}`}
            </div>
            <div className="rv-objects-tb-group" style={{ marginTop: 4 }}>
              {category === 'tables' && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCreateTable();
                  }}
                >
                  <IconPlus size={12} />
                  <span>新建表</span>
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onNewQuery();
                }}
              >
                <IconTerminal size={12} />
                <span>新建查询</span>
              </button>
            </div>
          </div>
        ) : viewMode === 'details' ? (
          category === 'tables' ? (
            isSqliteTables ? (
              <table className="rv-objects-table">
                <thead>
                  <tr>
                    <th style={{ width: '34%' }}>名称</th>
                    <th className="is-num" style={{ width: '14%' }}>行</th>
                    <th style={{ width: '36%' }}>结构摘要</th>
                    <th style={{ width: '16%' }}>引擎</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const isSelected = selectedId === item.id;
                    return (
                      <tr
                        key={item.id}
                        className={isSelected ? 'is-selected' : ''}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSelectItem(item);
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          handleOpenItem(item);
                        }}
                        onContextMenu={(e) => openContextMenuForItem(e, item)}
                      >
                        <td>
                          <div className="rv-objects-name-cell">
                            {renderCategoryIcon(item.category, 15)}
                            <span className="rv-truncate" title={item.name}>
                              {item.name}
                            </span>
                          </div>
                        </td>
                        <td className="is-num">{item.rowCountText}</td>
                        <td className="rv-muted" title={item.detailPrimary}>
                          {item.detailPrimary}
                        </td>
                        <td className="rv-muted">{item.engineText}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <table className="rv-objects-table">
                <thead>
                  <tr>
                    <th style={{ width: '24%' }}>名称</th>
                    <th className="is-num" style={{ width: '9%' }}>行</th>
                    <th className="is-num" style={{ width: '12%' }}>数据长度</th>
                    <th style={{ width: '11%' }}>引擎</th>
                    <th style={{ width: '19%' }}>修改日期</th>
                    <th style={{ width: '25%' }}>注释</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const isSelected = selectedId === item.id;
                    return (
                      <tr
                        key={item.id}
                        className={isSelected ? 'is-selected' : ''}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSelectItem(item);
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          handleOpenItem(item);
                        }}
                        onContextMenu={(e) => openContextMenuForItem(e, item)}
                      >
                        <td>
                          <div className="rv-objects-name-cell">
                            {renderCategoryIcon(item.category, 15)}
                            <span className="rv-truncate" title={item.name}>
                              {item.name}
                            </span>
                          </div>
                        </td>
                        <td className="is-num">{item.rowCountText}</td>
                        <td className="is-num">{item.dataLengthText}</td>
                        <td>{item.engineText}</td>
                        <td className="rv-muted">{item.updateTimeText}</td>
                        <td title={item.commentText || undefined}>{item.commentText}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )
          ) : (
            <table className="rv-objects-table">
              <thead>
                <tr>
                  <th style={{ width: '36%' }}>名称</th>
                  <th style={{ width: '16%' }}>
                    {category === 'indexes' || category === 'triggers'
                      ? '所属表'
                      : category === 'queries'
                        ? '更新时间'
                        : '类型'}
                  </th>
                  <th style={{ width: '32%' }}>
                    {category === 'queries' ? 'SQL 预览' : '结构摘要'}
                  </th>
                  {!effectiveSchema && <th style={{ width: '16%' }}>数据库</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const isSelected = selectedId === item.id;
                  return (
                    <tr
                      key={item.id}
                      className={isSelected ? 'is-selected' : ''}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectItem(item);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        handleOpenItem(item);
                      }}
                      onContextMenu={(e) => openContextMenuForItem(e, item)}
                    >
                      <td>
                        <div className="rv-objects-name-cell">
                          {renderCategoryIcon(item.category, 15)}
                          <span className="rv-truncate" title={item.name}>
                            {item.name}
                          </span>
                        </div>
                      </td>
                      <td className="rv-muted">
                        {category === 'indexes' ||
                        category === 'triggers' ||
                        category === 'queries'
                          ? item.detailSecondary
                          : item.typeLabel}
                      </td>
                      <td className="rv-muted" title={item.detailPrimary}>
                        {item.detailPrimary}
                      </td>
                      {!effectiveSchema && <td className="rv-muted">{item.schema}</td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )
        ) : viewMode === 'list' ? (
          <div className="rv-objects-list-grid">
            {items.map((item) => {
              const isSelected = selectedId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`rv-objects-list-item ${isSelected ? 'is-selected' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectItem(item);
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    handleOpenItem(item);
                  }}
                  onContextMenu={(e) => openContextMenuForItem(e, item)}
                >
                  <span className="rv-objects-name-cell">
                    {renderCategoryIcon(item.category, 15)}
                    <span className="rv-truncate">{item.name}</span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="rv-objects-tile-grid">
            {items.map((item) => {
              const isSelected = selectedId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`rv-objects-tile ${isSelected ? 'is-selected' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleSelectItem(item);
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    handleOpenItem(item);
                  }}
                  onContextMenu={(e) => openContextMenuForItem(e, item)}
                >
                  <span className="rv-objects-tile-icon">
                    {renderCategoryIcon(item.category, 32)}
                  </span>
                  <span className="rv-objects-tile-name" title={item.name}>
                    {item.name}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Navicat Bottom Strip: Quiet Count Left + Flat 3-Icon View Switcher Right */}
      <div className="rv-objects-footer">
        <span>
          {items.length} {catLabel}
          {effectiveSchema ? ` · ${effectiveSchema}` : ''}
        </span>
        <div className="rv-objects-view-switch" role="group" aria-label="对象视图模式">
          <button
            type="button"
            className={`rv-objects-view-btn ${viewMode === 'grid' ? 'is-active' : ''}`}
            disabled={isDisconnected}
            onClick={() => setViewMode('grid')}
            title="图标视图"
            aria-label="图标视图"
            aria-pressed={viewMode === 'grid'}
          >
            <IconLayoutGrid size={12} />
          </button>
          <button
            type="button"
            className={`rv-objects-view-btn ${viewMode === 'list' ? 'is-active' : ''}`}
            disabled={isDisconnected}
            onClick={() => setViewMode('list')}
            title="列表视图"
            aria-label="列表视图"
            aria-pressed={viewMode === 'list'}
          >
            <IconList size={12} />
          </button>
          <button
            type="button"
            className={`rv-objects-view-btn ${viewMode === 'details' ? 'is-active' : ''}`}
            disabled={isDisconnected}
            onClick={() => setViewMode('details')}
            title="详细信息视图"
            aria-label="详细信息视图"
            aria-pressed={viewMode === 'details'}
          >
            <IconColumns size={12} />
          </button>
        </div>
      </div>

      <ContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </section>
  );
};
