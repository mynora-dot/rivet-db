import { formatSqlScript } from '../sql/formatter';

export type ViewEngineKind = 'sqlite' | 'mysql' | 'postgres';
export type MysqlViewAlgorithm = 'UNDEFINED' | 'MERGE' | 'TEMPTABLE';
export type MysqlViewSecurity = 'DEFINER' | 'INVOCATOR';
export type ViewCheckOption = 'NONE' | 'CASCADED' | 'LOCAL';

export interface ParsedViewDefinition {
  selectSql: string;
  algorithm: MysqlViewAlgorithm;
  definer: string;
  sqlSecurity: MysqlViewSecurity;
  checkOption: ViewCheckOption;
  isMaterialized: boolean;
}

export interface BuildViewDdlOptions {
  engine: ViewEngineKind;
  schema?: string | null;
  name: string;
  selectSql: string;
  algorithm?: MysqlViewAlgorithm;
  definer?: string;
  sqlSecurity?: MysqlViewSecurity;
  checkOption?: ViewCheckOption;
  isMaterialized?: boolean;
}

export interface InferredViewColumn {
  name: string;
  expression: string;
}

function quoteIdent(engine: ViewEngineKind, ident: string): string {
  if (engine === 'mysql') {
    return `\`${ident.replace(/`/g, '``')}\``;
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '').trim();
}

/**
 * Parses a raw `CREATE VIEW ... AS SELECT ...` DDL (such as MySQL's `SHOW CREATE VIEW`,
 * PostgreSQL's `information_schema.views` / synthesized DDL, or SQLite's `sqlite_master.sql`)
 * into Navicat-style editable `Definition` (SELECT body) + `Advanced` options.
 */
export function parseViewDdl(
  _engine: ViewEngineKind,
  rawDdl: string | null | undefined,
  fallbackDefinitionSql?: string | null,
  isMaterializedHint = false,
): ParsedViewDefinition {
  const source = (rawDdl || '').trim();
  let algorithm: MysqlViewAlgorithm = 'UNDEFINED';
  let definer = '';
  let sqlSecurity: MysqlViewSecurity = 'DEFINER';
  let checkOption: ViewCheckOption = 'NONE';
  let isMaterialized = isMaterializedHint;
  let body = '';

  if (source) {
    if (/\bMATERIALIZED\s+VIEW\b/i.test(source)) {
      isMaterialized = true;
    }

    // Extract MySQL header options before `VIEW`
    const headerMatch = source.match(/^([\s\S]*?)\bVIEW\b/i);
    const header = headerMatch?.[1] ?? '';

    const algMatch = header.match(/\bALGORITHM\s*=\s*(UNDEFINED|MERGE|TEMPTABLE)\b/i);
    if (algMatch?.[1]) {
      algorithm = algMatch[1].toUpperCase() as MysqlViewAlgorithm;
    }

    const definerMatch = header.match(
      /\bDEFINER\s*=\s*(`[^`]+`@`[^`]+`|'[^']+'@'[^']+'|[^\s]+)/i,
    );
    if (definerMatch?.[1]) {
      definer = definerMatch[1].trim();
    }

    const secMatch = header.match(/\bSQL\s+SECURITY\s+(DEFINER|INVOCATOR)\b/i);
    if (secMatch?.[1]) {
      sqlSecurity = secMatch[1].toUpperCase() as MysqlViewSecurity;
    }

    // Extract `AS <select_body>`
    const asMatch = source.match(
      /\bVIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)\s*\.\s*)?(?:`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)(?:\s*\([^)]*\))?\s+AS\s+([\s\S]+)$/i,
    );
    if (asMatch?.[1]) {
      body = stripTrailingSemicolon(asMatch[1]);
    } else if (/^\s*(SELECT|WITH)\b/i.test(source)) {
      body = stripTrailingSemicolon(source);
    }
  }

  if (!body && fallbackDefinitionSql?.trim()) {
    body = stripTrailingSemicolon(fallbackDefinitionSql);
  }

  // Extract trailing `WITH [CASCADED | LOCAL] CHECK OPTION`
  const checkMatch = body.match(/\s+WITH\s+(?:(CASCADED|LOCAL)\s+)?CHECK\s+OPTION\s*$/i);
  if (checkMatch) {
    checkOption = (checkMatch[1]?.toUpperCase() as ViewCheckOption) || 'CASCADED';
    body = body.slice(0, checkMatch.index).trim();
  }

  const formattedBody = body ? formatSqlScript(body) : '';

  return {
    selectSql: formattedBody,
    algorithm,
    definer,
    sqlSecurity,
    checkOption,
    isMaterialized,
  };
}

/**
 * Generates the dialect-accurate DDL preview / execution script from Definition + Advanced options.
 */
export function buildViewDdl(options: BuildViewDdlOptions): string {
  const {
    engine,
    schema,
    name,
    selectSql,
    algorithm = 'UNDEFINED',
    definer = '',
    sqlSecurity = 'DEFINER',
    checkOption = 'NONE',
    isMaterialized = false,
  } = options;

  const cleanBody = stripTrailingSemicolon(selectSql) || 'SELECT 1';
  const qName = quoteIdent(engine, name);
  const qualifiedName =
    schema && schema.trim() && !(engine === 'sqlite' && schema.trim() === 'main')
      ? `${quoteIdent(engine, schema.trim())}.${qName}`
      : qName;

  if (engine === 'mysql') {
    const parts: string[] = ['CREATE OR REPLACE'];
    parts.push(`  ALGORITHM = ${algorithm}`);
    if (definer.trim()) {
      parts.push(`  DEFINER = ${definer.trim()}`);
    }
    parts.push(`  SQL SECURITY ${sqlSecurity}`);
    parts.push(`VIEW ${qName} AS`);
    const checkClause =
      checkOption !== 'NONE' ? `\nWITH ${checkOption} CHECK OPTION` : '';
    return `${parts.join('\n')}\n${cleanBody}${checkClause};`;
  }

  if (engine === 'postgres') {
    if (isMaterialized) {
      return `DROP MATERIALIZED VIEW IF EXISTS ${qualifiedName};\nCREATE MATERIALIZED VIEW ${qualifiedName} AS\n${cleanBody};`;
    }
    const checkClause =
      checkOption !== 'NONE' ? `\nWITH ${checkOption} CHECK OPTION` : '';
    return `CREATE OR REPLACE VIEW ${qualifiedName} AS\n${cleanBody}${checkClause};`;
  }

  // SQLite does not support CREATE OR REPLACE VIEW
  return `DROP VIEW IF EXISTS ${qualifiedName};\nCREATE VIEW ${qualifiedName} AS\n${cleanBody};`;
}

/**
 * Wraps a view's SELECT definition safely for inline live data preview without modifying the view.
 */
export function buildViewPreviewSql(
  engine: ViewEngineKind,
  selectSql: string,
  limit = 100,
): string {
  const clean = stripTrailingSemicolon(selectSql);
  if (!clean) return '';
  if (/\bLIMIT\s+\d+\b/i.test(clean)) {
    return `${clean};`;
  }
  const alias = engine === 'mysql' ? '`__rivet_view_preview`' : '"__rivet_view_preview"';
  return `SELECT * FROM (\n${clean}\n) AS ${alias} LIMIT ${limit};`;
}

/**
 * Best-effort extraction of output column names from a `SELECT ... FROM` statement,
 * used as a graceful fallback when server column metadata is unavailable.
 */
export function inferColumnsFromSelectSql(selectSql: string): InferredViewColumn[] {
  const src = selectSql.trim();
  if (!src) return [];

  // Find top-level SELECT ... FROM slice
  const selectMatch = src.match(/\bSELECT\s+(?:DISTINCT\s+)?/i);
  if (!selectMatch || selectMatch.index === undefined) return [];
  const start = selectMatch.index + selectMatch[0].length;

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let end = src.length;

  for (let i = start; i < src.length; i += 1) {
    const ch = src[i]!;
    const prev = i > 0 ? src[i - 1] : '';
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
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '`') {
      inBacktick = true;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && /\sFROM\b/i.test(src.slice(i, i + 6))) {
      end = i;
      break;
    }
  }

  const listStr = src.slice(start, end).trim();
  if (!listStr) return [];

  // Split by top-level commas
  const items: string[] = [];
  let cur = '';
  depth = 0;
  inSingle = false;
  inDouble = false;
  inBacktick = false;

  for (let i = 0; i < listStr.length; i += 1) {
    const ch = listStr[i]!;
    const prev = i > 0 ? listStr[i - 1] : '';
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
      if (cur.trim()) items.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());

  const unquote = (s: string) => s.trim().replace(/^[`"]|[`"]$/g, '');

  return items
    .map((expr): InferredViewColumn | null => {
      const compact = expr.replace(/\s+/g, ' ').trim();
      if (!compact || compact === '*') return null;
      const asMatch = compact.match(/\bAS\s+(`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)\s*$/i);
      if (asMatch?.[1]) {
        return { name: unquote(asMatch[1]), expression: compact };
      }
      const dotMatch = compact.match(/(?:^|\.)(`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)\s*$/);
      if (dotMatch?.[1]) {
        return { name: unquote(dotMatch[1]), expression: compact };
      }
      return { name: compact, expression: compact };
    })
    .filter((item): item is InferredViewColumn => item !== null);
}
