import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildConnectionErrorReport,
  cleanConnectionErrorDetail,
} from '../connection/errorPresentation';
import type { ConnectionView } from '../store/connection';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconEdit,
  IconRotateCcw,
} from './Icons';

export interface ConnectionErrorCardProps {
  connection: ConnectionView;
  fallbackError?: string | null;
  isConnecting: boolean;
  onReconnect: () => void;
  onEdit: () => void;
}

export const ConnectionErrorCard: React.FC<ConnectionErrorCardProps> = ({
  connection,
  fallbackError,
  isConnecting,
  onReconnect,
  onEdit,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const diagnostic = connection.lastError ?? null;
  const summary =
    diagnostic?.summary ?? (connection.state === 'closed' ? '连接已断开' : '连接不可用');
  const rawDetail = diagnostic?.detail ?? fallbackError ?? '';
  const cleanDetail = cleanConnectionErrorDetail(rawDetail);
  const suggestions = diagnostic?.suggestions ?? [];
  const hasExpandableInfo =
    suggestions.length > 0 ||
    cleanDetail.length > 68 ||
    Boolean(diagnostic?.code && rawDetail);

  const handleCopy = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      const report = buildConnectionErrorReport(connection, diagnostic, fallbackError);
      void navigator.clipboard?.writeText(report).then(() => {
        setCopied(true);
        if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
      });
    },
    [connection, diagnostic, fallbackError],
  );

  return (
    <div
      className={`rv-tree-degraded-box ${isConnecting ? 'is-reconnecting' : ''} ${
        expanded ? 'is-expanded' : ''
      }`}
      role="status"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="rv-tree-degraded-head">
        <span className="rv-tree-degraded-title">
          <IconAlertTriangle size={12} className="rv-tree-degraded-icon" />
          <span className="rv-truncate" title={summary}>
            {summary}
          </span>
        </span>
        <button
          type="button"
          className={`rv-tree-degraded-copy ${copied ? 'is-copied' : ''}`}
          onClick={handleCopy}
          title={copied ? '已复制错误详情' : '复制错误详情'}
          aria-label="复制错误详情"
        >
          {copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
        </button>
      </div>

      {cleanDetail && (
        <p
          className={`rv-tree-degraded-detail mono ${expanded ? 'is-full' : ''}`}
          title={rawDetail || cleanDetail}
        >
          {cleanDetail}
        </p>
      )}

      {hasExpandableInfo && (
        <button
          type="button"
          className="rv-tree-degraded-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
          <span>
            {expanded
              ? '收起详情'
              : suggestions.length > 0
                ? '排查建议'
                : '查看详情'}
          </span>
        </button>
      )}

      {expanded && (
        <div className="rv-tree-degraded-extra">
          {diagnostic?.code && (
            <div className="rv-tree-degraded-code-row">
              <span className="rv-tree-degraded-meta-label">错误码</span>
              <code className="rv-tree-degraded-code mono">{diagnostic.code}</code>
            </div>
          )}
          {suggestions.length > 0 && (
            <ul className="rv-tree-degraded-tips">
              {suggestions.map((tip, idx) => (
                <li key={idx}>{tip}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="rv-tree-degraded-actions">
        <button
          type="button"
          className="rv-tree-degraded-btn is-primary"
          disabled={isConnecting}
          onClick={onReconnect}
        >
          <IconRotateCcw size={11} className={isConnecting ? 'rv-spin' : undefined} />
          <span>{isConnecting ? '连接中...' : '重新连接'}</span>
        </button>
        <button
          type="button"
          className="rv-tree-degraded-btn"
          onClick={onEdit}
        >
          <IconEdit size={11} />
          <span>编辑</span>
        </button>
      </div>
    </div>
  );
};
