import React, { useState } from 'react';
import { unlockProdConnection } from '../ipc/query_v1';
import { useWorkspaceStore } from '../store/workspace';

export interface UnlockProdModalProps {
  connId: string;
  connName: string;
  generation: number;
  ownerId: string;
  onClose: () => void;
}

/**
 * UI surface for requesting a backend-issued `WriteCapability`.
 * Never grants write permissions locally; submits ticket + reason + reauth to Rust `conn_unlock_prod`.
 */
export const UnlockProdModal: React.FC<UnlockProdModalProps> = ({
  connId,
  connName,
  generation,
  ownerId,
  onClose,
}) => {
  const [ticket, setTicket] = useState('');
  const [reason, setReason] = useState('');
  const [reauthToken, setReauthToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyBackendCapability = useWorkspaceStore((s) => s.applyBackendCapability);
  const canSubmit =
    !submitting &&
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
        ttlSeconds: 900,
      });
      applyBackendCapability(resp);
      setReauthToken('');
      onClose();
    } catch (err) {
      const msg =
        typeof err === 'object' && err && 'message' in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <form
        className="rv-command-palette"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="rv-palette-header">
          <span>生产环境临时解锁（{connName} · Gen #{generation}）</span>
          <kbd className="mono">Esc</kbd>
        </div>
        <div className="rv-modal-body">
          <div className="rv-muted">
            将由 Rust Core 校验 OS Keyring 与代次并签发最长 15 分钟的单调时钟写能力；到期、断线或重连自动复锁。
          </div>
          <label className="rv-field">
            <span>工单编号（≥ 3 字符）</span>
            <input
              className="rv-input mono"
              value={ticket}
              onChange={(e) => setTicket(e.target.value)}
              placeholder="例如 INC-2026-8841"
            />
          </label>
          <label className="rv-field">
            <span>操作理由（≥ 3 字符）</span>
            <input
              className="rv-input"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="简述本次生产变更原因"
            />
          </label>
          <label className="rv-field">
            <span>二次认证口令 / 令牌</span>
            <input
              className="rv-input mono"
              type="password"
              value={reauthToken}
              onChange={(e) => setReauthToken(e.target.value)}
              placeholder="输入系统二次认证凭证"
            />
          </label>
          {error && <div className="rv-error-banner mono">{error}</div>}
          <div className="rv-modal-actions">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
              {submitting ? '校验中...' : '申请 15 分钟写能力'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
