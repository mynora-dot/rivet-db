import type { CapabilityScopeDto } from '../ipc/query_v1';

export type ModalKind = 'commandPalette' | 'connection' | 'export' | 'unlockProd' | 'ai' | 'settings';

export interface CapabilityView {
  token: string;
  connId: string;
  generation: number;
  scopes: CapabilityScopeDto;
  expiresAtMs: number;
  auditId: string;
  revoked: boolean;
}

/**
 * Frontend mirror of backend security states.
 * Never authorizes writes or PII unmasking locally; Rust Core remains the sole authority.
 */
export interface SecuritySlice {
  modalStack: ModalKind[];
  aiEnabled: boolean;
  piiMaskedByDefault: boolean;
  lastSecurityNotice: string | null;
  capabilityByConnId: Record<string, CapabilityView>;
}

export function createInitialSecuritySlice(): SecuritySlice {
  return {
    modalStack: [],
    aiEnabled: false,
    piiMaskedByDefault: true,
    lastSecurityNotice: null,
    capabilityByConnId: {},
  };
}

/**
 * Display helper reflecting whether a Rust-issued write capability is currently active
 * for `(connId, generation)`. Expired or stale-generation capabilities immediately show relocked.
 */
export function isCapabilityActiveForDisplay(
  cap: CapabilityView | undefined,
  connId: string,
  generation: number,
  nowMs: number = Date.now(),
): boolean {
  if (!cap || cap.revoked) return false;
  if (cap.connId !== connId || cap.generation !== generation) return false;
  return nowMs < cap.expiresAtMs;
}
