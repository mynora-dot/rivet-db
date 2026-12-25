import { describe, expect, it, vi } from 'vitest';
import { formatEnvelopeForGrid } from '../grid/masking';
import { resolveShortcutAction } from '../sql/shortcuts';
import { DEFAULT_POSTGRES_PROD_CONNECTION } from '../store/connection';
import { isCapabilityActiveForDisplay } from '../store/security';
import { selectActiveTabConnection } from '../store/selectors';
import { createWorkspaceStore } from '../store/workspace';

describe('PostgreSQL Frontend Security, Unlock Display & Masking (T2-09)', () => {
  it('reflects Rust capability expiry and auto-relocks immediately on generation bump', async () => {
    const store = createWorkspaceStore(vi.fn(async () => {}));
    store.getState().registerConnection(DEFAULT_POSTGRES_PROD_CONNECTION, 1);

    // Switch to Production PostgreSQL via selectConnection -> titlebar selector follows active tab
    store.getState().selectConnection('pg-prod-orders');
    const conn = selectActiveTabConnection(store.getState());
    expect(conn?.engine).toBe('postgres');
    expect(conn?.environment).toBe('PROD');
    expect(conn?.readOnly).toBe(true);

    // Apply Rust-issued WriteCapabilityResponse
    const t0 = 1_000_000;
    store.getState().applyBackendCapability(
      {
        token: 'opaque-cap-1',
        connId: 'pg-prod-orders',
        generation: 1,
        scopes: {
          gridWrite: true,
          sqlWrite: true,
          ddl: false,
          import: false,
          exportUnmasked: false,
        },
        expiresInSeconds: 900,
        auditId: 'audit-uuid-1234',
      },
      t0,
    );

    const cap = store.getState().security.capabilityByConnId['pg-prod-orders'];
    expect(isCapabilityActiveForDisplay(cap, 'pg-prod-orders', 1, t0 + 10_000)).toBe(true);

    // Expired time -> immediately shows relocked
    expect(isCapabilityActiveForDisplay(cap, 'pg-prod-orders', 1, t0 + 901_000)).toBe(false);

    // Reconnect bumps generation -> immediately revokes & relocks UI
    const nextGen = await store.getState().bumpConnectionGeneration('pg-prod-orders', 'reconnect');
    expect(nextGen).toBe(2);
    const afterBump = store.getState().security.capabilityByConnId['pg-prod-orders'];
    expect(isCapabilityActiveForDisplay(afterBump, 'pg-prod-orders', 2, t0 + 10_000)).toBe(false);
    expect(afterBump?.revoked).toBe(true);
  });

  it('renders Rust-masked PII DTOs with PII badge and blocks background shortcuts in unlockProd modal', () => {
    const maskedEmail = formatEnvelopeForGrid({ kind: 'text', text: 'op***@acme.cn' });
    expect(maskedEmail.text).toBe('op***@acme.cn');
    expect(maskedEmail.badge).toBe('PII');

    const maskedSecret = formatEnvelopeForGrid({ kind: 'text', text: '[MASKED_SECRET]' });
    expect(maskedSecret.badge).toBe('PII');

    // Unlock modal prevents background SQL execution or Mod+K hijack
    expect(
      resolveShortcutAction(
        { key: 'Enter', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'sql',
          modalStack: ['unlockProd'],
          aiEnabled: false,
          isTextInputFocused: true,
          isSqlEditorFocused: false,
        },
      ),
    ).toBe('NONE');
  });
});
