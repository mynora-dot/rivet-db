import React from 'react';
import { create } from 'zustand';
import { IconAlertTriangle, IconCheck, IconX, IconZap } from './Icons';

export type ToastKind = 'info' | 'success' | 'warn' | 'error';

export interface ToastItem {
  id: string;
  kind: ToastKind;
  message: string;
}

interface ToastStore {
  items: ToastItem[];
  push: (kind: ToastKind, message: string, durationMs?: number) => void;
  dismiss: (id: string) => void;
}

let toastSeq = 0;

export const useToastStore = create<ToastStore>((set) => ({
  items: [],
  push: (kind, message, durationMs = 3600) => {
    const id = `toast-${++toastSeq}`;
    set((s) => ({ items: [...s.items.slice(-3), { id, kind, message }] }));
    if (durationMs > 0) {
      window.setTimeout(() => {
        set((s) => ({ items: s.items.filter((t) => t.id !== id) }));
      }, durationMs);
    }
  },
  dismiss: (id) => set((s) => ({ items: s.items.filter((t) => t.id !== id) })),
}));

export const toast = {
  info: (msg: string) => useToastStore.getState().push('info', msg),
  success: (msg: string) => useToastStore.getState().push('success', msg),
  warn: (msg: string) => useToastStore.getState().push('warn', msg, 4800),
  error: (msg: string) => useToastStore.getState().push('error', msg, 5600),
};

export const ToastContainer: React.FC = () => {
  const items = useToastStore((s) => s.items);
  const dismiss = useToastStore((s) => s.dismiss);

  if (items.length === 0) return null;

  return (
    <div className="rv-toast-stack" role="status" aria-live="polite">
      {items.map((item) => (
        <div key={item.id} className={`rv-toast rv-toast-${item.kind}`}>
          <span className="rv-toast-icon">
            {item.kind === 'success' ? (
              <IconCheck size={14} />
            ) : item.kind === 'warn' || item.kind === 'error' ? (
              <IconAlertTriangle size={14} />
            ) : (
              <IconZap size={14} />
            )}
          </span>
          <span className="rv-toast-msg">{item.message}</span>
          <button
            type="button"
            className="rv-icon-btn-xs"
            onClick={() => dismiss(item.id)}
            aria-label="关闭提示"
          >
            <IconX size={12} />
          </button>
        </div>
      ))}
    </div>
  );
};
