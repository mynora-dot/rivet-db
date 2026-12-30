import React, { useEffect, useMemo, useState } from 'react';
import {
  IconAlertTriangle,
  IconColumns,
  IconCopy,
  IconKey,
  IconLink,
  IconPlay,
  IconPlus,
  IconTrash,
  IconUnlock,
  IconZap,
} from '../components/Icons';
import { toast } from '../components/Toast';
import type {
  CheckConstraintDraftDto,
  ColumnDraftDto,
  ForeignKeyMetaDto,
  IndexDraftDto,
  MigrationPlanDto,
  SchemaTableDto,
  TableOptionsDraftDto,
} from '../ipc/query_v1';
import type { CapabilityView } from '../store/security';
import {
  evaluateMigrationExecutionGate,
  type DdlFailureRecoveryInfo,
} from './types';

export interface SchemaDesignerProps {
  connId: string;
  engine?: 'sqlite' | 'mysql' | 'postgres';
  generation: number;
  isProd: boolean;
  mode?: 'create' | 'alter';
  initialSection?: DesignerSection;
  tableName: string;
  onChangeTableName?: (nextName: string) => void;
  columns: ColumnDraftDto[];
  indexes?: IndexDraftDto[];
  checks?: CheckConstraintDraftDto[];
  foreignKeys?: ForeignKeyMetaDto[];
  tableOptions?: TableOptionsDraftDto;
  allowDestructiveDrop?: boolean;
  availableTables?: SchemaTableDto[];
  plan: MigrationPlanDto | null;
  failureRecovery?: DdlFailureRecoveryInfo | null;
  capability?: CapabilityView;
  onChangeColumns: (cols: ColumnDraftDto[]) => void;
  onChangeIndexes?: (indexes: IndexDraftDto[]) => void;
  onChangeChecks?: (checks: CheckConstraintDraftDto[]) => void;
  onChangeForeignKeys?: (fks: ForeignKeyMetaDto[]) => void;
  onChangeTableOptions?: (opts: TableOptionsDraftDto) => void;
  onChangeAllowDestructiveDrop?: (allow: boolean) => void;
  onRunDryRun: () => void;
  onExecutePlan: (planId: string, confirmedTableName: string) => void;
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

const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];

export type DesignerSection = 'columns' | 'indexes' | 'checks' | 'fks' | 'options';

export const SchemaDesigner: React.FC<SchemaDesignerProps> = ({
  connId,
  engine = 'sqlite',
  generation,
  isProd,
  mode = 'alter',
  initialSection = 'columns',
  tableName,
  onChangeTableName,
  columns,
  indexes = [],
  checks = [],
  foreignKeys = [],
  tableOptions = {},
  allowDestructiveDrop = false,
  availableTables = [],
  plan,
  failureRecovery = null,
  capability,
  onChangeColumns,
  onChangeIndexes,
  onChangeChecks,
  onChangeForeignKeys,
  onChangeTableOptions,
  onChangeAllowDestructiveDrop,
  onRunDryRun,
  onExecutePlan,
  onRequestUnlockProd,
}) => {
  const isCreate = mode === 'create';
  const [section, setSection] = useState<DesignerSection>(initialSection);
  const [confirmedTableName, setConfirmedTableName] = useState('');

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  const pkCols = useMemo(
    () => columns.filter((c) => c.isPrimaryKey).map((c) => c.name),
    [columns],
  );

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
        comment: null,
      },
    ]);
  };

  const handleRemoveColumn = (idx: number) => {
    onChangeColumns(columns.filter((_, i) => i !== idx));
  };

  const handleAddIndex = (unique: boolean) => {
    if (!onChangeIndexes) return;
    const defaultCol = columns[0]?.name ?? 'id';
    const prefix = unique ? 'uq' : 'idx';
    onChangeIndexes([
      ...indexes,
      {
        name: `${prefix}_${tableName || 'tbl'}_${indexes.length + 1}`,
        columns: [defaultCol],
        unique,
        method: engine === 'postgres' ? 'btree' : null,
        whereClause: null,
      },
    ]);
  };

  const handleAddCheck = () => {
    if (!onChangeChecks) return;
    const col = columns[0]?.name ?? 'id';
    onChangeChecks([
      ...checks,
      {
        name: `chk_${tableName || 'tbl'}_${checks.length + 1}`,
        expression: `${col} IS NOT NULL`,
      },
    ]);
  };

  const handleAddFk = () => {
    if (!onChangeForeignKeys) return;
    const fromCol = columns[0]?.name ?? 'id';
    const refTbl = availableTables.find((t) => t.name !== tableName) ?? availableTables[0];
    const toTable = refTbl?.name ?? 'users';
    const toColumn = refTbl?.columns.find((c) => c.isPrimaryKey)?.name ?? refTbl?.columns[0]?.name ?? 'id';
    const nextGroupId =
      foreignKeys.reduce((max, f) => Math.max(max, f.constraintId ?? 0), 0) + 1;
    onChangeForeignKeys([
      ...foreignKeys,
      {
        constraintId: nextGroupId,
        seq: 0,
        fromColumn: fromCol,
        toTable,
        toColumn,
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      },
    ]);
  };

  const copyAllDdl = () => {
    if (!plan || plan.statements.length === 0) return;
    const text = plan.statements.map((s) => s.sql).join('\n\n');
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success('已复制全部 DDL 语句'))
      .catch(() => toast.warn('无法访问系统剪贴板'));
  };

  const ttlRemainingSec = useMemo(() => {
    if (!plan?.expiresAtEpochMs) return null;
    return Math.max(0, Math.floor((plan.expiresAtEpochMs - Date.now()) / 1000));
  }, [plan?.expiresAtEpochMs]);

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
          <span className="rv-muted mono">
            · {engine.toUpperCase()} · {columns.length} 列 · Gen #{generation}
          </span>
          {pkCols.length > 1 && (
            <span className="rv-pk-composite-pill mono">
              <IconKey size={10} />
              <span>复合主键 ({pkCols.join(', ')})</span>
            </span>
          )}
        </div>
        <div className="rv-grid-toolbar-group">
          {section === 'columns' && (
            <button type="button" className="btn" onClick={handleAddColumn}>
              <IconPlus size={13} />
              <span>新增字段</span>
            </button>
          )}
          {section === 'indexes' && onChangeIndexes && (
            <>
              <button type="button" className="btn" onClick={() => handleAddIndex(false)}>
                <IconPlus size={13} />
                <span>新增索引</span>
              </button>
              <button type="button" className="btn" onClick={() => handleAddIndex(true)}>
                <IconPlus size={13} />
                <span>新增唯一约束</span>
              </button>
            </>
          )}
          {section === 'checks' && onChangeChecks && (
            <button type="button" className="btn" onClick={handleAddCheck}>
              <IconPlus size={13} />
              <span>新增 CHECK</span>
            </button>
          )}
          {section === 'fks' && onChangeForeignKeys && (
            <button type="button" className="btn" onClick={handleAddFk}>
              <IconPlus size={13} />
              <span>新增外键</span>
            </button>
          )}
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

      {/* Schema Designer Sub-Tabs */}
      <div className="rv-sql-result-bar">
        <div className="rv-segmented">
          <button
            type="button"
            className={`rv-seg-btn ${section === 'columns' ? 'is-active' : ''}`}
            onClick={() => setSection('columns')}
          >
            列与主键 ({columns.length})
          </button>
          <button
            type="button"
            className={`rv-seg-btn ${section === 'indexes' ? 'is-active' : ''}`}
            onClick={() => setSection('indexes')}
          >
            索引 / 唯一约束 ({indexes.length})
          </button>
          <button
            type="button"
            className={`rv-seg-btn ${section === 'checks' ? 'is-active' : ''}`}
            onClick={() => setSection('checks')}
          >
            CHECK 约束 ({checks.length})
          </button>
          <button
            type="button"
            className={`rv-seg-btn ${section === 'fks' ? 'is-active' : ''}`}
            onClick={() => setSection('fks')}
          >
            外键 ({foreignKeys.length})
          </button>
          <button
            type="button"
            className={`rv-seg-btn ${section === 'options' ? 'is-active' : ''}`}
            onClick={() => setSection('options')}
          >
            表选项与破坏性开关
          </button>
        </div>
        {onChangeAllowDestructiveDrop && (
          <label className="rv-tx-toggle mono" title="默认将 DROP 语句注释保护；勾选后需输入准确表名确认">
            <input
              type="checkbox"
              checked={allowDestructiveDrop}
              onChange={(e) => onChangeAllowDestructiveDrop(e.target.checked)}
            />
            <span className={allowDestructiveDrop ? 'warn' : ''}>允许执行 DROP（需确认）</span>
          </label>
        )}
      </div>

      <div className="rv-history-list">
        <datalist id="rv-sql-types">
          {COMMON_SQL_TYPES.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>

        {section === 'columns' && (
          <table className="rv-schema-table">
            <thead>
              <tr>
                <th style={{ width: '22%' }}>字段名</th>
                <th style={{ width: '19%' }}>数据类型</th>
                <th style={{ width: '17%' }}>默认值</th>
                <th style={{ width: '18%' }}>注释 (COMMENT)</th>
                <th style={{ width: 54, textAlign: 'center' }}>PK</th>
                <th style={{ width: 56, textAlign: 'center' }}>自增</th>
                <th style={{ width: 70, textAlign: 'center' }}>NOT NULL</th>
                <th style={{ width: 50, textAlign: 'center' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {columns.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', padding: 24, color: 'var(--text-muted)' }}>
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
                    <td>
                      <input
                        className="rv-input"
                        style={{ width: '100%' }}
                        placeholder="列说明..."
                        value={col.comment ?? ''}
                        onChange={(e) => {
                          const next = [...columns];
                          next[idx] = {
                            ...col,
                            comment: e.target.value.trim() ? e.target.value : null,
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
                        checked={Boolean(col.autoIncrement)}
                        aria-label={`${col.name} 自增`}
                        onChange={(e) => {
                          const next = [...columns];
                          next[idx] = { ...col, autoIncrement: e.target.checked };
                          onChangeColumns(next);
                        }}
                      />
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
        )}

        {section === 'indexes' && (
          <table className="rv-schema-table">
            <thead>
              <tr>
                <th style={{ width: '24%' }}>索引 / 约束名</th>
                <th style={{ width: '32%' }}>包含列（逗号分隔）</th>
                <th style={{ width: 76, textAlign: 'center' }}>UNIQUE</th>
                <th style={{ width: '14%' }}>算法 (PG)</th>
                <th style={{ width: '20%' }}>部分索引 WHERE</th>
                <th style={{ width: 54, textAlign: 'center' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {indexes.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: 20, color: 'var(--text-muted)' }}>
                    暂无二级索引或唯一约束，点击上方「新增索引」或「新增唯一约束」添加
                  </td>
                </tr>
              ) : (
                indexes.map((ix, idx) => (
                  <tr key={idx}>
                    <td>
                      <input
                        className="rv-input mono"
                        style={{ width: '100%' }}
                        value={ix.name}
                        onChange={(e) => {
                          if (!onChangeIndexes) return;
                          const next = [...indexes];
                          next[idx] = { ...ix, name: e.target.value };
                          onChangeIndexes(next);
                        }}
                      />
                    </td>
                    <td>
                      <input
                        className="rv-input mono"
                        style={{ width: '100%' }}
                        placeholder="col1, col2"
                        value={ix.columns.join(', ')}
                        onChange={(e) => {
                          if (!onChangeIndexes) return;
                          const cols = e.target.value
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean);
                          const next = [...indexes];
                          next[idx] = { ...ix, columns: cols };
                          onChangeIndexes(next);
                        }}
                      />
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <input
                        type="checkbox"
                        checked={ix.unique}
                        onChange={(e) => {
                          if (!onChangeIndexes) return;
                          const next = [...indexes];
                          next[idx] = { ...ix, unique: e.target.checked };
                          onChangeIndexes(next);
                        }}
                      />
                    </td>
                    <td>
                      <input
                        className="rv-input mono"
                        style={{ width: '100%' }}
                        placeholder="btree"
                        value={ix.method ?? ''}
                        onChange={(e) => {
                          if (!onChangeIndexes) return;
                          const next = [...indexes];
                          next[idx] = { ...ix, method: e.target.value.trim() || null };
                          onChangeIndexes(next);
                        }}
                      />
                    </td>
                    <td>
                      <input
                        className="rv-input mono"
                        style={{ width: '100%' }}
                        placeholder="可选条件..."
                        value={ix.whereClause ?? ''}
                        onChange={(e) => {
                          if (!onChangeIndexes) return;
                          const next = [...indexes];
                          next[idx] = { ...ix, whereClause: e.target.value.trim() || null };
                          onChangeIndexes(next);
                        }}
                      />
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <button
                        type="button"
                        className="rv-icon-btn"
                        title="删除该索引"
                        onClick={() => onChangeIndexes?.(indexes.filter((_, i) => i !== idx))}
                      >
                        <IconTrash size={13} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {section === 'checks' && (
          <table className="rv-schema-table">
            <thead>
              <tr>
                <th style={{ width: '30%' }}>CHECK 约束名</th>
                <th style={{ width: '62%' }}>约束表达式 (CHECK (...))</th>
                <th style={{ width: 54, textAlign: 'center' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {checks.length === 0 ? (
                <tr>
                  <td colSpan={3} style={{ textAlign: 'center', padding: 20, color: 'var(--text-muted)' }}>
                    暂无 CHECK 约束，点击上方「新增 CHECK」添加（例如 `stock &gt;= 0`）
                  </td>
                </tr>
              ) : (
                checks.map((chk, idx) => (
                  <tr key={idx}>
                    <td>
                      <input
                        className="rv-input mono"
                        style={{ width: '100%' }}
                        value={chk.name}
                        onChange={(e) => {
                          if (!onChangeChecks) return;
                          const next = [...checks];
                          next[idx] = { ...chk, name: e.target.value };
                          onChangeChecks(next);
                        }}
                      />
                    </td>
                    <td>
                      <input
                        className="rv-input mono"
                        style={{ width: '100%' }}
                        placeholder="例如 amount >= 0"
                        value={chk.expression}
                        onChange={(e) => {
                          if (!onChangeChecks) return;
                          const next = [...checks];
                          next[idx] = { ...chk, expression: e.target.value };
                          onChangeChecks(next);
                        }}
                      />
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <button
                        type="button"
                        className="rv-icon-btn"
                        title="删除该 CHECK 约束"
                        onClick={() => onChangeChecks?.(checks.filter((_, i) => i !== idx))}
                      >
                        <IconTrash size={13} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {section === 'fks' && (
          <table className="rv-schema-table">
            <thead>
              <tr>
                <th style={{ width: '12%' }}>FK 组号</th>
                <th style={{ width: '16%' }}>本表列</th>
                <th style={{ width: '18%' }}>引用表</th>
                <th style={{ width: '14%' }}>引用列</th>
                <th style={{ width: '14%' }}>ON DELETE</th>
                <th style={{ width: '14%' }}>ON UPDATE</th>
                <th style={{ width: 48, textAlign: 'center' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {foreignKeys.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 20, color: 'var(--text-muted)' }}>
                    暂无外键，点击上方「新增外键」配置引用关系与级联动作
                  </td>
                </tr>
              ) : (
                foreignKeys.map((fk, idx) => {
                  const targetTableMeta = availableTables.find((t) => t.name === fk.toTable);
                  return (
                    <tr key={idx}>
                      <td>
                        <input
                          type="number"
                          min={1}
                          className="rv-input mono"
                          style={{ width: '100%' }}
                          title="相同组号表示复合外键的不同列"
                          value={fk.constraintId ?? idx + 1}
                          onChange={(e) => {
                            if (!onChangeForeignKeys) return;
                            const parsed = Number.parseInt(e.target.value, 10);
                            const next = [...foreignKeys];
                            next[idx] = {
                              ...fk,
                              constraintId: Number.isFinite(parsed) ? parsed : idx + 1,
                            };
                            onChangeForeignKeys(next);
                          }}
                        />
                      </td>
                      <td>
                        <select
                          className="rv-input mono"
                          value={fk.fromColumn}
                          onChange={(e) => {
                            if (!onChangeForeignKeys) return;
                            const next = [...foreignKeys];
                            next[idx] = { ...fk, fromColumn: e.target.value };
                            onChangeForeignKeys(next);
                          }}
                        >
                          {columns.map((c) => (
                            <option key={c.name} value={c.name}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        {availableTables.length > 0 ? (
                          <select
                            className="rv-input mono"
                            value={fk.toTable}
                            onChange={(e) => {
                              if (!onChangeForeignKeys) return;
                              const chosen = availableTables.find((t) => t.name === e.target.value);
                              const defaultToCol =
                                chosen?.columns.find((c) => c.isPrimaryKey)?.name ??
                                chosen?.columns[0]?.name ??
                                'id';
                              const next = [...foreignKeys];
                              next[idx] = { ...fk, toTable: e.target.value, toColumn: defaultToCol };
                              onChangeForeignKeys(next);
                            }}
                          >
                            {availableTables.map((t) => (
                              <option key={t.name} value={t.name}>
                                {t.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            className="rv-input mono"
                            style={{ width: '100%' }}
                            value={fk.toTable}
                            onChange={(e) => {
                              if (!onChangeForeignKeys) return;
                              const next = [...foreignKeys];
                              next[idx] = { ...fk, toTable: e.target.value };
                              onChangeForeignKeys(next);
                            }}
                          />
                        )}
                      </td>
                      <td>
                        {targetTableMeta && targetTableMeta.columns.length > 0 ? (
                          <select
                            className="rv-input mono"
                            value={fk.toColumn}
                            onChange={(e) => {
                              if (!onChangeForeignKeys) return;
                              const next = [...foreignKeys];
                              next[idx] = { ...fk, toColumn: e.target.value };
                              onChangeForeignKeys(next);
                            }}
                          >
                            {targetTableMeta.columns.map((c) => (
                              <option key={c.name} value={c.name}>
                                {c.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            className="rv-input mono"
                            style={{ width: '100%' }}
                            value={fk.toColumn}
                            onChange={(e) => {
                              if (!onChangeForeignKeys) return;
                              const next = [...foreignKeys];
                              next[idx] = { ...fk, toColumn: e.target.value };
                              onChangeForeignKeys(next);
                            }}
                          />
                        )}
                      </td>
                      <td>
                        <select
                          className="rv-input mono"
                          value={fk.onDelete ?? 'NO ACTION'}
                          onChange={(e) => {
                            if (!onChangeForeignKeys) return;
                            const next = [...foreignKeys];
                            next[idx] = { ...fk, onDelete: e.target.value };
                            onChangeForeignKeys(next);
                          }}
                        >
                          {FK_ACTIONS.map((a) => (
                            <option key={a} value={a}>
                              {a}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <select
                          className="rv-input mono"
                          value={fk.onUpdate ?? 'NO ACTION'}
                          onChange={(e) => {
                            if (!onChangeForeignKeys) return;
                            const next = [...foreignKeys];
                            next[idx] = { ...fk, onUpdate: e.target.value };
                            onChangeForeignKeys(next);
                          }}
                        >
                          {FK_ACTIONS.map((a) => (
                            <option key={a} value={a}>
                              {a}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <button
                          type="button"
                          className="rv-icon-btn"
                          title="删除外键"
                          onClick={() => onChangeForeignKeys?.(foreignKeys.filter((_, i) => i !== idx))}
                        >
                          <IconTrash size={13} />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {section === 'options' && (
          <div className="rv-history-item" style={{ gap: 10 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
              <label className="rv-field">
                <span>表注释 (COMMENT)</span>
                <input
                  className="rv-input"
                  placeholder="PG / MySQL 表说明"
                  value={tableOptions.comment ?? ''}
                  onChange={(e) =>
                    onChangeTableOptions?.({
                      ...tableOptions,
                      comment: e.target.value || null,
                    })
                  }
                />
              </label>
              <label className="rv-field">
                <span>字符集 (MySQL CHARSET)</span>
                <input
                  className="rv-input mono"
                  placeholder="utf8mb4"
                  value={tableOptions.charset ?? ''}
                  onChange={(e) =>
                    onChangeTableOptions?.({
                      ...tableOptions,
                      charset: e.target.value || null,
                    })
                  }
                />
              </label>
              <label className="rv-field">
                <span>排序规则 (COLLATION)</span>
                <input
                  className="rv-input mono"
                  placeholder="utf8mb4_unicode_ci"
                  value={tableOptions.collation ?? ''}
                  onChange={(e) =>
                    onChangeTableOptions?.({
                      ...tableOptions,
                      collation: e.target.value || null,
                    })
                  }
                />
              </label>
            </div>
            <div className="rv-muted" style={{ fontSize: 12 }}>
              <IconLink size={12} /> 复合主键直接在「列与主键」勾选多个 PK 字段即可；SQLite 修改已有列/外键/CHECK 将自动标记为非原地可执行并提示表重建迁移。
            </div>
          </div>
        )}

        {/* Failure Recovery Panel (Retained Plan + Audit ID + Actionable Steps) */}
        {failureRecovery && (
          <div className="rv-ddl-recovery-card">
            <div className="rv-history-meta mono" style={{ color: 'var(--danger)' }}>
              <IconAlertTriangle size={13} />
              <strong>DDL 执行失败 · 已安全回滚并保留诊断</strong>
              {failureRecovery.auditId && (
                <span>审计 {failureRecovery.auditId.slice(0, 8)} ({failureRecovery.auditStatus ?? 'failed'})</span>
              )}
              {failureRecovery.planRetained && (
                <span className="ok">原计划已保留（可修复后重试）</span>
              )}
            </div>
            <div className="mono" style={{ fontSize: 12 }}>{failureRecovery.message}</div>
            <ul className="rv-ddl-recovery-list">
              {failureRecovery.recoverySteps.map((step, idx) => (
                <li key={idx}>{step}</li>
              ))}
            </ul>
            <div style={{ display: 'inline-flex', gap: 8 }}>
              <button type="button" className="btn rv-btn-xs" onClick={onRunDryRun}>
                重新 Dry-Run 生成新计划
              </button>
              {failureRecovery.planRetained && plan && gate?.canExecute && (
                <button
                  type="button"
                  className="btn btn-primary rv-btn-xs"
                  onClick={() => onExecutePlan(plan.planId, confirmedTableName)}
                >
                  重试执行原计划
                </button>
              )}
            </div>
          </div>
        )}

        {/* Migration Plan Preview */}
        {plan && (
          <div className="rv-history-item" style={{ gap: 10 }}>
            <div className="rv-palette-header" style={{ padding: '0 0 8px', borderBottom: '1px solid var(--border-subtle)' }}>
              <div className="rv-history-meta mono" style={{ flexWrap: 'wrap' }}>
                <span className="rv-status-pill rv-status-completed">PLAN {plan.planId.slice(0, 8)}</span>
                <span>{plan.sourceEngine} → {plan.targetEngine}</span>
                <span>Conn: {plan.connId ?? connId} · Gen #{plan.generation ?? generation}</span>
                {plan.schemaHash && <span>Hash: {plan.schemaHash}</span>}
                {ttlRemainingSec != null && <span>TTL: {ttlRemainingSec}s</span>}
                <span className={plan.executable ? 'ok' : 'warn'}>
                  {plan.executable ? 'EXECUTABLE' : 'NON-EXECUTABLE (需手动重建或跨引擎)'}
                </span>
              </div>
              {plan.statements.length > 0 && (
                <button type="button" className="btn" onClick={copyAllDdl}>
                  <IconCopy size={12} />
                  <span>复制 DDL</span>
                </button>
              )}
            </div>

            {plan.diffSummary && plan.diffSummary.length > 0 && (
              <div className="rv-ddl-diff-box mono">
                <div className="rv-muted" style={{ fontSize: 11, marginBottom: 4 }}>
                  结构变更前后对象级 Diff ({plan.diffSummary.length} 项):
                </div>
                {plan.diffSummary.map((line, i) => (
                  <div
                    key={i}
                    className={
                      line.startsWith('+')
                        ? 'ok'
                        : line.startsWith('-')
                          ? 'danger'
                          : 'warn'
                    }
                  >
                    {line}
                  </div>
                ))}
              </div>
            )}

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

            {gate?.reason === 'PLAN_EXPIRED' && (
              <div className="rv-warn-banner mono">
                <IconAlertTriangle size={13} />
                <span>迁移计划已超过 TTL，请重新点击 Dry-Run 生成新计划。</span>
              </div>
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
                onClick={() => onExecutePlan(plan.planId, confirmedTableName)}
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
