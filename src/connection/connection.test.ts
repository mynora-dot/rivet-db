import { describe, expect, it, vi } from 'vitest';
import { formatEnvelopeForGrid } from '../grid/masking';
import { resolveShortcutAction } from '../sql/shortcuts';
import {
  connectionSummaryToView,
  DEFAULT_POSTGRES_PROD_CONNECTION,
  type ConnectionView,
} from '../store/connection';
import { isCapabilityActiveForDisplay } from '../store/security';
import { selectActiveTabConnection } from '../store/selectors';
import { createWorkspaceStore } from '../store/workspace';
import {
  buildConnectionUri,
  countEnginesInCategory,
  DATABASE_ENGINES,
  filterEngines,
  getEngineSpec,
} from './engineRegistry';
import { groupConnections, sortConnections } from './organization';

describe('PostgreSQL Frontend Security, Unlock Display & Masking (T2-09)', () => {
  it('reflects Rust capability expiry and auto-relocks immediately on generation bump', async () => {
    const store = createWorkspaceStore(vi.fn(async () => {}));
    store.getState().registerConnection(DEFAULT_POSTGRES_PROD_CONNECTION, 1);

    // Switch to Production PostgreSQL via selectConnection -> titlebar selector follows active tab
    store.getState().selectConnection('pg-prod-orders');
    const conn = selectActiveTabConnection(store.getState());
    expect(conn?.engine).toBe('postgres');
    expect(conn?.environment).toBe('PROD');
    expect(conn?.readOnly).toBe(true);

    // Apply Rust-issued WriteCapabilityResponse
    const t0 = 1_000_000;
    store.getState().applyBackendCapability(
      {
        token: 'opaque-cap-1',
        connId: 'pg-prod-orders',
        generation: 1,
        scopes: {
          gridWrite: true,
          sqlWrite: true,
          ddl: false,
          import: false,
          exportUnmasked: false,
        },
        expiresInSeconds: 900,
        auditId: 'audit-uuid-1234',
      },
      t0,
    );

    const cap = store.getState().security.capabilityByConnId['pg-prod-orders'];
    expect(isCapabilityActiveForDisplay(cap, 'pg-prod-orders', 1, t0 + 10_000)).toBe(true);

    // Expired time -> immediately shows relocked
    expect(isCapabilityActiveForDisplay(cap, 'pg-prod-orders', 1, t0 + 901_000)).toBe(false);

    // Reconnect bumps generation -> immediately revokes & relocks UI
    const nextGen = await store.getState().bumpConnectionGeneration('pg-prod-orders', 'reconnect');
    expect(nextGen).toBe(2);
    const afterBump = store.getState().security.capabilityByConnId['pg-prod-orders'];
    expect(isCapabilityActiveForDisplay(afterBump, 'pg-prod-orders', 2, t0 + 10_000)).toBe(false);
    expect(afterBump?.revoked).toBe(true);
  });

  it('renders Rust-masked PII DTOs with PII badge and blocks background shortcuts in unlockProd modal', () => {
    const maskedEmail = formatEnvelopeForGrid({ kind: 'text', text: 'op***@acme.cn' });
    expect(maskedEmail.text).toBe('op***@acme.cn');
    expect(maskedEmail.badge).toBe('PII');

    const maskedSecret = formatEnvelopeForGrid({ kind: 'text', text: '[MASKED_SECRET]' });
    expect(maskedSecret.badge).toBe('PII');

    // Unlock modal prevents background SQL execution or Mod+K hijack
    expect(
      resolveShortcutAction(
        { key: 'Enter', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
        {
          activeTabKind: 'sql',
          modalStack: ['unlockProd'],
          aiEnabled: false,
          isTextInputFocused: true,
          isSqlEditorFocused: false,
        },
      ),
    ).toBe('NONE');
  });

  it('sorts, groups, and pins favorite connections without storing secrets in ConnectionView', () => {
    const base: ConnectionView[] = [
      connectionSummaryToView({
        connId: 'c-dev',
        name: 'Dev SQLite',
        engine: 'sqlite',
        environment: 'DEV',
        groupName: 'Local',
        favorite: false,
        sortOrder: 2,
        database: 'dev.db',
        readOnly: false,
        generation: 1,
        state: 'ready',
        lastConnectedAt: '2026-12-26T01:00:00Z',
      }),
      connectionSummaryToView({
        connId: 'c-prod',
        name: 'Prod PG',
        engine: 'postgres',
        environment: 'PROD',
        groupName: 'Core',
        favorite: true,
        sortOrder: 1,
        database: 'orders',
        defaultSchema: 'public',
        readOnly: true,
        generation: 3,
        state: 'degraded',
        lastConnectedAt: '2026-12-26T05:00:00Z',
        lastError: {
          category: 'connectionRefused',
          code: 'CONNECTION_FAILED',
          stage: 'connect',
          summary: '目标端口拒绝连接',
          detail: 'connection refused',
          suggestions: ['检查服务是否启动'],
          retryable: true,
        },
      }),
      connectionSummaryToView({
        connId: 'c-staging',
        name: 'Alpha Staging',
        engine: 'mysql',
        environment: 'STAGING',
        groupName: null,
        favorite: false,
        sortOrder: 0,
        database: 'shop',
        readOnly: false,
        generation: 1,
        state: 'ready',
        lastConnectedAt: '2026-12-26T03:00:00Z',
      }),
    ];

    expect(sortConnections(base, 'manual').map((c) => c.id)).toEqual([
      'c-prod',
      'c-staging',
      'c-dev',
    ]);
    expect(sortConnections(base, 'name').map((c) => c.id)).toEqual([
      'c-staging',
      'c-dev',
      'c-prod',
    ]);
    expect(sortConnections(base, 'environment').map((c) => c.id)).toEqual([
      'c-prod',
      'c-staging',
      'c-dev',
    ]);
    expect(sortConnections(base, 'recent').map((c) => c.id)).toEqual([
      'c-prod',
      'c-staging',
      'c-dev',
    ]);

    const grouped = groupConnections(base, 'manual');
    expect(grouped.favorites.map((c) => c.id)).toEqual(['c-prod']);
    expect(grouped.groups.map((g) => g.name)).toEqual(['Core', 'Local']);
    expect(grouped.ungrouped.map((c) => c.id)).toEqual(['c-staging']);
    expect(Object.keys(base[1]!)).not.toContain('password');
    expect(base[1]?.state).toBe('degraded');
    expect(base[1]?.lastError?.retryable).toBe(true);
  });
});

describe('Database Engine Registry & URI Builder', () => {
  it('registers all currently supported engines with accurate capabilities and default ports', () => {
    expect(DATABASE_ENGINES.map((e) => e.id)).toEqual(['postgres', 'mysql', 'sqlite']);
    expect(countEnginesInCategory('all')).toBe(3);
    expect(countEnginesInCategory('relational')).toBe(3);
    expect(countEnginesInCategory('nosql')).toBe(0);
    expect(countEnginesInCategory('domestic')).toBe(0);

    const pg = getEngineSpec('postgres');
    expect(pg.defaultPort).toBe('5432');
    expect(pg.defaultDatabase).toBe('postgres');
    expect(pg.databaseRequired).toBe(false);
    expect(pg.databaseLabel).toBe('初始数据库');
    expect(pg.supportsNetwork).toBe(true);
    expect(pg.supportsSchema).toBe(true);

    const mysql = getEngineSpec('mysql');
    expect(mysql.defaultPort).toBe('3306');
    expect(mysql.defaultDatabase).toBe('');
    expect(mysql.databaseRequired).toBe(false);
    expect(mysql.databaseLabel).toBe('默认数据库');
    expect(mysql.supportsNetwork).toBe(true);
    expect(mysql.supportsSchema).toBe(false);

    const sqlite = getEngineSpec('sqlite');
    expect(sqlite.defaultPort).toBe('');
    expect(sqlite.defaultDatabase).toBe('');
    expect(sqlite.databaseRequired).toBe(true);
    expect(sqlite.databaseLabel).toBe('文件路径');
    expect(sqlite.supportsNetwork).toBe(false);
    expect(sqlite.supportsSchema).toBe(false);
  });

  it('filters engines by category and live search keyword (name, alias, port)', () => {
    expect(filterEngines('all', 'pg').map((e) => e.id)).toEqual(['postgres']);
    expect(filterEngines('all', '3306').map((e) => e.id)).toEqual(['mysql']);
    expect(filterEngines('relational', '本地').map((e) => e.id)).toEqual(['sqlite']);
    expect(filterEngines('nosql', '').map((e) => e.id)).toEqual([]);
  });

  it('builds password-free connection URIs compatible with Rust URI parser', () => {
    expect(
      buildConnectionUri({
        engine: 'postgres',
        host: 'db.internal',
        port: '5432',
        database: 'orders',
        username: 'admin',
        tlsMode: 'verifyFull',
      }),
    ).toBe('postgres://admin@db.internal:5432/orders?sslmode=verify-full');

    expect(
      buildConnectionUri({
        engine: 'mysql',
        host: '127.0.0.1',
        port: '3306',
        database: 'shop',
        username: 'root',
        tlsMode: 'disable',
      }),
    ).toBe('mysql://root@127.0.0.1:3306/shop');

    expect(
      buildConnectionUri({
        engine: 'mysql',
        host: '198.51.100.2',
        port: '33306',
        database: '',
        username: 'root',
        tlsMode: 'disable',
      }),
    ).toBe('mysql://root@198.51.100.2:33306');

    expect(
      buildConnectionUri({
        engine: 'sqlite',
        database: '/var/data/app.db',
      }),
    ).toBe('sqlite:///var/data/app.db');

    expect(
      buildConnectionUri({
        engine: 'sqlite',
        database: 'C:\\data\\app.db',
      }),
    ).toBe('sqlite:///C:/data/app.db');

    expect(
      buildConnectionUri({
        engine: 'sqlite',
        database: ':memory:',
      }),
    ).toBe('sqlite::memory:');
  });
});
