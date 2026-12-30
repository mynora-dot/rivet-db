import type { AiGenerateSqlResponseDto, AiSqlGuardVerdictDto } from '../ipc/query_v1';

// Insertion only stages text. The console checks permissions on the final SQL.
export function aiSqlGuardState(verdict?: AiSqlGuardVerdictDto) {
  switch (verdict) {
    case 'readOnlySafe':
      return { label: '只读安全', tone: 'safe', canInsert: true };
    case 'writeRequiresUnlock':
      return { label: '写操作 · 需核对', tone: 'warn', canInsert: true };
    default:
      return { label: '已拦截 · 仅预览', tone: 'blocked', canInsert: false };
  }
}

export interface AiChatTurn {
  id: string;
  createdAt: number;
  userPrompt: string;
  tableCount: number;
  totalTableCount: number;
  attachedSql: boolean;
  attachedError: boolean;
  status: 'loading' | 'done' | 'error';
  response?: AiGenerateSqlResponseDto;
  error?: string;
}

export interface SqlHighlightToken {
  kind: 'kw' | 'str' | 'num' | 'comment' | 'plain';
  text: string;
}

export interface AiQuickSuggestion {
  id: string;
  label: string;
  desc: string;
  prompt: string;
  attachSql?: boolean;
  attachError?: boolean;
  tone?: 'default' | 'warn';
}

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS',
  'ON', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'ILIKE', 'BETWEEN', 'EXISTS',
  'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION',
  'ALL', 'WITH', 'RECURSIVE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CAST', 'OVER',
  'PARTITION', 'ROWS', 'RANGE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
  'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW', 'PRIMARY', 'KEY', 'FOREIGN',
  'REFERENCES', 'EXPLAIN', 'ANALYZE', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE',
  'ROUND', 'DATE', 'NOW', 'TRUE', 'FALSE', 'RETURNING', 'CONFLICT', 'DO', 'NOTHING',
]);

const MAX_CONTEXT_SQL_CHARS = 1600;
const MAX_PRIOR_TURNS = 3;

function truncateMiddle(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 16)}\n/* ...truncated */`;
}

/**
 * Composes a multi-turn + editor-aware natural language request for `generateAiSql`
 * while keeping the UI chat bubble clean and readable.
 */
export function buildMultiTurnQuestion(params: {
  currentInput: string;
  priorTurns: AiChatTurn[];
  attachedSql?: string | null;
  attachedError?: string | null;
}): string {
  const sections: string[] = [];
  const completedPrior = params.priorTurns
    .filter((t) => t.status === 'done' && t.response?.generatedSql)
    .slice(-MAX_PRIOR_TURNS);

  if (completedPrior.length > 0) {
    const historyLines = completedPrior.map((turn, idx) => {
      const sql = truncateMiddle(turn.response?.generatedSql ?? '', 600);
      return `轮次 ${idx + 1} 需求：${turn.userPrompt}\n轮次 ${idx + 1} SQL：\n${sql}`;
    });
    sections.push(`【历史对话上下文（请在此基础上继续修改或迭代）】\n${historyLines.join('\n\n')}`);
  }

  const cleanSql = params.attachedSql?.trim();
  if (cleanSql) {
    sections.push(`【当前编辑器 SQL】\n${truncateMiddle(cleanSql, MAX_CONTEXT_SQL_CHARS)}`);
  }

  const cleanErr = params.attachedError?.trim();
  if (cleanErr) {
    sections.push(`【最近执行报错】\n${truncateMiddle(cleanErr, 500)}`);
  }

  const prompt = params.currentInput.trim();
  if (sections.length === 0) {
    return prompt;
  }
  sections.push(`【当前需求】\n${prompt}`);
  return sections.join('\n\n');
}

/**
 * Lightweight zero-dependency SQL syntax tokenizer for AI result preview cards.
 */
export function tokenizeSqlForDisplay(sql: string): SqlHighlightToken[] {
  const tokens: SqlHighlightToken[] = [];
  const len = sql.length;
  let i = 0;

  const push = (kind: SqlHighlightToken['kind'], text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single-line comment -- ...
    if (ch === '-' && next === '-') {
      const start = i;
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      push('comment', sql.slice(start, i));
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      if (i < len) i += 2;
      push('comment', sql.slice(start, i));
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      push('str', sql.slice(start, i));
      continue;
    }

    // Numeric literal
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]!))) {
      const start = i;
      i += 1;
      while (i < len && /[0-9._]/.test(sql[i]!)) i += 1;
      push('num', sql.slice(start, i));
      continue;
    }

    // Identifier or keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i]!)) i += 1;
      const word = sql.slice(start, i);
      push(SQL_KEYWORDS.has(word.toUpperCase()) ? 'kw' : 'plain', word);
      continue;
    }

    push('plain', ch);
    i += 1;
  }

  return tokens;
}

/**
 * Generates context-aware quick starter prompts based on active SQL editor,
 * last execution error, and currently focused table.
 */
export function buildContextualSuggestions(params: {
  focusedTable?: string | null;
  activeSql?: string | null;
  lastError?: string | null;
}): AiQuickSuggestion[] {
  const list: AiQuickSuggestion[] = [];
  const hasError = Boolean(params.lastError?.trim());
  const hasSql = Boolean(params.activeSql?.trim());
  const tbl = params.focusedTable?.trim();

  if (hasError && hasSql) {
    list.push({
      id: 'fix-error',
      label: '修复当前 SQL 报错',
      desc: '自动附带编辑器语句与报错信息定位修正',
      prompt: '请根据表结构和报错信息修复当前 SQL，并简要说明错误原因',
      attachSql: true,
      attachError: true,
      tone: 'warn',
    });
  }

  if (hasSql) {
    list.push({
      id: 'optimize-sql',
      label: '优化当前 SQL 性能',
      desc: '检查索引利用、过滤条件与冗余扫描',
      prompt: '请审查并优化当前 SQL 的查询性能，给出改写后的 SQL 与优化说明',
      attachSql: true,
    });
    list.push({
      id: 'explain-sql',
      label: '解释当前 SQL 逻辑',
      desc: '拆解关联关系并生成 EXPLAIN 分析语句',
      prompt: '请解释当前 SQL 的执行逻辑，并生成对应的 EXPLAIN 执行计划语句',
      attachSql: true,
    });
  }

  if (tbl) {
    list.push({
      id: 'table-latest',
      label: `查询 ${tbl} 最新 50 条`,
      desc: '按主键或时间字段倒序抽样预览',
      prompt: `查询表 ${tbl} 最新 50 条记录，优先按主键或创建时间倒序排列`,
    });
    list.push({
      id: 'table-stats',
      label: `统计 ${tbl} 数据概览`,
      desc: '汇总总行数、关键分组与数值分布',
      prompt: `统计表 ${tbl} 的总行数以及核心维度字段的聚合分布`,
    });
  }

  if (list.length < 3) {
    list.push({
      id: 'cross-join-top',
      label: '跨表聚合统计 Top 20',
      desc: '基于外键关联汇总关键业务指标',
      prompt: '基于当前表之间的主外键关系，生成一条跨表聚合统计 Top 20 查询',
    });
  }

  return list.slice(0, 4);
}
