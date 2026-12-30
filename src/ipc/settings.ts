import { Channel, invoke } from '@tauri-apps/api/core';

export type ThemePreference = 'system' | 'light' | 'dark';
export type UiDensity = 'standard' | 'compact';
export type GridCopyFormatPref = 'tsv' | 'csv' | 'json' | 'markdown' | 'sql';
export type GridDatetimeFormatPref = 'raw' | 'local' | 'utc';
export type UpdateChannel = 'stable' | 'beta';

export interface AppSettingsDto {
  theme: ThemePreference;
  density: UiDensity;
  restoreTabsOnStartup: boolean;

  editorFontSize: number;
  editorLineHeight: number;
  editorTabSize: 2 | 4;
  editorWordWrap: boolean;
  editorAutocomplete: boolean;

  gridDefaultPageSize: 50 | 100 | 500 | 1000;
  gridDefaultCopyFormat: GridCopyFormatPref;
  gridNullDisplay: 'NULL' | '(null)' | '∅';
  gridDatetimeFormat: GridDatetimeFormatPref;

  prodUnlockDefaultTtlSeconds: number;
  auditRetentionDays: number;
  confirmDangerousSql: boolean;
  sqlWriteConfirmRows: number;

  updateAutoCheck: boolean;
  updateChannel: UpdateChannel;
  updateServerUrl: string;
  updateAppId: string;
  updateDeviceId: string;
}

export const DEFAULT_SHIPHUB_SERVER_URL = 'https://shiphub.zabox.top';
export const DEFAULT_SHIPHUB_APP_ID = 'rivet-db';

export const DEFAULT_APP_SETTINGS: AppSettingsDto = {
  theme: 'light',
  density: 'standard',
  restoreTabsOnStartup: true,
  editorFontSize: 13,
  editorLineHeight: 1.65,
  editorTabSize: 2,
  editorWordWrap: false,
  editorAutocomplete: true,
  gridDefaultPageSize: 500,
  gridDefaultCopyFormat: 'tsv',
  gridNullDisplay: 'NULL',
  gridDatetimeFormat: 'raw',
  prodUnlockDefaultTtlSeconds: 900,
  auditRetentionDays: 30,
  confirmDangerousSql: true,
  sqlWriteConfirmRows: 100,
  updateAutoCheck: true,
  updateChannel: 'stable',
  updateServerUrl: DEFAULT_SHIPHUB_SERVER_URL,
  updateAppId: DEFAULT_SHIPHUB_APP_ID,
  updateDeviceId: '',
};

export interface DiagnosticsInfoDto {
  appVersion: string;
  os: string;
  arch: string;
  dataDir: string;
  metaDbPath: string;
  metaDbBytes: number;
  exportDir: string;
  updatesDir: string;
  connectionCount: number;
  savedQueryCount: number;
  queryHistoryCount: number;
  auditRecordCount: number;
  auditRetentionDays: number;
}

export type StorageDirTarget = 'data' | 'exports' | 'updates';

export type UpdateCheckStatus = 'upToDate' | 'updateAvailable' | 'notConfigured';

export interface UpdateAssetDto {
  fileName: string;
  platform: string;
  arch: string;
  sizeBytes: number;
  sha256: string;
  storage: string;
  downloadUrl: string;
  expiresAt?: string | null;
}

export interface UpdateCheckResultDto {
  status: UpdateCheckStatus;
  message?: string | null;
  currentVersion: string;
  platform: string;
  arch: string;
  serverUrl: string;
  appId: string;
  channel: string;
  checkedAt: string;
  hasUpdate: boolean;
  forceUpdate: boolean;
  minSupportedVersion?: string | null;
  latestVersion?: string | null;
  tagName?: string | null;
  publishedAt?: string | null;
  changelog?: string | null;
  asset?: UpdateAssetDto | null;
  downloadPageUrl: string;
  requestId?: string | null;
}

export type UpdateDownloadEvent =
  | { event: 'started'; downloadId: string; fileName: string; totalBytes: number }
  | { event: 'progress'; downloadId: string; downloadedBytes: number; totalBytes: number }
  | { event: 'verifying'; downloadId: string }
  | {
      event: 'completed';
      downloadId: string;
      fileName: string;
      filePath: string;
      sha256: string;
      sizeBytes: number;
      reusedCache: boolean;
    }
  | { event: 'cancelled'; downloadId: string };

export interface UpdateDownloadResultDto {
  downloadId: string;
  fileName: string;
  filePath: string;
  sha256: string;
  sizeBytes: number;
  reusedCache: boolean;
}

export async function getAppSettings(): Promise<AppSettingsDto> {
  return invoke<AppSettingsDto>('settings_get');
}

export async function saveAppSettings(settings: AppSettingsDto): Promise<AppSettingsDto> {
  return invoke<AppSettingsDto>('settings_save', { settings });
}

export async function resetAppSettings(): Promise<AppSettingsDto> {
  return invoke<AppSettingsDto>('settings_reset');
}

export async function getDiagnosticsInfo(): Promise<DiagnosticsInfoDto> {
  return invoke<DiagnosticsInfoDto>('diagnostics_get');
}

export async function openStorageDirectory(target: StorageDirTarget): Promise<void> {
  return invoke<void>('storage_open_dir', { request: { target } });
}

export async function clearLocalQueryHistory(): Promise<number> {
  return invoke<number>('storage_clear_query_history');
}

export async function checkForUpdates(request?: {
  channel?: UpdateChannel;
  serverUrl?: string;
  appId?: string;
}): Promise<UpdateCheckResultDto> {
  return invoke<UpdateCheckResultDto>('update_check', { request: request ?? null });
}

export async function downloadVerifiedUpdate(
  request: {
    downloadUrl: string;
    fileName: string;
    sha256: string;
    sizeBytes: number;
  },
  onEvent: (event: UpdateDownloadEvent) => void,
): Promise<UpdateDownloadResultDto> {
  const channel = new Channel<UpdateDownloadEvent>();
  channel.onmessage = onEvent;
  return invoke<UpdateDownloadResultDto>('update_download', {
    request,
    onEvent: channel,
  });
}

export async function cancelUpdateDownload(downloadId?: string): Promise<number> {
  return invoke<number>('update_download_cancel', {
    request: downloadId ? { downloadId } : null,
  });
}

export async function openVerifiedInstaller(downloadId: string): Promise<void> {
  return invoke<void>('update_open_installer', { request: { downloadId } });
}

export async function openShipHubDownloadPage(): Promise<string> {
  return invoke<string>('update_open_download_page');
}
