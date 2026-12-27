import React, { useMemo, useState } from 'react';
import type { SchemaSnapshotDto } from '../ipc/query_v1';
import type { ConnectionView } from '../store/connection';
import type { TabView } from '../store/workspace';
import {
  IconCode,
  IconColumns,
  IconCopy,
  IconDatabase,
  IconRefresh,
  IconSearch,
  IconTable,
  IconX,
} from './Icons';
import { CustomSelect } from './Select';

export type RightInspectorTab = 'info' | 'snippets' | 'columns';

export interface SqlSnippetItem {
  id: string;
  title: string;
  tag: string;
  description: string;
  sql: string;
}

export const BUILTIN_SQL_SNIPPETS: SqlSnippetItem[] = [
  {
    id: 'case',
    title: 'CASE',
    tag: '流程控制',
    description: 'Create a conditional construct',
    sql: `CASE\n  WHEN condition THEN result_1\n  ELSE fallback_result\nEND`,
  },
  {
    id: 'comments',
    title: 'COMMENTS',
    tag: '注释',
    description: 'Create a single-line or block comment',
    sql: `/* 多行注释说明 */\n-- 单行注释`,
  },
  {
    id: 'cte-with',
    title: 'CTE (WITH)',
    tag: '查询构造',
    description: 'Define a readable common table expression',
    sql: `WITH summary AS (\n  SELECT user_id, COUNT(*) AS cnt\n  FROM orders\n  GROUP BY user_id\n)\nSELECT * FROM summary\nORDER BY cnt DESC\nLIMIT 50;`,
  },
  {
    id: 'insert-syntax',
    title: 'INSERT Syntax',
    tag: 'DML',
    description: 'Insert new rows into an existing table',
    sql: `INSERT INTO table_name (col_1, col_2)\nVALUES ('value_1', 'value_2');`,
  },
  {
    id: 'join-syntax',
    title: 'INNER / LEFT JOIN',
    tag: 'DML',
    description: 'Combine rows across related tables',
    sql: `SELECT a.*, b.name\nFROM orders a\nLEFT JOIN users b ON a.user_id = b.id\nORDER BY a.id DESC\nLIMIT 100;`,
  },
  {
    id: 'runtime-param',
    title: 'Runtime Parameter',
    tag: 'Rivet 参数',
    description: 'Bind typed runtime parameters safely via :param',
    sql: `SELECT *\nFROM orders\nWHERE status = :status\n  AND user_id = :user_id\nLIMIT 100;`,
  },
  {
    id: 'select-syntax',
    title: 'SELECT Syntax',
    tag: 'DML',
    description: 'Retrieve rows selected from one or more tables',
    sql: `SELECT col_1, col_2\nFROM table_name\nWHERE condition = 'value'\nORDER BY col_1 DESC\nLIMIT 100;`,
  },
  {
    id: 'update-syntax',
    title: 'UPDATE Syntax',
    tag: 'DML',
    description: 'Update columns of existing rows with WHERE guard',
    sql: `UPDATE table_name\nSET col_1 = 'new_value'\nWHERE id = :id;`,
  },
  {
    id: 'delete-syntax',
    title: 'DELETE Syntax',
    tag: 'DML',
    description: 'Delete targeted rows safely with WHERE predicate',
    sql: `DELETE FROM table_name\nWHERE id = :id;`,
  },
  {
    id: 'window-fn',
    title: 'WINDOW Function',
    tag: '聚合分析',
    description: 'Rank or aggregate rows over partitions',
    sql: `SELECT id, user_id, total_amount,\n  ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY id DESC) AS rn\nFROM orders\nLIMIT 100;`,
  },
  {
    id: 'create-table',
    title: 'CREATE TABLE',
    tag: 'DDL',
    description: 'Create a table with primary key and constraints',
    sql: `CREATE TABLE new_table (\n  id BIGINT PRIMARY KEY,\n  name VARCHAR(120) NOT NULL,\n  created_at TIMESTAMP NOT NULL\n);`,
  },
];

export interface RightInspectorPanelProps {
  activeTabKind: RightInspectorTab;
  onChangeTabKind: (next: RightInspectorTab) => void;
  onClose: () => void;
  activeConn: ConnectionView | null;
  generation: number;
  activeWorkspaceTab: TabView | null;
  schemaSnapshot: SchemaSnapshotDto | null;
  onInsertSnippet: (sql: string, label: string) => void;
  onRefreshSchema: () => void;
  onOpenTable: (tableName: string) => void;
  onOpenTableSchema: (tableName: string) => void;
  width?: number;
}

export const RightInspectorPanel: React.FC<RightInspectorPanelProps> = ({
  activeTabKind,
  onChangeTabKind,
  onClose,
  activeConn,
  generation,
  activeWorkspaceTab,
  schemaSnapshot,
  onInsertSnippet,
  onRefreshSchema,
  onOpenTable,
  onOpenTableSchema,
  width,
}) => {
  const [selectedTag, setSelectedTag] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  const availableTags = useMemo(() => {
    const set = new Set<string>();
    for (const item of BUILTIN_SQL_SNIPPETS) {
      set.add(item.tag);
    }
    return Array.from(set);
  }, []);

  const filteredSnippets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return BUILTIN_SQL_SNIPPETS.filter((s) => {
      if (selectedTag !== 'ALL' && s.tag !== selectedTag) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.tag.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.sql.toLowerCase().includes(q)
      );
    });
  }, [searchQuery, selectedTag]);

  const focusedTable = useMemo(() => {
    if (!schemaSnapshot) return null;
    if (activeWorkspaceTab?.tableName) {
      return (
        schemaSnapshot.tables.find((t) => t.name === activeWorkspaceTab.tableName) ??
        schemaSnapshot.tables[0] ??
        null
      );
    }
    return schemaSnapshot.tables[0] ?? null;
  }, [activeWorkspaceTab?.tableName, schemaSnapshot]);

  const filteredTables = useMemo(() => {
    const tables = schemaSnapshot?.tables ?? [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.columns.some((c) => c.name.toLowerCase().includes(q)),
    );
  }, [schemaSnapshot?.tables, searchQuery]);

  return (
    <aside
      className="rv-right-inspector"
      aria-label="右侧辅助检查器"
      style={width ? { width } : undefined}
    >
      {/* Navicat-style top 3-icon switcher + close */}
      <div className="rv-inspector-header">
        <div className="rv-inspector-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTabKind === 'info'}
            className={`rv-inspector-tab-btn ${activeTabKind === 'info' ? 'is-active' : ''}`}
            onClick={() => onChangeTabKind('info')}
            title="连接与对象信息 (Info)"
          >
            <span className="rv-inspector-info-glyph">i</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTabKind === 'snippets'}
            className={`rv-inspector-tab-btn ${activeTabKind === 'snippets' ? 'is-active' : ''}`}
            onClick={() => onChangeTabKind('snippets')}
            title="SQL 代码段 (Snippets)"
          >
            <IconCode size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTabKind === 'columns'}
            className={`rv-inspector-tab-btn ${activeTabKind === 'columns' ? 'is-active' : ''}`}
            onClick={() => onChangeTabKind('columns')}
            title="表与字段速查 (Schema Outline)"
          >
            <IconColumns size={14} />
          </button>
        </div>
        <button
          type="button"
          className="rv-icon-btn-xs"
          onClick={onClose}
          title="收起右侧面板"
          aria-label="收起右侧面板"
        >
          <IconX size={13} />
        </button>
      </div>

      {/* Tab 1: SQL Snippets (matching Navicat right panel) */}
      {activeTabKind === 'snippets' && (
        <>
          <div className="rv-inspector-filter-bar">
            <CustomSelect
              size="sm"
              style={{ width: '100%' }}
              ariaLabel="按标签筛选代码段"
              value={selectedTag}
              options={[
                { value: 'ALL', label: '所有标签' },
                ...availableTags.map((tag) => ({ value: tag, label: tag })),
              ]}
              onChange={setSelectedTag}
            />
          </div>

          <div className="rv-inspector-scroll">
            {filteredSnippets.length === 0 ? (
              <div className="rv-muted" style={{ padding: '20px 12px', fontSize: 12, textAlign: 'center' }}>
                无匹配的 SQL 代码段
              </div>
            ) : (
              filteredSnippets.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="rv-snippet-card"
                  title={`点击插入「${item.title}」到当前 SQL 编辑器`}
                  onClick={() => onInsertSnippet(item.sql, item.title)}
                >
                  <span className="rv-snippet-badge mono">{'{}'}</span>
                  <span className="rv-snippet-body">
                    <span className="rv-snippet-title-row">
                      <strong className="rv-snippet-title">{item.title}</strong>
                      <span className="rv-snippet-tag">{item.tag}</span>
                    </span>
                    <span className="rv-snippet-desc">{item.description}</span>
                  </span>
                </button>
              ))
            )}
          </div>

          <div className="rv-inspector-footer-search">
            <IconSearch size={12} />
            <input
              type="text"
              className="rv-search-input"
              placeholder="搜索"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        </>
      )}

      {/* Tab 2: Connection & Focused Object Info */}
      {activeTabKind === 'info' && (
        <div className="rv-inspector-scroll rv-inspector-info-body">
          {!activeConn ? (
            <div className="rv-muted" style={{ fontSize: 12 }}>
              未选择活动连接
            </div>
          ) : (
            <>
              <div className="rv-info-section">
                <div className="rv-info-section-head">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <IconDatabase size={13} />
                    <strong>连接摘要</strong>
                  </span>
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    title="刷新 Schema"
                    onClick={onRefreshSchema}
                  >
                    <IconRefresh size={12} />
                  </button>
                </div>
                <dl className="rv-info-kv mono">
                  <dt>名称</dt>
                  <dd>{activeConn.name}</dd>
                  <dt>引擎</dt>
                  <dd>{activeConn.engine.toUpperCase()}</dd>
                  <dt>环境</dt>
                  <dd>{activeConn.environment}</dd>
                  <dt>Generation</dt>
                  <dd>#{generation}</dd>
                  <dt>数据库</dt>
                  <dd className="rv-truncate" title={activeConn.database}>
                    {activeConn.database}
                  </dd>
                  {activeConn.defaultSchema && (
                    <>
                      <dt>Schema</dt>
                      <dd>{activeConn.defaultSchema}</dd>
                    </>
                  )}
                  {schemaSnapshot && (
                    <>
                      <dt>对象统计</dt>
                      <dd>
                        {schemaSnapshot.tables.length} 表 · {schemaSnapshot.views?.length ?? 0} 视图 ·{' '}
                        {schemaSnapshot.indexes?.length ?? 0} 索引
                      </dd>
                      <dt>Schema Hash</dt>
                      <dd className="rv-truncate" title={schemaSnapshot.schemaHash}>
                        {schemaSnapshot.schemaHash.slice(0, 14)}…
                      </dd>
                    </>
                  )}
                </dl>
              </div>

              {focusedTable && (
                <div className="rv-info-section">
                  <div className="rv-info-section-head">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <IconTable size={13} />
                      <strong className="mono">{focusedTable.name}</strong>
                    </span>
                    <div style={{ display: 'inline-flex', gap: 4 }}>
                      <button
                        type="button"
                        className="btn rv-btn-xs"
                        onClick={() => onOpenTable(focusedTable.name)}
                      >
                        数据
                      </button>
                      <button
                        type="button"
                        className="btn rv-btn-xs"
                        onClick={() => onOpenTableSchema(focusedTable.name)}
                      >
                        设计
                      </button>
                    </div>
                  </div>
                  <div className="rv-info-col-list mono">
                    {focusedTable.columns.map((c) => (
                      <div key={c.name} className="rv-info-col-row">
                        <span className="rv-truncate">
                          {c.isPrimaryKey ? '🔑 ' : ''}
                          {c.name}
                        </span>
                        <span className="rv-muted">{c.dataType}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Tab 3: Quick Schema Outline & Field Click-to-Insert */}
      {activeTabKind === 'columns' && (
        <>
          <div className="rv-inspector-scroll rv-inspector-info-body">
            {filteredTables.length === 0 ? (
              <div className="rv-muted" style={{ padding: '16px 8px', fontSize: 12, textAlign: 'center' }}>
                暂无表元数据
              </div>
            ) : (
              filteredTables.map((tbl) => (
                <div key={tbl.name} className="rv-info-section">
                  <div className="rv-info-section-head">
                    <button
                      type="button"
                      className="rv-link-btn mono"
                      onClick={() => onInsertSnippet(tbl.name, `表名 ${tbl.name}`)}
                      title="点击插入表名到 SQL"
                    >
                      <IconTable size={12} />
                      <span>{tbl.name}</span>
                    </button>
                    <button
                      type="button"
                      className="rv-icon-btn-xs"
                      title={`打开 ${tbl.name} 数据表`}
                      onClick={() => onOpenTable(tbl.name)}
                    >
                      <IconCopy size={11} />
                    </button>
                  </div>
                  <div className="rv-info-col-chips mono">
                    {tbl.columns.map((c) => (
                      <button
                        key={c.name}
                        type="button"
                        className="rv-col-chip"
                        title={`${c.name} (${c.dataType}) · 点击插入`}
                        onClick={() => onInsertSnippet(c.name, `列名 ${c.name}`)}
                      >
                        {c.isPrimaryKey ? 'PK ' : ''}
                        {c.name}
                      </button>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="rv-inspector-footer-search">
            <IconSearch size={12} />
            <input
              type="text"
              className="rv-search-input"
              placeholder="搜索表或字段"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        </>
      )}
    </aside>
  );
};
