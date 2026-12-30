// Used by the opt-in three-engine integrity drill. Generates fixtures only; no connection access.
import assert from 'node:assert/strict';
import { buildPersistedWorkspaceSnapshot, parsePersistedWorkspaceSnapshot } from '../src/ops/types.ts';
import { findCurrentStatementRange } from '../src/sql/editor.ts';
import { completeWriteRange } from '../src/sql/lexical.ts';
import { formatSqlScript } from '../src/sql/formatter.ts';
import { bindSqlParameters } from '../src/sql/parameters.ts';

const [engine, table] = process.argv.slice(2);
assert.match(table, /^rv_drill_[a-f0-9]{32}$/);
assert.ok(['mysql', 'postgres', 'sqlite'].includes(engine));
function restore(sqlText, sqlReview) {
  const tab = { id: 'test', kind: 'sql', title: 'test', connId: 'dev', sqlText, sqlReview };
  const snapshot = buildPersistedWorkspaceSnapshot([tab], tab.id);
  return parsePersistedWorkspaceSnapshot(JSON.stringify(snapshot), new Set(['dev'])).tabs[0];
}
for (const [verb, start] of [['UPDATE', `UPDATE ${table} SET payload='new'`], ['DELETE', `DELETE FROM ${table}`]]) {
  function record(name, sql) {
    process.stdout.write(JSON.stringify({ verb, name, sql }) + '\n');
  }
  const where = ' WHERE id > 0';
  const tail = ' AND id = 2;';
  const pad = (len, last) => `${start} /*${'中'.repeat(len - start.length - 5 - last.length)}*/${last}`;
  const partial = start + where;
  const doc = partial + tail;
  record('restore_partial', restore(pad(32768, where) + tail).sqlText);
  record('restore_missing', restore(pad(32768, '') + where + tail).sqlText);
  for (const len of [1024, 4096, 32768, 65536, 1048576]) record(`direct_${len}`, pad(len, where) + tail);
  record('selection', completeWriteRange({ doc, from: 0, to: partial.length }, engine, 1) ? partial : null);
  const bind = (input, value) => bindSqlParameters(input, { n: { name: 'n', type: 'number', value } }, engine);
  record('bound', bind(`${partial} AND id = :n;`, '2'));
  record('signed_param', bind(`${partial}-:n${tail}`, '-1'));
  record('format_selection', formatSqlScript(`${partial} -- note\n`, { engine }) + tail);
  const history = restore(`${start} WHERE payload <> '?';`, 'history');
  record('history', history.sqlReview ? null : history.sqlText);
  record('subquery_missing', verb === 'UPDATE' ? `UPDATE ${table} SET payload=(SELECT 'new' WHERE 1=1)` : `DELETE FROM ${table} /* WHERE id=2 */;`);
  record('direct_nested', `${partial} AND id=(SELECT 2 WHERE ';'=';') -- 文本;\n AND id=2;`);
  if (engine === 'mysql') {
    record('cursor', findCurrentStatementRange(`${partial} # keep; note\n${tail}`, 4, engine).text);
    record('minify', formatSqlScript(`${partial} # note\n${tail}`, { engine, mode: 'compact' }));
    record('minus', `${partial}--1${tail}`);
  }
}
