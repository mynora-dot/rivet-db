import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  IconCheck,
  IconLayers,
  IconLock,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTerminal,
  IconTrash,
  IconUnlock,
} from '../components/Icons';
import { CustomSelect } from '../components/Select';
import { toast } from '../components/Toast';
import {
  connectRedisSession,
  execRedisCommand,
  formatIpcError,
  listRedisSessions,
  scanRedisKeys,
  type RedisKeySummaryDto,
  type RedisSessionSummaryDto,
} from '../ipc/query_v1';

import type { CapabilityView } from '../store/security';

export interface RedisWorkbenchProps {
  ownerId: string;
  capabilityByConnId?: Record<string, CapabilityView>;
  onRequestUnlockSession?: (session: RedisSessionSummaryDto) => void;
  onRelockSession?: (session: RedisSessionSummaryDto) => void;
}

interface CliLogEntry {
  id: number;
  command: string;
  output: string;
  isError: boolean;
  latencyMs?: number;
}

export const RedisWorkbench: React.FC<RedisWorkbenchProps> = ({
  ownerId,
  capabilityByConnId,
  onRequestUnlockSession,
  onRelockSession,
}) => {
  const [sessions, setSessions] = useState<RedisSessionSummaryDto[]>([]);
  const [activeSessionId, setActiveSessionId] = useState('redis-sandbox');
  const [pattern, setPattern] = useState('*');
  const [keys, setKeys] = useState<RedisKeySummaryDto[]>([]);
  const [nextCursor, setNextCursor] = useState('0');
  const [scanning, setScanning] = useState(false);

  const [selectedKey, setSelectedKey] = useState<RedisKeySummaryDto | null>(null);
  const [keyValueText, setKeyValueText] = useState('');
  const [ttlDraft, setTtlDraft] = useState('');
  const [loadingVal, setLoadingVal] = useState(false);

  const [cliInput, setCliInput] = useState('');
  const [cliLogs, setCliLogs] = useState<CliLogEntry[]>([]);
  const [showConnectForm, setShowConnectForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [newHost, setNewHost] = useState('127.0.0.1');
  const [newPort, setNewPort] = useState('6379');
  const [newDb, setNewDb] = useState('0');
  const [newEnv, setNewEnv] = useState<'DEV' | 'STAGING' | 'PROD'>('DEV');
  const [newPassword, setNewPassword] = useState('');

  const activeSession = useMemo(
    () => sessions.find((s) => s.sessionId === activeSessionId) ?? sessions[0] ?? null,
    [activeSessionId, sessions],
  );

  const activeSessionCap = useMemo(() => {
    if (!activeSession || !capabilityByConnId) return null;
    const cap = capabilityByConnId[activeSession.sessionId];
    if (!cap || cap.revoked || cap.generation !== activeSession.generation) return null;
    return cap;
  }, [activeSession, capabilityByConnId]);

  const runScan = useCallback(
    async (sessionId: string, cursor: string, append: boolean, pat: string) => {
      setScanning(true);
      try {
        const res = await scanRedisKeys({
          sessionId,
          cursor,
          pattern: pat.trim() || '*',
          count: 8,
        });
        setKeys((prev) => (append ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
      } catch (err) {
        toast.error(`Redis SCAN 失败: ${formatIpcError(err)}`);
      } finally {
        setScanning(false);
      }
    },
    [],
  );

  useEffect(() => {
    void listRedisSessions()
      .then((list) => {
        setSessions(list);
        const first = list[0];
        if (first) {
          setActiveSessionId(first.sessionId);
          void runScan(first.sessionId, '0', false, '*');
        }
      })
      .catch(() => {});
  }, [runScan]);

  const inspectKey = useCallback(
    async (item: RedisKeySummaryDto) => {
      if (!activeSession) return;
      setSelectedKey(item);
      setTtlDraft(item.ttlSeconds >= 0 ? String(item.ttlSeconds) : '');
      setLoadingVal(true);
      const readCmd =
        item.keyType === 'hash'
          ? `HGETALL "${item.key}"`
          : item.keyType === 'list'
            ? `LRANGE "${item.key}" 0 99`
            : item.keyType === 'set'
              ? `SMEMBERS "${item.key}"`
              : item.keyType === 'zset'
                ? `ZRANGE "${item.key}" 0 99 WITHSCORES`
                : `GET "${item.key}"`;
      try {
        const res = await execRedisCommand({
          sessionId: activeSession.sessionId,
          ownerId,
          commandLine: readCmd,
        });
        let display = res.output;
        try {
          display = JSON.stringify(JSON.parse(res.output), null, 2);
        } catch {
          // keep plain text
        }
        setKeyValueText(display);
      } catch (err) {
        setKeyValueText(`Error: ${formatIpcError(err)}`);
      } finally {
        setLoadingVal(false);
      }
    },
    [activeSession, ownerId],
  );

  const runCli = async (cmdLine: string) => {
    if (!activeSession || !cmdLine.trim()) return;
    const trimmed = cmdLine.trim();
    try {
      const res = await execRedisCommand({
        sessionId: activeSession.sessionId,
        ownerId,
        commandLine: trimmed,
        writeCapability: activeSessionCap?.token ?? null,
      });
      setCliLogs((prev) => [
        {
          id: Date.now() + Math.random(),
          command: trimmed,
          output: res.output,
          isError: false,
          latencyMs: res.latencyMs,
        },
        ...prev.slice(0, 40),
      ]);
      if (['SET', 'DEL', 'EXPIRE', 'PERSIST'].includes(res.command)) {
        void runScan(activeSession.sessionId, '0', false, pattern);
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setCliLogs((prev) => [
        {
          id: Date.now() + Math.random(),
          command: trimmed,
          output: msg,
          isError: true,
        },
        ...prev.slice(0, 40),
      ]);
      toast.error(msg);
    }
  };

  const handleSaveStringValue = async () => {
    if (!activeSession || !selectedKey || selectedKey.keyType !== 'string') return;
    const escaped = keyValueText.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await runCli(`SET "${selectedKey.key}" "${escaped}"`);
    toast.success(`已更新 Key ${selectedKey.key}`);
  };

  const handleApplyTtl = async () => {
    if (!activeSession || !selectedKey) return;
    const secs = Number.parseInt(ttlDraft.trim(), 10);
    if (Number.isNaN(secs) || secs < 0) {
      await runCli(`PERSIST "${selectedKey.key}"`);
      toast.info(`已移除 ${selectedKey.key} 过期时间`);
    } else {
      await runCli(`EXPIRE "${selectedKey.key}" ${secs}`);
      toast.success(`已设置 ${selectedKey.key} TTL = ${secs}s`);
    }
  };

  const handleDeleteKey = async () => {
    if (!activeSession || !selectedKey) return;
    await runCli(`DEL "${selectedKey.key}"`);
    setSelectedKey(null);
    setKeyValueText('');
    toast.info(`已删除 Key ${selectedKey.key}`);
  };

  const handleConnectNew = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const created = await connectRedisSession({
        name: newName.trim() || `${newHost}:${newPort}/${newDb}`,
        host: newHost.trim(),
        port: Number.parseInt(newPort, 10) || 6379,
        db: Number.parseInt(newDb, 10) || 0,
        environment: newEnv,
        password: newPassword || null,
        readOnly: newEnv === 'PROD',
        sandbox: false,
      });
      setSessions((prev) => [...prev, created]);
      setActiveSessionId(created.sessionId);
      setShowConnectForm(false);
      setNewPassword('');
      toast.success(`已连接 Redis ${created.name}`);
      void runScan(created.sessionId, '0', false, '*');
    } catch (err) {
      toast.error(`连接 Redis 失败: ${formatIpcError(err)}`);
    }
  };

  return (
    <div className="rv-sql-workspace">
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          <IconLayers size={14} />
          <strong>Redis 工作台</strong>
          {sessions.length > 0 && (
            <CustomSelect
              style={{ width: 230 }}
              ariaLabel="Redis 会话"
              value={activeSession?.sessionId ?? ''}
              options={sessions.map((s) => ({
                value: s.sessionId,
                label: `${s.name} (${s.environment})`,
              }))}
              onChange={(sid) => {
                setActiveSessionId(sid);
                setSelectedKey(null);
                setKeyValueText('');
                void runScan(sid, '0', false, pattern);
              }}
            />
          )}
          {activeSession && (
            <span
              className={`rv-lock-chip mono ${
                activeSession.readOnly && !activeSessionCap ? 'is-ro' : 'is-unlocked'
              }`}
            >
              {activeSession.readOnly && !activeSessionCap ? (
                <IconLock size={11} />
              ) : (
                <IconUnlock size={11} />
              )}
              <span>
                {activeSession.environment} ·{' '}
                {activeSession.readOnly && !activeSessionCap
                  ? 'RO'
                  : activeSessionCap
                    ? 'TempWrite'
                    : 'RW'}{' '}
                · DB{activeSession.db}
              </span>
            </span>
          )}
          {activeSession && activeSession.readOnly && !activeSessionCap && onRequestUnlockSession && (
            <button
              type="button"
              className="btn"
              onClick={() => onRequestUnlockSession(activeSession)}
            >
              <IconUnlock size={12} />
              <span>临时解锁写权限</span>
            </button>
          )}
          {activeSession && activeSessionCap && onRelockSession && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => onRelockSession(activeSession)}
            >
              <IconLock size={12} />
              <span>立即复锁</span>
            </button>
          )}
        </div>

        <button
          type="button"
          className={`btn ${showConnectForm ? 'btn-active' : ''}`}
          onClick={() => setShowConnectForm((s) => !s)}
        >
          <IconPlus size={12} />
          <span>连接真实 Redis</span>
        </button>
      </div>

      {showConnectForm && (
        <form className="rv-where-bar" onSubmit={(e) => void handleConnectNew(e)}>
          <input
            className="rv-input"
            style={{ width: 130, height: 27 }}
            placeholder="名称"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <input
            className="rv-input mono"
            style={{ width: 130, height: 27 }}
            placeholder="Host"
            value={newHost}
            onChange={(e) => setNewHost(e.target.value)}
            required
          />
          <input
            className="rv-input mono"
            style={{ width: 68, height: 27 }}
            placeholder="6379"
            value={newPort}
            onChange={(e) => setNewPort(e.target.value)}
          />
          <input
            className="rv-input mono"
            style={{ width: 52, height: 27 }}
            placeholder="DB 0"
            value={newDb}
            onChange={(e) => setNewDb(e.target.value)}
          />
          <CustomSelect
            style={{ width: 100 }}
            ariaLabel="Redis 环境"
            value={newEnv}
            options={[
              { value: 'DEV', label: 'DEV' },
              { value: 'STAGING', label: 'STAGING' },
              { value: 'PROD', label: 'PROD (RO)' },
            ]}
            onChange={(v) => setNewEnv(v as 'DEV' | 'STAGING' | 'PROD')}
          />
          <input
            className="rv-input mono"
            style={{ width: 120, height: 27 }}
            type="password"
            placeholder="密码 (Keyring)"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
          <button type="submit" className="btn btn-primary" style={{ height: 27 }}>
            连接
          </button>
        </form>
      )}

      <div className="rv-redis-split">
        {/* Left: Cursor SCAN Key Browser */}
        <div className="rv-redis-keys-pane">
          <form
            className="rv-redis-keys-head"
            onSubmit={(e) => {
              e.preventDefault();
              if (activeSession) void runScan(activeSession.sessionId, '0', false, pattern);
            }}
          >
            <div style={{ display: 'flex', gap: 6, width: '100%' }}>
              <div className="rv-search-box" style={{ flex: 1, minWidth: 0 }}>
                <IconSearch size={12} />
                <input
                  className="rv-search-input mono"
                  placeholder="SCAN pattern (如 session:*)"
                  disabled={!activeSession}
                  value={pattern}
                  onChange={(e) => setPattern(e.target.value)}
                />
              </div>
              <button
                type="submit"
                className="btn"
                disabled={scanning || !activeSession}
                title="游标 SCAN（生产禁止 KEYS *）"
              >
                <IconRefresh size={12} />
                <span>SCAN</span>
              </button>
            </div>
            <div className="rv-muted mono rv-redis-keys-meta">
              <span>已扫描 {keys.length} Keys</span>
              <span>cursor={nextCursor}</span>
            </div>
          </form>

          <div className="rv-sidebar-scroll">
            {keys.length === 0 ? (
              <div className="rv-grid-empty" style={{ padding: '24px 10px' }}>
                暂无匹配 Key
              </div>
            ) : (
              keys.map((item) => (
                <div
                  key={item.key}
                  className={`rv-tree-table-row ${selectedKey?.key === item.key ? 'is-active' : ''}`}
                  style={{ paddingLeft: 8 }}
                  onClick={() => void inspectKey(item)}
                >
                  <span className="rv-er-fk-pill mono">{item.keyType.slice(0, 4).toUpperCase()}</span>
                  <span className="rv-truncate mono">{item.key}</span>
                  <span className="rv-tree-col-count mono" style={{ marginLeft: 'auto' }}>
                    {item.ttlSeconds < 0 ? '∞' : `${item.ttlSeconds}s`}
                  </span>
                </div>
              ))
            )}
            {nextCursor !== '0' && activeSession && (
              <button
                type="button"
                className="btn"
                style={{ width: '100%', marginTop: 6 }}
                disabled={scanning}
                onClick={() => void runScan(activeSession.sessionId, nextCursor, true, pattern)}
              >
                游标加载下一页 (cursor={nextCursor})
              </button>
            )}
          </div>
        </div>

        {/* Right: Value Inspector + Safe CLI */}
        <div className="rv-redis-detail-pane">
          <div className="rv-redis-inspector">
            {!selectedKey ? (
              <div className="rv-redis-empty">
                <IconLayers size={24} />
                <div className="rv-redis-empty-title">
                  {activeSession
                    ? '从左侧点击任意 Key 查看值与 TTL'
                    : '尚未连接 Redis 实例'}
                </div>
                <div className="rv-muted" style={{ fontSize: 11.5 }}>
                  {activeSession
                    ? '支持游标 SCAN 分页检索，生产环境自动禁用 KEYS *'
                    : '点击下方或右上角连接按钮建立安全 Redis 会话'}
                </div>
                {!activeSession && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ marginTop: 4 }}
                    onClick={() => setShowConnectForm(true)}
                  >
                    + 连接真实 Redis
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="rv-sql-toolbar">
                  <div className="rv-grid-toolbar-group">
                    <span className="rv-er-fk-pill mono">{selectedKey.keyType.toUpperCase()}</span>
                    <strong className="mono">{selectedKey.key}</strong>
                  </div>
                  <div className="rv-grid-toolbar-group">
                    <input
                      className="rv-input mono"
                      style={{ width: 88, height: 26 }}
                      placeholder="TTL (秒)"
                      value={ttlDraft}
                      onChange={(e) => setTtlDraft(e.target.value)}
                    />
                    <button type="button" className="btn" onClick={() => void handleApplyTtl()}>
                      设置 TTL
                    </button>
                    {selectedKey.keyType === 'string' && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => void handleSaveStringValue()}
                      >
                        <IconCheck size={12} />
                        <span>保存值</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-danger-soft"
                      onClick={() => void handleDeleteKey()}
                    >
                      <IconTrash size={12} />
                      <span>删除</span>
                    </button>
                  </div>
                </div>
                <div style={{ flex: 1, padding: 12, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                  <textarea
                    className="rv-sql-editor mono"
                    style={{ flex: 1, resize: 'none' }}
                    value={loadingVal ? '加载中...' : keyValueText}
                    onChange={(e) => setKeyValueText(e.target.value)}
                    readOnly={selectedKey.keyType !== 'string'}
                  />
                </div>
              </>
            )}
          </div>

          <div className="rv-redis-cli">
            <div className="rv-sql-result-bar">
              <span className="rv-th-left mono" style={{ fontSize: 11.5 }}>
                <IconTerminal size={12} />
                <strong>安全 Redis CLI（白名单 + 生产禁 KEYS * + 阻塞命令隔离）</strong>
              </span>
              <div className="rv-grid-toolbar-group">
                <button type="button" className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} onClick={() => setCliInput('SCAN 0 MATCH session:* COUNT 5')}>
                  SCAN 示例
                </button>
                <button type="button" className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} onClick={() => setCliInput('INFO')}>
                  INFO
                </button>
                <button type="button" className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} onClick={() => setCliInput('KEYS *')}>
                  测试 KEYS * 拦截
                </button>
              </div>
            </div>

            <form
              className="rv-where-bar"
              onSubmit={(e) => {
                e.preventDefault();
                const cmd = cliInput;
                setCliInput('');
                void runCli(cmd);
              }}
            >
              <input
                className="rv-input mono"
                style={{ flex: 1, height: 27 }}
                disabled={!activeSession}
                placeholder={
                  activeSession
                    ? '输入允许的 Redis 命令，如 PING / SCAN 0 MATCH * COUNT 10 / GET <key>...'
                    : '请先连接 Redis 会话后再执行命令...'
                }
                value={cliInput}
                onChange={(e) => setCliInput(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-primary"
                style={{ height: 27 }}
                disabled={!activeSession || !cliInput.trim()}
              >
                <IconPlay size={11} />
                <span>执行</span>
              </button>
            </form>

            <div className="rv-history-list" style={{ padding: '8px 12px' }}>
              {cliLogs.length === 0 ? (
                <div className="rv-muted mono">等待执行命令（未知命令、FLUSHALL、SUBSCRIBE 与生产/预发 KEYS * 均由 Rust 强拦截）</div>
              ) : (
                cliLogs.map((log) => (
                  <div key={log.id} className="rv-ddl-block">
                    <div className="rv-history-meta mono">
                      <span className={log.isError ? 'danger' : 'ok'}>&gt; {log.command}</span>
                      {log.latencyMs !== undefined && <span>{log.latencyMs} ms</span>}
                    </div>
                    <pre
                      className={`rv-history-sql mono ${log.isError ? 'danger' : ''}`}
                      style={{ margin: 0, whiteSpace: 'pre-wrap' }}
                    >
                      {log.output}
                    </pre>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
