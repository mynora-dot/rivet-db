import type { ModalKind } from '../store/security';
import type { TabKind } from '../store/workspace';

export type ShortcutAction =
  | 'TOGGLE_COMMAND_PALETTE'
  | 'OPEN_SETTINGS'
  | 'OPEN_INLINE_AI'
  | 'EXECUTE_SQL'
  | 'SAVE_OR_COMMIT'
  | 'NEW_SQL_TAB'
  | 'CLOSE_ACTIVE_TAB'
  | 'CLOSE_MODAL_OR_CANCEL'
  | 'NONE';

export interface ShortcutKeyInput {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface ShortcutContext {
  activeTabKind: TabKind | null;
  modalStack: ModalKind[];
  aiEnabled: boolean;
  isTextInputFocused: boolean;
  isSqlEditorFocused: boolean;
}

/**
 * Pure shortcut scope resolver enforcing `detailed-design.md` §5.4:
 * - Never allows background `Mod+Enter/S/T/W/I` while a modal is open.
 * - Never allows `Mod+K` to silently replace an open connection/unlock modal.
 * - Restricts `Mod+I` strictly to SQL tabs when AI is enabled.
 */
export function resolveShortcutAction(
  e: ShortcutKeyInput,
  ctx: ShortcutContext,
): ShortcutAction {
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  const topModal = ctx.modalStack[ctx.modalStack.length - 1] ?? null;
  const hasModal = topModal !== null;

  if (key === 'escape') {
    return 'CLOSE_MODAL_OR_CANCEL';
  }

  if (!mod || e.altKey) {
    return 'NONE';
  }

  // Mod+K: command palette toggles itself; NEVER hijacks another open modal
  if (key === 'k' && !e.shiftKey) {
    if (topModal === 'commandPalette') {
      return 'TOGGLE_COMMAND_PALETTE';
    }
    if (hasModal) {
      return 'NONE';
    }
    if (ctx.isTextInputFocused && !ctx.isSqlEditorFocused) {
      return 'NONE';
    }
    return 'TOGGLE_COMMAND_PALETTE';
  }

  // Mod+,: toggle Settings modal; NEVER hijacks another open modal
  if (key === ',' && !e.shiftKey) {
    if (topModal === 'settings') {
      return 'OPEN_SETTINGS';
    }
    if (hasModal) {
      return 'NONE';
    }
    return 'OPEN_SETTINGS';
  }

  // All remaining workspace shortcuts are strictly blocked while ANY modal is open
  if (hasModal) {
    return 'NONE';
  }

  // Mod+Enter: SQL execution ONLY on SQL tab
  if (key === 'enter' && !e.shiftKey) {
    return ctx.activeTabKind === 'sql' ? 'EXECUTE_SQL' : 'NONE';
  }

  // Mod+I: Inline AI ONLY on SQL tab when AI enabled
  if (key === 'i' && !e.shiftKey) {
    return ctx.activeTabKind === 'sql' && ctx.aiEnabled ? 'OPEN_INLINE_AI' : 'NONE';
  }

  // Mod+S: Save SQL / Commit Grid when not in an unrelated form input
  if (key === 's' && !e.shiftKey) {
    if (ctx.isTextInputFocused && !ctx.isSqlEditorFocused) {
      return 'NONE';
    }
    return ctx.activeTabKind ? 'SAVE_OR_COMMIT' : 'NONE';
  }

  // Mod+T: New SQL tab
  if (key === 't' && !e.shiftKey) {
    if (ctx.isTextInputFocused && !ctx.isSqlEditorFocused) {
      return 'NONE';
    }
    return 'NEW_SQL_TAB';
  }

  // Mod+W: Cancel active task and close active tab
  if (key === 'w' && !e.shiftKey) {
    if (ctx.isTextInputFocused && !ctx.isSqlEditorFocused) {
      return 'NONE';
    }
    return ctx.activeTabKind ? 'CLOSE_ACTIVE_TAB' : 'NONE';
  }

  return 'NONE';
}
