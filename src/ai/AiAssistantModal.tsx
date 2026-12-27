import React, { useEffect, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconLock,
  IconPlug,
  IconSettings,
  IconSparkles,
  IconTerminal,
  IconX,
  IconZap,
} from '../components/Icons';
import { toast } from '../components/Toast';
import {
  formatIpcError,
  generateAiSql,
  getAiConfig,
  type AiConfigViewDto,
  type AiGenerateSqlResponseDto,
} from '../ipc/query_v1';
import type { ConnectionState } from '../store/connection';

export interface AiAssistantModalProps {
  connId: string;
  connName: string;
  connectionState?: ConnectionState;
  generation: number;
  availableTables: string[];
  initialQuestion?: string;
  canInsertIntoActiveEditor?: boolean;
  onConnectConnection?: () => void;
  onOpenAiSettings?: () => void;
  onInsertIntoActiveEditor?: (sql: string) => void;
  onInsertSql: (sql: string) => void;
  onClose: () => void;
}

const isTauriRuntime =
  typeof window !== 'undefined' &&
  '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

function providerShortLabel(provider: AiConfigViewDto['provider']): string {
  if (provider === 'openAiCompatible') return 'OpenAI 兼容';
  if (provider === 'ollama') return 'Ollama';
  return '离线 Schema 引擎';
}

export const AiAssistantModal: React.FC<AiAssistantModalProps> = ({
  connId,
  connName,
  connectionState = 'ready',
  generation,
  availableTables,
  initialQuestion,
  canInsertIntoActiveEditor = false,
  onConnectConnection,
  onOpenAiSettings,
  onInsertIntoActiveEditor,
  onInsertSql,
  onClose,
}) => {
  const [config, setConfig] = useState<AiConfigViewDto | null>(null);
  const [question, setQuestion] = useState(initialQuestion ?? '');
  const [selectedTables, setSelectedTables] = useState<string[]>(availableTables);
  const [showTablePicker, setShowTablePicker] = useState(false);
  const [showPromptAudit, setShowPromptAudit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AiGenerateSqlResponseDto | null>(null);

  useEffect(() => {
    if (initialQuestion !== undefined) {
      setQuestion(initialQuestion);
    }
  }, [initialQuestion]);

  useEffect(() => {
    setSelectedTables(availableTables);
  }, [availableTables]);

  useEffect(() => {
    if (!isTauriRuntime) return;
    void getAiConfig()
      .then(setConfig)
      .catch(() => {});
    const onChanged = (ev: Event) => {
      const custom = ev as CustomEvent<AiConfigViewDto>;
      if (custom.detail) setConfig(custom.detail);
    };
    window.addEventListener('rivet:ai-config-changed', onChanged);
    return () => window.removeEventListener('rivet:ai-config-changed', onChanged);
  }, []);

  const isDisconnected = isTauriRuntime && connectionState !== 'ready';

  const toggleTable = (name: string) => {
    setSelectedTables((prev) =>
      prev.includes(name) ? prev.filter((t) => t !== name) : [...prev, name],
    );
  };

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!question.trim() || busy) return;
    if (isDisconnected) {
      setError('当前数据库连接尚未打开，请先点击上方「打开连接」加载表结构后再生成 SQL。');
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await generateAiSql({
        connId,
        generation,
        question: question.trim(),
        selectedTables:
          selectedTables.length > 0 && selectedTables.length < availableTables.length
            ? selectedTables
            : availableTables,
      });
      setResult(res);
      if (res.guardVerdict === 'dangerousBlocked') {
        toast.error('Rust SQL Guard 拦截了高危 AI 输出，禁止直接运行');
      } else if (res.guardVerdict === 'writeRequiresUnlock') {
        toast.warn('AI 生成了写语句，请人工核对后再决定是否运行');
      } else {
        toast.success('已通过 Schema-Only 生成 SQL 并完成 Rust SQL Guard 校验');
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setError(msg);
      toast.error(`AI 生成失败: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const activeModelLabel = config
    ? `${config.provider === 'localOffline' ? '离线引擎' : config.model} · ${providerShortLabel(config.provider)}`
    : '加载模型配置中…';

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <div
        className="rv-command-palette rv-transfer-modal"
        role="dialog"
        aria-modal="true"
        aria-label="AI SQL 助手"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rv-palette-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <IconSparkles size={14} className="ok" />
            <strong className="rv-truncate">AI SQL 助手 · {connName}</strong>
            <span className="rv-badge mono">{activeModelLabel}</span>
          </span>
          <div className="rv-grid-toolbar-group">
            {onOpenAiSettings && (
              <button
                type="button"
                className="btn"
                style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                onClick={() => {
                  onClose();
                  onOpenAiSettings();
                }}
              >
                <IconSettings size={12} />
                <span>模型配置</span>
              </button>
            )}
            <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭">
              <IconX size={14} />
            </button>
          </div>
        </div>

        <div className="rv-modal-body">
          <div className="rv-info-banner" style={{ borderRadius: 6 }}>
            <IconLock size={13} />
            <span>
              <strong>Schema-Only 严格隐私边界：</strong>
              仅向模型发送表/列/主键/外键结构（0 行业务数据），且全部输出强制经 Rust SQL Guard 二次校验，绝不自动执行。
            </span>
          </div>

          {isDisconnected && (
            <div className="rv-warn-banner" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <IconAlertTriangle size={14} />
                <span>当前连接「{connName}」尚未打开（0 张表结构），打开连接后即可读取 Schema 并生成 SQL。</span>
              </span>
              {onConnectConnection && (
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ height: 26, padding: '0 10px', fontSize: 11.5, flexShrink: 0 }}
                  onClick={onConnectConnection}
                >
                  <IconPlug size={12} />
                  <span>立即打开连接</span>
                </button>
              )}
            </div>
          )}

          {config && !config.enabled && (
            <div className="rv-warn-banner">
              <IconAlertTriangle size={14} />
              <span>AI 助手当前处于禁用状态，请点击右上角「模型配置」启用。</span>
            </div>
          )}

          <form style={{ display: 'flex', flexDirection: 'column', gap: 10 }} onSubmit={(e) => void handleGenerate(e)}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                用自然语言描述查询意图（已选 {selectedTables.length} / {availableTables.length} 张表结构）
              </span>
              {availableTables.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => setShowTablePicker((v) => !v)}
                >
                  {showTablePicker ? '收起表范围' : '选择参与表范围'}
                </button>
              )}
            </div>

            {showTablePicker && availableTables.length > 0 && (
              <div className="rv-ai-table-picker">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span className="rv-muted" style={{ fontSize: 11 }}>
                    勾选少量核心表可显著提升生成准确度并降低 Token 消耗
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="rv-preset-pill"
                      onClick={() => setSelectedTables(availableTables)}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      className="rv-preset-pill"
                      onClick={() => setSelectedTables([])}
                    >
                      清空
                    </button>
                  </div>
                </div>
                <div className="rv-ai-model-chips">
                  {availableTables.map((tbl) => {
                    const checked = selectedTables.includes(tbl);
                    return (
                      <button
                        key={tbl}
                        type="button"
                        className={`rv-preset-pill mono ${checked ? 'is-selected' : ''}`}
                        onClick={() => toggleTable(tbl)}
                      >
                        {checked ? '✓ ' : ''}
                        {tbl}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <textarea
              className="rv-sql-editor"
              style={{ height: 84, resize: 'vertical' }}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="例如：统计每个用户的订单总金额并按金额倒序取前 20 / 帮我修复这条报错 SQL..."
              autoFocus
            />

            <div className="rv-grid-toolbar-group" style={{ justifyContent: 'space-between' }}>
              <div className="rv-grid-toolbar-group">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setQuestion('统计总行数与主键范围')}
                >
                  统计行数
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setQuestion('按主键倒序查看最新 100 条')}
                >
                  最新 100 条
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setQuestion('查看 EXPLAIN 执行计划')}
                >
                  执行计划
                </button>
              </div>

              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || !question.trim() || (config !== null && !config.enabled) || isDisconnected}
              >
                <IconZap size={12} />
                <span>{busy ? '模型生成中…' : '生成并校验 SQL'}</span>
              </button>
            </div>

            {error && (
              <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>
                <IconAlertTriangle size={14} />
                <span>{error}</span>
              </div>
            )}

            {result && (
              <div className="rv-ddl-block" style={{ gap: 8 }}>
                <div className="rv-history-meta mono" style={{ justifyContent: 'space-between' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span
                      className={`rv-status-pill ${
                        result.guardVerdict === 'readOnlySafe'
                          ? 'rv-status-completed'
                          : result.guardVerdict === 'writeRequiresUnlock'
                            ? 'rv-status-cancelled'
                            : 'rv-status-failed'
                      }`}
                    >
                      {result.guardVerdict === 'readOnlySafe'
                        ? 'SQL GUARD: READ-ONLY SAFE'
                        : result.guardVerdict === 'writeRequiresUnlock'
                          ? 'WRITE · 需解锁'
                          : 'GUARD BLOCKED'}
                    </span>
                    <span>
                      {result.promptAudit.includedTables.length} 表 / {result.promptAudit.totalColumns} 列 · 0 行数据
                    </span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ height: 22, fontSize: 11 }}
                    onClick={() => setShowPromptAudit((s) => !s)}
                  >
                    {showPromptAudit ? '隐藏上下文审计' : '审查发送上下文'}
                  </button>
                </div>

                <div className="rv-muted">{result.explanation}</div>

                {result.guardWarnings.map((w, i) => (
                  <div key={i} className="rv-warn-banner mono">
                    <IconAlertTriangle size={13} />
                    <span>{w}</span>
                  </div>
                ))}

                <pre className="rv-inspector-value mono">{result.generatedSql}</pre>

                {showPromptAudit && (
                  <div className="rv-field">
                    <span className="mono">
                      Prompt 审计（Endpoint: {result.promptAudit.endpointHost}
                      {result.promptAudit.redactedUserInput ? ' · 已自动脱敏输入敏感词' : ''}）
                    </span>
                    <pre className="rv-inspector-value mono" style={{ maxHeight: 120 }}>
                      {result.promptAudit.promptPreview}
                    </pre>
                  </div>
                )}

                <div className="rv-modal-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(result.generatedSql)
                        .then(() => toast.success('已复制生成的 SQL'));
                    }}
                  >
                    <IconCopy size={12} />
                    <span>复制 SQL</span>
                  </button>
                  {canInsertIntoActiveEditor && onInsertIntoActiveEditor && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => {
                        onInsertIntoActiveEditor(result.generatedSql);
                        onClose();
                      }}
                    >
                      <IconCheck size={12} />
                      <span>插入当前编辑器</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={canInsertIntoActiveEditor ? 'btn' : 'btn btn-primary'}
                    onClick={() => {
                      onInsertSql(result.generatedSql);
                      onClose();
                    }}
                  >
                    <IconTerminal size={12} />
                    <span>新建 SQL 标签页</span>
                  </button>
                </div>
              </div>
            )}
          </form>
        </div>
      </div>
    </div>
  );
};
