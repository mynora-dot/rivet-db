import React, { useCallback, useEffect, useState } from 'react';
import {
  IconActivity,
  IconAlertTriangle,
  IconCheck,
  IconChevronRight,
  IconCopy,
  IconDownload,
  IconExternalLink,
  IconFolderOpen,
  IconHardDrive,
  IconInfo,
  IconKeyboard,
  IconLock,
  IconMonitor,
  IconRefresh,
  IconRivetMark,
  IconRotateCcw,
  IconSave,
  IconSettings,
  IconShield,
  IconSparkles,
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

function splitFormatBytes(bytes: number): { value: string; unit: string } {
  if (!Number.isFinite(bytes) || bytes <= 0) return { value: '0', unit: 'B' };
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return {
    value: val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1),
    unit: units[idx]!,
  };
}

function formatBytes(bytes: number): string {
  const { value, unit } = splitFormatBytes(bytes);
  return `${value} ${unit}`;
}

function formatIsoTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

const isMacPlatform =
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

const MOD_KEY = isMacPlatform ? '⌘' : 'Ctrl';

const SHORTCUT_GROUPS: Array<{
  group: string;
  items: Array<{ keys: string[]; desc: string; scope: string }>;
}> = [
  {
    group: '全局与导航',
    items: [
      { keys: [MOD_KEY, 'K'], desc: '打开 / 关闭命令面板', scope: '工作区' },
      { keys: [MOD_KEY, ','], desc: '打开 / 关闭应用设置', scope: '工作区' },
      { keys: [MOD_KEY, 'T'], desc: '新建 SQL 查询标签页', scope: '工作区' },
      { keys: [MOD_KEY, 'W'], desc: '关闭活动标签页', scope: '工作区' },
      { keys: ['Esc'], desc: '关闭顶层弹窗或浮层', scope: '全局' },
    ],
  },
  {
    group: 'SQL 编辑器与数据网格',
    items: [
      { keys: [MOD_KEY, 'Enter'], desc: '执行当前 SQL 或选中语句', scope: 'SQL 标签页' },
      { keys: [MOD_KEY, 'S'], desc: '保存 SQL / 提交表格暂存变更', scope: 'SQL / 表格' },
      { keys: [MOD_KEY, 'I'], desc: '打开 AI SQL 助手', scope: 'SQL 标签页' },
      { keys: ['Alt', '\\'], desc: '触发 AI 行内幽灵补全', scope: 'SQL 编辑器' },
      { keys: [MOD_KEY, 'F'], desc: '查找 / 替换', scope: 'SQL 编辑器' },
      { keys: [MOD_KEY, '/'], desc: '切换 SQL 行注释', scope: 'SQL 编辑器' },
      { keys: [MOD_KEY, 'C'], desc: '复制所选单元格区域', scope: '数据网格' },
    ],
  },
];

const NAV_ITEMS: Array<{
  id: SettingsSectionId;
  label: string;
  icon: React.ReactNode;
}> = [
  { id: 'appearance', label: '外观与常规', icon: <IconMonitor size={14} /> },
  { id: 'editorGrid', label: '编辑器与网格', icon: <IconTerminal size={14} /> },
  { id: 'security', label: '安全与审计', icon: <IconShield size={14} /> },
  { id: 'ai', label: 'AI 助手', icon: <IconSparkles size={14} /> },
  { id: 'storage', label: '存储与诊断', icon: <IconHardDrive size={14} /> },
  { id: 'shortcuts', label: '快捷键', icon: <IconKeyboard size={14} /> },
  { id: 'updates', label: '更新与关于', icon: <IconDownload size={14} /> },
];

const ToggleSwitch: React.FC<{
  checked: boolean;
  ariaLabel: string;
  onChange: (checked: boolean) => void;
}> = ({ checked, ariaLabel, onChange }) => (
  <label className="rv-toggle">
    <input
      type="checkbox"
      role="switch"
      aria-label={ariaLabel}
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
    />
    <span className="rv-toggle-track" aria-hidden="true">
      <span className="rv-toggle-thumb" />
    </span>
  </label>
);

function extractHostLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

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
            <kbd className="rv-nv-kbd mono">{MOD_KEY}+,</kbd>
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
                  <span className="rv-settings-nav-title">{item.label}</span>
                  {showBadge && <span className="rv-update-dot" title="有可用更新" />}
                </button>
              );
            })}
          </nav>

          <div className="rv-settings-content">
            {/* 1. UPDATES & ABOUT */}
            {section === 'updates' && (
              <div className="rv-settings-section">
                <div className="rv-settings-hero">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                    <div className="rv-settings-brand-badge">
                      <IconRivetMark size={22} />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 14.5 }}>Rivet DB</strong>
                        <span className="rv-badge mono">
                          v{diag?.appVersion ?? updateResult?.currentVersion ?? '0.1.0-dev'}
                        </span>
                        <span className="rv-badge mono">
                          {diag?.os ?? updateResult?.platform ?? 'windows'} /{' '}
                          {diag?.arch ?? updateResult?.arch ?? 'x64'}
                        </span>
                      </div>
                      <div
                        className="rv-muted mono rv-truncate"
                        style={{ fontSize: 11, marginTop: 3 }}
                        title={`${settings.updateServerUrl} · ${settings.updateAppId}`}
                      >
                        ShipHub · {settings.updateAppId}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleCheckUpdates()}
                      disabled={updateChecking}
                    >
                      <IconRefresh size={12} />
                      <span>{updateChecking ? '检查中…' : '检查更新'}</span>
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleOpenDownloadPage()}
                      title="打开 ShipHub 下载页"
                    >
                      <IconExternalLink size={12} />
                      <span>下载页</span>
                    </button>
                  </div>
                </div>

                {/* Update Status Banner */}
                {updateError && (
                  <div className="rv-error-banner rv-settings-banner">
                    <IconAlertTriangle size={14} />
                    <span>{updateError}</span>
                  </div>
                )}

                {updateResult && updateResult.status === 'upToDate' && (
                  <div className="rv-ok-banner rv-settings-banner">
                    <IconCheck size={14} />
                    <span>
                      已是最新{updateResult.channel === 'beta' ? '内测' : '稳定'}版
                      {updateResult.latestVersion ? ` v${updateResult.latestVersion}` : ''}
                      {' · '}
                      {formatIsoTime(updateResult.checkedAt)}
                    </span>
                  </div>
                )}

                {updateResult && updateResult.status === 'notConfigured' && (
                  <div className="rv-warn-banner rv-settings-banner">
                    <IconInfo size={14} />
                    <span>
                      {updateResult.message ??
                        `ShipHub 未配置应用「${updateResult.appId}」，请在后台创建并开启更新模块。`}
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
                        {formatIsoTime(updateResult.publishedAt)}
                      </span>
                    </div>

                    {updateResult.forceUpdate && (
                      <div className="rv-warn-banner rv-settings-banner">
                        <IconAlertTriangle size={14} />
                        <span>
                          强制升级版本
                          {updateResult.minSupportedVersion
                            ? `（最低支持 v${updateResult.minSupportedVersion}）`
                            : ''}
                        </span>
                      </div>
                    )}

                    <div className="rv-update-meta mono">
                      <span>{updateResult.asset.fileName}</span>
                      <span>{formatBytes(updateResult.asset.sizeBytes)}</span>
                      <span title={updateResult.asset.sha256}>
                        SHA-256: {updateResult.asset.sha256.slice(0, 12)}…
                      </span>
                    </div>

                    {updateResult.changelog && (
                      <pre className="rv-changelog-pre">{updateResult.changelog}</pre>
                    )}

                    {/* Download Progress & Actions */}
                    {(download.phase === 'downloading' || download.phase === 'verifying') && (
                      <div className="rv-download-progress">
                        <div className="rv-download-progress-top">
                          <span>
                            {download.phase === 'verifying'
                              ? '校验 SHA-256…'
                              : `${download.fileName ?? ''} (${formatBytes(download.downloadedBytes)} / ${formatBytes(download.totalBytes)})`}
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
                      <div className="rv-error-banner rv-settings-banner">
                        <IconAlertTriangle size={14} />
                        <span>{download.error}</span>
                      </div>
                    )}

                    {download.phase === 'ready' && (
                      <div className="rv-ok-banner rv-settings-banner">
                        <IconCheck size={14} />
                        <span>
                          校验通过{download.reusedCache ? '（已缓存）' : ''}：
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
                            <span>启动安装</span>
                          </button>
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void handleOpenDir('updates')}
                          >
                            <IconFolderOpen size={13} />
                            <span>安装包目录</span>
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
                          <span>下载更新</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleOpenDownloadPage()}
                      >
                        <IconExternalLink size={13} />
                        <span>下载页</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Update Preferences */}
                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">更新策略</div>
                  <div className="rv-settings-group">
                    <div className="rv-settings-row">
                      <span className="rv-settings-label">更新通道</span>
                      <div className="rv-segmented is-uniform-sm">
                        {(['stable', 'beta'] as UpdateChannel[]).map((ch) => (
                          <button
                            key={ch}
                            type="button"
                            className={`rv-seg-btn ${settings.updateChannel === ch ? 'is-active' : ''}`}
                            onClick={() =>
                              void patchSetting(
                                { updateChannel: ch },
                                `已切换为 ${ch === 'beta' ? '内测版' : '稳定版'}通道`,
                              )
                            }
                          >
                            {ch === 'stable' ? '稳定版' : '内测版'}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="rv-settings-row">
                      <span className="rv-settings-label">启动时自动检查更新</span>
                      <ToggleSwitch
                        ariaLabel="启动时自动检查更新"
                        checked={settings.updateAutoCheck}
                        onChange={(checked) => void patchSetting({ updateAutoCheck: checked })}
                      />
                    </div>

                    <div className="rv-settings-row">
                      <span
                        className="rv-settings-label"
                        title="用于 ShipHub 灰度分桶与 Beta 白名单放行，重置设置时保持不变"
                      >
                        设备 ID
                      </span>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                        <code
                          className="rv-code-pill mono"
                          title={settings.updateDeviceId || undefined}
                        >
                          {settings.updateDeviceId || '初始化中…'}
                        </code>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleCopyText(settings.updateDeviceId, '设备 ID')}
                          disabled={!settings.updateDeviceId}
                        >
                          <IconCopy size={12} />
                          <span>复制</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Collapsible ShipHub Advanced Config */}
                <div className="rv-settings-group">
                  <button
                    type="button"
                    className="rv-settings-collapse-btn"
                    aria-expanded={showShipHubAdvanced}
                    onClick={() => setShowShipHubAdvanced((v) => !v)}
                  >
                    <span className="rv-settings-collapse-left">
                      <IconChevronRight
                        size={13}
                        className={`rv-settings-chevron ${showShipHubAdvanced ? 'is-open' : ''}`}
                      />
                      <span>ShipHub 更新源</span>
                    </span>
                    <span className="rv-muted mono" style={{ fontSize: 11 }}>
                      {extractHostLabel(settings.updateServerUrl)}
                    </span>
                  </button>

                  {showShipHubAdvanced && (
                    <form
                      onSubmit={(e) => void handleSaveShipHubConfig(e)}
                      style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 10, borderTop: '1px solid var(--border-subtle)' }}
                    >
                      <div className="rv-form-row">
                        <label className="rv-field">
                          <span>服务地址 (HTTPS)</span>
                          <input
                            className="rv-input mono"
                            value={serverUrlDraft}
                            onChange={(e) => setServerUrlDraft(e.target.value)}
                            placeholder={DEFAULT_SHIPHUB_SERVER_URL}
                          />
                        </label>
                        <label className="rv-field">
                          <span>App ID</span>
                          <input
                            className="rv-input mono"
                            value={appIdDraft}
                            onChange={(e) => setAppIdDraft(e.target.value)}
                            placeholder={DEFAULT_SHIPHUB_APP_ID}
                          />
                        </label>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button type="submit" className="btn btn-primary" disabled={saving}>
                          <IconSave size={12} />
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
                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">主题外观</div>
                  <div className="rv-theme-cards">
                    {(
                      [
                        { id: 'light', label: '浅色' },
                        { id: 'dark', label: '深色' },
                        { id: 'system', label: '跟随系统' },
                      ] as Array<{ id: ThemePreference; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`rv-theme-card ${settings.theme === opt.id ? 'is-active' : ''}`}
                        onClick={() => void patchSetting({ theme: opt.id })}
                      >
                        {opt.id === 'system' ? (
                          <div className="rv-theme-thumb is-system" aria-hidden="true">
                            <div className="rv-theme-thumb-layer is-light">
                              <div className="rv-theme-thumb-bar">
                                <span />
                                <span />
                                <span />
                              </div>
                              <div className="rv-theme-thumb-body">
                                <div className="rv-theme-thumb-side" />
                                <div className="rv-theme-thumb-main">
                                  <span className="is-accent" />
                                  <span />
                                  <span className="is-short" />
                                </div>
                              </div>
                            </div>
                            <div className="rv-theme-thumb-layer is-dark is-split-right">
                              <div className="rv-theme-thumb-bar">
                                <span />
                                <span />
                                <span />
                              </div>
                              <div className="rv-theme-thumb-body">
                                <div className="rv-theme-thumb-side" />
                                <div className="rv-theme-thumb-main">
                                  <span className="is-accent" />
                                  <span />
                                  <span className="is-short" />
                                </div>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className={`rv-theme-thumb is-${opt.id}`} aria-hidden="true">
                            <div className="rv-theme-thumb-bar">
                              <span />
                              <span />
                              <span />
                            </div>
                            <div className="rv-theme-thumb-body">
                              <div className="rv-theme-thumb-side" />
                              <div className="rv-theme-thumb-main">
                                <span className="is-accent" />
                                <span />
                                <span className="is-short" />
                              </div>
                            </div>
                          </div>
                        )}
                        <span className="rv-theme-card-label">
                          <strong>{opt.label}</strong>
                          {settings.theme === opt.id && (
                            <IconCheck size={12} className="rv-theme-card-check" />
                          )}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">布局与启动</div>
                  <div className="rv-settings-group">
                    <div className="rv-settings-row">
                      <span className="rv-settings-label">界面密度</span>
                      <div className="rv-segmented is-uniform-sm">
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
                      <span
                        className="rv-settings-label"
                        title="仅恢复标签结构与非敏感 SQL 草稿，连接仍保持关闭"
                      >
                        启动时恢复上次标签页
                      </span>
                      <ToggleSwitch
                        ariaLabel="启动时恢复上次标签页"
                        checked={settings.restoreTabsOnStartup}
                        onChange={(checked) =>
                          void patchSetting({ restoreTabsOnStartup: checked })
                        }
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 3. EDITOR & DATA GRID */}
            {section === 'editorGrid' && (
              <div className="rv-settings-section">
                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">SQL 编辑器</div>
                  <div className="rv-settings-group">
                    <div className="rv-settings-row">
                      <span className="rv-settings-label">字体大小</span>
                      <div className="rv-range-group">
                        <input
                          type="range"
                          className="rv-range"
                          min={11}
                          max={20}
                          step={1}
                          value={settings.editorFontSize}
                          onChange={(e) =>
                            void patchSetting({ editorFontSize: Number(e.target.value) })
                          }
                        />
                        <span className="rv-badge mono rv-range-val">
                          {settings.editorFontSize} px
                        </span>
                      </div>
                    </div>

                    <div className="rv-settings-row">
                      <span className="rv-settings-label">行高</span>
                      <div className="rv-segmented is-uniform-md">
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
                      <span className="rv-settings-label">Tab 缩进</span>
                      <div className="rv-segmented is-uniform-md">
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
                      <span className="rv-settings-label">自动换行</span>
                      <ToggleSwitch
                        ariaLabel="自动换行"
                        checked={settings.editorWordWrap}
                        onChange={(checked) => void patchSetting({ editorWordWrap: checked })}
                      />
                    </div>

                    <div className="rv-settings-row">
                      <span
                        className="rv-settings-label"
                        title="关闭后仍可按 Ctrl+Space 手动触发补全"
                      >
                        输入时自动补全 Schema
                      </span>
                      <ToggleSwitch
                        ariaLabel="输入时自动补全 Schema"
                        checked={settings.editorAutocomplete}
                        onChange={(checked) => void patchSetting({ editorAutocomplete: checked })}
                      />
                    </div>
                  </div>
                </div>

                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">数据网格</div>
                  <div className="rv-settings-group">
                    <div className="rv-settings-row">
                      <span className="rv-settings-label">默认分页行数</span>
                      <div className="rv-segmented is-uniform-md">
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
                      <span className="rv-settings-label">默认复制格式 (Ctrl+C)</span>
                      <div className="rv-segmented is-uniform-md">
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
                      <span className="rv-settings-label">NULL 占位符</span>
                      <div className="rv-segmented is-uniform-md">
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
                      <span
                        className="rv-settings-label"
                        title="仅影响前端展示，提交与导出保持原始无损值"
                      >
                        时间戳显示
                      </span>
                      <div className="rv-segmented is-uniform-md">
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
              </div>
            )}

            {/* 4. SECURITY & AUDIT */}
            {section === 'security' && (
              <div className="rv-settings-section">
                <div className="rv-policy-pills" aria-label="内核安全基线">
                  <span className="rv-policy-pill">
                    <IconLock size={12} />
                    <span>生产默认只读</span>
                  </span>
                  <span className="rv-policy-pill">
                    <IconShield size={12} />
                    <span>解锁上限 15 分钟</span>
                  </span>
                  <span className="rv-policy-pill">
                    <IconCheck size={12} />
                    <span>密钥仅存系统 Keyring</span>
                  </span>
                </div>

                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">写入与审计</div>
                  <div className="rv-settings-group">
                    <div className="rv-settings-row">
                      <span className="rv-settings-label">生产解锁默认时长</span>
                      <div className="rv-segmented is-uniform">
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
                      <span className="rv-settings-label">审计日志保留期</span>
                      <div className="rv-segmented is-uniform">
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
                            {days} 天
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="rv-settings-row">
                      <span
                        className="rv-settings-label"
                        title="影响行数超过此阈值时提交前需确认"
                      >
                        SQL 写入确认阈值
                      </span>
                      <div className="rv-segmented is-uniform">
                        {[
                          { rows: 1, label: '1 行' },
                          { rows: 10, label: '10 行' },
                          { rows: 100, label: '100 行' },
                          { rows: 1000, label: '1k 行' },
                          { rows: 10000, label: '10k 行' },
                        ].map((opt) => (
                          <button
                            type="button"
                            key={opt.rows}
                            className={`rv-seg-btn mono ${settings.sqlWriteConfirmRows === opt.rows ? 'is-active' : ''}`}
                            onClick={() => void patchSetting({ sqlWriteConfirmRows: opt.rows })}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="rv-settings-row">
                      <span className="rv-settings-label">高危 SQL 风险提示</span>
                      <ToggleSwitch
                        ariaLabel="高危 SQL 风险提示"
                        checked={settings.confirmDangerousSql}
                        onChange={(checked) =>
                          void patchSetting({ confirmDangerousSql: checked })
                        }
                      />
                    </div>
                  </div>
                </div>

                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">脱敏与记录</div>
                  <div className="rv-settings-group rv-settings-nav-group">
                    <button
                      type="button"
                      className="rv-settings-link-row"
                      onClick={() => {
                        onOpenOpsSubView?.('pii');
                        onClose();
                      }}
                    >
                      <span className="rv-settings-link-left">
                        <IconShield size={14} />
                        <span>PII 脱敏规则</span>
                      </span>
                      <IconChevronRight size={14} className="rv-settings-link-arrow" />
                    </button>

                    <button
                      type="button"
                      className="rv-settings-link-row"
                      onClick={() => {
                        onOpenOpsSubView?.('audit');
                        onClose();
                      }}
                    >
                      <span className="rv-settings-link-left">
                        <IconActivity size={14} />
                        <span>AEAD 审计日志</span>
                      </span>
                      <IconChevronRight size={14} className="rv-settings-link-arrow" />
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* 5. AI ASSISTANT (Unified Multi-Profile Config) */}
            {section === 'ai' && <AiConfigPanel />}

            {/* 6. STORAGE & DIAGNOSTICS */}
            {section === 'storage' && (() => {
              const dbSize = splitFormatBytes(diag?.metaDbBytes ?? 0);
              return (
              <div className="rv-settings-section">
                <div className="rv-settings-block">
                  <div className="rv-settings-block-head">
                    <div className="rv-settings-block-title">本地统计</div>
                    <div className="rv-settings-head-actions">
                      <button
                        type="button"
                        className="btn rv-settings-head-btn"
                        onClick={() => void loadDiagnostics()}
                        disabled={diagLoading}
                      >
                        <IconRefresh size={11} />
                        <span>刷新</span>
                      </button>
                      <button
                        type="button"
                        className="btn rv-settings-head-btn"
                        onClick={() => void handleCopyDiagnostics()}
                      >
                        <IconCopy size={11} />
                        <span>复制诊断</span>
                      </button>
                    </div>
                  </div>

                  <div className="rv-diag-grid">
                    <div className="rv-diag-stat">
                      <span className="rv-diag-label">已保存连接</span>
                      <span className="rv-diag-val mono">{diag?.connectionCount ?? '—'}</span>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-diag-label">收藏查询</span>
                      <span className="rv-diag-val mono">{diag?.savedQueryCount ?? '—'}</span>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-diag-label">查询历史</span>
                      <span className="rv-diag-val mono">{diag?.queryHistoryCount ?? '—'}</span>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-diag-label">审计记录</span>
                      <span className="rv-diag-val mono">{diag?.auditRecordCount ?? '—'}</span>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-diag-label">Meta DB</span>
                      <span className="rv-diag-val mono">
                        {dbSize.value}
                        <span className="rv-diag-unit">{dbSize.unit}</span>
                      </span>
                    </div>
                    <div className="rv-diag-stat">
                      <span className="rv-diag-label">审计保留期</span>
                      <span className="rv-diag-val mono">
                        {diag?.auditRetentionDays ?? settings.auditRetentionDays}
                        <span className="rv-diag-unit">天</span>
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">本地目录</div>
                  <div className="rv-settings-group">
                    {(
                      [
                        { key: 'data', label: '数据目录', path: diag?.dataDir ?? '—' },
                        { key: 'exports', label: '导出目录', path: diag?.exportDir ?? '—' },
                        { key: 'updates', label: '更新缓存', path: diag?.updatesDir ?? '—' },
                      ] as Array<{ key: StorageDirTarget; label: string; path: string }>
                    ).map((row) => (
                      <div className="rv-settings-row" key={row.key}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="rv-settings-label">{row.label}</div>
                          <div className="rv-settings-path mono rv-truncate" title={row.path}>
                            {row.path}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn rv-settings-row-btn"
                          onClick={() => void handleOpenDir(row.key)}
                        >
                          <IconFolderOpen size={12} />
                          <span>打开目录</span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rv-settings-block">
                  <div className="rv-settings-block-title">清理与重置</div>
                  <div className="rv-settings-group">
                    <div className="rv-settings-row">
                      <span
                        className="rv-settings-label"
                        title="仅清空本地查询历史，不影响收藏查询与审计日志"
                      >
                        本地 SQL 查询历史
                      </span>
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
                          className="btn rv-settings-row-btn"
                          onClick={() => setConfirmClearHistory(true)}
                        >
                          <IconTrash size={12} />
                          <span>清空历史</span>
                        </button>
                      )}
                    </div>

                    <div className="rv-settings-row">
                      <span className="rv-settings-label">界面布局缓存</span>
                      <button
                        type="button"
                        className="btn rv-settings-row-btn"
                        onClick={() => {
                          onResetUiLayout?.();
                          toast.success('已重置侧边栏宽度与界面布局');
                        }}
                      >
                        <IconRotateCcw size={12} />
                        <span>重置布局</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              );
            })()}

            {/* 7. SHORTCUTS */}
            {section === 'shortcuts' && (
              <div className="rv-settings-section">
                {SHORTCUT_GROUPS.map((grp) => (
                  <div className="rv-settings-block" key={grp.group}>
                    <div className="rv-settings-block-title">{grp.group}</div>
                    <div className="rv-settings-group rv-shortcut-group">
                      <div className="rv-shortcut-table">
                        {grp.items.map((item) => (
                          <div className="rv-shortcut-row" key={item.keys.join('+')}>
                            <span className="rv-settings-label rv-truncate">{item.desc}</span>
                            <span className="rv-shortcut-scope">{item.scope}</span>
                            <span className="rv-kbd-combo">
                              {item.keys.map((k, idx) => (
                                <React.Fragment key={`${k}-${idx}`}>
                                  {idx > 0 && <span className="rv-kbd-plus">+</span>}
                                  <kbd className="rv-kbd mono">{k}</kbd>
                                </React.Fragment>
                              ))}
                            </span>
                          </div>
                        ))}
                      </div>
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
