import React, { useEffect, useImperativeHandle, useRef } from 'react';
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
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
import type { SchemaSnapshotDto, SqlDiagnosticDto } from '../ipc/query_v1';
import { createSchemaCompletionSource, type SqlEngineKind } from './completion';

export interface SqlEditorHandle {
  openFindReplace: () => void;
  focus: () => void;
  getSelectedSql: () => string;
}

export interface SqlEditorProps {
  value: string;
  engine: SqlEngineKind;
  schemaSnapshot?: SchemaSnapshotDto | null;
  diagnostics?: SqlDiagnosticDto[];
  placeholder?: string;
  onChange: (nextValue: string) => void;
  onSelectionChange?: (selectedText: string) => void;
  onRunShortcut?: () => void;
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
    fontSize: '12.5px',
  },
  '.cm-scroller': {
    overflow: 'auto',
    lineHeight: '1.6',
    fontFamily: 'inherit',
  },
  '.cm-content': {
    padding: '8px 0',
    caretColor: 'var(--accent)',
  },
  '.cm-line': {
    padding: '0 12px',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-panel)',
    color: 'var(--text-muted)',
    borderRight: '1px solid var(--border-subtle)',
    minWidth: '42px',
    fontSize: '11.5px',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(59, 130, 246, 0.06)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'rgba(59, 130, 246, 0.09)',
    color: 'var(--text-primary)',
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
      placeholder = '输入 SQL（支持多语句只读执行、Schema 自动补全、Ctrl+F 查找替换、Ctrl+Enter 执行）...',
      onChange,
      onSelectionChange,
      onRunShortcut,
    },
    ref,
  ) => {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const langCompartmentRef = useRef(new Compartment());
    const lintCompartmentRef = useRef(new Compartment());

    const snapshotRef = useRef<SchemaSnapshotDto | null | undefined>(schemaSnapshot);
    const engineRef = useRef<SqlEngineKind>(engine);
    const diagnosticsRef = useRef<SqlDiagnosticDto[]>(diagnostics);
    const onChangeRef = useRef(onChange);
    const onSelectionRef = useRef(onSelectionChange);
    const onRunRef = useRef(onRunShortcut);

    snapshotRef.current = schemaSnapshot;
    engineRef.current = engine;
    diagnosticsRef.current = diagnostics;
    onChangeRef.current = onChange;
    onSelectionRef.current = onSelectionChange;
    onRunRef.current = onRunShortcut;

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
      getSelectedSql: () => {
        const view = viewRef.current;
        if (!view) return '';
        const sel = view.state.selection.main;
        if (sel.empty) return '';
        return view.state.sliceDoc(sel.from, sel.to).trim();
      },
    }));

    const buildLintExtension = () =>
      linter(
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
          lintGutter(),
          lintCompartmentRef.current.of(buildLintExtension()),
          langCompartmentRef.current.of(sqlLang({ dialect: dialectForEngine(engine) })),
          autocompletion({
            override: [completionSource],
            activateOnTyping: true,
            maxRenderedOptions: 40,
          }),
          syntaxHighlighting(rivetHighlightStyle),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          rivetEditorTheme,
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
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...foldKeymap,
            ...completionKeymap,
            indentWithTab,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              onChangeRef.current(update.state.doc.toString());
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

    return <div ref={hostRef} className="rv-cm-host" />;
  },
);
SqlEditor.displayName = 'SqlEditor';
