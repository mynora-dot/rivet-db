import React, { useMemo, useState } from 'react';
import {
  IconAlertTriangle,
  IconCopy,
  IconGitCompare,
  IconTerminal,
  IconTransfer,
  IconZap,
} from '../components/Icons';
import { CustomSelect } from '../components/Select';
import { toast } from '../components/Toast';
import {
  formatIpcError,
  runSchemaDiff,
  type SchemaDiffReportDto,
} from '../ipc/query_v1';
import type { ConnectionView } from '../store/connection';

export interface SchemaDiffViewProps {
  connections: ConnectionView[];
  generationById: Record<string, number>;
  defaultSourceId: string;
  onLoadSqlInTarget: (targetConnId: string, sql: string) => void;
}

const KIND_BADGE: Record<string, { label: string; cls: string }> = {
  added: { label: '+ ADD', cls: 'rv-status-completed' },
  removed: { label: '- DROP', cls: 'rv-status-failed' },
  modified: { label: '~ MOD', cls: 'rv-status-cancelled' },
  unchanged: { label: '= SAME', cls: '' },
  typeChanged: { label: '~ TYPE', cls: 'rv-status-cancelled' },
  nullabilityChanged: { label: '~ NULL', cls: 'rv-status-cancelled' },
  primaryKeyChanged: { label: '~ PK', cls: 'rv-status-cancelled' },
};

export const SchemaDiffView: React.FC<SchemaDiffViewProps> = ({
  connections,
  generationById,
  defaultSourceId,
  onLoadSqlInTarget,
}) => {
  const [sourceId, setSourceId] = useState(defaultSourceId || connections[0]?.id || '');
  const [targetId, setTargetId] = useState(
    connections.find((c) => c.id !== defaultSourceId)?.id ?? defaultSourceId ?? '',
  );
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<SchemaDiffReportDto | null>(null);

  const connOptions = useMemo(
    () =>
      connections.map((c) => ({
        value: c.id,
        label: `${c.name} (${c.engine.toUpperCase()} · ${c.environment})`,
      })),
    [connections],
  );

  const handleCompare = async () => {
    if (!sourceId || !targetId) return;
    setRunning(true);
    setError(null);
    try {
      const res = await runSchemaDiff({
        sourceConnId: sourceId,
        sourceGeneration: generationById[sourceId] ?? 1,
        targetConnId: targetId,
        targetGeneration: generationById[targetId] ?? 1,
      });
      setReport(res);
      if (res.mode === 'reportOnlyCrossEngine') {
        toast.warn('跨引擎比对仅生成结构差异报告（已禁用 DDL 执行）');
      } else {
        toast.success(
          `结构比对完成：新增 ${res.summary.addedTables} / 修改 ${res.summary.modifiedTables} / 移除 ${res.summary.removedTables}`,
        );
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setError(msg);
      toast.error(`结构比对失败: ${msg}`);
    } finally {
      setRunning(false);
    }
  };

  const handleSwap = () => {
    setSourceId(targetId);
    setTargetId(sourceId);
    setReport(null);
  };

  const fullMigrationSql = useMemo(() => {
    if (!report || report.statements.length === 0) return '';
    return report.statements.map((s) => s.sql).join('\n\n');
  }, [report]);

  // Strict T4-02 invariant: cross-engine diffs NEVER allow loading executable SQL into target console!
  const canLoadIntoTargetConsole = Boolean(
    report &&
      report.mode === 'executableSameEngine' &&
      report.sourceEngine === report.targetEngine &&
      report.executable &&
      report.statements.length > 0,
  );

  return (
    <div className="rv-sql-workspace">
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          <IconGitCompare size={14} />
          <strong>结构比对</strong>
          <span className="rv-grid-tb-sep" aria-hidden="true" />
          <span className="rv-muted">源端</span>
          <CustomSelect
            style={{ width: 268 }}
            ariaLabel="源连接"
            value={sourceId}
            options={connOptions}
            onChange={(v) => {
              setSourceId(v);
              setReport(null);
            }}
          />
          <button type="button" className="rv-icon-btn" title="互换源端与目标端" onClick={handleSwap}>
            <IconTransfer size={13} />
          </button>
          <span className="rv-muted">目标端</span>
          <CustomSelect
            style={{ width: 268 }}
            ariaLabel="目标连接"
            value={targetId}
            options={connOptions}
            onChange={(v) => {
              setTargetId(v);
              setReport(null);
            }}
          />
        </div>

        <button
          type="button"
          className="btn btn-primary"
          disabled={running || !sourceId || !targetId}
          onClick={() => void handleCompare()}
        >
          <IconZap size={13} />
          <span>{running ? '比对中...' : '开始结构比对'}</span>
        </button>
      </div>

      {error && <div className="rv-error-banner mono">{error}</div>}

      <div className="rv-history-list" style={!report ? { justifyContent: 'center' } : undefined}>
        {!report ? (
          <div className="rv-grid-empty" style={{ minHeight: 240 }}>
            <IconGitCompare size={26} />
            <strong style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
              选择源端与目标端连接并点击「开始结构比对」
            </strong>
            <span className="rv-muted">
              同引擎将自动生成方言安全的迁移计划（危险 DROP 默认注释）；跨引擎严格返回只读差异报告
            </span>
          </div>
        ) : (
          <>
            <div className="rv-history-item">
              <div className="rv-palette-header" style={{ padding: 0, borderBottom: 0 }}>
                <div className="rv-history-meta mono">
                  <span
                    className={`rv-status-pill ${
                      report.mode === 'executableSameEngine'
                        ? 'rv-status-completed'
                        : 'rv-status-cancelled'
                    }`}
                  >
                    {report.mode === 'executableSameEngine'
                      ? 'SAME-ENGINE MIGRATION'
                      : 'CROSS-ENGINE REPORT ONLY'}
                  </span>
                  <span>
                    {report.sourceEngine} → {report.targetEngine}
                  </span>
                  <span className="ok">+{report.summary.addedTables} 新增</span>
                  <span className="warn">~{report.summary.modifiedTables} 修改</span>
                  <span className="danger">-{report.summary.removedTables} 移除</span>
                  <span>={report.summary.unchangedTables} 一致</span>
                  {(report.objectDiffs?.length ?? 0) > 0 && (
                    <span className="rv-muted">
                      · 对象差异 {report.objectDiffs?.length ?? 0}
                    </span>
                  )}
                </div>

                <div className="rv-grid-toolbar-group">
                  {fullMigrationSql && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        void navigator.clipboard
                          ?.writeText(fullMigrationSql)
                          .then(() => toast.success('已复制迁移 SQL'))
                          .catch(() => toast.warn('无法访问剪贴板'));
                      }}
                    >
                      <IconCopy size={12} />
                      <span>复制迁移 SQL</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!canLoadIntoTargetConsole}
                    title={
                      report.mode === 'reportOnlyCrossEngine'
                        ? '跨引擎比对仅输出差异报告，禁止载入目标 SQL 控制台'
                        : '载入目标 SQL 控制台'
                    }
                    onClick={() => onLoadSqlInTarget(targetId, fullMigrationSql)}
                  >
                    <IconTerminal size={12} />
                    <span>载入目标 SQL 控制台</span>
                  </button>
                </div>
              </div>

              {report.warnings.map((w, i) => (
                <div
                  key={`${w.code}-${i}`}
                  className={w.severity === 'danger' ? 'rv-error-banner mono' : 'rv-warn-banner mono'}
                >
                  <IconAlertTriangle size={13} />
                  <span>
                    [{w.severity.toUpperCase()} · {w.code}] {w.message}
                  </span>
                </div>
              ))}
            </div>

            {report.tableDiffs.map((td) => {
              const badge = KIND_BADGE[td.kind] ?? { label: td.kind, cls: '' };
              return (
                <div key={td.tableName} className="rv-history-item">
                  <div className="rv-history-meta mono">
                    <span className={`rv-status-pill ${badge.cls}`}>{badge.label}</span>
                    <strong style={{ color: 'var(--text-primary)', fontSize: 12.5 }}>
                      {td.tableName}
                    </strong>
                    <span>
                      {td.columnDiffs.length} 列差异 · {td.fkDiffs.length} 外键差异
                    </span>
                  </div>

                  {td.columnDiffs.map((cd, i) => {
                    const cb = KIND_BADGE[cd.kind] ?? { label: cd.kind, cls: '' };
                    return (
                      <div
                        key={`${cd.columnName}-${i}`}
                        className="rv-history-meta mono"
                        style={{ paddingLeft: 12 }}
                      >
                        <span className={`rv-status-pill ${cb.cls}`}>{cb.label}</span>
                        <span style={{ color: 'var(--text-primary)' }}>{cd.columnName}</span>
                        {cd.targetDetail && <span className="rv-muted">目标: {cd.targetDetail}</span>}
                        {cd.sourceDetail && <span className="ok">源端: {cd.sourceDetail}</span>}
                      </div>
                    );
                  })}

                  {td.fkDiffs.map((fk, i) => (
                    <div
                      key={`${fk.fromColumn}-${i}`}
                      className="rv-history-meta mono"
                      style={{ paddingLeft: 12 }}
                    >
                      <span
                        className={`rv-status-pill ${
                          fk.kind === 'added' ? 'rv-status-completed' : 'rv-status-failed'
                        }`}
                      >
                        {fk.kind === 'added' ? '+ FK' : '- FK'}
                      </span>
                      <span>
                        {fk.fromColumn} → {fk.toTable}({fk.toColumn})
                      </span>
                    </div>
                  ))}
                </div>
              );
            })}

            {(report.objectDiffs?.length ?? 0) > 0 && (
              <div className="rv-history-item" style={{ gap: 6 }}>
                <div className="rv-history-meta mono">
                  <strong style={{ color: 'var(--text-primary)' }}>
                    非表对象差异（Views / Indexes / Triggers / Routines · {report.objectDiffs?.length}）
                  </strong>
                </div>
                {report.objectDiffs!.map((od, i) => {
                  const badge = KIND_BADGE[od.diffKind] ?? { label: od.diffKind, cls: '' };
                  return (
                    <div
                      key={`${od.kind}-${od.schema ?? ''}-${od.name}-${i}`}
                      className="rv-history-meta mono"
                      style={{ paddingLeft: 12 }}
                    >
                      <span className={`rv-status-pill ${badge.cls}`}>{badge.label}</span>
                      <span className="rv-muted">{od.kind.toUpperCase()}</span>
                      <strong style={{ color: 'var(--text-primary)' }}>
                        {od.schema ? `${od.schema}.` : ''}
                        {od.name}
                      </strong>
                    </div>
                  );
                })}
              </div>
            )}

            {report.statements.length > 0 && (
              <div className="rv-history-item" style={{ gap: 8 }}>
                <div className="rv-history-meta mono">
                  <strong style={{ color: 'var(--text-primary)' }}>
                    生成的同引擎迁移脚本（{report.statements.length} 条）
                  </strong>
                </div>
                {report.statements.map((st, idx) => (
                  <div key={idx} className="rv-ddl-block">
                    <div className="rv-history-meta mono">
                      <span>锁影响: {st.lockImpact}</span>
                      {st.destructive && <span className="danger">DESTRUCTIVE</span>}
                      {st.commentedOut && <span className="warn">COMMENTED BY DEFAULT</span>}
                    </div>
                    <pre className="rv-history-sql mono" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                      {st.sql}
                    </pre>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
