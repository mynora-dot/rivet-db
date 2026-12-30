import React, { useCallback, useEffect, useState } from 'react';
import {
  IconActivity,
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconDownload,
  IconExternalLink,
  IconFolderOpen,
  IconHardDrive,
  IconInfo,
  IconKeyboard,
  IconLock,
  IconMonitor,
  IconMoon,
  IconRefresh,
  IconRivetMark,
  IconRotateCcw,
  IconSave,
  IconSettings,
  IconShield,
  IconSparkles,
  IconSun,
  IconTerminal,
  IconTrash,
  IconX,
} from '../components/Icons';
import { toast } from '../components/Toast';
import { AiConfigPanel } from '../ai/AiConfigPanel';
import { formatIpcError } from '../ipc/query_v1';
import {
  clearLocalQueryHistory,
  DEFAULT_SHIPHUB_APP_ID,
  DEFAULT_SHIPHUB_SERVER_URL,
  getDiagnosticsInfo,
  openStorageDirectory,
  type AppSettingsDto,
  type DiagnosticsInfoDto,
  type GridCopyFormatPref,
  type GridDatetimeFormatPref,
  type StorageDirTarget,
  type ThemePreference,
  type UiDensity,
  type UpdateChannel,
} from '../ipc/settings';
import { useSettingsStore } from '../store/settings';

export type SettingsSectionId =
  | 'updates'
  | 'appearance'
  | 'editorGrid'
  | 'security'
  | 'ai'
  | 'storage'
  | 'shortcuts';

export interface SettingsModalProps {
  initialSection?: SettingsSectionId;
  onOpenOpsSubView?: (subView: 'audit' | 'pii') => void;
  onResetUiLayout?: () => void;
  onClose: () => void;
}

const isTauriRuntime =
  typeof window !== 'undefined' &&
  '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatIsoTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

const SHORTCUT_GROUPS: Array<{
  group: string;
  items: Array<{ keys: string; desc: string; scope: string }>;
}> = [
  {
    group: '全局与导航',
    items: [
      { keys: 'Ctrl / ⌘ + K', desc: '打开 / 关闭命令面板', scope: '工作区' },
      { keys: 'Ctrl / ⌘ + ,', desc: '打开 / 关闭应用设置', scope: '工作区' },
      { keys: 'Ctrl / ⌘ + T', desc: '新建 SQL 查询标签页', scope: '工作区' },
      { keys: 'Ctrl / ⌘ + W', desc: '取消当前任务并关闭活动标签页', scope: '工作区' },
      { keys: 'Esc', desc: '关闭顶层弹窗或取消当前浮层', scope: '全局' },
    ],
  },
  {
    group: 'SQL 编辑器与数据网格',
    items: [
      { keys: 'Ctrl / ⌘ + Enter', desc: '执行当前 SQL 或选中语句', scope: 'SQL 标签页' },
      { keys: 'Ctrl / ⌘ + S', desc: '保存 SQL 查询 / 提交表格暂存变更', scope: 'SQL / 表格' },
      { keys: 'Ctrl / ⌘ + I', desc: '打开行内 AI SQL 助手（需启用 AI）', scope: 'SQL 标签页' },
      { keys: 'Alt + \\', desc: '触发 AI 行内幽灵补全（Tab 采纳 / Esc 取消）', scope: 'SQL 编辑器' },
      { keys: 'Ctrl / ⌘ + F', desc: '在 SQL 编辑器中查找 / 替换', scope: 'SQL 编辑器' },
      { keys: 'Ctrl / ⌘ + /', desc: '切换 SQL 行注释', scope: 'SQL 编辑器' },
      { keys: 'Ctrl / ⌘ + C', desc: '按默认复制格式复制所选单元格区域', scope: '数据网格' },
    ],
  },
];

const NAV_ITEMS: Array<{
  id: SettingsSectionId;
  label: string;
  desc: string;
  icon: React.ReactNode;
}> = [
  { id: 'updates', label: '更新与关于', desc: 'ShipHub 自动更新', icon: <IconDownload size={14} /> },
  { id: 'appearance', label: '外观与常规', desc: '主题、密度与启动', icon: <IconMonitor size={14} /> },
  { id: 'editorGrid', label: '编辑器与网格', desc: 'SQL 与分页复制', icon: <IconTerminal size={14} /> },
  { id: 'security', label: '安全与审计', desc: '生产锁与保留期', icon: <IconShield size={14} /> },
  { id: 'ai', label: 'AI 助手', desc: 'Provider 与 Keyring', icon: <IconSparkles size={14} /> },
  { id: 'storage', label: '存储与诊断', desc: '目录、缓存与统计', icon: <IconHardDrive size={14} /> },
  { id: 'shortcuts', label: '快捷键', desc: '键盘操作速查', icon: <IconKeyboard size={14} /> },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  initialSection = 'updates',
  onOpenOpsSubView,
  onResetUiLayout,
  onClose,
}) => {
  const [section, setSection] = useState<SettingsSectionId>(initialSection);

  const settings = useSettingsStore((s) => s.settings);
  const saving = useSettingsStore((s) => s.saving);
  const updateChecking = useSettingsStore((s) => s.updateChecking);
  const updateResult = useSettingsStore((s) => s.updateResult);
  const updateError = useSettingsStore((s) => s.updateError);
  const download = useSettingsStore((s) => s.download);
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const resetSettings = useSettingsStore((s) => s.resetSettings);
  const checkUpdates = useSettingsStore((s) => s.checkUpdates);
  const startDownloadUpdate = useSettingsStore((s) => s.startDownloadUpdate);
  const cancelDownload = useSettingsStore((s) => s.cancelDownload);
  const launchInstaller = useSettingsStore((s) => s.launchInstaller);
  const openDownloadPage = useSettingsStore((s) => s.openDownloadPage);

  // ShipHub advanced server config draft
  const [showShipHubAdvanced, setShowShipHubAdvanced] = useState(false);
  const [serverUrlDraft, setServerUrlDraft] = useState(settings.updateServerUrl);
  const [appIdDraft, setAppIdDraft] = useState(settings.updateAppId);

  useEffect(() => {
    setServerUrlDraft(settings.updateServerUrl);
    setAppIdDraft(settings.updateAppId);
  }, [settings.updateServerUrl, settings.updateAppId]);

  // Storage & diagnostics state
  const [diag, setDiag] = useState<DiagnosticsInfoDto | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [confirmResetAll, setConfirmResetAll] = useState(false);

  const loadDiagnostics = useCallback(async () => {
    setDiagLoading(true);
    try {
      if (isTauriRuntime) {
        const info = await getDiagnosticsInfo();
        setDiag(info);
      } else {
        setDiag({
          appVersion: '0.1.0-dev',
          os: 'windows',
          arch: 'x64',
          dataDir: '(浏览器预览模式 · 无本地目录)',
          metaDbPath: '(浏览器预览模式)',
          metaDbBytes: 0,
          exportDir: '(浏览器预览模式)',
          updatesDir: '(浏览器预览模式)',
          connectionCount: 1,
          savedQueryCount: 0,
          queryHistoryCount: 0,
          auditRecordCount: 0,
          auditRetentionDays: settings.auditRetentionDays,
        });
      }
    } catch (err) {
      toast.error(`读取诊断信息失败: ${formatIpcError(err)}`);
    } finally {
      setDiagLoading(false);
    }
  }, [settings.auditRetentionDays]);

  useEffect(() => {
    if (section === 'storage' || section === 'updates') {
      void loadDiagnostics();
    }
  }, [section, loadDiagnostics]);

  const patchSetting = async (patch: Partial<AppSettingsDto>, successMsg?: string) => {
    try {
      await updateSettings(patch);
      if (successMsg) toast.success(successMsg);
    } catch (err) {
      toast.error(`保存设置失败: ${formatIpcError(err)}`);
    }
  };

  const handleSaveShipHubConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const saved = await updateSettings({
        updateServerUrl: serverUrlDraft.trim() || DEFAULT_SHIPHUB_SERVER_URL,
        updateAppId: appIdDraft.trim() || DEFAULT_SHIPHUB_APP_ID,
      });
      toast.success(`ShipHub 配置已保存（${saved.updateServerUrl} · ${saved.updateAppId}）`);
    } catch (err) {
      toast.error(formatIpcError(err));
    }
  };

  const handleCheckUpdates = async () => {
    try {
      // Persist any edited server/appId first if modified
      const trimmedUrl = serverUrlDraft.trim();
      const trimmedApp = appIdDraft.trim();
      if (
        (trimmedUrl && trimmedUrl !== settings.updateServerUrl) ||
        (trimmedApp && trimmedApp !== settings.updateAppId)
      ) {
        await updateSettings({
          updateServerUrl: trimmedUrl || DEFAULT_SHIPHUB_SERVER_URL,
          updateAppId: trimmedApp || DEFAULT_SHIPHUB_APP_ID,
        });
      }
      const res = await checkUpdates({ silent: false });
      if (!res) return;
      if (res.status === 'updateAvailable') {
        toast.info(
          res.forceUpdate
            ? `发现强制更新 v${res.latestVersion}，请尽快升级`
            : `发现新版本 v${res.latestVersion}`,
        );
      } else if (res.status === 'upToDate') {
        toast.success(`当前已是最新版本（v${res.currentVersion}）`);
      } else if (res.status === 'notConfigured') {
        toast.warn(res.message ?? `ShipHub 尚未配置应用「${res.appId}」`);
      }
    } catch (err) {
      toast.error(`检查更新失败: ${formatIpcError(err)}`);
    }
  };

  const handleDownloadUpdate = async () => {
    try {
      await startDownloadUpdate();
      toast.success('安装包下载完成且 SHA-256 校验通过，可立即启动安装');
    } catch (err) {
      toast.error(formatIpcError(err));
    }
  };

  const handleLaunchInstaller = async () => {
    try {
      await launchInstaller();
      toast.info('已拉起安装包程序，请按向导完成升级');
    } catch (err) {
      toast.error(`启动安装器失败: ${formatIpcError(err)}`);
    }
  };

  const handleOpenDownloadPage = async () => {
    try {
      await openDownloadPage();
    } catch (err) {
      toast.error(`打开下载页失败: ${formatIpcError(err)}`);
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`已复制${label}`);
    } catch {
      toast.error(`无法写入剪贴板，请手动复制${label}`);
    }
  };

  const handleOpenDir = async (target: StorageDirTarget) => {
    if (!isTauriRuntime) {
      toast.info('浏览器预览模式下无法打开本地文件系统目录');
      return;
    }
    try {
      await openStorageDirectory(target);
    } catch (err) {
      toast.error(`打开目录失败: ${formatIpcError(err)}`);
    }
  };

  const handleClearHistory = async () => {
    try {
      if (isTauriRuntime) {
        const deleted = await clearLocalQueryHistory();
        toast.success(`已清空 ${deleted} 条本地查询历史记录`);
        await loadDiagnostics();
      } else {
        toast.success('已清空预览模式查询历史');
      }
      setConfirmClearHistory(false);
    } catch (err) {
      toast.error(`清空历史失败: ${formatIpcError(err)}`);
    }
  };

  const handleCopyDiagnostics = async () => {
    const payload = [
      `Rivet Version: ${diag?.appVersion ?? updateResult?.currentVersion ?? '0.1.0-dev'}`,
      `Platform: ${diag?.os ?? updateResult?.platform ?? 'unknown'} (${diag?.arch ?? updateResult?.arch ?? 'unknown'})`,
      `Theme: ${settings.theme} | Density: ${settings.density}`,
      `ShipHub: ${settings.updateServerUrl} (app_id=${settings.updateAppId}, channel=${settings.updateChannel})`,
      `Device ID: ${settings.updateDeviceId || '(uninitialized)'}`,
      `Meta DB: ${diag?.metaDbPath ?? '—'} (${formatBytes(diag?.metaDbBytes ?? 0)})`,
      `Counts: connections=${diag?.connectionCount ?? 0}, savedQueries=${diag?.savedQueryCount ?? 0}, history=${diag?.queryHistoryCount ?? 0}, audit=${diag?.auditRecordCount ?? 0}`,
    ].join('\n');
    await handleCopyText(payload, '环境诊断信息');
  };

  const handleResetDefaults = async () => {
    try {
      await resetSettings();
      setConfirmResetAll(false);
      toast.success('已恢复全部默认设置（保留当前设备 ID）');
    } catch (err) {
      toast.error(`恢复默认设置失败: ${formatIpcError(err)}`);
    }
  };

  const downloadPercent =
    download.totalBytes > 0
      ? Math.min(100, Math.round((download.downloadedBytes / download.totalBytes) * 100))
      : 0;

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <div
        className="rv-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="应用设置"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="rv-palette-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <IconSettings size={15} />
            <strong style={{ fontSize: 13 }}>应用设置</strong>
            <span className="rv-muted mono" style={{ fontSize: 11 }}>
              Ctrl+,
            </span>
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            {saving && (
              <span className="rv-muted" style={{ fontSize: 11 }}>
                保存中…
              </span>
            )}
            <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭设置">
              <IconX size={14} />
            </button>
          </div>
        </div>

        {/* Two-Pane Body */}
        <div className="rv-settings-shell">
          <nav className="rv-settings-nav" aria-label="设置分类">
            {NAV_ITEMS.map((item) => {
              const active = section === item.id;
              const showBadge = item.id === 'updates' && Boolean(updateResult?.hasUpdate);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`rv-settings-nav-item ${active ? 'is-active' : ''}`}
                  onClick={() => setSection(item.id)}
                >
                  <span className="rv-settings-nav-icon">{item.icon}</span>
                  <span className="rv-settings-nav-text">
                    <span className="rv-settings-nav-title">
                      {item.label}
                      {showBadge && <span className="rv-update-dot" title="有可用更新" />}
                    </span>
                    <span className="rv-settings-nav-desc">{item.desc}</span>
                  </span>
                </button>
              );
            })}
          </nav>

          <div className="rv-settings-content">
            {/* 1. UPDATES & ABOUT */}
            {section === 'updates' && (
              <div className="rv-settings-section">
                <div className="rv-settings-hero">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div className="rv-settings-brand-badge">
                      <IconRivetMark size={24} />
                    </div>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong style={{ fontSize: 15 }}>Rivet DB</strong>
                        <span className="rv-badge mono">
                          v{diag?.appVersion ?? updateResult?.currentVersion ?? '0.1.0-dev'}
                        </span>
                        <span className="rv-badge mono">
                          {diag?.os ?? updateResult?.platform ?? 'windows'} /{' '}
                          {diag?.arch ?? updateResult?.arch ?? 'x64'}
                        </span>
                      </div>
                      <div className="rv-muted" style={{ fontSize: 11.5, marginTop: 3 }}>
                        更新源：ShipHub（<span className="mono">{settings.updateServerUrl}</span> ·{' '}
                        <span className="mono">{settings.updateAppId}</span>）
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleCheckUpdates()}
                      disabled={updateChecking}
                    >
                      <IconRefresh size={13} />
                      <span>{updateChecking ? '检查中…' : '立即检查更新'}</span>
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleOpenDownloadPage()}
                      title="在浏览器中打开 ShipHub 应用下载页"
                    >
                      <IconExternalLink size={13} />
                      <span>下载页</span>
                    </button>
                  </div>
                </div>

                {/* Update Status Banner */}
                {updateError && (
                  <div className="rv-error-banner">
                    <IconAlertTriangle size={14} />
                    <span>{updateError}</span>
                  </div>
                )}

                {updateResult && updateResult.status === 'upToDate' && (
                  <div className="rv-ok-banner">
                    <IconCheck size={14} />
                    <span>
                      当前已是最新{updateResult.channel === 'beta' ? '内测' : '稳定'}版本
                      {updateResult.latestVersion ? `（线上最新 v${updateResult.latestVersion}）` : ''}
                      {updateResult.message ? ` · ${updateResult.message}` : ''}
                      {' · '}上次检查：{formatIsoTime(updateResult.checkedAt)}
                    </span>
                  </div>
                )}

                {updateResult && updateResult.status === 'notConfigured' && (
                  <div className="rv-warn-banner">
                    <IconInfo size={14} />
                    <span>
                      {updateResult.message ??
                        `ShipHub 上尚未找到应用「${updateResult.appId}」，请在 ShipHub 后台创建该应用并开启「应用更新」模块。`}
                    </span>
                  </div>
                )}

                {updateResult && updateResult.status === 'updateAvailable' && updateResult.asset && (
                  <div className="rv-update-card">
                    <div className="rv-update-card-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 14 }}>
                          发现新版本 v{updateResult.latestVersion}
                        </strong>
                        <span className="rv-badge mono">{updateResult.channel}</span>
                        {updateResult.forceUpdate && (
                          <span className="rv-badge is-danger">强制更新</span>
                        )}
                      </div>
                      <span className="rv-muted" style={{ fontSize: 11.5 }}>
                        发布于 {formatIsoTime(updateResult.publishedAt)}
                      </span>
                    </div>

                    {updateResult.forceUpdate && (
                      <div className="rv-warn-banner" style={{ marginTop: 8 }}>
                        <IconAlertTriangle size={14} />
                        <span>
                          此版本包含强制升级要求
                          {updateResult.minSupportedVersion
                            ? `（最低支持版本 v${updateResult.minSupportedVersion}）`
                            : ''}
                          ，建议立即下载并安装。
                        </span>
                      </div>
                    )}

                    <div className="rv-update-meta mono">
                      <span>安装包：{updateResult.asset.fileName}</span>
                      <span>体积：{formatBytes(updateResult.asset.sizeBytes)}</span>
                      <span>
                        SHA-256：{updateResult.asset.sha256.slice(0, 16)}…
                      </span>
                    </div>

                    {updateResult.changelog && (
                      <div className="rv-update-changelog">
                        <div className="rv-settings-label" style={{ marginBottom: 4 }}>
                          更新日志
                        </div>
                        <pre className="rv-changelog-pre">{updateResult.changelog}</pre>
                      </div>
                    )}

                    {/* Download Progress & Actions */}
                    {(download.phase === 'downloading' || download.phase === 'verifying') && (
                      <div className="rv-download-progress">
                        <div className="rv-download-progress-top">
                          <span>
                            {download.phase === 'verifying'
                              ? '正在校验安装包 SHA-256 完整性…'
                              : `正在下载 ${download.fileName ?? ''} (${formatBytes(download.downloadedBytes)} / ${formatBytes(download.totalBytes)})`}
                          </span>
                          <span className="mono">{downloadPercent}%</span>
                        </div>
                        <div className="rv-progress-track">
                          <div
                            className="rv-progress-fill"
                            style={{ width: `${download.phase === 'verifying' ? 100 : downloadPercent}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {download.phase === 'error' && download.error && (
                      <div className="rv-error-banner" style={{ marginTop: 8 }}>
                        <IconAlertTriangle size={14} />
                        <span>{download.error}</span>
                      </div>
                    )}

                    {download.phase === 'ready' && (
                      <div className="rv-ok-banner" style={{ marginTop: 8 }}>
                        <IconCheck size={14} />
                        <span>
                          SHA-256 校验通过{download.reusedCache ? '（已复用本地缓存）' : ''}：
                          <span className="mono">{download.fileName}</span>
                        </span>
                      </div>
                    )}

                    <div className="rv-update-actions">
                      {download.phase === 'downloading' ? (
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={() => void cancelDownload()}
                        >
                          <IconX size={13} />
                          <span>取消下载</span>
                        </button>
                      ) : download.phase === 'ready' ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => void handleLaunchInstaller()}
                          >
                            <IconDownload size={13} />
                            <span>启动安装程序</span>
                          </button>
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void handleOpenDir('updates')}
                          >
                            <IconFolderOpen size={13} />
                            <span>打开安装包目录</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => void handleDownloadUpdate()}
                          disabled={download.phase === 'verifying'}
                        >
                          <IconDownload size={13} />
                          <span>下载并校验更新</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleOpenDownloadPage()}
                      >
                        <IconExternalLink size={13} />
                        <span>前往 ShipHub 下载页</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Update Preferences */}
                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">更新策略</div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">更新通道</div>
                      <div className="rv-settings-hint">
                        Stable 为稳定正式版；Beta 接收预发布与灰度内测版本（支持 ShipHub 白名单）
                      </div>
                    </div>
                    <div className="rv-segmented">
                      {(['stable', 'beta'] as UpdateChannel[]).map((ch) => (
                        <button
                          key={ch}
                          type="button"
                          className={`rv-seg-btn ${settings.updateChannel === ch ? 'is-active' : ''}`}
                          onClick={() =>
                            void patchSetting(
                              { updateChannel: ch },
                              `已切换为 ${ch === 'beta' ? 'Beta 内测' : 'Stable 稳定'}通道`,
                            )
                          }
                        >
                          {ch === 'stable' ? 'Stable 稳定版' : 'Beta 内测版'}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">启动时自动检查更新</div>
                      <div className="rv-settings-hint">
                        应用启动后在后台静默检查一次；仅在发现更新时于顶栏显示提示徽标
                      </div>
                    </div>
                    <label className="rv-switch">
                      <input
                        type="checkbox"
                        checked={settings.updateAutoCheck}
                        onChange={(e) =>
                          void patchSetting({ updateAutoCheck: e.target.checked })
                        }
                      />
                      <span>{settings.updateAutoCheck ? '已开启' : '已关闭'}</span>
                    </label>
                  </div>

                  <div className="rv-settings-row">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="rv-settings-label">设备标识（Device ID）</div>
                      <div className="rv-settings-hint">
                        用于 ShipHub 灰度分桶（rollout）与 Beta 白名单放行，重置设置时保持不变
                      </div>
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <code className="rv-code-pill mono">
                        {settings.updateDeviceId || '初始化中…'}
                      </code>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleCopyText(settings.updateDeviceId, 'Device ID')}
                        disabled={!settings.updateDeviceId}
                      >
                        <IconCopy size={12} />
                        <span>复制</span>
                      </button>
                    </div>
                  </div>
                </div>

                {/* Collapsible ShipHub Advanced Config */}
                <div className="rv-settings-group">
                  <button
                    type="button"
                    className="rv-settings-collapse-btn"
                    onClick={() => setShowShipHubAdvanced((v) => !v)}
                  >
                    <span>ShipHub 更新源高级配置</span>
                    <span className="rv-muted mono" style={{ fontSize: 11 }}>
                      {showShipHubAdvanced ? '收起' : '展开'}
                    </span>
                  </button>

                  {showShipHubAdvanced && (
                    <form
                      onSubmit={(e) => void handleSaveShipHubConfig(e)}
                      style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}
                    >
                      <div className="rv-form-row">
                        <label className="rv-field">
                          <span>ShipHub 服务地址（远程仅允许 HTTPS）</span>
                          <input
                            className="rv-input mono"
                            value={serverUrlDraft}
                            onChange={(e) => setServerUrlDraft(e.target.value)}
                            placeholder={DEFAULT_SHIPHUB_SERVER_URL}
                          />
                        </label>
                        <label className="rv-field">
                          <span>ShipHub App ID</span>
                          <input
                            className="rv-input mono"
                            value={appIdDraft}
                            onChange={(e) => setAppIdDraft(e.target.value)}
                            placeholder={DEFAULT_SHIPHUB_APP_ID}
                          />
                        </label>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span className="rv-muted" style={{ fontSize: 11 }}>
                          更新请求统一由 Rust 后端发起，不放宽前端 WebView CSP。
                        </span>
                        <button type="submit" className="btn btn-primary" disabled={saving}>
                          <IconSave size={13} />
                          <span>保存更新源</span>
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            )}

            {/* 2. APPEARANCE & GENERAL */}
            {section === 'appearance' && (
              <div className="rv-settings-section">
                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">主题外观</div>
                  <div className="rv-theme-cards">
                    {(
                      [
                        { id: 'light', label: '浅色主题', desc: '明亮清晰的日常办公观感', icon: <IconSun size={16} /> },
                        { id: 'dark', label: '深色主题', desc: '低眩光夜间高对比度界面', icon: <IconMoon size={16} /> },
                        { id: 'system', label: '跟随系统', desc: '自动响应操作系统深浅模式', icon: <IconMonitor size={16} /> },
                      ] as Array<{ id: ThemePreference; label: string; desc: string; icon: React.ReactNode }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`rv-theme-card ${settings.theme === opt.id ? 'is-active' : ''}`}
                        onClick={() => void patchSetting({ theme: opt.id })}
                      >
                        <span className="rv-theme-card-icon">{opt.icon}</span>
                        <strong>{opt.label}</strong>
                        <span className="rv-muted" style={{ fontSize: 11 }}>
                          {opt.desc}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">界面密度与启动行为</div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">信息密度</div>
                      <div className="rv-settings-hint">
                        紧凑模式会适当收窄工具栏、侧边栏与网格行高，同屏展示更多数据
                      </div>
                    </div>
                    <div className="rv-segmented">
                      {(
                        [
                          { id: 'standard', label: '标准' },
                          { id: 'compact', label: '紧凑' },
                        ] as Array<{ id: UiDensity; label: string }>
                      ).map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          className={`rv-seg-btn ${settings.density === d.id ? 'is-active' : ''}`}
                          onClick={() => void patchSetting({ density: d.id })}
                        >
                          {d.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">启动时恢复上次打开的标签页</div>
                      <div className="rv-settings-hint">
                        仅恢复标签结构与非敏感 SQL 草稿；连接本身仍保持关闭，需手动连接
                      </div>
                    </div>
                    <label className="rv-switch">
                      <input
                        type="checkbox"
                        checked={settings.restoreTabsOnStartup}
                        onChange={(e) =>
                          void patchSetting({ restoreTabsOnStartup: e.target.checked })
                        }
                      />
                      <span>{settings.restoreTabsOnStartup ? '已开启' : '已关闭'}</span>
                    </label>
                  </div>
                </div>
              </div>
            )}

            {/* 3. EDITOR & DATA GRID */}
            {section === 'editorGrid' && (
              <div className="rv-settings-section">
                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">SQL 编辑器</div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">字体大小</div>
                      <div className="rv-settings-hint">实时作用于所有已打开的 CodeMirror SQL 控制台</div>
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                      <input
                        type="range"
                        min={11}
                        max={20}
                        step={1}
                        value={settings.editorFontSize}
                        onChange={(e) =>
                          void patchSetting({ editorFontSize: Number(e.target.value) })
                        }
                      />
                      <span className="rv-badge mono">{settings.editorFontSize} px</span>
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">行高</div>
                      <div className="rv-settings-hint">控制 SQL 代码行间距</div>
                    </div>
                    <div className="rv-segmented">
                      {[1.4, 1.55, 1.65, 1.8].map((lh) => (
                        <button
                          key={lh}
                          type="button"
                          className={`rv-seg-btn mono ${Math.abs(settings.editorLineHeight - lh) < 0.03 ? 'is-active' : ''}`}
                          onClick={() => void patchSetting({ editorLineHeight: lh })}
                        >
                          {lh.toFixed(2)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">Tab 缩进宽度</div>
                      <div className="rv-settings-hint">缩进与格式化使用的空格数</div>
                    </div>
                    <div className="rv-segmented">
                      {([2, 4] as const).map((ts) => (
                        <button
                          key={ts}
                          type="button"
                          className={`rv-seg-btn mono ${settings.editorTabSize === ts ? 'is-active' : ''}`}
                          onClick={() => void patchSetting({ editorTabSize: ts })}
                        >
                          {ts} 空格
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">自动换行</div>
                      <div className="rv-settings-hint">长 SQL 语句按编辑器宽度折行显示</div>
                    </div>
                    <label className="rv-switch">
                      <input
                        type="checkbox"
                        checked={settings.editorWordWrap}
                        onChange={(e) =>
                          void patchSetting({ editorWordWrap: e.target.checked })
                        }
                      />
                      <span>{settings.editorWordWrap ? '已开启' : '已关闭'}</span>
                    </label>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">输入时自动补全 Schema</div>
                      <div className="rv-settings-hint">
                        关闭后仍可手动按 Ctrl+Space 唤出表名与列名补全
                      </div>
                    </div>
                    <label className="rv-switch">
                      <input
                        type="checkbox"
                        checked={settings.editorAutocomplete}
                        onChange={(e) =>
                          void patchSetting({ editorAutocomplete: e.target.checked })
                        }
                      />
                      <span>{settings.editorAutocomplete ? '已开启' : '已关闭'}</span>
                    </label>
                  </div>
                </div>

                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">数据网格（DataGrid）</div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">新开表标签默认分页行数</div>
                      <div className="rv-settings-hint">仅影响新打开的数据表分页初始值</div>
                    </div>
                    <div className="rv-segmented">
                      {([50, 100, 500, 1000] as const).map((ps) => (
                        <button
                          key={ps}
                          type="button"
                          className={`rv-seg-btn mono ${settings.gridDefaultPageSize === ps ? 'is-active' : ''}`}
                          onClick={() => void patchSetting({ gridDefaultPageSize: ps })}
                        >
                          {ps}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">默认剪贴板复制格式（Ctrl+C）</div>
                      <div className="rv-settings-hint">表格选区按 Ctrl+C 时默认使用的格式</div>
                    </div>
                    <div className="rv-segmented">
                      {(
                        [
                          { id: 'tsv', label: 'TSV' },
                          { id: 'csv', label: 'CSV' },
                          { id: 'json', label: 'JSON' },
                          { id: 'markdown', label: 'MD' },
                          { id: 'sql', label: 'SQL' },
                        ] as Array<{ id: GridCopyFormatPref; label: string }>
                      ).map((fmt) => (
                        <button
                          key={fmt.id}
                          type="button"
                          className={`rv-seg-btn mono ${settings.gridDefaultCopyFormat === fmt.id ? 'is-active' : ''}`}
                          onClick={() => void patchSetting({ gridDefaultCopyFormat: fmt.id })}
                        >
                          {fmt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">NULL 值占位显示</div>
                      <div className="rv-settings-hint">数据网格中空值的视觉标识</div>
                    </div>
                    <div className="rv-segmented">
                      {(['NULL', '(null)', '∅'] as const).map((nd) => (
                        <button
                          key={nd}
                          type="button"
                          className={`rv-seg-btn mono ${settings.gridNullDisplay === nd ? 'is-active' : ''}`}
                          onClick={() => void patchSetting({ gridNullDisplay: nd })}
                        >
                          {nd}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">时间戳显示格式</div>
                      <div className="rv-settings-hint">仅影响前端展示，提交编辑与导出仍保持原始无损值</div>
                    </div>
                    <div className="rv-segmented">
                      {(
                        [
                          { id: 'raw', label: '原始值' },
                          { id: 'local', label: '本地时间' },
                          { id: 'utc', label: 'UTC' },
                        ] as Array<{ id: GridDatetimeFormatPref; label: string }>
                      ).map((dt) => (
                        <button
                          key={dt.id}
                          type="button"
                          className={`rv-seg-btn ${settings.gridDatetimeFormat === dt.id ? 'is-active' : ''}`}
                          onClick={() => void patchSetting({ gridDatetimeFormat: dt.id })}
                        >
                          {dt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 4. SECURITY & AUDIT */}
            {section === 'security' && (
              <div className="rv-settings-section">
                <div className="rv-warn-banner">
                  <IconLock size={14} />
                  <span>
                    安全底线由 Rust 内核强制执行：生产连接默认只读、写入能力最长不超过 15 分钟、敏感字段由后端
                    MaskingPolicy 脱敏、密钥仅存于操作系统 Keyring。
                  </span>
                </div>

                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">默认安全策略</div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">生产环境临时解锁默认有效期</div>
                      <div className="rv-settings-hint">
                        解锁弹窗默认选中的有效时长（受 Rust 硬上限 15 分钟约束）
                      </div>
                    </div>
                    <div className="rv-segmented">
                      {[
                        { sec: 300, label: '5 分钟' },
                        { sec: 600, label: '10 分钟' },
                        { sec: 900, label: '15 分钟' },
                      ].map((opt) => (
                        <button
                          key={opt.sec}
                          type="button"
                          className={`rv-seg-btn ${settings.prodUnlockDefaultTtlSeconds === opt.sec ? 'is-active' : ''}`}
                          onClick={() =>
                            void patchSetting({ prodUnlockDefaultTtlSeconds: opt.sec })
                          }
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">本地 AEAD 审计日志保留天数</div>
                      <div className="rv-settings-hint">
                        保存后立即生效于后续新写入的加密审计记录（rivet_meta.db）
                      </div>
                    </div>
                    <div className="rv-segmented">
                      {[7, 30, 90, 180, 365].map((days) => (
                        <button
                          key={days}
                          type="button"
                          className={`rv-seg-btn mono ${settings.auditRetentionDays === days ? 'is-active' : ''}`}
                          onClick={() =>
                            void patchSetting(
                              { auditRetentionDays: days },
                              `审计保留期已更新为 ${days} 天`,
                            )
                          }
                        >
                          {days}天
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">SQL 提交前确认行数</div>
                      <div className="rv-settings-hint">单句、脚本或手动事务累计影响行数超过此值时，需核对行数才能提交。</div>
                    </div>
                    <div className="rv-segmented">
                      {[1, 10, 100, 1000, 10000].map((rows) => (
                        <button type="button" key={rows}
                          className={`rv-seg-btn mono ${settings.sqlWriteConfirmRows === rows ? 'is-active' : ''}`}
                          onClick={() => void patchSetting({ sqlWriteConfirmRows: rows })}>
                          {rows} 行
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">高危 SQL 写入提示增强</div>
                      <div className="rv-settings-hint">
                        执行 DELETE/UPDATE/DDL 前在控制台突出显示 SQL Guard 风险摘要
                      </div>
                    </div>
                    <label className="rv-switch">
                      <input
                        type="checkbox"
                        checked={settings.confirmDangerousSql}
                        onChange={(e) =>
                          void patchSetting({ confirmDangerousSql: e.target.checked })
                        }
                      />
                      <span>{settings.confirmDangerousSql ? '已开启' : '已关闭'}</span>
                    </label>
                  </div>
                </div>

                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">运维与脱敏规则管理</div>
                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">PII 脱敏规则与 AEAD 审计中心</div>
                      <div className="rv-settings-hint">
                        按连接或全局自定义列脱敏规则、查看带防篡改校验的变更审计报告
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          onOpenOpsSubView?.('pii');
                          onClose();
                        }}
                      >
                        <IconShield size={13} />
                        <span>PII 规则</span>
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          onOpenOpsSubView?.('audit');
                          onClose();
                        }}
                      >
                        <IconActivity size={13} />
                        <span>审计日志</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 5. AI ASSISTANT (Unified Multi-Profile Config) */}
            {section === 'ai' && <AiConfigPanel />}

            {/* 6. STORAGE & DIAGNOSTICS */}
            {section === 'storage' && (
              <div className="rv-settings-section">
                <div className="rv-settings-group">
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 8,
                    }}
                  >
                    <div className="rv-settings-group-title" style={{ marginBottom: 0 }}>
                      本地元数据与统计
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void loadDiagnostics()}
                        disabled={diagLoading}
                      >
                        <IconRefresh size={12} />
                        <span>刷新</span>
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleCopyDiagnostics()}
                      >
                        <IconCopy size={12} />
                        <span>复制诊断信息</span>
                      </button>
                    </div>
                  </div>

                  <div className="rv-diag-grid">
                    <div className="rv-diag-stat">
                      <span className="rv-muted">已保存连接</span>
                      <strong className="mono">{diag?.connectionCount ?? '—'}</strong>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-muted">收藏查询</span>
                      <strong className="mono">{diag?.savedQueryCount ?? '—'}</strong>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-muted">查询历史</span>
                      <strong className="mono">{diag?.queryHistoryCount ?? '—'}</strong>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-muted">审计记录</span>
                      <strong className="mono">{diag?.auditRecordCount ?? '—'}</strong>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-muted">Meta DB 体积</span>
                      <strong className="mono">{formatBytes(diag?.metaDbBytes ?? 0)}</strong>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-muted">审计保留期</span>
                      <strong className="mono">{diag?.auditRetentionDays ?? settings.auditRetentionDays} 天</strong>
                    </div>
                  </div>
                </div>

                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">应用目录</div>
                  {(
                    [
                      { key: 'data', label: '应用数据目录', path: diag?.dataDir ?? '—' },
                      { key: 'exports', label: '默认导出目录', path: diag?.exportDir ?? '—' },
                      { key: 'updates', label: '更新安装包缓存目录', path: diag?.updatesDir ?? '—' },
                    ] as Array<{ key: StorageDirTarget; label: string; path: string }>
                  ).map((row) => (
                    <div className="rv-settings-row" key={row.key}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="rv-settings-label">{row.label}</div>
                        <div className="rv-settings-hint mono rv-truncate" title={row.path}>
                          {row.path}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleOpenDir(row.key)}
                      >
                        <IconFolderOpen size={13} />
                        <span>打开目录</span>
                      </button>
                    </div>
                  ))}
                </div>

                <div className="rv-settings-group">
                  <div className="rv-settings-group-title">维护与清理</div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">清空本地 SQL 查询历史</div>
                      <div className="rv-settings-hint">
                        清除 rivet_meta.db 中的脱敏历史记录，不影响已收藏的查询和审计日志
                      </div>
                    </div>
                    {confirmClearHistory ? (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={() => void handleClearHistory()}
                        >
                          确认清空
                        </button>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setConfirmClearHistory(false)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setConfirmClearHistory(true)}
                      >
                        <IconTrash size={13} />
                        <span>清空历史</span>
                      </button>
                    )}
                  </div>

                  <div className="rv-settings-row">
                    <div>
                      <div className="rv-settings-label">重置界面布局缓存</div>
                      <div className="rv-settings-hint">
                        将左右侧边栏宽度及折叠状态恢复为默认尺寸
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        onResetUiLayout?.();
                        toast.success('已重置侧边栏宽度与界面布局');
                      }}
                    >
                      <IconRotateCcw size={13} />
                      <span>重置布局</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* 7. SHORTCUTS */}
            {section === 'shortcuts' && (
              <div className="rv-settings-section">
                {SHORTCUT_GROUPS.map((grp) => (
                  <div className="rv-settings-group" key={grp.group}>
                    <div className="rv-settings-group-title">{grp.group}</div>
                    <div className="rv-shortcut-table">
                      {grp.items.map((item) => (
                        <div className="rv-shortcut-row" key={item.keys}>
                          <span className="rv-settings-label">{item.desc}</span>
                          <span className="rv-muted" style={{ fontSize: 11 }}>
                            {item.scope}
                          </span>
                          <kbd className="rv-kbd mono">{item.keys}</kbd>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="rv-settings-footer">
          <div>
            {confirmResetAll ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <span className="warn" style={{ fontSize: 12 }}>
                  确定恢复全部默认偏好设置？
                </span>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => void handleResetDefaults()}
                >
                  确认恢复
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setConfirmResetAll(false)}
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn"
                onClick={() => setConfirmResetAll(true)}
              >
                <IconRotateCcw size={13} />
                <span>恢复默认设置</span>
              </button>
            )}
          </div>

          <button type="button" className="btn btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
};
