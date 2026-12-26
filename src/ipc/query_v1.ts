import { Channel, invoke } from '@tauri-apps/api/core';
import type { CancelAck, TerminalStatus } from '../ipc';

export const QUERY_PROTOCOL_VERSION = 1 as const;

export type ErrorCode =
  | 'FORBIDDEN'
  | 'INVALID_REQUEST'
  | 'INVALID_SQL'
  | 'SQL_PARSE_FAILED'
  | 'SQL_WRITE_BLOCKED'
  | 'MULTI_STATEMENT_BLOCKED'
  | 'DANGEROUS_SQL_CONFIRMATION_REQUIRED'
  | 'STALE_GENERATION'
  | 'TASK_NOT_FOUND'
  | 'INVALID_ACK'
  | 'TASK_TERMINAL'
  | 'ACK_TIMEOUT'
  | 'CANCEL_NOT_SUPPORTED'
  | 'CANCEL_SIGNAL_FAILED'
  | 'CONNECTION_FAILED'
  | 'CONNECTION_CLOSED'
  | 'CREDENTIAL_STORE_UNAVAILABLE'
  | 'CREDENTIAL_NOT_FOUND'
  | 'INVALID_URI'
  | 'UNSUPPORTED_ENGINE'
  | 'UNSUPPORTED_CAPABILITY'
  | 'TYPE_RANGE'
  | 'PRECISION_LOSS'
  | 'UNSUPPORTED_VALUE'
  | 'CONFLICT'
  | 'PII_REVEAL_DENIED'
  | 'EXPORT_PATH_DENIED'
  | 'IMPORT_PARSE_FAILED'
  | 'IMPORT_CONFLICT'
  | 'MIGRATION_INVALID'
  | 'AUDIT_WRITE_FAILED'
  | 'INTERNAL';

export interface ApiErrorShape {
  code: ErrorCode;
  message: string;
  requestId: string;
  details?: Record<string, unknown>;
}

/** Formats Tauri structured `ApiErrorShape` or JS Error into a readable message (never `[object Object]`). */
export function formatIpcError(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const obj = err as { code?: unknown; message?: unknown };
    if (typeof obj.code === 'string' && typeof obj.message === 'string') {
      return `[${obj.code}] ${obj.message}`;
    }
    if (typeof obj.message === 'string') {
      return obj.message;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

export type FloatSpecial = 'NaN' | 'PositiveInfinity' | 'NegativeInfinity';

export type ValueEnvelopeV2 =
  | { kind: 'null'; nullable: boolean }
  | { kind: 'int64'; text: string; signed: boolean }
  | { kind: 'uInt64'; text: string }
  | { kind: 'decimal'; text: string; precision: number | null; scale: number | null }
  | { kind: 'float64'; text: string; special: FloatSpecial | null; precisionUnknown: boolean }
  | { kind: 'text'; text: string }
  | { kind: 'uuid'; text: string }
  | { kind: 'timestamp'; text: string; offsetMinutes: number | null }
  | { kind: 'json'; text: string; binary: boolean }
  | { kind: 'blob'; byteLen: number; previewHex: string; truncated: boolean };

export type PageMode = 'offset' | 'keyset';

export interface PageRequest {
  mode: PageMode;
  limit: number;
  cursor?: string | null;
}

export interface QueryRequest {
  protocolVersion: typeof QUERY_PROTOCOL_VERSION;
  connId: string;
  generation: number;
  ownerId: string;
  sql: string;
  page: PageRequest;
  readOnly: boolean;
  ackTimeoutMs?: number;
  maxRowsPerChunk?: number;
}

export interface QueryV1StartResponse {
  protocolVersion: typeof QUERY_PROTOCOL_VERSION;
  taskId: string;
  connId: string;
  generation: number;
  maxInFlight: number;
  maxRowsPerChunk: number;
  maxChunkBytes: number;
}

export interface QueryV1AckRequest {
  protocolVersion: typeof QUERY_PROTOCOL_VERSION;
  taskId: string;
  connId: string;
  generation: number;
  ownerId: string;
  ackSeq: number;
}

export interface QueryV1AckResponse {
  protocolVersion: typeof QUERY_PROTOCOL_VERSION;
  taskId: string;
  acceptedSeq: number;
  inFlight: number;
}

export interface QueryV1CancelRequest {
  protocolVersion: typeof QUERY_PROTOCOL_VERSION;
  taskId: string;
  connId: string;
  generation: number;
  ownerId: string;
  reason?: string;
}

export type QueryStreamEventV1 =
  | {
      event: 'chunk';
      protocolVersion: typeof QUERY_PROTOCOL_VERSION;
      taskId: string;
      connId: string;
      connGeneration: number;
      seq: number;
      columns: string[];
      rows: ValueEnvelopeV2[][];
      byteSize: number;
    }
  | {
      event: 'terminal';
      protocolVersion: typeof QUERY_PROTOCOL_VERSION;
      taskId: string;
      connId: string;
      connGeneration: number;
      status: TerminalStatus;
      totalRows: number;
      totalChunks: number;
      reason?: string | null;
    };

export interface QueryV1CancelAck {
  protocolVersion: typeof QUERY_PROTOCOL_VERSION;
  taskId: string;
  state: CancelAck['state'];
}

export async function startQueryV1(
  request: QueryRequest,
  onEvent: (event: QueryStreamEventV1) => void,
): Promise<QueryV1StartResponse> {
  const channel = new Channel<QueryStreamEventV1>();
  channel.onmessage = onEvent;
  return invoke<QueryV1StartResponse>('query_v1_start', {
    request,
    onEvent: channel,
  });
}

export async function ackQueryV1(request: QueryV1AckRequest): Promise<QueryV1AckResponse> {
  return invoke<QueryV1AckResponse>('query_v1_ack', { request });
}

export async function cancelQueryV1(request: QueryV1CancelRequest): Promise<QueryV1CancelAck> {
  return invoke<QueryV1CancelAck>('query_v1_cancel', { request });
}

export interface CapabilityScopeDto {
  gridWrite: boolean;
  sqlWrite: boolean;
  ddl: boolean;
  import: boolean;
  exportUnmasked: boolean;
}

export interface UnlockProdRequest {
  connId: string;
  generation: number;
  ownerId: string;
  reason: string;
  ticket: string;
  reauthToken: string;
  scopes?: CapabilityScopeDto;
  ttlSeconds?: number;
}

export interface WriteCapabilityResponse {
  token: string;
  connId: string;
  generation: number;
  scopes: CapabilityScopeDto;
  expiresInSeconds: number;
  auditId: string;
}

export interface ParseUriRequest {
  rawUri: string;
}

export interface ParsedConnection {
  engine: 'sqlite' | 'mysql' | 'postgres';
  username?: string | null;
  host?: string | null;
  port?: number | null;
  database: string;
  useTls: boolean;
  credentialInput: {
    provided: boolean;
    kind: 'databasePassword' | 'sshKey' | 'none';
  };
}

export async function unlockProdConnection(
  request: UnlockProdRequest,
): Promise<WriteCapabilityResponse> {
  return invoke<WriteCapabilityResponse>('conn_unlock_prod', { request });
}

export async function parseConnectionUri(request: ParseUriRequest): Promise<ParsedConnection> {
  return invoke<ParsedConnection>('connection_parse_uri', { request });
}

export interface QualifiedNameDto {
  schema?: string | null;
  name: string;
}

export interface ColumnDraftDto {
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
  autoIncrement: boolean;
  defaultExpr?: string | null;
  comment?: string | null;
}

export interface SchemaDraftDto {
  sourceEngine: 'sqlite' | 'mysql' | 'postgres';
  targetEngine: 'sqlite' | 'mysql' | 'postgres';
  table: QualifiedNameDto;
  existingColumns: ColumnDraftDto[];
  desiredColumns: ColumnDraftDto[];
  allowDestructiveDrop: boolean;
}

export type WarningSeverityDto = 'info' | 'warning' | 'danger';

export interface MigrationWarningDto {
  severity: WarningSeverityDto;
  code: string;
  message: string;
}

export interface PlannedStatementDto {
  sql: string;
  destructive: boolean;
  requiresConfirmation: boolean;
  commentedOut: boolean;
  lockImpact: string;
}

export interface MigrationPlanDto {
  planId: string;
  sourceEngine: 'sqlite' | 'mysql' | 'postgres';
  targetEngine: 'sqlite' | 'mysql' | 'postgres';
  executable: boolean;
  dryRun: boolean;
  statements: PlannedStatementDto[];
  warnings: MigrationWarningDto[];
}

export interface ConnectionSummaryDto {
  connId: string;
  name?: string | null;
  engine: 'sqlite' | 'mysql' | 'postgres';
  environment: 'DEV' | 'STAGING' | 'PROD';
  host?: string | null;
  port?: number | null;
  database: string;
  username?: string | null;
  readOnly: boolean;
  generation: number;
  state: 'connecting' | 'ready' | 'degraded' | 'closed';
}

export interface CreateConnectionRequest {
  name: string;
  engine: 'sqlite' | 'mysql' | 'postgres';
  environment: 'DEV' | 'STAGING' | 'PROD';
  host?: string | null;
  port?: number | null;
  database: string;
  username?: string | null;
  password?: string | null;
  readOnly?: boolean;
  useTls?: boolean;
}

export interface UpdateConnectionRequest {
  connId: string;
  generation: number;
  name: string;
  engine: 'sqlite' | 'mysql' | 'postgres';
  environment: 'DEV' | 'STAGING' | 'PROD';
  host?: string | null;
  port?: number | null;
  database: string;
  username?: string | null;
  password?: string | null;
  readOnly?: boolean;
  useTls?: boolean;
}

export interface DeleteConnectionRequest {
  connId: string;
}

export interface SqlExecuteWriteRequest {
  connId: string;
  generation: number;
  ownerId: string;
  sql: string;
  writeCapability?: string | null;
  confirmedTargetName?: string | null;
}

export interface SqlExecuteWriteResponse {
  auditId: string;
  rowsAffected: number;
  elapsedMs: number;
  statementKind: string;
  isDdl: boolean;
  message: string;
}

export interface ConnectionLeaseRequest {
  connId: string;
  generation: number;
}

export interface PingInfoDto {
  latencyMs: number;
  serverVersion: string;
}

export interface SchemaColumnDto {
  name: string;
  dataType: string;
  nullable: boolean;
  isPrimaryKey: boolean;
}

export interface ForeignKeyMetaDto {
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface SchemaTableDto {
  schema?: string | null;
  name: string;
  columns: SchemaColumnDto[];
  foreignKeys?: ForeignKeyMetaDto[];
  rowCountEstimate?: number | null;
}

export interface SchemaSnapshotDto {
  connId: string;
  generation: number;
  schemaHash: string;
  tables: SchemaTableDto[];
}

export interface MigrationPlanRequestDto {
  connId: string;
  generation: number;
  draft: SchemaDraftDto;
  dryRun: boolean;
}

export interface DdlExecuteRequestDto {
  planId: string;
  connId: string;
  generation: number;
  ownerId: string;
  dryRun?: boolean;
  writeCapability?: string | null;
  confirmedTableName?: string | null;
}

export interface DdlExecuteResponseDto {
  auditId: string;
  planId: string;
  executedStatements: number;
}

export async function relockProdConnection(request: ConnectionLeaseRequest): Promise<void> {
  return invoke<void>('conn_relock_prod', { request });
}

export async function listConnections(): Promise<ConnectionSummaryDto[]> {
  return invoke<ConnectionSummaryDto[]>('connection_list');
}

export async function createConnection(
  request: CreateConnectionRequest,
): Promise<ConnectionSummaryDto> {
  return invoke<ConnectionSummaryDto>('connection_create', { request });
}

export async function updateConnection(
  request: UpdateConnectionRequest,
): Promise<ConnectionSummaryDto> {
  return invoke<ConnectionSummaryDto>('connection_update', { request });
}

export async function deleteConnection(request: DeleteConnectionRequest): Promise<void> {
  return invoke<void>('connection_delete', { request });
}

export async function executeSqlWrite(
  request: SqlExecuteWriteRequest,
): Promise<SqlExecuteWriteResponse> {
  return invoke<SqlExecuteWriteResponse>('sql_execute_write', { request });
}

export async function pingConnection(request: ConnectionLeaseRequest): Promise<PingInfoDto> {
  return invoke<PingInfoDto>('connection_ping', { request });
}

export async function closeConnection(request: ConnectionLeaseRequest): Promise<number> {
  return invoke<number>('connection_close', { request });
}

export async function fetchSchemaSnapshot(
  request: ConnectionLeaseRequest,
): Promise<SchemaSnapshotDto> {
  return invoke<SchemaSnapshotDto>('schema_snapshot', { request });
}

export interface RowChangeDto {
  primaryKey: Array<{ column: string; value: ValueEnvelopeV2 }>;
  versionColumn?: string | null;
  expectedVersion?: ValueEnvelopeV2 | null;
  expectedValues: Array<{ column: string; value: ValueEnvelopeV2 }>;
  edits: Array<{ column: string; value: ValueEnvelopeV2 }>;
  delete: boolean;
  insert?: boolean;
}

export async function commitGridTx(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return invoke<Record<string, unknown>>('grid_commit_tx', { request });
}

export async function registerScopedTransferFile(relativePath: string): Promise<string> {
  return invoke<string>('transfer_register_scoped_file', { relativePath });
}

export async function stageImportCsvBytes(fileName: string, content: string): Promise<string> {
  return invoke<string>('transfer_stage_import_bytes', { fileName, content });
}

export async function cancelTransferTask(taskId?: string): Promise<boolean> {
  return invoke<boolean>('transfer_cancel', { taskId: taskId ?? null });
}

export async function startImport(
  request: Record<string, unknown>,
): Promise<import('../transfer/types').ImportResult> {
  return invoke<import('../transfer/types').ImportResult>('import_start', { request });
}

export async function startExport(
  request: Record<string, unknown>,
): Promise<import('../transfer/types').ExportResult> {
  return invoke<import('../transfer/types').ExportResult>('export_start', { request });
}

export async function planDdlMigration(
  request: MigrationPlanRequestDto,
): Promise<MigrationPlanDto> {
  return invoke<MigrationPlanDto>('ddl_plan', { request });
}

export async function executeDdlMigration(
  request: DdlExecuteRequestDto,
): Promise<DdlExecuteResponseDto> {
  return invoke<DdlExecuteResponseDto>('ddl_execute', { request });
}

export interface SavedQueryDto {
  id: string;
  connId?: string | null;
  title: string;
  sqlText: string;
  folder?: string | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SaveQueryRequestDto {
  id?: string | null;
  connId?: string | null;
  title: string;
  sqlText: string;
  folder?: string | null;
  pinned?: boolean;
}

export async function listSavedQueries(connId?: string | null): Promise<SavedQueryDto[]> {
  return invoke<SavedQueryDto[]>('saved_query_list', { connId: connId ?? null });
}

export async function saveNamedQuery(request: SaveQueryRequestDto): Promise<SavedQueryDto> {
  return invoke<SavedQueryDto>('saved_query_save', { request });
}

export async function deleteSavedQuery(id: string): Promise<void> {
  return invoke<void>('saved_query_delete', { id });
}

export async function getErLayout(connId: string, schemaHash: string): Promise<string | null> {
  return invoke<string | null>('er_layout_get', { request: { connId, schemaHash } });
}

export async function saveErLayout(
  connId: string,
  schemaHash: string,
  layoutJson: string,
): Promise<void> {
  return invoke<void>('er_layout_save', { request: { connId, schemaHash, layoutJson } });
}

export interface ColumnDiffEntryDto {
  columnName: string;
  kind: 'added' | 'removed' | 'typeChanged' | 'nullabilityChanged' | 'primaryKeyChanged';
  sourceDetail?: string | null;
  targetDetail?: string | null;
}

export interface ForeignKeyDiffEntryDto {
  kind: 'added' | 'removed';
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface TableDiffEntryDto {
  tableName: string;
  kind: 'added' | 'removed' | 'modified' | 'unchanged';
  columnDiffs: ColumnDiffEntryDto[];
  fkDiffs: ForeignKeyDiffEntryDto[];
}

export interface SchemaDiffReportDto {
  sourceEngine: 'sqlite' | 'mysql' | 'postgres';
  targetEngine: 'sqlite' | 'mysql' | 'postgres';
  sourceSchemaHash: string;
  targetSchemaHash: string;
  mode: 'executableSameEngine' | 'reportOnlyCrossEngine';
  executable: boolean;
  summary: {
    addedTables: number;
    removedTables: number;
    modifiedTables: number;
    unchangedTables: number;
  };
  tableDiffs: TableDiffEntryDto[];
  statements: PlannedStatementDto[];
  warnings: MigrationWarningDto[];
}

export async function runSchemaDiff(request: {
  sourceConnId: string;
  sourceGeneration: number;
  targetConnId: string;
  targetGeneration: number;
}): Promise<SchemaDiffReportDto> {
  return invoke<SchemaDiffReportDto>('schema_diff', { request });
}

export type AiProviderDto = 'localOffline' | 'ollama' | 'openAiCompatible';

export interface AiConfigViewDto {
  enabled: boolean;
  provider: AiProviderDto;
  endpointUrl: string;
  model: string;
  schemaOnly: boolean;
  hasApiKey: boolean;
  credentialRef?: string | null;
}

export interface AiConfigSaveRequestDto {
  enabled: boolean;
  provider: AiProviderDto;
  endpointUrl: string;
  model: string;
  apiKey?: string | null;
  clearApiKey?: boolean;
}

export interface PromptAuditSummaryDto {
  provider: AiProviderDto;
  endpointHost: string;
  schemaOnly: boolean;
  includedTables: string[];
  totalColumns: number;
  redactedUserInput: boolean;
  promptPreview: string;
}

export type AiSqlGuardVerdictDto =
  | 'readOnlySafe'
  | 'writeRequiresUnlock'
  | 'dangerousBlocked';

export interface AiGenerateSqlResponseDto {
  generatedSql: string;
  explanation: string;
  guardVerdict: AiSqlGuardVerdictDto;
  guardWarnings: string[];
  promptAudit: PromptAuditSummaryDto;
  providerUsed: AiProviderDto;
}

export async function getAiConfig(): Promise<AiConfigViewDto> {
  return invoke<AiConfigViewDto>('ai_config_get');
}

export async function saveAiConfig(request: AiConfigSaveRequestDto): Promise<AiConfigViewDto> {
  return invoke<AiConfigViewDto>('ai_config_save', { request });
}

export async function generateAiSql(request: {
  connId: string;
  generation: number;
  question: string;
  selectedTables?: string[];
}): Promise<AiGenerateSqlResponseDto> {
  return invoke<AiGenerateSqlResponseDto>('ai_generate_sql', { request });
}

export interface RedisSessionSummaryDto {
  sessionId: string;
  name: string;
  environment: 'DEV' | 'STAGING' | 'PROD';
  host: string;
  port: number;
  db: number;
  readOnly: boolean;
  isSandbox: boolean;
  generation: number;
}

export interface RedisKeySummaryDto {
  key: string;
  keyType: string;
  ttlSeconds: number;
}

export interface RedisScanResponseDto {
  cursor: string;
  nextCursor: string;
  items: RedisKeySummaryDto[];
  totalMatchedInPage: number;
}

export interface RedisExecResponseDto {
  command: string;
  commandClass: string;
  output: string;
  latencyMs: number;
}

export async function listRedisSessions(): Promise<RedisSessionSummaryDto[]> {
  return invoke<RedisSessionSummaryDto[]>('redis_session_list');
}

export async function connectRedisSession(request: {
  name: string;
  host: string;
  port: number;
  db: number;
  environment: 'DEV' | 'STAGING' | 'PROD';
  password?: string | null;
  readOnly?: boolean;
  sandbox?: boolean;
}): Promise<RedisSessionSummaryDto> {
  return invoke<RedisSessionSummaryDto>('redis_session_connect', { request });
}

export async function scanRedisKeys(request: {
  sessionId: string;
  cursor?: string;
  pattern?: string;
  count?: number;
}): Promise<RedisScanResponseDto> {
  return invoke<RedisScanResponseDto>('redis_scan', { request });
}

export async function execRedisCommand(request: {
  sessionId: string;
  ownerId: string;
  commandLine: string;
  writeCapability?: string | null;
}): Promise<RedisExecResponseDto> {
  return invoke<RedisExecResponseDto>('redis_exec', { request });
}
