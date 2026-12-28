import { describe, expect, it } from 'vitest';
import { writeNotice } from './writeOutcome';

describe('写入结果核对提示', () => {
  it('丢应答时保留定位信息，不把原始错误或失败结论带入提示', () => {
    const notice = writeNotice({
      code: 'COMMIT_OUTCOME_UNKNOWN', requestId: 'request-1', message: 'COMMIT 失败: private values',
      details: { phase: 'commit', auditIds: ['audit-1', 'audit-2'] },
    });
    expect(notice?.message).toMatch(/结果未知.*勿重复执行.*request-1.*audit-1.*audit-2/);
    expect(notice?.message).not.toMatch(/失败|private/);
  });
  it('仅在数据库确认提交后显示审计补救提示', () => {
    const code = 'AUDIT_WRITE_FAILED';
    expect(writeNotice({ code })).toBeNull();
    expect(writeNotice({ code, details: { outcome: 'committed' } })?.message).toMatch(/已提交.*勿重复执行/);
    expect(writeNotice({ code: 'INVALID_SQL', details: { outcome: 'rejected' } })).toBeNull();
  });
  it('隐式 DDL 需要核对结构并重新生成计划', () => {
    expect(writeNotice({ code: 'COMMIT_OUTCOME_UNKNOWN', details: { phase: 'implicitDdl' } })?.message)
      .toMatch(/部分生效.*重新生成计划/);
  });
});
