import type { ApiErrorShape } from './query_v1';

export type WriteNotice = { requestId: string; message: string; committed: boolean };

/** Show these outcomes instead of the regular failed-write flow. Never echo raw SQL/errors. */
export function writeNotice(err: unknown, ddl = false): WriteNotice | null {
  const e = err as Partial<ApiErrorShape> | null;
  const committed = e?.code === 'AUDIT_WRITE_FAILED' && e.details?.outcome === 'committed';
  if (!committed && e?.code !== 'COMMIT_OUTCOME_UNKNOWN') return null;
  const requestId = e?.requestId ?? '';
  const ids = e?.details?.auditIds;
  const message = committed
    ? '数据库已提交，审计状态更新失败。请核对审计，勿重复执行。'
    : ddl || e?.details?.phase === 'implicitDdl' || e?.details?.planId || e?.details?.isDdl
      ? 'DDL 可能已部分生效。请刷新目标结构并重新生成计划，勿重复执行。'
      : e?.details?.phase === 'rollback'
        ? '无法确认回滚结果。请核对目标数据，勿重复执行。'
        : '提交结果未知，数据可能已写入。请先按业务唯一键核对，勿重复执行。';
  const audit = Array.isArray(ids) && ids.length ? ` 审计：${ids.join('、')}` : '';
  return { committed, requestId, message: `${message} 请求号：${requestId}${audit}` };
}
