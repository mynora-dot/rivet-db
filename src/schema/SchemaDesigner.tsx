import React, { useMemo, useState } from 'react';
import type { ColumnDraftDto, MigrationPlanDto } from '../ipc/query_v1';
import type { CapabilityView } from '../store/security';
import { evaluateMigrationExecutionGate } from './types';

export interface SchemaDesignerProps {
  connId: string;
  generation: number;
  isProd: boolean;
  tableName: string;
  columns: ColumnDraftDto[];
  plan: MigrationPlanDto | null;
  capability?: CapabilityView;
  onChangeColumns: (cols: ColumnDraftDto[]) => void;
  onRunDryRun: () => void;
  onExecutePlan: (planId: string) => void;
  onRequestUnlockProd?: () => void;
}

export const SchemaDesigner: React.FC<SchemaDesignerProps> = ({
  connId,
  generation,
  isProd,
  tableName,
  columns,
  plan,
  capability,
  onChangeColumns,
  onRunDryRun,
  onExecutePlan,
  onRequestUnlockProd,
}) => {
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
      },
    ]);
  };

  const handleRemoveColumn = (idx: number) => {
    onChangeColumns(columns.filter((_, i) => i !== idx));
  };

  return (
    <div className="rv-sql-workspace">
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          <strong>表结构设计器 · {tableName}</strong>
          <span className="rv-muted mono">Gen #{generation}</span>
        </div>
        <div className="rv-grid-toolbar-group">
          <button type="button" className="btn" onClick={handleAddColumn}>
            新增字段
          </button>
          <button type="button" className="btn btn-primary" onClick={onRunDryRun}>
            Dry-Run 生成迁移计划
          </button>
        </div>
      </div>

      <div className="rv-history-list">
        {columns.map((col, idx) => (
          <div key={`${col.name}-${idx}`} className="rv-history-item">
            <div className="rv-grid-toolbar-group">
              <input
                className="rv-input mono"
                value={col.name}
                onChange={(e) => {
                  const next = [...columns];
                  next[idx] = { ...col, name: e.target.value };
                  onChangeColumns(next);
                }}
              />
              <input
                className="rv-input mono"
                value={col.dataType}
                onChange={(e) => {
                  const next = [...columns];
                  next[idx] = { ...col, dataType: e.target.value };
                  onChangeColumns(next);
                }}
              />
              <label className="rv-inline-label">
                <input
                  type="checkbox"
                  checked={col.isPrimaryKey}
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
                <span>PK</span>
              </label>
              <label className="rv-inline-label">
                <input
                  type="checkbox"
                  checked={!col.nullable}
                  disabled={col.isPrimaryKey}
                  onChange={(e) => {
                    const next = [...columns];
                    next[idx] = { ...col, nullable: !e.target.checked };
                    onChangeColumns(next);
                  }}
                />
                <span>NOT NULL</span>
              </label>
              <button type="button" className="btn btn-danger" onClick={() => handleRemoveColumn(idx)}>
                删除
              </button>
            </div>
          </div>
        ))}

        {plan && (
          <div className="rv-history-item">
            <div className="rv-history-meta mono">
              <span>Plan {plan.planId.slice(0, 8)}</span>
              <span>
                {plan.sourceEngine} → {plan.targetEngine}
              </span>
              <span>{plan.executable ? 'EXECUTABLE' : 'REPORT ONLY (跨引擎禁止执行)'}</span>
            </div>

            {plan.warnings.map((w, i) => (
              <div
                key={`${w.code}-${i}`}
                className={`rv-error-banner mono ${w.severity === 'danger' ? 'danger' : ''}`}
              >
                [{w.severity.toUpperCase()} · {w.code}] {w.message}
              </div>
            ))}

            {plan.statements.map((st, i) => (
              <div key={i} className="rv-history-item">
                <div className="rv-history-meta mono">
                  <span>{st.lockImpact}</span>
                  {st.destructive && <span className="danger">DESTRUCTIVE</span>}
                  {st.commentedOut && <span className="warn">COMMENTED BY DEFAULT</span>}
                </div>
                <pre className="rv-history-sql mono" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                  {st.sql}
                </pre>
              </div>
            ))}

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
              <div className="rv-error-banner mono">
                生产环境 DDL 需要有效的后端 WriteCapability (ddl scope)；当前能力已过期或未授权。
                {onRequestUnlockProd && (
                  <button
                    type="button"
                    className="btn"
                    style={{ marginLeft: 8 }}
                    onClick={onRequestUnlockProd}
                  >
                    申请生产临时解锁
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
                执行迁移计划（由 Rust 再次校验 Guard 与 Capability）
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
