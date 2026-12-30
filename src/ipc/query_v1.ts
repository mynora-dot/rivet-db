import { confirmableWrite } from './writeConfirmation';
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
  | 'SSH_TUNNEL_FAILED'
  | 'PROXY_FAILED'
  | 'TLS_CONFIG_INVALID'
  | 'FILE_NOT_FOUND'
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
  | 'COMMIT_OUTCOME_UNKNOWN'
  | 'OPERATION_TIMEOUT'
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

export interface IndexDraftDto {
  name: string;
  columns: string[];
  unique: boolean;
  method?: string | null;
  whereClause?: string | null;
}

export interface CheckConstraintDraftDto {
  name: string;
  expression: string;
}

export interface TableOptionsDraftDto {
  comment?: string | null;
  charset?: string | null;
  collation?: string | null;
}

export interface SchemaDraftDto {
  sourceEngine: 'sqlite' | 'mysql' | 'postgres';
  targetEngine: 'sqlite' | 'mysql' | 'postgres';
  table: QualifiedNameDto;
  existingColumns: ColumnDraftDto[];
  desiredColumns: ColumnDraftDto[];
  existingForeignKeys?: ForeignKeyMetaDto[];
  desiredForeignKeys?: ForeignKeyMetaDto[];
  existingIndexes?: IndexDraftDto[];
  desiredIndexes?: IndexDraftDto[];
  existingChecks?: CheckConstraintDraftDto[];
  desiredChecks?: CheckConstraintDraftDto[];
  tableOptions?: TableOptionsDraftDto;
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
  connId?: string | null;
  generation?: number | null;
  schemaHash?: string | null;
  ttlSeconds?: number;
  expiresAtEpochMs?: number | null;
  diffSummary?: string[];
  statements: PlannedStatementDto[];
  warnings: MigrationWarningDto[];
}

export type TlsModeDto = 'disable' | 'prefer' | 'require' | 'verifyCa' | 'verifyFull';

export interface TlsConfigDto {
  enabled: boolean;
  mode: TlsModeDto;
  caCertPath?: string | null;
  clientCertPath?: string | null;
  clientKeyPath?: string | null;
  clientKeyRef?: string | null;
}

export type SshAuthMethodDto = 'key_file' | 'keyring_pem' | 'user_pass' | 'agent';

export interface SshConfigDto {
  enabled: boolean;
  host?: string | null;
  port: number;
  username?: string | null;
  authMethod: SshAuthMethodDto;
  keyFilePath?: string | null;
  keyRef?: string | null;
  passRef?: string | null;
  secretRef?: string | null;
  keepaliveSecs: number;
  strictHostKey: boolean;
}

export type ProxyKindDto = 'http' | 'socks5';

export interface ProxyConfigDto {
  enabled: boolean;
  kind: ProxyKindDto;
  host?: string | null;
  port: number;
  username?: string | null;
  authRef?: string | null;
}

export interface DiagnosticStepDto {
  stage: string;
  ok: boolean;
  latencyMs: number;
  message: string;
}

export interface ConnectionDiagnosticDto {
  category: string;
  code: ErrorCode;
  stage: string;
  summary: string;
  detail: string;
  suggestions: string[];
  retryable: boolean;
}

export interface ConnectionTestResultDto {
  ok: boolean;
  latencyMs: number;
  serverVersion?: string | null;
  databases: string[];
  schemas: string[];
  steps: DiagnosticStepDto[];
  diagnostic?: ConnectionDiagnosticDto | null;
}

export interface CatalogDiscoveryResponseDto {
  engine: 'sqlite' | 'mysql' | 'postgres';
  currentDatabase?: string | null;
  currentSchema?: string | null;
  databases: string[];
  schemas: string[];
}

export type PickFileKindDto =
  | 'sqliteDb'
  | 'tlsCaCert'
  | 'tlsClientCert'
  | 'tlsClientKey'
  | 'sshKeyFile';

export interface PickFileRequestDto {
  kind: PickFileKindDto;
  allowCreate?: boolean;
  title?: string | null;
}

export interface PickFileResponseDto {
  cancelled: boolean;
  path?: string | null;
  fileName?: string | null;
  fileSizeBytes?: number | null;
  exists: boolean;
}

export interface ConnectionSummaryDto {
  connId: string;
  name?: string | null;
  engine: 'sqlite' | 'mysql' | 'postgres';
  environment: 'DEV' | 'STAGING' | 'PROD';
  groupName?: string | null;
  favorite?: boolean;
  sortOrder?: number;
  host?: string | null;
  port?: number | null;
  database: string;
  defaultSchema?: string | null;
  username?: string | null;
  readOnly: boolean;
  useTls?: boolean;
  tls?: TlsConfigDto;
  ssh?: SshConfigDto;
  proxy?: ProxyConfigDto;
  hasPassword?: boolean;
  lastConnectedAt?: string | null;
  lastError?: ConnectionDiagnosticDto | null;
  generation: number;
  state: 'connecting' | 'ready' | 'degraded' | 'closed';
}

export interface CreateConnectionRequest {
  name: string;
  engine: 'sqlite' | 'mysql' | 'postgres';
  environment: 'DEV' | 'STAGING' | 'PROD';
  groupName?: string | null;
  favorite?: boolean;
  sortOrder?: number | null;
  host?: string | null;
  port?: number | null;
  database: string;
  defaultSchema?: string | null;
  username?: string | null;
  password?: string | null;
  readOnly?: boolean;
  useTls?: boolean;
  tls?: TlsConfigDto | null;
  ssh?: SshConfigDto | null;
  proxy?: ProxyConfigDto | null;
  tlsClientKeyPem?: string | null;
  importTlsKeyFromPath?: boolean;
  sshPassword?: string | null;
  sshPrivateKeyPem?: string | null;
  sshPassphrase?: string | null;
  importSshKeyFromPath?: boolean;
  proxyPassword?: string | null;
  sourceConnId?: string | null;
}

export interface UpdateConnectionRequest {
  connId: string;
  generation: number;
  name: string;
  engine: 'sqlite' | 'mysql' | 'postgres';
  environment: 'DEV' | 'STAGING' | 'PROD';
  groupName?: string | null;
  favorite?: boolean | null;
  sortOrder?: number | null;
  host?: string | null;
  port?: number | null;
  database: string;
  defaultSchema?: string | null;
  username?: string | null;
  password?: string | null;
  readOnly?: boolean;
  useTls?: boolean;
  tls?: TlsConfigDto | null;
  ssh?: SshConfigDto | null;
  proxy?: ProxyConfigDto | null;
  tlsClientKeyPem?: string | null;
  importTlsKeyFromPath?: boolean;
  sshPassword?: string | null;
  sshPrivateKeyPem?: string | null;
  sshPassphrase?: string | null;
  importSshKeyFromPath?: boolean;
  proxyPassword?: string | null;
}

export interface TestConnectionRequest {
  connId?: string | null;
  engine: 'sqlite' | 'mysql' | 'postgres';
  host?: string | null;
  port?: number | null;
  database: string;
  defaultSchema?: string | null;
  username?: string | null;
  password?: string | null;
  readOnly?: boolean;
  useTls?: boolean;
  tls?: TlsConfigDto | null;
  ssh?: SshConfigDto | null;
  proxy?: ProxyConfigDto | null;
  tlsClientKeyPem?: string | null;
  sshPassword?: string | null;
  sshPrivateKeyPem?: string | null;
  sshPassphrase?: string | null;
  proxyPassword?: string | null;
}

export interface UpdateConnectionMetaRequest {
  connId: string;
  groupName?: string | null;
  favorite: boolean;
  sortOrder?: number | null;
}

export interface ReorderConnectionsRequest {
  orderedIds: string[];
}

export interface DuplicateConnectionRequest {
  connId: string;
  name?: string | null;
}

export interface ReconnectConnectionRequest {
  connId: string;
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

export interface SqlStatementExecutionDto {
  index: number;
  startLine?: number | null;
  sql: string;
  status: 'ok' | 'error';
  rowsAffected: number;
  queryTimeMs: number;
  message: string;
  hint?: string | null;
  dbCode?: string | null;
  sqlState?: string | null;
  rawError?: string | null;
}

export interface SqlExecuteWriteResponse {
  auditId: string;
  rowsAffected: number;
  elapsedMs: number;
  statementKind: string;
  isDdl: boolean;
  message: string;
  statements?: SqlStatementExecutionDto[];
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
  constraintId?: number | null;
  seq?: number;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  onDelete?: string | null;
  onUpdate?: string | null;
}

export interface SchemaTableDto {
  schema?: string | null;
  name: string;
  columns: SchemaColumnDto[];
  foreignKeys?: ForeignKeyMetaDto[];
  rowCountEstimate?: number | null;
  dataLengthBytes?: number | null;
  engine?: string | null;
  updateTime?: string | null;
  comment?: string | null;
}

export type SchemaObjectKindDto =
  | 'table'
  | 'view'
  | 'index'
  | 'trigger'
  | 'function'
  | 'procedure';

export interface SchemaViewDto {
  schema?: string | null;
  name: string;
  columns: SchemaColumnDto[];
  definitionSql?: string | null;
  isMaterialized?: boolean;
}

export interface SchemaIndexDto {
  schema?: string | null;
  name: string;
  tableName: string;
  columns: string[];
  unique: boolean;
  isPrimary: boolean;
  method?: string | null;
  definitionSql?: string | null;
}

export interface SchemaTriggerDto {
  schema?: string | null;
  name: string;
  tableName: string;
  timing?: string | null;
  events: string[];
  definitionSql?: string | null;
}

export type RoutineKindDto = 'function' | 'procedure';

export interface SchemaRoutineDto {
  schema?: string | null;
  name: string;
  kind: RoutineKindDto;
  language?: string | null;
  returnType?: string | null;
  arguments?: string | null;
  definitionSql?: string | null;
}

export interface SchemaSnapshotDto {
  connId: string;
  generation: number;
  schemaHash: string;
  schemas?: string[];
  tables: SchemaTableDto[];
  views?: SchemaViewDto[];
  indexes?: SchemaIndexDto[];
  triggers?: SchemaTriggerDto[];
  routines?: SchemaRoutineDto[];
}

export interface SchemaListObjectsRequestDto {
  connId: string;
  generation: number;
  schema?: string | null;
  kind: SchemaObjectKindDto;
}

export interface SchemaObjectListResponseDto {
  connId: string;
  generation: number;
  schema?: string | null;
  kind: SchemaObjectKindDto;
  tables: SchemaTableDto[];
  views: SchemaViewDto[];
  indexes: SchemaIndexDto[];
  triggers: SchemaTriggerDto[];
  routines: SchemaRoutineDto[];
}

export interface SchemaObjectDetailRequestDto {
  connId: string;
  generation: number;
  schema?: string | null;
  kind: SchemaObjectKindDto;
  name: string;
  tableName?: string | null;
}

export interface SchemaObjectDetailDto {
  connId: string;
  generation: number;
  kind: SchemaObjectKindDto;
  schema?: string | null;
  name: string;
  tableName?: string | null;
  ddlSql: string;
  table?: SchemaTableDto | null;
  view?: SchemaViewDto | null;
  index?: SchemaIndexDto | null;
  trigger?: SchemaTriggerDto | null;
  routine?: SchemaRoutineDto | null;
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

export async function pickConnectionFile(
  request: PickFileRequestDto,
): Promise<PickFileResponseDto> {
  return invoke<PickFileResponseDto>('connection_pick_file', { request });
}

export async function testConnection(
  request: TestConnectionRequest,
): Promise<ConnectionTestResultDto> {
  return invoke<ConnectionTestResultDto>('connection_test', { request });
}

export async function reconnectConnection(
  request: ReconnectConnectionRequest,
): Promise<ConnectionSummaryDto> {
  return invoke<ConnectionSummaryDto>('connection_reconnect', { request });
}

export async function duplicateConnection(
  request: DuplicateConnectionRequest,
): Promise<ConnectionSummaryDto> {
  return invoke<ConnectionSummaryDto>('connection_duplicate', { request });
}

export async function updateConnectionMeta(
  request: UpdateConnectionMetaRequest,
): Promise<ConnectionSummaryDto> {
  return invoke<ConnectionSummaryDto>('connection_update_meta', { request });
}

export async function reorderConnections(
  request: ReorderConnectionsRequest,
): Promise<ConnectionSummaryDto[]> {
  return invoke<ConnectionSummaryDto[]>('connection_reorder', { request });
}

export async function discoverConnectionCatalog(
  request: ConnectionLeaseRequest,
): Promise<CatalogDiscoveryResponseDto> {
  return invoke<CatalogDiscoveryResponseDto>('connection_discover_catalog', { request });
}

export async function executeSqlWrite(
  request: SqlExecuteWriteRequest,
  mode: 'single' | 'script' = 'single',
): Promise<SqlExecuteWriteResponse> {
  return confirmableWrite<SqlExecuteWriteResponse>('sql_execute_write', request, mode);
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

export async function listSchemaObjects(
  request: SchemaListObjectsRequestDto,
): Promise<SchemaObjectListResponseDto> {
  return invoke<SchemaObjectListResponseDto>('schema_list_objects', { request });
}

export async function fetchSchemaObjectDetail(
  request: SchemaObjectDetailRequestDto,
): Promise<SchemaObjectDetailDto> {
  return invoke<SchemaObjectDetailDto>('schema_object_detail', { request });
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

export interface FkPeekResponseDto {
  targetTable: string;
  targetColumn: string;
  columns: SchemaColumnDto[];
  rows: ValueEnvelopeV2[][];
  totalMatched: number;
  elapsedMs: number;
}

export interface ReadBlobResponseDto {
  column: string;
  byteLen: number;
  returnedBytes: number;
  truncated: boolean;
  hex: string;
  utf8Preview?: string | null;
  mimeHint?: string | null;
}

export interface TableCountResponseDto {
  exactCount: number;
  elapsedMs: number;
}

export async function peekForeignKeyRow(request: {
  connId: string;
  generation: number;
  ownerId: string;
  targetSchema?: string | null;
  targetTable: string;
  targetColumn: string;
  lookupValue: ValueEnvelopeV2;
  limit?: number;
}): Promise<FkPeekResponseDto> {
  return invoke<FkPeekResponseDto>('grid_fk_peek', { request });
}

export async function readGridBlobCell(request: {
  connId: string;
  generation: number;
  ownerId: string;
  table: { schema?: string | null; name: string };
  primaryKey: Array<{ column: string; value: ValueEnvelopeV2 }>;
  column: string;
  maxBytes?: number;
}): Promise<ReadBlobResponseDto> {
  return invoke<ReadBlobResponseDto>('grid_read_blob', { request });
}

export async function fetchExactTableCount(request: {
  connId: string;
  generation: number;
  table: { schema?: string | null; name: string };
  whereSql?: string | null;
}): Promise<TableCountResponseDto> {
  return invoke<TableCountResponseDto>('grid_table_count', { request });
}

export async function registerScopedTransferFile(relativePath: string): Promise<string> {
  return invoke<string>('transfer_register_scoped_file', { relativePath });
}

export async function stageImportCsvBytes(fileName: string, content: string): Promise<string> {
  return invoke<string>('transfer_stage_import_bytes', { fileName, content });
}

export async function cancelTransferTask(taskId: string): Promise<boolean> {
  return invoke<boolean>('transfer_cancel', { taskId });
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

export type SqlDiagnosticSeverityDto = 'error' | 'warning' | 'info';

export interface SqlDiagnosticDto {
  severity: SqlDiagnosticSeverityDto;
  code: string;
  message: string;
  fromUtf16: number;
  toUtf16: number;
  line: number;
  col: number;
}

export interface QualifiedNameDto {
  schema?: string | null;
  name: string;
}

export interface SqlConsoleStatementDto {
  index: number;
  sql: string;
  fromUtf16: number;
  toUtf16: number;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  kind: string;
  isWrite: boolean;
  isDdl: boolean;
  hasWhere: boolean;
  isDangerous: boolean;
  targetObjects: QualifiedNameDto[];
  summary: string;
}

export interface SqlAnalyzeResponseDto {
  dialect: 'sqlite' | 'mysql' | 'postgres';
  statements: SqlConsoleStatementDto[];
  allReadOnly: boolean;
  canExecuteMultiReadonly: boolean;
  canExecuteMultiWrite: boolean;
  requiresConfirmation: boolean;
  normalizedSqlHash: string;
  diagnostics: SqlDiagnosticDto[];
}

export async function analyzeSqlConsole(request: {
  connId: string;
  generation: number;
  sql: string;
}): Promise<SqlAnalyzeResponseDto> {
  return invoke<SqlAnalyzeResponseDto>('sql_analyze', { request });
}

export interface SqlTxStatusDto {
  active: boolean;
  connId: string;
  generation: number;
  ownerId: string;
  startedAt?: string | null;
  statementCount: number;
  savepoints: string[];
}

export interface SqlTxExecResponseDto {
  statementKind: string;
  isWrite: boolean;
  isDdl: boolean;
  elapsedMs: number;
  rowsAffected: number;
  columns: string[];
  rows: ValueEnvelopeV2[][];
  truncated: boolean;
  auditId?: string | null;
  message: string;
  txStatus: SqlTxStatusDto;
}

export async function getSqlTxStatus(
  connId: string,
  generation: number,
  ownerId: string,
): Promise<SqlTxStatusDto> {
  return invoke<SqlTxStatusDto>('sql_tx_status', { connId, generation, ownerId });
}

export async function beginSqlTx(request: {
  connId: string;
  generation: number;
  ownerId: string;
  writeCapability?: string | null;
}): Promise<SqlTxStatusDto> {
  return invoke<SqlTxStatusDto>('sql_tx_begin', { request });
}

export async function commitSqlTx(request: {
  connId: string;
  generation: number;
  ownerId: string;
}): Promise<SqlTxStatusDto> {
  return confirmableWrite<SqlTxStatusDto>('sql_tx_commit', request);
}

export async function rollbackSqlTx(request: {
  connId: string;
  generation: number;
  ownerId: string;
  savepoint?: string | null;
}): Promise<SqlTxStatusDto> {
  return invoke<SqlTxStatusDto>('sql_tx_rollback', { request });
}

export async function manageSqlTxSavepoint(request: {
  connId: string;
  generation: number;
  ownerId: string;
  name: string;
  action: 'create' | 'release';
}): Promise<SqlTxStatusDto> {
  return invoke<SqlTxStatusDto>('sql_tx_savepoint', { request });
}

export async function execInSqlTx(request: {
  connId: string;
  generation: number;
  ownerId: string;
  sql: string;
  writeCapability?: string | null;
  confirmedTargetName?: string | null;
  rowLimit?: number | null;
}): Promise<SqlTxExecResponseDto> {
  return invoke<SqlTxExecResponseDto>('sql_tx_exec', { request });
}

export interface QueryHistoryDto {
  id: string;
  connId?: string | null;
  taskId?: string | null;
  generation: number;
  statementHash: string;
  sqlRedacted: string;
  status: 'completed' | 'cancelled' | 'failed' | 'blocked';
  durationMs?: number | null;
  rowsReturned?: number | null;
  createdAt: string;
}

export async function listQueryHistory(
  connId?: string | null,
  limit = 100,
): Promise<QueryHistoryDto[]> {
  return invoke<QueryHistoryDto[]>('query_history_list', {
    connId: connId ?? null,
    limit,
  });
}

export async function recordQueryHistory(request: {
  connId?: string | null;
  taskId?: string | null;
  generation: number;
  engine?: 'sqlite' | 'mysql' | 'postgres' | null;
  sql: string;
  status: 'completed' | 'cancelled' | 'failed' | 'blocked';
  durationMs?: number | null;
  rowsReturned?: number | null;
}): Promise<QueryHistoryDto> {
  return invoke<QueryHistoryDto>('query_history_record', { request });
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

export interface ObjectDiffEntryDto {
  kind: SchemaObjectKindDto;
  schema?: string | null;
  name: string;
  diffKind: 'added' | 'removed' | 'modified' | 'unchanged';
  sourceDetail?: string | null;
  targetDetail?: string | null;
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
    addedObjects?: number;
    removedObjects?: number;
    modifiedObjects?: number;
  };
  tableDiffs: TableDiffEntryDto[];
  objectDiffs?: ObjectDiffEntryDto[];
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
export type AiInlineCompletionModeDto = 'off' | 'manual' | 'auto';

export interface AiProfileViewDto {
  id: string;
  name: string;
  provider: AiProviderDto;
  endpointUrl: string;
  model: string;
  allowInsecureTls: boolean;
  allowPrivateHttp: boolean;
  timeoutSeconds: number;
  temperature: number;
  hasApiKey: boolean;
  credentialRef?: string | null;
}

export interface AiConfigViewDto {
  enabled: boolean;
  provider: AiProviderDto;
  endpointUrl: string;
  model: string;
  schemaOnly: boolean;
  hasApiKey: boolean;
  credentialRef?: string | null;
  allowInsecureTls: boolean;
  allowPrivateHttp: boolean;
  timeoutSeconds: number;
  temperature: number;
  inlineCompletionMode: AiInlineCompletionModeDto;
  activeProfileId: string;
  profiles: AiProfileViewDto[];
}

export interface AiConfigSaveRequestDto {
  enabled: boolean;
  provider: AiProviderDto;
  endpointUrl: string;
  model: string;
  apiKey?: string | null;
  clearApiKey?: boolean;
  profileId?: string | null;
  profileName?: string | null;
  allowInsecureTls?: boolean;
  allowPrivateHttp?: boolean;
  timeoutSeconds?: number;
  temperature?: number;
  inlineCompletionMode?: AiInlineCompletionModeDto;
}

export interface AiConnectionProbeRequestDto {
  profileId?: string | null;
  provider?: AiProviderDto;
  endpointUrl?: string;
  model?: string;
  apiKey?: string | null;
  allowInsecureTls?: boolean;
  allowPrivateHttp?: boolean;
  timeoutSeconds?: number;
}

export interface AiTestConnectionResponseDto {
  ok: boolean;
  provider: AiProviderDto;
  endpointHost: string;
  latencyMs: number;
  statusCode?: number | null;
  message: string;
  models: string[];
}

export interface AiListModelsResponseDto {
  provider: AiProviderDto;
  endpointHost: string;
  latencyMs: number;
  models: string[];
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

export interface AiInlineCompleteResponseDto {
  completionText: string;
  guardVerdict: AiSqlGuardVerdictDto;
  guardWarnings: string[];
  latencyMs: number;
  providerUsed: AiProviderDto;
  modelUsed: string;
  includedTables: string[];
}

export type ExplainAiRatingDto = 'good' | 'warn' | 'critical';

export interface ExplainAiFindingDto {
  severity: 'high' | 'medium' | 'low' | 'ok' | string;
  title: string;
  detail: string;
}

export interface ExplainAiSuggestionDto {
  title: string;
  rationale: string;
  sql?: string | null;
  guardVerdict?: AiSqlGuardVerdictDto | null;
  guardWarnings?: string[];
}

export interface AiExplainPlanRequestDto {
  connId: string;
  generation: number;
  sql: string;
  explainText: string;
  explainSummary?: string;
  detectedInsights?: string[];
  selectedTables?: string[];
}

export interface AiExplainPlanResponseDto {
  rating: ExplainAiRatingDto;
  summary: string;
  executionFlow: string[];
  findings: ExplainAiFindingDto[];
  suggestions: ExplainAiSuggestionDto[];
  rawMarkdown?: string | null;
  promptAudit: PromptAuditSummaryDto;
  providerUsed: AiProviderDto;
  modelUsed: string;
  latencyMs: number;
}

export async function getAiConfig(): Promise<AiConfigViewDto> {
  return invoke<AiConfigViewDto>('ai_config_get');
}

export async function saveAiConfig(request: AiConfigSaveRequestDto): Promise<AiConfigViewDto> {
  return invoke<AiConfigViewDto>('ai_config_save', { request });
}

export async function selectAiProfile(profileId: string): Promise<AiConfigViewDto> {
  return invoke<AiConfigViewDto>('ai_profile_select', { request: { profileId } });
}

export async function deleteAiProfile(profileId: string): Promise<AiConfigViewDto> {
  return invoke<AiConfigViewDto>('ai_profile_delete', { request: { profileId } });
}

export async function testAiConnection(
  request?: AiConnectionProbeRequestDto,
): Promise<AiTestConnectionResponseDto> {
  return invoke<AiTestConnectionResponseDto>('ai_test_connection', { request: request ?? null });
}

export async function listAiModels(
  request?: AiConnectionProbeRequestDto,
): Promise<AiListModelsResponseDto> {
  return invoke<AiListModelsResponseDto>('ai_list_models', { request: request ?? null });
}

export async function generateAiSql(request: {
  connId: string;
  generation: number;
  question: string;
  selectedTables?: string[];
}): Promise<AiGenerateSqlResponseDto> {
  return invoke<AiGenerateSqlResponseDto>('ai_generate_sql', { request });
}

export async function inlineCompleteSql(request: {
  connId: string;
  generation: number;
  prefixSql: string;
  suffixSql?: string;
  activeTables?: string[];
}): Promise<AiInlineCompleteResponseDto> {
  return invoke<AiInlineCompleteResponseDto>('ai_inline_complete', { request });
}

export async function explainPlanWithAi(
  request: AiExplainPlanRequestDto,
): Promise<AiExplainPlanResponseDto> {
  return invoke<AiExplainPlanResponseDto>('ai_explain_plan', { request });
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

// ============================================================================
// P1 Ops & Maintenance Loop DTOs and IPC Helpers
// ============================================================================

export interface BackupRequestDto {
  taskId?: string;
  connId: string;
  generation: number;
  ownerId: string;
  destinationHandle: string;
  tables?: string[];
  includeSchema?: boolean;
  includeData?: boolean;
  dropIfExists?: boolean;
  maskMode?: 'masked' | 'unmaskedAuthorized';
  writeCapability?: string | null;
}

export interface BackupResultDto {
  taskId: string;
  engine: 'sqlite' | 'mysql' | 'postgres';
  tablesBackedUp: number;
  rowsWritten: number;
  bytesWritten: number;
  maskMode: 'masked' | 'unmaskedAuthorized';
  cancelled: boolean;
  destinationPath?: string | null;
  auditId: string;
}

export interface RestorePreviewResponseDto {
  engine: 'sqlite' | 'mysql' | 'postgres';
  statementCount: number;
  ddlCount: number;
  dmlCount: number;
  dangerousCount: number;
  targetTables: string[];
  warnings: string[];
  requiresConfirmation: boolean;
  confirmationTarget: string;
  requiresWriteCapability: boolean;
  sampleStatements: string[];
}

export interface RestoreExecuteResponseDto {
  taskId: string;
  statementsExecuted: number;
  rowsAffected: number;
  cancelled: boolean;
  auditId: string;
  message: string;
}

export interface AuditRecordRowDto {
  id: string;
  connId?: string | null;
  generation: number;
  ownerIdHash: string;
  action: string;
  requestHash: string;
  targetObject?: string | null;
  metadataJson: string;
  encryptionKeyRef?: string | null;
  hasBeforePayload: boolean;
  hasAfterPayload: boolean;
  status: string;
  createdAt: string;
  expiresAt?: string | null;
}

export interface AuditListFilterDto {
  connId?: string | null;
  action?: string | null;
  status?: string | null;
  search?: string | null;
  limit?: number;
  offset?: number;
}

export interface AuditListPageDto {
  records: AuditRecordRowDto[];
  totalCount: number;
  keyRef: string;
}

export interface AuditRecordDetailDto {
  record: AuditRecordRowDto;
  integrityVerified: boolean;
  verificationError?: string | null;
  beforePreview?: string | null;
  afterPreview?: string | null;
}

export type PiiClassDto =
  | 'email'
  | 'phone'
  | 'token'
  | 'secret'
  | 'identity'
  | 'structuredJson';

export interface PiiRuleRecordDto {
  id: string;
  connectionId?: string | null;
  tableName: string;
  columnName: string;
  piiClass: string;
  maskStrategy: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ActiveTaskSummaryDto {
  taskId: string;
  connId?: string | null;
  generation: number;
  ownerId: string;
  windowLabel: string;
  rowsRead: number;
  cancelRequested: boolean;
}

export interface ActiveTransferSummaryDto {
  taskId: string;
  kind: string;
  connId?: string | null;
  startedAt: string;
  cancelRequested: boolean;
}

export interface ServerSessionInfoDto {
  sessionId: string;
  user: string;
  database?: string | null;
  state: string;
  waitEvent?: string | null;
  blockingPids: string[];
  durationSecs?: number | null;
  queryRedacted: string;
  isLongRunning: boolean;
  cancellable: boolean;
}

export interface EngineMetricItemDto {
  key: string;
  label: string;
  value: string;
}

export interface ActivitySnapshotResponseDto {
  connId: string;
  generation: number;
  engine: 'sqlite' | 'mysql' | 'postgres';
  capturedAt: string;
  localQueryTasks: ActiveTaskSummaryDto[];
  localTransferTasks: ActiveTransferSummaryDto[];
  localTransactions: SqlTxStatusDto[];
  serverSessions: ServerSessionInfoDto[];
  engineMetrics: EngineMetricItemDto[];
  notes: string[];
}

export type ActivityCancelTargetKindDto =
  | 'localQueryTask'
  | 'localTransferTask'
  | 'localTransaction'
  | 'serverSession';

export interface ActivityCancelResponseDto {
  cancelled: boolean;
  status: string;
  message: string;
  auditId?: string | null;
}

export async function startLogicalBackup(request: BackupRequestDto): Promise<BackupResultDto> {
  return invoke<BackupResultDto>('backup_start', { request });
}

export async function previewLogicalRestore(request: {
  connId: string;
  generation: number;
  sourceHandle: string;
}): Promise<RestorePreviewResponseDto> {
  return invoke<RestorePreviewResponseDto>('restore_preview', { request });
}

export async function executeLogicalRestore(request: {
  taskId?: string;
  connId: string;
  generation: number;
  ownerId: string;
  sourceHandle: string;
  writeCapability?: string | null;
  confirmedTargetName?: string | null;
}): Promise<RestoreExecuteResponseDto> {
  return invoke<RestoreExecuteResponseDto>('restore_execute', { request });
}

export async function listAuditRecords(filter?: AuditListFilterDto): Promise<AuditListPageDto> {
  return invoke<AuditListPageDto>('audit_list', { filter: filter ?? null });
}

export interface AuditExportResultDto {
  recordsExported: number;
  verifiedCount: number;
  tamperedCount: number;
  bytesWritten: number;
  format: 'csv' | 'json';
  destinationPath: string;
}

export async function inspectAuditRecord(auditId: string): Promise<AuditRecordDetailDto> {
  return invoke<AuditRecordDetailDto>('audit_detail', { auditId });
}

export async function exportAuditReport(request: {
  filter?: AuditListFilterDto;
  format: 'csv' | 'json';
  destinationHandle: string;
  verifyAead?: boolean;
  includeRedactedPreviews?: boolean;
  maxRecords?: number;
}): Promise<AuditExportResultDto> {
  return invoke<AuditExportResultDto>('audit_export', { request });
}

export async function listPiiRules(connId?: string | null): Promise<PiiRuleRecordDto[]> {
  return invoke<PiiRuleRecordDto[]>('pii_rule_list', { connId: connId ?? null });
}

export async function savePiiRule(request: {
  connId?: string | null;
  tableName: string;
  columnName: string;
  piiClass: PiiClassDto;
  maskStrategy?: string;
  enabled?: boolean;
}): Promise<PiiRuleRecordDto> {
  return invoke<PiiRuleRecordDto>('pii_rule_save', { request });
}

export async function deletePiiRule(id: string): Promise<void> {
  return invoke<void>('pii_rule_delete', { id });
}

export async function fetchActivitySnapshot(
  connId: string,
  generation: number,
): Promise<ActivitySnapshotResponseDto> {
  return invoke<ActivitySnapshotResponseDto>('activity_snapshot', { connId, generation });
}

export async function cancelActivitySession(request: {
  connId: string;
  generation: number;
  ownerId: string;
  targetKind: ActivityCancelTargetKindDto;
  targetId: string;
  writeCapability?: string | null;
}): Promise<ActivityCancelResponseDto> {
  return invoke<ActivityCancelResponseDto>('activity_cancel_session', { request });
}

// ============================================================================
// P1-Pro: Cross-Table & Cross-Connection Data Diff / Sync DTOs and IPC Helpers
// ============================================================================

export interface ColumnMappingDto {
  sourceColumn: string;
  targetColumn: string;
}

export type DataDiffRowKindDto = 'insert' | 'update' | 'delete';

export interface DataDiffSampleRowDto {
  kind: DataDiffRowKindDto;
  keyDisplay: string;
  changedColumns: string[];
  sourceValues?: ValueEnvelopeV2[] | null;
  targetValues?: ValueEnvelopeV2[] | null;
}

export interface DataDiffPreviewResponseDto {
  revision: string;
  sourceEngine: 'sqlite' | 'mysql' | 'postgres';
  targetEngine: 'sqlite' | 'mysql' | 'postgres';
  keyColumns: string[];
  mappedColumns: ColumnMappingDto[];
  sourceRowCount: number;
  targetRowCount: number;
  insertCount: number;
  updateCount: number;
  deleteCount: number;
  unchangedCount: number;
  truncated: boolean;
  samples: DataDiffSampleRowDto[];
  targetRequiresWriteCapability: boolean;
  sourceIsProd: boolean;
  targetIsProd: boolean;
  crossEnvMaskingRecommended: boolean;
  confirmationTarget: string;
  warnings: string[];
}

export type DataSyncModeDto = 'migrateAppend' | 'upsertSync' | 'fullMirror';

export interface DataSyncExecuteResponseDto {
  taskId: string;
  mode: DataSyncModeDto;
  inserted: number;
  updated: number;
  deleted: number;
  skipped: number;
  cancelled: boolean;
  maskMode: 'masked' | 'unmaskedAuthorized';
  auditId: string;
  message: string;
}

export async function previewDataDiff(request: {
  sourceConnId: string;
  sourceGeneration: number;
  sourceTable: { schema?: string | null; name: string };
  targetConnId: string;
  targetGeneration: number;
  targetTable: { schema?: string | null; name: string };
  ownerId: string;
  keyColumns?: string[];
  columnMappings?: ColumnMappingDto[];
  maxRows?: number;
  sampleLimit?: number;
}): Promise<DataDiffPreviewResponseDto> {
  return invoke<DataDiffPreviewResponseDto>('data_diff_preview', { request });
}

export async function executeDataSync(request: {
  revision: string;
  taskId?: string;
  sourceConnId: string;
  sourceGeneration: number;
  sourceTable: { schema?: string | null; name: string };
  targetConnId: string;
  targetGeneration: number;
  targetTable: { schema?: string | null; name: string };
  ownerId: string;
  mode: DataSyncModeDto;
  keyColumns?: string[];
  columnMappings?: ColumnMappingDto[];
  truncateTargetFirst?: boolean;
  maskMode?: 'masked' | 'unmaskedAuthorized';
  sourceWriteCapability?: string | null;
  targetWriteCapability?: string | null;
  confirmedTargetName?: string | null;
  maxRows?: number;
}): Promise<DataSyncExecuteResponseDto> {
  return invoke<DataSyncExecuteResponseDto>('data_sync_execute', { request });
}
