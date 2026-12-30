import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { SchemaSnapshotDto } from '../ipc/query_v1';
import type { ConnectionState, ConnectionView } from '../store/connection';
import {
  IconActivity,
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconEdit,
  IconLock,
  IconRefresh,
  IconShield,
  IconUnlock,
  IconX,
} from './Icons';

export interface ConnectionDiagnosticsPopoverProps {
  id?: string;
  connection: ConnectionView;
  connectionState: ConnectionState;
  generation: number;
  effectiveReadOnly: boolean;
  isProdUnlocked?: boolean;
  schemaSnapshot?: SchemaSnapshotDto;
  lastSecurityNotice?: string | null;
  onClose: () => void;
  onRefreshSchema: () => void;
  onReconnect: () => void;
  onEditConnection?: () => void;
  onCopySuccess?: (message: string) => void;
}

function getEngineLabel(engine: ConnectionView['engine']): string {
  if (engine === 'mysql') return 'MySQL';
  if (engine === 'postgres') return 'PostgreSQL';
  return 'SQLite';
}

function getStateMeta(state: ConnectionState): {
  label: string;
  tone: 'ok' | 'warn' | 'danger' | 'muted';
} {
  switch (state) {
    case 'ready':
      return { label: '已连接', tone: 'ok' };
    case 'connecting':
      return { label: '连接中...', tone: 'warn' };
    case 'degraded':
      return { label: '已断开', tone: 'danger' };
    case 'closed':
    default:
      return { label: '未连接', tone: 'muted' };
  }
}

function formatConnectionTarget(conn: ConnectionView): string {
  if (conn.engine === 'sqlite') {
    return conn.database || '本地 SQLite';
  }
  const hostPart = conn.host
    ? conn.port
      ? `${conn.host}:${conn.port}`
      : conn.host
    : null;
  if (hostPart && conn.database) {
    return `${hostPart} / ${conn.database}`;
  }
  return hostPart || conn.database || '未配置目标';
}

/**
 * Replaces redundant raw connection UUID inside security/lifecycle event notices
 * so the callout reads cleanly without breaking mid-hex across lines.
 */
function formatEventNotice(notice: string, conn: ConnectionView): string {
  if (!conn.id) return notice;
  const escapedId = conn.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactPrefix = new RegExp(`连接\\s+${escapedId}`, 'g');
  if (exactPrefix.test(notice)) {
    return notice.replace(exactPrefix, `当前连接（${conn.name}）`);
  }
  if (notice.includes(conn.id)) {
    return notice.split(conn.id).join(conn.name);
  }
  return notice;
}

export const ConnectionDiagnosticsPopover: React.FC<ConnectionDiagnosticsPopoverProps> = ({
  id = 'rv-status-conn-dialog',
  connection,
  connectionState,
  generation,
  effectiveReadOnly,
  isProdUnlocked = false,
  schemaSnapshot,
  lastSecurityNotice,
  onClose,
  onRefreshSchema,
  onReconnect,
  onEditConnection,
  onCopySuccess,
}) => {
  const [copiedId, setCopiedId] = useState(false);
  const [copiedReport, setCopiedReport] = useState(false);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const reportTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      if (reportTimerRef.current) window.clearTimeout(reportTimerRef.current);
    };
  }, []);

  const stateMeta = getStateMeta(connectionState);
  const envClass = `rv-env-${connection.environment.toLowerCase()}`;
  const engineLabel = getEngineLabel(connection.engine);
  const targetLabel = formatConnectionTarget(connection);
  const tableCount = schemaSnapshot?.tables.length ?? 0;
  const viewCount = schemaSnapshot?.views?.length ?? 0;
  const indexCount = schemaSnapshot?.indexes?.length ?? 0;

  const handleCopyId = useCallback(() => {
    void navigator.clipboard?.writeText(connection.id).then(() => {
      setCopiedId(true);
      onCopySuccess?.('已复制连接 ID');
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(false), 1600);
    });
  }, [connection.id, onCopySuccess]);

  const handleCopyDiagnostics = useCallback(() => {
    const lines = [
      `连接名称: ${connection.name}`,
      `引擎 / 环境: ${engineLabel} (${connection.environment})`,
      `连接目标: ${targetLabel}`,
      `连接状态: ${stateMeta.label}`,
      `读写权限: ${effectiveReadOnly ? '只读' : isProdUnlocked ? '临时可读写 (PROD)' : '可读写'}`,
      `连接 ID: ${connection.id}`,
      `连接代次: #${generation}`,
      schemaSnapshot
        ? `已加载元数据: ${tableCount} 张表${viewCount > 0 ? ` / ${viewCount} 视图` : ''}${indexCount > 0 ? ` / ${indexCount} 索引` : ''}`
        : '已加载元数据: 未加载',
      connection.lastError
        ? `最近异常: [${connection.lastError.code}] ${connection.lastError.summary}${
            connection.lastError.detail &&
            connection.lastError.detail !== connection.lastError.summary
              ? ` (${connection.lastError.detail})`
              : ''
          }`
        : null,
      lastSecurityNotice ? `最近事件: ${lastSecurityNotice}` : null,
    ].filter(Boolean);

    void navigator.clipboard?.writeText(lines.join('\n')).then(() => {
      setCopiedReport(true);
      onCopySuccess?.('已复制连接诊断摘要');
      if (reportTimerRef.current) window.clearTimeout(reportTimerRef.current);
      reportTimerRef.current = window.setTimeout(() => setCopiedReport(false), 1600);
    });
  }, [
    connection.environment,
    connection.id,
    connection.lastError,
    connection.name,
    effectiveReadOnly,
    engineLabel,
    generation,
    indexCount,
    isProdUnlocked,
    lastSecurityNotice,
    onCopySuccess,
    schemaSnapshot,
    stateMeta.label,
    tableCount,
    targetLabel,
    viewCount,
  ]);

  const readableNotice = lastSecurityNotice
    ? formatEventNotice(lastSecurityNotice, connection)
    : null;

  return (
    <div
      id={id}
      className="rv-status-conn-popover"
      role="dialog"
      aria-labelledby={`${id}-title`}
    >
      {/* Top Header */}
      <div className="rv-diag-head">
        <div className="rv-diag-head-left">
          <IconActivity size={13} className="rv-diag-head-icon" />
          <strong id={`${id}-title`} className="rv-diag-title">
            连接诊断信息
          </strong>
        </div>
        <div className="rv-diag-head-right">
          <span className={`rv-diag-state-pill is-${stateMeta.tone}`}>
            <span className="rv-diag-state-dot" aria-hidden="true" />
            <span>{stateMeta.label}</span>
          </span>
          <button
            ref={closeBtnRef}
            type="button"
            className="rv-diag-close-btn"
            onClick={onClose}
            aria-label="关闭连接诊断信息"
            title="关闭 (Esc)"
          >
            <IconX size={12} />
          </button>
        </div>
      </div>

      {/* Identity Hero Strip */}
      <div className="rv-diag-hero">
        <div className="rv-diag-hero-top">
          <span className={`rv-env-dot ${envClass}`} aria-hidden="true" />
          <span className="rv-diag-conn-name" title={connection.name}>
            {connection.name}
          </span>
          <span className={`rv-env-tag mono ${envClass}`}>{connection.environment}</span>
        </div>
        <div className="rv-diag-hero-sub">
          <span className="rv-diag-engine-chip">{engineLabel}</span>
          <span className="rv-diag-target mono" title={targetLabel}>
            {targetLabel}
          </span>
          {connection.useTls && <span className="rv-diag-proto-chip mono">TLS</span>}
          {connection.ssh?.enabled && <span className="rv-diag-proto-chip mono">SSH</span>}
        </div>
      </div>

      {/* Structured Key-Value Metadata Grid */}
      <dl className="rv-diag-kv">
        <div className="rv-diag-kv-row">
          <dt>连接 ID</dt>
          <dd className="rv-diag-id-cell">
            <code className="rv-diag-id-code mono" title={connection.id}>
              {connection.id}
            </code>
            <button
              type="button"
              className={`rv-diag-inline-copy ${copiedId ? 'is-copied' : ''}`}
              onClick={handleCopyId}
              aria-label="复制连接 ID"
              title={copiedId ? '已复制' : '复制连接 ID'}
            >
              {copiedId ? <IconCheck size={11} /> : <IconCopy size={11} />}
            </button>
          </dd>
        </div>

        <div className="rv-diag-kv-row">
          <dt>读写模式</dt>
          <dd>
            <span
              className={`rv-diag-mode-badge ${
                effectiveReadOnly ? 'is-ro' : isProdUnlocked ? 'is-temp-rw' : 'is-rw'
              }`}
            >
              {effectiveReadOnly ? <IconLock size={11} /> : <IconUnlock size={11} />}
              <span>
                {effectiveReadOnly
                  ? '只读保护'
                  : isProdUnlocked
                    ? '临时可读写'
                    : '可读写'}
              </span>
            </span>
          </dd>
        </div>

        <div className="rv-diag-kv-row">
          <dt>连接代次</dt>
          <dd className="rv-diag-mono-val mono">#{generation}</dd>
        </div>

        <div className="rv-diag-kv-row">
          <dt>表元数据</dt>
          <dd className="rv-diag-meta-val">
            {schemaSnapshot ? (
              <>
                <span className="rv-diag-mono-val mono">{tableCount} 张表</span>
                {(viewCount > 0 || indexCount > 0) && (
                  <span className="rv-diag-meta-sub mono">
                    {viewCount > 0 ? ` · ${viewCount} 视图` : ''}
                    {indexCount > 0 ? ` · ${indexCount} 索引` : ''}
                  </span>
                )}
              </>
            ) : (
              <span className="rv-muted">
                {connectionState === 'ready' ? '尚未加载' : '连接后自动加载'}
              </span>
            )}
          </dd>
        </div>
      </dl>

      {/* Connection Error Callout (when degraded/failed) */}
      {connection.lastError && (
        <div className="rv-diag-callout is-danger" role="status">
          <div className="rv-diag-callout-head">
            <IconAlertTriangle size={12} />
            <span>连接异常</span>
            {connection.lastError.code && (
              <code className="rv-diag-callout-code mono">{connection.lastError.code}</code>
            )}
          </div>
          <p className="rv-diag-callout-body">{connection.lastError.summary}</p>
          {connection.lastError.detail &&
            connection.lastError.detail !== connection.lastError.summary && (
              <p className="rv-diag-callout-detail mono">
                {connection.lastError.detail}
              </p>
            )}
        </div>
      )}

      {/* Recent Event Callout */}
      {readableNotice && (
        <div className="rv-diag-callout is-info" title={lastSecurityNotice ?? undefined}>
          <div className="rv-diag-callout-head">
            <IconShield size={12} />
            <span>最近事件</span>
          </div>
          <p className="rv-diag-callout-body">{readableNotice}</p>
        </div>
      )}

      {/* Quick Actions Footer */}
      <div className="rv-diag-footer">
        <button
          type="button"
          className="rv-diag-action-btn"
          onClick={handleCopyDiagnostics}
        >
          {copiedReport ? <IconCheck size={12} /> : <IconCopy size={12} />}
          <span>{copiedReport ? '已复制' : '复制诊断'}</span>
        </button>

        <div className="rv-diag-footer-right">
          {onEditConnection && (
            <button
              type="button"
              className="rv-diag-action-btn"
              onClick={() => {
                onClose();
                onEditConnection();
              }}
            >
              <IconEdit size={12} />
              <span>编辑</span>
            </button>
          )}
          {connectionState === 'ready' ? (
            <button
              type="button"
              className="rv-diag-action-btn is-primary"
              onClick={onRefreshSchema}
            >
              <IconRefresh size={12} />
              <span>刷新元数据</span>
            </button>
          ) : (
            <button
              type="button"
              className="rv-diag-action-btn is-primary"
              disabled={connectionState === 'connecting'}
              onClick={onReconnect}
            >
              <IconRefresh size={12} />
              <span>{connectionState === 'connecting' ? '连接中...' : '打开连接'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
