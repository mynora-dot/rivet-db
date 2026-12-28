import { describe, expect, it } from 'vitest';
import type {
  DataDiffPreviewResponseDto,
  RestorePreviewResponseDto,
  SavedQueryDto,
} from '../ipc/query_v1';
import { groupSavedQueries } from '../sql/savedQueries';
import type { TabView } from '../store/workspace';
import {
  buildInitialColumnMappings,
  buildPersistedWorkspaceSnapshot,
  evaluateDataSyncExecutionGate,
  evaluateRestoreExecutionGate,
  formatAuditActionLabel,
  formatAuditStatusLabel,
  parsePersistedWorkspaceSnapshot,
  toActiveColumnMappings,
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

  it('enforces target PROD capability, PROD source unmasked capability, and mirror confirmation on Data Sync', () => {
    const diff: DataDiffPreviewResponseDto = {
      revision: 'test-preview',
      sourceEngine: 'sqlite',
      targetEngine: 'sqlite',
      keyColumns: ['id'],
      mappedColumns: [{ sourceColumn: 'id', targetColumn: 'id' }],
      sourceRowCount: 2,
      targetRowCount: 2,
      insertCount: 1,
      updateCount: 1,
      deleteCount: 1,
      unchangedCount: 0,
      truncated: false,
      samples: [],
      targetRequiresWriteCapability: true,
      sourceIsProd: true,
      targetIsProd: true,
      crossEnvMaskingRecommended: false,
      confirmationTarget: 'accounts',
      warnings: [],
    };

    expect(
      evaluateDataSyncExecutionGate(diff, 'upsertSync', false, 'masked', false, false, '').allowed,
    ).toBe(false);

    expect(
      evaluateDataSyncExecutionGate(diff, 'upsertSync', false, 'unmaskedAuthorized', false, true, '')
        .allowed,
    ).toBe(false);

    const mirrorNoConfirm = evaluateDataSyncExecutionGate(
      diff,
      'fullMirror',
      false,
      'masked',
      false,
      true,
      'wrong',
    );
    expect(mirrorNoConfirm.allowed).toBe(false);
    expect(mirrorNoConfirm.requiresConfirmation).toBe(true);

    const mirrorOk = evaluateDataSyncExecutionGate(
      diff,
      'fullMirror',
      false,
      'masked',
      false,
      true,
      'accounts',
    );
    expect(mirrorOk.allowed).toBe(true);
    expect(evaluateDataSyncExecutionGate(
      { ...diff, truncated: true }, 'fullMirror', true, 'masked', true, true, 'accounts',
    ).allowed).toBe(false);
  });

  it('organizes saved queries into pinned, folders, and unfiled buckets with search filtering', () => {
    const queries: SavedQueryDto[] = [
      {
        id: 'q1',
        connId: 'sqlite-default',
        title: 'VIP 订单统计',
        sqlText: 'SELECT * FROM orders WHERE total_amount > 100;',
        folder: '运营报表',
        pinned: true,
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T02:00:00Z',
      },
      {
        id: 'q2',
        connId: 'sqlite-default',
        title: '慢查询巡检',
        sqlText: 'SELECT * FROM pg_stat_activity;',
        folder: '运维巡检',
        pinned: false,
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T01:00:00Z',
      },
      {
        id: 'q3',
        connId: 'sqlite-default',
        title: '临时草稿',
        sqlText: 'SELECT 1;',
        folder: null,
        pinned: false,
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T03:00:00Z',
      },
    ];

    const grouped = groupSavedQueries(queries, '');
    expect(grouped.pinned.map((q) => q.id)).toEqual(['q1']);
    expect(grouped.folders.map((f) => f.name).sort()).toEqual(['运维巡检', '运营报表'].sort());
    expect(grouped.unfiled.map((q) => q.id)).toEqual(['q3']);

    const filtered = groupSavedQueries(queries, '巡检');
    expect(filtered.totalMatched).toBe(1);
    expect(filtered.folders[0]?.items[0]?.id).toBe('q2');
  });

  it('auto-matches columns and rejects duplicate target column mappings in visual mapper', () => {
    const srcCols = [
      { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
      { name: 'User_Email', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
      { name: 'legacy_amt', dataType: 'TEXT', nullable: true, isPrimaryKey: false },
    ];
    const dstCols = [
      { name: 'id', dataType: 'INTEGER', nullable: false, isPrimaryKey: true },
      { name: 'user_email', dataType: 'TEXT', nullable: false, isPrimaryKey: false },
      { name: 'balance', dataType: 'TEXT', nullable: true, isPrimaryKey: false },
    ];

    const initial = buildInitialColumnMappings(srcCols, dstCols);
    expect(initial.map((r) => `${r.sourceColumn}->${r.targetColumn}`)).toEqual([
      'id->id',
      'User_Email->user_email',
    ]);

    // Add valid renamed column mapping
    const renamed = [
      ...initial,
      { id: 'custom-1', sourceColumn: 'legacy_amt', targetColumn: 'balance', enabled: true },
    ];
    const valid = toActiveColumnMappings(renamed);
    expect(valid.error).toBeUndefined();
    expect(valid.mappings).toHaveLength(3);

    // Duplicate target column must be flagged
    const dup = [
      ...initial,
      { id: 'dup-1', sourceColumn: 'legacy_amt', targetColumn: 'USER_EMAIL', enabled: true },
    ];
    const invalid = toActiveColumnMappings(dup);
    expect(invalid.error).toContain('重复映射');
    expect(invalid.duplicateTargets).toEqual(['USER_EMAIL']);
  });
});
