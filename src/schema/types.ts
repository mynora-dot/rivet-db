import type { MigrationPlanDto } from '../ipc/query_v1';
import { isCapabilityActiveForDisplay, type CapabilityView } from '../store/security';

export interface MigrationExecutionGateInput {
  plan: MigrationPlanDto;
  tableName: string;
  isProd: boolean;
  connId: string;
  generation: number;
  capability?: CapabilityView;
  confirmedTableName: string;
  nowMs?: number;
}

export interface MigrationExecutionGateResult {
  canExecute: boolean;
  requiresDestructiveConfirm: boolean;
  reason:
    | 'OK'
    | 'CROSS_ENGINE_REPORT_ONLY'
    | 'NO_EXECUTABLE_STATEMENTS'
    | 'PLAN_EXPIRED'
    | 'DESTRUCTIVE_CONFIRMATION_REQUIRED'
    | 'CAPABILITY_REQUIRED_OR_EXPIRED';
}

export interface DdlFailureRecoveryInfo {
  message: string;
  planId?: string;
  planRetained: boolean;
  auditId?: string;
  auditStatus?: string;
  recoverySteps: string[];
}

export function extractDdlFailureRecovery(err: unknown): DdlFailureRecoveryInfo {
  const obj = err as { message?: string; details?: Record<string, unknown> } | null;
  const details = obj?.details ?? {};
  const recoverySteps = Array.isArray(details.recoverySteps)
    ? details.recoverySteps.filter((s): s is string => typeof s === 'string')
    : ['检查错误信息与数据库约束，必要时刷新表结构后重新 Dry-Run 生成迁移计划'];
  return {
    message: obj?.message ?? String(err),
    planId: typeof details.planId === 'string' ? details.planId : undefined,
    planRetained: Boolean(details.planRetained),
    auditId: typeof details.auditId === 'string' ? details.auditId : undefined,
    auditStatus: typeof details.auditStatus === 'string' ? details.auditStatus : undefined,
    recoverySteps,
  };
}

/**
 * Pure UI pre-execution gate for `MigrationPlanDto`.
 * - Planner output is NEVER write authorization; Rust still re-verifies generation, WriteCapability, and SQL Guard.
 * - Cross-engine plans (`executable === false`) are strictly report-only and can never be executed or loaded into SQL console.
 */
export function evaluateMigrationExecutionGate(
  input: MigrationExecutionGateInput,
): MigrationExecutionGateResult {
  const { plan, tableName, isProd, connId, generation, capability, confirmedTableName, nowMs } =
    input;

  if (!plan.executable || plan.sourceEngine !== plan.targetEngine) {
    return {
      canExecute: false,
      requiresDestructiveConfirm: false,
      reason: 'CROSS_ENGINE_REPORT_ONLY',
    };
  }

  const now = nowMs ?? Date.now();
  if (plan.expiresAtEpochMs != null && now >= plan.expiresAtEpochMs) {
    return {
      canExecute: false,
      requiresDestructiveConfirm: false,
      reason: 'PLAN_EXPIRED',
    };
  }

  const activeStatements = plan.statements.filter((s) => !s.commentedOut);
  if (activeStatements.length === 0) {
    return {
      canExecute: false,
      requiresDestructiveConfirm: false,
      reason: 'NO_EXECUTABLE_STATEMENTS',
    };
  }

  const requiresDestructiveConfirm = activeStatements.some(
    (s) => s.destructive || s.requiresConfirmation,
  );
  if (requiresDestructiveConfirm && confirmedTableName.trim() !== tableName.trim()) {
    return {
      canExecute: false,
      requiresDestructiveConfirm: true,
      reason: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
    };
  }

  if (isProd) {
    const capActive = isCapabilityActiveForDisplay(capability, connId, generation, now);
    if (!capActive || !capability?.scopes.ddl) {
      return {
        canExecute: false,
        requiresDestructiveConfirm,
        reason: 'CAPABILITY_REQUIRED_OR_EXPIRED',
      };
    }
  }

  return {
    canExecute: true,
    requiresDestructiveConfirm,
    reason: 'OK',
  };
}
