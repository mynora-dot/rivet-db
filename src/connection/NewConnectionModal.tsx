import React, { useMemo, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconCopy,
  IconEdit,
  IconEye,
  IconEyeOff,
  IconFolder,
  IconLink,
  IconLock,
  IconPlug,
  IconRefresh,
  IconSearch,
  IconStar,
  IconX,
  IconZap,
} from '../components/Icons';
import {
  NvBrandMysql,
  NvBrandPostgres,
  NvBrandSqlite,
  NvIconConnection,
} from '../components/NavicatIcons';
import {
  createConnection,
  formatIpcError,
  parseConnectionUri,
  pickConnectionFile,
  testConnection,
  updateConnection,
  type ConnectionTestResultDto,
  type ProxyConfigDto,
  type ProxyKindDto,
  type SshAuthMethodDto,
  type SshConfigDto,
  type TlsConfigDto,
  type TlsModeDto,
} from '../ipc/query_v1';
import {
  connectionSummaryToView,
  type ConnectionView,
  type EngineKind,
} from '../store/connection';
import {
  buildConnectionUri,
  countEnginesInCategory,
  ENGINE_CATEGORIES,
  filterEngines,
  getEngineSpec,
  type EngineCategoryId,
} from './engineRegistry';

export interface NewConnectionModalProps {
  mode?: 'create' | 'edit' | 'duplicate';
  initialConnection?: ConnectionView;
  initialGeneration?: number;
  existingGroups?: string[];
  onCreated: (conn: ConnectionView, generation: number) => void;
  onClose: () => void;
}

type WizardStep = 'select-engine' | 'config';
type ConfigTab = 'general' | 'tls' | 'ssh' | 'proxy';

function renderBrandEmblem(kind: EngineKind, size: number) {
  if (kind === 'postgres') return <NvBrandPostgres size={size} />;
  if (kind === 'mysql') return <NvBrandMysql size={size} />;
  return <NvBrandSqlite size={size} />;
}

export const NewConnectionModal: React.FC<NewConnectionModalProps> = ({
  mode = 'create',
  initialConnection,
  initialGeneration = 1,
  existingGroups = [],
  onCreated,
  onClose,
}) => {
  const isEdit = mode === 'edit' && Boolean(initialConnection);
  const isDuplicate = mode === 'duplicate' && Boolean(initialConnection);
  const isDefaultSqliteEdit = isEdit && initialConnection?.id === 'sqlite-default';
  const canChangeEngine = !isDefaultSqliteEdit;

  const initialEngine: EngineKind = initialConnection?.engine ?? 'postgres';
  const initialEngineSpec = getEngineSpec(initialEngine);

  // Two-step wizard state: create starts at Step 1; edit/duplicate starts at Step 2
  const [step, setStep] = useState<WizardStep>(
    isEdit || isDuplicate ? 'config' : 'select-engine',
  );
  const [selectedCategory, setSelectedCategory] = useState<EngineCategoryId>('all');
  const [engineSearch, setEngineSearch] = useState('');

  // Step 1 & Step 2 URI panel state
  const [step1UriOpen, setStep1UriOpen] = useState(false);
  const [step2UriOpen, setStep2UriOpen] = useState(false);
  const [rawUri, setRawUri] = useState('');
  const [uriParsing, setUriParsing] = useState(false);
  const [uriNotice, setUriNotice] = useState<string | null>(null);
  const [uriCopied, setUriCopied] = useState(false);

  // Step 2 active tab
  const [activeTab, setActiveTab] = useState<ConfigTab>('general');

  // Core connection fields
  const [name, setName] = useState(
    initialConnection
      ? isDuplicate
        ? `${initialConnection.name} (副本)`
        : initialConnection.name
      : '',
  );
  const [engine, setEngine] = useState<EngineKind>(initialEngine);
  const [environment, setEnvironment] = useState<'DEV' | 'STAGING' | 'PROD'>(
    initialConnection?.environment ?? 'DEV',
  );
  const [groupName, setGroupName] = useState(initialConnection?.groupName ?? '');
  const [favorite, setFavorite] = useState(Boolean(initialConnection?.favorite));
  const [host, setHost] = useState(initialConnection?.host ?? '127.0.0.1');
  const [port, setPort] = useState(
    initialConnection?.port != null
      ? String(initialConnection.port)
      : initialEngineSpec.defaultPort,
  );
  const [database, setDatabase] = useState(
    initialConnection ? initialConnection.database : initialEngineSpec.defaultDatabase,
  );
  const [defaultSchema, setDefaultSchema] = useState(initialConnection?.defaultSchema ?? '');
  const [username, setUsername] = useState(initialConnection?.username ?? '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [readOnly, setReadOnly] = useState(
    initialConnection ? initialConnection.readOnly : false,
  );

  // TLS configuration
  const [tlsMode, setTlsMode] = useState<TlsModeDto>(
    initialConnection?.tls?.mode ?? (initialConnection?.useTls ? 'require' : 'disable'),
  );
  const [caCertPath, setCaCertPath] = useState(initialConnection?.tls?.caCertPath ?? '');
  const [clientCertPath, setClientCertPath] = useState(
    initialConnection?.tls?.clientCertPath ?? '',
  );
  const [clientKeyPath, setClientKeyPath] = useState(initialConnection?.tls?.clientKeyPath ?? '');
  const [importTlsKeyToKeyring, setImportTlsKeyToKeyring] = useState(false);
  const hasSavedTlsKeyRef = Boolean(initialConnection?.tls?.clientKeyRef);

  // SSH tunnel configuration
  const [sshEnabled, setSshEnabled] = useState(Boolean(initialConnection?.ssh?.enabled));
  const [sshHost, setSshHost] = useState(initialConnection?.ssh?.host ?? '');
  const [sshPort, setSshPort] = useState(String(initialConnection?.ssh?.port ?? 22));
  const [sshUsername, setSshUsername] = useState(initialConnection?.ssh?.username ?? '');
  const [sshAuthMethod, setSshAuthMethod] = useState<SshAuthMethodDto>(
    initialConnection?.ssh?.authMethod ?? 'key_file',
  );
  const [sshKeyFilePath, setSshKeyFilePath] = useState(initialConnection?.ssh?.keyFilePath ?? '');
  const [importSshKeyToKeyring, setImportSshKeyToKeyring] = useState(false);
  const [sshPassword, setSshPassword] = useState('');
  const [sshPassphrase, setSshPassphrase] = useState('');
  const [sshKeepaliveSecs, setSshKeepaliveSecs] = useState(
    String(initialConnection?.ssh?.keepaliveSecs ?? 30),
  );
  const [sshStrictHostKey, setSshStrictHostKey] = useState(
    initialConnection?.ssh?.strictHostKey ?? true,
  );
  const hasSavedSshKeyRef = Boolean(initialConnection?.ssh?.keyRef);
  const hasSavedSshSecretRef = Boolean(initialConnection?.ssh?.secretRef);
  const hasSavedSshPassRef = Boolean(initialConnection?.ssh?.passRef);

  // Proxy configuration
  const [proxyEnabled, setProxyEnabled] = useState(Boolean(initialConnection?.proxy?.enabled));
  const [proxyKind, setProxyKind] = useState<ProxyKindDto>(
    initialConnection?.proxy?.kind ?? 'socks5',
  );
  const [proxyHost, setProxyHost] = useState(initialConnection?.proxy?.host ?? '');
  const [proxyPort, setProxyPort] = useState(String(initialConnection?.proxy?.port ?? 1080));
  const [proxyUsername, setProxyUsername] = useState(initialConnection?.proxy?.username ?? '');
  const [proxyPassword, setProxyPassword] = useState('');
  const hasSavedProxyAuthRef = Boolean(initialConnection?.proxy?.authRef);

  // Discovery & inline diagnostics
  const [discoveredDbs, setDiscoveredDbs] = useState<string[]>([]);
  const [discoveredSchemas, setDiscoveredSchemas] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<ConnectionTestResultDto | null>(null);
  const [showDiagDetail, setShowDiagDetail] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const engineSpec = useMemo(() => getEngineSpec(engine), [engine]);

  const filteredEngines = useMemo(
    () => filterEngines(selectedCategory, engineSearch),
    [selectedCategory, engineSearch],
  );

  const uniqueGroups = useMemo(
    () => Array.from(new Set(existingGroups.map((g) => g.trim()).filter(Boolean))).sort(),
    [existingGroups],
  );

  const generatedUri = useMemo(
    () =>
      buildConnectionUri({
        engine,
        host,
        port,
        database,
        username,
        tlsMode: engineSpec.supportsNetwork ? tlsMode : 'disable',
      }),
    [engine, engineSpec.supportsNetwork, host, port, database, username, tlsMode],
  );

  const buildTlsPayload = (): TlsConfigDto => ({
    enabled: tlsMode !== 'disable',
    mode: tlsMode,
    caCertPath: caCertPath.trim() || null,
    clientCertPath: clientCertPath.trim() || null,
    clientKeyPath: clientKeyPath.trim() || null,
    clientKeyRef: isDuplicate ? null : (initialConnection?.tls?.clientKeyRef ?? null),
  });

  const buildSshPayload = (): SshConfigDto => ({
    enabled: sshEnabled,
    host: sshHost.trim() || null,
    port: Number.parseInt(sshPort, 10) || 22,
    username: sshUsername.trim() || null,
    authMethod: sshAuthMethod,
    keyFilePath: sshKeyFilePath.trim() || null,
    keyRef: isDuplicate ? null : (initialConnection?.ssh?.keyRef ?? null),
    passRef: isDuplicate ? null : (initialConnection?.ssh?.passRef ?? null),
    secretRef: isDuplicate ? null : (initialConnection?.ssh?.secretRef ?? null),
    keepaliveSecs: Number.parseInt(sshKeepaliveSecs, 10) || 30,
    strictHostKey: sshStrictHostKey,
  });

  const buildProxyPayload = (): ProxyConfigDto => ({
    enabled: proxyEnabled,
    kind: proxyKind,
    host: proxyHost.trim() || null,
    port: Number.parseInt(proxyPort, 10) || (proxyKind === 'http' ? 8080 : 1080),
    username: proxyUsername.trim() || null,
    authRef: isDuplicate ? null : (initialConnection?.proxy?.authRef ?? null),
  });

  const applyEngineSelection = (next: EngineKind, advanceToConfig = false) => {
    const prevSpec = getEngineSpec(engine);
    const nextSpec = getEngineSpec(next);
    if (next !== engine) {
      setEngine(next);
      setTestResult(null);
      setShowDiagDetail(false);
      setDiscoveredDbs([]);
      setDiscoveredSchemas([]);
      setError(null);
      if (nextSpec.supportsNetwork) {
        if (!port.trim() || port.trim() === prevSpec.defaultPort) {
          setPort(nextSpec.defaultPort);
        }
        if (!host.trim()) {
          setHost('127.0.0.1');
        }
      } else {
        setPort('');
        setActiveTab('general');
      }
      if (!database.trim() || database.trim() === prevSpec.defaultDatabase) {
        setDatabase(nextSpec.defaultDatabase);
      }
    }
    if (advanceToConfig) {
      setStep1UriOpen(false);
      setError(null);
      setStep('config');
    }
  };

  const handleParseUri = async (jumpToConfig: boolean) => {
    if (!rawUri.trim()) return;
    setError(null);
    setUriNotice(null);
    setUriParsing(true);
    try {
      const parsed = await parseConnectionUri({ rawUri });
      const parsedSpec = getEngineSpec(parsed.engine);
      setEngine(parsed.engine);
      setTestResult(null);
      setShowDiagDetail(false);
      if (parsedSpec.supportsNetwork) {
        if (parsed.host) setHost(parsed.host);
        setPort(parsed.port ? String(parsed.port) : parsedSpec.defaultPort);
        if (parsed.username !== undefined && parsed.username !== null) {
          setUsername(parsed.username);
        }
        setTlsMode(parsed.useTls ? 'require' : 'disable');
      } else {
        setPort('');
        setTlsMode('disable');
        setActiveTab('general');
      }
      setDatabase(parsed.database.trim() || parsedSpec.defaultDatabase);

      if (parsed.credentialInput?.provided) {
        setUriNotice('已解析 URI（出于安全策略，URI 中的密码未自动回填，请在密码框中单独输入）。');
      } else {
        setUriNotice('已解析 URI 并回填连接字段。');
      }

      if (jumpToConfig) {
        setStep1UriOpen(false);
        setStep('config');
      } else {
        setStep2UriOpen(false);
      }
    } catch (err) {
      setError(`URI 解析失败: ${formatIpcError(err)}`);
    } finally {
      setUriParsing(false);
    }
  };

  const handleCopyGeneratedUri = async () => {
    try {
      await navigator.clipboard.writeText(generatedUri);
      setUriCopied(true);
      window.setTimeout(() => setUriCopied(false), 1600);
    } catch {
      setError('复制到剪贴板失败，请手动选中 URI 复制');
    }
  };

  const handlePickFile = async (
    kind: 'sqliteDb' | 'tlsCaCert' | 'tlsClientCert' | 'tlsClientKey' | 'sshKeyFile',
    allowCreate = false,
  ) => {
    setError(null);
    try {
      const res = await pickConnectionFile({ kind, allowCreate });
      if (res.cancelled || !res.path) return;
      if (kind === 'sqliteDb') {
        setDatabase(res.path);
        if (!name.trim() && res.fileName) {
          setName(res.fileName);
        }
      } else if (kind === 'tlsCaCert') {
        setCaCertPath(res.path);
      } else if (kind === 'tlsClientCert') {
        setClientCertPath(res.path);
      } else if (kind === 'tlsClientKey') {
        setClientKeyPath(res.path);
      } else if (kind === 'sshKeyFile') {
        setSshKeyFilePath(res.path);
      }
    } catch (err) {
      setError(`打开系统文件选择器失败: ${formatIpcError(err)}`);
    }
  };

  const handleTestConnection = async () => {
    setError(null);
    setTesting(true);
    setTestResult(null);
    setShowDiagDetail(false);
    const isNetwork = engineSpec.supportsNetwork;
    const effectiveDatabase = database.trim() || engineSpec.defaultDatabase;
    try {
      const res = await testConnection({
        connId: isEdit || isDuplicate ? (initialConnection?.id ?? null) : null,
        engine,
        host: isNetwork ? host.trim() || null : null,
        port: isNetwork ? Number.parseInt(port, 10) || null : null,
        database: effectiveDatabase,
        defaultSchema: engineSpec.supportsSchema ? defaultSchema.trim() || null : null,
        username: isNetwork ? username.trim() || null : null,
        password: password || null,
        readOnly: environment === 'PROD' ? true : readOnly,
        useTls: isNetwork && tlsMode !== 'disable',
        tls: isNetwork ? buildTlsPayload() : null,
        ssh: isNetwork ? buildSshPayload() : null,
        proxy: isNetwork ? buildProxyPayload() : null,
        sshPassword: sshPassword || null,
        sshPassphrase: sshPassphrase || null,
        proxyPassword: proxyPassword || null,
      });
      setTestResult(res);
      if (res.ok) {
        if (res.databases.length > 0) setDiscoveredDbs(res.databases);
        if (res.schemas.length > 0) setDiscoveredSchemas(res.schemas);
      }
    } catch (err) {
      setError(`连接测试失败: ${formatIpcError(err)}`);
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const isNetwork = engineSpec.supportsNetwork;
    const effectiveDatabase = database.trim() || engineSpec.defaultDatabase;
    if (isNetwork && !host.trim()) {
      setActiveTab('general');
      setError('请填写主机地址');
      return;
    }
    if (engineSpec.databaseRequired && !effectiveDatabase) {
      setActiveTab('general');
      setError('请选择或输入 SQLite 文件路径');
      return;
    }

    setSubmitting(true);
    const effectiveRo = environment === 'PROD' ? true : readOnly;
    const defaultConnName = effectiveDatabase
      ? `${engine}:${effectiveDatabase}`
      : `${engine}:${host.trim() || '127.0.0.1'}`;
    const tlsPayload = isNetwork ? buildTlsPayload() : null;
    const sshPayload = isNetwork ? buildSshPayload() : null;
    const proxyPayload = isNetwork ? buildProxyPayload() : null;
    try {
      const summary =
        isEdit && initialConnection
          ? await updateConnection({
              connId: initialConnection.id,
              generation: initialGeneration,
              name: name.trim() || defaultConnName,
              engine,
              environment,
              groupName: groupName.trim() || null,
              favorite,
              host: isNetwork ? host.trim() || null : null,
              port: isNetwork ? Number.parseInt(port, 10) || null : null,
              database: effectiveDatabase,
              defaultSchema: engineSpec.supportsSchema ? defaultSchema.trim() || null : null,
              username: isNetwork ? username.trim() || null : null,
              password: password || null,
              readOnly: effectiveRo,
              useTls: isNetwork && tlsMode !== 'disable',
              tls: tlsPayload,
              ssh: sshPayload,
              proxy: proxyPayload,
              importTlsKeyFromPath: importTlsKeyToKeyring,
              sshPassword: sshPassword || null,
              sshPassphrase: sshPassphrase || null,
              importSshKeyFromPath: importSshKeyToKeyring,
              proxyPassword: proxyPassword || null,
            })
          : await createConnection({
              name: name.trim() || defaultConnName,
              engine,
              environment,
              groupName: groupName.trim() || null,
              favorite,
              host: isNetwork ? host.trim() || null : null,
              port: isNetwork ? Number.parseInt(port, 10) || null : null,
              database: effectiveDatabase,
              defaultSchema: engineSpec.supportsSchema ? defaultSchema.trim() || null : null,
              username: isNetwork ? username.trim() || null : null,
              password: password || null,
              readOnly: effectiveRo,
              useTls: isNetwork && tlsMode !== 'disable',
              tls: tlsPayload,
              ssh: sshPayload,
              proxy: proxyPayload,
              importTlsKeyFromPath: importTlsKeyToKeyring,
              sshPassword: sshPassword || null,
              sshPassphrase: sshPassphrase || null,
              importSshKeyFromPath: importSshKeyToKeyring,
              proxyPassword: proxyPassword || null,
              sourceConnId: isDuplicate ? (initialConnection?.id ?? null) : null,
            });
      onCreated(connectionSummaryToView(summary), summary.generation);
      onClose();
    } catch (err) {
      setError(`${isEdit ? '连接更新失败' : '连接创建失败'}: ${formatIpcError(err)}`);
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = isEdit
    ? `连接属性 · ${initialConnection?.name ?? ''}`
    : isDuplicate
      ? '复制连接'
      : step === 'select-engine'
        ? '新建连接'
        : `新建连接 · ${engineSpec.name}`;

  const hasDiagExtra = Boolean(
    testResult &&
      ((testResult.steps && testResult.steps.length > 0) ||
        (!testResult.ok &&
          testResult.diagnostic &&
          (testResult.diagnostic.detail || testResult.diagnostic.suggestions.length > 0))),
  );

  return (
    <div className="rv-modal-backdrop rv-conn-backdrop" onClick={onClose}>
      <div
        className={`rv-conn-modal ${step === 'select-engine' ? 'is-step-picker' : 'is-step-config'}`}
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Window Header */}
        <div className="rv-conn-header">
          <div className="rv-conn-header-title">
            {isEdit ? <IconEdit size={14} /> : <NvIconConnection size={18} />}
            <span>{modalTitle}</span>
          </div>
          <div className="rv-conn-header-right">
            {!isEdit && !isDuplicate && (
              <span className="rv-conn-step-indicator mono">
                {step === 'select-engine' ? '1 / 2' : '2 / 2'}
              </span>
            )}
            <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭">
              <IconX size={14} />
            </button>
          </div>
        </div>

        {/* ===================== STEP 1: SELECT ENGINE ===================== */}
        {step === 'select-engine' && (
          <>
            <div className="rv-conn-picker-layout">
              {/* Left Category Sidebar */}
              <nav className="rv-conn-cat-nav" aria-label="数据库引擎分类">
                {ENGINE_CATEGORIES.map((cat) => {
                  const count = countEnginesInCategory(cat.id);
                  const active = selectedCategory === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      className={`rv-conn-cat-item ${active ? 'is-active' : ''} ${count === 0 ? 'is-empty-cat' : ''}`}
                      onClick={() => setSelectedCategory(cat.id)}
                    >
                      <span>{cat.label}</span>
                      <span className="rv-conn-cat-count mono">{count}</span>
                    </button>
                  );
                })}
              </nav>

              {/* Right Search + 3-Col Engine Grid */}
              <div className="rv-conn-picker-main">
                <div className="rv-conn-picker-search-bar">
                  <div className="rv-conn-search-wrap">
                    <IconSearch size={13} />
                    <input
                      className="rv-conn-input rv-conn-search-input"
                      placeholder="搜索数据库引擎、别名或默认端口..."
                      value={engineSearch}
                      onChange={(e) => setEngineSearch(e.target.value)}
                    />
                    {engineSearch && (
                      <button
                        type="button"
                        className="rv-conn-search-clear"
                        aria-label="清空搜索"
                        onClick={() => setEngineSearch('')}
                      >
                        <IconX size={12} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="rv-conn-engine-grid-wrap">
                  {filteredEngines.length > 0 ? (
                    <>
                      <div className="rv-conn-engine-grid" role="listbox" aria-label="选择数据库引擎">
                        {filteredEngines.map((item) => {
                          const isSelected = engine === item.id;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              data-engine={item.id}
                              className={`rv-conn-engine-tile ${isSelected ? 'is-selected' : ''}`}
                              onClick={() => applyEngineSelection(item.id, false)}
                              onDoubleClick={() => applyEngineSelection(item.id, true)}
                            >
                              {isSelected && (
                                <span className="rv-conn-engine-check" aria-hidden="true">
                                  <IconCheck size={10} />
                                </span>
                              )}
                              {renderBrandEmblem(item.id, 44)}
                              <span className="rv-conn-engine-name">{item.name}</span>
                              <span className="rv-conn-engine-sub">{item.subtitle}</span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="rv-conn-picker-hint">
                        <span>双击数据库图标直接进入配置，或通过连接 URI 一键解析导入</span>
                        <button
                          type="button"
                          className="rv-conn-btn rv-conn-btn-subtle"
                          onClick={() => {
                            setStep1UriOpen((open) => !open);
                            setError(null);
                          }}
                        >
                          <IconLink size={11} />
                          <span>粘贴 URI</span>
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="rv-conn-empty-state">
                      <span>当前分类或搜索条件下暂无可用引擎</span>
                      {(selectedCategory !== 'all' || engineSearch) && (
                        <button
                          type="button"
                          className="rv-conn-btn"
                          onClick={() => {
                            setSelectedCategory('all');
                            setEngineSearch('');
                          }}
                        >
                          查看全部引擎
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Optional Quick URI Drawer in Step 1 */}
            {step1UriOpen && (
              <div className="rv-conn-uri-drawer">
                <div className="rv-conn-uri-drawer-row">
                  <span className="rv-conn-uri-drawer-label">连接 URI</span>
                  <input
                    className="rv-conn-input mono"
                    style={{ flex: 1 }}
                    placeholder="postgres://user@127.0.0.1:5432/db 或 mysql://... 或 sqlite:///path/to.db"
                    value={rawUri}
                    onChange={(e) => setRawUri(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleParseUri(true);
                      }
                    }}
                    autoFocus
                  />
                  <button
                    type="button"
                    className="rv-conn-btn rv-conn-btn-field rv-conn-btn-primary"
                    disabled={uriParsing || !rawUri.trim()}
                    onClick={() => void handleParseUri(true)}
                  >
                    <IconZap size={12} />
                    <span>{uriParsing ? '解析中...' : '解析并继续'}</span>
                  </button>
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    aria-label="收起 URI 输入"
                    onClick={() => {
                      setStep1UriOpen(false);
                      setError(null);
                    }}
                  >
                    <IconX size={13} />
                  </button>
                </div>
                {error && <div className="rv-conn-inline-error mono">{error}</div>}
              </div>
            )}

            {/* Step 1 Footer */}
            <div className="rv-conn-footer">
              <div className="rv-conn-footer-left">
                <button
                  type="button"
                  className={`rv-conn-btn rv-conn-btn-ghost ${step1UriOpen ? 'is-active' : ''}`}
                  onClick={() => {
                    setStep1UriOpen((open) => !open);
                    setError(null);
                  }}
                >
                  <IconLink size={12} />
                  <span>通过 URI 快速新建</span>
                </button>
              </div>
              <div className="rv-conn-footer-right">
                <button type="button" className="rv-conn-btn" onClick={onClose}>
                  取消
                </button>
                <button
                  type="button"
                  className="rv-conn-btn rv-conn-btn-primary"
                  onClick={() => applyEngineSelection(engine, true)}
                >
                  <span>下一步</span>
                  <IconChevronRight size={13} />
                </button>
              </div>
            </div>
          </>
        )}

        {/* ===================== STEP 2: CONFIGURE CONNECTION ===================== */}
        {step === 'config' && (
          <form className="rv-conn-config-shell" onSubmit={(e) => void handleSubmit(e)}>
            {/* Unified Navicat 17 Top Strip: Brand Badge + macOS Segmented Tabs + Quick Actions */}
            <div className="rv-conn-nv-topstrip">
              <div className="rv-conn-nv-brand-chip">
                {renderBrandEmblem(engine, 28)}
                <div className="rv-conn-nv-brand-text">
                  <span className="rv-conn-nv-brand-name">{engineSpec.name}</span>
                  <span className="rv-conn-nv-brand-sub mono">
                    {engineSpec.supportsNetwork ? `默认端口 ${engineSpec.defaultPort}` : '本地文件'}
                  </span>
                </div>
              </div>

              {engineSpec.supportsNetwork ? (
                <div className="rv-conn-nv-seg-tabs" role="tablist" aria-label="连接配置分页">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'general'}
                    className={`rv-conn-nv-seg-tab ${activeTab === 'general' ? 'is-active' : ''}`}
                    onClick={() => setActiveTab('general')}
                  >
                    <span>常规</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'tls'}
                    className={`rv-conn-nv-seg-tab ${activeTab === 'tls' ? 'is-active' : ''}`}
                    onClick={() => setActiveTab('tls')}
                  >
                    <span>SSL</span>
                    {tlsMode !== 'disable' && <span className="rv-tab-dot" />}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'ssh'}
                    className={`rv-conn-nv-seg-tab ${activeTab === 'ssh' ? 'is-active' : ''}`}
                    onClick={() => setActiveTab('ssh')}
                  >
                    <span>SSH</span>
                    {sshEnabled && <span className="rv-tab-dot" />}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'proxy'}
                    className={`rv-conn-nv-seg-tab ${activeTab === 'proxy' ? 'is-active' : ''}`}
                    onClick={() => setActiveTab('proxy')}
                  >
                    <span>代理</span>
                    {proxyEnabled && <span className="rv-tab-dot" />}
                  </button>
                </div>
              ) : (
                <span className="rv-conn-tabs-hint">本地文件引擎</span>
              )}

              <div className="rv-conn-engine-bar-actions">
                <button
                  type="button"
                  className={`rv-conn-btn rv-conn-btn-subtle ${step2UriOpen ? 'is-active' : ''}`}
                  onClick={() => {
                    setStep2UriOpen((open) => !open);
                    setUriNotice(null);
                  }}
                  title="查看、复制或粘贴连接 URI"
                >
                  <IconLink size={11} />
                  <span>URI</span>
                </button>
                {canChangeEngine && (
                  <button
                    type="button"
                    className="rv-conn-btn rv-conn-btn-subtle"
                    onClick={() => {
                      setStep2UriOpen(false);
                      setError(null);
                      setStep('select-engine');
                    }}
                  >
                    <IconChevronLeft size={11} />
                    <span>更换</span>
                  </button>
                )}
              </div>
            </div>

            {/* Collapsible On-Demand URI Panel in Step 2 */}
            {step2UriOpen && (
              <div className="rv-conn-uri-panel">
                <div className="rv-conn-uri-panel-row">
                  <span className="rv-conn-uri-panel-label">当前 URI</span>
                  <code className="rv-conn-uri-preview mono rv-truncate" title={generatedUri}>
                    {generatedUri}
                  </code>
                  <button
                    type="button"
                    className="rv-conn-btn rv-conn-btn-field"
                    onClick={() => void handleCopyGeneratedUri()}
                  >
                    {uriCopied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                    <span>{uriCopied ? '已复制' : '复制'}</span>
                  </button>
                </div>
                <div className="rv-conn-uri-panel-row">
                  <span className="rv-conn-uri-panel-label">粘贴覆盖</span>
                  <input
                    className="rv-conn-input mono"
                    placeholder="粘贴 postgres:// / mysql:// / sqlite:/// URI 覆盖当前字段"
                    value={rawUri}
                    onChange={(e) => setRawUri(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleParseUri(false);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="rv-conn-btn rv-conn-btn-field"
                    disabled={uriParsing || !rawUri.trim()}
                    onClick={() => void handleParseUri(false)}
                  >
                    <IconZap size={12} />
                    <span>{uriParsing ? '解析中...' : '解析'}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Compact Desktop Horizontal Form Body */}
            <div className="rv-conn-form-body">
              {uriNotice && (
                <div className="rv-conn-notice">
                  <IconZap size={12} />
                  <span>{uriNotice}</span>
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    style={{ marginLeft: 'auto' }}
                    aria-label="关闭提示"
                    onClick={() => setUriNotice(null)}
                  >
                    <IconX size={11} />
                  </button>
                </div>
              )}

              {activeTab === 'general' && (
                <div className="rv-conn-hform">
                  {/* Connection Name */}
                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-conn-name">
                      连接名称
                    </label>
                    <div className="rv-hcontrol">
                      <input
                        id="rv-conn-name"
                        className="rv-conn-input"
                        placeholder={engineSpec.namePlaceholder}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                    </div>
                  </div>

                  {/* Group (Optional) */}
                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-conn-group">
                      所属分组
                    </label>
                    <div className="rv-hcontrol">
                      <input
                        id="rv-conn-group"
                        className="rv-conn-input"
                        list="rv-conn-group-options"
                        placeholder="可选，例如 核心业务 / 本地测试"
                        value={groupName}
                        onChange={(e) => setGroupName(e.target.value)}
                      />
                      <datalist id="rv-conn-group-options">
                        {uniqueGroups.map((g) => (
                          <option key={g} value={g} />
                        ))}
                      </datalist>
                    </div>
                  </div>

                  {/* Environment Compact macOS Segmented Group */}
                  <div className="rv-hrow">
                    <span className="rv-hlabel">环境标签</span>
                    <div className="rv-hcontrol">
                      <div className="rv-env-radio-group" role="radiogroup" aria-label="环境标签">
                        <div className="rv-env-seg-wrap">
                          {(['DEV', 'STAGING', 'PROD'] as const).map((env) => {
                            const isSelected = environment === env;
                            return (
                              <button
                                key={env}
                                type="button"
                                role="radio"
                                aria-checked={isSelected}
                                className={`rv-env-radio-btn is-env-${env.toLowerCase()} ${isSelected ? 'is-selected' : ''}`}
                                onClick={() => {
                                  setEnvironment(env);
                                  if (env === 'PROD') setReadOnly(true);
                                }}
                              >
                                {env}
                              </button>
                            );
                          })}
                        </div>
                        {environment === 'PROD' && (
                          <span className="rv-conn-prod-hint">
                            <IconLock size={11} />
                            <span>内核默认只读，写入需二次认证</span>
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="rv-conn-divider" />

                  {/* Network Host + Port Row (aligned with Database + Discover trailing column) */}
                  {engineSpec.supportsNetwork && (
                    <div className="rv-hrow">
                      <label className="rv-hlabel" htmlFor="rv-conn-host">
                        主机
                      </label>
                      <div className="rv-hcontrol rv-hcontrol-trail">
                        <input
                          id="rv-conn-host"
                          className="rv-conn-input mono"
                          placeholder="127.0.0.1"
                          value={host}
                          onChange={(e) => setHost(e.target.value)}
                        />
                        <div className="rv-htrail-port">
                          <label className="rv-hlabel-inline" htmlFor="rv-conn-port">
                            端口
                          </label>
                          <input
                            id="rv-conn-port"
                            className="rv-conn-input mono"
                            placeholder={engineSpec.defaultPort}
                            value={port}
                            onChange={(e) => setPort(e.target.value)}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Database Name or SQLite File Path */}
                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-conn-database">
                      {engineSpec.databaseLabel}
                    </label>
                    <div
                      className={`rv-hcontrol ${
                        engineSpec.supportsNetwork ? 'rv-hcontrol-trail' : 'rv-hcontrol-split'
                      }`}
                    >
                      <input
                        id="rv-conn-database"
                        className="rv-conn-input mono"
                        style={engineSpec.supportsNetwork ? undefined : { flex: 1 }}
                        list={engineSpec.supportsNetwork ? 'rv-db-discovery-list' : undefined}
                        placeholder={engineSpec.databasePlaceholder}
                        value={database}
                        readOnly={isDefaultSqliteEdit}
                        onChange={(e) => setDatabase(e.target.value)}
                        required={engineSpec.databaseRequired}
                      />
                      {engineSpec.supportsNetwork ? (
                        <button
                          type="button"
                          className="rv-conn-btn rv-conn-btn-field rv-htrail-btn"
                          disabled={testing || !host.trim()}
                          onClick={() => void handleTestConnection()}
                          title="连接服务端并拉取数据库与 Schema 列表"
                        >
                          <IconRefresh size={12} />
                          <span>获取库/Schema</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="rv-conn-btn rv-conn-btn-field"
                            disabled={isDefaultSqliteEdit}
                            onClick={() => void handlePickFile('sqliteDb', false)}
                          >
                            <IconFolder size={12} />
                            <span>选择文件</span>
                          </button>
                          <button
                            type="button"
                            className="rv-conn-btn rv-conn-btn-field"
                            disabled={isDefaultSqliteEdit}
                            onClick={() => void handlePickFile('sqliteDb', true)}
                            title="通过系统对话框指定新文件路径"
                          >
                            <span>新建...</span>
                          </button>
                        </>
                      )}
                      {engineSpec.supportsNetwork && (
                        <datalist id="rv-db-discovery-list">
                          {discoveredDbs.map((db) => (
                            <option key={db} value={db} />
                          ))}
                        </datalist>
                      )}
                    </div>
                  </div>

                  {/* PostgreSQL Default Schema */}
                  {engineSpec.supportsSchema && (
                    <div className="rv-hrow">
                      <label className="rv-hlabel" htmlFor="rv-conn-schema">
                        默认 Schema
                      </label>
                      <div className="rv-hcontrol">
                        <input
                          id="rv-conn-schema"
                          className="rv-conn-input mono"
                          list="rv-schema-discovery-list"
                          placeholder="public（可选，PostgreSQL search_path）"
                          value={defaultSchema}
                          onChange={(e) => setDefaultSchema(e.target.value)}
                        />
                        <datalist id="rv-schema-discovery-list">
                          {discoveredSchemas.map((sc) => (
                            <option key={sc} value={sc} />
                          ))}
                        </datalist>
                      </div>
                    </div>
                  )}

                  {/* Network Credentials */}
                  {engineSpec.supportsNetwork && (
                    <>
                      <div className="rv-hrow">
                        <label className="rv-hlabel" htmlFor="rv-conn-user">
                          用户名
                        </label>
                        <div className="rv-hcontrol">
                          <input
                            id="rv-conn-user"
                            className="rv-conn-input mono"
                            placeholder={engineSpec.defaultUsername}
                            value={username}
                            onChange={(e) => setUsername(e.target.value)}
                          />
                        </div>
                      </div>

                      <div className="rv-hrow">
                        <label className="rv-hlabel" htmlFor="rv-conn-pass">
                          密码
                        </label>
                        <div className="rv-hcontrol rv-hcontrol-stack">
                          <div className="rv-input-with-addon">
                            <input
                              id="rv-conn-pass"
                              className="rv-conn-input mono"
                              type={showPassword ? 'text' : 'password'}
                              placeholder={
                                isEdit || isDuplicate ? '留空保留原 Keyring 密码' : '••••••••'
                              }
                              value={password}
                              onChange={(e) => setPassword(e.target.value)}
                            />
                            <button
                              type="button"
                              className="rv-input-addon-btn"
                              title={showPassword ? '隐藏密码' : '显示密码'}
                              aria-label={showPassword ? '隐藏密码' : '显示密码'}
                              onClick={() => setShowPassword((s) => !s)}
                            >
                              {showPassword ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                            </button>
                          </div>
                          <span className="rv-field-hint">
                            仅安全存储于 OS Keyring，不写入明文配置
                          </span>
                        </div>
                      </div>
                    </>
                  )}

                  <div className="rv-conn-divider" />

                  {/* Read-only & Favorite Options */}
                  <div className="rv-hrow">
                    <span className="rv-hlabel">连接选项</span>
                    <div className="rv-hcontrol rv-hcontrol-checks">
                      <label className="rv-inline-label">
                        <input
                          type="checkbox"
                          checked={environment === 'PROD' ? true : readOnly}
                          disabled={environment === 'PROD'}
                          onChange={(e) => setReadOnly(e.target.checked)}
                        />
                        <span>启用只读安全模式</span>
                      </label>
                      <label className="rv-inline-label">
                        <input
                          type="checkbox"
                          checked={favorite}
                          onChange={(e) => setFavorite(e.target.checked)}
                        />
                        <IconStar size={12} filled={favorite} />
                        <span>加入收藏</span>
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'tls' && engineSpec.supportsNetwork && (
                <div className="rv-conn-hform">
                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-tls-mode">
                      TLS / SSL 模式
                    </label>
                    <div className="rv-hcontrol">
                      <select
                        id="rv-tls-mode"
                        className="rv-conn-input"
                        value={tlsMode}
                        onChange={(e) => setTlsMode(e.target.value as TlsModeDto)}
                      >
                        <option value="disable">Disable（不启用 TLS）</option>
                        <option value="prefer">Prefer（优先尝试 TLS）</option>
                        <option value="require">Require（强制加密传输）</option>
                        <option value="verifyCa">VerifyCa（校验 CA 根证书）</option>
                        <option value="verifyFull">VerifyFull（校验 CA 与主机名）</option>
                      </select>
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-tls-ca">
                      CA 根证书
                    </label>
                    <div className="rv-hcontrol rv-hcontrol-file">
                      <input
                        id="rv-tls-ca"
                        className="rv-conn-input mono"
                        placeholder="PEM / CRT 文件路径（可选）"
                        value={caCertPath}
                        onChange={(e) => setCaCertPath(e.target.value)}
                      />
                      <button
                        type="button"
                        className="rv-conn-btn rv-conn-btn-field rv-hfile-btn"
                        onClick={() => void handlePickFile('tlsCaCert')}
                      >
                        <IconFolder size={12} />
                        <span>选择</span>
                      </button>
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-tls-cert">
                      客户端证书
                    </label>
                    <div className="rv-hcontrol rv-hcontrol-file">
                      <input
                        id="rv-tls-cert"
                        className="rv-conn-input mono"
                        placeholder="client-cert.pem（mTLS，可选）"
                        value={clientCertPath}
                        onChange={(e) => setClientCertPath(e.target.value)}
                      />
                      <button
                        type="button"
                        className="rv-conn-btn rv-conn-btn-field rv-hfile-btn"
                        onClick={() => void handlePickFile('tlsClientCert')}
                      >
                        <IconFolder size={12} />
                        <span>选择</span>
                      </button>
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-tls-key">
                      客户端私钥
                    </label>
                    <div className="rv-hcontrol rv-hcontrol-stack">
                      <div className="rv-hcontrol-file">
                        <input
                          id="rv-tls-key"
                          className="rv-conn-input mono"
                          placeholder={
                            hasSavedTlsKeyRef
                              ? '已导入 OS Keyring（留空保留）'
                              : 'client-key.pem（mTLS，可选）'
                          }
                          value={clientKeyPath}
                          onChange={(e) => setClientKeyPath(e.target.value)}
                        />
                        <button
                          type="button"
                          className="rv-conn-btn rv-conn-btn-field rv-hfile-btn"
                          onClick={() => void handlePickFile('tlsClientKey')}
                        >
                          <IconFolder size={12} />
                          <span>选择</span>
                        </button>
                      </div>
                      {hasSavedTlsKeyRef && (
                        <span className="rv-field-hint ok">Keyring 已保存私钥引用</span>
                      )}
                      {clientKeyPath.trim() && (
                        <label className="rv-inline-label" style={{ marginTop: 2 }}>
                          <input
                            type="checkbox"
                            checked={importTlsKeyToKeyring}
                            onChange={(e) => setImportTlsKeyToKeyring(e.target.checked)}
                          />
                          <span>保存时导入私钥至 OS Keyring（元数据库不留文件路径）</span>
                        </label>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'ssh' && engineSpec.supportsNetwork && (
                <div className="rv-conn-hform">
                  <div className="rv-hrow">
                    <span className="rv-hlabel">SSH 隧道</span>
                    <div className="rv-hcontrol">
                      <label className="rv-inline-label">
                        <input
                          type="checkbox"
                          checked={sshEnabled}
                          onChange={(e) => setSshEnabled(e.target.checked)}
                        />
                        <span>启用 SSH Tunnel 隧道（使用系统 OpenSSH 客户端）</span>
                      </label>
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-ssh-host">
                      跳板机
                    </label>
                    <div className="rv-hcontrol rv-hcontrol-trail">
                      <input
                        id="rv-ssh-host"
                        className="rv-conn-input mono"
                        disabled={!sshEnabled}
                        placeholder="bastion.example.com"
                        value={sshHost}
                        onChange={(e) => setSshHost(e.target.value)}
                      />
                      <div className="rv-htrail-port">
                        <label className="rv-hlabel-inline" htmlFor="rv-ssh-port">
                          端口
                        </label>
                        <input
                          id="rv-ssh-port"
                          className="rv-conn-input mono"
                          disabled={!sshEnabled}
                          placeholder="22"
                          value={sshPort}
                          onChange={(e) => setSshPort(e.target.value)}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-ssh-user">
                      SSH 用户名
                    </label>
                    <div className="rv-hcontrol">
                      <input
                        id="rv-ssh-user"
                        className="rv-conn-input mono"
                        disabled={!sshEnabled}
                        placeholder="ubuntu"
                        value={sshUsername}
                        onChange={(e) => setSshUsername(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-ssh-auth">
                      认证方式
                    </label>
                    <div className="rv-hcontrol">
                      <select
                        id="rv-ssh-auth"
                        className="rv-conn-input"
                        disabled={!sshEnabled}
                        value={sshAuthMethod}
                        onChange={(e) => setSshAuthMethod(e.target.value as SshAuthMethodDto)}
                      >
                        <option value="key_file">私钥文件 (Identity File)</option>
                        <option value="keyring_pem">OS Keyring 私钥</option>
                        <option value="user_pass">SSH 密码 (OS Keyring)</option>
                        <option value="agent">SSH Agent</option>
                      </select>
                    </div>
                  </div>

                  {(sshAuthMethod === 'key_file' || sshAuthMethod === 'keyring_pem') && (
                    <>
                      <div className="rv-hrow">
                        <label className="rv-hlabel" htmlFor="rv-ssh-keyfile">
                          私钥路径
                        </label>
                        <div className="rv-hcontrol rv-hcontrol-stack">
                          <div className="rv-hcontrol-file">
                            <input
                              id="rv-ssh-keyfile"
                              className="rv-conn-input mono"
                              disabled={!sshEnabled}
                              placeholder={
                                hasSavedSshKeyRef
                                  ? '已导入 OS Keyring（留空保留）'
                                  : '~/.ssh/id_ed25519'
                              }
                              value={sshKeyFilePath}
                              onChange={(e) => setSshKeyFilePath(e.target.value)}
                            />
                            <button
                              type="button"
                              className="rv-conn-btn rv-conn-btn-field rv-hfile-btn"
                              disabled={!sshEnabled}
                              onClick={() => void handlePickFile('sshKeyFile')}
                            >
                              <IconFolder size={12} />
                              <span>选择</span>
                            </button>
                          </div>
                          {hasSavedSshKeyRef && (
                            <span className="rv-field-hint ok">Keyring 已保存私钥引用</span>
                          )}
                          {sshKeyFilePath.trim() && (
                            <label className="rv-inline-label" style={{ marginTop: 2 }}>
                              <input
                                type="checkbox"
                                disabled={!sshEnabled}
                                checked={importSshKeyToKeyring}
                                onChange={(e) => setImportSshKeyToKeyring(e.target.checked)}
                              />
                              <span>将私钥内容安全导入 OS Keyring（不暴露给前端）</span>
                            </label>
                          )}
                        </div>
                      </div>

                      <div className="rv-hrow">
                        <label className="rv-hlabel" htmlFor="rv-ssh-passphrase">
                          私钥口令
                        </label>
                        <div className="rv-hcontrol rv-hcontrol-stack">
                          <input
                            id="rv-ssh-passphrase"
                            className="rv-conn-input mono"
                            type="password"
                            disabled={!sshEnabled}
                            placeholder={
                              hasSavedSshPassRef
                                ? '留空保持已保存口令（仅存 OS Keyring）'
                                : '无口令请留空（仅存 OS Keyring）'
                            }
                            value={sshPassphrase}
                            onChange={(e) => setSshPassphrase(e.target.value)}
                          />
                          {hasSavedSshPassRef && (
                            <span className="rv-field-hint ok">Keyring 已保存口令</span>
                          )}
                        </div>
                      </div>
                    </>
                  )}

                  {sshAuthMethod === 'user_pass' && (
                    <div className="rv-hrow">
                      <label className="rv-hlabel" htmlFor="rv-ssh-pass">
                        SSH 密码
                      </label>
                      <div className="rv-hcontrol rv-hcontrol-stack">
                        <input
                          id="rv-ssh-pass"
                          className="rv-conn-input mono"
                          type="password"
                          disabled={!sshEnabled}
                          placeholder={
                            hasSavedSshSecretRef
                              ? '留空保持已保存密码（仅存 OS Keyring）'
                              : '••••••••（仅存 OS Keyring）'
                          }
                          value={sshPassword}
                          onChange={(e) => setSshPassword(e.target.value)}
                        />
                        {hasSavedSshSecretRef && (
                          <span className="rv-field-hint ok">Keyring 已保存 SSH 密码</span>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-ssh-keepalive">
                      Keepalive
                    </label>
                    <div className="rv-hcontrol rv-hcontrol-split">
                      <input
                        id="rv-ssh-keepalive"
                        className="rv-conn-input mono"
                        style={{ width: 92 }}
                        disabled={!sshEnabled}
                        value={sshKeepaliveSecs}
                        onChange={(e) => setSshKeepaliveSecs(e.target.value)}
                      />
                      <span className="rv-field-hint">秒</span>
                      <label className="rv-inline-label" style={{ marginLeft: 14 }}>
                        <input
                          type="checkbox"
                          disabled={!sshEnabled}
                          checked={sshStrictHostKey}
                          onChange={(e) => setSshStrictHostKey(e.target.checked)}
                        />
                        <span>StrictHostKeyChecking</span>
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'proxy' && engineSpec.supportsNetwork && (
                <div className="rv-conn-hform">
                  <div className="rv-hrow">
                    <span className="rv-hlabel">网络代理</span>
                    <div className="rv-hcontrol">
                      <label className="rv-inline-label">
                        <input
                          type="checkbox"
                          checked={proxyEnabled}
                          onChange={(e) => setProxyEnabled(e.target.checked)}
                        />
                        <span>启用网络代理（支持 HTTP CONNECT / SOCKS5）</span>
                      </label>
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-proxy-kind">
                      代理协议
                    </label>
                    <div className="rv-hcontrol">
                      <select
                        id="rv-proxy-kind"
                        className="rv-conn-input"
                        disabled={!proxyEnabled}
                        value={proxyKind}
                        onChange={(e) => {
                          const next = e.target.value as ProxyKindDto;
                          setProxyKind(next);
                          if (proxyPort === '1080' && next === 'http') setProxyPort('8080');
                          if (proxyPort === '8080' && next === 'socks5') setProxyPort('1080');
                        }}
                      >
                        <option value="socks5">SOCKS5</option>
                        <option value="http">HTTP CONNECT</option>
                      </select>
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-proxy-host">
                      代理主机
                    </label>
                    <div className="rv-hcontrol rv-hcontrol-trail">
                      <input
                        id="rv-proxy-host"
                        className="rv-conn-input mono"
                        disabled={!proxyEnabled}
                        placeholder="127.0.0.1"
                        value={proxyHost}
                        onChange={(e) => setProxyHost(e.target.value)}
                      />
                      <div className="rv-htrail-port">
                        <label className="rv-hlabel-inline" htmlFor="rv-proxy-port">
                          端口
                        </label>
                        <input
                          id="rv-proxy-port"
                          className="rv-conn-input mono"
                          disabled={!proxyEnabled}
                          placeholder={proxyKind === 'http' ? '8080' : '1080'}
                          value={proxyPort}
                          onChange={(e) => setProxyPort(e.target.value)}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-proxy-user">
                      代理用户名
                    </label>
                    <div className="rv-hcontrol">
                      <input
                        id="rv-proxy-user"
                        className="rv-conn-input mono"
                        disabled={!proxyEnabled}
                        placeholder="可选"
                        value={proxyUsername}
                        onChange={(e) => setProxyUsername(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-hrow">
                    <label className="rv-hlabel" htmlFor="rv-proxy-pass">
                      代理密码
                    </label>
                    <div className="rv-hcontrol rv-hcontrol-stack">
                      <input
                        id="rv-proxy-pass"
                        className="rv-conn-input mono"
                        type="password"
                        disabled={!proxyEnabled}
                        placeholder={
                          hasSavedProxyAuthRef
                            ? '留空保持已保存密码（仅存 OS Keyring）'
                            : '••••••••（仅存 OS Keyring）'
                        }
                        value={proxyPassword}
                        onChange={(e) => setProxyPassword(e.target.value)}
                      />
                      {hasSavedProxyAuthRef && (
                        <span className="rv-field-hint ok">Keyring 已保存代理密码</span>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Expandable Diagnostic Details Strip (only when user clicks "详情") */}
              {testResult && showDiagDetail && (
                <div
                  className={`rv-conn-diag-drawer ${testResult.ok ? 'is-ok' : 'is-fail'}`}
                  role="region"
                  aria-label="连接诊断详情"
                >
                  {testResult.ok ? (
                    <div className="rv-conn-diag-line mono">
                      {testResult.serverVersion ? `${testResult.serverVersion} · ` : ''}
                      发现 {testResult.databases.length} 个数据库 · {testResult.schemas.length} 个
                      Schema
                    </div>
                  ) : (
                    testResult.diagnostic && (
                      <>
                        <div className="rv-conn-diag-line mono">
                          [{testResult.diagnostic.code}] {testResult.diagnostic.detail}
                        </div>
                        {testResult.diagnostic.suggestions.length > 0 && (
                          <ul className="rv-conn-diag-suggestions">
                            {testResult.diagnostic.suggestions.map((s, idx) => (
                              <li key={idx}>{s}</li>
                            ))}
                          </ul>
                        )}
                      </>
                    )
                  )}
                  {testResult.steps.length > 0 && (
                    <div className="rv-conn-diag-steps mono">
                      {testResult.steps.map((st) => (
                        <span
                          key={st.stage}
                          className={st.ok ? 'ok' : 'danger'}
                          title={st.message}
                        >
                          {st.ok ? '✓' : '✗'} {st.stage} {st.latencyMs}ms
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {error && <div className="rv-conn-inline-error mono">{error}</div>}
            </div>

            {/* Step 2 Footer with Inline Test Feedback */}
            <div className="rv-conn-footer">
              <div className="rv-conn-footer-left">
                <button
                  type="button"
                  className="rv-conn-btn"
                  disabled={
                    testing ||
                    submitting ||
                    (engineSpec.supportsNetwork ? !host.trim() : !database.trim())
                  }
                  onClick={() => void handleTestConnection()}
                >
                  <IconRefresh size={12} className={testing ? 'rv-spin' : undefined} />
                  <span>{testing ? '测试中...' : '测试连接'}</span>
                </button>

                {/* Inline Test Status */}
                <div className="rv-conn-test-status" role="status" aria-live="polite">
                  {testing && <span className="rv-conn-status-muted">正在检测连通性...</span>}
                  {!testing && testResult?.ok && (
                    <span className="rv-conn-status-ok">
                      <IconCheck size={12} />
                      <span className="rv-truncate">
                        已连接 · {testResult.latencyMs}ms
                        {testResult.serverVersion ? ` (${testResult.serverVersion})` : ''}
                      </span>
                      {hasDiagExtra && (
                        <button
                          type="button"
                          className="rv-conn-status-link"
                          onClick={() => setShowDiagDetail((v) => !v)}
                        >
                          {showDiagDetail ? '收起' : '详情'}
                        </button>
                      )}
                    </span>
                  )}
                  {!testing && testResult && !testResult.ok && (
                    <span className="rv-conn-status-fail">
                      <IconAlertTriangle size={12} />
                      <span
                        className="rv-truncate"
                        title={
                          testResult.diagnostic?.detail ??
                          testResult.diagnostic?.summary ??
                          '连接测试失败'
                        }
                      >
                        {testResult.diagnostic?.summary ?? '连接失败'}
                      </span>
                      {hasDiagExtra && (
                        <button
                          type="button"
                          className="rv-conn-status-link"
                          onClick={() => setShowDiagDetail((v) => !v)}
                        >
                          {showDiagDetail ? '收起' : '详情'}
                        </button>
                      )}
                    </span>
                  )}
                </div>
              </div>

              <div className="rv-conn-footer-right">
                {canChangeEngine && !isEdit && (
                  <button
                    type="button"
                    className="rv-conn-btn"
                    onClick={() => {
                      setStep2UriOpen(false);
                      setError(null);
                      setStep('select-engine');
                    }}
                  >
                    上一步
                  </button>
                )}
                <button type="button" className="rv-conn-btn" onClick={onClose}>
                  取消
                </button>
                <button
                  type="submit"
                  className="rv-conn-btn rv-conn-btn-primary"
                  disabled={submitting}
                >
                  <IconPlug size={12} />
                  <span>
                    {submitting
                      ? '校验保存中...'
                      : isEdit
                        ? '保存修改'
                        : '好'}
                  </span>
                </button>
              </div>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
