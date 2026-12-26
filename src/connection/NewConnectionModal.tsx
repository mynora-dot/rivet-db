import React, { useMemo, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconDatabase,
  IconEdit,
  IconFolder,
  IconGlobe,
  IconLock,
  IconPlug,
  IconRefresh,
  IconShield,
  IconStar,
  IconTerminal,
  IconX,
  IconZap,
} from '../components/Icons';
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
import { connectionSummaryToView, type ConnectionView } from '../store/connection';

export interface NewConnectionModalProps {
  mode?: 'create' | 'edit' | 'duplicate';
  initialConnection?: ConnectionView;
  initialGeneration?: number;
  existingGroups?: string[];
  onCreated: (conn: ConnectionView, generation: number) => void;
  onClose: () => void;
}

type WizardTab = 'general' | 'tls' | 'ssh' | 'proxy';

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
  const defaultPortFor = (eng: 'sqlite' | 'postgres' | 'mysql') =>
    eng === 'mysql' ? '3306' : eng === 'postgres' ? '5432' : '';

  const [activeTab, setActiveTab] = useState<WizardTab>('general');
  const [rawUri, setRawUri] = useState('');
  const [name, setName] = useState(
    initialConnection
      ? isDuplicate
        ? `${initialConnection.name} (副本)`
        : initialConnection.name
      : '',
  );
  const [engine, setEngine] = useState<'sqlite' | 'postgres' | 'mysql'>(
    initialConnection?.engine ?? 'sqlite',
  );
  const [environment, setEnvironment] = useState<'DEV' | 'STAGING' | 'PROD'>(
    initialConnection?.environment ?? 'DEV',
  );
  const [groupName, setGroupName] = useState(initialConnection?.groupName ?? '');
  const [favorite, setFavorite] = useState(Boolean(initialConnection?.favorite));
  const [host, setHost] = useState(initialConnection?.host ?? '127.0.0.1');
  const [port, setPort] = useState(
    initialConnection?.port != null
      ? String(initialConnection.port)
      : defaultPortFor(initialConnection?.engine ?? 'postgres'),
  );
  const [database, setDatabase] = useState(initialConnection?.database ?? '');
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

  // Discovery & diagnostics
  const [discoveredDbs, setDiscoveredDbs] = useState<string[]>([]);
  const [discoveredSchemas, setDiscoveredSchemas] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<ConnectionTestResultDto | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const uniqueGroups = useMemo(
    () => Array.from(new Set(existingGroups.map((g) => g.trim()).filter(Boolean))).sort(),
    [existingGroups],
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

  const handleEngineChange = (next: 'sqlite' | 'postgres' | 'mysql') => {
    setEngine(next);
    setTestResult(null);
    if (next === 'postgres') setPort('5432');
    if (next === 'mysql') setPort('3306');
    if (next === 'sqlite') setActiveTab('general');
  };

  const handleParseUri = async () => {
    if (!rawUri.trim()) return;
    setError(null);
    try {
      const parsed = await parseConnectionUri({ rawUri });
      setEngine(parsed.engine);
      if (parsed.host) setHost(parsed.host);
      if (parsed.port) setPort(String(parsed.port));
      setDatabase(parsed.database);
      if (parsed.username) setUsername(parsed.username);
      setTlsMode(parsed.useTls ? 'require' : 'disable');
    } catch (err) {
      setError(`URI 解析失败: ${formatIpcError(err)}`);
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
    try {
      const res = await testConnection({
        connId: isEdit || isDuplicate ? initialConnection?.id ?? null : null,
        engine,
        host: engine === 'sqlite' ? null : host.trim() || null,
        port: engine === 'sqlite' ? null : Number.parseInt(port, 10) || null,
        database: database.trim(),
        defaultSchema: defaultSchema.trim() || null,
        username: engine === 'sqlite' ? null : username.trim() || null,
        password: password || null,
        readOnly: environment === 'PROD' ? true : readOnly,
        useTls: tlsMode !== 'disable',
        tls: engine === 'sqlite' ? null : buildTlsPayload(),
        ssh: engine === 'sqlite' ? null : buildSshPayload(),
        proxy: engine === 'sqlite' ? null : buildProxyPayload(),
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
    setSubmitting(true);
    const effectiveRo = environment === 'PROD' ? true : readOnly;
    const tlsPayload = engine === 'sqlite' ? null : buildTlsPayload();
    const sshPayload = engine === 'sqlite' ? null : buildSshPayload();
    const proxyPayload = engine === 'sqlite' ? null : buildProxyPayload();
    try {
      const summary =
        isEdit && initialConnection
          ? await updateConnection({
              connId: initialConnection.id,
              generation: initialGeneration,
              name: name.trim() || `${engine}:${database}`,
              engine,
              environment,
              groupName: groupName.trim() || null,
              favorite,
              host: engine === 'sqlite' ? null : host.trim() || null,
              port: engine === 'sqlite' ? null : Number.parseInt(port, 10) || null,
              database: database.trim(),
              defaultSchema: defaultSchema.trim() || null,
              username: engine === 'sqlite' ? null : username.trim() || null,
              password: password || null,
              readOnly: effectiveRo,
              useTls: tlsMode !== 'disable',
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
              name: name.trim() || `${engine}:${database}`,
              engine,
              environment,
              groupName: groupName.trim() || null,
              favorite,
              host: engine === 'sqlite' ? null : host.trim() || null,
              port: engine === 'sqlite' ? null : Number.parseInt(port, 10) || null,
              database: database.trim(),
              defaultSchema: defaultSchema.trim() || null,
              username: engine === 'sqlite' ? null : username.trim() || null,
              password: password || null,
              readOnly: effectiveRo,
              useTls: tlsMode !== 'disable',
              tls: tlsPayload,
              ssh: sshPayload,
              proxy: proxyPayload,
              importTlsKeyFromPath: importTlsKeyToKeyring,
              sshPassword: sshPassword || null,
              sshPassphrase: sshPassphrase || null,
              importSshKeyFromPath: importSshKeyToKeyring,
              proxyPassword: proxyPassword || null,
              sourceConnId: isDuplicate ? initialConnection?.id ?? null : null,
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
    ? `编辑连接 · ${initialConnection?.name ?? ''}`
    : isDuplicate
      ? '复制数据库连接'
      : '新建数据库连接';

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <div
        className="rv-command-palette rv-conn-wizard"
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rv-palette-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            {isEdit ? <IconEdit size={15} /> : <IconDatabase size={15} />}
            <span>{modalTitle}</span>
          </span>
          <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭">
            <IconX size={14} />
          </button>
        </div>

        {/* Section Tabs */}
        <div className="rv-wizard-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'general'}
            className={`rv-wizard-tab ${activeTab === 'general' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('general')}
          >
            <IconDatabase size={12} />
            <span>基础配置</span>
          </button>
          <button
            type="button"
            role="tab"
            disabled={engine === 'sqlite'}
            aria-selected={activeTab === 'tls'}
            className={`rv-wizard-tab ${activeTab === 'tls' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('tls')}
          >
            <IconShield size={12} />
            <span>TLS / SSL</span>
            {tlsMode !== 'disable' && engine !== 'sqlite' && <span className="rv-tab-dot" />}
          </button>
          <button
            type="button"
            role="tab"
            disabled={engine === 'sqlite'}
            aria-selected={activeTab === 'ssh'}
            className={`rv-wizard-tab ${activeTab === 'ssh' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('ssh')}
          >
            <IconTerminal size={12} />
            <span>SSH 隧道</span>
            {sshEnabled && engine !== 'sqlite' && <span className="rv-tab-dot" />}
          </button>
          <button
            type="button"
            role="tab"
            disabled={engine === 'sqlite'}
            aria-selected={activeTab === 'proxy'}
            className={`rv-wizard-tab ${activeTab === 'proxy' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('proxy')}
          >
            <IconGlobe size={12} />
            <span>网络代理</span>
            {proxyEnabled && engine !== 'sqlite' && <span className="rv-tab-dot" />}
          </button>
        </div>

        <form className="rv-modal-form rv-wizard-body" onSubmit={(e) => void handleSubmit(e)}>
          {activeTab === 'general' && (
            <>
              {!isEdit && (
                <div className="rv-field">
                  <span>快速解析连接 URI（可选）</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="rv-input mono"
                      style={{ flex: 1 }}
                      placeholder="postgres://user@host:5432/db 或 sqlite:///path/to.db"
                      value={rawUri}
                      onChange={(e) => setRawUri(e.target.value)}
                    />
                    <button type="button" className="btn" onClick={() => void handleParseUri()}>
                      <IconZap size={12} />
                      <span>解析</span>
                    </button>
                  </div>
                </div>
              )}

              <div className="rv-form-row">
                <div className="rv-field">
                  <span>数据库引擎</span>
                  <div className="rv-segmented">
                    {(['sqlite', 'postgres', 'mysql'] as const).map((eng) => (
                      <button
                        key={eng}
                        type="button"
                        disabled={
                          isEdit && initialConnection?.id === 'sqlite-default' && eng !== 'sqlite'
                        }
                        className={`rv-seg-btn ${engine === eng ? 'is-active' : ''}`}
                        style={{ flex: 1 }}
                        onClick={() => handleEngineChange(eng)}
                      >
                        {eng === 'sqlite' ? 'SQLite' : eng === 'postgres' ? 'PostgreSQL' : 'MySQL'}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rv-field">
                  <span>环境标签</span>
                  <div className="rv-segmented">
                    {(['DEV', 'STAGING', 'PROD'] as const).map((env) => {
                      const activeCls =
                        environment === env ? `is-active-${env.toLowerCase()}` : '';
                      return (
                        <button
                          key={env}
                          type="button"
                          className={`rv-seg-btn ${activeCls}`}
                          style={{ flex: 1 }}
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
                </div>
              </div>

              {environment === 'PROD' ? (
                <div className="rv-warn-banner">
                  <IconLock size={13} />
                  <span>PROD 连接由 Rust 内核强制默认只读保护，写入需二次认证临时解锁。</span>
                </div>
              ) : (
                <div className="rv-inline-row">
                  <label className="rv-inline-label">
                    <input
                      type="checkbox"
                      checked={readOnly}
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
              )}

              <div className="rv-form-row">
                <label className="rv-field">
                  <span>连接名称</span>
                  <input
                    className="rv-input"
                    placeholder={
                      engine === 'sqlite' ? '例如 Local Analytics DB' : '例如 Production Primary'
                    }
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="rv-field">
                  <span>分组（可选）</span>
                  <input
                    className="rv-input"
                    list="rv-conn-group-options"
                    placeholder="例如 核心业务 / 本地测试"
                    value={groupName}
                    onChange={(e) => setGroupName(e.target.value)}
                  />
                  <datalist id="rv-conn-group-options">
                    {uniqueGroups.map((g) => (
                      <option key={g} value={g} />
                    ))}
                  </datalist>
                </label>
              </div>

              {environment === 'PROD' && (
                <label className="rv-inline-label">
                  <input
                    type="checkbox"
                    checked={favorite}
                    onChange={(e) => setFavorite(e.target.checked)}
                  />
                  <IconStar size={12} filled={favorite} />
                  <span>加入收藏</span>
                </label>
              )}

              {engine !== 'sqlite' && (
                <div className="rv-form-row-host">
                  <label className="rv-field">
                    <span>主机 (Host)</span>
                    <input
                      className="rv-input mono"
                      placeholder="127.0.0.1"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                    />
                  </label>
                  <label className="rv-field">
                    <span>端口 (Port)</span>
                    <input
                      className="rv-input mono"
                      placeholder={engine === 'postgres' ? '5432' : '3306'}
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                    />
                  </label>
                </div>
              )}

              <div className="rv-field">
                <span>{engine === 'sqlite' ? 'SQLite 文件路径' : '数据库名'}</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="rv-input mono"
                    style={{ flex: 1 }}
                    list={engine !== 'sqlite' ? 'rv-db-discovery-list' : undefined}
                    placeholder={engine === 'sqlite' ? 'D:\\data\\app.db' : 'ecommerce'}
                    value={database}
                    readOnly={isEdit && initialConnection?.id === 'sqlite-default'}
                    onChange={(e) => setDatabase(e.target.value)}
                    required
                  />
                  {engine === 'sqlite' ? (
                    <>
                      <button
                        type="button"
                        className="btn"
                        disabled={isEdit && initialConnection?.id === 'sqlite-default'}
                        onClick={() => void handlePickFile('sqliteDb', false)}
                      >
                        <IconFolder size={12} />
                        <span>选择文件</span>
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={isEdit && initialConnection?.id === 'sqlite-default'}
                        onClick={() => void handlePickFile('sqliteDb', true)}
                        title="通过系统对话框指定新文件路径"
                      >
                        <span>新建...</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn"
                      disabled={testing || !host.trim() || !database.trim()}
                      onClick={() => void handleTestConnection()}
                      title="连接服务端并拉取数据库与 Schema 列表"
                    >
                      <IconRefresh size={12} />
                      <span>获取库/Schema</span>
                    </button>
                  )}
                </div>
                {engine !== 'sqlite' && (
                  <datalist id="rv-db-discovery-list">
                    {discoveredDbs.map((db) => (
                      <option key={db} value={db} />
                    ))}
                  </datalist>
                )}
              </div>

              {engine === 'postgres' && (
                <label className="rv-field">
                  <span>默认 Schema（可选，PostgreSQL search_path）</span>
                  <input
                    className="rv-input mono"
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
                </label>
              )}

              {engine !== 'sqlite' && (
                <div className="rv-form-row">
                  <label className="rv-field">
                    <span>用户名</span>
                    <input
                      className="rv-input mono"
                      placeholder={engine === 'mysql' ? 'root' : 'postgres'}
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </label>
                  <label className="rv-field">
                    <span>密码（仅存 OS Keyring）</span>
                    <div className="rv-input-with-addon">
                      <input
                        className="rv-input mono"
                        type={showPassword ? 'text' : 'password'}
                        placeholder={
                          isEdit || isDuplicate
                            ? '留空保留原 Keyring 密码'
                            : '••••••••'
                        }
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="rv-input-addon-btn"
                        title={showPassword ? '隐藏密码' : '显示密码'}
                        onClick={() => setShowPassword((s) => !s)}
                      >
                        <span className="mono" style={{ fontSize: 10 }}>
                          {showPassword ? '隐' : '显'}
                        </span>
                      </button>
                    </div>
                  </label>
                </div>
              )}
            </>
          )}

          {activeTab === 'tls' && (
            <>
              <label className="rv-field">
                <span>TLS / SSL 模式</span>
                <select
                  className="rv-input"
                  value={tlsMode}
                  onChange={(e) => setTlsMode(e.target.value as TlsModeDto)}
                >
                  <option value="disable">Disable（不启用 TLS）</option>
                  <option value="prefer">Prefer（优先尝试 TLS）</option>
                  <option value="require">Require（强制加密传输）</option>
                  <option value="verifyCa">VerifyCa（校验 CA 根证书）</option>
                  <option value="verifyFull">VerifyFull（校验 CA 与主机名）</option>
                </select>
              </label>

              <div className="rv-field">
                <span>CA 根证书路径（可选）</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="rv-input mono"
                    style={{ flex: 1 }}
                    placeholder="PEM / CRT 文件路径"
                    value={caCertPath}
                    onChange={(e) => setCaCertPath(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handlePickFile('tlsCaCert')}
                  >
                    <IconFolder size={12} />
                    <span>选择</span>
                  </button>
                </div>
              </div>

              <div className="rv-field">
                <span>客户端证书路径（mTLS，可选）</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="rv-input mono"
                    style={{ flex: 1 }}
                    placeholder="client-cert.pem"
                    value={clientCertPath}
                    onChange={(e) => setClientCertPath(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handlePickFile('tlsClientCert')}
                  >
                    <IconFolder size={12} />
                    <span>选择</span>
                  </button>
                </div>
              </div>

              <div className="rv-field">
                <span>
                  客户端私钥路径（mTLS，可选）
                  {hasSavedTlsKeyRef && (
                    <span className="rv-badge-inline ok"> · Keyring 已保存</span>
                  )}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="rv-input mono"
                    style={{ flex: 1 }}
                    placeholder={hasSavedTlsKeyRef ? '已导入 OS Keyring（留空保留）' : 'client-key.pem'}
                    value={clientKeyPath}
                    onChange={(e) => setClientKeyPath(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handlePickFile('tlsClientKey')}
                  >
                    <IconFolder size={12} />
                    <span>选择</span>
                  </button>
                </div>
              </div>

              {clientKeyPath.trim() && (
                <label className="rv-inline-label">
                  <input
                    type="checkbox"
                    checked={importTlsKeyToKeyring}
                    onChange={(e) => setImportTlsKeyToKeyring(e.target.checked)}
                  />
                  <span>保存时由 Rust 安全导入私钥至 OS Keyring（元数据库不留文件路径）</span>
                </label>
              )}
            </>
          )}

          {activeTab === 'ssh' && (
            <>
              <label className="rv-inline-label">
                <input
                  type="checkbox"
                  checked={sshEnabled}
                  onChange={(e) => setSshEnabled(e.target.checked)}
                />
                <span>启用 SSH Tunnel 隧道（使用系统 OpenSSH 客户端）</span>
              </label>

              <div className="rv-form-row-host">
                <label className="rv-field">
                  <span>SSH 跳板机 (Host)</span>
                  <input
                    className="rv-input mono"
                    disabled={!sshEnabled}
                    placeholder="bastion.example.com"
                    value={sshHost}
                    onChange={(e) => setSshHost(e.target.value)}
                  />
                </label>
                <label className="rv-field">
                  <span>端口</span>
                  <input
                    className="rv-input mono"
                    disabled={!sshEnabled}
                    placeholder="22"
                    value={sshPort}
                    onChange={(e) => setSshPort(e.target.value)}
                  />
                </label>
              </div>

              <div className="rv-form-row">
                <label className="rv-field">
                  <span>SSH 用户名</span>
                  <input
                    className="rv-input mono"
                    disabled={!sshEnabled}
                    placeholder="ubuntu"
                    value={sshUsername}
                    onChange={(e) => setSshUsername(e.target.value)}
                  />
                </label>
                <label className="rv-field">
                  <span>认证方式</span>
                  <select
                    className="rv-input"
                    disabled={!sshEnabled}
                    value={sshAuthMethod}
                    onChange={(e) => setSshAuthMethod(e.target.value as SshAuthMethodDto)}
                  >
                    <option value="key_file">私钥文件 (Identity File)</option>
                    <option value="keyring_pem">OS Keyring 私钥</option>
                    <option value="user_pass">SSH 密码 (OS Keyring)</option>
                    <option value="agent">SSH Agent</option>
                  </select>
                </label>
              </div>

              {(sshAuthMethod === 'key_file' || sshAuthMethod === 'keyring_pem') && (
                <>
                  <div className="rv-field">
                    <span>
                      私钥文件路径
                      {hasSavedSshKeyRef && (
                        <span className="rv-badge-inline ok"> · Keyring 已保存</span>
                      )}
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="rv-input mono"
                        style={{ flex: 1 }}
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
                        className="btn"
                        disabled={!sshEnabled}
                        onClick={() => void handlePickFile('sshKeyFile')}
                      >
                        <IconFolder size={12} />
                        <span>选择</span>
                      </button>
                    </div>
                  </div>
                  {sshKeyFilePath.trim() && (
                    <label className="rv-inline-label">
                      <input
                        type="checkbox"
                        disabled={!sshEnabled}
                        checked={importSshKeyToKeyring}
                        onChange={(e) => setImportSshKeyToKeyring(e.target.checked)}
                      />
                      <span>将私钥内容安全导入 OS Keyring（不暴露给前端）</span>
                    </label>
                  )}
                  <label className="rv-field">
                    <span>
                      私钥口令（可选，仅存 OS Keyring）
                      {hasSavedSshPassRef && (
                        <span className="rv-badge-inline ok"> · 已保存</span>
                      )}
                    </span>
                    <input
                      className="rv-input mono"
                      type="password"
                      disabled={!sshEnabled}
                      placeholder={hasSavedSshPassRef ? '留空保持已保存口令' : '无口令请留空'}
                      value={sshPassphrase}
                      onChange={(e) => setSshPassphrase(e.target.value)}
                    />
                  </label>
                </>
              )}

              {sshAuthMethod === 'user_pass' && (
                <label className="rv-field">
                  <span>
                    SSH 登录密码（仅存 OS Keyring）
                    {hasSavedSshSecretRef && (
                      <span className="rv-badge-inline ok"> · 已保存</span>
                    )}
                  </span>
                  <input
                    className="rv-input mono"
                    type="password"
                    disabled={!sshEnabled}
                    placeholder={hasSavedSshSecretRef ? '留空保持已保存密码' : '••••••••'}
                    value={sshPassword}
                    onChange={(e) => setSshPassword(e.target.value)}
                  />
                </label>
              )}

              <div className="rv-form-row">
                <label className="rv-field">
                  <span>Keepalive 间隔（秒）</span>
                  <input
                    className="rv-input mono"
                    disabled={!sshEnabled}
                    value={sshKeepaliveSecs}
                    onChange={(e) => setSshKeepaliveSecs(e.target.value)}
                  />
                </label>
                <label className="rv-inline-label" style={{ alignSelf: 'end', paddingBottom: 7 }}>
                  <input
                    type="checkbox"
                    disabled={!sshEnabled}
                    checked={sshStrictHostKey}
                    onChange={(e) => setSshStrictHostKey(e.target.checked)}
                  />
                  <span>StrictHostKeyChecking</span>
                </label>
              </div>
            </>
          )}

          {activeTab === 'proxy' && (
            <>
              <label className="rv-inline-label">
                <input
                  type="checkbox"
                  checked={proxyEnabled}
                  onChange={(e) => setProxyEnabled(e.target.checked)}
                />
                <span>启用网络代理（支持 HTTP CONNECT / SOCKS5）</span>
              </label>

              <div className="rv-form-row">
                <label className="rv-field">
                  <span>代理协议</span>
                  <select
                    className="rv-input"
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
                </label>
                <label className="rv-field">
                  <span>代理端口</span>
                  <input
                    className="rv-input mono"
                    disabled={!proxyEnabled}
                    placeholder={proxyKind === 'http' ? '8080' : '1080'}
                    value={proxyPort}
                    onChange={(e) => setProxyPort(e.target.value)}
                  />
                </label>
              </div>

              <label className="rv-field">
                <span>代理主机 (Host)</span>
                <input
                  className="rv-input mono"
                  disabled={!proxyEnabled}
                  placeholder="127.0.0.1"
                  value={proxyHost}
                  onChange={(e) => setProxyHost(e.target.value)}
                />
              </label>

              <div className="rv-form-row">
                <label className="rv-field">
                  <span>代理用户名（可选）</span>
                  <input
                    className="rv-input mono"
                    disabled={!proxyEnabled}
                    value={proxyUsername}
                    onChange={(e) => setProxyUsername(e.target.value)}
                  />
                </label>
                <label className="rv-field">
                  <span>
                    代理密码（仅存 OS Keyring）
                    {hasSavedProxyAuthRef && (
                      <span className="rv-badge-inline ok"> · 已保存</span>
                    )}
                  </span>
                  <input
                    className="rv-input mono"
                    type="password"
                    disabled={!proxyEnabled}
                    placeholder={hasSavedProxyAuthRef ? '留空保持已保存密码' : '••••••••'}
                    value={proxyPassword}
                    onChange={(e) => setProxyPassword(e.target.value)}
                  />
                </label>
              </div>
            </>
          )}

          {/* Real Connection Test & Structured Diagnostic Card */}
          {testResult && (
            <div
              className={`rv-diag-card ${testResult.ok ? 'is-ok' : 'is-fail'}`}
              role="status"
            >
              <div className="rv-diag-header">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {testResult.ok ? <IconCheck size={13} /> : <IconAlertTriangle size={13} />}
                  <strong>
                    {testResult.ok
                      ? `连接成功 · ${testResult.serverVersion ?? ''} (${testResult.latencyMs}ms)`
                      : testResult.diagnostic?.summary ?? '连接测试失败'}
                  </strong>
                </span>
                {testResult.diagnostic && (
                  <span className="rv-diag-code mono">{testResult.diagnostic.code}</span>
                )}
              </div>

              {testResult.ok ? (
                <div className="rv-diag-meta mono">
                  发现 {testResult.databases.length} 个数据库 · {testResult.schemas.length} 个 Schema
                </div>
              ) : (
                testResult.diagnostic && (
                  <>
                    <div className="rv-diag-detail mono">{testResult.diagnostic.detail}</div>
                    {testResult.diagnostic.suggestions.length > 0 && (
                      <ul className="rv-diag-suggestions">
                        {testResult.diagnostic.suggestions.map((s, idx) => (
                          <li key={idx}>{s}</li>
                        ))}
                      </ul>
                    )}
                  </>
                )
              )}

              {testResult.steps.length > 0 && (
                <div className="rv-diag-steps mono">
                  {testResult.steps.map((st) => (
                    <span
                      key={st.stage}
                      className={`rv-diag-step ${st.ok ? 'ok' : 'danger'}`}
                      title={st.message}
                    >
                      {st.ok ? '✓' : '✗'} {st.stage} {st.latencyMs}ms
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>
              {error}
            </div>
          )}

          <div className="rv-modal-actions" style={{ justifyContent: 'space-between' }}>
            <button
              type="button"
              className="btn"
              disabled={testing || submitting || !database.trim()}
              onClick={() => void handleTestConnection()}
            >
              <IconRefresh size={12} />
              <span>
                {testing
                  ? '诊断中...'
                  : testResult && !testResult.ok
                    ? '重试测试'
                    : '测试连接'}
              </span>
            </button>
            <div style={{ display: 'inline-flex', gap: 8 }}>
              <button type="button" className="btn" onClick={onClose}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                <IconPlug size={13} />
                <span>
                  {submitting
                    ? '连接校验中...'
                    : isEdit
                      ? '测试并保存修改'
                      : '测试并保存连接'}
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
