import { acceptCompletion } from '@codemirror/autocomplete';
import {
  Prec,
  StateEffect,
  StateField,
  type Extension,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  WidgetType,
} from '@codemirror/view';

export interface GhostTextState {
  pos: number;
  text: string;
  label?: string;
}

export const setGhostTextEffect = StateEffect.define<GhostTextState | null>();

class GhostTextWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly label?: string,
  ) {
    super();
  }

  eq(other: GhostTextWidget): boolean {
    return this.text === other.text && this.label === other.label;
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'rv-ghost-text';
    wrap.setAttribute('aria-hidden', 'true');
    wrap.textContent = this.text;

    const hint = document.createElement('span');
    hint.className = 'rv-ghost-hint';
    hint.textContent = this.label ? `${this.label} · Tab 采纳 · Esc` : 'Tab 采纳 · Esc';
    wrap.appendChild(hint);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export const ghostTextField = StateField.define<GhostTextState | null>({
  create() {
    return null;
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setGhostTextEffect)) {
        return effect.value;
      }
    }
    // Any document edit or cursor movement clears stale ghost text immediately
    if (tr.docChanged || tr.selection) {
      return null;
    }
    return value;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (state): DecorationSet => {
      if (!state || !state.text) return Decoration.none;
      const widget = Decoration.widget({
        widget: new GhostTextWidget(state.text, state.label),
        side: 1,
      });
      return Decoration.set([widget.range(state.pos)]);
    }),
});

export function acceptGhostText(view: EditorView): boolean {
  const ghost = view.state.field(ghostTextField, false);
  if (!ghost || !ghost.text) return false;
  const insertPos = Math.min(ghost.pos, view.state.doc.length);
  view.dispatch({
    changes: { from: insertPos, to: insertPos, insert: ghost.text },
    selection: { anchor: insertPos + ghost.text.length },
    effects: setGhostTextEffect.of(null),
  });
  return true;
}

export function clearGhostText(view: EditorView): boolean {
  const ghost = view.state.field(ghostTextField, false);
  if (!ghost) return false;
  view.dispatch({ effects: setGhostTextEffect.of(null) });
  return true;
}

export function createInlineGhostTextExtension(onManualTrigger: () => void): Extension {
  return [
    ghostTextField,
    Prec.highest(
      keymap.of([
        {
          key: 'Tab',
          run: (view) => acceptCompletion(view) || acceptGhostText(view),
        },
        {
          key: 'Escape',
          run: (view) => clearGhostText(view),
        },
        {
          key: 'Alt-\\',
          run: () => {
            onManualTrigger();
            return true;
          },
        },
      ]),
    ),
  ];
}
