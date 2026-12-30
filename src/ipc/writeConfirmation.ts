import { Channel, invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';

interface WritePrompt {
  id: string;
  rows: string;
  limit: number;
  manual: boolean;
  timeoutSecs: number;
}

export interface PendingWrite extends WritePrompt {
  connId: string;
  ownerId: string;
  sql?: string;
  expires: number;
}

export const usePendingWrites = create<PendingWrite[]>(() => []);

export async function confirmableWrite<T>(
  command: 'sql_execute_write' | 'sql_tx_commit',
  request: { connId: string; ownerId: string; sql?: string },
  mode?: 'single' | 'script',
): Promise<T> {
  const onConfirm = new Channel<WritePrompt>();
  let pending: PendingWrite | undefined;
  let finished = false;
  onConfirm.onmessage = (prompt) => {
    if (finished || pending) return;
    const entry = { ...prompt, connId: request.connId, ownerId: request.ownerId,
      sql: request.sql, expires: Date.now() + prompt.timeoutSecs * 1000 };
    pending = entry;
    usePendingWrites.setState((items) => [...items, entry], true);
  };
  try {
    return await invoke<T>(command, { request, mode, onConfirm });
  } finally {
    finished = true;
    if (pending) usePendingWrites.setState((items) => items.filter((item) => item !== pending), true);
  }
}

export function decideWrite(id: string, rows: string | null) {
  return invoke<void>('sql_write_decide', { id, rows });
}
