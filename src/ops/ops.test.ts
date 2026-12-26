import { describe, expect, it } from 'vitest';
import type { RestorePreviewResponseDto } from '../ipc/query_v1';
import type { TabView } from '../store/workspace';
import {
  buildPersistedWorkspaceSnapshot,
  evaluateRestoreExecutionGate,
  formatAuditActionLabel,
  formatAuditStatusLabel,
  parsePersistedWorkspaceSnapshot,
} from './types';

function makePreview(overrides?: Partial<RestorePreviewResponseDto>): RestorePreviewResponseDto {
  return {
    engine: 'sqlite',
    statementCount: 5,
    ddlCount: 2,
    dmlCount: 3,
    dangerousCount: 1,
    targetTables: ['users'],
    warnings: ['语句 #1 包含破坏性操作 (DROP TABLE IF EXISTS)'],
    requiresConfirmation: true,
    confirmationTarget: 'prod-conn-1',
    requiresWriteCapability: true,
    sampleStatements: ['DROP TABLE IF EXISTS "users"'],
    ...overrides,
  };
}

describe('P1 Ops Workbench safety gates & workspace persistence', () => {
  it('enforces PROD WriteCapability and exact destructive target confirmation on restore', () => {
    expect(evaluateRestoreExecutionGate(null, false, '').allowed).toBe(false);

    const prodPreview = makePreview();
    const noCap = evaluateRestoreExecutionGate(prodPreview, false, 'prod-conn-1');
    expect(noCap.allowed).toBe(false);
    expect(noCap.reason).toContain('WriteCapability');

    const badConfirm = evaluateRestoreExecutionGate(prodPreview, true, 'wrong-id');
    expect(badConfirm.allowed).toBe(false);
    expect(badConfirm.reason).toContain('prod-conn-1');

    const ok = evaluateRestoreExecutionGate(prodPreview, true, 'prod-conn-1');
    expect(ok.allowed).toBe(true);
  });

  it('formats AEAD audit actions and statuses cleanly', () => {
    expect(formatAuditActionLabel('ddl')).toBe('DDL 迁移');
    expect(formatAuditActionLabel('export')).toBe('导出/备份');
    expect(formatAuditStatusLabel('committed')).toBe('已提交');
    expect(formatAuditStatusLabel('failed')).toBe('失败/回滚');
  });

  it('persists only lightweight tab metadata and filters unknown connections on restore', () => {
    const mockTabs: TabView[] = [
      {
        id: 't1',
        kind: 'grid',
        title: 'orders',
        connId: 'sqlite-default',
        tableName: 'orders',
        sqlText: '',
        activeTaskId: null,
        result: {
          columns: ['secret'],
          rows: [[{ kind: 'text', text: 'MUST_NOT_BE_PERSISTED' }]],
          totalRows: 1,
          totalChunks: 1,
          lastError: null,
          elapsedMs: 4,
        },
      },
      {
        id: 't2',
        kind: 'ops',
        title: '运维中心',
        connId: 'sqlite-default',
        sqlText: '',
        activeTaskId: null,
        result: {
          columns: [],
          rows: [],
          totalRows: 0,
          totalChunks: 0,
          lastError: null,
          elapsedMs: 0,
        },
      },
      {
        id: 't3',
        kind: 'sql',
        title: '已删除连接',
        connId: 'deleted-conn',
        sqlText: 'SELECT 1;',
        activeTaskId: null,
        result: {
          columns: [],
          rows: [],
          totalRows: 0,
          totalChunks: 0,
          lastError: null,
          elapsedMs: 0,
        },
      },
    ];

    const snap = buildPersistedWorkspaceSnapshot(mockTabs, 't2');
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('MUST_NOT_BE_PERSISTED');
    expect(snap.activeIndex).toBe(1);
    expect(snap.tabs).toHaveLength(3);

    const restored = parsePersistedWorkspaceSnapshot(serialized, new Set(['sqlite-default']));
    expect(restored).not.toBeNull();
    expect(restored!.tabs.map((t) => t.kind)).toEqual(['grid', 'ops']);
    expect(restored!.activeIndex).toBe(1);
  });
});
