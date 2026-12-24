import { describe, expect, it } from 'vitest';
import { redactSqlForHistory } from './editor';
import { resolveShortcutAction } from './shortcuts';

describe('SQL History Redaction & Shortcut Scope Isolation (T1-06)', () => {
  it('redacts string literals, secrets, and numbers before saving query history', () => {
    const r1 = redactSqlForHistory(
      "SELECT * FROM users WHERE email = 'ops@acme.cn' AND secret_token = 'sk-live-999' AND id = 1871549203847192576;",
    );
    expect(r1.sqlRedacted).not.toContain('ops@acme.cn');
    expect(r1.sqlRedacted).not.toContain('sk-live-999');
    expect(r1.sqlRedacted).not.toContain('1871549203847192576');
    expect(r1.sqlRedacted).toBe("SELECT * FROM users WHERE email = '?' AND secret_token = '?' AND id = ?");

    const r2 = redactSqlForHistory(
      "SELECT * FROM users WHERE email = 'other@acme.cn' AND secret_token = 'tok-123' AND id = 42",
    );
    expect(r1.statementHash).toBe(r2.statementHash);
  });

  it('blocks Mod+Enter, Mod+S, Mod+T, Mod+W, Mod+I, and Mod+K hijack when a modal is open', () => {
    const modalCtx = {
      activeTabKind: 'sql' as const,
      modalStack: ['connection' as const],
      aiEnabled: true,
      isTextInputFocused: true,
      isSqlEditorFocused: false,
    };

    for (const key of ['Enter', 's', 't', 'w', 'i', 'k']) {
      expect(
        resolveShortcutAction(
          { key, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
          modalCtx,
        ),
      ).toBe('NONE');
    }

    // Escape closes the topmost modal
    expect(
      resolveShortcutAction(
        { key: 'Escape', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false },
        modalCtx,
      ),
    ).toBe('CLOSE_MODAL_OR_CANCEL');
  });

  it('allows Mod+K to close commandPalette itself and scopes Mod+I strictly to SQL tab with AI', () => {
    expect(
      resolveShortcutAction(
        { key: 'k', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'sql',
          modalStack: ['commandPalette'],
          aiEnabled: false,
          isTextInputFocused: true,
          isSqlEditorFocused: false,
        },
      ),
    ).toBe('TOGGLE_COMMAND_PALETTE');

    // Mod+I blocked on Grid tab
    expect(
      resolveShortcutAction(
        { key: 'i', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'grid',
          modalStack: [],
          aiEnabled: true,
          isTextInputFocused: false,
          isSqlEditorFocused: false,
        },
      ),
    ).toBe('NONE');

    // Mod+I allowed on SQL tab when AI enabled
    expect(
      resolveShortcutAction(
        { key: 'i', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'sql',
          modalStack: [],
          aiEnabled: true,
          isTextInputFocused: true,
          isSqlEditorFocused: true,
        },
      ),
    ).toBe('OPEN_INLINE_AI');

    // Mod+Enter allowed on SQL tab, blocked on Grid tab
    expect(
      resolveShortcutAction(
        { key: 'Enter', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'sql',
          modalStack: [],
          aiEnabled: false,
          isTextInputFocused: true,
          isSqlEditorFocused: true,
        },
      ),
    ).toBe('EXECUTE_SQL');
    expect(
      resolveShortcutAction(
        { key: 'Enter', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'grid',
          modalStack: [],
          aiEnabled: false,
          isTextInputFocused: false,
          isSqlEditorFocused: false,
        },
      ),
    ).toBe('NONE');
  });
});
