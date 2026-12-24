export type ModalKind = 'commandPalette' | 'connection' | 'export' | 'unlockProd';

/**
 * Frontend mirror of backend security states.
 * Never authorizes writes or PII unmasking locally; Rust Core remains the sole authority.
 */
export interface SecuritySlice {
  modalStack: ModalKind[];
  aiEnabled: boolean;
  piiMaskedByDefault: boolean;
  lastSecurityNotice: string | null;
}

export function createInitialSecuritySlice(): SecuritySlice {
  return {
    modalStack: [],
    aiEnabled: false,
    piiMaskedByDefault: true,
    lastSecurityNotice: null,
  };
}
