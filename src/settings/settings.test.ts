import { describe, expect, it } from 'vitest';
import { formatEnvelopeForGrid } from '../grid/masking';
import { resolveShortcutAction } from '../sql/shortcuts';
import { resolveEffectiveTheme, useSettingsStore } from '../store/settings';
import { DEFAULT_SHIPHUB_APP_ID, DEFAULT_SHIPHUB_SERVER_URL } from '../ipc/settings';

describe('Settings modal shortcuts, formatting, and store defaults', () => {
  it('routes Ctrl+, to OPEN_SETTINGS only when no unrelated modal is open', () => {
    expect(
      resolveShortcutAction(
        { key: ',', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'sql',
          modalStack: [],
          aiEnabled: true,
          isTextInputFocused: false,
          isSqlEditorFocused: true,
        },
      ),
    ).toBe('OPEN_SETTINGS');

    // Toggles off when settings is top modal
    expect(
      resolveShortcutAction(
        { key: ',', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'sql',
          modalStack: ['settings'],
          aiEnabled: true,
          isTextInputFocused: true,
          isSqlEditorFocused: false,
        },
      ),
    ).toBe('OPEN_SETTINGS');

    // Never hijacks unlockProd modal
    expect(
      resolveShortcutAction(
        { key: ',', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'sql',
          modalStack: ['unlockProd'],
          aiEnabled: true,
          isTextInputFocused: false,
          isSqlEditorFocused: false,
        },
      ),
    ).toBe('NONE');
  });

  it('applies custom grid NULL display and UTC timestamp formatting without breaking defaults', () => {
    const defaultNull = formatEnvelopeForGrid({ kind: 'null', nullable: true });
    expect(defaultNull.text).toBe('NULL');
    expect(defaultNull.isNull).toBe(true);

    const customNull = formatEnvelopeForGrid(
      { kind: 'null', nullable: true },
      { nullDisplay: '∅' },
    );
    expect(customNull.text).toBe('∅');
    expect(customNull.isNull).toBe(true);

    const utcTs = formatEnvelopeForGrid(
      { kind: 'timestamp', text: '2026-12-27T07:30:00Z', offsetMinutes: 0 },
      { datetimeFormat: 'utc' },
    );
    expect(utcTs.text).toBe('2026-12-27 07:30:00 UTC');

    const rawTs = formatEnvelopeForGrid(
      { kind: 'timestamp', text: '2026-12-27T07:30:00Z', offsetMinutes: 0 },
      { datetimeFormat: 'raw' },
    );
    // Default friendly display removes ISO 'T' while preserving exact original ISO in rawText for tooltip/editing
    expect(rawTs.text).not.toContain('T');
    expect(rawTs.text).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(rawTs.rawText).toBe('2026-12-27T07:30:00Z');
  });

  it('defaults ShipHub update config to https://shiphub.zabox.top and rivet-db', () => {
    const state = useSettingsStore.getState();
    expect(state.settings.updateServerUrl).toBe(DEFAULT_SHIPHUB_SERVER_URL);
    expect(state.settings.updateAppId).toBe(DEFAULT_SHIPHUB_APP_ID);
    expect(resolveEffectiveTheme('dark')).toBe('dark');
    expect(resolveEffectiveTheme('light')).toBe('light');
  });
});
