import { describe, expect, it } from 'vitest';
import { buildPersistedWorkspaceSnapshot, parsePersistedWorkspaceSnapshot } from '../ops/types';
import { useWorkspaceStore } from '../store/workspace';
import { findCurrentStatementRange } from './editor';
import { completeWriteRange } from './lexical';
import { formatSqlScript } from './formatter';
import { bindSqlParameters, extractSqlParameters } from './parameters';

const restore = (snapshot: unknown) => parsePersistedWorkspaceSnapshot(JSON.stringify(snapshot), new Set(['dev']))!.tabs[0]!;
const tab = { kind: 'sql' as const, connId: 'dev', title: 'draft' };

describe('write source integrity', () => {
  it('round-trips the last predicate and quarantines ambiguous v1 or damaged v2 snapshots', () => {
    const start = `DELETE FROM demo /*${'中'.repeat(32768)}*/ WHERE id > 0`;
    const sqlText = start + ' AND id = 2;';
    const store = useWorkspaceStore.getState();
    const id = store.openTab({ ...tab, sqlText });
    const current = () => useWorkspaceStore.getState().tabs.tabs.find((t) => t.id === id)!;
    const snap = buildPersistedWorkspaceSnapshot([current()], id);
    expect(restore(snap).sqlText).toBe(sqlText);
    expect(restore(snap).sqlReview).toBeUndefined();
    expect(restore({ ...snap, tabs: [{ ...snap.tabs[0], sqlText: start }] }).sqlReview).toBe('incomplete');
    const legacy = (length: number) => restore({ version: 1, tabs: [{ ...tab, sqlText: 'x'.repeat(length) }] });
    expect(legacy(32767).sqlReview).toBeUndefined();
    expect(legacy(32768).sqlReview).toBe('incomplete');
    const reloaded = restore(buildPersistedWorkspaceSnapshot([{ ...current(), ...legacy(32768) }], id));
    expect(reloaded.sqlReview).toBe('incomplete');
  });

  it('prevents releasing redacted history before all placeholders are filled', () => {
    const store = useWorkspaceStore.getState();
    const sqlText = "DELETE FROM demo WHERE payload <> '?'";
    const id = store.openTab({ ...tab, sqlText, sqlReview: 'history' });
    const current = () => useWorkspaceStore.getState().tabs.tabs.find((t) => t.id === id)!;
    store.markSqlReviewed(id, sqlText);
    expect(current().sqlReview).toBe('history');
    const fixed = sqlText.replace('?', 'old');
    store.updateTabSql(id, fixed);
    store.markSqlReviewed(id, sqlText);
    expect(current().sqlReview).toBe('history');
    store.markSqlReviewed(id, fixed);
    expect(current().sqlReview).toBeUndefined();
  });
});

for (const engine of ['postgres', 'mysql', 'sqlite'] as const) {
  describe(`${engine} predicate integrity`, () => {
    for (const verb of ['DELETE FROM demo', "UPDATE demo SET name='changed'"]) {
      const partial = `${verb} WHERE id > 0`;
      const sql = `${partial} AND id = 2`;
      it(`requires full selection for ${verb}, including in scripts`, () => {
        const prefix = "SELECT '例;🙂';\n";
        const doc = `${prefix}${sql}; -- tail\n`;
        const from = prefix.length;
        expect(completeWriteRange({ doc, from, to: from + partial.length }, engine, 1)).toBe(false);
        expect(completeWriteRange({ doc, from: 0, to: from + partial.length }, engine, 2)).toBe(false);
        expect(completeWriteRange({ doc, from, to: from + sql.length }, engine, 1)).toBe(true);
        expect(completeWriteRange({ doc, from: from + 1, to: doc.length }, engine, 1)).toBe(false);
        expect(completeWriteRange({ doc: `/* ${sql} */`, from: 3, to: 3 + sql.length }, engine, 1)).toBe(false);
      });
      it(`preserves negative parameters and trailing comment boundaries for ${verb}`, () => {
        const args = { offset: { name: 'offset', type: 'number' as const, value: '-1' } };
        for (const param of [':offset', '{{ offset }}']) {
          expect(bindSqlParameters(`${partial}-${param} AND id = 2`, args, engine)).toBe(`${partial}-(-1) AND id = 2`);
        }
        for (const mode of ['compact','standard','expanded'] as const) {
          const formatted = formatSqlScript(`${partial} -- end\n`, { engine, mode });
          expect(formatted.endsWith('-- end\n')).toBe(true);
          if (engine === 'mysql') {
            const compact = formatSqlScript(`${partial} # note\n AND id = 2;`, {engine, mode});
            expect(compact).toMatch(/# note\n\s*AND id = 2/);
          }
        }
      });
    }
    it('never splits or binds inside dialect literals and comments', () => {
      const region = {
        mysql: '# ; note :ignored\n',
        postgres: '/* nested /* */ ; :ignored */ AND $tag$; :ignored$tag$ IS NOT NULL',
        sqlite: 'AND [a;:ignored] = 2',
      }[engine];
      const one = `DELETE FROM demo WHERE id > 0 ${region} AND id = :id;`;
      expect(findCurrentStatementRange(`${one} SELECT 1;`, 4, engine)?.text).toBe(one);
      expect(extractSqlParameters(one, engine)).toEqual(['id']);
    });
  });
}
