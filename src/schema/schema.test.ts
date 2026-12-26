import { describe, expect, it } from 'vitest';
import pkgJson from '../../package.json';
import mainCap from '../../src-tauri/capabilities/main.json';
import tauriConf from '../../src-tauri/tauri.conf.json';
import type { MigrationPlanDto } from '../ipc/query_v1';
import type { CapabilityView } from '../store/security';
import { evaluateMigrationExecutionGate, extractDdlFailureRecovery } from './types';

function makePlan(overrides: Partial<MigrationPlanDto> = {}): MigrationPlanDto {
  return {
    planId: 'plan-1',
    sourceEngine: 'postgres',
    targetEngine: 'postgres',
    executable: true,
    dryRun: true,
    statements: [
      {
        sql: 'ALTER TABLE "public"."orders" ADD COLUMN "tag" TEXT;',
        destructive: false,
        requiresConfirmation: false,
        commentedOut: false,
        lockImpact: 'ACCESS EXCLUSIVE',
      },
    ],
    warnings: [],
    ...overrides,
  };
}

describe('SchemaDesigner Execution Gate (T3-07)', () => {
  it('blocks cross-engine plans as report-only regardless of capability', () => {
    const cross = makePlan({
      sourceEngine: 'sqlite',
      targetEngine: 'mysql',
      executable: false,
      statements: [],
    });
    const res = evaluateMigrationExecutionGate({
      plan: cross,
      tableName: 'orders',
      isProd: false,
      connId: 'sq-1',
      generation: 1,
      confirmedTableName: 'orders',
    });
    expect(res.canExecute).toBe(false);
    expect(res.reason).toBe('CROSS_ENGINE_REPORT_ONLY');
  });

  it('requires exact table-name confirmation for destructive DDL and valid DDL WriteCapability on PROD', () => {
    const dropPlan = makePlan({
      statements: [
        {
          sql: 'ALTER TABLE "public"."orders" DROP COLUMN "legacy";',
          destructive: true,
          requiresConfirmation: true,
          commentedOut: false,
          lockImpact: 'ACCESS EXCLUSIVE',
        },
      ],
    });

    // Missing table-name confirmation -> blocked
    const unconfirmed = evaluateMigrationExecutionGate({
      plan: dropPlan,
      tableName: 'orders',
      isProd: false,
      connId: 'pg-dev',
      generation: 1,
      confirmedTableName: 'wrong_name',
    });
    expect(unconfirmed.canExecute).toBe(false);
    expect(unconfirmed.reason).toBe('DESTRUCTIVE_CONFIRMATION_REQUIRED');

    // PROD without ddl scope or expired capability -> blocked
    const t0 = 2_000_000;
    const gridOnlyCap: CapabilityView = {
      token: 'tok-1',
      connId: 'pg-prod',
      generation: 1,
      scopes: {
        gridWrite: true,
        sqlWrite: true,
        ddl: false,
        import: false,
        exportUnmasked: false,
      },
      expiresAtMs: t0 + 60_000,
      auditId: 'aud-1',
      revoked: false,
    };
    const noDdlScope = evaluateMigrationExecutionGate({
      plan: dropPlan,
      tableName: 'orders',
      isProd: true,
      connId: 'pg-prod',
      generation: 1,
      capability: gridOnlyCap,
      confirmedTableName: 'orders',
      nowMs: t0 + 1_000,
    });
    expect(noDdlScope.canExecute).toBe(false);
    expect(noDdlScope.reason).toBe('CAPABILITY_REQUIRED_OR_EXPIRED');

    // PROD with valid ddl scope & confirmed table name -> allowed (before Rust re-check)
    const ddlCap: CapabilityView = {
      ...gridOnlyCap,
      scopes: { ...gridOnlyCap.scopes, ddl: true },
    };
    const ok = evaluateMigrationExecutionGate({
      plan: dropPlan,
      tableName: 'orders',
      isProd: true,
      connId: 'pg-prod',
      generation: 1,
      capability: ddlCap,
      confirmedTableName: 'orders',
      nowMs: t0 + 1_000,
    });
    expect(ok.canExecute).toBe(true);

    // Same capability after expiry -> immediately blocked
    const expired = evaluateMigrationExecutionGate({
      plan: dropPlan,
      tableName: 'orders',
      isProd: true,
      connId: 'pg-prod',
      generation: 1,
      capability: ddlCap,
      confirmedTableName: 'orders',
      nowMs: t0 + 61_000,
    });
    expect(expired.canExecute).toBe(false);
    expect(expired.reason).toBe('CAPABILITY_REQUIRED_OR_EXPIRED');
  });

  it('verifies Tauri version alignment, bundle identifier, CSP, and main-capability security snapshot (T3-08)', () => {
    expect(tauriConf.version).toBe(pkgJson.version);
    expect(tauriConf.identifier.endsWith('.app')).toBe(false);
    const csp = tauriConf.app.security.csp;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toContain('*');

    expect(mainCap.windows).toEqual(['main']);
    for (const perm of [
      'allow-task-start',
      'allow-task-ack',
      'allow-task-cancel',
      'allow-spike-dataset-info',
      'allow-query-v1-start',
      'allow-query-v1-ack',
      'allow-query-v1-cancel',
      'allow-sql-execute-write',
      'allow-connection-parse-uri',
      'allow-connection-list',
      'allow-connection-create',
      'allow-connection-update',
      'allow-connection-delete',
      'allow-connection-ping',
      'allow-connection-close',
      'allow-schema-snapshot',
      'allow-conn-unlock-prod',
      'allow-conn-relock-prod',
      'allow-grid-commit-tx',
      'allow-transfer-register-scoped-file',
      'allow-transfer-stage-import-bytes',
      'allow-transfer-cancel',
      'allow-import-start',
      'allow-export-start',
      'allow-ddl-plan',
      'allow-ddl-execute',
      'allow-schema-diff',
      'allow-saved-query-list',
      'allow-saved-query-save',
      'allow-saved-query-delete',
      'allow-er-layout-get',
      'allow-er-layout-save',
      'allow-ai-config-get',
      'allow-ai-config-save',
      'allow-ai-generate-sql',
      'allow-redis-session-list',
      'allow-redis-session-connect',
      'allow-redis-scan',
      'allow-redis-exec',
    ]) {
      expect(mainCap.permissions).toContain(perm);
    }
    for (const perm of [
      'allow-sql-analyze',
      'allow-sql-tx-begin',
      'allow-sql-tx-commit',
      'allow-sql-tx-rollback',
      'allow-sql-tx-savepoint',
      'allow-sql-tx-exec',
      'allow-query-history-list',
      'allow-query-history-record',
      'allow-schema-list-objects',
      'allow-schema-object-detail',
      'allow-grid-fk-peek',
      'allow-grid-read-blob',
      'allow-grid-table-count',
    ]) {
      expect(mainCap.permissions).toContain(perm);
    }
  });

  it('blocks expired DDL plans by TTL and extracts retained failure recovery details (P0-E)', () => {
    const expiredPlan = makePlan({
      expiresAtEpochMs: 1_000_000,
    });
    const gate = evaluateMigrationExecutionGate({
      plan: expiredPlan,
      tableName: 'orders',
      isProd: false,
      connId: 'pg-dev',
      generation: 1,
      confirmedTableName: 'orders',
      nowMs: 1_000_001,
    });
    expect(gate.canExecute).toBe(false);
    expect(gate.reason).toBe('PLAN_EXPIRED');

    const recovery = extractDdlFailureRecovery({
      code: 'MIGRATION_INVALID',
      message: 'DDL execution failed and rolled back',
      details: {
        planId: 'plan-1',
        planRetained: true,
        auditId: 'aud-99',
        auditStatus: 'failed',
        recoverySteps: ['事务已回滚', '原计划已保留'],
      },
    });
    expect(recovery.planRetained).toBe(true);
    expect(recovery.auditId).toBe('aud-99');
    expect(recovery.recoverySteps).toEqual(['事务已回滚', '原计划已保留']);
  });
});
