import React, { useEffect, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconLock,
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
  saveAiConfig,
  type AiConfigViewDto,
  type AiGenerateSqlResponseDto,
  type AiProviderDto,
} from '../ipc/query_v1';

export interface AiAssistantModalProps {
  connId: string;
  connName: string;
  generation: number;
  availableTables: string[];
  onInsertSql: (sql: string) => void;
  onClose: () => void;
}

export const AiAssistantModal: React.FC<AiAssistantModalProps> = ({
  connId,
  connName,
  generation,
  availableTables,
  onInsertSql,
  onClose,
}) => {
  const [tab, setTab] = useState<'generate' | 'settings'>('generate');
  const [config, setConfig] = useState<AiConfigViewDto>({
    enabled: true,
    provider: 'localOffline',
    endpointUrl: 'http://127.0.0.1:11434',
    model: 'qwen2.5-coder:7b',
    schemaOnly: true,
    hasApiKey: false,
    credentialRef: null,
  });
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [question, setQuestion] = useState('');
  const [showPromptAudit, setShowPromptAudit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AiGenerateSqlResponseDto | null>(null);

  useEffect(() => {
    void getAiConfig()
      .then(setConfig)
      .catch(() => {});
  }, []);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const saved = await saveAiConfig({
        enabled: config.enabled,
        provider: config.provider,
        endpointUrl: config.endpointUrl,
        model: config.model,
        apiKey: apiKeyDraft.trim() ? apiKeyDraft.trim() : null,
        clearApiKey: false,
      });
      setConfig(saved);
      setApiKeyDraft('');
      toast.success('AI 配置已保存（密钥仅托管于 OS Keyring，绝不落盘 localStorage）');
    } catch (err) {
      const msg = formatIpcError(err);
      setError(msg);
      toast.error(`保存 AI 配置失败: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleClearKey = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await saveAiConfig({
        enabled: config.enabled,
        provider: config.provider,
        endpointUrl: config.endpointUrl,
        model: config.model,
        apiKey: null,
        clearApiKey: true,
      });
      setConfig(saved);
      setApiKeyDraft('');
      toast.info('已从 OS Keyring 清除 AI API Key');
    } catch (err) {
      setError(formatIpcError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!question.trim() || busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await generateAiSql({
        connId,
        generation,
        question: question.trim(),
        selectedTables: availableTables,
      });
      setResult(res);
      if (res.guardVerdict === 'dangerousBlocked') {
        toast.error('Rust SQL Guard 拦截了高危 AI 输出，禁止直接运行');
      } else if (res.guardVerdict === 'writeRequiresUnlock') {
        toast.warn('AI 生成了写语句，请人工核对后再决定是否运行');
      } else {
        toast.success('已通过 Schema-Only 生成只读 SQL 并通过 Rust SQL Guard 校验');
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setError(msg);
      toast.error(`AI 生成失败: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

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
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <IconSparkles size={14} className="ok" />
            <span>AI SQL 助手 · {connName}</span>
          </span>
          <div className="rv-grid-toolbar-group">
            <div className="rv-segmented">
              <button
                type="button"
                className={`rv-seg-btn ${tab === 'generate' ? 'is-active' : ''}`}
                onClick={() => setTab('generate')}
              >
                生成 SQL
              </button>
              <button
                type="button"
                className={`rv-seg-btn ${tab === 'settings' ? 'is-active' : ''}`}
                onClick={() => setTab('settings')}
              >
                模型与 Keyring 设置
              </button>
            </div>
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

          {tab === 'generate' ? (
            <form style={{ display: 'flex', flexDirection: 'column', gap: 10 }} onSubmit={(e) => void handleGenerate(e)}>
              <label className="rv-field">
                <span>用自然语言描述查询意图（当前模式：{config.provider} · {availableTables.length} 张表结构）</span>
                <textarea
                  className="rv-sql-editor"
                  style={{ height: 74, resize: 'vertical' }}
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  placeholder="例如：统计每张表总行数与主键范围 / 关联查询订单与用户最新 100 条 / 生成执行计划..."
                  autoFocus
                />
              </label>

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
                  disabled={busy || !question.trim() || !config.enabled}
                >
                  <IconZap size={12} />
                  <span>{busy ? '生成中...' : '生成并校验 SQL'}</span>
                </button>
              </div>

              {error && (
                <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>
                  {error}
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
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={result.guardVerdict === 'dangerousBlocked'}
                      onClick={() => {
                        onInsertSql(result.generatedSql);
                        onClose();
                      }}
                    >
                      <IconTerminal size={12} />
                      <span>载入 SQL 控制台（不自动运行）</span>
                    </button>
                  </div>
                </div>
              )}
            </form>
          ) : (
            <form style={{ display: 'flex', flexDirection: 'column', gap: 11 }} onSubmit={(e) => void handleSaveSettings(e)}>
              <label className="rv-inline-label">
                <input
                  type="checkbox"
                  checked={config.enabled}
                  onChange={(e) => setConfig((c) => ({ ...c, enabled: e.target.checked }))}
                />
                <span>启用 AI SQL 助手（Schema-Only 模式强制开启）</span>
              </label>

              <div className="rv-field">
                <span>模型提供方</span>
                <div className="rv-segmented">
                  {(
                    [
                      ['localOffline', '离线 Schema 引擎'],
                      ['ollama', '本地 Ollama (Loopback)'],
                      ['openAiCompatible', 'BYOK (HTTPS + Keyring)'],
                    ] as Array<[AiProviderDto, string]>
                  ).map(([prov, label]) => (
                    <button
                      key={prov}
                      type="button"
                      className={`rv-seg-btn ${config.provider === prov ? 'is-active' : ''}`}
                      style={{ flex: 1 }}
                      onClick={() =>
                        setConfig((c) => ({
                          ...c,
                          provider: prov,
                          endpointUrl:
                            prov === 'ollama'
                              ? 'http://127.0.0.1:11434'
                              : prov === 'openAiCompatible'
                                ? 'https://api.openai.com/v1/chat/completions'
                                : c.endpointUrl,
                        }))
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {config.provider !== 'localOffline' && (
                <div className="rv-form-row">
                  <label className="rv-field">
                    <span>
                      {config.provider === 'ollama'
                        ? '本地端点（仅限 127.0.0.1 / localhost）'
                        : '远程端点（强制 HTTPS）'}
                    </span>
                    <input
                      className="rv-input mono"
                      value={config.endpointUrl}
                      onChange={(e) => setConfig((c) => ({ ...c, endpointUrl: e.target.value }))}
                    />
                  </label>
                  <label className="rv-field">
                    <span>模型名称</span>
                    <input
                      className="rv-input mono"
                      value={config.model}
                      onChange={(e) => setConfig((c) => ({ ...c, model: e.target.value }))}
                    />
                  </label>
                </div>
              )}

              {config.provider === 'openAiCompatible' && (
                <div className="rv-field">
                  <span>
                    BYOK API Key（写入 OS Keyring：{config.credentialRef ?? '尚未配置'}）
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="rv-input mono"
                      style={{ flex: 1 }}
                      type="password"
                      placeholder={config.hasApiKey ? '已安全托管于 Keyring（留空则保持不变）' : '输入 API Key...'}
                      value={apiKeyDraft}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                    />
                    {config.hasApiKey && (
                      <button
                        type="button"
                        className="btn btn-danger-soft"
                        disabled={busy}
                        onClick={() => void handleClearKey()}
                      >
                        清除密钥
                      </button>
                    )}
                  </div>
                </div>
              )}

              {error && (
                <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>
                  {error}
                </div>
              )}

              <div className="rv-modal-actions">
                <button type="button" className="btn" onClick={onClose}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  <IconCheck size={12} />
                  <span>{busy ? '保存中...' : '保存配置'}</span>
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
