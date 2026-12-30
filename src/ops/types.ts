import type {
  ColumnMappingDto,
  DataDiffPreviewResponseDto,
  DataSyncModeDto,
  RestorePreviewResponseDto,
  SchemaColumnDto,
} from '../ipc/query_v1';
import type { TabKind, TabObjectMeta, TabView } from '../store/workspace';

export type OpsSubView = 'backup' | 'sync' | 'activity' | 'audit' | 'pii';

export interface RestoreExecutionGate {
  allowed: boolean;
  reason?: string;
}

/**
 * Pure UI helper mirroring Rust `restore_execute` pre-flight safety gates.
 * Final enforcement ALWAYS resides in Rust (`commands/ops.rs`).
 */
export function evaluateRestoreExecutionGate(
  preview: RestorePreviewResponseDto | null,
  hasValidWriteCapability: boolean,
  confirmedTargetInput: string,
): RestoreExecutionGate {
  if (!preview) {
    return { allowed: false, reason: '请先选择并预览 SQL 备份文件' };
  }
  if (preview.statementCount === 0) {
    return { allowed: false, reason: '备份脚本中没有可执行语句' };
  }
  if (preview.requiresWriteCapability && !hasValidWriteCapability) {
    return {
      allowed: false,
      reason: '目标连接为只读/PROD 模式，请先解锁临时 WriteCapability',
    };
  }
  if (preview.requiresConfirmation) {
    if (confirmedTargetInput.trim() !== preview.confirmationTarget) {
      return {
        allowed: false,
        reason: `包含 ${preview.dangerousCount} 条破坏性语句，请输入目标连接 ID「${preview.confirmationTarget}」确认`,
      };
    }
  }
  return { allowed: true };
}

export interface DataSyncExecutionGate {
  allowed: boolean;
  requiresConfirmation: boolean;
  reason?: string;
}

/**
 * Pure UI helper mirroring Rust `data_sync_execute` pre-flight safety gates.
 * Final enforcement ALWAYS resides in Rust (`commands/data_sync.rs`).
 */
export function evaluateDataSyncExecutionGate(
  preview: DataDiffPreviewResponseDto | null,
  mode: DataSyncModeDto,
  truncateTargetFirst: boolean,
  maskMode: 'masked' | 'unmaskedAuthorized',
  hasSourceCapability: boolean,
  hasTargetCapability: boolean,
  confirmedTargetInput: string,
): DataSyncExecutionGate {
  if (!preview) {
    return {
      allowed: false,
      requiresConfirmation: false,
      reason: '请先执行无损数据比对预览',
    };
  }
  if (preview.truncated) {
    return { allowed: false, requiresConfirmation: false, reason: '比对结果已截断，仅供预览，不能执行同步' };
  }
  const requiresConfirmation =
    truncateTargetFirst || (mode === 'fullMirror' && preview.deleteCount > 0);

  if (preview.targetRequiresWriteCapability && !hasTargetCapability) {
    return {
      allowed: false,
      requiresConfirmation,
      reason: '目标连接为只读/PROD 模式，请先解锁目标连接的 WriteCapability',
    };
  }
  if (maskMode === 'unmaskedAuthorized' && preview.sourceIsProd && !hasSourceCapability) {
    return {
      allowed: false,
      requiresConfirmation,
      reason: '从 PROD 源表明文同步需要源连接的 export_unmasked WriteCapability',
    };
  }
  if (requiresConfirmation && confirmedTargetInput.trim() !== preview.confirmationTarget) {
    return {
      allowed: false,
      requiresConfirmation: true,
      reason: `包含删除/清空操作，请输入目标表名「${preview.confirmationTarget}」确认`,
    };
  }
  return { allowed: true, requiresConfirmation };
}

export interface DataSyncColumnMappingRow {
  id: string;
  sourceColumn: string;
  targetColumn: string;
  enabled: boolean;
}

/**
 * Generates initial column mapping rows by case-insensitively matching source and target columns.
 */
export function buildInitialColumnMappings(
  sourceColumns: SchemaColumnDto[],
  targetColumns: SchemaColumnDto[],
): DataSyncColumnMappingRow[] {
  const targetByLower = new Map<string, SchemaColumnDto>();
  for (const tc of targetColumns) {
    targetByLower.set(tc.name.toLowerCase(), tc);
  }
  const rows: DataSyncColumnMappingRow[] = [];
  for (const sc of sourceColumns) {
    const matched = targetByLower.get(sc.name.toLowerCase());
    if (matched) {
      rows.push({
        id: `map-${sc.name}-${matched.name}`,
        sourceColumn: sc.name,
        targetColumn: matched.name,
        enabled: true,
      });
    }
  }
  return rows;
}

export interface ValidatedColumnMappings {
  mappings: ColumnMappingDto[];
  duplicateTargets: string[];
  error?: string;
}

/**
 * Validates enabled mapping rows before calling `data_diff_preview` / `data_sync_execute`.
 */
export function toActiveColumnMappings(
  rows: DataSyncColumnMappingRow[],
): ValidatedColumnMappings {
  const active = rows.filter((r) => r.enabled && r.sourceColumn.trim() && r.targetColumn.trim());
  if (active.length === 0) {
    return {
      mappings: [],
      duplicateTargets: [],
      error: '请至少启用一组有效的源列 → 目标列映射',
    };
  }
  const seenTargets = new Set<string>();
  const duplicateTargets: string[] = [];
  const mappings: ColumnMappingDto[] = [];
  for (const row of active) {
    const targetLower = row.targetColumn.trim().toLowerCase();
    if (seenTargets.has(targetLower)) {
      if (!duplicateTargets.includes(row.targetColumn.trim())) {
        duplicateTargets.push(row.targetColumn.trim());
      }
    } else {
      seenTargets.add(targetLower);
    }
    mappings.push({
      sourceColumn: row.sourceColumn.trim(),
      targetColumn: row.targetColumn.trim(),
    });
  }
  if (duplicateTargets.length > 0) {
    return {
      mappings,
      duplicateTargets,
      error: `目标列存在重复映射：${duplicateTargets.join(', ')}`,
    };
  }
  return { mappings, duplicateTargets: [] };
}

export function formatAuditActionLabel(action: string): string {
  switch (action) {
    case 'query':
      return 'SQL 写/会话';
    case 'grid_commit':
      return '网格提交';
    case 'ddl':
      return 'DDL 迁移';
    case 'import':
      return '导入/恢复';
    case 'export':
      return '导出/备份';
    case 'unlock':
      return 'PROD 解锁';
    default:
      return action;
  }
}

export function formatAuditStatusLabel(status: string): string {
  switch (status) {
    case 'committed':
      return '已提交';
    case 'failed':
      return '失败/回滚';
    case 'pending':
      return '进行中';
    case 'compensated':
      return '已补偿';
    default:
      return status;
  }
}

// ============================================================================
// Lightweight, secret-free Workspace Tab Persistence (P1)
// ============================================================================

export const WORKSPACE_TABS_STORAGE_KEY = 'rivet.workspace.tabs.v1';

export interface PersistedTabSpec {
  kind: TabKind;
  title: string;
  connId: string;
  tableName?: string;
  schemaMode?: 'create' | 'alter';
  objectMeta?: TabObjectMeta;
  sqlText?: string;
  sqlLength?: number;
  sqlReview?: TabView['sqlReview'];
  savedQueryId?: string;
}

export interface PersistedWorkspaceSnapshot {
  version: 2;
  activeIndex: number;
  tabs: PersistedTabSpec[];
}

const PERSISTABLE_KINDS: ReadonlySet<TabKind> = new Set([
  'grid',
  'sql',
  'schema',
  'object',
  'er',
  'diff',
  'ops',
]);

/**
 * Serializes ONLY lightweight UI tab metadata (never row results, credentials,
 * capability tokens, or staged edits) so reopening Rivet restores open tabs safely.
 */
export function buildPersistedWorkspaceSnapshot(
  tabs: TabView[],
  activeTabId: string | null,
): PersistedWorkspaceSnapshot {
  const specs: PersistedTabSpec[] = [];
  let activeIndex = 0;

  for (const tab of tabs) {
    if (!PERSISTABLE_KINDS.has(tab.kind)) continue;
    if (tab.id === activeTabId) {
      activeIndex = specs.length;
    }
    specs.push({
      kind: tab.kind,
      title: tab.title.slice(0, 120),
      connId: tab.connId,
      tableName: tab.tableName,
      schemaMode: tab.schemaMode,
      objectMeta: tab.objectMeta,
      sqlText: tab.kind === 'sql' ? tab.sqlText : undefined,
      sqlLength: tab.kind === 'sql' ? tab.sqlText.length : undefined,
      sqlReview: tab.sqlReview,
      savedQueryId: tab.savedQueryId,
    });
    if (specs.length >= 20) break;
  }

  return {
    version: 2,
    activeIndex: specs.length > 0 ? Math.min(activeIndex, specs.length - 1) : 0,
    tabs: specs,
  };
}

export function parsePersistedWorkspaceSnapshot(
  raw: string | null,
  knownConnIds: Set<string>,
): PersistedWorkspaceSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Omit<PersistedWorkspaceSnapshot, 'version'>> & { version?: number };
    if ((parsed.version !== 1 && parsed.version !== 2) || !Array.isArray(parsed.tabs)) return null;
    const validTabs = parsed.tabs
      .filter(
        (t): t is PersistedTabSpec =>
          Boolean(t) &&
          typeof t.title === 'string' &&
          typeof t.connId === 'string' &&
          PERSISTABLE_KINDS.has(t.kind as TabKind) &&
          (knownConnIds.size === 0 || knownConnIds.has(t.connId)),
      )
      .slice(0, 20)
      .map((tab): PersistedTabSpec => {
        if (tab.kind !== 'sql') return tab;
        const sqlText = typeof tab.sqlText === 'string' ? tab.sqlText : '';
        // v1 stored only a prefix. Exactly-at-limit drafts are ambiguous too.
        const incomplete = typeof tab.sqlText !== 'string' || (parsed.version === 1
          ? sqlText.length >= 32_768 : tab.sqlLength !== sqlText.length);
        return { ...tab, sqlText, sqlLength: sqlText.length,
          sqlReview: incomplete ? 'incomplete' : tab.sqlReview };
      });
    if (validTabs.length === 0) return null;
    const activeIndex =
      typeof parsed.activeIndex === 'number' &&
      parsed.activeIndex >= 0 &&
      parsed.activeIndex < validTabs.length
        ? parsed.activeIndex
        : 0;
    return {
      version: 2,
      activeIndex,
      tabs: validTabs,
    };
  } catch {
    return null;
  }
}
