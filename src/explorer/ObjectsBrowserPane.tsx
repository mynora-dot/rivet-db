import React, { useMemo, useState } from 'react';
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
  tableName?: string | null;
  isMaterialized?: boolean;
  tableDto?: SchemaTableDto;
  savedQuery?: SavedQueryDto;
}

export interface ObjectsBrowserPaneProps {
  activeConn: ConnectionView | null;
  connectionState: ConnectionState;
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

export const ObjectsBrowserPane: React.FC<ObjectsBrowserPaneProps> = ({
  activeConn,
  connectionState,
  schemaSnapshot,
  savedQueries,
  category,
  onChangeCategory,
  selectedTableName,
  onSelectTable,
  onConnectConnection,
  onRefreshSchema,
  onOpenTableData,
  onDesignTable,
  onCreateTable,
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
    selectedTableName ? `table:${selectedTableName}` : null,
  );
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  const connSavedQueries = useMemo(() => {
    if (!activeConn) return savedQueries;
    return savedQueries.filter((q) => !q.connId || q.connId === activeConn.id);
  }, [activeConn, savedQueries]);

  const counts = useMemo(
    () => ({
      tables: schemaSnapshot?.tables.length ?? 0,
      views: schemaSnapshot?.views?.length ?? 0,
      functions: schemaSnapshot?.routines?.length ?? 0,
      indexes: schemaSnapshot?.indexes?.length ?? 0,
      triggers: schemaSnapshot?.triggers?.length ?? 0,
      queries: connSavedQueries.length,
    }),
    [connSavedQueries.length, schemaSnapshot],
  );

  const items = useMemo<NormalizedObjectItem[]>(() => {
    const q = filterText.trim().toLowerCase();
    let list: NormalizedObjectItem[] = [];

    if (category === 'tables') {
      list = (schemaSnapshot?.tables ?? []).map((t) => {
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
          schema: t.schema || activeConn?.defaultSchema || 'main',
          typeLabel: '表',
          detailPrimary: parts.join(' · '),
          detailSecondary:
            t.rowCountEstimate != null ? `${t.rowCountEstimate.toLocaleString()} 行` : '—',
          tableDto: t,
        };
      });
    } else if (category === 'views') {
      list = (schemaSnapshot?.views ?? []).map((v) => ({
        id: `view:${v.schema ?? 'main'}:${v.name}`,
        category: 'views',
        objectKind: 'view',
        name: v.name,
        schema: v.schema || activeConn?.defaultSchema || 'main',
        typeLabel: v.isMaterialized ? '物化视图' : '视图',
        detailPrimary: `${v.columns.length} 列`,
        detailSecondary: v.isMaterialized ? 'MATERIALIZED' : 'VIEW',
        isMaterialized: v.isMaterialized,
      }));
    } else if (category === 'functions') {
      list = (schemaSnapshot?.routines ?? []).map((r) => ({
        id: `routine:${r.schema ?? 'main'}:${r.kind}:${r.name}`,
        category: 'functions',
        objectKind: r.kind,
        name: r.name,
        schema: r.schema || activeConn?.defaultSchema || 'main',
        typeLabel: r.kind === 'procedure' ? '存储过程' : '函数',
        detailPrimary: r.arguments ? `(${r.arguments})` : '()',
        detailSecondary: r.returnType || r.language || '—',
      }));
    } else if (category === 'indexes') {
      list = (schemaSnapshot?.indexes ?? []).map((idx) => ({
        id: `index:${idx.schema ?? 'main'}:${idx.tableName}:${idx.name}`,
        category: 'indexes',
        objectKind: 'index',
        name: idx.name,
        schema: idx.schema || activeConn?.defaultSchema || 'main',
        typeLabel: idx.isPrimary ? '主键索引' : idx.unique ? '唯一索引' : '普通索引',
        detailPrimary: idx.columns.join(', ') || '—',
        detailSecondary: idx.tableName,
        tableName: idx.tableName,
      }));
    } else if (category === 'triggers') {
      list = (schemaSnapshot?.triggers ?? []).map((trg) => ({
        id: `trigger:${trg.schema ?? 'main'}:${trg.tableName}:${trg.name}`,
        category: 'triggers',
        objectKind: 'trigger',
        name: trg.name,
        schema: trg.schema || activeConn?.defaultSchema || 'main',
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
        item.detailSecondary.toLowerCase().includes(q),
    );
  }, [activeConn?.defaultSchema, category, connSavedQueries, filterText, schemaSnapshot]);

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

  const categoryDefs: Array<{ key: ObjectsCategory; label: string; count: number }> = [
    { key: 'tables', label: '表', count: counts.tables },
    { key: 'views', label: '视图', count: counts.views },
    { key: 'functions', label: '函数', count: counts.functions },
    { key: 'indexes', label: '索引', count: counts.indexes },
    { key: 'triggers', label: '触发器', count: counts.triggers },
    { key: 'queries', label: '查询', count: counts.queries },
  ];

  const isDisconnected = category !== 'queries' && connectionState !== 'ready';

  return (
    <section className="rv-objects-pane" aria-label="对象浏览器">
      {/* Navicat 17 Object Action Bar */}
      <div className="rv-objects-toolbar">
        <div className="rv-objects-tb-group">
          <button
            type="button"
            className="rv-objects-act-btn is-primary"
            disabled={!selectedItem}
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
                  : '打开对象'}
            </span>
          </button>

          {category === 'tables' && (
            <button
              type="button"
              className="rv-objects-act-btn"
              disabled={!selectedItem}
              onClick={() => selectedItem && onDesignTable(selectedItem.name)}
              title="设计表结构 (列 / 索引 / 外键)"
            >
              <IconEdit size={12} />
              <span>设计表</span>
            </button>
          )}

          {category === 'queries' ? (
            <button
              type="button"
              className="rv-objects-act-btn"
              onClick={() => onNewQuery()}
              title="新建 SQL 查询 (Ctrl+T)"
            >
              <IconPlus size={13} />
              <span>新建查询</span>
            </button>
          ) : (
            <button
              type="button"
              className="rv-objects-act-btn"
              disabled={connectionState !== 'ready'}
              onClick={onCreateTable}
              title="在当前数据库新建表"
            >
              <IconPlus size={13} />
              <span>新建表</span>
            </button>
          )}

          <button
            type="button"
            className="rv-objects-act-btn is-danger is-compact-label"
            disabled={!selectedItem}
            onClick={() => selectedItem && handleDeleteItem(selectedItem)}
            title="删除选中的对象"
            aria-label="删除选中的对象"
          >
            <IconTrash size={12} />
            <span>删除</span>
          </button>

          <span className="rv-nv-sep-sm" aria-hidden="true" />

          <button
            type="button"
            className="rv-objects-act-btn is-compact-label"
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
            disabled={connectionState !== 'ready'}
            onClick={onRefreshSchema}
            title="刷新当前连接对象列表"
            aria-label="刷新对象列表"
          >
            <IconRefresh size={12} />
            <span>刷新</span>
          </button>
        </div>

        <div className="rv-objects-tb-group">
          <div className="rv-objects-search">
            <IconSearch size={12} />
            <input
              type="text"
              placeholder="筛选对象..."
              aria-label="筛选对象"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
            {filterText && (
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

          <div className="rv-objects-view-switch" role="group" aria-label="对象视图模式">
            <button
              type="button"
              className={`rv-objects-view-btn ${viewMode === 'details' ? 'is-active' : ''}`}
              onClick={() => setViewMode('details')}
              title="详细信息视图"
              aria-label="详细信息视图"
              aria-pressed={viewMode === 'details'}
            >
              <IconColumns size={12} />
            </button>
            <button
              type="button"
              className={`rv-objects-view-btn ${viewMode === 'list' ? 'is-active' : ''}`}
              onClick={() => setViewMode('list')}
              title="紧凑列表视图"
              aria-label="紧凑列表视图"
              aria-pressed={viewMode === 'list'}
            >
              <IconList size={12} />
            </button>
            <button
              type="button"
              className={`rv-objects-view-btn ${viewMode === 'grid' ? 'is-active' : ''}`}
              onClick={() => setViewMode('grid')}
              title="大图标视图"
              aria-label="大图标视图"
              aria-pressed={viewMode === 'grid'}
            >
              <IconLayoutGrid size={12} />
            </button>
          </div>
        </div>
      </div>

      {/* Category Switcher Strip */}
      <div className="rv-objects-catbar">
        <div className="rv-objects-cats" role="tablist" aria-label="数据库对象分类">
          {categoryDefs.map((cat) => (
            <button
              key={cat.key}
              type="button"
              role="tab"
              aria-selected={category === cat.key}
              className={`rv-objects-cat-pill ${category === cat.key ? 'is-active' : ''}`}
              onClick={() => {
                onChangeCategory(cat.key);
                setSelectedId(null);
              }}
            >
              {renderCategoryIcon(cat.key, 12)}
              <span>{cat.label}</span>
              <span className="rv-objects-cat-count mono">{cat.count}</span>
            </button>
          ))}
        </div>

        {activeConn && (
          <div className="rv-objects-scope-meta mono">
            <IconDatabase size={12} />
            <span>{activeConn.name}</span>
            {activeConn.database && (
              <>
                <span>/</span>
                <span>{activeConn.database}</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Main Content Area */}
      <div className="rv-objects-body" onClick={() => setSelectedId(null)}>
        {isDisconnected ? (
          <div className="rv-objects-empty">
            <IconDatabase size={28} />
            <div className="rv-objects-empty-title">
              {connectionState === 'connecting'
                ? `正在连接「${activeConn?.name ?? ''}」...`
                : `连接「${activeConn?.name ?? '未选择'}」尚未打开`}
            </div>
            <div className="rv-objects-empty-desc">
              打开连接后即可浏览数据表、视图、索引、触发器与函数，并在右侧实时查看结构摘要。
            </div>
            {activeConn && (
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
              {filterText.trim() ? '无匹配的数据库对象' : `当前没有${categoryDefs.find((c) => c.key === category)?.label ?? '对象'}`}
            </div>
            <div className="rv-objects-empty-desc">
              {filterText.trim()
                ? '尝试更换筛选关键词或切换到其他对象分类。'
                : category === 'tables'
                  ? '你可以直接新建数据表，或打开 SQL 控制台执行建表语句。'
                  : category === 'queries'
                    ? '在 SQL 控制台按 Ctrl+S 保存常用查询，即可在此统一管理。'
                    : '刷新元数据或在 SQL 控制台创建该类对象后将自动显示。'}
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
                <span>新建 SQL 查询</span>
              </button>
            </div>
          </div>
        ) : viewMode === 'details' ? (
          <table className="rv-objects-table">
            <thead>
              <tr>
                <th style={{ width: '32%' }}>名称</th>
                <th style={{ width: '12%' }}>类型</th>
                <th style={{ width: '13%' }}>Schema</th>
                <th style={{ width: '25%' }}>
                  {category === 'queries' ? 'SQL 预览' : '结构摘要'}
                </th>
                <th className="is-num" style={{ width: '18%' }}>
                  {category === 'tables'
                    ? '估计行数'
                    : category === 'indexes' || category === 'triggers'
                      ? '所属表'
                      : category === 'queries'
                        ? '更新时间'
                        : '详情'}
                </th>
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
                        {renderCategoryIcon(item.category, 14)}
                        <span className="rv-truncate mono" title={item.name}>
                          {item.name}
                        </span>
                      </div>
                    </td>
                    <td className="rv-muted">{item.typeLabel}</td>
                    <td className="mono rv-muted">{item.schema}</td>
                    <td className="mono rv-muted" title={item.detailPrimary}>
                      {item.detailPrimary}
                    </td>
                    <td className="is-num mono">
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <span className="rv-muted">{item.detailSecondary}</span>
                        <span className="rv-objects-row-actions">
                          <button
                            type="button"
                            className="rv-icon-btn-xs"
                            title="打开"
                            aria-label={`打开 ${item.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleOpenItem(item);
                            }}
                          >
                            <IconPlay size={11} />
                          </button>
                          {item.category === 'tables' && (
                            <button
                              type="button"
                              className="rv-icon-btn-xs"
                              title="设计表"
                              aria-label={`设计 ${item.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onDesignTable(item.name);
                              }}
                            >
                              <IconEdit size={11} />
                            </button>
                          )}
                        </span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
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
                    {renderCategoryIcon(item.category, 14)}
                    <span className="rv-truncate mono">{item.name}</span>
                  </span>
                  <span className="rv-muted mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
                    {item.detailSecondary}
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
                    {renderCategoryIcon(item.category, 26)}
                  </span>
                  <span className="rv-objects-tile-name mono" title={item.name}>
                    {item.name}
                  </span>
                  <span className="rv-objects-tile-meta mono">{item.detailPrimary}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Summary Strip */}
      <div className="rv-objects-footer mono">
        <span>
          {items.length} 个{categoryDefs.find((c) => c.key === category)?.label ?? '对象'}
          {selectedItem ? ` · 已选 ${selectedItem.name}` : ' · 双击打开，右键查看更多操作'}
        </span>
        <span>{viewMode === 'details' ? '详细信息' : viewMode === 'list' ? '列表' : '图标'}</span>
      </div>

      <ContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} />
    </section>
  );
};
