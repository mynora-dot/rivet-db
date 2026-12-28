import { describe, expect, it } from 'vitest';
import {
  buildContextualSuggestions,
  buildMultiTurnQuestion,
  tokenizeSqlForDisplay,
  type AiChatTurn,
} from './chatUtils';

describe('Docked Multi-Turn AI Assistant utilities', () => {
  it('returns plain prompt on first turn without editor context', () => {
    const q = buildMultiTurnQuestion({
      currentInput: '统计每个用户的订单总额',
      priorTurns: [],
    });
    expect(q).toBe('统计每个用户的订单总额');
  });

  it('composes multi-turn context, active editor SQL, and last error cleanly', () => {
    const prior: AiChatTurn[] = [
      {
        id: 't1',
        createdAt: 1,
        userPrompt: '统计每个用户的订单总额',
        tableCount: 2,
        totalTableCount: 4,
        attachedSql: false,
        attachedError: false,
        status: 'done',
        response: {
          providerUsed: 'localOffline',
          explanation: '汇总订单总额',
          generatedSql: 'SELECT user_id, SUM(total_amount) FROM orders GROUP BY user_id;',
          guardVerdict: 'readOnlySafe',
          guardWarnings: [],
          promptAudit: {
            provider: 'localOffline',
            schemaOnly: true,
            includedTables: ['orders'],
            totalColumns: 6,
            redactedUserInput: false,
            endpointHost: 'local',
            promptPreview: '',
          },
        },
      },
    ];

    const composed = buildMultiTurnQuestion({
      currentInput: '只保留金额大于 100 的前 20 名',
      priorTurns: prior,
      attachedSql: 'SELECT * FROM orderz;',
      attachedError: 'no such table: orderz',
    });

    expect(composed).toContain('【历史对话上下文');
    expect(composed).toContain('SUM(total_amount)');
    expect(composed).toContain('【当前编辑器 SQL】');
    expect(composed).toContain('SELECT * FROM orderz;');
    expect(composed).toContain('【最近执行报错】');
    expect(composed).toContain('no such table: orderz');
    expect(composed).toContain('只保留金额大于 100 的前 20 名');
  });

  it('tokenizes SQL keywords, strings, numbers, and comments without dropping characters', () => {
    const sql = "-- top orders\nSELECT id, 'paid' AS status FROM orders WHERE total_amount >= 100;";
    const tokens = tokenizeSqlForDisplay(sql);
    expect(tokens.map((t) => t.text).join('')).toBe(sql);
    expect(tokens.some((t) => t.kind === 'comment' && t.text.includes('top orders'))).toBe(true);
    expect(tokens.some((t) => t.kind === 'kw' && t.text === 'SELECT')).toBe(true);
    expect(tokens.some((t) => t.kind === 'str' && t.text === "'paid'")).toBe(true);
    expect(tokens.some((t) => t.kind === 'num' && t.text === '100')).toBe(true);
  });

  it('prioritizes error-fix suggestion when active SQL has an error', () => {
    const list = buildContextualSuggestions({
      focusedTable: 'orders',
      activeSql: 'SELECT * FROM ordres;',
      lastError: 'Table ordres does not exist',
    });
    expect(list[0]?.id).toBe('fix-error');
    expect(list[0]?.attachSql).toBe(true);
    expect(list[0]?.attachError).toBe(true);
  });
});
