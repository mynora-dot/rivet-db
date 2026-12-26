import type { SchemaSnapshotDto, SchemaTableDto } from '../ipc/query_v1';

export interface EditableResultTarget {
  editable: boolean;
  reason?: string;
  tableMeta?: SchemaTableDto;
  pkColumns: string[];
  editableColumns: Set<string>;
  readOnlyColumns: Set<string>;
  isJoinBaseOnly: boolean;
}

function stripCommentsAndStrings(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(sql.length, i + 2);
      out += ' ';
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (sql[i] === '\\' && i + 1 < sql.length) {
          i += 2;
          continue;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unquoteIdent(raw: string): string {
  const t = raw.trim();
  if (
    (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith('`') && t.endsWith('`')) ||
    (t.startsWith('[') && t.endsWith(']'))
  ) {
    return t.slice(1, -1);
  }
  return t;
}

function splitTopLevelCommas(exprList: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < exprList.length; i += 1) {
    const ch = exprList[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(exprList.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = exprList.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

interface ProjectionOrigin {
  outputName: string;
  qualifier: string | null;
  sourceColumn: string | null;
  isStar: boolean;
}

function parseSelectProjections(selectClause: string): ProjectionOrigin[] {
  const items = splitTopLevelCommas(selectClause);
  return items.map((item) => {
    const trimmed = item.trim();
    if (trimmed === '*') {
      return { outputName: '*', qualifier: null, sourceColumn: null, isStar: true };
    }
    const qualStar = /^([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?)\.\*$/.exec(trimmed);
    if (qualStar) {
      return {
        outputName: '*',
        qualifier: unquoteIdent(qualStar[1]!).toLowerCase(),
        sourceColumn: null,
        isStar: true,
      };
    }

    // Check simple [qual.]col [AS alias]
    const simpleMatch =
      /^(?:([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?)\.)?([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?)(?:\s+(?:AS\s+)?([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?))?$/i.exec(
        trimmed,
      );
    if (simpleMatch) {
      const qual = simpleMatch[1] ? unquoteIdent(simpleMatch[1]).toLowerCase() : null;
      const col = unquoteIdent(simpleMatch[2]!);
      const alias = simpleMatch[3] ? unquoteIdent(simpleMatch[3]) : null;
      return {
        outputName: alias ?? col,
        qualifier: qual,
        sourceColumn: alias && alias.toLowerCase() !== col.toLowerCase() ? null : col,
        isStar: false,
      };
    }
    // Computed expression
    const aliasMatch = /\s+(?:AS\s+)?([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?)$/i.exec(trimmed);
    return {
      outputName: aliasMatch ? unquoteIdent(aliasMatch[1]!) : trimmed,
      qualifier: null,
      sourceColumn: null,
      isStar: false,
    };
  });
}

const CLAUSE_KEYWORDS = new Set([
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'ON',
  'ORDER',
  'GROUP',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'SET',
]);

/**
 * Determines whether a SQL query's result set can be safely edited inline via Rivet's
 * optimistic-locking `grid_commit_tx` pipeline (Navicat-style quick edit):
 * - Single-table SELECT containing all primary key columns -> full inline edit + insert + delete.
 * - Multi-table JOIN where the base FROM table's full PK and unambiguous base columns are selected
 *   -> inline edit & delete on base-table columns only; joined columns are strictly read-only.
 * - Aggregate / DISTINCT / UNION / missing PK queries -> read-only with clear explanation.
 */
export function resolveEditableResultTarget(
  sql: string,
  resultColumns: string[],
  schemaSnapshot: SchemaSnapshotDto | null,
): EditableResultTarget {
  const emptyReadOnly = (reason: string): EditableResultTarget => ({
    editable: false,
    reason,
    pkColumns: [],
    editableColumns: new Set(),
    readOnlyColumns: new Set(resultColumns),
    isJoinBaseOnly: false,
  });

  if (!sql.trim() || resultColumns.length === 0 || !schemaSnapshot) {
    return emptyReadOnly('无可用表结构或结果集');
  }

  // Reject duplicate output column names (ambiguous for optimistic-lock commit)
  const seenOut = new Set<string>();
  for (const col of resultColumns) {
    const low = col.toLowerCase();
    if (seenOut.has(low)) {
      return emptyReadOnly(`结果集存在重复列名「${col}」，不可直接编辑`);
    }
    seenOut.add(low);
  }

  const cleaned = stripCommentsAndStrings(sql).trim().replace(/;+\s*$/, '');
  if (!/^SELECT\b/i.test(cleaned)) {
    return emptyReadOnly('仅 SELECT 查询结果支持快速编辑');
  }
  if (/^SELECT\s+DISTINCT\b/i.test(cleaned)) {
    return emptyReadOnly('DISTINCT 去重结果不可直接编辑');
  }
  if (/\b(GROUP\s+BY|HAVING|UNION|INTERSECT|EXCEPT)\b/i.test(cleaned)) {
    return emptyReadOnly('包含聚合或集合运算的结果集不可直接编辑');
  }

  // Locate top-level SELECT ... FROM
  let depth = 0;
  let fromPos = -1;
  const upper = cleaned.toUpperCase();
  for (let i = 6; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (
      depth === 0 &&
      upper.startsWith('FROM', i) &&
      (i === 0 || !/[A-Z0-9_$]/.test(upper[i - 1]!)) &&
      (i + 4 >= upper.length || !/[A-Z0-9_$]/.test(upper[i + 4]!))
    ) {
      fromPos = i;
      break;
    }
  }
  if (fromPos === -1) {
    return emptyReadOnly('查询未指定目标数据表');
  }

  const selectBody = cleaned.slice(6, fromPos).trim();
  const afterFrom = cleaned.slice(fromPos + 4).trim();
  if (afterFrom.startsWith('(')) {
    return emptyReadOnly('子查询结果不可直接编辑');
  }

  const fromMatch =
    /^(?:([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?)\.)?([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?)(?:\s+(?:AS\s+)?([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?))?/i.exec(
      afterFrom,
    );
  if (!fromMatch) {
    return emptyReadOnly('无法解析 FROM 目标表名');
  }

  const targetSchema = fromMatch[1] ? unquoteIdent(fromMatch[1]) : null;
  const targetTableName = unquoteIdent(fromMatch[2]!);
  const rawAlias = fromMatch[3] ? unquoteIdent(fromMatch[3]) : null;
  const baseAlias =
    rawAlias && !CLAUSE_KEYWORDS.has(rawAlias.toUpperCase())
      ? rawAlias.toLowerCase()
      : targetTableName.toLowerCase();

  const tableMeta = schemaSnapshot.tables.find(
    (t) =>
      t.name.toLowerCase() === targetTableName.toLowerCase() &&
      (!targetSchema || !t.schema || t.schema.toLowerCase() === targetSchema.toLowerCase()),
  );
  if (!tableMeta) {
    return emptyReadOnly(`未在当前连接元数据中找到物理表「${targetTableName}」（视图不可直接编辑）`);
  }

  const pkColumns = tableMeta.columns.filter((c) => c.isPrimaryKey).map((c) => c.name);
  if (pkColumns.length === 0) {
    return emptyReadOnly(`表「${tableMeta.name}」无主键，无法使用乐观锁快速编辑`);
  }

  const hasJoin = /\bJOIN\b/i.test(afterFrom);
  const baseColSet = new Set(tableMeta.columns.map((c) => c.name.toLowerCase()));
  const projections = parseSelectProjections(selectBody);

  // Collect joined table columns if JOIN is present so unqualified ambiguous columns stay read-only
  const joinedColSet = new Set<string>();
  if (hasJoin) {
    const joinRe = /\bJOIN\s+(?:[`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?\.)?([`"\[]?[A-Za-z_][A-Za-z0-9_$]*[`"\]]?)/gi;
    let jm: RegExpExecArray | null;
    while ((jm = joinRe.exec(afterFrom)) !== null) {
      const jtName = unquoteIdent(jm[1]!).toLowerCase();
      const jt = schemaSnapshot.tables.find((t) => t.name.toLowerCase() === jtName);
      if (jt) {
        for (const c of jt.columns) joinedColSet.add(c.name.toLowerCase());
      }
    }
  }

  const baseQualifiers = new Set([baseAlias, tableMeta.name.toLowerCase()]);
  const editableColumns = new Set<string>();
  const readOnlyColumns = new Set<string>();

  const hasBaseStar = projections.some(
    (p) => p.isStar && (p.qualifier === null || baseQualifiers.has(p.qualifier)),
  );

  for (const colName of resultColumns) {
    const low = colName.toLowerCase();
    if (!baseColSet.has(low)) {
      readOnlyColumns.add(colName);
      continue;
    }
    if (!hasJoin) {
      const explicit = projections.find((p) => !p.isStar && p.outputName.toLowerCase() === low);
      if (hasBaseStar || (explicit && explicit.sourceColumn?.toLowerCase() === low)) {
        editableColumns.add(colName);
      } else {
        readOnlyColumns.add(colName);
      }
    } else {
      // In a JOIN query, allow editing ONLY columns unambiguously belonging to the base FROM table
      const explicit = projections.find((p) => !p.isStar && p.outputName.toLowerCase() === low);
      if (explicit) {
        const fromBase =
          explicit.sourceColumn?.toLowerCase() === low &&
          ((explicit.qualifier !== null && baseQualifiers.has(explicit.qualifier)) ||
            (explicit.qualifier === null && !joinedColSet.has(low)));
        if (fromBase) {
          editableColumns.add(colName);
        } else {
          readOnlyColumns.add(colName);
        }
      } else if (hasBaseStar && !joinedColSet.has(low)) {
        editableColumns.add(colName);
      } else {
        readOnlyColumns.add(colName);
      }
    }
  }

  // Verify ALL primary key columns of the base table are present & unambiguous in editableColumns
  const editableLower = new Set(Array.from(editableColumns).map((c) => c.toLowerCase()));
  const missingPks = pkColumns.filter((pk) => !editableLower.has(pk.toLowerCase()));
  if (missingPks.length > 0) {
    return emptyReadOnly(`结果集未包含主表 ${tableMeta.name} 的主键列 (${missingPks.join(', ')})`);
  }

  return {
    editable: true,
    tableMeta,
    pkColumns,
    editableColumns,
    readOnlyColumns,
    isJoinBaseOnly: hasJoin,
  };
}
