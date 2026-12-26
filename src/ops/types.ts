import type { RestorePreviewResponseDto } from '../ipc/query_v1';
import type { TabKind, TabObjectMeta, TabView } from '../store/workspace';

export type OpsSubView = 'backup' | 'activity' | 'audit' | 'pii';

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
  savedQueryId?: string;
}

export interface PersistedWorkspaceSnapshot {
  version: 1;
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
      // Keep reasonable SQL buffer size only for SQL tabs
      sqlText: tab.kind === 'sql' ? tab.sqlText.slice(0, 32_768) : undefined,
      savedQueryId: tab.savedQueryId,
    });
    if (specs.length >= 20) break;
  }

  return {
    version: 1,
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
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceSnapshot>;
    if (parsed.version !== 1 || !Array.isArray(parsed.tabs)) return null;
    const validTabs = parsed.tabs
      .filter(
        (t): t is PersistedTabSpec =>
          Boolean(t) &&
          typeof t.title === 'string' &&
          typeof t.connId === 'string' &&
          PERSISTABLE_KINDS.has(t.kind as TabKind) &&
          (knownConnIds.size === 0 || knownConnIds.has(t.connId)),
      )
      .slice(0, 20);
    if (validTabs.length === 0) return null;
    const activeIndex =
      typeof parsed.activeIndex === 'number' &&
      parsed.activeIndex >= 0 &&
      parsed.activeIndex < validTabs.length
        ? parsed.activeIndex
        : 0;
    return {
      version: 1,
      activeIndex,
      tabs: validTabs,
    };
  } catch {
    return null;
  }
}
