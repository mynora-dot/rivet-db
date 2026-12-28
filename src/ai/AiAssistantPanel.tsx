import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconAlertTriangle,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDatabase,
  IconLock,
  IconPlug,
  IconSearch,
  IconSettings,
  IconShield,
  IconSparkles,
  IconTerminal,
  IconTrash,
  IconX,
  IconZap,
} from '../components/Icons';
import { NvMiniTable } from '../components/NavicatIcons';
import { toast } from '../components/Toast';
import {
  formatIpcError,
  generateAiSql,
  getAiConfig,
  selectAiProfile,
  type AiConfigViewDto,
} from '../ipc/query_v1';
import type { ConnectionState } from '../store/connection';
import {
  buildContextualSuggestions,
  buildMultiTurnQuestion,
  tokenizeSqlForDisplay,
  type AiChatTurn,
  type AiQuickSuggestion,
} from './chatUtils';

export interface AiAssistantPanelProps {
  connId: string;
  connName: string;
  connectionState?: ConnectionState;
  generation: number;
  availableTables: string[];
  focusedTableName?: string | null;
  activeSqlText?: string;
  activeSqlError?: string | null;
  canInsertIntoActiveEditor?: boolean;
  /** Incrementing nonce + prompt text injected externally (e.g. from SQL error Fix button) */
  externalPromptRequest?: { id: number; prompt: string; attachSql?: boolean; attachError?: boolean } | null;
  turns: AiChatTurn[];
  onChangeTurns: (updater: (prev: AiChatTurn[]) => AiChatTurn[]) => void;
  onConnectConnection?: () => void;
  onOpenAiSettings?: () => void;
  onInsertIntoActiveEditor?: (sql: string) => void;
  onInsertSqlNewTab: (sql: string) => void;
}

const isTauriRuntime =
  typeof window !== 'undefined' &&
  '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

function providerShortLabel(provider: AiConfigViewDto['provider']): string {
  if (provider === 'openAiCompatible') return 'OpenAI';
  if (provider === 'ollama') return 'Ollama';
  return '离线引擎';
}

const FOLLOW_UP_CHIPS = [
  { label: '加 LIMIT 50', prompt: '在上一条 SQL 基础上限制最多返回 50 条记录' },
  { label: '转 EXPLAIN', prompt: '基于上一条 SQL 生成 EXPLAIN 执行计划分析语句' },
  { label: '优化写法', prompt: '进一步优化上一条 SQL 的可读性与索引利用效率' },
];

export const AiAssistantPanel: React.FC<AiAssistantPanelProps> = ({
  connId,
  connName,
  connectionState = 'ready',
  generation,
  availableTables,
  focusedTableName,
  activeSqlText = '',
  activeSqlError = null,
  canInsertIntoActiveEditor = false,
  externalPromptRequest,
  turns,
  onChangeTurns,
  onConnectConnection,
  onOpenAiSettings,
  onInsertIntoActiveEditor,
  onInsertSqlNewTab,
}) => {
  const [config, setConfig] = useState<AiConfigViewDto | null>(null);
  const [switchingProfile, setSwitchingProfile] = useState(false);
  const [input, setInput] = useState('');
  const [selectedTables, setSelectedTables] = useState<string[]>(availableTables);
  const [tableScopeAll, setTableScopeAll] = useState(true);
  const [tablePickerOpen, setTablePickerOpen] = useState(false);
  const [tableFilter, setTableFilter] = useState('');
  const [attachCurrentSql, setAttachCurrentSql] = useState(false);
  const [attachLastError, setAttachLastError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const [openAuditIds, setOpenAuditIds] = useState<Record<string, boolean>>({});

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastExternalReqIdRef = useRef<number>(0);

  const hasActiveSql = Boolean(canInsertIntoActiveEditor && activeSqlText.trim());
  const hasActiveError = Boolean(canInsertIntoActiveEditor && activeSqlError?.trim());
  const isDisconnected = isTauriRuntime && connectionState !== 'ready';

  // Reset table scope when connection or table list changes
  useEffect(() => {
    setTableScopeAll(true);
    setSelectedTables(availableTables);
    setTablePickerOpen(false);
    setTableFilter('');
  }, [connId, availableTables]);

  // Clear attach flags if SQL editor is no longer active
  useEffect(() => {
    if (!hasActiveSql) setAttachCurrentSql(false);
  }, [hasActiveSql]);

  useEffect(() => {
    if (!hasActiveError) setAttachLastError(false);
  }, [hasActiveError]);

  // Load AI config & listen for settings updates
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

  // Handle externally injected prompts (e.g., "AI 修复报错" or "AI 助手")
  useEffect(() => {
    if (!externalPromptRequest || externalPromptRequest.id === lastExternalReqIdRef.current) {
      return;
    }
    lastExternalReqIdRef.current = externalPromptRequest.id;
    if (externalPromptRequest.prompt) {
      setInput(externalPromptRequest.prompt);
    }
    if (externalPromptRequest.attachSql && hasActiveSql) {
      setAttachCurrentSql(true);
    }
    if (externalPromptRequest.attachError && hasActiveError) {
      setAttachLastError(true);
    }
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  }, [externalPromptRequest, hasActiveError, hasActiveSql]);

  // Auto-scroll stream to latest message
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [turns.length, busy]);

  // Auto-grow textarea height smoothly (up to 116px)
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 52), 116)}px`;
  }, [input]);

  const effectiveSelectedTables = useMemo(
    () => (tableScopeAll ? availableTables : selectedTables),
    [availableTables, selectedTables, tableScopeAll],
  );

  const filteredTables = useMemo(() => {
    const q = tableFilter.trim().toLowerCase();
    if (!q) return availableTables;
    return availableTables.filter((t) => t.toLowerCase().includes(q));
  }, [availableTables, tableFilter]);

  const suggestions = useMemo(
    () =>
      buildContextualSuggestions({
        focusedTable: focusedTableName,
        activeSql: hasActiveSql ? activeSqlText : null,
        lastError: hasActiveError ? activeSqlError : null,
      }),
    [activeSqlError, activeSqlText, focusedTableName, hasActiveError, hasActiveSql],
  );

  const toggleTable = (tbl: string) => {
    if (tableScopeAll) {
      setTableScopeAll(false);
      setSelectedTables(availableTables.filter((t) => t !== tbl));
      return;
    }
    setSelectedTables((prev) => {
      const next = prev.includes(tbl) ? prev.filter((t) => t !== tbl) : [...prev, tbl];
      if (availableTables.length > 0 && next.length === availableTables.length) {
        setTableScopeAll(true);
        return availableTables;
      }
      return next;
    });
  };

  const handleSelectProfile = async (profileId: string) => {
    if (!isTauriRuntime || switchingProfile) return;
    setSwitchingProfile(true);
    try {
      const nextCfg = await selectAiProfile(profileId);
      setConfig(nextCfg);
      window.dispatchEvent(new CustomEvent('rivet:ai-config-changed', { detail: nextCfg }));
      toast.info(`已切换模型：${nextCfg.model || providerShortLabel(nextCfg.provider)}`);
    } catch (err) {
      toast.error(`切换模型失败: ${formatIpcError(err)}`);
    } finally {
      setSwitchingProfile(false);
    }
  };

  const submitPrompt = useCallback(
    async (
      rawPrompt: string,
      opts?: { forceAttachSql?: boolean; forceAttachError?: boolean },
    ) => {
      const trimmed = rawPrompt.trim();
      if (!trimmed || busy) return;
      if (isDisconnected) {
        toast.warn('当前数据库连接尚未打开，请先打开连接加载表结构');
        return;
      }
      if (config && !config.enabled) {
        toast.warn('AI 助手当前已禁用，请在模型配置中启用');
        return;
      }

      const useSql = (opts?.forceAttachSql ?? attachCurrentSql) && hasActiveSql;
      const useErr = (opts?.forceAttachError ?? attachLastError) && hasActiveError;
      const chosenTables =
        effectiveSelectedTables.length > 0 ? effectiveSelectedTables : availableTables;

      const composedQuestion = buildMultiTurnQuestion({
        currentInput: trimmed,
        priorTurns: turns,
        attachedSql: useSql ? activeSqlText : null,
        attachedError: useErr ? activeSqlError : null,
      });

      const turnId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const pendingTurn: AiChatTurn = {
        id: turnId,
        createdAt: Date.now(),
        userPrompt: trimmed,
        tableCount: chosenTables.length,
        totalTableCount: availableTables.length,
        attachedSql: useSql,
        attachedError: useErr,
        status: 'loading',
      };

      onChangeTurns((prev) => [...prev, pendingTurn]);
      setInput('');
      setTablePickerOpen(false);
      setBusy(true);

      try {
        const res = await generateAiSql({
          connId,
          generation,
          question: composedQuestion,
          selectedTables: chosenTables,
        });
        onChangeTurns((prev) =>
          prev.map((t) => (t.id === turnId ? { ...t, status: 'done', response: res } : t)),
        );
        if (res.guardVerdict === 'dangerousBlocked') {
          toast.error('Rust SQL Guard 拦截了高危 AI 输出，禁止直接运行');
        } else if (res.guardVerdict === 'writeRequiresUnlock') {
          toast.warn('AI 生成了写语句，请人工核对后再决定是否运行');
        }
      } catch (err) {
        const msg = formatIpcError(err);
        onChangeTurns((prev) =>
          prev.map((t) => (t.id === turnId ? { ...t, status: 'error', error: msg } : t)),
        );
        toast.error(`AI 生成失败: ${msg}`);
      } finally {
        setBusy(false);
      }
    },
    [
      activeSqlError,
      activeSqlText,
      attachCurrentSql,
      attachLastError,
      availableTables,
      busy,
      config,
      connId,
      effectiveSelectedTables,
      generation,
      hasActiveError,
      hasActiveSql,
      isDisconnected,
      onChangeTurns,
      turns,
    ],
  );

  const handleQuickSuggestion = (item: AiQuickSuggestion) => {
    void submitPrompt(item.prompt, {
      forceAttachSql: item.attachSql,
      forceAttachError: item.attachError,
    });
  };

  const handleCopySql = (turnId: string, sql: string) => {
    void navigator.clipboard?.writeText(sql).then(() => {
      setCopiedTurnId(turnId);
      toast.success('已复制 SQL');
      window.setTimeout(() => {
        setCopiedTurnId((cur) => (cur === turnId ? null : cur));
      }, 1600);
    });
  };

  const tableScopeLabel = useMemo(() => {
    if (availableTables.length === 0) return '0 张表';
    if (tableScopeAll || effectiveSelectedTables.length === availableTables.length) {
      return `全部 ${availableTables.length} 张表`;
    }
    if (effectiveSelectedTables.length === 0) {
      return '未选表';
    }
    if (effectiveSelectedTables.length === 1) {
      return effectiveSelectedTables[0]!;
    }
    return `${effectiveSelectedTables[0]} +${effectiveSelectedTables.length - 1}`;
  }, [availableTables.length, effectiveSelectedTables, tableScopeAll]);

  const canSend =
    Boolean(input.trim()) &&
    !busy &&
    !isDisconnected &&
    !(config !== null && !config.enabled);

  const latestTurn = turns[turns.length - 1];

  return (
    <div className="rv-ai-dock" aria-label="AI SQL 多轮助手">
      {/* Compact Sub-Header: Model Profile Selector + Clear + Settings */}
      <div className="rv-ai-dock-subbar">
        <div className="rv-ai-model-wrap">
          <IconSparkles size={13} className="rv-ai-sparkle-icon" />
          {config && config.profiles && config.profiles.length > 0 ? (
            <select
              className="rv-ai-model-select mono"
              aria-label="切换 AI 模型配置"
              value={config.activeProfileId}
              disabled={switchingProfile || busy}
              onChange={(e) => void handleSelectProfile(e.target.value)}
            >
              {config.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name || p.model || providerShortLabel(p.provider)}
                  {p.model && p.name && p.name !== p.model ? ` (${p.model})` : ''}
                </option>
              ))}
            </select>
          ) : (
            <span className="rv-ai-model-static mono rv-truncate">
              {config
                ? `${config.provider === 'localOffline' ? '离线 Schema 引擎' : config.model} · ${providerShortLabel(config.provider)}`
                : isTauriRuntime
                  ? '加载模型中…'
                  : 'Schema-Only 预览'}
            </span>
          )}
        </div>

        <div className="rv-ai-dock-tools">
          <button
            type="button"
            className="rv-icon-btn-xs"
            disabled={turns.length === 0 || busy}
            onClick={() => {
              onChangeTurns(() => []);
              setOpenAuditIds({});
            }}
            title="新建对话（清空当前会话）"
            aria-label="新建对话"
          >
            <IconTrash size={12} />
          </button>
          {onOpenAiSettings && (
            <button
              type="button"
              className="rv-icon-btn-xs"
              onClick={onOpenAiSettings}
              title="模型与密钥配置"
              aria-label="模型配置"
            >
              <IconSettings size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Inline Connection / Disabled Banners (Non-blocking) */}
      {isDisconnected && (
        <div className="rv-ai-notice is-warn">
          <div className="rv-ai-notice-row">
            <IconAlertTriangle size={13} />
            <span>连接「{connName}」未打开，打开后即可读取 Schema 生成 SQL。</span>
          </div>
          {onConnectConnection && (
            <button
              type="button"
              className="btn btn-primary rv-ai-mini-btn"
              onClick={onConnectConnection}
            >
              <IconPlug size={11} />
              <span>打开连接</span>
            </button>
          )}
        </div>
      )}

      {config && !config.enabled && (
        <div className="rv-ai-notice is-warn">
          <div className="rv-ai-notice-row">
            <IconAlertTriangle size={13} />
            <span>AI 助手已禁用，请先在模型配置中启用。</span>
          </div>
          {onOpenAiSettings && (
            <button type="button" className="btn rv-ai-mini-btn" onClick={onOpenAiSettings}>
              去配置
            </button>
          )}
        </div>
      )}

      {/* Scrollable Multi-Turn Conversation Stream */}
      <div className="rv-ai-stream" ref={scrollRef}>
        {turns.length === 0 ? (
          <div className="rv-ai-empty">
            <div className="rv-ai-empty-head">
              <span className="rv-ai-empty-badge">
                <IconSparkles size={16} />
              </span>
              <div className="rv-ai-empty-title">AI SQL 助手</div>
              <div className="rv-ai-empty-sub">
                围绕 <strong className="mono">{connName}</strong>（{availableTables.length} 张表）进行多轮查询生成、优化与排错
              </div>
            </div>

            <div className="rv-ai-starter-list">
              {suggestions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`rv-ai-starter-card ${item.tone === 'warn' ? 'is-warn' : ''}`}
                  disabled={busy || isDisconnected || (config !== null && !config.enabled)}
                  onClick={() => handleQuickSuggestion(item)}
                >
                  <span className="rv-ai-starter-title">{item.label}</span>
                  <span className="rv-ai-starter-desc">{item.desc}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="rv-ai-turns">
            {turns.map((turn, index) => {
              const isLatest = index === turns.length - 1;
              const auditOpen = Boolean(openAuditIds[turn.id]);
              return (
                <div key={turn.id} className="rv-ai-turn-group">
                  {/* User Turn Bubble */}
                  <div className="rv-ai-user-msg">
                    <div className="rv-ai-user-text">{turn.userPrompt}</div>
                    <div className="rv-ai-user-meta mono">
                      <span>@{turn.tableCount} 表</span>
                      {turn.attachedSql && <span className="rv-ai-meta-tag">含当前 SQL</span>}
                      {turn.attachedError && <span className="rv-ai-meta-tag is-err">含报错</span>}
                    </div>
                  </div>

                  {/* Assistant Reply */}
                  {turn.status === 'loading' && (
                    <div className="rv-ai-assistant-msg is-loading">
                      <span className="rv-ai-pulse-dot" />
                      <span>正在结合 {turn.tableCount} 张表结构推理并经 SQL Guard 校验…</span>
                    </div>
                  )}

                  {turn.status === 'error' && (
                    <div className="rv-ai-assistant-msg is-error">
                      <div className="rv-ai-error-head">
                        <IconAlertTriangle size={13} />
                        <strong>生成失败</strong>
                      </div>
                      <div className="rv-ai-error-body mono">{turn.error}</div>
                    </div>
                  )}

                  {turn.status === 'done' && turn.response && (
                    <div className="rv-ai-assistant-msg">
                      {turn.response.explanation && (
                        <div className="rv-ai-explain">{turn.response.explanation}</div>
                      )}

                      {turn.response.guardWarnings.length > 0 && (
                        <div className="rv-ai-warnings">
                          {turn.response.guardWarnings.map((w, i) => (
                            <div key={i} className="rv-ai-warning-item">
                              <IconAlertTriangle size={12} />
                              <span>{w}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Crisp Syntax-Highlighted SQL Card */}
                      <div className="rv-ai-sql-card">
                        <div className="rv-ai-sql-card-bar">
                          <span
                            className={`rv-ai-guard-pill ${
                              turn.response.guardVerdict === 'readOnlySafe'
                                ? 'is-safe'
                                : turn.response.guardVerdict === 'writeRequiresUnlock'
                                  ? 'is-warn'
                                  : 'is-blocked'
                            }`}
                          >
                            <IconShield size={11} />
                            <span>
                              {turn.response.guardVerdict === 'readOnlySafe'
                                ? '只读安全'
                                : turn.response.guardVerdict === 'writeRequiresUnlock'
                                  ? '写操作 · 需解锁'
                                  : 'Guard 已拦截'}
                            </span>
                          </span>

                          <div className="rv-ai-sql-card-actions">
                            <button
                              type="button"
                              className="rv-ai-card-btn"
                              onClick={() => handleCopySql(turn.id, turn.response!.generatedSql)}
                              title="复制 SQL"
                            >
                              {copiedTurnId === turn.id ? (
                                <IconCheck size={11} />
                              ) : (
                                <IconCopy size={11} />
                              )}
                              <span>{copiedTurnId === turn.id ? '已复制' : '复制'}</span>
                            </button>
                            {canInsertIntoActiveEditor && onInsertIntoActiveEditor && (
                              <button
                                type="button"
                                className="rv-ai-card-btn is-primary"
                                onClick={() =>
                                  onInsertIntoActiveEditor(turn.response!.generatedSql)
                                }
                                title="插入到当前 SQL 编辑器"
                              >
                                <IconCheck size={11} />
                                <span>插入</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className={`rv-ai-card-btn ${!canInsertIntoActiveEditor ? 'is-primary' : ''}`}
                              onClick={() => onInsertSqlNewTab(turn.response!.generatedSql)}
                              title="在新建 SQL 标签页中打开"
                            >
                              <IconTerminal size={11} />
                              <span>新标签</span>
                            </button>
                          </div>
                        </div>

                        <pre className="rv-ai-sql-pre mono">
                          <code>
                            {tokenizeSqlForDisplay(turn.response.generatedSql).map((tok, ti) =>
                              tok.kind === 'plain' ? (
                                <React.Fragment key={ti}>{tok.text}</React.Fragment>
                              ) : (
                                <span key={ti} className={`rv-ai-tok-${tok.kind}`}>
                                  {tok.text}
                                </span>
                              ),
                            )}
                          </code>
                        </pre>

                        <div className="rv-ai-sql-card-foot mono">
                          <span>
                            {turn.response.promptAudit.includedTables.length} 表 /{' '}
                            {turn.response.promptAudit.totalColumns} 列 · 0 行数据
                          </span>
                          <button
                            type="button"
                            className="rv-ai-audit-toggle"
                            onClick={() =>
                              setOpenAuditIds((prev) => ({
                                ...prev,
                                [turn.id]: !prev[turn.id],
                              }))
                            }
                          >
                            {auditOpen ? '收起审计' : '上下文审计'}
                          </button>
                        </div>

                        {auditOpen && (
                          <div className="rv-ai-audit-box mono">
                            <div className="rv-ai-audit-meta">
                              Endpoint: {turn.response.promptAudit.endpointHost}
                              {turn.response.promptAudit.redactedUserInput
                                ? ' · 已自动脱敏输入'
                                : ''}
                            </div>
                            <pre className="rv-ai-audit-pre">
                              {turn.response.promptAudit.promptPreview}
                            </pre>
                          </div>
                        )}
                      </div>

                      {/* Follow-up refinement pills under the latest reply */}
                      {isLatest && !busy && (
                        <div className="rv-ai-followups">
                          {FOLLOW_UP_CHIPS.map((chip) => (
                            <button
                              key={chip.label}
                              type="button"
                              className="rv-ai-followup-pill"
                              onClick={() => void submitPrompt(chip.prompt)}
                            >
                              <IconZap size={10} />
                              <span>{chip.label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Docked Composer */}
      <div className="rv-ai-composer-dock">
        {/* Compact Table Picker Popover Panel (Inline above composer) */}
        {tablePickerOpen && availableTables.length > 0 && (
          <div className="rv-ai-table-popover" role="region" aria-label="选择参与推理的数据表">
            <div className="rv-ai-table-pop-head">
              <span>
                参与表结构 ({effectiveSelectedTables.length}/{availableTables.length})
              </span>
              <div className="rv-ai-table-pop-actions">
                <button
                  type="button"
                  className="rv-nv-link-btn"
                  onClick={() => {
                    setTableScopeAll(true);
                    setSelectedTables(availableTables);
                  }}
                >
                  全选
                </button>
                <button
                  type="button"
                  className="rv-nv-link-btn"
                  onClick={() => {
                    setTableScopeAll(false);
                    setSelectedTables([]);
                  }}
                >
                  清空
                </button>
                <button
                  type="button"
                  className="rv-icon-btn-xs"
                  onClick={() => setTablePickerOpen(false)}
                  aria-label="收起表选择"
                >
                  <IconX size={11} />
                </button>
              </div>
            </div>
            <div className="rv-ai-table-pop-search">
              <IconSearch size={11} />
              <input
                type="text"
                placeholder="筛选表名..."
                value={tableFilter}
                onChange={(e) => setTableFilter(e.target.value)}
              />
            </div>
            <div className="rv-ai-table-pop-list">
              {filteredTables.length === 0 ? (
                <div className="rv-muted" style={{ padding: '10px 6px', fontSize: 11, textAlign: 'center' }}>
                  无匹配数据表
                </div>
              ) : (
                filteredTables.map((tbl) => {
                  const checked = tableScopeAll || selectedTables.includes(tbl);
                  return (
                    <label
                      key={tbl}
                      className={`rv-ai-table-pop-row ${checked ? 'is-checked' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleTable(tbl)}
                      />
                      <NvMiniTable size={13} />
                      <span className="mono rv-truncate" title={tbl}>
                        {tbl}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Context Chips Row */}
        <div className="rv-ai-ctx-row">
          <button
            type="button"
            className={`rv-ai-ctx-chip ${tablePickerOpen ? 'is-open' : ''}`}
            disabled={availableTables.length === 0}
            onClick={() => setTablePickerOpen((v) => !v)}
            title="点击指定参与推理的表结构（仅发送 DDL，0 业务数据）"
          >
            <IconDatabase size={11} />
            <span className="mono rv-truncate" style={{ maxWidth: 132 }}>
              {tableScopeLabel}
            </span>
            <IconChevronDown size={11} />
          </button>

          {hasActiveSql && (
            <button
              type="button"
              className={`rv-ai-ctx-chip ${attachCurrentSql ? 'is-active' : ''}`}
              onClick={() => setAttachCurrentSql((v) => !v)}
              title="将当前 SQL 编辑器中的语句作为上下文一并发送"
            >
              {attachCurrentSql && <IconCheck size={10} />}
              <span>当前 SQL</span>
            </button>
          )}

          {hasActiveError && (
            <button
              type="button"
              className={`rv-ai-ctx-chip is-err ${attachLastError ? 'is-active' : ''}`}
              onClick={() => setAttachLastError((v) => !v)}
              title="将最近一次 SQL 执行报错作为上下文发送以协助修复"
            >
              {attachLastError && <IconCheck size={10} />}
              <span>上次报错</span>
            </button>
          )}
        </div>

        {/* Single-Border Integrated Input Box */}
        <div className="rv-ai-input-box">
          <textarea
            ref={textareaRef}
            className="rv-ai-textarea"
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void submitPrompt(input);
              }
            }}
            placeholder={
              latestTurn
                ? '继续追问修改上一条 SQL… (⌘↵ 发送)'
                : '描述查询需求，如：按用户汇总订单金额 Top 20… (⌘↵ 发送)'
            }
          />

          <div className="rv-ai-input-foot">
            <span
              className="rv-ai-privacy-badge"
              title="Schema-Only 严格隐私边界：仅向模型发送表/列/主外键结构（0 行业务数据），全部输出经 Rust SQL Guard 二次校验，绝不自动执行。"
            >
              <IconLock size={11} />
              <span>Schema-Only · 0 数据</span>
            </span>

            <button
              type="button"
              className="btn btn-primary rv-ai-send-btn"
              disabled={!canSend}
              onClick={() => void submitPrompt(input)}
              title="发送并经 Rust SQL Guard 校验 (⌘↵)"
            >
              <IconArrowUp size={12} />
              <span>{busy ? '生成中…' : turns.length > 0 ? '追问' : '生成 SQL'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
