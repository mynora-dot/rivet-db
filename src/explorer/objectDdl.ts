import type {
  RoutineKindDto,
  SchemaIndexDto,
  SchemaRoutineDto,
  SchemaTriggerDto,
} from '../ipc/query_v1';
import { formatSqlScript } from '../sql/formatter';

export type ObjectEngineKind = 'sqlite' | 'mysql' | 'postgres';

function quoteIdent(engine: ObjectEngineKind, ident: string): string {
  if (engine === 'mysql') {
    return `\`${ident.replace(/`/g, '``')}\``;
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

function qualifyIdent(
  engine: ObjectEngineKind,
  schema: string | null | undefined,
  name: string,
): string {
  const qName = quoteIdent(engine, name);
  if (schema && schema.trim() && !(engine === 'sqlite' && schema.trim() === 'main')) {
    return `${quoteIdent(engine, schema.trim())}.${qName}`;
  }
  return qName;
}

function escapeSqlString(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '').trim();
}

// ============================================================================
// 1. Index Designer (Navicat Index Designer)
// ============================================================================

export type IndexKindOption = 'NORMAL' | 'UNIQUE' | 'FULLTEXT' | 'SPATIAL' | 'PRIMARY';

export interface IndexColumnDraft {
  id: string;
  name: string;
  order: 'ASC' | 'DESC';
  subPart: string;
}

export interface IndexDraftState {
  tableName: string;
  indexType: IndexKindOption;
  method: string;
  columns: IndexColumnDraft[];
  whereClause: string;
  comment: string;
  isPrimary: boolean;
}

export function parseIndexDraft(
  engine: ObjectEngineKind,
  indexMeta: SchemaIndexDto | null | undefined,
  rawDdl: string | null | undefined,
  fallbackTableName?: string | null,
): IndexDraftState {
  const ddl = (rawDdl || indexMeta?.definitionSql || '').trim();
  const isPrimary = Boolean(indexMeta?.isPrimary);
  let indexType: IndexKindOption = isPrimary
    ? 'PRIMARY'
    : indexMeta?.unique
      ? 'UNIQUE'
      : 'NORMAL';

  if (!isPrimary && ddl) {
    if (/\bCREATE\s+FULLTEXT\s+INDEX\b/i.test(ddl)) indexType = 'FULLTEXT';
    else if (/\bCREATE\s+SPATIAL\s+INDEX\b/i.test(ddl)) indexType = 'SPATIAL';
    else if (/\bCREATE\s+UNIQUE\s+INDEX\b/i.test(ddl)) indexType = 'UNIQUE';
  }

  let method = (indexMeta?.method || '').trim().toUpperCase();
  if (!method && ddl) {
    const usingMatch = ddl.match(/\bUSING\s+([A-Za-z0-9_]+)/i);
    if (usingMatch?.[1]) method = usingMatch[1].toUpperCase();
  }
  if (!method) {
    method = engine === 'postgres' ? 'BTREE' : 'BTREE';
  }
  if (indexType === 'FULLTEXT' && method === 'FULLTEXT') {
    method = 'BTREE';
  }

  let whereClause = '';
  const whereMatch = ddl.match(/\bWHERE\s+(.+?)(?:\s+COMMENT\s+'|$|;)/i);
  if (whereMatch?.[1]) {
    whereClause = stripTrailingSemicolon(whereMatch[1]);
  }

  let comment = '';
  const commentMatch = ddl.match(/\bCOMMENT\s+'((?:''|[^'])*)'/i);
  if (commentMatch?.[1]) {
    comment = commentMatch[1].replace(/''/g, "'");
  }

  // Parse columns with optional prefix length / ASC / DESC from DDL, falling back to indexMeta.columns
  let columns: IndexColumnDraft[] = [];
  const metaCols = indexMeta?.columns ?? [];
  if (metaCols.length > 0) {
    columns = metaCols.map((c, idx) => ({
      id: `icol-${idx}-${c}`,
      name: c,
      order: 'ASC',
      subPart: '',
    }));
  } else if (ddl) {
    const parenMatch = ddl.match(/\(([^()]+(?:\([^()]*\)[^()]*)*)\)/);
    if (parenMatch?.[1]) {
      const parts = parenMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
      columns = parts.map((p, idx) => {
        const order: 'ASC' | 'DESC' = /\bDESC\s*$/i.test(p) ? 'DESC' : 'ASC';
        const cleaned = p.replace(/\b(ASC|DESC)\s*$/i, '').trim();
        const subMatch = cleaned.match(/^([`"]?[^`"(]+[`"]?)\s*\((\d+)\)$/);
        const rawName = subMatch?.[1] ?? cleaned;
        return {
          id: `icol-${idx}`,
          name: rawName.replace(/^[`"]|[`"]$/g, '').trim(),
          order,
          subPart: subMatch?.[2] ?? '',
        };
      });
    }
  }

  return {
    tableName: indexMeta?.tableName || fallbackTableName || '',
    indexType,
    method,
    columns,
    whereClause,
    comment,
    isPrimary,
  };
}

export function buildIndexDdl(options: {
  engine: ObjectEngineKind;
  schema?: string | null;
  name: string;
  draft: IndexDraftState;
  includeDrop?: boolean;
}): string {
  const { engine, schema, name, draft, includeDrop = false } = options;
  const qName = quoteIdent(engine, name);
  const qualName = qualifyIdent(engine, schema, name);
  const qualTable = qualifyIdent(engine, schema, draft.tableName || 'table_name');

  const colExprs = draft.columns
    .filter((c) => c.name.trim().length > 0)
    .map((c) => {
      const base = quoteIdent(engine, c.name.trim());
      const sub =
        engine === 'mysql' && c.subPart.trim() && /^\d+$/.test(c.subPart.trim())
          ? `(${c.subPart.trim()})`
          : '';
      const dir = c.order === 'DESC' ? ' DESC' : '';
      return `${base}${sub}${dir}`;
    });
  const colList = colExprs.length > 0 ? colExprs.join(', ') : '/* 选择至少一个字段 */';

  if (draft.isPrimary) {
    return `ALTER TABLE ${qualTable} ADD PRIMARY KEY (${colList});`;
  }

  const lines: string[] = [];
  if (includeDrop) {
    if (engine === 'mysql') {
      lines.push(`DROP INDEX ${qName} ON ${qualTable};`);
    } else {
      lines.push(`DROP INDEX IF EXISTS ${qualName};`);
    }
  }

  if (engine === 'mysql') {
    const typeKw =
      draft.indexType === 'UNIQUE'
        ? 'UNIQUE '
        : draft.indexType === 'FULLTEXT'
          ? 'FULLTEXT '
          : draft.indexType === 'SPATIAL'
            ? 'SPATIAL '
            : '';
    const usingClause =
      draft.indexType !== 'FULLTEXT' &&
      draft.indexType !== 'SPATIAL' &&
      draft.method &&
      draft.method.toUpperCase() !== 'DEFAULT'
        ? ` USING ${draft.method.toUpperCase()}`
        : '';
    const commentClause = draft.comment.trim()
      ? ` COMMENT ${escapeSqlString(draft.comment.trim())}`
      : '';
    lines.push(
      `CREATE ${typeKw}INDEX ${qName} ON ${qualTable} (${colList})${usingClause}${commentClause};`,
    );
    return lines.join('\n');
  }

  if (engine === 'postgres') {
    const uniq = draft.indexType === 'UNIQUE' ? 'UNIQUE ' : '';
    const methodLower = (draft.method || 'btree').toLowerCase();
    const whereSql = draft.whereClause.trim() ? `\nWHERE ${draft.whereClause.trim()}` : '';
    lines.push(
      `CREATE ${uniq}INDEX ${qName} ON ${qualTable} USING ${methodLower} (${colList})${whereSql};`,
    );
    if (draft.comment.trim()) {
      lines.push(`COMMENT ON INDEX ${qualName} IS ${escapeSqlString(draft.comment.trim())};`);
    }
    return lines.join('\n');
  }

  // SQLite
  const uniq = draft.indexType === 'UNIQUE' ? 'UNIQUE ' : '';
  const whereSql = draft.whereClause.trim() ? `\nWHERE ${draft.whereClause.trim()}` : '';
  lines.push(`CREATE ${uniq}INDEX ${qualName} ON ${quoteIdent('sqlite', draft.tableName || 'table_name')} (${colList})${whereSql};`);
  return lines.join('\n');
}

// ============================================================================
// 2. Trigger Designer (Navicat Trigger Designer)
// ============================================================================

export type TriggerTimingOption = 'BEFORE' | 'AFTER' | 'INSTEAD OF';
export type TriggerEventOption = 'INSERT' | 'UPDATE' | 'DELETE';
export type TriggerGranularity = 'ROW' | 'STATEMENT';

export interface TriggerDraftState {
  tableName: string;
  timing: TriggerTimingOption;
  events: TriggerEventOption[];
  granularity: TriggerGranularity;
  definer: string;
  whenClause: string;
  bodySql: string;
}

export function parseTriggerDraft(
  _engine: ObjectEngineKind,
  triggerMeta: SchemaTriggerDto | null | undefined,
  rawDdl: string | null | undefined,
  fallbackTableName?: string | null,
): TriggerDraftState {
  const ddl = (rawDdl || triggerMeta?.definitionSql || '').trim();
  let tableName = triggerMeta?.tableName || fallbackTableName || '';
  let timing: TriggerTimingOption = 'BEFORE';
  let events: TriggerEventOption[] = [];
  let granularity: TriggerGranularity = 'ROW';
  let definer = '';
  let whenClause = '';
  let bodySql = '';

  const metaTiming = (triggerMeta?.timing || '').trim().toUpperCase();
  if (metaTiming === 'AFTER' || metaTiming === 'BEFORE' || metaTiming === 'INSTEAD OF') {
    timing = metaTiming;
  }

  if (triggerMeta?.events && triggerMeta.events.length > 0) {
    for (const ev of triggerMeta.events) {
      const up = ev.trim().toUpperCase();
      if ((up === 'INSERT' || up === 'UPDATE' || up === 'DELETE') && !events.includes(up)) {
        events.push(up);
      }
    }
  }

  if (ddl) {
    const defMatch = ddl.match(/\bDEFINER\s*=\s*(`[^`]+`@`[^`]+`|'[^']+'@'[^']+'|[^\s]+)/i);
    if (defMatch?.[1]) definer = defMatch[1].trim();

    const timingMatch = ddl.match(/\b(BEFORE|AFTER|INSTEAD\s+OF)\s+(INSERT|UPDATE|DELETE)/i);
    if (timingMatch?.[1]) {
      const t = timingMatch[1].replace(/\s+/g, ' ').toUpperCase();
      if (t === 'BEFORE' || t === 'AFTER' || t === 'INSTEAD OF') timing = t;
    }

    if (events.length === 0) {
      const evBlockMatch = ddl.match(
        /\b(?:BEFORE|AFTER|INSTEAD\s+OF)\s+((?:INSERT|UPDATE|DELETE)(?:\s+OR\s+(?:INSERT|UPDATE|DELETE))*)\s+ON\b/i,
      );
      if (evBlockMatch?.[1]) {
        const found = evBlockMatch[1].toUpperCase().match(/\b(INSERT|UPDATE|DELETE)\b/g) ?? [];
        for (const f of found) {
          const cast = f as TriggerEventOption;
          if (!events.includes(cast)) events.push(cast);
        }
      }
    }

    if (!tableName) {
      const onMatch = ddl.match(
        /\bON\s+(?:(?:`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)\s*\.\s*)?(`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)/i,
      );
      if (onMatch?.[1]) tableName = onMatch[1].replace(/^[`"]|[`"]$/g, '');
    }

    if (/\bFOR\s+EACH\s+STATEMENT\b/i.test(ddl)) {
      granularity = 'STATEMENT';
    }

    const rowIdxMatch = ddl.match(/\bFOR\s+EACH\s+(?:ROW|STATEMENT)\b/i);
    if (rowIdxMatch && rowIdxMatch.index !== undefined) {
      let afterRow = ddl.slice(rowIdxMatch.index + rowIdxMatch[0].length).trim();
      const whenMatch = afterRow.match(/^WHEN\s*\(([\s\S]*?)\)\s+(BEGIN\b|EXECUTE\b|[\s\S]+)$/i);
      if (whenMatch?.[1] && whenMatch[2]) {
        whenClause = whenMatch[1].trim();
        afterRow = whenMatch[2].trim();
      }
      bodySql = stripTrailingSemicolon(afterRow);
    } else if (/^\s*BEGIN\b/i.test(ddl)) {
      bodySql = stripTrailingSemicolon(ddl);
    } else {
      const beginIdx = ddl.search(/\bBEGIN\b/i);
      if (beginIdx >= 0) {
        bodySql = stripTrailingSemicolon(ddl.slice(beginIdx));
      } else {
        bodySql = stripTrailingSemicolon(ddl);
      }
    }
  }

  if (events.length === 0) {
    events = ['INSERT'];
  }

  return {
    tableName,
    timing,
    events,
    granularity,
    definer,
    whenClause,
    bodySql: bodySql || 'BEGIN\n  -- trigger logic\nEND',
  };
}

export function buildTriggerDdl(options: {
  engine: ObjectEngineKind;
  schema?: string | null;
  name: string;
  draft: TriggerDraftState;
  includeDrop?: boolean;
}): string {
  const { engine, schema, name, draft, includeDrop = false } = options;
  const qName = quoteIdent(engine, name);
  const qualName = qualifyIdent(engine, schema, name);
  const qualTable = qualifyIdent(engine, schema, draft.tableName || 'table_name');
  const cleanBody = stripTrailingSemicolon(draft.bodySql) || 'BEGIN\nEND';
  const eventsSql =
    engine === 'mysql'
      ? draft.events[0] || 'INSERT'
      : (draft.events.length > 0 ? draft.events : ['INSERT']).join(' OR ');

  const lines: string[] = [];
  if (includeDrop) {
    if (engine === 'postgres') {
      lines.push(`DROP TRIGGER IF EXISTS ${qName} ON ${qualTable};`);
    } else {
      lines.push(`DROP TRIGGER IF EXISTS ${qualName};`);
    }
  }

  if (engine === 'mysql') {
    const defPart = draft.definer.trim() ? `DEFINER = ${draft.definer.trim()} ` : '';
    lines.push(
      `CREATE ${defPart}TRIGGER ${qName}\n${draft.timing} ${eventsSql} ON ${quoteIdent('mysql', draft.tableName || 'table_name')}\nFOR EACH ROW\n${cleanBody};`,
    );
    return lines.join('\n');
  }

  if (engine === 'postgres') {
    const whenPart = draft.whenClause.trim() ? `\nWHEN (${draft.whenClause.trim()})` : '';
    lines.push(
      `CREATE TRIGGER ${qName}\n${draft.timing} ${eventsSql} ON ${qualTable}\nFOR EACH ${draft.granularity}${whenPart}\n${cleanBody};`,
    );
    return lines.join('\n');
  }

  // SQLite
  const whenPart = draft.whenClause.trim() ? `\nWHEN (${draft.whenClause.trim()})` : '';
  lines.push(
    `CREATE TRIGGER ${qualName}\n${draft.timing} ${eventsSql} ON ${quoteIdent('sqlite', draft.tableName || 'table_name')}\nFOR EACH ROW${whenPart}\n${cleanBody};`,
  );
  return lines.join('\n');
}

// ============================================================================
// 3. Function / Procedure Designer (Navicat Function/Procedure Designer)
// ============================================================================

export type ParamModeOption = 'IN' | 'OUT' | 'INOUT';
export type MysqlDataAccessOption =
  | 'CONTAINS SQL'
  | 'NO SQL'
  | 'READS SQL DATA'
  | 'MODIFIES SQL DATA';
export type PgVolatilityOption = 'VOLATILE' | 'STABLE' | 'IMMUTABLE';

export interface RoutineParamDraft {
  id: string;
  mode: ParamModeOption;
  name: string;
  dataType: string;
  defaultValue: string;
}

export interface RoutineDraftState {
  routineKind: RoutineKindDto;
  params: RoutineParamDraft[];
  returnType: string;
  language: string;
  definer: string;
  sqlSecurity: 'DEFINER' | 'INVOKER';
  deterministic: boolean;
  dataAccess: MysqlDataAccessOption;
  volatility: PgVolatilityOption;
  strict: boolean;
  comment: string;
  bodySql: string;
}

function splitTopLevelCommas(src: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    const prev = i > 0 ? src[i - 1] : '';
    if (inSingle) {
      cur += ch;
      if (ch === "'" && prev !== '\\') inSingle = false;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '"' && prev !== '\\') inDouble = false;
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inBacktick = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function parseRoutineParamsList(rawParams: string): RoutineParamDraft[] {
  const trimmed = rawParams.trim();
  if (!trimmed) return [];
  const items = splitTopLevelCommas(trimmed);
  return items.map((item, idx) => {
    let rest = item.trim();
    let mode: ParamModeOption = 'IN';
    const modeMatch = rest.match(/^(INOUT|OUT|IN)\s+/i);
    if (modeMatch?.[1]) {
      mode = modeMatch[1].toUpperCase() as ParamModeOption;
      rest = rest.slice(modeMatch[0].length).trim();
    }

    let defaultValue = '';
    const defMatch = rest.match(/\s+(?:DEFAULT|=)\s+(.+)$/i);
    if (defMatch?.[1] && defMatch.index !== undefined) {
      defaultValue = defMatch[1].trim();
      rest = rest.slice(0, defMatch.index).trim();
    }

    const nameMatch = rest.match(/^(`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/);
    let name = `p${idx + 1}`;
    let dataType = rest;
    if (nameMatch?.[1] && nameMatch[2]) {
      name = nameMatch[1].replace(/^[`"]|[`"]$/g, '');
      dataType = nameMatch[2].trim();
    }

    return {
      id: `rparam-${idx}-${name}`,
      mode,
      name,
      dataType,
      defaultValue,
    };
  });
}

function extractBalancedParens(text: string, openIdx: number): { content: string; closeIdx: number } | null {
  if (text[openIdx] !== '(') return null;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    const prev = i > 0 ? text[i - 1] : '';
    if (inSingle) {
      if (ch === "'" && prev !== '\\') inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && prev !== '\\') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === '`') inBacktick = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inBacktick = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return { content: text.slice(openIdx + 1, i), closeIdx: i };
      }
    }
  }
  return null;
}

export function parseRoutineDraft(
  engine: ObjectEngineKind,
  routineKind: RoutineKindDto,
  routineMeta: SchemaRoutineDto | null | undefined,
  rawDdl: string | null | undefined,
): RoutineDraftState {
  const ddl = (rawDdl || routineMeta?.definitionSql || '').trim();
  let params: RoutineParamDraft[] = [];
  let returnType = (routineMeta?.returnType || '').trim();
  let language = (routineMeta?.language || (engine === 'postgres' ? 'plpgsql' : 'SQL')).trim();
  let definer = '';
  let sqlSecurity: 'DEFINER' | 'INVOKER' = engine === 'postgres' ? 'INVOKER' : 'DEFINER';
  let deterministic = false;
  let dataAccess: MysqlDataAccessOption = 'CONTAINS SQL';
  let volatility: PgVolatilityOption = 'VOLATILE';
  let strict = false;
  let comment = '';
  let bodySql = (routineMeta?.definitionSql || '').trim();

  if (ddl) {
    const defMatch = ddl.match(/\bDEFINER\s*=\s*(`[^`]+`@`[^`]+`|'[^']+'@'[^']+'|[^\s]+)/i);
    if (defMatch?.[1]) definer = defMatch[1].trim();

    // Extract parameter list right after `FUNCTION|PROCEDURE [schema.]name(...)`
    const sigMatch = ddl.match(
      /\b(?:FUNCTION|PROCEDURE)\s+(?:(?:`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)\s*\.\s*)?(?:`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)\s*\(/i,
    );
    let afterSig = ddl;
    if (sigMatch && sigMatch.index !== undefined) {
      const openIdx = sigMatch.index + sigMatch[0].length - 1;
      const paren = extractBalancedParens(ddl, openIdx);
      if (paren) {
        params = parseRoutineParamsList(paren.content);
        afterSig = ddl.slice(paren.closeIdx + 1).trim();
      }
    }

    // Parse return type (`RETURNS ...`)
    const retMatch = afterSig.match(
      /^\s*RETURNS\s+([^\r\n]+?)(?=\s+(?:CHARSET|CHARACTER\s+SET|COLLATE|DETERMINISTIC|NOT\s+DETERMINISTIC|NO\s+SQL|CONTAINS\s+SQL|READS\s+SQL\s+DATA|MODIFIES\s+SQL\s+DATA|SQL\s+SECURITY|COMMENT|LANGUAGE|AS|BEGIN|RETURN|IMMUTABLE|STABLE|VOLATILE|STRICT|SECURITY)\b|$)/i,
    );
    if (retMatch?.[1]) {
      returnType = retMatch[1].trim();
    }

    if (/\bNOT\s+DETERMINISTIC\b/i.test(afterSig)) {
      deterministic = false;
    } else if (/\bDETERMINISTIC\b/i.test(afterSig)) {
      deterministic = true;
    }

    if (/\bNO\s+SQL\b/i.test(afterSig)) dataAccess = 'NO SQL';
    else if (/\bREADS\s+SQL\s+DATA\b/i.test(afterSig)) dataAccess = 'READS SQL DATA';
    else if (/\bMODIFIES\s+SQL\s+DATA\b/i.test(afterSig)) dataAccess = 'MODIFIES SQL DATA';
    else if (/\bCONTAINS\s+SQL\b/i.test(afterSig)) dataAccess = 'CONTAINS SQL';

    const secMatch = afterSig.match(/\b(?:SQL\s+)?SECURITY\s+(DEFINER|INVOKER)\b/i);
    if (secMatch?.[1]) {
      sqlSecurity = secMatch[1].toUpperCase() as 'DEFINER' | 'INVOKER';
    }

    const langMatch = afterSig.match(/\bLANGUAGE\s+([A-Za-z0-9_]+)/i);
    if (langMatch?.[1]) language = langMatch[1];

    const volMatch = afterSig.match(/\b(IMMUTABLE|STABLE|VOLATILE)\b/i);
    if (volMatch?.[1]) volatility = volMatch[1].toUpperCase() as PgVolatilityOption;

    if (/\b(STRICT|RETURNS\s+NULL\s+ON\s+NULL\s+INPUT)\b/i.test(afterSig)) {
      strict = true;
    }

    const cmtMatch = afterSig.match(/\bCOMMENT\s+'((?:''|[^'])*)'/i);
    if (cmtMatch?.[1]) {
      comment = cmtMatch[1].replace(/''/g, "'");
    }

    // Extract routine body
    if (engine === 'postgres') {
      const dollarMatch = afterSig.match(/\bAS\s+(\$[A-Za-z0-9_]*\$)([\s\S]*?)\1/i);
      if (dollarMatch?.[2] !== undefined) {
        bodySql = dollarMatch[2].trim();
      } else {
        const singleAs = afterSig.match(/\bAS\s+'((?:''|[^'])*)'/i);
        if (singleAs?.[1]) bodySql = singleAs[1].replace(/''/g, "'").trim();
      }
    } else {
      const beginIdx = afterSig.search(/\bBEGIN\b/i);
      const returnIdx = afterSig.search(/\bRETURN\b(?!S)/i);
      if (beginIdx >= 0) {
        bodySql = stripTrailingSemicolon(afterSig.slice(beginIdx));
      } else if (returnIdx >= 0) {
        bodySql = stripTrailingSemicolon(afterSig.slice(returnIdx));
      } else if (!bodySql) {
        bodySql = stripTrailingSemicolon(afterSig);
      }
    }
  }

  if (params.length === 0 && routineMeta?.arguments?.trim()) {
    params = parseRoutineParamsList(routineMeta.arguments);
  }

  if (!returnType && routineKind === 'function') {
    returnType = engine === 'postgres' ? 'text' : 'VARCHAR(255)';
  }

  if (!bodySql) {
    bodySql =
      engine === 'postgres'
        ? 'BEGIN\n  RETURN NULL;\nEND;'
        : routineKind === 'function'
          ? 'BEGIN\n  RETURN NULL;\nEND'
          : 'BEGIN\n  SELECT 1;\nEND';
  }

  return {
    routineKind,
    params,
    returnType,
    language,
    definer,
    sqlSecurity,
    deterministic,
    dataAccess,
    volatility,
    strict,
    comment,
    bodySql,
  };
}

export function buildRoutineDdl(options: {
  engine: ObjectEngineKind;
  schema?: string | null;
  name: string;
  draft: RoutineDraftState;
  includeDrop?: boolean;
}): string {
  const { engine, schema, name, draft, includeDrop = false } = options;
  const kw = draft.routineKind === 'procedure' ? 'PROCEDURE' : 'FUNCTION';
  const qName = quoteIdent(engine, name);
  const qualName = qualifyIdent(engine, schema, name);

  const paramSql = draft.params
    .filter((p) => p.name.trim() && p.dataType.trim())
    .map((p) => {
      const showMode =
        draft.routineKind === 'procedure' || engine === 'postgres' || p.mode !== 'IN';
      const modePrefix = showMode ? `${p.mode} ` : '';
      const defPart =
        engine === 'postgres' && p.defaultValue.trim()
          ? ` DEFAULT ${p.defaultValue.trim()}`
          : '';
      return `${modePrefix}${quoteIdent(engine, p.name.trim())} ${p.dataType.trim()}${defPart}`;
    })
    .join(', ');

  if (engine === 'mysql') {
    const lines: string[] = [];
    if (includeDrop) {
      lines.push(`DROP ${kw} IF EXISTS ${qName};`);
    }
    const defPart = draft.definer.trim() ? `DEFINER = ${draft.definer.trim()} ` : '';
    const headerLines: string[] = [`CREATE ${defPart}${kw} ${qName}(${paramSql})`];
    if (draft.routineKind === 'function') {
      headerLines.push(`RETURNS ${draft.returnType.trim() || 'VARCHAR(255)'}`);
    }
    if (draft.deterministic) {
      headerLines.push('DETERMINISTIC');
    } else if (draft.routineKind === 'function') {
      headerLines.push('NOT DETERMINISTIC');
    }
    headerLines.push(draft.dataAccess);
    headerLines.push(`SQL SECURITY ${draft.sqlSecurity}`);
    if (draft.comment.trim()) {
      headerLines.push(`COMMENT ${escapeSqlString(draft.comment.trim())}`);
    }
    const cleanBody = stripTrailingSemicolon(draft.bodySql) || 'BEGIN\nEND';
    lines.push(`${headerLines.join('\n')}\n${cleanBody};`);
    return lines.join('\n');
  }

  if (engine === 'postgres') {
    const headerLines: string[] = [`CREATE OR REPLACE ${kw} ${qualName}(${paramSql})`];
    if (draft.routineKind === 'function') {
      headerLines.push(`RETURNS ${draft.returnType.trim() || 'void'}`);
    }
    headerLines.push(`LANGUAGE ${draft.language.trim() || 'plpgsql'}`);
    if (draft.routineKind === 'function') {
      headerLines.push(draft.volatility);
      if (draft.strict) headerLines.push('STRICT');
    }
    if (draft.sqlSecurity === 'DEFINER') {
      headerLines.push('SECURITY DEFINER');
    }
    const cleanBody = draft.bodySql.trim() || 'BEGIN\nEND;';
    return `${headerLines.join('\n')}\nAS $function$\n${cleanBody}\n$function$;`;
  }

  return `-- SQLite 不支持原生存储函数或存储过程 (${name})`;
}

export interface RoutineCallArgInput {
  param: RoutineParamDraft;
  value: string;
  isNull: boolean;
  rawMode: boolean;
}

function isNumericSqlType(dataType: string): boolean {
  return /(^|\b)(INT|INTEGER|BIGINT|SMALLINT|TINYINT|MEDIUMINT|DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL|NUMBER)\b/i.test(
    dataType,
  );
}

/**
 * Generates an executable `SELECT fn(...)` or `CALL proc(...)` statement for Navicat-style Run Routine.
 */
export function buildRoutineCallSql(options: {
  engine: ObjectEngineKind;
  schema?: string | null;
  name: string;
  routineKind: RoutineKindDto;
  args: RoutineCallArgInput[];
}): string {
  const { engine, schema, name, routineKind, args } = options;
  const qualName =
    engine === 'mysql' ? quoteIdent('mysql', name) : qualifyIdent(engine, schema, name);

  const formattedArgs = args
    .filter((a) => a.param.mode !== 'OUT')
    .map((a) => {
      if (a.isNull) return 'NULL';
      const trimmed = a.value.trim();
      if (a.rawMode) return trimmed || 'NULL';
      if (isNumericSqlType(a.param.dataType) && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        return trimmed;
      }
      if (/^(TRUE|FALSE)$/i.test(trimmed) && /\bBOOL/i.test(a.param.dataType)) {
        return trimmed.toUpperCase();
      }
      return escapeSqlString(a.value);
    })
    .join(', ');

  if (routineKind === 'procedure') {
    return `CALL ${qualName}(${formattedArgs});`;
  }
  return `SELECT ${qualName}(${formattedArgs}) AS result;`;
}

export function formatRoutineOrTriggerBody(bodySql: string): string {
  return formatSqlScript(bodySql);
}
