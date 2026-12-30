import React, { useEffect, useMemo, useState } from 'react';
import {
  IconActivity,
  IconColumns,
  IconDatabase,
  IconDownload,
  IconGitCompare,
  IconLayers,
  IconLock,
  IconMoon,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconShare2,
  IconSparkles,
  IconSun,
  IconTable,
  IconTerminal,
  IconTransfer,
  IconUnlock,
} from './Icons';

export interface CommandPaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  keywords?: string;
  onSelect: () => void;
}

export interface CommandPaletteProps {
  connections: Array<{ id: string; name: string; environment: 'DEV' | 'STAGING' | 'PROD' }>;
  activeConnId: string | null;
  activeConnIsProd: boolean;
  isProdUnlocked: boolean;
  tables: string[];
  theme: 'dark' | 'light';
  onOpenTable: (tableName: string) => void;
  onOpenTableSchema: (tableName: string) => void;
  onSelectConnection: (connId: string) => void;
  onNewSqlTab: () => void;
  onNewConnection: () => void;
  onOpenTransfer: () => void;
  onToggleTheme: () => void;
  onUnlockOrRelockProd: () => void;
  onRefreshSchema: () => void;
  onOpenErDiagram: () => void;
  onOpenSchemaDiff: () => void;
  onOpenAiAssistant: () => void;
  onOpenRedisWorkbench: () => void;
  onOpenOpsWorkbench: () => void;
  onOpenSettings: () => void;
  onCheckUpdates: () => void;
  onOpenSpikePanel: () => void;
  onClose: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  connections,
  activeConnId,
  activeConnIsProd,
  isProdUnlocked,
  tables,
  theme,
  onOpenTable,
  onOpenTableSchema,
  onSelectConnection,
  onNewSqlTab,
  onNewConnection,
  onOpenTransfer,
  onToggleTheme,
  onUnlockOrRelockProd,
  onRefreshSchema,
  onOpenErDiagram,
  onOpenSchemaDiff,
  onOpenAiAssistant,
  onOpenRedisWorkbench,
  onOpenOpsWorkbench,
  onOpenSettings,
  onCheckUpdates,
  onOpenSpikePanel,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [highlightIndex, setHighlightIndex] = useState(0);

  const allItems = useMemo<CommandPaletteItem[]>(() => {
    const items: CommandPaletteItem[] = [
      {
        id: 'cmd-new-sql',
        group: '常用操作',
        label: '新建 SQL 查询',
        hint: 'Ctrl+T',
        icon: <IconTerminal size={14} />,
        keywords: 'sql query console 新建 查询 控制台',
        onSelect: onNewSqlTab,
      },
      {
        id: 'cmd-new-conn',
        group: '常用操作',
        label: '新建数据库连接',
        icon: <IconPlus size={14} />,
        keywords: 'connection sqlite postgres mysql 连接',
        onSelect: onNewConnection,
      },
      {
        id: 'cmd-transfer',
        group: '常用操作',
        label: '打开数据导入 / 导出向导',
        icon: <IconTransfer size={14} />,
        keywords: 'csv json sql import export 导入 导出',
        onSelect: onOpenTransfer,
      },
      {
        id: 'cmd-ai-sql',
        group: '常用操作',
        label: '打开 AI SQL 助手（Schema-Only）',
        hint: 'AI',
        icon: <IconSparkles size={14} />,
        keywords: 'ai ollama byok sql generate 助手 生成',
        onSelect: onOpenAiAssistant,
      },
      {
        id: 'cmd-er-diagram',
        group: '常用操作',
        label: '打开交互式 ER 关系图',
        hint: 'ER',
        icon: <IconShare2 size={14} />,
        keywords: 'er diagram relation foreign key 关系图 外键',
        onSelect: onOpenErDiagram,
      },
      {
        id: 'cmd-schema-diff',
        group: '常用操作',
        label: '打开结构比对 (Schema Diff)',
        hint: 'Diff',
        icon: <IconGitCompare size={14} />,
        keywords: 'schema diff compare migration 结构 比对 差异',
        onSelect: onOpenSchemaDiff,
      },
      {
        id: 'cmd-redis',
        group: '常用操作',
        label: '打开 Redis 工作台（游标 SCAN + 安全 CLI）',
        hint: 'Redis',
        icon: <IconLayers size={14} />,
        keywords: 'redis scan key ttl cli cache 缓存',
        onSelect: onOpenRedisWorkbench,
      },
      {
        id: 'cmd-refresh-schema',
        group: '常用操作',
        label: '刷新当前连接对象树',
        icon: <IconRefresh size={14} />,
        keywords: 'refresh schema reload 刷新 结构',
        onSelect: onRefreshSchema,
      },
      {
        id: 'cmd-settings',
        group: '外观与诊断',
        label: '打开应用设置（外观 / 编辑器 / 安全 / AI / 存储 / 快捷键）',
        hint: 'Ctrl+,',
        icon: <IconSettings size={14} />,
        keywords: 'settings preferences config 设置 偏好 配置 快捷键',
        onSelect: onOpenSettings,
      },
      {
        id: 'cmd-check-updates',
        group: '外观与诊断',
        label: '检查应用更新（ShipHub）',
        hint: 'Update',
        icon: <IconDownload size={14} />,
        keywords: 'update upgrade shiphub version 检查 更新 版本',
        onSelect: onCheckUpdates,
      },
      {
        id: 'cmd-theme',
        group: '外观与诊断',
        label: theme === 'dark' ? '切换为浅色主题' : '切换为深色主题',
        icon: theme === 'dark' ? <IconSun size={14} /> : <IconMoon size={14} />,
        keywords: 'theme dark light 主题 深色 浅色',
        onSelect: onToggleTheme,
      },
      {
        id: 'cmd-ops-workbench',
        group: '外观与诊断',
        label: '打开运维与安全中心（备份 / 恢复 / 活动监控 / 审计 / PII）',
        icon: <IconActivity size={14} />,
        keywords: 'ops backup restore audit activity monitor pii 备份 恢复 监控 审计 脱敏',
        onSelect: onOpenOpsWorkbench,
      },
      {
        id: 'cmd-spike',
        group: '外观与诊断',
        label: '打开 Spike 1 流式背压诊断面板',
        icon: <IconActivity size={14} />,
        keywords: 'spike 100k stream backpressure 诊断',
        onSelect: onOpenSpikePanel,
      },
    ];

    if (activeConnIsProd) {
      items.unshift({
        id: 'cmd-prod-lock',
        group: '生产安全护栏',
        label: isProdUnlocked ? '立即复锁当前 PROD 连接' : '申请 PROD 临时解锁（15 分钟）',
        icon: isProdUnlocked ? <IconLock size={14} /> : <IconUnlock size={14} />,
        keywords: 'prod unlock relock readonly 生产 解锁 复锁 只读',
        onSelect: onUnlockOrRelockProd,
      });
    }

    for (const tbl of tables) {
      items.push({
        id: `tbl-open-${tbl}`,
        group: '数据表',
        label: `打开数据表：${tbl}`,
        hint: 'Data Grid',
        icon: <IconTable size={14} />,
        keywords: `table data grid ${tbl}`,
        onSelect: () => onOpenTable(tbl),
      });
    }

    for (const tbl of tables) {
      items.push({
        id: `tbl-schema-${tbl}`,
        group: '表结构设计器',
        label: `设计表结构：${tbl}`,
        hint: 'DDL',
        icon: <IconColumns size={14} />,
        keywords: `schema ddl structure ${tbl}`,
        onSelect: () => onOpenTableSchema(tbl),
      });
    }

    for (const c of connections) {
      items.push({
        id: `conn-${c.id}`,
        group: '切换连接',
        label: c.name,
        hint: `${c.environment}${c.id === activeConnId ? ' · 当前' : ''}`,
        icon: <IconDatabase size={14} />,
        keywords: `conn switch ${c.name} ${c.environment}`,
        onSelect: () => onSelectConnection(c.id),
      });
    }

    return items;
  }, [
    activeConnId,
    activeConnIsProd,
    connections,
    isProdUnlocked,
    onNewConnection,
    onNewSqlTab,
    onOpenAiAssistant,
    onOpenErDiagram,
    onOpenOpsWorkbench,
    onOpenRedisWorkbench,
    onOpenSchemaDiff,
    onOpenSpikePanel,
    onOpenTable,
    onOpenTableSchema,
    onOpenTransfer,
    onRefreshSchema,
    onSelectConnection,
    onToggleTheme,
    onUnlockOrRelockProd,
    tables,
    theme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        (item.keywords?.toLowerCase().includes(q) ?? false),
    );
  }, [allItems, query]);

  useEffect(() => {
    setHighlightIndex(0);
  }, [query]);

  const executeItem = (item: CommandPaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.onSelect();
  };

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <div
        className="rv-command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="全局命令面板"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rv-palette-search">
          <IconSearch size={15} />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索数据表、连接、表结构或快捷命令..."
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlightIndex((i) => (filtered.length === 0 ? 0 : (i + 1) % filtered.length));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlightIndex((i) =>
                  filtered.length === 0 ? 0 : (i - 1 + filtered.length) % filtered.length,
                );
              } else if (e.key === 'Enter') {
                e.preventDefault();
                executeItem(filtered[highlightIndex]);
              }
            }}
          />
          <kbd className="rv-kbd mono">Esc</kbd>
        </div>

        <div className="rv-palette-list">
          {filtered.length === 0 ? (
            <div className="rv-grid-empty" style={{ padding: '24px 12px' }}>
              未找到匹配 “{query}” 的命令或对象
            </div>
          ) : (
            filtered.map((item, idx) => {
              const prevGroup = idx > 0 ? filtered[idx - 1]?.group : null;
              return (
                <React.Fragment key={item.id}>
                  {item.group !== prevGroup && (
                    <div className="rv-palette-group">{item.group}</div>
                  )}
                  <button
                    type="button"
                    className={`rv-palette-item ${idx === highlightIndex ? 'is-highlighted' : ''}`}
                    onMouseEnter={() => setHighlightIndex(idx)}
                    onClick={() => executeItem(item)}
                  >
                    <span className="rv-palette-item-left">
                      <span style={{ color: 'var(--text-muted)', display: 'inline-flex' }}>
                        {item.icon}
                      </span>
                      <span className="rv-truncate">{item.label}</span>
                    </span>
                    {item.hint && <span className="rv-kbd mono">{item.hint}</span>}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="rv-palette-footer mono">
          <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
          <span>{filtered.length} 项可用</span>
        </div>
      </div>
    </div>
  );
};
