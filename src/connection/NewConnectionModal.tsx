import React, { useMemo, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconEye,
  IconEyeOff,
  IconLock,
  IconRefresh,
  IconRivetMark,
  IconStar,
  IconX,
  IconZap,
} from '../components/Icons';
import {
  NvBrandMysql,
  NvBrandPostgres,
  NvBrandSqlite,
  NvMiniPlug,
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
  DATABASE_ENGINES,
  getEngineSpec,
} from './engineRegistry';

const RECENT_ENGINES_STORAGE_KEY = 'rivet.recentConnectionEngines.v1';
const NAVICAT_ENGINE_ORDER: ReadonlyArray<EngineKind> = ['mysql', 'postgres', 'sqlite'];

function loadRecentEngines(fallback: EngineKind): EngineKind[] {
  try {
    const raw = window.localStorage.getItem(RECENT_ENGINES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(
          (v): v is EngineKind => v === 'mysql' || v === 'postgres' || v === 'sqlite',
        );
        if (valid.length > 0) return valid.slice(0, 3);
      }
    }
  } catch {
    // ignore storage errors
  }
  return [fallback];
}

function recordRecentEngine(kind: EngineKind): void {
  try {
    const existing = loadRecentEngines(kind).filter((k) => k !== kind);
    const next = [kind, ...existing].slice(0, 3);
    window.localStorage.setItem(RECENT_ENGINES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

export interface NewConnectionModalProps {
  mode?: 'create' | 'edit' | 'duplicate';
  initialConnection?: ConnectionView;
  initialGeneration?: number;
  existingGroups?: string[];
  onCreated: (conn: ConnectionView, generation: number) => void;
  onClose: () => void;
}

type WizardStep = 'select-engine' | 'config';
type ConfigTab = 'general' | 'advanced' | 'tls' | 'ssh' | 'proxy';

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

  const initialEngine: EngineKind = initialConnection?.engine ?? 'mysql';
  const initialEngineSpec = getEngineSpec(initialEngine);

  // Two-step wizard state: create starts at Step 1; edit/duplicate starts at Step 2
  const [step, setStep] = useState<WizardStep>(
    isEdit || isDuplicate ? 'config' : 'select-engine',
  );
  const [recentEngines, setRecentEngines] = useState<EngineKind[]>(() =>
    loadRecentEngines(initialEngine),
  );
  const [checkedEngines, setCheckedEngines] = useState<EngineKind[]>([]);
  const [pickerViewMode, setPickerViewMode] = useState<'grid' | 'list'>('grid');
  const [selectedPickerSection, setSelectedPickerSection] = useState<'recent' | 'all'>('recent');
  const [engineSearch, setEngineSearch] = useState('');

  // Step 1 & Step 2 URI panel state
  const [step1UriOpen, setStep1UriOpen] = useState(false);
  const [step2UriOpen, setStep2UriOpen] = useState(false);
  const [rawUri, setRawUri] = useState('');
  const [uriParsing, setUriParsing] = useState(false);
  const [uriNotice, setUriNotice] = useState<string | null>(null);
  const [uriCopied, setUriCopied] = useState(false);

  // Step 2 active tab & SQLite file mode
  const [activeTab, setActiveTab] = useState<ConfigTab>('general');
  const [sqliteFileMode, setSqliteFileMode] = useState<'existing' | 'create'>('existing');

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

  const orderedEngines = useMemo(
    () =>
      NAVICAT_ENGINE_ORDER.map((id) => DATABASE_ENGINES.find((item) => item.id === id)).filter(
        (item): item is (typeof DATABASE_ENGINES)[number] => Boolean(item),
      ),
    [],
  );

  const filteredEngines = useMemo(() => {
    const kw = engineSearch.trim().toLowerCase();
    return orderedEngines.filter((item) => {
      if (checkedEngines.length > 0 && !checkedEngines.includes(item.id)) return false;
      if (!kw) return true;
      return (
        item.name.toLowerCase().includes(kw) ||
        item.id.toLowerCase().includes(kw) ||
        item.keywords.some((k) => k.toLowerCase().includes(kw))
      );
    });
  }, [orderedEngines, checkedEngines, engineSearch]);

  const filteredRecentEngines = useMemo(() => {
    const visibleIds = new Set(filteredEngines.map((e) => e.id));
    return recentEngines
      .filter((id) => visibleIds.has(id))
      .map((id) => orderedEngines.find((e) => e.id === id))
      .filter((item): item is (typeof DATABASE_ENGINES)[number] => Boolean(item));
  }, [recentEngines, filteredEngines, orderedEngines]);

  const toggleCheckedEngine = (id: EngineKind) => {
    setCheckedEngines((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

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
      recordRecentEngine(next);
      setRecentEngines(loadRecentEngines(next));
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
    ? `编辑连接 (${engineSpec.name})`
    : isDuplicate
      ? `复制连接 (${engineSpec.name})`
      : step === 'select-engine'
        ? '新建连接'
        : `新建连接 (${engineSpec.name})`;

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
            {step === 'select-engine' ? (
              <NvMiniPlug size={14} />
            ) : (
              renderBrandEmblem(engine, 16)
            )}
            <span>{modalTitle}</span>
          </div>
          <div className="rv-conn-header-right">
            <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭">
              <IconX size={14} />
            </button>
          </div>
        </div>

        {/* ===================== STEP 1: SELECT ENGINE (1:1 Navicat 17) ===================== */}
        {step === 'select-engine' && (
          <>
            <div className="rv-conn-picker-layout">
              {/* Left Filter Sidebar ("连接筛选") */}
              <aside className="rv-conn-nv-filter" aria-label="连接筛选">
                <div className="rv-conn-nv-filter-title">连接筛选</div>
                <div className="rv-conn-nv-filter-list">
                  {orderedEngines.map((item) => {
                    const checked = checkedEngines.includes(item.id);
                    return (
                      <label key={item.id} className="rv-conn-nv-filter-row">
                        <input
                          type="checkbox"
                          className="rv-conn-nv-checkbox"
                          checked={checked}
                          onChange={() => toggleCheckedEngine(item.id)}
                        />
                        <span className="rv-conn-nv-filter-icon">
                          {renderBrandEmblem(item.id, 16)}
                        </span>
                        <span className="rv-truncate">{item.name}</span>
                      </label>
                    );
                  })}
                </div>
              </aside>

              {/* Right Main Pane ("选择一个连接类型:") */}
              <div className="rv-conn-picker-main">
                <div className="rv-conn-nv-toolbar">
                  <span className="rv-conn-nv-prompt">选择一个连接类型:</span>
                  <div className="rv-conn-nv-toolbar-right">
                    <div className="rv-conn-view-toggle" role="group" aria-label="视图切换">
                      <button
                        type="button"
                        className={`rv-conn-view-btn ${pickerViewMode === 'grid' ? 'is-active' : ''}`}
                        title="图标视图"
                        aria-label="图标视图"
                        aria-pressed={pickerViewMode === 'grid'}
                        onClick={() => setPickerViewMode('grid')}
                      >
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                          <rect x="1.5" y="1.5" width="4.5" height="4.5" rx="0.7" stroke="currentColor" strokeWidth="1.2" />
                          <rect x="8" y="1.5" width="4.5" height="4.5" rx="0.7" stroke="currentColor" strokeWidth="1.2" />
                          <rect x="1.5" y="8" width="4.5" height="4.5" rx="0.7" stroke="currentColor" strokeWidth="1.2" />
                          <rect x="8" y="8" width="4.5" height="4.5" rx="0.7" stroke="currentColor" strokeWidth="1.2" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className={`rv-conn-view-btn ${pickerViewMode === 'list' ? 'is-active' : ''}`}
                        title="列表视图"
                        aria-label="列表视图"
                        aria-pressed={pickerViewMode === 'list'}
                        onClick={() => setPickerViewMode('list')}
                      >
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                          <path d="M2 3.2h10M2 7h10M2 10.8h10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                        </svg>
                      </button>
                    </div>
                    <div className="rv-conn-nv-search">
                      <input
                        className="rv-conn-nv-search-input"
                        placeholder="搜索"
                        aria-label="搜索连接类型"
                        value={engineSearch}
                        onChange={(e) => setEngineSearch(e.target.value)}
                      />
                      {engineSearch && (
                        <button
                          type="button"
                          className="rv-conn-nv-search-clear"
                          aria-label="清空搜索"
                          onClick={() => setEngineSearch('')}
                        >
                          <IconX size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="rv-conn-nv-body" role="listbox" aria-label="选择数据库引擎">
                  {filteredEngines.length > 0 ? (
                    <>
                      {filteredEngines.length > 4 && filteredRecentEngines.length > 0 && (
                        <section className="rv-conn-nv-section">
                          <div className="rv-conn-nv-section-title">最近使用过的</div>
                          <div
                            className={
                              pickerViewMode === 'grid'
                                ? 'rv-conn-nv-grid'
                                : 'rv-conn-nv-list'
                            }
                          >
                            {filteredRecentEngines.map((item) => {
                              const isSelected =
                                engine === item.id && selectedPickerSection === 'recent';
                              return (
                                <button
                                  key={`recent-${item.id}`}
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  data-engine={item.id}
                                  className={`${
                                    pickerViewMode === 'grid'
                                      ? 'rv-conn-nv-tile'
                                      : 'rv-conn-nv-list-row'
                                  } ${isSelected ? 'is-selected' : ''}`}
                                  onClick={() => {
                                    setSelectedPickerSection('recent');
                                    applyEngineSelection(item.id, false);
                                  }}
                                  onDoubleClick={() => {
                                    setSelectedPickerSection('recent');
                                    applyEngineSelection(item.id, true);
                                  }}
                                >
                                  {renderBrandEmblem(item.id, pickerViewMode === 'grid' ? 44 : 17)}
                                  <span className="rv-conn-nv-item-label">{item.name}</span>
                                </button>
                              );
                            })}
                          </div>
                        </section>
                      )}

                      <section className="rv-conn-nv-section">
                        <div className="rv-conn-nv-section-title">
                          {filteredEngines.length > 4 ? '全部' : '数据库引擎'}
                        </div>
                        <div
                          className={
                            pickerViewMode === 'grid'
                              ? 'rv-conn-nv-grid'
                              : 'rv-conn-nv-list'
                          }
                        >
                          {filteredEngines.map((item) => {
                            const showRecent =
                              filteredEngines.length > 4 && filteredRecentEngines.length > 0;
                            const isSelected =
                              engine === item.id &&
                              (!showRecent ||
                                selectedPickerSection === 'all' ||
                                filteredRecentEngines.every((r) => r.id !== item.id));
                            return (
                              <button
                                key={`all-${item.id}`}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                data-engine={item.id}
                                className={`${
                                  pickerViewMode === 'grid'
                                    ? 'rv-conn-nv-tile'
                                    : 'rv-conn-nv-list-row'
                                } ${isSelected ? 'is-selected' : ''}`}
                                onClick={() => {
                                  setSelectedPickerSection('all');
                                  applyEngineSelection(item.id, false);
                                }}
                                onDoubleClick={() => {
                                  setSelectedPickerSection('all');
                                  applyEngineSelection(item.id, true);
                                }}
                              >
                                {renderBrandEmblem(item.id, pickerViewMode === 'grid' ? 44 : 17)}
                                <span className="rv-conn-nv-item-label">{item.name}</span>
                              </button>
                            );
                          })}
                        </div>
                      </section>
                    </>
                  ) : (
                    <div className="rv-conn-empty-state">
                      <span>无匹配的连接类型</span>
                      {(checkedEngines.length > 0 || engineSearch) && (
                        <button
                          type="button"
                          className="rv-conn-nv-btn"
                          onClick={() => {
                            setCheckedEngines([]);
                            setEngineSearch('');
                          }}
                        >
                          重置筛选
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
                    placeholder="mysql://user@127.0.0.1:3306/db 或 postgres://... 或 sqlite:///path/to.db"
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

            {/* Step 1 Footer (Navicat Native Order: Left URI Button, Right [下一步] [取消]) */}
            <div className="rv-conn-footer is-picker-footer">
              <div className="rv-conn-footer-left">
                <button
                  type="button"
                  className={`rv-conn-nv-btn is-uri-btn ${step1UriOpen ? 'is-active' : ''}`}
                  onClick={() => {
                    setStep1UriOpen((open) => !open);
                    setError(null);
                  }}
                >
                  通过 URI 新建连接...
                </button>
              </div>
              <div className="rv-conn-footer-right">
                <button
                  type="button"
                  className="rv-conn-nv-btn is-next-btn"
                  onClick={() => applyEngineSelection(engine, true)}
                >
                  下一步
                </button>
                <button type="button" className="rv-conn-nv-btn" onClick={onClose}>
                  取消
                </button>
              </div>
            </div>
          </>
        )}

        {/* ===================== STEP 2: CONFIGURE CONNECTION (1:1 Navicat 17) ===================== */}
        {step === 'config' && (
          <form className="rv-conn-config-shell" onSubmit={(e) => void handleSubmit(e)}>
            {/* Classic Navicat Flat Top Tab Strip */}
            <div className="rv-conn-nv-tabs" role="tablist" aria-label="连接配置分页">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'general'}
                className={`rv-conn-nv-tab ${activeTab === 'general' ? 'is-active' : ''}`}
                onClick={() => setActiveTab('general')}
              >
                <span>常规</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'advanced'}
                className={`rv-conn-nv-tab ${activeTab === 'advanced' ? 'is-active' : ''}`}
                onClick={() => setActiveTab('advanced')}
              >
                <span>高级</span>
                {(environment !== 'DEV' || Boolean(groupName.trim()) || readOnly || favorite) && (
                  <span className="rv-tab-dot" />
                )}
              </button>
              {engineSpec.supportsNetwork && (
                <>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'tls'}
                    className={`rv-conn-nv-tab ${activeTab === 'tls' ? 'is-active' : ''}`}
                    onClick={() => setActiveTab('tls')}
                  >
                    <span>SSL</span>
                    {tlsMode !== 'disable' && <span className="rv-tab-dot" />}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'ssh'}
                    className={`rv-conn-nv-tab ${activeTab === 'ssh' ? 'is-active' : ''}`}
                    onClick={() => setActiveTab('ssh')}
                  >
                    <span>SSH</span>
                    {sshEnabled && <span className="rv-tab-dot" />}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'proxy'}
                    className={`rv-conn-nv-tab ${activeTab === 'proxy' ? 'is-active' : ''}`}
                    onClick={() => setActiveTab('proxy')}
                  >
                    <span>代理</span>
                    {proxyEnabled && <span className="rv-tab-dot" />}
                  </button>
                </>
              )}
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
                    className="rv-conn-nv-btn"
                    style={{ height: 24, minWidth: 56, padding: '0 8px' }}
                    onClick={() => void handleCopyGeneratedUri()}
                  >
                    {uriCopied ? <IconCheck size={11} /> : <IconCopy size={11} />}
                    <span style={{ marginLeft: 4 }}>{uriCopied ? '已复制' : '复制'}</span>
                  </button>
                </div>
                <div className="rv-conn-uri-panel-row">
                  <span className="rv-conn-uri-panel-label">粘贴覆盖</span>
                  <input
                    className="rv-conn-nv-input mono"
                    style={{ flex: 1 }}
                    placeholder="mysql:// / postgres:// / sqlite:///"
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
                    className="rv-conn-nv-btn"
                    style={{ height: 24, minWidth: 56, padding: '0 8px' }}
                    disabled={uriParsing || !rawUri.trim()}
                    onClick={() => void handleParseUri(false)}
                  >
                    <IconZap size={11} />
                    <span style={{ marginLeft: 3 }}>{uriParsing ? '解析中' : '解析'}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Pure-White Navicat Step 2 Body (Persistent Topology Diagram + Unified Tab Forms) */}
            <div className="rv-conn-form-body is-nv-step2-body">
              {/* Persistent Navicat Minimalist Topology Diagram across ALL tabs */}
              <div
                className={`rv-conn-nv-diagram ${testResult?.ok ? 'is-connected' : ''}`}
                aria-hidden="true"
              >
                <div className="rv-conn-nv-node">
                  <span className="rv-conn-nv-node-icon">
                    <IconRivetMark size={26} />
                  </span>
                  <span className="rv-conn-nv-node-label">Rivet</span>
                </div>

                <span className="rv-conn-nv-wire" />

                {engineSpec.supportsNetwork && (sshEnabled || proxyEnabled) && (
                  <>
                    <div className="rv-conn-nv-node is-hop">
                      <span className="rv-conn-nv-hop-badge mono">
                        {sshEnabled && proxyEnabled ? 'SSH+代理' : sshEnabled ? 'SSH' : '代理'}
                      </span>
                    </div>
                    <span className="rv-conn-nv-wire" />
                  </>
                )}

                <div className="rv-conn-nv-node">
                  <span className="rv-conn-nv-node-icon">
                    <svg width="26" height="26" viewBox="0 0 28 28" fill="none">
                      <ellipse cx="14" cy="7.2" rx="8.5" ry="3.2" stroke="currentColor" strokeWidth="1.5" />
                      <path d="M5.5 7.2v13.6c0 1.77 3.8 3.2 8.5 3.2s8.5-1.43 8.5-3.2V7.2" stroke="currentColor" strokeWidth="1.5" />
                      <path d="M5.5 11.8c0 1.7 3.8 3.1 8.5 3.1s8.5-1.4 8.5-3.1" stroke="currentColor" strokeWidth="1.3" />
                      <path d="M5.5 16.4c0 1.7 3.8 3.1 8.5 3.1s8.5-1.4 8.5-3.1" stroke="currentColor" strokeWidth="1.3" />
                    </svg>
                  </span>
                  <span className="rv-conn-nv-node-label">数据库</span>
                </div>
              </div>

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
                <div className="rv-conn-nv-form">
                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-conn-name">
                      连接名称:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-conn-name"
                        className="rv-conn-nv-input"
                        placeholder={engineSpec.namePlaceholder}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        autoFocus
                      />
                    </div>
                  </div>

                  <div className="rv-conn-nv-gap" />

                  {engineSpec.supportsNetwork ? (
                    <>
                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-conn-host">
                          主机:
                        </label>
                        <div className="rv-conn-nv-ctrl">
                          <input
                            id="rv-conn-host"
                            className="rv-conn-nv-input"
                            placeholder="localhost"
                            value={host}
                            onChange={(e) => setHost(e.target.value)}
                          />
                        </div>
                      </div>

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-conn-port">
                          端口:
                        </label>
                        <div className="rv-conn-nv-ctrl">
                          <input
                            id="rv-conn-port"
                            className="rv-conn-nv-input is-short"
                            placeholder={engineSpec.defaultPort}
                            value={port}
                            onChange={(e) => setPort(e.target.value)}
                          />
                        </div>
                      </div>

                      {engine === 'postgres' && (
                        <div className="rv-conn-nv-row">
                          <label className="rv-conn-nv-label" htmlFor="rv-conn-database">
                            初始数据库:
                          </label>
                          <div className="rv-conn-nv-ctrl">
                            <input
                              id="rv-conn-database"
                              className="rv-conn-nv-input"
                              list="rv-db-discovery-list"
                              placeholder="postgres"
                              value={database}
                              onChange={(e) => setDatabase(e.target.value)}
                            />
                            <datalist id="rv-db-discovery-list">
                              {discoveredDbs.map((db) => (
                                <option key={db} value={db} />
                              ))}
                            </datalist>
                          </div>
                        </div>
                      )}

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-conn-user">
                          用户名:
                        </label>
                        <div className="rv-conn-nv-ctrl">
                          <input
                            id="rv-conn-user"
                            className="rv-conn-nv-input is-medium"
                            placeholder={engineSpec.defaultUsername}
                            value={username}
                            onChange={(e) => setUsername(e.target.value)}
                          />
                        </div>
                      </div>

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-conn-pass">
                          密码:
                        </label>
                        <div className="rv-conn-nv-ctrl">
                          <div className="rv-conn-nv-pass-wrap is-medium">
                            <input
                              id="rv-conn-pass"
                              className="rv-conn-nv-input"
                              type={showPassword ? 'text' : 'password'}
                              title="密码仅安全存储于系统 Keyring，不写入明文配置"
                              placeholder={
                                isEdit || isDuplicate ? '留空保留已保存密码' : ''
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
                              {showPassword ? <IconEyeOff size={13} /> : <IconEye size={13} />}
                            </button>
                          </div>
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="rv-conn-nv-row is-top-align">
                        <span className="rv-conn-nv-label">类型:</span>
                        <div className="rv-conn-nv-radio-stack" role="radiogroup" aria-label="SQLite 文件模式">
                          <label className="rv-conn-nv-radio">
                            <input
                              type="radio"
                              name="sqlite-file-mode"
                              checked={sqliteFileMode === 'existing'}
                              disabled={isDefaultSqliteEdit}
                              onChange={() => setSqliteFileMode('existing')}
                            />
                            <span>现有的数据库文件</span>
                          </label>
                          <label className="rv-conn-nv-radio">
                            <input
                              type="radio"
                              name="sqlite-file-mode"
                              checked={sqliteFileMode === 'create'}
                              disabled={isDefaultSqliteEdit}
                              onChange={() => setSqliteFileMode('create')}
                            />
                            <span>新建 SQLite 3</span>
                          </label>
                        </div>
                      </div>

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-conn-database">
                          数据库文件:
                        </label>
                        <div className="rv-conn-nv-ctrl is-split">
                          <input
                            id="rv-conn-database"
                            className="rv-conn-nv-input"
                            style={{ flex: 1 }}
                            placeholder={engineSpec.databasePlaceholder}
                            value={database}
                            readOnly={isDefaultSqliteEdit}
                            onChange={(e) => setDatabase(e.target.value)}
                            required={engineSpec.databaseRequired}
                          />
                          <button
                            type="button"
                            className="rv-conn-nv-ellipsis-btn"
                            title={sqliteFileMode === 'create' ? '选择新建文件路径' : '选择现有数据库文件'}
                            aria-label="选择数据库文件"
                            disabled={isDefaultSqliteEdit}
                            onClick={() => void handlePickFile('sqliteDb', sqliteFileMode === 'create')}
                          >
                            ...
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              {activeTab === 'advanced' && (
                <div className="rv-conn-nv-form">
                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-conn-group">
                      所属分组:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-conn-group"
                        className="rv-conn-nv-input"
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

                  <div className="rv-conn-nv-row">
                    <span className="rv-conn-nv-label">环境标签:</span>
                    <div className="rv-conn-nv-ctrl">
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
                            <span>默认只读保护</span>
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {engine === 'mysql' && (
                    <div className="rv-conn-nv-row">
                      <label className="rv-conn-nv-label" htmlFor="rv-conn-database-adv">
                        默认数据库:
                      </label>
                      <div className="rv-conn-nv-ctrl is-split">
                        <input
                          id="rv-conn-database-adv"
                          className="rv-conn-nv-input"
                          style={{ flex: 1 }}
                          list="rv-db-discovery-list-adv"
                          placeholder="留空连接整个实例"
                          value={database}
                          onChange={(e) => setDatabase(e.target.value)}
                        />
                        <button
                          type="button"
                          className="rv-conn-nv-ellipsis-btn"
                          title="测试并拉取数据库列表"
                          aria-label="获取数据库列表"
                          disabled={testing || !host.trim()}
                          onClick={() => void handleTestConnection()}
                        >
                          ...
                        </button>
                        <datalist id="rv-db-discovery-list-adv">
                          {discoveredDbs.map((db) => (
                            <option key={db} value={db} />
                          ))}
                        </datalist>
                      </div>
                    </div>
                  )}

                  {engineSpec.supportsSchema && (
                    <div className="rv-conn-nv-row">
                      <label className="rv-conn-nv-label" htmlFor="rv-conn-schema">
                        默认 Schema:
                      </label>
                      <div className="rv-conn-nv-ctrl">
                        <input
                          id="rv-conn-schema"
                          className="rv-conn-nv-input"
                          list="rv-schema-discovery-list"
                          placeholder="public"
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

                  <div className="rv-conn-nv-check-row">
                    <label className="rv-conn-nv-check">
                      <input
                        type="checkbox"
                        checked={environment === 'PROD' ? true : readOnly}
                        disabled={environment === 'PROD'}
                        onChange={(e) => setReadOnly(e.target.checked)}
                      />
                      <span>启用只读安全模式</span>
                    </label>
                  </div>

                  <div className="rv-conn-nv-check-row">
                    <label className="rv-conn-nv-check">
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
              )}

              {activeTab === 'tls' && engineSpec.supportsNetwork && (() => {
                const sslOn = tlsMode !== 'disable';
                return (
                  <div className="rv-conn-nv-form">
                    <div className="rv-conn-nv-check-row">
                      <label className="rv-conn-nv-check">
                        <input
                          type="checkbox"
                          checked={sslOn}
                          onChange={(e) =>
                            setTlsMode(e.target.checked ? 'require' : 'disable')
                          }
                        />
                        <span>使用 SSL</span>
                      </label>
                    </div>

                    <fieldset className={`rv-conn-nv-fieldset ${!sslOn ? 'is-disabled' : ''}`}>
                      <legend>验证</legend>

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-tls-mode">
                          验证模式:
                        </label>
                        <div className="rv-conn-nv-ctrl">
                          <select
                            id="rv-tls-mode"
                            className="rv-conn-nv-input is-medium"
                            disabled={!sslOn}
                            value={sslOn ? tlsMode : 'require'}
                            onChange={(e) => setTlsMode(e.target.value as TlsModeDto)}
                          >
                            <option value="prefer">优先加密 (Prefer)</option>
                            <option value="require">强制加密 (Require)</option>
                            <option value="verifyCa">验证 CA 证书 (Verify CA)</option>
                            <option value="verifyFull">完全验证主机名 (Verify Full)</option>
                          </select>
                        </div>
                      </div>

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-tls-key">
                          客户端密钥:
                        </label>
                        <div className="rv-conn-nv-ctrl is-split">
                          <input
                            id="rv-tls-key"
                            className="rv-conn-nv-input"
                            style={{ flex: 1 }}
                            disabled={!sslOn}
                            placeholder={hasSavedTlsKeyRef ? '已保存至系统 Keyring' : ''}
                            value={clientKeyPath}
                            onChange={(e) => setClientKeyPath(e.target.value)}
                          />
                          <button
                            type="button"
                            className="rv-conn-nv-ellipsis-btn"
                            disabled={!sslOn}
                            aria-label="选择客户端密钥"
                            onClick={() => void handlePickFile('tlsClientKey')}
                          >
                            ...
                          </button>
                        </div>
                      </div>

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-tls-cert">
                          客户端证书:
                        </label>
                        <div className="rv-conn-nv-ctrl is-split">
                          <input
                            id="rv-tls-cert"
                            className="rv-conn-nv-input"
                            style={{ flex: 1 }}
                            disabled={!sslOn}
                            value={clientCertPath}
                            onChange={(e) => setClientCertPath(e.target.value)}
                          />
                          <button
                            type="button"
                            className="rv-conn-nv-ellipsis-btn"
                            disabled={!sslOn}
                            aria-label="选择客户端证书"
                            onClick={() => void handlePickFile('tlsClientCert')}
                          >
                            ...
                          </button>
                        </div>
                      </div>

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-tls-ca">
                          CA 证书:
                        </label>
                        <div className="rv-conn-nv-ctrl is-split">
                          <input
                            id="rv-tls-ca"
                            className="rv-conn-nv-input"
                            style={{ flex: 1 }}
                            disabled={!sslOn}
                            value={caCertPath}
                            onChange={(e) => setCaCertPath(e.target.value)}
                          />
                          <button
                            type="button"
                            className="rv-conn-nv-ellipsis-btn"
                            disabled={!sslOn}
                            aria-label="选择 CA 证书"
                            onClick={() => void handlePickFile('tlsCaCert')}
                          >
                            ...
                          </button>
                        </div>
                      </div>

                      {sslOn && clientKeyPath.trim() && (
                        <div className="rv-conn-nv-row">
                          <span className="rv-conn-nv-label" />
                          <div className="rv-conn-nv-ctrl">
                            <label className="rv-conn-nv-check">
                              <input
                                type="checkbox"
                                checked={importTlsKeyToKeyring}
                                onChange={(e) => setImportTlsKeyToKeyring(e.target.checked)}
                              />
                              <span>导入私钥至系统 Keyring</span>
                            </label>
                          </div>
                        </div>
                      )}
                    </fieldset>
                  </div>
                );
              })()}

              {activeTab === 'ssh' && engineSpec.supportsNetwork && (
                <div className={`rv-conn-nv-form ${!sshEnabled ? 'has-disabled-fields' : ''}`}>
                  <div className="rv-conn-nv-check-row">
                    <label className="rv-conn-nv-check">
                      <input
                        type="checkbox"
                        checked={sshEnabled}
                        onChange={(e) => setSshEnabled(e.target.checked)}
                      />
                      <span>使用 SSH 隧道</span>
                    </label>
                  </div>

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-ssh-host">
                      主机:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-ssh-host"
                        className="rv-conn-nv-input"
                        disabled={!sshEnabled}
                        value={sshHost}
                        onChange={(e) => setSshHost(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-ssh-port">
                      端口:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-ssh-port"
                        className="rv-conn-nv-input is-short"
                        disabled={!sshEnabled}
                        value={sshPort}
                        onChange={(e) => setSshPort(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-ssh-user">
                      用户名:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-ssh-user"
                        className="rv-conn-nv-input is-medium"
                        disabled={!sshEnabled}
                        value={sshUsername}
                        onChange={(e) => setSshUsername(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-ssh-auth">
                      验证方法:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <select
                        id="rv-ssh-auth"
                        className="rv-conn-nv-input is-medium"
                        disabled={!sshEnabled}
                        value={sshAuthMethod}
                        onChange={(e) => setSshAuthMethod(e.target.value as SshAuthMethodDto)}
                      >
                        <option value="user_pass">密码</option>
                        <option value="key_file">公钥 (私钥文件)</option>
                        <option value="keyring_pem">Keyring 私钥</option>
                        <option value="agent">SSH Agent</option>
                      </select>
                    </div>
                  </div>

                  {sshAuthMethod === 'user_pass' && (
                    <div className="rv-conn-nv-row">
                      <label className="rv-conn-nv-label" htmlFor="rv-ssh-pass">
                        密码:
                      </label>
                      <div className="rv-conn-nv-ctrl">
                        <input
                          id="rv-ssh-pass"
                          className="rv-conn-nv-input is-medium"
                          type="password"
                          disabled={!sshEnabled}
                          placeholder={hasSavedSshSecretRef ? '留空保留已保存密码' : ''}
                          value={sshPassword}
                          onChange={(e) => setSshPassword(e.target.value)}
                        />
                      </div>
                    </div>
                  )}

                  {(sshAuthMethod === 'key_file' || sshAuthMethod === 'keyring_pem') && (
                    <>
                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-ssh-keyfile">
                          私钥:
                        </label>
                        <div className="rv-conn-nv-ctrl is-split">
                          <input
                            id="rv-ssh-keyfile"
                            className="rv-conn-nv-input"
                            style={{ flex: 1 }}
                            disabled={!sshEnabled}
                            placeholder={hasSavedSshKeyRef ? '已保存至系统 Keyring' : '~/.ssh/id_ed25519'}
                            value={sshKeyFilePath}
                            onChange={(e) => setSshKeyFilePath(e.target.value)}
                          />
                          <button
                            type="button"
                            className="rv-conn-nv-ellipsis-btn"
                            disabled={!sshEnabled}
                            aria-label="选择私钥文件"
                            onClick={() => void handlePickFile('sshKeyFile')}
                          >
                            ...
                          </button>
                        </div>
                      </div>

                      <div className="rv-conn-nv-row">
                        <label className="rv-conn-nv-label" htmlFor="rv-ssh-passphrase">
                          通行短语:
                        </label>
                        <div className="rv-conn-nv-ctrl">
                          <input
                            id="rv-ssh-passphrase"
                            className="rv-conn-nv-input is-medium"
                            type="password"
                            disabled={!sshEnabled}
                            placeholder={hasSavedSshPassRef ? '留空保留已保存口令' : ''}
                            value={sshPassphrase}
                            onChange={(e) => setSshPassphrase(e.target.value)}
                          />
                        </div>
                      </div>

                      {sshEnabled && sshKeyFilePath.trim() && (
                        <div className="rv-conn-nv-row">
                          <span className="rv-conn-nv-label" />
                          <div className="rv-conn-nv-ctrl">
                            <label className="rv-conn-nv-check">
                              <input
                                type="checkbox"
                                checked={importSshKeyToKeyring}
                                onChange={(e) => setImportSshKeyToKeyring(e.target.checked)}
                              />
                              <span>导入私钥至系统 Keyring</span>
                            </label>
                          </div>
                        </div>
                      )}
                    </>
                  )}

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-ssh-keepalive">
                      保持连接 (秒):
                    </label>
                    <div className="rv-conn-nv-ctrl is-split">
                      <input
                        id="rv-ssh-keepalive"
                        className="rv-conn-nv-input is-short"
                        disabled={!sshEnabled}
                        value={sshKeepaliveSecs}
                        onChange={(e) => setSshKeepaliveSecs(e.target.value)}
                      />
                      <label className="rv-conn-nv-check" style={{ marginLeft: 10 }}>
                        <input
                          type="checkbox"
                          disabled={!sshEnabled}
                          checked={sshStrictHostKey}
                          onChange={(e) => setSshStrictHostKey(e.target.checked)}
                        />
                        <span>校验主机密钥</span>
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'proxy' && engineSpec.supportsNetwork && (
                <div className={`rv-conn-nv-form ${!proxyEnabled ? 'has-disabled-fields' : ''}`}>
                  <div className="rv-conn-nv-check-row">
                    <label className="rv-conn-nv-check">
                      <input
                        type="checkbox"
                        checked={proxyEnabled}
                        onChange={(e) => setProxyEnabled(e.target.checked)}
                      />
                      <span>使用网络代理</span>
                    </label>
                  </div>

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-proxy-kind">
                      代理类型:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <select
                        id="rv-proxy-kind"
                        className="rv-conn-nv-input is-medium"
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

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-proxy-host">
                      主机:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-proxy-host"
                        className="rv-conn-nv-input"
                        disabled={!proxyEnabled}
                        placeholder="127.0.0.1"
                        value={proxyHost}
                        onChange={(e) => setProxyHost(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-proxy-port">
                      端口:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-proxy-port"
                        className="rv-conn-nv-input is-short"
                        disabled={!proxyEnabled}
                        placeholder={proxyKind === 'http' ? '8080' : '1080'}
                        value={proxyPort}
                        onChange={(e) => setProxyPort(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-proxy-user">
                      用户名:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-proxy-user"
                        className="rv-conn-nv-input is-medium"
                        disabled={!proxyEnabled}
                        value={proxyUsername}
                        onChange={(e) => setProxyUsername(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-conn-nv-row">
                    <label className="rv-conn-nv-label" htmlFor="rv-proxy-pass">
                      密码:
                    </label>
                    <div className="rv-conn-nv-ctrl">
                      <input
                        id="rv-proxy-pass"
                        className="rv-conn-nv-input is-medium"
                        type="password"
                        disabled={!proxyEnabled}
                        placeholder={hasSavedProxyAuthRef ? '留空保留已保存密码' : ''}
                        value={proxyPassword}
                        onChange={(e) => setProxyPassword(e.target.value)}
                      />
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

            {/* Step 2 Footer (1:1 Navicat Layout: [测试连接] [URI...] ... [上一步] [确定] [取消]) */}
            <div className="rv-conn-footer is-picker-footer">
              <div className="rv-conn-footer-left">
                <button
                  type="button"
                  className="rv-conn-nv-btn"
                  style={{ minWidth: 82 }}
                  disabled={
                    testing ||
                    submitting ||
                    (engineSpec.supportsNetwork ? !host.trim() : !database.trim())
                  }
                  onClick={() => void handleTestConnection()}
                >
                  {testing && <IconRefresh size={11} className="rv-spin" />}
                  <span>{testing ? '测试中...' : '测试连接'}</span>
                </button>

                <button
                  type="button"
                  className={`rv-conn-nv-btn ${step2UriOpen ? 'is-active' : ''}`}
                  style={{ minWidth: 64 }}
                  onClick={() => {
                    setStep2UriOpen((open) => !open);
                    setUriNotice(null);
                  }}
                  title="查看、复制或粘贴连接 URI"
                >
                  URI...
                </button>

                {/* Inline Test Status */}
                <div className="rv-conn-test-status" role="status" aria-live="polite">
                  {!testing && testResult?.ok && (
                    <span className="rv-conn-status-ok">
                      <IconCheck size={12} />
                      <span className="rv-truncate">
                        成功 · {testResult.latencyMs}ms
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
                    className="rv-conn-nv-btn"
                    onClick={() => {
                      setStep2UriOpen(false);
                      setError(null);
                      setStep('select-engine');
                    }}
                  >
                    上一步
                  </button>
                )}
                <button
                  type="submit"
                  className="rv-conn-nv-btn is-next-btn"
                  disabled={submitting}
                >
                  {submitting ? '保存中...' : '确定'}
                </button>
                <button type="button" className="rv-conn-nv-btn" onClick={onClose}>
                  取消
                </button>
              </div>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};
