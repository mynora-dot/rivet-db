import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AiAssistantPanel } from '../ai/AiAssistantPanel';
import type { AiChatTurn } from '../ai/chatUtils';
import type { ForeignKeyMetaDto, SchemaSnapshotDto, SchemaTableDto } from '../ipc/query_v1';
import type { ConnectionState, ConnectionView } from '../store/connection';
import type { TabView } from '../store/workspace';
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCode,
  IconColumns,
  IconCopy,
  IconEdit,
  IconExternalLink,
  IconInfo,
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

function getEngineDisplayName(engine: ConnectionView['engine']): string {
  if (engine === 'mysql') return 'MySQL';
  if (engine === 'postgres') return 'PostgreSQL';
  return 'SQLite';
}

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

const DDL_KEYWORDS = new Set([
  'CREATE',
  'TABLE',
  'NOT',
  'NULL',
  'PRIMARY',
  'KEY',
  'FOREIGN',
  'REFERENCES',
  'CONSTRAINT',
  'DEFAULT',
  'UNSIGNED',
  'UNIQUE',
  'ON',
  'DELETE',
  'UPDATE',
  'CASCADE',
  'SET',
]);

const DDL_TYPES = new Set([
  'BIGINT',
  'INT',
  'INTEGER',
  'SMALLINT',
  'TINYINT',
  'MEDIUMINT',
  'DECIMAL',
  'NUMERIC',
  'FLOAT',
  'DOUBLE',
  'REAL',
  'VARCHAR',
  'CHAR',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'BLOB',
  'BYTEA',
  'JSON',
  'JSONB',
  'BOOLEAN',
  'BOOL',
  'DATE',
  'DATETIME',
  'TIMESTAMP',
  'TIMESTAMPTZ',
  'TIME',
  'UUID',
  'ENUM',
]);

/**
 * Lightweight, zero-dependency DDL syntax tokenizer for crisp preview readability.
 */
function renderHighlightedDdl(ddl: string): React.ReactNode {
  const tokenRegex = /(`[^`]+`|"[^"]+"|\b[A-Za-z_][A-Za-z0-9_]*\b|\b\d+(?:\.\d+)?\b|[(),;])/g;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRegex.exec(ddl)) !== null) {
    if (match.index > lastIndex) {
      parts.push(ddl.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`') || token.startsWith('"')) {
      parts.push(
        <span key={keyIdx++} className="rv-ddl-ident">
          {token}
        </span>,
      );
    } else if (/^\d/.test(token)) {
      parts.push(
        <span key={keyIdx++} className="rv-ddl-num">
          {token}
        </span>,
      );
    } else if (/^[(),;]$/.test(token)) {
      parts.push(
        <span key={keyIdx++} className="rv-ddl-punct">
          {token}
        </span>,
      );
    } else {
      const upper = token.toUpperCase();
      if (DDL_KEYWORDS.has(upper)) {
        parts.push(
          <span key={keyIdx++} className="rv-ddl-kw">
            {token}
          </span>,
        );
      } else if (DDL_TYPES.has(upper)) {
        parts.push(
          <span key={keyIdx++} className="rv-ddl-type">
            {token}
          </span>,
        );
      } else {
        parts.push(token);
      }
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < ddl.length) {
    parts.push(ddl.slice(lastIndex));
  }
  return parts;
}

function renderHighlightedMatch(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rv-inspector-mark">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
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
  const [snippetSearchQuery, setSnippetSearchQuery] = useState('');
  const [schemaSearchQuery, setSchemaSearchQuery] = useState('');

  // Collapsible sections in Info tab
  const [collapsedInfoSec, setCollapsedInfoSec] = useState<Record<string, boolean>>({});
  // Collapsible tables in Schema Outline tab
  const [collapsedOutlineTables, setCollapsedOutlineTables] = useState<Record<string, boolean>>({});

  // Transient copy feedback state
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyWithFeedback = useCallback((key: string, text: string, toastMsg: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      toast.success(toastMsg);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1500);
    });
  }, []);

  const toggleInfoSec = useCallback((sec: string) => {
    setCollapsedInfoSec((prev) => ({ ...prev, [sec]: !prev[sec] }));
  }, []);

  const toggleOutlineTable = useCallback((tableName: string) => {
    setCollapsedOutlineTables((prev) => ({ ...prev, [tableName]: !prev[tableName] }));
  }, []);

  const availableTags = useMemo(() => {
    const set = new Set<string>();
    for (const item of BUILTIN_SQL_SNIPPETS) {
      set.add(item.tag);
    }
    return Array.from(set);
  }, []);

  const filteredSnippets = useMemo(() => {
    const q = snippetSearchQuery.trim().toLowerCase();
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
  }, [snippetSearchQuery, selectedTag]);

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

  const focusedTableFkMap = useMemo(() => {
    const map = new Map<string, ForeignKeyMetaDto[]>();
    for (const fk of focusedTable?.foreignKeys ?? []) {
      const existing = map.get(fk.fromColumn);
      if (existing) {
        existing.push(fk);
      } else {
        map.set(fk.fromColumn, [fk]);
      }
    }
    return map;
  }, [focusedTable]);

  const focusedTableDdl = useMemo(() => {
    if (!focusedTable) return '';
    return buildQuickTableDdl(activeConn?.engine ?? 'sqlite', focusedTable);
  }, [activeConn?.engine, focusedTable]);

  const highlightedDdl = useMemo(() => {
    if (!focusedTableDdl) return null;
    return renderHighlightedDdl(focusedTableDdl);
  }, [focusedTableDdl]);

  const allTables = schemaSnapshot?.tables ?? [];
  const filteredTables = useMemo(() => {
    const q = schemaSearchQuery.trim().toLowerCase();
    if (!q) return allTables;
    return allTables.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.columns.some((c) => c.name.toLowerCase().includes(q)),
    );
  }, [allTables, schemaSearchQuery]);

  const allOutlineCollapsed = useMemo(() => {
    if (filteredTables.length === 0) return false;
    return filteredTables.every((t) => Boolean(collapsedOutlineTables[t.name]));
  }, [collapsedOutlineTables, filteredTables]);

  const handleToggleAllOutline = useCallback(() => {
    if (filteredTables.length === 0) return;
    if (allOutlineCollapsed) {
      setCollapsedOutlineTables({});
    } else {
      const next: Record<string, boolean> = {};
      for (const t of filteredTables) {
        next[t.name] = true;
      }
      setCollapsedOutlineTables(next);
    }
  }, [allOutlineCollapsed, filteredTables]);

  const envClass = activeConn
    ? `rv-env-${activeConn.environment.toLowerCase()}`
    : 'rv-env-dev';

  return (
    <aside
      className="rv-right-inspector"
      aria-label="右侧辅助检查器"
      style={width ? { width } : undefined}
    >
      {/* Top 4-Segment Switcher + Close */}
      <div className="rv-inspector-header">
        <div className="rv-inspector-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTabKind === 'info'}
            aria-label="对象与连接信息"
            className={`rv-inspector-tab-btn ${activeTabKind === 'info' ? 'is-active' : ''}`}
            onClick={() => onChangeTabKind('info')}
            title="对象与连接信息 (Info)"
          >
            <IconInfo size={14} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTabKind === 'snippets'}
            aria-label="SQL 代码段"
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
            aria-label="表与字段速查"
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
            aria-label="AI SQL 助手"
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
              aria-label="搜索代码段"
              value={snippetSearchQuery}
              onChange={(e) => setSnippetSearchQuery(e.target.value)}
            />
            {snippetSearchQuery && (
              <button
                type="button"
                className="rv-inspector-search-clear"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => setSnippetSearchQuery('')}
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        </>
      )}

      {/* Tab 2: Object & Connection Info Inspector */}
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
                  {focusedTable ? <NvIconTable size={22} /> : <NvIconConnection size={22} />}
                </span>
                <div className="rv-nv-inspector-hero-meta">
                  <div className="rv-nv-inspector-hero-title-row">
                    <span
                      className="rv-nv-inspector-hero-title mono rv-truncate"
                      title={focusedTable?.name ?? activeConn.name}
                    >
                      {focusedTable ? focusedTable.name : activeConn.name}
                    </span>
                    {focusedTable && (
                      <button
                        type="button"
                        className={`rv-nv-hero-copy ${copiedKey === 'hero-name' ? 'is-copied' : ''}`}
                        title={copiedKey === 'hero-name' ? '已复制表名' : '复制表名'}
                        aria-label={`复制表名 ${focusedTable.name}`}
                        onClick={() =>
                          copyWithFeedback(
                            'hero-name',
                            focusedTable.name,
                            `已复制表名 ${focusedTable.name}`,
                          )
                        }
                      >
                        {copiedKey === 'hero-name' ? (
                          <IconCheck size={11} />
                        ) : (
                          <IconCopy size={11} />
                        )}
                      </button>
                    )}
                  </div>
                  <div
                    className="rv-nv-inspector-hero-sub"
                    title={
                      focusedTable
                        ? `${getEngineDisplayName(activeConn.engine)} · ${focusedTable.schema || activeConn.database || 'main'} · ${focusedTable.columns.length} 列${focusedTable.rowCountEstimate != null ? ` · 约 ${focusedTable.rowCountEstimate.toLocaleString()} 行` : ''}`
                        : `${getEngineDisplayName(activeConn.engine)} · ${activeConn.environment} · #${generation}`
                    }
                  >
                    <span className="rv-nv-engine-pill">
                      {getEngineDisplayName(activeConn.engine)}
                    </span>
                    {focusedTable ? (
                      <>
                        <span className="rv-nv-hero-schema mono rv-truncate">
                          {focusedTable.schema || activeConn.database || 'main'}
                        </span>
                        <span className="rv-nv-hero-sep" aria-hidden="true">
                          ·
                        </span>
                        <span className="rv-nv-hero-count mono">
                          {focusedTable.columns.length} 列
                        </span>
                        {focusedTable.rowCountEstimate != null && (
                          <>
                            <span className="rv-nv-hero-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="rv-nv-hero-count mono">
                              {focusedTable.rowCountEstimate.toLocaleString()} 行
                            </span>
                          </>
                        )}
                      </>
                    ) : (
                      <span className="rv-nv-hero-schema mono rv-truncate">
                        {activeConn.database || activeConn.environment} · #{generation}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="rv-icon-btn-xs rv-nv-hero-refresh"
                  title="刷新元数据"
                  aria-label="刷新元数据"
                  onClick={onRefreshSchema}
                >
                  <IconRefresh size={12} />
                </button>
              </div>

              {/* Quick Table Action Bar */}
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

              {/* Section 1: Connection Overview */}
              <div className="rv-nv-inspector-section">
                <div className="rv-nv-inspector-sec-head">
                  <button
                    type="button"
                    className="rv-nv-sec-toggle"
                    aria-expanded={!collapsedInfoSec.overview}
                    onClick={() => toggleInfoSec('overview')}
                  >
                    {collapsedInfoSec.overview ? (
                      <IconChevronRight size={12} />
                    ) : (
                      <IconChevronDown size={12} />
                    )}
                    <span>连接概览</span>
                  </button>
                  <span className={`rv-env-tag mono ${envClass}`}>
                    {activeConn.environment}
                  </span>
                </div>
                {!collapsedInfoSec.overview && (
                  <dl className="rv-nv-inspector-kv">
                    <div className="rv-nv-inspector-kv-row">
                      <dt>连接名称</dt>
                      <dd className="rv-truncate" title={activeConn.name}>
                        {activeConn.name}
                      </dd>
                    </div>
                    <div className="rv-nv-inspector-kv-row">
                      <dt>数据库</dt>
                      <dd
                        className="mono rv-truncate"
                        title={activeConn.database || '实例级连接（未指定默认数据库）'}
                      >
                        {activeConn.database || '实例级（未选默认库）'}
                      </dd>
                    </div>
                    {activeConn.defaultSchema && (
                      <div className="rv-nv-inspector-kv-row">
                        <dt>Schema</dt>
                        <dd className="mono rv-truncate">{activeConn.defaultSchema}</dd>
                      </div>
                    )}
                    {schemaSnapshot && (
                      <div className="rv-nv-inspector-kv-row">
                        <dt>对象统计</dt>
                        <dd className="mono rv-nv-kv-stats rv-truncate">
                          {schemaSnapshot.tables.length} 表 · {schemaSnapshot.views?.length ?? 0}{' '}
                          视图 · {schemaSnapshot.indexes?.length ?? 0} 索引
                        </dd>
                      </div>
                    )}
                  </dl>
                )}
              </div>

              {/* Section 2: Columns Breakdown (PK / FK / Click-to-Insert) */}
              {focusedTable && (
                <div className="rv-nv-inspector-section">
                  <div className="rv-nv-inspector-sec-head">
                    <button
                      type="button"
                      className="rv-nv-sec-toggle"
                      aria-expanded={!collapsedInfoSec.columns}
                      onClick={() => toggleInfoSec('columns')}
                    >
                      {collapsedInfoSec.columns ? (
                        <IconChevronRight size={12} />
                      ) : (
                        <IconChevronDown size={12} />
                      )}
                      <span>列结构</span>
                      <span className="rv-nv-sec-count mono">
                        {focusedTable.columns.length}
                      </span>
                    </button>
                    {focusedTable.foreignKeys && focusedTable.foreignKeys.length > 0 && (
                      <span className="rv-nv-fk-summary mono">
                        {focusedTable.foreignKeys.length} FK
                      </span>
                    )}
                  </div>
                  {!collapsedInfoSec.columns && (
                    <div className="rv-nv-inspector-cols">
                      {focusedTable.columns.map((c) => {
                        const fks = focusedTableFkMap.get(c.name);
                        const fkTargetTip = fks
                          ? ` · FK → ${fks.map((f) => `${f.toTable}.${f.toColumn}`).join(', ')}`
                          : '';
                        return (
                          <button
                            key={c.name}
                            type="button"
                            className={`rv-nv-inspector-col-row ${c.isPrimaryKey ? 'is-pk' : ''}`}
                            title={`${c.name} · ${c.dataType}${c.nullable ? ' · NULL' : ' · NOT NULL'}${fkTargetTip} · 点击插入 SQL`}
                            onClick={() => onInsertSnippet(c.name, `列名 ${c.name}`)}
                          >
                            <span className="rv-info-col-name rv-truncate mono">
                              {c.isPrimaryKey && (
                                <span className="rv-info-pk-icon" title="主键">
                                  <IconKey size={11} />
                                </span>
                              )}
                              <span className="rv-truncate">{c.name}</span>
                              {fks && (
                                <span
                                  className="rv-col-fk-badge mono"
                                  title={`外键 → ${fks.map((f) => `${f.toTable}.${f.toColumn}`).join(', ')}`}
                                >
                                  FK
                                </span>
                              )}
                            </span>
                            <span className="rv-nv-inspector-type mono">{c.dataType}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Section 3: Syntax-Highlighted Flex-Fill DDL Preview */}
              {focusedTable && focusedTableDdl && (
                <div
                  className={`rv-nv-inspector-section is-ddl ${
                    collapsedInfoSec.ddl ? 'is-collapsed' : ''
                  }`}
                >
                  <div className="rv-nv-inspector-sec-head">
                    <button
                      type="button"
                      className="rv-nv-sec-toggle"
                      aria-expanded={!collapsedInfoSec.ddl}
                      onClick={() => toggleInfoSec('ddl')}
                    >
                      {collapsedInfoSec.ddl ? (
                        <IconChevronRight size={12} />
                      ) : (
                        <IconChevronDown size={12} />
                      )}
                      <span>DDL 预览</span>
                    </button>
                    <button
                      type="button"
                      className={`rv-icon-btn-xs ${copiedKey === 'ddl' ? 'is-copied' : ''}`}
                      title={copiedKey === 'ddl' ? '已复制 DDL' : '复制 DDL'}
                      aria-label="复制 DDL"
                      onClick={() =>
                        copyWithFeedback(
                          'ddl',
                          focusedTableDdl,
                          `已复制 ${focusedTable.name} 的 DDL`,
                        )
                      }
                    >
                      {copiedKey === 'ddl' ? <IconCheck size={11} /> : <IconCopy size={11} />}
                    </button>
                  </div>
                  {!collapsedInfoSec.ddl && (
                    <pre className="rv-nv-inspector-ddl mono">{highlightedDdl}</pre>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Tab 3: Quick Schema Outline & Field Click-to-Insert */}
      {activeTabKind === 'columns' && (
        <>
          {allTables.length > 0 && (
            <div className="rv-schema-toolbar">
              <span className="rv-schema-toolbar-meta">
                {schemaSearchQuery.trim()
                  ? `匹配 ${filteredTables.length} / ${allTables.length} 张表`
                  : `${allTables.length} 张表 · 点击插入 SQL`}
              </span>
              {filteredTables.length > 0 && (
                <button
                  type="button"
                  className="rv-schema-toggle-all"
                  onClick={handleToggleAllOutline}
                >
                  {allOutlineCollapsed ? '展开全部' : '收起全部'}
                </button>
              )}
            </div>
          )}

          <div className="rv-inspector-scroll rv-schema-outline-body">
            {filteredTables.length === 0 ? (
              <div className="rv-muted" style={{ padding: '20px 12px', fontSize: 12, textAlign: 'center' }}>
                {allTables.length === 0 ? '暂无表元数据' : '无匹配的表或字段'}
              </div>
            ) : (
              filteredTables.map((tbl) => {
                const isCollapsed = Boolean(collapsedOutlineTables[tbl.name]);
                const fkMap = new Map<string, ForeignKeyMetaDto[]>();
                for (const fk of tbl.foreignKeys ?? []) {
                  const list = fkMap.get(fk.fromColumn);
                  if (list) list.push(fk);
                  else fkMap.set(fk.fromColumn, [fk]);
                }
                const queryLower = schemaSearchQuery.trim().toLowerCase();
                const copyBtnKey = `outline-copy-${tbl.name}`;

                return (
                  <div
                    key={tbl.name}
                    className={`rv-schema-group ${
                      focusedTable?.name === tbl.name ? 'is-focused' : ''
                    }`}
                  >
                    <div className="rv-schema-group-head">
                      <button
                        type="button"
                        className="rv-schema-fold-btn"
                        aria-expanded={!isCollapsed}
                        aria-label={`${isCollapsed ? '展开' : '收起'} ${tbl.name}`}
                        onClick={() => toggleOutlineTable(tbl.name)}
                      >
                        {isCollapsed ? (
                          <IconChevronRight size={12} />
                        ) : (
                          <IconChevronDown size={12} />
                        )}
                      </button>

                      <button
                        type="button"
                        className="rv-schema-table-btn mono"
                        onClick={() => onInsertSnippet(tbl.name, `表名 ${tbl.name}`)}
                        title={`点击插入表名 ${tbl.name} 到 SQL`}
                      >
                        <NvMiniTable size={13} />
                        <span className="rv-truncate">
                          {renderHighlightedMatch(tbl.name, schemaSearchQuery)}
                        </span>
                        <span className="rv-schema-col-count mono">{tbl.columns.length}</span>
                      </button>

                      <div className="rv-schema-group-actions">
                        <button
                          type="button"
                          className={`rv-icon-btn-xs ${copiedKey === copyBtnKey ? 'is-copied' : ''}`}
                          title={copiedKey === copyBtnKey ? '已复制表名' : `复制表名 ${tbl.name}`}
                          aria-label={`复制表名 ${tbl.name}`}
                          onClick={() =>
                            copyWithFeedback(copyBtnKey, tbl.name, `已复制表名 ${tbl.name}`)
                          }
                        >
                          {copiedKey === copyBtnKey ? (
                            <IconCheck size={11} />
                          ) : (
                            <IconCopy size={11} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="rv-icon-btn-xs"
                          title={`打开数据表 ${tbl.name}`}
                          aria-label={`打开数据表 ${tbl.name}`}
                          onClick={() => onOpenTable(tbl.name)}
                        >
                          <IconExternalLink size={11} />
                        </button>
                      </div>
                    </div>

                    {!isCollapsed && (
                      <div className="rv-schema-col-chips mono">
                        {tbl.columns.map((c) => {
                          const fks = fkMap.get(c.name);
                          const isMatch =
                            Boolean(queryLower) &&
                            c.name.toLowerCase().includes(queryLower);
                          const fkTip = fks
                            ? ` · FK → ${fks.map((f) => `${f.toTable}.${f.toColumn}`).join(', ')}`
                            : '';
                          return (
                            <button
                              key={c.name}
                              type="button"
                              className={`rv-col-chip ${c.isPrimaryKey ? 'is-pk' : ''} ${
                                fks ? 'is-fk' : ''
                              } ${isMatch ? 'is-match' : ''}`}
                              title={`${c.name} (${c.dataType}${c.nullable ? '' : ', NOT NULL'}${fkTip}) · 点击插入 SQL`}
                              onClick={() => onInsertSnippet(c.name, `列名 ${c.name}`)}
                            >
                              {c.isPrimaryKey && (
                                <span className="rv-info-pk-icon">
                                  <IconKey size={10} />
                                </span>
                              )}
                              <span>{renderHighlightedMatch(c.name, schemaSearchQuery)}</span>
                              {fks && <span className="rv-col-chip-fk">FK</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div className="rv-inspector-footer-search">
            <IconSearch size={12} />
            <input
              type="text"
              className="rv-search-input"
              placeholder="搜索表或字段"
              aria-label="搜索表或字段"
              value={schemaSearchQuery}
              onChange={(e) => setSchemaSearchQuery(e.target.value)}
            />
            {schemaSearchQuery && (
              <button
                type="button"
                className="rv-inspector-search-clear"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => setSchemaSearchQuery('')}
              >
                <IconX size={11} />
              </button>
            )}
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
