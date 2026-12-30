import React, { useCallback, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { IconAlertTriangle, IconCheck, IconCopy, IconX, IconZap } from './Icons';

export type ToastKind = 'info' | 'success' | 'warn' | 'error';

export interface ToastAction {
  label: string;
  onClick: () => void;
  primary?: boolean;
}

export interface ToastPayload {
  title: string;
  badge?: string;
  description?: string;
  copyText?: string;
  actions?: ToastAction[];
  durationMs?: number;
}

export type ToastInput = string | ToastPayload;

export interface ToastItem {
  id: string;
  kind: ToastKind;
  message: string;
  title?: string;
  badge?: string;
  description?: string;
  copyText?: string;
  actions?: ToastAction[];
  durationMs: number;
}

interface ToastStore {
  items: ToastItem[];
  push: (kind: ToastKind, input: ToastInput, defaultDurationMs?: number) => string;
  dismiss: (id: string) => void;
}

let toastSeq = 0;

function normalizeToastInput(
  kind: ToastKind,
  input: ToastInput,
  defaultDurationMs: number,
): ToastItem {
  const id = `toast-${++toastSeq}`;
  if (typeof input === 'string') {
    return {
      id,
      kind,
      message: input,
      durationMs: defaultDurationMs,
    };
  }
  return {
    id,
    kind,
    message: input.description ? `${input.title}: ${input.description}` : input.title,
    title: input.title,
    badge: input.badge,
    description: input.description,
    copyText: input.copyText,
    actions: input.actions,
    durationMs: input.durationMs ?? defaultDurationMs,
  };
}

export const useToastStore = create<ToastStore>((set) => ({
  items: [],
  push: (kind, input, defaultDurationMs = 3600) => {
    const item = normalizeToastInput(kind, input, defaultDurationMs);
    set((s) => ({ items: [...s.items.slice(-3), item] }));
    return item.id;
  },
  dismiss: (id) => set((s) => ({ items: s.items.filter((t) => t.id !== id) })),
}));

export const toast = {
  info: (input: ToastInput) => useToastStore.getState().push('info', input, 3600),
  success: (input: ToastInput) => useToastStore.getState().push('success', input, 3600),
  warn: (input: ToastInput) => useToastStore.getState().push('warn', input, 4800),
  error: (input: ToastInput) =>
    useToastStore.getState().push('error', input, typeof input === 'string' ? 5600 : 7200),
};

const ToastCard: React.FC<{ item: ToastItem; onDismiss: (id: string) => void }> = ({
  item,
  onDismiss,
}) => {
  const [paused, setPaused] = useState(false);
  const [copied, setCopied] = useState(false);
  const remainingRef = useRef<number>(item.durationMs);
  const startedAtRef = useRef<number>(Date.now());
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    remainingRef.current = item.durationMs;
  }, [item.durationMs]);

  useEffect(() => {
    if (item.durationMs <= 0 || paused) return;
    startedAtRef.current = Date.now();
    const waitMs = Math.max(250, remainingRef.current);
    const timer = window.setTimeout(() => {
      onDismiss(item.id);
    }, waitMs);
    return () => {
      window.clearTimeout(timer);
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [item.durationMs, item.id, onDismiss, paused]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = useCallback(() => {
    if (!item.copyText) return;
    void navigator.clipboard?.writeText(item.copyText).then(() => {
      setCopied(true);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    });
  }, [item.copyText]);

  const isStructured = Boolean(item.title);
  const hasFooter = Boolean((item.actions && item.actions.length > 0) || item.copyText);

  return (
    <div
      className={`rv-toast rv-toast-${item.kind} ${isStructured ? 'is-structured' : ''}`}
      role={item.kind === 'error' || item.kind === 'warn' ? 'alert' : 'status'}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="rv-toast-icon" aria-hidden="true">
        {item.kind === 'success' ? (
          <IconCheck size={13} />
        ) : item.kind === 'warn' || item.kind === 'error' ? (
          <IconAlertTriangle size={13} />
        ) : (
          <IconZap size={13} />
        )}
      </span>

      {isStructured ? (
        <div className="rv-toast-body">
          <div className="rv-toast-head">
            <span className="rv-toast-title">{item.title}</span>
            {item.badge && (
              <span className="rv-toast-badge mono rv-truncate" title={item.badge}>
                {item.badge}
              </span>
            )}
          </div>
          {item.description && (
            <p className="rv-toast-desc" title={item.description}>
              {item.description}
            </p>
          )}
          {hasFooter && (
            <div className="rv-toast-actions">
              {item.actions?.map((action, idx) => (
                <button
                  key={`${action.label}-${idx}`}
                  type="button"
                  className={`rv-toast-action-btn ${action.primary ? 'is-primary' : ''}`}
                  onClick={() => {
                    onDismiss(item.id);
                    action.onClick();
                  }}
                >
                  {action.label}
                </button>
              ))}
              {item.copyText && (
                <button
                  type="button"
                  className={`rv-toast-action-btn is-copy ${copied ? 'is-copied' : ''}`}
                  onClick={handleCopy}
                  title="复制错误详情"
                >
                  {copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
                  <span>{copied ? '已复制' : '复制详情'}</span>
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <span className="rv-toast-msg">{item.message}</span>
      )}

      <button
        type="button"
        className="rv-toast-close"
        onClick={() => onDismiss(item.id)}
        aria-label="关闭提示"
        title="关闭"
      >
        <IconX size={12} />
      </button>
    </div>
  );
};

export const ToastContainer: React.FC = () => {
  const items = useToastStore((s) => s.items);
  const dismiss = useToastStore((s) => s.dismiss);

  if (items.length === 0) return null;

  return (
    <div className="rv-toast-stack" aria-live="polite">
      {items.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={dismiss} />
      ))}
    </div>
  );
};
