export type EngineKind = 'sqlite' | 'mysql' | 'postgres';
export type Environment = 'DEV' | 'STAGING' | 'PROD';

export interface ConnectionView {
  id: string;
  name: string;
  engine: EngineKind;
  environment: Environment;
  database: string;
  readOnly: boolean;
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
  name: 'sample_ecommerce.db (Spike 100k)',
  engine: 'sqlite',
  environment: 'DEV',
  database: 'spike_100k.db',
  readOnly: true,
  serverVersion: 'SQLite 3 (Bundled)',
};

export function createInitialConnectionSlice(): ConnectionSlice {
  return {
    byId: {
      [DEFAULT_SQLITE_CONNECTION.id]: DEFAULT_SQLITE_CONNECTION,
    },
    generationById: {
      [DEFAULT_SQLITE_CONNECTION.id]: 1,
    },
  };
}
