import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronRight,
  IconLock,
  IconPlus,
  IconRefresh,
  IconSave,
  IconShield,
  IconTrash,
  IconZap,
} from '../components/Icons';
import { toast } from '../components/Toast';
import {
  deleteAiProfile,
  formatIpcError,
  getAiConfig,
  listAiModels,
  saveAiConfig,
  selectAiProfile,
  testAiConnection,
  type AiConfigViewDto,
  type AiInlineCompletionModeDto,
  type AiProfileViewDto,
  type AiProviderDto,
  type AiTestConnectionResponseDto,
} from '../ipc/query_v1';
import { useWorkspaceStore } from '../store/workspace';

const isTauriRuntime =
  typeof window !== 'undefined' &&
  '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

interface ProviderPreset {
  id: string;
  label: string;
  name: string;
  provider: AiProviderDto;
  endpointUrl: string;
  model: string;
  allowInsecureTls?: boolean;
  allowPrivateHttp?: boolean;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    name: 'OpenAI',
    provider: 'openAiCompatible',
    endpointUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1-mini',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    name: 'DeepSeek',
    provider: 'openAiCompatible',
    endpointUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  {
    id: 'dashscope',
    label: '通义千问',
    name: '通义千问 DashScope',
    provider: 'openAiCompatible',
    endpointUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    name: 'OpenRouter',
    provider: 'openAiCompatible',
    endpointUrl: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-sonnet-4',
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    name: '本地 Ollama',
    provider: 'ollama',
    endpointUrl: 'http://127.0.0.1:11434',
    model: 'qwen2.5-coder:7b',
  },
  {
    id: 'selfhosted',
    label: '自建网关',
    name: '自建 OpenAI 网关',
    provider: 'openAiCompatible',
    endpointUrl: 'https://your-gateway/v1',
    model: 'qwen2.5-coder-32b',
    allowInsecureTls: false,
  },
  {
    id: 'offline',
    label: '离线引擎',
    name: '离线 Schema 引擎',
    provider: 'localOffline',
    endpointUrl: 'http://127.0.0.1:11434',
    model: 'offline-schema-synthesizer',
  },
];

const DEFAULT_AI_CONFIG: AiConfigViewDto = {
  enabled: true,
  provider: 'localOffline',
  endpointUrl: 'http://127.0.0.1:11434',
  model: 'qwen2.5-coder:7b',
  schemaOnly: true,
  hasApiKey: false,
  credentialRef: null,
  allowInsecureTls: false,
  allowPrivateHttp: false,
  timeoutSeconds: 30,
  temperature: 0.1,
  inlineCompletionMode: 'manual',
  activeProfileId: 'default',
  profiles: [
    {
      id: 'default',
      name: '离线 Schema 引擎',
      provider: 'localOffline',
      endpointUrl: 'http://127.0.0.1:11434',
      model: 'qwen2.5-coder:7b',
      allowInsecureTls: false,
      allowPrivateHttp: false,
      timeoutSeconds: 30,
      temperature: 0.1,
      hasApiKey: false,
      credentialRef: null,
    },
  ],
};

export function notifyAiConfigChanged(cfg: AiConfigViewDto): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('rivet:ai-config-changed', { detail: cfg }));
  }
}

export interface AiConfigPanelProps {
  onConfigSaved?: (cfg: AiConfigViewDto) => void;
}

export const AiConfigPanel: React.FC<AiConfigPanelProps> = ({ onConfigSaved }) => {
  const setWorkspaceAiEnabled = useWorkspaceStore((s) => s.setAiEnabled);

  const [config, setConfig] = useState<AiConfigViewDto>(DEFAULT_AI_CONFIG);
  const [editingProfileId, setEditingProfileId] = useState<string>('default');
  const [isCreatingNew, setIsCreatingNew] = useState(false);

  // Active editor form drafts
  const [profileName, setProfileName] = useState('离线 Schema 引擎');
  const [provider, setProvider] = useState<AiProviderDto>('localOffline');
  const [endpointUrl, setEndpointUrl] = useState('http://127.0.0.1:11434');
  const [model, setModel] = useState('qwen2.5-coder:7b');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [allowInsecureTls, setAllowInsecureTls] = useState(false);
  const [allowPrivateHttp, setAllowPrivateHttp] = useState(false);
  const [timeoutSeconds, setTimeoutSeconds] = useState(30);
  const [temperature, setTemperature] = useState(0.1);
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Remote models & probe state
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<AiTestConnectionResponseDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDraftFromProfile = useCallback((p: AiProfileViewDto) => {
    setEditingProfileId(p.id);
    setIsCreatingNew(false);
    setProfileName(p.name);
    setProvider(p.provider);
    setEndpointUrl(p.endpointUrl);
    setModel(p.model);
    setAllowInsecureTls(p.allowInsecureTls);
    setAllowPrivateHttp(p.allowPrivateHttp);
    setTimeoutSeconds(p.timeoutSeconds);
    setTemperature(p.temperature);
    setApiKeyDraft('');
    setTestResult(null);
    setError(null);
    if (p.allowInsecureTls || p.allowPrivateHttp) {
      setShowAdvanced(true);
    }
  }, []);

  const syncFromServer = useCallback(
    (saved: AiConfigViewDto) => {
      setConfig(saved);
      setWorkspaceAiEnabled(saved.enabled);
      notifyAiConfigChanged(saved);
      const active =
        saved.profiles.find((p) => p.id === saved.activeProfileId) ?? saved.profiles[0];
      if (active) {
        loadDraftFromProfile(active);
      }
      onConfigSaved?.(saved);
    },
    [loadDraftFromProfile, onConfigSaved, setWorkspaceAiEnabled],
  );

  useEffect(() => {
    if (!isTauriRuntime) return;
    void getAiConfig()
      .then((cfg) => {
        setConfig(cfg);
        setWorkspaceAiEnabled(cfg.enabled);
        const active = cfg.profiles.find((p) => p.id === cfg.activeProfileId) ?? cfg.profiles[0];
        if (active) loadDraftFromProfile(active);
      })
      .catch(() => {});
  }, [loadDraftFromProfile, setWorkspaceAiEnabled]);

  const currentProfileView = useMemo(
    () => (isCreatingNew ? null : config.profiles.find((p) => p.id === editingProfileId) ?? null),
    [config.profiles, editingProfileId, isCreatingNew],
  );

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return fetchedModels.slice(0, 60);
    return fetchedModels.filter((m) => m.toLowerCase().includes(q)).slice(0, 60);
  }, [fetchedModels, modelFilter]);

  const handleSelectProfile = async (profileId: string) => {
    if (!isTauriRuntime) {
      const target = config.profiles.find((p) => p.id === profileId);
      if (target) loadDraftFromProfile(target);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await selectAiProfile(profileId);
      syncFromServer(saved);
      toast.success(`已切换当前 AI 模型：${saved.model}`);
    } catch (err) {
      setError(formatIpcError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStartNewProfile = () => {
    setIsCreatingNew(true);
    setEditingProfileId('');
    setProfileName('新模型配置');
    setProvider('openAiCompatible');
    setEndpointUrl('https://api.openai.com/v1');
    setModel('gpt-4.1-mini');
    setAllowInsecureTls(false);
    setAllowPrivateHttp(false);
    setTimeoutSeconds(30);
    setTemperature(0.1);
    setApiKeyDraft('');
    setFetchedModels([]);
    setTestResult(null);
    setError(null);
  };

  const handleDeleteProfile = async (profileId: string) => {
    if (!isTauriRuntime) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await deleteAiProfile(profileId);
      syncFromServer(saved);
      toast.info('已删除模型配置并清理对应的 Keyring 密钥');
    } catch (err) {
      toast.error(formatIpcError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyPreset = (preset: ProviderPreset) => {
    setProfileName(preset.name);
    setProvider(preset.provider);
    setEndpointUrl(preset.endpointUrl);
    setModel(preset.model);
    if (preset.allowInsecureTls !== undefined) setAllowInsecureTls(preset.allowInsecureTls);
    if (preset.allowPrivateHttp !== undefined) setAllowPrivateHttp(preset.allowPrivateHttp);
    setTestResult(null);
    setFetchedModels([]);
    setError(null);
  };

  const handleSaveGlobalToggle = async (
    patch: { enabled?: boolean; inlineCompletionMode?: AiInlineCompletionModeDto },
  ) => {
    const nextEnabled = patch.enabled ?? config.enabled;
    const nextInline = patch.inlineCompletionMode ?? config.inlineCompletionMode;
    if (!isTauriRuntime) {
      const next = { ...config, enabled: nextEnabled, inlineCompletionMode: nextInline };
      setConfig(next);
      setWorkspaceAiEnabled(nextEnabled);
      notifyAiConfigChanged(next);
      return;
    }
    try {
      const saved = await saveAiConfig({
        enabled: nextEnabled,
        provider: config.provider,
        endpointUrl: config.endpointUrl,
        model: config.model,
        profileId: config.activeProfileId,
        inlineCompletionMode: nextInline,
      });
      syncFromServer(saved);
    } catch (err) {
      toast.error(formatIpcError(err));
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (!isTauriRuntime) {
        toast.success('浏览器预览模式已更新本地 AI 表单状态');
        setBusy(false);
        return;
      }
      const saved = await saveAiConfig({
        enabled: config.enabled,
        provider,
        endpointUrl: endpointUrl.trim(),
        model: model.trim(),
        apiKey: apiKeyDraft.trim() ? apiKeyDraft.trim() : null,
        clearApiKey: false,
        profileId: isCreatingNew ? '' : editingProfileId,
        profileName: profileName.trim() || undefined,
        allowInsecureTls,
        allowPrivateHttp,
        timeoutSeconds,
        temperature,
        inlineCompletionMode: config.inlineCompletionMode,
      });
      syncFromServer(saved);
      toast.success(`已保存并启用模型「${saved.model}」（密钥仅存 OS Keyring）`);
    } catch (err) {
      const msg = formatIpcError(err);
      setError(msg);
      toast.error(`保存 AI 配置失败: ${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleClearKey = async () => {
    if (!isTauriRuntime || isCreatingNew) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await saveAiConfig({
        enabled: config.enabled,
        provider,
        endpointUrl: endpointUrl.trim(),
        model: model.trim(),
        apiKey: null,
        clearApiKey: true,
        profileId: editingProfileId,
        profileName: profileName.trim() || undefined,
        allowInsecureTls,
        allowPrivateHttp,
        timeoutSeconds,
        temperature,
      });
      syncFromServer(saved);
      toast.info('已从 OS Keyring 清除该配置的 API Key');
    } catch (err) {
      setError(formatIpcError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTestConnection = async () => {
    if (!isTauriRuntime) {
      toast.info('请通过 Tauri 桌面端执行真实连接测试');
      return;
    }
    setTestingConn(true);
    setTestResult(null);
    setError(null);
    try {
      const res = await testAiConnection({
        profileId: isCreatingNew ? null : editingProfileId,
        provider,
        endpointUrl: endpointUrl.trim(),
        model: model.trim(),
        apiKey: apiKeyDraft.trim() ? apiKeyDraft.trim() : null,
        allowInsecureTls,
        allowPrivateHttp,
        timeoutSeconds,
      });
      setTestResult(res);
      if (res.models.length > 0) {
        setFetchedModels(res.models);
      }
      if (res.ok) {
        toast.success(`AI 连接测试通过（${res.latencyMs} ms）`);
      } else {
        toast.error(res.message);
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setError(msg);
      toast.error(msg);
    } finally {
      setTestingConn(false);
    }
  };

  const handleFetchModels = async () => {
    if (!isTauriRuntime) {
      toast.info('请通过 Tauri 桌面端拉取远端模型列表');
      return;
    }
    setFetchingModels(true);
    setError(null);
    try {
      const res = await listAiModels({
        profileId: isCreatingNew ? null : editingProfileId,
        provider,
        endpointUrl: endpointUrl.trim(),
        apiKey: apiKeyDraft.trim() ? apiKeyDraft.trim() : null,
        allowInsecureTls,
        allowPrivateHttp,
        timeoutSeconds,
      });
      setFetchedModels(res.models);
      if (res.models.length === 0) {
        toast.info('服务端返回了空模型列表，请手动填写模型名称');
      } else {
        toast.success(`已拉取 ${res.models.length} 个可用模型（${res.latencyMs} ms）`);
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setError(msg);
      toast.error(msg);
    } finally {
      setFetchingModels(false);
    }
  };

  return (
    <div className="rv-settings-section">
      <div className="rv-policy-pills" aria-label="AI 安全基线">
        <span className="rv-policy-pill">
          <IconLock size={12} />
          <span>Schema-Only（0 行数据）</span>
        </span>
        <span className="rv-policy-pill">
          <IconCheck size={12} />
          <span>Keyring 托管密钥</span>
        </span>
        <span className="rv-policy-pill">
          <IconShield size={12} />
          <span>SQL Guard 校验</span>
        </span>
      </div>

      {/* Global AI toggles */}
      <div className="rv-settings-block">
        <div className="rv-settings-block-title">功能开关</div>
        <div className="rv-settings-group">
          <div className="rv-settings-row">
            <span className="rv-settings-label">启用 AI SQL 助手</span>
            <label className="rv-toggle">
              <input
                type="checkbox"
                role="switch"
                aria-label="启用 AI SQL 助手"
                checked={config.enabled}
                onChange={(e) => void handleSaveGlobalToggle({ enabled: e.target.checked })}
              />
              <span className="rv-toggle-track" aria-hidden="true">
                <span className="rv-toggle-thumb" />
              </span>
            </label>
          </div>

          <div className="rv-settings-row">
            <span className="rv-settings-label" title="光标处灰色幽灵预览，Tab 采纳 / Esc 取消">
              行内幽灵补全
            </span>
            <div className="rv-segmented">
              {(
                [
                  { id: 'off', label: '关闭' },
                  { id: 'manual', label: '手动 (Alt+\\)' },
                  { id: 'auto', label: '停顿自动' },
                ] as Array<{ id: AiInlineCompletionModeDto; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`rv-seg-btn ${config.inlineCompletionMode === opt.id ? 'is-active' : ''}`}
                  onClick={() => void handleSaveGlobalToggle({ inlineCompletionMode: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Saved Profiles Selector */}
      <div className="rv-settings-block">
        <div className="rv-settings-block-head">
          <div className="rv-settings-block-title">模型配置</div>
          <button type="button" className="btn" onClick={handleStartNewProfile}>
            <IconPlus size={12} />
            <span>新建配置</span>
          </button>
        </div>

        <div className="rv-ai-profile-list">
          {config.profiles.map((p) => {
            const isSelected = !isCreatingNew && p.id === editingProfileId;
            const isActive = p.id === config.activeProfileId;
            return (
              <div
                key={p.id}
                className={`rv-ai-profile-chip ${isSelected ? 'is-active' : ''}`}
                onClick={() => void handleSelectProfile(p.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void handleSelectProfile(p.id);
                  }
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <strong className="rv-truncate" style={{ fontSize: 12 }}>
                      {p.name}
                    </strong>
                    {isActive && <span className="rv-badge mono">当前</span>}
                  </div>
                  <div className="rv-muted mono rv-truncate" style={{ fontSize: 10.5 }}>
                    {p.provider === 'localOffline' ? '离线引擎' : p.model}
                  </div>
                </div>
                {config.profiles.length > 1 && (
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    title="删除此配置"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteProfile(p.id);
                    }}
                  >
                    <IconTrash size={11} />
                  </button>
                )}
              </div>
            );
          })}
          {isCreatingNew && (
            <div className="rv-ai-profile-chip is-active">
              <div>
                <strong style={{ fontSize: 12 }}>{profileName || '新模型配置'}</strong>
                <div className="rv-muted mono" style={{ fontSize: 10.5 }}>
                  待保存…
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Active Profile Editor Form */}
      <form
        className="rv-settings-group"
        onSubmit={(e) => void handleSaveProfile(e)}
        style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <div className="rv-settings-group-title" style={{ marginBottom: 0 }}>
            {isCreatingNew ? '新建配置' : currentProfileView?.name ?? profileName}
          </div>
          <div className="rv-ai-presets">
            {PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="rv-preset-pill"
                onClick={() => handleApplyPreset(preset)}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        <div className="rv-form-row">
          <label className="rv-field">
            <span>配置名称</span>
            <input
              className="rv-input"
              value={profileName}
              onChange={(e) => setProfileName(e.target.value)}
              placeholder="DeepSeek / Ollama / 自建网关"
            />
          </label>
          <label className="rv-field">
            <span>接口协议</span>
            <select
              className="rv-select"
              value={provider}
              onChange={(e) => {
                const next = e.target.value as AiProviderDto;
                setProvider(next);
                if (next === 'ollama' && !endpointUrl.includes('11434')) {
                  setEndpointUrl('http://127.0.0.1:11434');
                } else if (next === 'openAiCompatible' && endpointUrl.includes('11434')) {
                  setEndpointUrl('https://api.openai.com/v1');
                }
              }}
            >
              <option value="openAiCompatible">OpenAI 兼容 (/v1)</option>
              <option value="ollama">Ollama (/api/chat)</option>
              <option value="localOffline">离线 Schema 引擎</option>
            </select>
          </label>
        </div>

        {provider !== 'localOffline' && (
          <>
            <label className="rv-field">
              <span>Endpoint URL</span>
              <input
                className="rv-input mono"
                value={endpointUrl}
                onChange={(e) => setEndpointUrl(e.target.value)}
                placeholder={
                  provider === 'ollama'
                    ? 'http://127.0.0.1:11434'
                    : 'https://api.openai.com/v1'
                }
              />
            </label>

            <div className="rv-field">
              <span>模型名称</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="rv-input mono"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="gpt-4.1-mini / deepseek-chat / qwen2.5-coder:7b"
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleFetchModels()}
                  disabled={fetchingModels}
                  title="从远端拉取可用模型"
                >
                  <IconRefresh size={12} />
                  <span>{fetchingModels ? '拉取中…' : '拉取模型'}</span>
                </button>
              </div>

              {fetchedModels.length > 0 && (
                <div className="rv-ai-model-picker">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input
                      className="rv-input mono"
                      style={{ height: 26, fontSize: 11.5, flex: 1 }}
                      value={modelFilter}
                      onChange={(e) => setModelFilter(e.target.value)}
                      placeholder={`筛选 ${fetchedModels.length} 个模型…`}
                    />
                    <button
                      type="button"
                      className="rv-icon-btn-xs"
                      onClick={() => setFetchedModels([])}
                      title="收起列表"
                    >
                      收起
                    </button>
                  </div>
                  <div className="rv-ai-model-chips">
                    {filteredModels.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={`rv-preset-pill mono ${model === m ? 'is-selected' : ''}`}
                        onClick={() => setModel(m)}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {provider === 'openAiCompatible' && (
              <div className="rv-field">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span>API Key</span>
                  <span
                    className={`rv-badge mono ${currentProfileView?.hasApiKey ? 'is-ok' : ''}`}
                    title={currentProfileView?.credentialRef ?? undefined}
                  >
                    {currentProfileView?.hasApiKey ? 'Keyring 已托管' : '未配置'}
                  </span>
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="rv-input mono"
                    type="password"
                    value={apiKeyDraft}
                    onChange={(e) => setApiKeyDraft(e.target.value)}
                    placeholder={
                      currentProfileView?.hasApiKey ? '留空保持已有密钥不变' : 'sk-...'
                    }
                    style={{ flex: 1 }}
                  />
                  {currentProfileView?.hasApiKey && !isCreatingNew && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => void handleClearKey()}
                      disabled={busy}
                    >
                      清除 Key
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Advanced / Self-hosted Gateway Options */}
            <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
              <button
                type="button"
                className="rv-settings-collapse-btn"
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <span className="rv-settings-collapse-left">
                  <IconChevronRight
                    size={13}
                    className={`rv-settings-chevron ${showAdvanced ? 'is-open' : ''}`}
                  />
                  <span>高级网络与采样参数</span>
                </span>
                <span className="rv-muted mono" style={{ fontSize: 11 }}>
                  {timeoutSeconds}s · T={temperature}
                </span>
              </button>

              {showAdvanced && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
                  <div className="rv-settings-row" style={{ borderTop: 'none', paddingTop: 0 }}>
                    <span
                      className="rv-settings-label"
                      title="适用于自建 HTTPS 网关，仅在信任目标服务器时开启"
                    >
                      允许自签 TLS 证书
                    </span>
                    <label className="rv-toggle">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="允许自签 TLS 证书"
                        checked={allowInsecureTls}
                        onChange={(e) => setAllowInsecureTls(e.target.checked)}
                      />
                      <span className="rv-toggle-track" aria-hidden="true">
                        <span className="rv-toggle-thumb" />
                      </span>
                    </label>
                  </div>

                  <div className="rv-settings-row">
                    <span
                      className="rv-settings-label"
                      title="适用于局域网 Ollama / vLLM / OneAPI，云元数据地址仍会被拦截"
                    >
                      允许内网明文 HTTP
                    </span>
                    <label className="rv-toggle">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="允许内网明文 HTTP"
                        checked={allowPrivateHttp}
                        onChange={(e) => setAllowPrivateHttp(e.target.checked)}
                      />
                      <span className="rv-toggle-track" aria-hidden="true">
                        <span className="rv-toggle-thumb" />
                      </span>
                    </label>
                  </div>

                  <div className="rv-form-row">
                    <label className="rv-field">
                      <span>超时 (秒)</span>
                      <input
                        className="rv-input mono"
                        type="number"
                        min={5}
                        max={180}
                        value={timeoutSeconds}
                        onChange={(e) => setTimeoutSeconds(Number(e.target.value) || 30)}
                      />
                    </label>
                    <label className="rv-field">
                      <span>温度 (0.0–1.5)</span>
                      <input
                        className="rv-input mono"
                        type="number"
                        min={0}
                        max={1.5}
                        step={0.05}
                        value={temperature}
                        onChange={(e) => setTemperature(Number(e.target.value))}
                      />
                    </label>
                  </div>
                </div>
              )}
            </div>
          </>
        )}

        {error && (
          <div className="rv-error-banner">
            <IconAlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}

        {testResult && (
          <div className={testResult.ok ? 'rv-ok-banner' : 'rv-error-banner'}>
            {testResult.ok ? <IconCheck size={14} /> : <IconAlertTriangle size={14} />}
            <span>
              {testResult.message}（{testResult.endpointHost} · {testResult.latencyMs} ms）
            </span>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn"
            onClick={() => void handleTestConnection()}
            disabled={testingConn || busy}
          >
            <IconZap size={13} />
            <span>{testingConn ? '探测连接中…' : '测试连接'}</span>
          </button>

          <div style={{ display: 'flex', gap: 8 }}>
            {isCreatingNew && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const active =
                    config.profiles.find((p) => p.id === config.activeProfileId) ??
                    config.profiles[0];
                  if (active) loadDraftFromProfile(active);
                }}
              >
                取消新建
              </button>
            )}
            <button type="submit" className="btn btn-primary" disabled={busy}>
              <IconSave size={13} />
              <span>{busy ? '保存中…' : isCreatingNew ? '创建并启用' : '保存并启用'}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
