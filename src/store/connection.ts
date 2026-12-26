import type {
  ConnectionDiagnosticDto,
  ConnectionSummaryDto,
  ProxyConfigDto,
  SshConfigDto,
  TlsConfigDto,
} from '../ipc/query_v1';

export type EngineKind = 'sqlite' | 'mysql' | 'postgres';
export type Environment = 'DEV' | 'STAGING' | 'PROD';
export type ConnectionState = 'connecting' | 'ready' | 'degraded' | 'closed';

/**
 * UI projection of a registered connection.
 * Intentionally NEVER holds database passwords, SSH keys, passphrases, or proxy secrets.
 */
export interface ConnectionView {
  id: string;
  name: string;
  engine: EngineKind;
  environment: Environment;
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
  state?: ConnectionState;
  lastConnectedAt?: string | null;
  lastError?: ConnectionDiagnosticDto | null;
  serverVersion?: string;
}

export function connectionSummaryToView(item: ConnectionSummaryDto): ConnectionView {
  return {
    id: item.connId,
    name:
      item.name ||
      (item.connId === 'sqlite-default' ? 'sample_ecommerce.db' : item.database),
    engine: item.engine,
    environment: item.environment,
    groupName: item.groupName ?? null,
    favorite: Boolean(item.favorite),
    sortOrder: item.sortOrder ?? 0,
    host: item.host ?? null,
    port: item.port ?? null,
    database: item.database,
    defaultSchema: item.defaultSchema ?? null,
    username: item.username ?? null,
    readOnly: item.readOnly,
    useTls: Boolean(item.useTls || item.tls?.enabled),
    tls: item.tls,
    ssh: item.ssh,
    proxy: item.proxy,
    hasPassword: Boolean(item.hasPassword),
    state: item.state,
    lastConnectedAt: item.lastConnectedAt ?? null,
    lastError: item.lastError ?? null,
  };
}

/**
 * Connection registry slice.
 * Intentionally omits a writable `activeConnectionId` so the titlebar, status bar,
 * and PROD safety banner derive exclusively from `selectActiveTabConnection`.
 */
export interface ConnectionSlice {
  byId: Record<string, ConnectionView>;
  generationById: Record<string, number>;
}

export const DEFAULT_SQLITE_CONNECTION: ConnectionView = {
  id: 'sqlite-default',
  name: 'sample_ecommerce.db',
  engine: 'sqlite',
  environment: 'DEV',
  database: 'spike_100k.db',
  readOnly: true,
  serverVersion: 'SQLite 3 (Bundled)',
};

export const DEFAULT_POSTGRES_PROD_CONNECTION: ConnectionView = {
  id: 'pg-prod-orders',
  name: 'Production PostgreSQL',
  engine: 'postgres',
  environment: 'PROD',
  database: 'orders',
  readOnly: true,
  serverVersion: 'PostgreSQL 16 (Read-Only)',
};

export function createInitialConnectionSlice(): ConnectionSlice {
  // Only include the truly backend-registered local SQLite connection on startup;
  // additional SQLite / PostgreSQL / MySQL connections are hydrated via `connection_list`
  // or added via `connection_create` so UI never points an unregistered ID at local SQLite.
  return {
    byId: {
      [DEFAULT_SQLITE_CONNECTION.id]: DEFAULT_SQLITE_CONNECTION,
    },
    generationById: {
      [DEFAULT_SQLITE_CONNECTION.id]: 1,
    },
  };
}
