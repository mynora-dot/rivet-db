import type {
  ApiErrorShape,
  SqlExecuteWriteResponse,
  SqlStatementExecutionDto,
} from '../ipc/query_v1';

export interface SqlExecutionEntry {
  id: string;
  index: number;
  startLine?: number | null;
  sql: string;
  status: 'ok' | 'error' | 'cancelled';
  /** Clean Navicat-style primary message, e.g. `3140 - Invalid JSON text: ...` or `OK` */
  message: string;
  /** Optional friendly Chinese hint (e.g. JSON_OBJECT / FK / unique constraint tip) */
  hint?: string | null;
  /** Original raw backend error text for inspection in the detail dialog */
  rawError?: string | null;
  /** Optional backend ApiError code (e.g. INVALID_SQL, FORBIDDEN) */
  errorCode?: string | null;
  /** Database native error code / SQLSTATE if available */
  dbCode?: string | null;
  /** Whether the surrounding transaction was rolled back on failure */
  rolledBack?: boolean;
  rowsAffected?: number | null;
  rowsReturned?: number | null;
  /** Query execution duration in ms */
  queryTimeMs: number;
  /** Row fetch duration in ms */
  fetchTimeMs: number;
}

export interface SqlExecutionRun {
  id: string;
  startedAt: string;
  endedAt: string;
  totalTimeMs: number;
  totalQueries: number;
  successCount: number;
  errorCount: number;
  entries: SqlExecutionEntry[];
}

export interface ParsedSqlError {
  message: string;
  hint: string | null;
  rawError: string;
  errorCode: string | null;
  dbCode: string | null;
  rolledBack: boolean;
  queryTimeMs: number | null;
  totalElapsedMs: number | null;
  statements: SqlStatementExecutionDto[] | null;
}

/** Formats milliseconds into Navicat-style seconds, e.g. `0.003s` or `0.095s`. */
export function formatDurationSeconds(ms: number | null | undefined): string {
  const safe = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : 0;
  return `${(safe / 1000).toFixed(3)}s`;
}

/** Formats a Date as local `YYYY-MM-DD HH:mm:ss` matching Navicat summary timestamps. */
export function formatLocalDateTime(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/**
 * Extracts a clean Navicat-style database message from a raw sqlx / rusqlite / Rivet error string.
 * Examples:
 * - `error returned from database: 3140 (22032): Invalid JSON text: ...` -> `3140 - Invalid JSON text: ...`
 * - `MySQL query failed: error returned from database: 1146 (42S02): Table 'x.y' doesn't exist` -> `1146 - Table 'x.y' doesn't exist`
 * - `sqlite error: no such table: foo` -> `no such table: foo`
 */
export function normalizeDatabaseErrorMessage(raw: string): {
  message: string;
  hint: string | null;
  dbCode: string | null;
  rolledBack: boolean;
} {
  const original = raw.trim();
  let text = original;
  let rolledBack = false;
  let extractedHint: string | null = null;

  // Strip leading `[ERROR_CODE] ` prefix added by formatIpcError
  text = text.replace(/^\[[A-Z0-9_]+\]\s*/, '').trim();

  // Detect & strip Rivet write-transaction Chinese wrapper prefix:
  // e.g. `SQL执行失败，事务已回滚。JSON 格式无效... error returned from database: 3140 (22032): ...`
  // or `第 2 条语句（脚本第 5 行）执行失败，事务已回滚。...`
  const wrapperMatch = text.match(
    /^(?:SQL|第\s*\d+\s*条语句(?:（脚本第\s*\d+\s*行）)?)执行失败，(事务已回滚|无法确认回滚结果：[^。]*)。\s*([\s\S]*)$/,
  );
  if (wrapperMatch) {
    rolledBack = wrapperMatch[1] === '事务已回滚';
    text = wrapperMatch[2]!.trim();
  }

  // Strip redundant driver prefixes like `connection failed: `, `MySQL query failed: `, `sqlite error: `
  const stripDriverPrefixes = (input: string): string =>
    input
      .replace(
        /^(?:connection failed:\s*|MySQL (?:query|DDL|statement|tx control) failed:\s*|PostgreSQL (?:query|statement|tx control) failed:\s*|SQLite (?:query|row fetch|statement|transaction control) failed(?: inside transaction)?:\s*|sqlite error:\s*)+/i,
        '',
      )
      .trim();

  // Check if there is an embedded `error returned from database:` segment (with optional Chinese hint before it)
  const dbErrIdx = text.search(/error returned from database:\s*/i);
  if (dbErrIdx >= 0) {
    const before = stripDriverPrefixes(text.slice(0, dbErrIdx)).trim();
    if (before.length > 0) {
      extractedHint = before;
    }
    const after = text
      .slice(dbErrIdx)
      .replace(/^error returned from database:\s*/i, '')
      .trim();

    // MySQL format from sqlx: `3140 (22032): Invalid JSON text: ...` or `1064: You have an error...`
    const mysqlMatch = after.match(/^(\d{3,5})(?:\s*\([A-Za-z0-9_]+\))?\s*:\s*([\s\S]+)$/);
    if (mysqlMatch) {
      const code = mysqlMatch[1]!;
      const body = mysqlMatch[2]!.trim();
      return {
        message: `${code} - ${body}`,
        hint: extractedHint ?? inferHintFromMysqlCode(code),
        dbCode: code,
        rolledBack,
      };
    }

    // PostgreSQL / generic sqlx database error
    return {
      message: after,
      hint: extractedHint,
      dbCode: null,
      rolledBack,
    };
  }

  // Also handle standalone `3140 (22032): ...` if already unwrapped
  const stripped = stripDriverPrefixes(text);
  const directMysql = stripped.match(/^(\d{3,5})\s*\([A-Za-z0-9_]+\)\s*:\s*([\s\S]+)$/);
  if (directMysql) {
    const code = directMysql[1]!;
    const body = directMysql[2]!.trim();
    return {
      message: `${code} - ${body}`,
      hint: extractedHint ?? inferHintFromMysqlCode(code),
      dbCode: code,
      rolledBack,
    };
  }

  return {
    message: stripped || original,
    hint: extractedHint,
    dbCode: null,
    rolledBack,
  };
}

function inferHintFromMysqlCode(code: string): string | null {
  switch (code) {
    case '3140':
      return 'JSON 格式无效，请检查引号转义，或使用 JSON_OBJECT / JSON_ARRAY 构造值。';
    case '1452':
      return '外键找不到对应的父记录。请先写入父表，按实际主键关联，不要假设自增 ID 连续。';
    case '1062':
      return '主键或唯一键重复，请检查已有记录或脚本中的重复值。';
    case '1146':
      return '目标表不存在，请确认当前选中的数据库与表名拼写。';
    case '1054':
      return '列不存在，请检查字段名拼写或表结构。';
    case '1064':
      return 'SQL 语法错误，请检查报错位置附近的关键字、引号与分号。';
    default:
      return null;
  }
}

function isStatementDtoArray(val: unknown): val is SqlStatementExecutionDto[] {
  return (
    Array.isArray(val) &&
    val.length > 0 &&
    val.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof (item as SqlStatementExecutionDto).sql === 'string' &&
        typeof (item as SqlStatementExecutionDto).message === 'string',
    )
  );
}

/**
 * Parses any Tauri `ApiErrorShape`, JS `Error`, or raw string error into a structured Navicat-ready display object.
 */
export function parseSqlErrorDisplay(err: unknown): ParsedSqlError {
  if (err && typeof err === 'object') {
    const obj = err as Partial<ApiErrorShape> & { message?: unknown };
    const code = typeof obj.code === 'string' ? obj.code : null;
    const rawMsg =
      typeof obj.message === 'string'
        ? obj.message
        : err instanceof Error
          ? err.message
          : JSON.stringify(err);
    const details = obj.details && typeof obj.details === 'object' ? obj.details : undefined;

    const navicatMessage =
      typeof details?.navicatMessage === 'string' && details.navicatMessage.trim()
        ? details.navicatMessage.trim()
        : null;
    const detailHint =
      typeof details?.hint === 'string' && details.hint.trim() ? details.hint.trim() : null;
    const detailRaw =
      typeof details?.rawError === 'string' && details.rawError.trim()
        ? details.rawError.trim()
        : rawMsg;
    const detailDbCode =
      typeof details?.dbCode === 'string' && details.dbCode.trim() ? details.dbCode.trim() : null;
    const detailRolledBack =
      typeof details?.rolledBack === 'boolean' ? details.rolledBack : undefined;
    const queryTimeMs =
      typeof details?.queryTimeMs === 'number' && Number.isFinite(details.queryTimeMs)
        ? details.queryTimeMs
        : null;
    const totalElapsedMs =
      typeof details?.totalElapsedMs === 'number' && Number.isFinite(details.totalElapsedMs)
        ? details.totalElapsedMs
        : null;
    const statements = isStatementDtoArray(details?.statements) ? details.statements : null;

    if (navicatMessage) {
      return {
        message: navicatMessage,
        hint: detailHint,
        rawError: detailRaw,
        errorCode: code,
        dbCode: detailDbCode,
        rolledBack: detailRolledBack ?? false,
        queryTimeMs,
        totalElapsedMs,
        statements,
      };
    }

    const normalized = normalizeDatabaseErrorMessage(rawMsg);
    return {
      message: normalized.message,
      hint: detailHint ?? normalized.hint,
      rawError: detailRaw,
      errorCode: code,
      dbCode: detailDbCode ?? normalized.dbCode,
      rolledBack: detailRolledBack ?? normalized.rolledBack,
      queryTimeMs,
      totalElapsedMs,
      statements,
    };
  }

  const rawText = typeof err === 'string' ? err : String(err);
  const normalized = normalizeDatabaseErrorMessage(rawText);
  return {
    message: normalized.message,
    hint: normalized.hint,
    rawError: rawText,
    errorCode: null,
    dbCode: normalized.dbCode,
    rolledBack: normalized.rolledBack,
    queryTimeMs: null,
    totalElapsedMs: null,
    statements: null,
  };
}

export function createExecutionRun(
  entries: SqlExecutionEntry[],
  startedAtDate: Date,
  endedAtDate: Date,
  totalTimeMs: number,
): SqlExecutionRun {
  const successCount = entries.filter((e) => e.status === 'ok').length;
  const errorCount = entries.filter((e) => e.status === 'error').length;
  return {
    id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    startedAt: formatLocalDateTime(startedAtDate),
    endedAt: formatLocalDateTime(endedAtDate),
    totalTimeMs: Math.max(0, Math.round(totalTimeMs)),
    totalQueries: entries.length,
    successCount,
    errorCount,
    entries,
  };
}

export function buildExecutionRunFromWriteSuccess(
  sql: string,
  res: SqlExecuteWriteResponse,
  startedAtDate: Date,
  endedAtDate: Date,
  fallbackElapsedMs: number,
): SqlExecutionRun {
  const totalTimeMs = res.elapsedMs || fallbackElapsedMs;
  if (res.statements && res.statements.length > 0) {
    const entries: SqlExecutionEntry[] = res.statements.map((st) => ({
      id: `stmt-${st.index}-${Date.now()}`,
      index: st.index,
      startLine: st.startLine ?? null,
      sql: st.sql,
      status: st.status === 'error' ? 'error' : 'ok',
      message: st.message || (res.isDdl ? 'OK' : `Affected rows: ${st.rowsAffected}`),
      hint: st.hint ?? null,
      rawError: st.rawError ?? null,
      dbCode: st.dbCode ?? null,
      rowsAffected: st.rowsAffected,
      queryTimeMs: st.queryTimeMs,
      fetchTimeMs: 0,
    }));
    return createExecutionRun(entries, startedAtDate, endedAtDate, totalTimeMs);
  }

  return createExecutionRun(
    [
      {
        id: `stmt-1-${Date.now()}`,
        index: 1,
        sql,
        status: 'ok',
        message: res.isDdl ? 'OK' : `Affected rows: ${res.rowsAffected}`,
        rowsAffected: res.rowsAffected,
        queryTimeMs: totalTimeMs,
        fetchTimeMs: 0,
      },
    ],
    startedAtDate,
    endedAtDate,
    totalTimeMs,
  );
}

export function buildExecutionRunFromWriteError(
  sql: string,
  err: unknown,
  startedAtDate: Date,
  endedAtDate: Date,
  fallbackElapsedMs: number,
): { run: SqlExecutionRun; parsed: ParsedSqlError } {
  const parsed = parseSqlErrorDisplay(err);
  const totalTimeMs = parsed.totalElapsedMs ?? fallbackElapsedMs;

  if (parsed.statements && parsed.statements.length > 0) {
    const entries: SqlExecutionEntry[] = parsed.statements.map((st) => ({
      id: `stmt-${st.index}-${Date.now()}`,
      index: st.index,
      startLine: st.startLine ?? null,
      sql: st.sql,
      status: st.status === 'error' ? 'error' : 'ok',
      message:
        st.status === 'error'
          ? st.message
          : parsed.rolledBack
            ? `${st.message}（已随事务回滚）`
            : st.message,
      hint: st.hint ?? null,
      rawError: st.rawError ?? (st.status === 'error' ? parsed.rawError : null),
      errorCode: st.status === 'error' ? parsed.errorCode : null,
      dbCode: st.dbCode ?? null,
      rolledBack: parsed.rolledBack,
      rowsAffected: st.rowsAffected,
      queryTimeMs: st.queryTimeMs,
      fetchTimeMs: 0,
    }));
    return {
      run: createExecutionRun(entries, startedAtDate, endedAtDate, totalTimeMs),
      parsed,
    };
  }

  return {
    run: createExecutionRun(
      [
        {
          id: `stmt-1-${Date.now()}`,
          index: 1,
          sql,
          status: 'error',
          message: parsed.message,
          hint: parsed.hint,
          rawError: parsed.rawError,
          errorCode: parsed.errorCode,
          dbCode: parsed.dbCode,
          rolledBack: parsed.rolledBack,
          queryTimeMs: parsed.queryTimeMs ?? totalTimeMs,
          fetchTimeMs: 0,
        },
      ],
      startedAtDate,
      endedAtDate,
      totalTimeMs,
    ),
    parsed,
  };
}

/** Builds Navicat-style plain-text log for the `消息` tab and clipboard copy. */
export function buildExecutionMessagesLog(run: SqlExecutionRun): string {
  const blocks: string[] = [];
  for (const entry of run.entries) {
    const lines: string[] = [];
    lines.push(`[SQL] ${entry.sql.trim()}`);
    if (entry.status === 'error') {
      lines.push(`[Err] ${entry.message}`);
      if (entry.hint) {
        lines.push(`[提示] ${entry.hint}${entry.rolledBack ? '（事务已回滚）' : ''}`);
      } else if (entry.rolledBack) {
        lines.push('[提示] 事务已回滚');
      }
    } else if (entry.status === 'cancelled') {
      lines.push(`[Cancelled] ${entry.message}`);
    } else {
      lines.push(`[OK] ${entry.message}`);
    }
    lines.push(
      `[时间] 查询: ${formatDurationSeconds(entry.queryTimeMs)}  获取: ${formatDurationSeconds(entry.fetchTimeMs)}`,
    );
    blocks.push(lines.join('\n'));
  }
  blocks.push(
    `--------------------------------------------------\n` +
      `已处理的查询: ${run.totalQueries}  成功: ${run.successCount}  错误: ${run.errorCount}\n` +
      `开始时间: ${run.startedAt}  结束时间: ${run.endedAt}  运行时间: ${formatDurationSeconds(run.totalTimeMs)}`,
  );
  return blocks.join('\n\n');
}
