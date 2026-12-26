import React, { useState } from 'react';
import { IconDatabase, IconEdit, IconLock, IconPlug, IconX, IconZap } from '../components/Icons';
import {
  createConnection,
  formatIpcError,
  parseConnectionUri,
  updateConnection,
} from '../ipc/query_v1';
import type { ConnectionView } from '../store/connection';

export interface NewConnectionModalProps {
  mode?: 'create' | 'edit' | 'duplicate';
  initialConnection?: ConnectionView;
  initialGeneration?: number;
  onCreated: (conn: ConnectionView, generation: number) => void;
  onClose: () => void;
}

export const NewConnectionModal: React.FC<NewConnectionModalProps> = ({
  mode = 'create',
  initialConnection,
  initialGeneration = 1,
  onCreated,
  onClose,
}) => {
  const isEdit = mode === 'edit' && Boolean(initialConnection);
  const isDuplicate = mode === 'duplicate' && Boolean(initialConnection);
  const defaultPortFor = (eng: 'sqlite' | 'postgres' | 'mysql') =>
    eng === 'mysql' ? '3306' : eng === 'postgres' ? '5432' : '';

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
  const [host, setHost] = useState(initialConnection?.host ?? '127.0.0.1');
  const [port, setPort] = useState(
    initialConnection?.port != null
      ? String(initialConnection.port)
      : defaultPortFor(initialConnection?.engine ?? 'postgres'),
  );
  const [database, setDatabase] = useState(initialConnection?.database ?? '');
  const [username, setUsername] = useState(initialConnection?.username ?? '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [readOnly, setReadOnly] = useState(
    initialConnection ? initialConnection.readOnly : false,
  );
  const [useTls, setUseTls] = useState(initialConnection?.useTls ?? false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleEngineChange = (next: 'sqlite' | 'postgres' | 'mysql') => {
    setEngine(next);
    if (next === 'postgres') setPort('5432');
    if (next === 'mysql') setPort('3306');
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
      setUseTls(parsed.useTls);
    } catch (err) {
      setError(`URI 解析失败: ${formatIpcError(err)}`);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    const effectiveRo = environment === 'PROD' ? true : readOnly;
    try {
      const summary = isEdit && initialConnection
        ? await updateConnection({
            connId: initialConnection.id,
            generation: initialGeneration,
            name: name.trim() || `${engine}:${database}`,
            engine,
            environment,
            host: engine === 'sqlite' ? null : host.trim() || null,
            port: engine === 'sqlite' ? null : Number.parseInt(port, 10) || null,
            database: database.trim(),
            username: engine === 'sqlite' ? null : username.trim() || null,
            password: password || null,
            readOnly: effectiveRo,
            useTls,
          })
        : await createConnection({
            name: name.trim() || `${engine}:${database}`,
            engine,
            environment,
            host: engine === 'sqlite' ? null : host.trim() || null,
            port: engine === 'sqlite' ? null : Number.parseInt(port, 10) || null,
            database: database.trim(),
            username: engine === 'sqlite' ? null : username.trim() || null,
            password: password || null,
            readOnly: effectiveRo,
            useTls,
          });
      onCreated(
        {
          id: summary.connId,
          name: summary.name || name.trim() || summary.database,
          engine: summary.engine,
          environment: summary.environment,
          host: summary.host ?? null,
          port: summary.port ?? null,
          database: summary.database,
          username: summary.username ?? null,
          readOnly: summary.readOnly,
          useTls,
        },
        summary.generation,
      );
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
        className="rv-command-palette"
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

        <form className="rv-modal-form" onSubmit={(e) => void handleSubmit(e)}>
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
                    disabled={isEdit && initialConnection?.id === 'sqlite-default' && eng !== 'sqlite'}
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
            <label className="rv-inline-label">
              <input
                type="checkbox"
                checked={readOnly}
                onChange={(e) => setReadOnly(e.target.checked)}
              />
              <span>启用只读安全模式（勾选后禁止直接写表 / DDL）</span>
            </label>
          )}

          <label className="rv-field">
            <span>连接名称</span>
            <input
              className="rv-input"
              placeholder={engine === 'sqlite' ? '例如 Local Analytics DB' : '例如 Production Primary'}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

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

          <label className="rv-field">
            <span>{engine === 'sqlite' ? 'SQLite 文件路径' : '数据库名'}</span>
            <input
              className="rv-input mono"
              placeholder={engine === 'sqlite' ? 'D:\\data\\app.db' : 'ecommerce'}
              value={database}
              readOnly={isEdit && initialConnection?.id === 'sqlite-default'}
              onChange={(e) => setDatabase(e.target.value)}
              required
            />
          </label>

          {engine !== 'sqlite' && (
            <>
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
                      placeholder={isEdit ? '留空保持已保存密码' : '••••••••'}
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
              <label className="rv-inline-label">
                <input type="checkbox" checked={useTls} onChange={(e) => setUseTls(e.target.checked)} />
                <span>强制启用 TLS 加密传输</span>
              </label>
            </>
          )}

          {error && <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>{error}</div>}

          <div className="rv-modal-actions">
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
        </form>
      </div>
    </div>
  );
};
