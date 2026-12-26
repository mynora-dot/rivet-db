export type EngineKind = 'sqlite' | 'mysql' | 'postgres';
export type Environment = 'DEV' | 'STAGING' | 'PROD';

export interface ConnectionView {
  id: string;
  name: string;
  engine: EngineKind;
  environment: Environment;
  host?: string | null;
  port?: number | null;
  database: string;
  username?: string | null;
  readOnly: boolean;
  useTls?: boolean;
  serverVersion?: string;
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
