import React, { useMemo, useState } from 'react';
import {
  IconAlertTriangle,
  IconColumns,
  IconCopy,
  IconKey,
  IconPlay,
  IconPlus,
  IconTrash,
  IconUnlock,
  IconZap,
} from '../components/Icons';
import { toast } from '../components/Toast';
import type { ColumnDraftDto, MigrationPlanDto } from '../ipc/query_v1';
import type { CapabilityView } from '../store/security';
import { evaluateMigrationExecutionGate } from './types';

export interface SchemaDesignerProps {
  connId: string;
  generation: number;
  isProd: boolean;
  mode?: 'create' | 'alter';
  tableName: string;
  onChangeTableName?: (nextName: string) => void;
  columns: ColumnDraftDto[];
  plan: MigrationPlanDto | null;
  capability?: CapabilityView;
  onChangeColumns: (cols: ColumnDraftDto[]) => void;
  onRunDryRun: () => void;
  onExecutePlan: (planId: string) => void;
  onRequestUnlockProd?: () => void;
}

const COMMON_SQL_TYPES = [
  'INTEGER',
  'BIGINT',
  'TEXT',
  'VARCHAR(255)',
  'DECIMAL(18,2)',
  'NUMERIC',
  'BOOLEAN',
  'TIMESTAMP',
  'JSONB',
  'BLOB',
];

export const SchemaDesigner: React.FC<SchemaDesignerProps> = ({
  connId,
  generation,
  isProd,
  mode = 'alter',
  tableName,
  onChangeTableName,
  columns,
  plan,
  capability,
  onChangeColumns,
  onRunDryRun,
  onExecutePlan,
  onRequestUnlockProd,
}) => {
  const isCreate = mode === 'create';
  const [confirmedTableName, setConfirmedTableName] = useState('');

  const gate = useMemo(() => {
    if (!plan) return null;
    return evaluateMigrationExecutionGate({
      plan,
      tableName,
      isProd,
      connId,
      generation,
      capability,
      confirmedTableName,
    });
  }, [capability, confirmedTableName, connId, generation, isProd, plan, tableName]);

  const handleAddColumn = () => {
    onChangeColumns([
      ...columns,
      {
        name: `col_${columns.length + 1}`,
        dataType: 'TEXT',
        nullable: true,
        isPrimaryKey: false,
        autoIncrement: false,
        defaultExpr: null,
      },
    ]);
  };

  const handleRemoveColumn = (idx: number) => {
    onChangeColumns(columns.filter((_, i) => i !== idx));
  };

  const copyAllDdl = () => {
    if (!plan || plan.statements.length === 0) return;
    const text = plan.statements.map((s) => s.sql).join('\n\n');
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success('已复制全部 DDL 语句'))
      .catch(() => toast.warn('无法访问系统剪贴板'));
  };

  return (
    <div className="rv-sql-workspace">
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          <IconColumns size={14} />
          {isCreate ? (
            <label className="rv-inline-label" style={{ gap: 6 }}>
              <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>新建表名</span>
              <input
                className="rv-input mono"
                style={{ width: 190, height: 26 }}
                placeholder="例如 users / orders"
                value={tableName}
                onChange={(e) => onChangeTableName?.(e.target.value)}
              />
            </label>
          ) : (
            <strong>{tableName}</strong>
          )}
          <span className="rv-muted mono">· {columns.length} 列 · Gen #{generation}</span>
        </div>
        <div className="rv-grid-toolbar-group">
          <button type="button" className="btn" onClick={handleAddColumn}>
            <IconPlus size={13} />
            <span>新增字段</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isCreate && !tableName.trim()}
            onClick={onRunDryRun}
          >
            <IconZap size={13} />
            <span>{isCreate ? '预览建表 DDL' : 'Dry-Run 生成迁移计划'}</span>
          </button>
        </div>
      </div>

      <div className="rv-history-list">
        <datalist id="rv-sql-types">
          {COMMON_SQL_TYPES.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>

        <table className="rv-schema-table">
          <thead>
            <tr>
              <th style={{ width: '28%' }}>字段名</th>
              <th style={{ width: '24%' }}>数据类型</th>
              <th style={{ width: '24%' }}>默认值 (DEFAULT)</th>
              <th style={{ width: 64, textAlign: 'center' }}>PK</th>
              <th style={{ width: 88, textAlign: 'center' }}>NOT NULL</th>
              <th style={{ width: 60, textAlign: 'center' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {columns.length === 0 ? (
              <tr>
                <td colSpan={6} style={{ textAlign: 'center', padding: 24, color: 'var(--text-muted)' }}>
                  暂无字段，点击右上角「新增字段」开始设计表结构
                </td>
              </tr>
            ) : (
              columns.map((col, idx) => (
                <tr key={idx}>
                  <td>
                    <input
                      className="rv-input mono"
                      style={{ width: '100%' }}
                      value={col.name}
                      onChange={(e) => {
                        const next = [...columns];
                        next[idx] = { ...col, name: e.target.value };
                        onChangeColumns(next);
                      }}
                    />
                  </td>
                  <td>
                    <input
                      className="rv-input rv-input-datalist mono"
                      style={{ width: '100%' }}
                      list="rv-sql-types"
                      value={col.dataType}
                      onChange={(e) => {
                        const next = [...columns];
                        next[idx] = { ...col, dataType: e.target.value };
                        onChangeColumns(next);
                      }}
                    />
                  </td>
                  <td>
                    <input
                      className="rv-input mono"
                      style={{ width: '100%' }}
                      placeholder="NULL"
                      value={col.defaultExpr ?? ''}
                      onChange={(e) => {
                        const next = [...columns];
                        next[idx] = {
                          ...col,
                          defaultExpr: e.target.value.trim() ? e.target.value : null,
                        };
                        onChangeColumns(next);
                      }}
                    />
                  </td>
                  <td style={{ textAlign: 'center' }}>
                    <label className="rv-inline-label" style={{ justifyContent: 'center' }}>
                      <input
                        type="checkbox"
                        checked={col.isPrimaryKey}
                        aria-label={`${col.name} 主键`}
                        onChange={(e) => {
                          const next = [...columns];
                          next[idx] = {
                            ...col,
                            isPrimaryKey: e.target.checked,
                            nullable: e.target.checked ? false : col.nullable,
                          };
                          onChangeColumns(next);
                        }}
                      />
                      {col.isPrimaryKey && <IconKey size={11} className="rv-th-pk-icon" />}
                    </label>
                  </td>
                  <td style={{ textAlign: 'center' }}>
                    <input
                      type="checkbox"
                      checked={!col.nullable}
                      disabled={col.isPrimaryKey}
                      aria-label={`${col.name} 非空`}
                      onChange={(e) => {
                        const next = [...columns];
                        next[idx] = { ...col, nullable: !e.target.checked };
                        onChangeColumns(next);
                      }}
                    />
                  </td>
                  <td style={{ textAlign: 'center' }}>
                    <button
                      type="button"
                      className="rv-icon-btn"
                      title="删除该字段"
                      onClick={() => handleRemoveColumn(idx)}
                    >
                      <IconTrash size={13} />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>

        {plan && (
          <div className="rv-history-item" style={{ gap: 10 }}>
            <div className="rv-palette-header" style={{ padding: '0 0 8px', borderBottom: '1px solid var(--border-subtle)' }}>
              <div className="rv-history-meta mono">
                <span className="rv-status-pill rv-status-completed">PLAN {plan.planId.slice(0, 8)}</span>
                <span>{plan.sourceEngine} → {plan.targetEngine}</span>
                <span className={plan.executable ? 'ok' : 'warn'}>
                  {plan.executable ? 'EXECUTABLE' : 'REPORT ONLY (跨引擎禁止执行)'}
                </span>
              </div>
              {plan.statements.length > 0 && (
                <button type="button" className="btn" onClick={copyAllDdl}>
                  <IconCopy size={12} />
                  <span>复制 DDL</span>
                </button>
              )}
            </div>

            {plan.warnings.map((w, i) => (
              <div
                key={`${w.code}-${i}`}
                className={w.severity === 'danger' ? 'rv-error-banner mono' : 'rv-warn-banner mono'}
              >
                <IconAlertTriangle size={13} />
                <span>[{w.severity.toUpperCase()} · {w.code}] {w.message}</span>
              </div>
            ))}

            {plan.statements.length === 0 ? (
              <div className="rv-muted mono">无结构差异，无需生成 DDL 语句。</div>
            ) : (
              plan.statements.map((st, i) => (
                <div key={i} className="rv-ddl-block">
                  <div className="rv-history-meta mono">
                    <span>锁影响: {st.lockImpact}</span>
                    {st.destructive && <span className="danger">DESTRUCTIVE</span>}
                    {st.commentedOut && <span className="warn">COMMENTED BY DEFAULT</span>}
                  </div>
                  <pre className="rv-history-sql mono" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                    {st.sql}
                  </pre>
                </div>
              ))
            )}

            {gate?.requiresDestructiveConfirm && (
              <label className="rv-field">
                <span>高危变更二次确认：请输入目标表名 “{tableName}”</span>
                <input
                  className="rv-input mono"
                  value={confirmedTableName}
                  onChange={(e) => setConfirmedTableName(e.target.value)}
                  placeholder={tableName}
                />
              </label>
            )}

            {gate?.reason === 'CAPABILITY_REQUIRED_OR_EXPIRED' && (
              <div className="rv-error-banner mono" style={{ justifyContent: 'space-between', borderRadius: 6 }}>
                <span>生产环境 DDL 需要有效的后端 WriteCapability（ddl scope）</span>
                {onRequestUnlockProd && (
                  <button type="button" className="btn" onClick={onRequestUnlockProd}>
                    <IconUnlock size={12} />
                    <span>申请生产临时解锁</span>
                  </button>
                )}
              </div>
            )}

            <div className="rv-modal-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!gate?.canExecute}
                onClick={() => onExecutePlan(plan.planId)}
              >
                <IconPlay size={12} />
                <span>{isCreate ? '执行创建表' : '执行迁移计划'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
