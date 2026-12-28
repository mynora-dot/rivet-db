import React, { useMemo, useState } from 'react';
import { AiAssistantPanel } from '../ai/AiAssistantPanel';
import type { AiChatTurn } from '../ai/chatUtils';
import type { SchemaSnapshotDto, SchemaTableDto } from '../ipc/query_v1';
import type { ConnectionState, ConnectionView } from '../store/connection';
import type { TabView } from '../store/workspace';
import {
  IconCode,
  IconColumns,
  IconCopy,
  IconEdit,
  IconKey,
  IconPlay,
  IconRefresh,
  IconSearch,
  IconSparkles,
  IconX,
} from './Icons';
import { NvIconConnection, NvIconTable, NvMiniTable } from './NavicatIcons';
import { CustomSelect } from './Select';
import { toast } from './Toast';

export type RightInspectorTab = 'info' | 'snippets' | 'columns' | 'ai';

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

function buildQuickTableDdl(engine: string, table: SchemaTableDto): string {
  const q = (id: string) =>
    engine === 'mysql' ? `\`${id.replace(/`/g, '``')}\`` : `"${id.replace(/"/g, '""')}"`;
  const pkCols = table.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
  const lines = table.columns.map(
    (c) => `  ${q(c.name)} ${c.dataType || 'TEXT'}${c.nullable ? '' : ' NOT NULL'}`,
  );
  if (pkCols.length > 0) {
    lines.push(`  PRIMARY KEY (${pkCols.map(q).join(', ')})`);
  }
  for (const fk of table.foreignKeys ?? []) {
    lines.push(
      `  FOREIGN KEY (${q(fk.fromColumn)}) REFERENCES ${q(fk.toTable)}(${q(fk.toColumn)})`,
    );
  }
  return `CREATE TABLE ${q(table.name)} (\n${lines.join(',\n')}\n);`;
}

export interface RightInspectorPanelProps {
  activeTabKind: RightInspectorTab;
  onChangeTabKind: (next: RightInspectorTab) => void;
  onClose: () => void;
  activeConn: ConnectionView | null;
  activeConnState?: ConnectionState;
  generation: number;
  activeWorkspaceTab: TabView | null;
  selectedObjectTableName?: string | null;
  schemaSnapshot: SchemaSnapshotDto | null;
  aiTurns?: AiChatTurn[];
  aiExternalPrompt?: { id: number; prompt: string; attachSql?: boolean; attachError?: boolean } | null;
  onChangeAiTurns?: (updater: (prev: AiChatTurn[]) => AiChatTurn[]) => void;
  onConnectConnection?: () => void;
  onOpenAiSettings?: () => void;
  onInsertAiNewTab?: (sql: string) => void;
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
  activeConnState = 'ready',
  generation,
  activeWorkspaceTab,
  selectedObjectTableName,
  schemaSnapshot,
  aiTurns = [],
  aiExternalPrompt = null,
  onChangeAiTurns,
  onConnectConnection,
  onOpenAiSettings,
  onInsertAiNewTab,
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
    if (selectedObjectTableName) {
      const matched = schemaSnapshot.tables.find((t) => t.name === selectedObjectTableName);
      if (matched) return matched;
    }
    if (activeWorkspaceTab?.tableName) {
      return (
        schemaSnapshot.tables.find((t) => t.name === activeWorkspaceTab.tableName) ??
        schemaSnapshot.tables[0] ??
        null
      );
    }
    return schemaSnapshot.tables[0] ?? null;
  }, [activeWorkspaceTab?.tableName, schemaSnapshot, selectedObjectTableName]);

  const focusedTableDdl = useMemo(() => {
    if (!focusedTable) return '';
    return buildQuickTableDdl(activeConn?.engine ?? 'sqlite', focusedTable);
  }, [activeConn?.engine, focusedTable]);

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
      {/* Navicat 17 Top 3-Segment Switcher + Close */}
      <div className="rv-inspector-header">
        <div className="rv-inspector-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTabKind === 'info'}
            className={`rv-inspector-tab-btn ${activeTabKind === 'info' ? 'is-active' : ''}`}
            onClick={() => onChangeTabKind('info')}
            title="对象与连接信息 (Info)"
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
          <button
            type="button"
            role="tab"
            aria-selected={activeTabKind === 'ai'}
            className={`rv-inspector-tab-btn is-ai-tab ${activeTabKind === 'ai' ? 'is-active' : ''}`}
            onClick={() => onChangeTabKind('ai')}
            title="AI SQL 多轮助手 (Schema-Only)"
          >
            <IconSparkles size={13} />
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

      {/* Tab 1: SQL Snippets */}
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
              placeholder="搜索代码段"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        </>
      )}

      {/* Tab 2: Navicat 17 Native Edge-to-Edge Object & Connection Inspector */}
      {activeTabKind === 'info' && (
        <div className="rv-inspector-scroll rv-inspector-info-body">
          {!activeConn ? (
            <div className="rv-muted" style={{ padding: 16, fontSize: 12, textAlign: 'center' }}>
              未选择活动连接
            </div>
          ) : (
            <>
              {/* Hero Object / Connection Identity */}
              <div className="rv-nv-inspector-hero">
                <span className="rv-nv-inspector-hero-icon">
                  {focusedTable ? <NvIconTable size={24} /> : <NvIconConnection size={24} />}
                </span>
                <div className="rv-nv-inspector-hero-meta">
                  <div className="rv-nv-inspector-hero-title mono rv-truncate" title={focusedTable?.name ?? activeConn.name}>
                    {focusedTable ? focusedTable.name : activeConn.name}
                  </div>
                  <div className="rv-nv-inspector-hero-sub mono rv-truncate">
                    {focusedTable
                      ? `${activeConn.engine.toUpperCase()} · ${focusedTable.schema || 'main'} · ${focusedTable.columns.length} 列${focusedTable.rowCountEstimate != null ? ` · ${focusedTable.rowCountEstimate.toLocaleString()} 行` : ''}`
                      : `${activeConn.engine.toUpperCase()} · ${activeConn.environment} · #${generation}`}
                  </div>
                </div>
                <button
                  type="button"
                  className="rv-icon-btn-xs"
                  title="刷新元数据"
                  aria-label="刷新元数据"
                  onClick={onRefreshSchema}
                >
                  <IconRefresh size={12} />
                </button>
              </div>

              {/* Quick Navicat Action Bar */}
              {focusedTable && (
                <div className="rv-nv-inspector-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => onOpenTable(focusedTable.name)}
                  >
                    <IconPlay size={11} />
                    <span>打开表</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onOpenTableSchema(focusedTable.name)}
                  >
                    <IconEdit size={11} />
                    <span>设计表</span>
                  </button>
                </div>
              )}

              {/* Section 1: General Metadata (Flat Key-Value) */}
              <div className="rv-nv-inspector-section">
                <div className="rv-nv-inspector-sec-head">
                  <span>连接概览</span>
                  <span className="mono rv-muted">{activeConn.environment}</span>
                </div>
                <dl className="rv-nv-inspector-kv mono">
                  <div className="rv-nv-inspector-kv-row">
                    <dt>连接名称</dt>
                    <dd className="rv-truncate" title={activeConn.name}>{activeConn.name}</dd>
                  </div>
                  <div className="rv-nv-inspector-kv-row">
                    <dt>数据库</dt>
                    <dd className="rv-truncate" title={activeConn.database}>{activeConn.database}</dd>
                  </div>
                  {activeConn.defaultSchema && (
                    <div className="rv-nv-inspector-kv-row">
                      <dt>Schema</dt>
                      <dd className="rv-truncate">{activeConn.defaultSchema}</dd>
                    </div>
                  )}
                  {schemaSnapshot && (
                    <div className="rv-nv-inspector-kv-row">
                      <dt>对象统计</dt>
                      <dd className="rv-truncate">
                        {schemaSnapshot.tables.length}表 / {schemaSnapshot.views?.length ?? 0}视图 / {schemaSnapshot.indexes?.length ?? 0}索引
                      </dd>
                    </div>
                  )}
                </dl>
              </div>

              {/* Section 2: Columns Breakdown */}
              {focusedTable && (
                <div className="rv-nv-inspector-section">
                  <div className="rv-nv-inspector-sec-head">
                    <span>列结构 ({focusedTable.columns.length})</span>
                    {focusedTable.foreignKeys && focusedTable.foreignKeys.length > 0 && (
                      <span className="mono rv-muted">{focusedTable.foreignKeys.length} FK</span>
                    )}
                  </div>
                  <div className="rv-nv-inspector-cols mono">
                    {focusedTable.columns.map((c) => (
                      <div key={c.name} className="rv-nv-inspector-col-row">
                        <span className="rv-info-col-name rv-truncate" title={`${c.name} ${c.dataType}${c.nullable ? '' : ' NOT NULL'}`}>
                          {c.isPrimaryKey && (
                            <span className="rv-info-pk-icon" title="主键">
                              <IconKey size={11} />
                            </span>
                          )}
                          <span className="rv-truncate">{c.name}</span>
                        </span>
                        <span className="rv-nv-inspector-type">{c.dataType}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Section 3: Native Navicat DDL Preview */}
              {focusedTable && focusedTableDdl && (
                <div className="rv-nv-inspector-section">
                  <div className="rv-nv-inspector-sec-head">
                    <span>DDL 预览</span>
                    <button
                      type="button"
                      className="rv-icon-btn-xs"
                      title="复制 DDL"
                      aria-label="复制 DDL"
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(focusedTableDdl)
                          .then(() => toast.success(`已复制 ${focusedTable.name} 的 DDL`));
                      }}
                    >
                      <IconCopy size={11} />
                    </button>
                  </div>
                  <pre className="rv-nv-inspector-ddl mono">{focusedTableDdl}</pre>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Tab 3: Quick Schema Outline & Field Click-to-Insert */}
      {activeTabKind === 'columns' && (
        <>
          <div className="rv-inspector-scroll">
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
                      <NvMiniTable size={13} />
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
                        {c.isPrimaryKey && (
                          <span className="rv-info-pk-icon">
                            <IconKey size={10} />
                          </span>
                        )}
                        <span>{c.name}</span>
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

      {/* Tab 4: Docked Multi-Turn AI SQL Assistant */}
      {activeTabKind === 'ai' && (
        activeConn ? (
          <AiAssistantPanel
            connId={activeConn.id}
            connName={activeConn.name}
            connectionState={activeConnState}
            generation={generation}
            availableTables={(schemaSnapshot?.tables ?? []).map((t) => t.name)}
            focusedTableName={focusedTable?.name ?? null}
            activeSqlText={activeWorkspaceTab?.kind === 'sql' ? activeWorkspaceTab.sqlText : ''}
            activeSqlError={
              activeWorkspaceTab?.kind === 'sql' ? activeWorkspaceTab.result.lastError : null
            }
            canInsertIntoActiveEditor={activeWorkspaceTab?.kind === 'sql'}
            externalPromptRequest={aiExternalPrompt}
            turns={aiTurns}
            onChangeTurns={onChangeAiTurns ?? (() => {})}
            onConnectConnection={onConnectConnection}
            onOpenAiSettings={onOpenAiSettings}
            onInsertIntoActiveEditor={(sql) => onInsertSnippet(sql, 'AI SQL')}
            onInsertSqlNewTab={
              onInsertAiNewTab ?? ((sql) => onInsertSnippet(sql, 'AI 生成 SQL'))
            }
          />
        ) : (
          <div className="rv-ai-empty" style={{ padding: 20 }}>
            <div className="rv-ai-empty-head">
              <span className="rv-ai-empty-badge">
                <IconSparkles size={16} />
              </span>
              <div className="rv-ai-empty-title">请先选择数据库连接</div>
              <div className="rv-ai-empty-sub">
                在左侧连接树中选择并打开任意数据库后，即可开始多轮 AI SQL 生成与排错。
              </div>
            </div>
          </div>
        )
      )}
    </aside>
  );
};
