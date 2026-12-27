import React, { useState } from 'react';
import { IconAlertTriangle, IconUnlock, IconX } from '../components/Icons';
import { toast } from '../components/Toast';
import { formatIpcError, unlockProdConnection } from '../ipc/query_v1';
import { useSettingsStore } from '../store/settings';
import { useWorkspaceStore } from '../store/workspace';

export interface UnlockProdModalProps {
  connId: string;
  connName: string;
  generation: number;
  ownerId: string;
  onClose: () => void;
}

export const UnlockProdModal: React.FC<UnlockProdModalProps> = ({
  connId,
  connName,
  generation,
  ownerId,
  onClose,
}) => {
  const defaultTtlSeconds = useSettingsStore((s) => s.settings.prodUnlockDefaultTtlSeconds);
  const [ttlSeconds, setTtlSeconds] = useState<number>(() =>
    Math.min(900, Math.max(60, defaultTtlSeconds || 900)),
  );
  const [ticket, setTicket] = useState('');
  const [reason, setReason] = useState('');
  const [reauthToken, setReauthToken] = useState('');
  const [gridWrite, setGridWrite] = useState(true);
  const [sqlWrite, setSqlWrite] = useState(true);
  const [ddl, setDdl] = useState(false);
  const [allowImport, setAllowImport] = useState(false);
  const [exportUnmasked, setExportUnmasked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyBackendCapability = useWorkspaceStore((s) => s.applyBackendCapability);
  const hasScope = gridWrite || sqlWrite || ddl || allowImport || exportUnmasked;
  const canSubmit =
    !submitting &&
    hasScope &&
    ticket.trim().length >= 3 &&
    reason.trim().length >= 3 &&
    reauthToken.trim().length > 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const resp = await unlockProdConnection({
        connId,
        generation,
        ownerId,
        ticket: ticket.trim(),
        reason: reason.trim(),
        reauthToken: reauthToken.trim(),
        scopes: {
          gridWrite,
          sqlWrite,
          ddl,
          import: allowImport,
          exportUnmasked,
        },
        ttlSeconds,
      });
      applyBackendCapability(resp);
      setReauthToken('');
      const mins = Math.max(1, Math.round(resp.expiresInSeconds / 60));
      toast.warn(`PROD 已临时解锁 ${mins} 分钟（审计 ${resp.auditId.slice(0, 8)}）`);
      onClose();
    } catch (err) {
      setError(formatIpcError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <form
        className="rv-command-palette"
        role="dialog"
        aria-modal="true"
        aria-label={`生产环境临时解锁 · ${connName}`}
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="rv-palette-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <IconUnlock size={14} className="warn" />
            <span>生产环境临时解锁 · {connName}</span>
          </span>
          <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭">
            <IconX size={14} />
          </button>
        </div>
        <div className="rv-modal-body">
          <div className="rv-warn-banner">
            <IconAlertTriangle size={14} />
            <span>
              由 Rust 内核校验 OS Keyring 与代次（Gen #{generation}），签发最长 15 分钟的单调时钟写能力并写入 AEAD 审计；到期或重连自动复锁。
            </span>
          </div>

          <div className="rv-form-row">
            <label className="rv-field">
              <span>工单编号（≥ 3 字符）</span>
              <input
                className="rv-input mono"
                value={ticket}
                onChange={(e) => setTicket(e.target.value)}
                placeholder="INC-2026-8841"
              />
            </label>
            <label className="rv-field">
              <span>二次认证口令 / 令牌</span>
              <input
                className="rv-input mono"
                type="password"
                value={reauthToken}
                onChange={(e) => setReauthToken(e.target.value)}
                placeholder="输入二次认证凭证"
              />
            </label>
          </div>

          <label className="rv-field">
            <span>操作理由（≥ 3 字符）</span>
            <input
              className="rv-input"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="简述本次生产变更原因"
            />
          </label>

          <div className="rv-field">
            <span>最小权限范围（Scopes）</span>
            <div className="rv-grid-toolbar-group" style={{ gap: 12, paddingTop: 2 }}>
              <label className="rv-inline-label">
                <input type="checkbox" checked={gridWrite} onChange={(e) => setGridWrite(e.target.checked)} />
                <span>网格写回</span>
              </label>
              <label className="rv-inline-label">
                <input type="checkbox" checked={sqlWrite} onChange={(e) => setSqlWrite(e.target.checked)} />
                <span>SQL 写入</span>
              </label>
              <label className="rv-inline-label">
                <input type="checkbox" checked={ddl} onChange={(e) => setDdl(e.target.checked)} />
                <span>DDL 变更</span>
              </label>
              <label className="rv-inline-label">
                <input type="checkbox" checked={allowImport} onChange={(e) => setAllowImport(e.target.checked)} />
                <span>CSV 导入</span>
              </label>
              <label className="rv-inline-label">
                <input
                  type="checkbox"
                  checked={exportUnmasked}
                  onChange={(e) => setExportUnmasked(e.target.checked)}
                />
                <span>明文导出</span>
              </label>
            </div>
          </div>

          <div className="rv-field">
            <span>临时解锁时长（Rust 硬上限 15 分钟）</span>
            <div className="rv-segmented" style={{ alignSelf: 'flex-start' }}>
              {[
                { sec: 300, label: '5 分钟' },
                { sec: 600, label: '10 分钟' },
                { sec: 900, label: '15 分钟' },
              ].map((opt) => (
                <button
                  key={opt.sec}
                  type="button"
                  className={`rv-seg-btn ${ttlSeconds === opt.sec ? 'is-active' : ''}`}
                  onClick={() => setTtlSeconds(opt.sec)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {error && <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>{error}</div>}

          <div className="rv-modal-actions">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
              <IconUnlock size={13} />
              <span>{submitting ? '校验中...' : `申请 ${Math.round(ttlSeconds / 60)} 分钟写能力`}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
