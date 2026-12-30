import {
  formatIpcError,
  type ConnectionDiagnosticDto,
  type ErrorCode,
} from '../ipc/query_v1';
import type { ConnectionView } from '../store/connection';

const VALID_DIAGNOSTIC_KEYS = ['summary', 'detail'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strips leading `[ERROR_CODE] ` brackets and redundant `connection failed:` prefixes
 * when the UI already displays a structured connection failure header.
 */
export function cleanConnectionErrorDetail(raw?: string | null): string {
  if (!raw) return '';
  let text = raw.trim();
  // Strip leading `[ERROR_CODE]` prefix added by formatIpcError
  text = text.replace(/^\[[A-Z0-9_]+\]\s*/i, '');
  // Strip repetitive leading "connection failed:" / "reconnect failed:" prefix
  text = text.replace(/^(?:connection|reconnect)\s+failed\s*:\s*/i, '');
  return text.trim();
}

/**
 * Extracts structured `ConnectionDiagnosticDto` attached to Tauri `ApiErrorShape.details`,
 * falling back to `null` if the error does not carry structured diagnostic metadata.
 */
export function extractConnectionDiagnostic(err: unknown): ConnectionDiagnosticDto | null {
  if (!isRecord(err)) return null;
  const candidate = isRecord(err.details) ? err.details : err;
  for (const key of VALID_DIAGNOSTIC_KEYS) {
    if (typeof candidate[key] !== 'string' || !candidate[key].trim()) {
      return null;
    }
  }
  const rawCode =
    typeof candidate.code === 'string'
      ? candidate.code
      : typeof err.code === 'string'
        ? err.code
        : 'CONNECTION_FAILED';
  const suggestions = Array.isArray(candidate.suggestions)
    ? candidate.suggestions.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];

  return {
    category: typeof candidate.category === 'string' ? candidate.category : 'unknown',
    code: rawCode as ErrorCode,
    stage: typeof candidate.stage === 'string' ? candidate.stage : 'connect',
    summary: (candidate.summary as string).trim(),
    detail: (candidate.detail as string).trim(),
    suggestions,
    retryable: typeof candidate.retryable === 'boolean' ? candidate.retryable : true,
  };
}

/**
 * Builds a fallback `ConnectionDiagnosticDto` from an arbitrary thrown IPC/JS error
 * so degraded connection state and UI cards always have consistent structured data.
 */
export function coerceConnectionDiagnostic(err: unknown): ConnectionDiagnosticDto {
  const structured = extractConnectionDiagnostic(err);
  if (structured) return structured;

  const rawText = formatIpcError(err);
  const cleaned = cleanConnectionErrorDetail(rawText) || rawText;
  const lower = cleaned.toLowerCase();
  const code =
    isRecord(err) && typeof err.code === 'string'
      ? (err.code as ErrorCode)
      : 'CONNECTION_FAILED';

  let summary = '数据库连接失败';
  if (lower.includes('timed out') || lower.includes('timeout')) {
    summary = '连接超时';
  } else if (lower.includes('connection refused') || lower.includes('actively refused')) {
    summary = '目标端口拒绝连接';
  } else if (
    lower.includes('access denied') ||
    lower.includes('password authentication failed') ||
    lower.includes('authentication failed')
  ) {
    summary = '数据库身份验证失败';
  } else if (lower.includes('unknown database') || lower.includes('does not exist')) {
    summary = '目标数据库不存在';
  }

  return {
    category: 'unknown',
    code,
    stage: 'connect',
    summary,
    detail: cleaned,
    suggestions: [],
    retryable: true,
  };
}

export function formatConnectionEndpoint(
  conn: Pick<ConnectionView, 'engine' | 'host' | 'port' | 'database'>,
): string {
  if (conn.engine === 'sqlite') {
    return conn.database || '本地 SQLite';
  }
  const hostPart = conn.host
    ? conn.port
      ? `${conn.host}:${conn.port}`
      : conn.host
    : '';
  if (hostPart && conn.database) {
    return `${hostPart} / ${conn.database}`;
  }
  return hostPart || conn.database || '';
}

export function buildConnectionErrorReport(
  conn: Pick<ConnectionView, 'name' | 'engine' | 'host' | 'port' | 'database'>,
  diagnostic?: ConnectionDiagnosticDto | null,
  fallbackDetail?: string | null,
): string {
  const endpoint = formatConnectionEndpoint(conn);
  const lines = [
    `连接: ${conn.name}${endpoint ? ` (${endpoint})` : ''}`,
    `原因: ${diagnostic?.summary ?? '数据库连接失败'}`,
    diagnostic?.code ? `错误码: ${diagnostic.code}` : null,
    diagnostic?.detail || fallbackDetail
      ? `详情: ${diagnostic?.detail ?? fallbackDetail}`
      : null,
  ].filter(Boolean);
  return lines.join('\n');
}

export interface ConnectionFailureToastPayload {
  title: string;
  badge: string;
  description: string;
  copyText: string;
  diagnostic: ConnectionDiagnosticDto;
}

export function formatConnectionFailureToast(params: {
  conn: Pick<ConnectionView, 'name' | 'engine' | 'host' | 'port' | 'database'>;
  wasClosed: boolean;
  err: unknown;
}): ConnectionFailureToastPayload {
  const diagnostic = coerceConnectionDiagnostic(params.err);
  const cleanDetail = cleanConnectionErrorDetail(diagnostic.detail);
  const isGenericSummary =
    diagnostic.summary === '数据库连接失败' || diagnostic.summary === '连接失败';
  const title = isGenericSummary
    ? params.wasClosed
      ? '连接失败'
      : '重连失败'
    : diagnostic.summary;

  return {
    title,
    badge: params.conn.name,
    description: cleanDetail || diagnostic.detail || formatIpcError(params.err),
    copyText: buildConnectionErrorReport(params.conn, diagnostic),
    diagnostic,
  };
}
