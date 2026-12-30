import type React from 'react';
import {
  IconEngineMysql,
  IconEnginePostgres,
  IconEngineSqlite,
  type IconProps,
} from '../components/Icons';
import type { TlsModeDto } from '../ipc/query_v1';
import type { EngineKind } from '../store/connection';

export type EngineCategoryId = 'all' | 'relational' | 'nosql' | 'domestic';

export interface EngineCategorySpec {
  id: EngineCategoryId;
  label: string;
}

export interface DatabaseEngineSpec {
  id: EngineKind;
  name: string;
  subtitle: string;
  category: Exclude<EngineCategoryId, 'all'>;
  icon: React.ComponentType<IconProps>;
  defaultPort: string;
  defaultUsername: string;
  defaultDatabase: string;
  databaseRequired: boolean;
  databaseLabel: string;
  supportsNetwork: boolean;
  supportsSchema: boolean;
  uriSchemes: string[];
  databasePlaceholder: string;
  namePlaceholder: string;
  keywords: string[];
}

export const ENGINE_CATEGORIES: ReadonlyArray<EngineCategorySpec> = [
  { id: 'all', label: '全部' },
  { id: 'relational', label: '关系型' },
  { id: 'nosql', label: 'NoSQL' },
  { id: 'domestic', label: '国产 / 其他' },
];

/**
 * Central database engine registry.
 * Adding a new database engine only requires appending a configuration entry here.
 */
export const DATABASE_ENGINES: ReadonlyArray<DatabaseEngineSpec> = [
  {
    id: 'postgres',
    name: 'PostgreSQL',
    subtitle: '端口 5432 · 支持 Schema',
    category: 'relational',
    icon: IconEnginePostgres,
    defaultPort: '5432',
    defaultUsername: 'postgres',
    defaultDatabase: 'postgres',
    databaseRequired: false,
    databaseLabel: '初始数据库',
    supportsNetwork: true,
    supportsSchema: true,
    uriSchemes: ['postgres', 'postgresql'],
    databasePlaceholder: 'postgres（留空默认 postgres）',
    namePlaceholder: '例如 Production Primary',
    keywords: ['postgres', 'postgresql', 'pg', 'pgsql', '5432', '关系型'],
  },
  {
    id: 'mysql',
    name: 'MySQL',
    subtitle: '端口 3306 · 实例级免填库名',
    category: 'relational',
    icon: IconEngineMysql,
    defaultPort: '3306',
    defaultUsername: 'root',
    defaultDatabase: '',
    databaseRequired: false,
    databaseLabel: '默认数据库',
    supportsNetwork: true,
    supportsSchema: false,
    uriSchemes: ['mysql', 'mysqls'],
    databasePlaceholder: '可选，留空连接整个实例',
    namePlaceholder: '例如 Shop Staging DB',
    keywords: ['mysql', 'mariadb', '3306', '关系型'],
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    subtitle: '本地文件数据库',
    category: 'relational',
    icon: IconEngineSqlite,
    defaultPort: '',
    defaultUsername: '',
    defaultDatabase: '',
    databaseRequired: true,
    databaseLabel: '文件路径',
    supportsNetwork: false,
    supportsSchema: false,
    uriSchemes: ['sqlite', 'sqlite3'],
    databasePlaceholder: '/path/to/app.db',
    namePlaceholder: '例如 Local Analytics DB',
    keywords: ['sqlite', 'sqlite3', 'local', 'file', '本地', '文件', '关系型'],
  },
];

export function getEngineSpec(id: EngineKind): DatabaseEngineSpec {
  return DATABASE_ENGINES.find((item) => item.id === id) ?? DATABASE_ENGINES[0]!;
}

export function countEnginesInCategory(category: EngineCategoryId): number {
  if (category === 'all') return DATABASE_ENGINES.length;
  return DATABASE_ENGINES.filter((item) => item.category === category).length;
}

export function filterEngines(
  category: EngineCategoryId,
  keyword: string,
): DatabaseEngineSpec[] {
  const normalized = keyword.trim().toLowerCase();
  return DATABASE_ENGINES.filter((item) => {
    if (category !== 'all' && item.category !== category) {
      return false;
    }
    if (!normalized) return true;
    if (item.name.toLowerCase().includes(normalized)) return true;
    if (item.subtitle.toLowerCase().includes(normalized)) return true;
    if (item.id.toLowerCase().includes(normalized)) return true;
    return item.keywords.some((kw) => kw.toLowerCase().includes(normalized));
  });
}

export interface ConnectionUriDraft {
  engine: EngineKind;
  host?: string;
  port?: string;
  database: string;
  username?: string;
  tlsMode?: TlsModeDto;
}

/**
 * Generates a redacted (password-free) connection URI from current form fields
 * that round-trips cleanly with Rust `connection_parse_uri`.
 */
export function buildConnectionUri(draft: ConnectionUriDraft): string {
  const db = draft.database.trim();
  if (draft.engine === 'sqlite') {
    if (!db) return 'sqlite:///path/to/database.db';
    if (db === ':memory:') return 'sqlite::memory:';
    if (db.startsWith('/')) return `sqlite://${db}`;
    if (/^[A-Za-z]:[\\/]/.test(db)) return `sqlite:///${db.replace(/\\/g, '/')}`;
    return `sqlite:${db}`;
  }

  const scheme = draft.engine === 'mysql' ? 'mysql' : 'postgres';
  const spec = getEngineSpec(draft.engine);
  const host = (draft.host ?? '').trim() || '127.0.0.1';
  const port = (draft.port ?? '').trim() || spec.defaultPort;
  const user = (draft.username ?? '').trim();

  const authPart = user ? `${encodeURIComponent(user)}@` : '';
  const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const portPart = port ? `:${port}` : '';
  const dbPart = db ? `/${encodeURIComponent(db)}` : '';

  let query = '';
  if (draft.tlsMode && draft.tlsMode !== 'disable') {
    const modeMap: Record<Exclude<TlsModeDto, 'disable'>, string> = {
      prefer: 'prefer',
      require: 'require',
      verifyCa: 'verify-ca',
      verifyFull: 'verify-full',
    };
    query = `?sslmode=${modeMap[draft.tlsMode]}`;
  }

  return `${scheme}://${authPart}${hostPart}${portPart}${dbPart}${query}`;
}
