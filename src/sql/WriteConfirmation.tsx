import './writeConfirmation.css';
import { useEffect, useRef, useState } from 'react';
import { decideWrite, usePendingWrites, type PendingWrite } from '../ipc/writeConfirmation';
import { useWorkspaceStore } from '../store/workspace';

export function WriteConfirmation() {
  const pending = usePendingWrites((items) => items[0]);
  return pending ? <Prompt key={pending.id} item={pending} /> : null;
}

function Prompt({ item }: { item: PendingWrite }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [input, setInput] = useState('');
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const connection = useWorkspaceStore((s) => s.connections.byId[item.connId]);
  const tab = useWorkspaceStore((s) => s.tabs.tabs.find((t) => t.id === item.ownerId));
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => { window.clearInterval(timer); el.close(); };
  }, []);
  const remaining = Math.max(0, Math.ceil((item.expires - now) / 1000));
  const decide = async (rows: string | null) => {
    if (busy) return;
    setBusy(true);
    try { await decideWrite(item.id, rows); }
    catch { setError('未能发送确认，请核对事务状态。'); setBusy(false); }
  };
  return (
    <dialog ref={dialog} className="rv-row-confirm" aria-labelledby="write-confirm-title"
      onCancel={(e) => { e.preventDefault(); void decide(null); }}>
      <h3 id="write-confirm-title">确认提交 {item.rows} 行变更</h3>
      <p>{connection?.name ?? item.connId} · {tab?.title ?? item.ownerId}</p>
      <p>累计影响行数超过设定的 {item.limit} 行。请核对后输入实际行数 <strong>{item.rows}</strong>。</p>
      {item.sql && <pre className="mono">{item.sql}</pre>}
      <input className="rv-input mono" autoFocus aria-label="实际影响行数" inputMode="numeric"
        value={input} onChange={(e) => setInput(e.target.value)} />
      <p role="status">{error || (busy ? '正在处理…' : `${remaining} 秒内未确认，${item.manual ? '保留手动事务，不提交' : '自动回滚整笔事务'}。`)}</p>
      <div className="rv-modal-footer">
        <button className="btn" type="button" disabled={busy} onClick={() => void decide(null)}>
          {item.manual ? '暂不提交' : '取消并回滚'}
        </button>
        <button className="btn btn-danger" type="button" disabled={busy || !remaining || input !== item.rows}
          onClick={() => void decide(input)}>确认提交</button>
      </div>
    </dialog>
  );
}
