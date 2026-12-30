import React, { useEffect, useImperativeHandle, useRef } from 'react';
import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  startCompletion,
} from '@codemirror/autocomplete';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo as cmRedo,
  redoDepth,
  selectAll as cmSelectAll,
  toggleLineComment,
  undo as cmUndo,
  undoDepth,
} from '@codemirror/commands';
import { MySQL, PostgreSQL, sql as sqlLang, SQLite } from '@codemirror/lang-sql';
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState } from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
  rectangularSelection,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { aiSqlGuardState } from '../ai/chatUtils';
import type {
  AiInlineCompleteResponseDto,
  AiInlineCompletionModeDto,
  SchemaSnapshotDto,
  SqlDiagnosticDto,
} from '../ipc/query_v1';
import { useSettingsStore } from '../store/settings';
import { createSchemaCompletionSource, extractTableAliases, type SqlEngineKind } from './completion';
import {
  findCurrentStatementRange,
  toggleSqlLineComments,
  transformSqlTextCase,
  type SqlStatementRange,
} from './editor';
import {
  clearGhostText,
  createInlineGhostTextExtension,
  setGhostTextEffect,
} from './inlineGhostText';

export interface SqlEditorHandle {
  getRunRange: (scope: 'auto' | 'all' | 'current' | 'selection') => import('./lexical').SqlRunRange | null;
  openFindReplace: () => void;
  focus: () => void;
  getSelectedSql: () => string;
  getCurrentStatement: () => SqlStatementRange | null;
  selectCurrentStatement: () => boolean;
  triggerCompletion: () => void;
  triggerAiCompletion: () => void;
  hasSelection: () => boolean;
  canUndo: () => boolean;
  canRedo: () => boolean;
  undo: () => void;
  redo: () => void;
  cutSelection: () => Promise<boolean>;
  copySelection: () => Promise<boolean>;
  pasteFromClipboard: () => Promise<boolean>;
  selectAll: () => void;
  toggleComment: () => void;
  transformSelectionCase: (mode: 'upper' | 'lower') => void;
  formatSelectionOrAll: (formatter: (sql: string) => string) => 'selection' | 'all';
}

export interface SqlEditorProps {
  value: string;
  engine: SqlEngineKind;
  schemaSnapshot?: SchemaSnapshotDto | null;
  diagnostics?: SqlDiagnosticDto[];
  placeholder?: string;
  readOnly?: boolean;
  aiInlineMode?: AiInlineCompletionModeDto;
  onRequestAiInlineComplete?: (input: {
    prefixSql: string;
    suffixSql: string;
    activeTables: string[];
  }) => Promise<AiInlineCompleteResponseDto | null>;
  onChange: (nextValue: string) => void;
  onSelectionChange?: (selectedText: string) => void;
  onRunShortcut?: () => void;
  onContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void;
}

const rivetHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--tok-kw)', fontWeight: '600' },
  { tag: tags.operatorKeyword, color: 'var(--tok-kw)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--tok-str)' },
  { tag: [tags.number, tags.integer, tags.float], color: 'var(--tok-num)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--tok-com)', fontStyle: 'italic' },
  { tag: [tags.variableName, tags.propertyName], color: 'var(--text-primary)' },
  { tag: [tags.typeName, tags.className], color: 'var(--accent)' },
  { tag: [tags.punctuation, tags.bracket], color: 'var(--text-secondary)' },
]);

const rivetEditorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--bg-canvas)',
    color: 'var(--text-primary)',
    fontFamily: "var(--font-mono, 'JetBrains Mono', 'Fira Code', Consolas, monospace)",
    fontSize: '13px',
  },
  '.cm-scroller': {
    overflow: 'auto',
    lineHeight: '1.65',
    fontFamily: 'inherit',
  },
  '.cm-content': {
    padding: '10px 0',
    caretColor: 'var(--accent)',
  },
  '.cm-line': {
    padding: '0 14px 0 10px',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-panel)',
    color: 'var(--text-muted)',
    borderRight: '1px solid var(--border-subtle)',
    fontSize: '11.5px',
    paddingLeft: '2px',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '24px',
    padding: '0 6px 0 4px',
    textAlign: 'right',
    opacity: '0.75',
  },
  '.cm-foldGutter .cm-gutterElement': {
    width: '11px',
    padding: '0 1px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: 'var(--text-muted)',
    opacity: '0.45',
  },
  '.cm-foldGutter .cm-gutterElement:hover': {
    opacity: '1',
    color: 'var(--text-primary)',
  },
  '.cm-gutter-lint': {
    width: '10px',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(27, 115, 232, 0.04)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'rgba(27, 115, 232, 0.08)',
    color: 'var(--text-primary)',
    fontWeight: '600',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '2px',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'rgba(59, 130, 246, 0.25) !important',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--bg-elevated)',
    border: '1px solid var(--border-default)',
    borderRadius: '6px',
    color: 'var(--text-primary)',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-mono, monospace)',
    fontSize: '12px',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--accent)',
    color: '#ffffff',
  },
  '.cm-panels': {
    backgroundColor: 'var(--bg-panel)',
    color: 'var(--text-primary)',
    borderBottom: '1px solid var(--border-subtle)',
  },
  '.cm-search': {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
    alignItems: 'center',
    padding: '6px 10px',
    fontSize: '12px',
  },
  '.cm-textfield': {
    backgroundColor: 'var(--bg-canvas)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-default)',
    borderRadius: '4px',
    padding: '2px 6px',
    fontSize: '12px',
  },
  '.cm-button': {
    backgroundImage: 'none',
    backgroundColor: 'var(--bg-elevated)',
    color: 'var(--text-primary)',
    border: '1px solid var(--border-default)',
    borderRadius: '4px',
    padding: '2px 8px',
    cursor: 'pointer',
    fontSize: '11.5px',
  },
});

function dialectForEngine(engine: SqlEngineKind) {
  if (engine === 'postgres') return PostgreSQL;
  if (engine === 'mysql') return MySQL;
  return SQLite;
}

export const SqlEditor = React.forwardRef<SqlEditorHandle, SqlEditorProps>(
  (
    {
      value,
      engine,
      schemaSnapshot = null,
      diagnostics = [],
      placeholder = '输入 SQL（支持多条查询或批量写入、Schema 智能补全、Alt+\\ AI 幽灵续写、Ctrl+Enter 执行）...',
      readOnly = false,
      aiInlineMode = 'manual',
      onRequestAiInlineComplete,
      onChange,
      onSelectionChange,
      onRunShortcut,
      onContextMenu,
    },
    ref,
  ) => {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const langCompartmentRef = useRef(new Compartment());
    const lintCompartmentRef = useRef(new Compartment());
    const prefsCompartmentRef = useRef(new Compartment());
    const completionCompartmentRef = useRef(new Compartment());
    const readOnlyCompartmentRef = useRef(new Compartment());

    const editorFontSize = useSettingsStore((s) => s.settings.editorFontSize);
    const editorLineHeight = useSettingsStore((s) => s.settings.editorLineHeight);
    const editorTabSize = useSettingsStore((s) => s.settings.editorTabSize);
    const editorWordWrap = useSettingsStore((s) => s.settings.editorWordWrap);
    const editorAutocomplete = useSettingsStore((s) => s.settings.editorAutocomplete);

    const snapshotRef = useRef<SchemaSnapshotDto | null | undefined>(schemaSnapshot);
    const engineRef = useRef<SqlEngineKind>(engine);
    const diagnosticsRef = useRef<SqlDiagnosticDto[]>(diagnostics);
    const onChangeRef = useRef(onChange);
    const onSelectionRef = useRef(onSelectionChange);
    const onRunRef = useRef(onRunShortcut);
    const aiInlineModeRef = useRef<AiInlineCompletionModeDto>(aiInlineMode);
    const onAiInlineRef = useRef(onRequestAiInlineComplete);
    const aiSeqRef = useRef(0);
    const aiDebounceTimerRef = useRef<number | null>(null);

    snapshotRef.current = schemaSnapshot;
    engineRef.current = engine;
    diagnosticsRef.current = diagnostics;
    onChangeRef.current = onChange;
    onSelectionRef.current = onSelectionChange;
    onRunRef.current = onRunShortcut;
    aiInlineModeRef.current = aiInlineMode;
    onAiInlineRef.current = onRequestAiInlineComplete;

    const requestGhostCompletion = () => {
      const view = viewRef.current;
      const fetcher = onAiInlineRef.current;
      if (!view || !fetcher || view.state.readOnly || aiInlineModeRef.current === 'off') return;
      const sel = view.state.selection.main;
      if (!sel.empty) return;

      const doc = view.state.doc;
      const docText = doc.toString();
      const cursorPos = sel.head;
      const range = findCurrentStatementRange(docText, cursorPos, engineRef.current);
      const stmtFrom = range && cursorPos >= range.from && cursorPos <= range.to ? range.from : Math.max(0, docText.slice(0, cursorPos).lastIndexOf(';') + 1);
      const stmtTo = range && cursorPos >= range.from && cursorPos <= range.to ? range.to : docText.length;

      const prefixSql = docText.slice(stmtFrom, cursorPos);
      const suffixSql = docText.slice(cursorPos, stmtTo);
      if (prefixSql.trim().length < 2) return;

      const aliases = extractTableAliases(docText.slice(stmtFrom, stmtTo));
      const activeTables = Array.from(new Set(Object.values(aliases)));

      const seq = ++aiSeqRef.current;
      clearGhostText(view);
      void fetcher({ prefixSql, suffixSql, activeTables })
        .then((res) => {
          // The verdict covers exactly the prefix and suffix that were sent.
          if (seq !== aiSeqRef.current || view !== viewRef.current || fetcher !== onAiInlineRef.current) return;
          if (view.state.doc !== doc || !view.state.selection.main.eq(sel) || view.state.readOnly) return;
          if (!res?.completionText || aiInlineModeRef.current === 'off') return;
          const guard = aiSqlGuardState(res.guardVerdict);
          if (!guard.canInsert) return;
          view.dispatch({
            effects: setGhostTextEffect.of({
              pos: cursorPos,
              text: res.completionText,
              label: guard.tone === 'warn' ? guard.label : res.modelUsed || 'AI',
            }),
          });
        })
        .catch(() => {
          // Errors are surfaced by caller toast on manual trigger; stay quiet on auto
        });
    };

    useImperativeHandle(ref, () => ({
      openFindReplace: () => {
        const view = viewRef.current;
        if (view) {
          openSearchPanel(view);
          view.focus();
        }
      },
      focus: () => {
        viewRef.current?.focus();
      },
      getRunRange: (scope) => {
        const view = viewRef.current;
        if (!view) return null;
        const doc = view.state.doc.toString();
        const sel = view.state.selection.main;
        if (scope === 'current') {
          const stmt = findCurrentStatementRange(doc, sel.head, engineRef.current);
          return stmt && { doc, from: stmt.from, to: stmt.to };
        }
        if (scope === 'selection' || (scope === 'auto' && !sel.empty)) {
          if (sel.empty || view.state.selection.ranges.length !== 1) return null;
          return { doc, from: sel.from, to: sel.to };
        }
        return { doc, from: 0, to: doc.length };
      },
      getSelectedSql: () => {
        const view = viewRef.current;
        if (!view) return '';
        const sel = view.state.selection.main;
        if (sel.empty) return '';
        return view.state.sliceDoc(sel.from, sel.to).trim();
      },
      getCurrentStatement: () => {
        const view = viewRef.current;
        if (!view) return null;
        return findCurrentStatementRange(view.state.doc.toString(), view.state.selection.main.head, engineRef.current);
      },
      selectCurrentStatement: () => {
        const view = viewRef.current;
        if (!view) return false;
        const range = findCurrentStatementRange(
          view.state.doc.toString(),
          view.state.selection.main.head,
          engineRef.current,
        );
        if (!range) return false;
        view.dispatch({
          selection: { anchor: range.from, head: range.to },
          scrollIntoView: true,
        });
        view.focus();
        return true;
      },
      triggerCompletion: () => {
        const view = viewRef.current;
        if (!view) return;
        view.focus();
        startCompletion(view);
      },
      triggerAiCompletion: () => {
        const view = viewRef.current;
        if (!view) return;
        view.focus();
        requestGhostCompletion();
      },
      hasSelection: () => {
        const view = viewRef.current;
        return Boolean(view && !view.state.selection.main.empty);
      },
      canUndo: () => {
        const view = viewRef.current;
        return Boolean(view && undoDepth(view.state) > 0);
      },
      canRedo: () => {
        const view = viewRef.current;
        return Boolean(view && redoDepth(view.state) > 0);
      },
      undo: () => {
        const view = viewRef.current;
        if (!view) return;
        cmUndo(view);
        view.focus();
      },
      redo: () => {
        const view = viewRef.current;
        if (!view) return;
        cmRedo(view);
        view.focus();
      },
      cutSelection: async () => {
        const view = viewRef.current;
        if (!view) return false;
        const sel = view.state.selection.main;
        if (sel.empty) return false;
        const text = view.state.sliceDoc(sel.from, sel.to);
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          return false;
        }
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: '' },
          selection: { anchor: sel.from },
        });
        view.focus();
        return true;
      },
      copySelection: async () => {
        const view = viewRef.current;
        if (!view) return false;
        const sel = view.state.selection.main;
        if (sel.empty) return false;
        const text = view.state.sliceDoc(sel.from, sel.to);
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          return false;
        }
        view.focus();
        return true;
      },
      pasteFromClipboard: async () => {
        const view = viewRef.current;
        if (!view) return false;
        let text = '';
        try {
          text = await navigator.clipboard.readText();
        } catch {
          return false;
        }
        const sel = view.state.selection.main;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: text },
          selection: { anchor: sel.from + text.length },
        });
        view.focus();
        return true;
      },
      selectAll: () => {
        const view = viewRef.current;
        if (!view) return;
        cmSelectAll(view);
        view.focus();
      },
      toggleComment: () => {
        const view = viewRef.current;
        if (!view) return;
        const handled = toggleLineComment(view);
        if (!handled) {
          const sel = view.state.selection.main;
          const startLine = view.state.doc.lineAt(sel.from);
          const endLine = view.state.doc.lineAt(sel.to);
          const slice = view.state.sliceDoc(startLine.from, endLine.to);
          const next = toggleSqlLineComments(slice);
          view.dispatch({
            changes: { from: startLine.from, to: endLine.to, insert: next },
            selection: { anchor: startLine.from, head: startLine.from + next.length },
          });
        }
        view.focus();
      },
      transformSelectionCase: (mode) => {
        const view = viewRef.current;
        if (!view) return;
        const sel = view.state.selection.main;
        if (sel.empty) return;
        const raw = view.state.sliceDoc(sel.from, sel.to);
        const next = transformSqlTextCase(raw, mode);
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: next },
          selection: { anchor: sel.from, head: sel.from + next.length },
        });
        view.focus();
      },
      formatSelectionOrAll: (formatter) => {
        const view = viewRef.current;
        if (!view) return 'all';
        const sel = view.state.selection.main;
        if (!sel.empty) {
          const raw = view.state.sliceDoc(sel.from, sel.to);
          const next = formatter(raw);
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: next },
            selection: { anchor: sel.from, head: sel.from + next.length },
          });
          view.focus();
          return 'selection';
        }
        const docText = view.state.doc.toString();
        const next = formatter(docText);
        view.dispatch({
          changes: { from: 0, to: docText.length, insert: next },
        });
        view.focus();
        return 'all';
      },
    }));

    const buildLintExtension = () => {
      const lintPlugin = linter(
        (view) => {
          const docLen = view.state.doc.length;
          return diagnosticsRef.current.map((d): Diagnostic => {
            const from = Math.max(0, Math.min(d.fromUtf16, docLen));
            const to = Math.max(from, Math.min(Math.max(d.toUtf16, from + 1), docLen));
            return {
              from,
              to,
              severity: d.severity,
              source: d.code,
              message: d.message,
            };
          });
        },
        { delay: 50 },
      );
      return diagnosticsRef.current.length > 0 ? [lintGutter(), lintPlugin] : [lintPlugin];
    };

    const buildEditorPrefsExtension = (
      fontSize: number,
      lineHeight: number,
      tabSize: number,
      wordWrap: boolean,
    ) => [
      EditorState.tabSize.of(tabSize),
      EditorView.theme({
        '&': { fontSize: `${fontSize}px` },
        '.cm-scroller': { lineHeight: String(lineHeight) },
      }),
      ...(wordWrap ? [EditorView.lineWrapping] : []),
    ];

    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      const completionSource = createSchemaCompletionSource(
        () => snapshotRef.current,
        () => engineRef.current,
      );

      const state = EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          history(),
          foldGutter(),
          drawSelection(),
          dropCursor(),
          EditorState.allowMultipleSelections.of(true),
          rectangularSelection(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          highlightSelectionMatches(),
          search({ top: true }),
          lintCompartmentRef.current.of(buildLintExtension()),
          langCompartmentRef.current.of(sqlLang({ dialect: dialectForEngine(engine) })),
          completionCompartmentRef.current.of(
            autocompletion({
              override: [completionSource],
              activateOnTyping: editorAutocomplete,
              maxRenderedOptions: 40,
            }),
          ),
          syntaxHighlighting(rivetHighlightStyle),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          rivetEditorTheme,
          createInlineGhostTextExtension(() => {
            if (aiInlineModeRef.current !== 'off') {
              requestGhostCompletion();
            }
          }),
          prefsCompartmentRef.current.of(
            buildEditorPrefsExtension(
              editorFontSize,
              editorLineHeight,
              editorTabSize,
              editorWordWrap,
            ),
          ),
          readOnlyCompartmentRef.current.of([
            EditorState.readOnly.of(readOnly),
            EditorView.editable.of(!readOnly),
          ]),
          cmPlaceholder(placeholder),
          EditorView.contentAttributes.of({
            'data-rivet-sql-editor': 'true',
            spellcheck: 'false',
          }),
          keymap.of([
            {
              key: 'Mod-Enter',
              run: () => {
                onRunRef.current?.();
                return true;
              },
            },
            {
              key: 'Mod-/',
              run: toggleLineComment,
            },
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...foldKeymap,
            ...completionKeymap,
            { key: 'Tab', run: acceptCompletion },
            indentWithTab,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const nextDoc = update.state.doc.toString();
              onChangeRef.current(nextDoc);
              if (aiDebounceTimerRef.current !== null) {
                window.clearTimeout(aiDebounceTimerRef.current);
                aiDebounceTimerRef.current = null;
              }
              if (aiInlineModeRef.current === 'auto' && onAiInlineRef.current) {
                aiDebounceTimerRef.current = window.setTimeout(() => {
                  requestGhostCompletion();
                }, 750);
              }
            }
            if (update.selectionSet || update.docChanged) {
              const sel = update.state.selection.main;
              const selected = sel.empty
                ? ''
                : update.state.sliceDoc(sel.from, sel.to).trim();
              onSelectionRef.current?.(selected);
            }
          }),
        ],
      });

      const view = new EditorView({ state, parent: host });
      viewRef.current = view;

      return () => {
        if (aiDebounceTimerRef.current !== null) {
          window.clearTimeout(aiDebounceTimerRef.current);
          aiDebounceTimerRef.current = null;
        }
        view.destroy();
        viewRef.current = null;
      };
      // Mount once per SQL tab (SqlConsole uses key={activeTab.id})
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Keep external `value` changes (templates, formatter, history click, AI insert) synced
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const current = view.state.doc.toString();
      if (current !== value) {
        view.dispatch({
          changes: { from: 0, to: current.length, insert: value },
        });
      }
    }, [value]);

    // Update SQL dialect when connection engine changes
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: langCompartmentRef.current.reconfigure(
          sqlLang({ dialect: dialectForEngine(engine) }),
        ),
      });
    }, [engine]);

    // Refresh lint markers whenever Rust diagnostics update
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: lintCompartmentRef.current.reconfigure(buildLintExtension()),
      });
    }, [diagnostics]);

    // Apply live editor preferences from SettingsModal without recreating the editor
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: prefsCompartmentRef.current.reconfigure(
          buildEditorPrefsExtension(
            editorFontSize,
            editorLineHeight,
            editorTabSize,
            editorWordWrap,
          ),
        ),
      });
    }, [editorFontSize, editorLineHeight, editorTabSize, editorWordWrap]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const completionSource = createSchemaCompletionSource(
        () => snapshotRef.current,
        () => engineRef.current,
      );
      view.dispatch({
        effects: completionCompartmentRef.current.reconfigure(
          autocompletion({
            override: [completionSource],
            activateOnTyping: editorAutocomplete,
            maxRenderedOptions: 40,
          }),
        ),
      });
    }, [editorAutocomplete]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: readOnlyCompartmentRef.current.reconfigure([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
      });
    }, [readOnly]);

    return <div ref={hostRef} className="rv-cm-host" onContextMenu={onContextMenu} />;
  },
);
SqlEditor.displayName = 'SqlEditor';
