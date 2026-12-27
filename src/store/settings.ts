import { create } from 'zustand';
import {
  cancelUpdateDownload,
  checkForUpdates,
  DEFAULT_APP_SETTINGS,
  downloadVerifiedUpdate,
  getAppSettings,
  openShipHubDownloadPage,
  openVerifiedInstaller,
  resetAppSettings,
  saveAppSettings,
  type AppSettingsDto,
  type ThemePreference,
  type UpdateChannel,
  type UpdateCheckResultDto,
  type UpdateDownloadEvent,
} from '../ipc/settings';
import { formatIpcError } from '../ipc/query_v1';

export const BROWSER_SETTINGS_STORAGE_KEY = 'rivet.app_settings.v1';

const isTauriRuntime =
  typeof window !== 'undefined' &&
  '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

export type ResolvedTheme = 'light' | 'dark';

export function resolveEffectiveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'dark' || pref === 'light') return pref;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function applyAppearanceToDocument(settings: Pick<AppSettingsDto, 'theme' | 'density'>): ResolvedTheme {
  const effective = resolveEffectiveTheme(settings.theme);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = effective;
    document.documentElement.dataset.density = settings.density;
  }
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('rivet.theme', effective);
    }
  } catch {
    // ignore storage quota errors
  }
  return effective;
}

function loadBrowserFallbackSettings(): AppSettingsDto {
  let base: AppSettingsDto = { ...DEFAULT_APP_SETTINGS };
  try {
    if (typeof window !== 'undefined') {
      const legacyTheme = window.localStorage.getItem('rivet.theme');
      if (legacyTheme === 'dark' || legacyTheme === 'light') {
        base.theme = legacyTheme;
      }
      const raw = window.localStorage.getItem(BROWSER_SETTINGS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AppSettingsDto>;
        base = { ...base, ...parsed };
      }
      if (!base.updateDeviceId) {
        base.updateDeviceId = `rivet-preview-${Math.random().toString(16).slice(2, 10)}`;
        window.localStorage.setItem(BROWSER_SETTINGS_STORAGE_KEY, JSON.stringify(base));
      }
    }
  } catch {
    // ignore malformed localStorage
  }
  return base;
}

function persistBrowserFallbackSettings(settings: AppSettingsDto): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(BROWSER_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    }
  } catch {
    // ignore
  }
}

export type UpdateDownloadPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'error';

export interface UpdateDownloadState {
  phase: UpdateDownloadPhase;
  downloadId: string | null;
  fileName: string | null;
  filePath: string | null;
  sha256: string | null;
  downloadedBytes: number;
  totalBytes: number;
  reusedCache: boolean;
  error: string | null;
}

const INITIAL_DOWNLOAD_STATE: UpdateDownloadState = {
  phase: 'idle',
  downloadId: null,
  fileName: null,
  filePath: null,
  sha256: null,
  downloadedBytes: 0,
  totalBytes: 0,
  reusedCache: false,
  error: null,
};

export interface SettingsStoreState {
  settings: AppSettingsDto;
  effectiveTheme: ResolvedTheme;
  loaded: boolean;
  saving: boolean;

  updateChecking: boolean;
  updateResult: UpdateCheckResultDto | null;
  updateError: string | null;
  download: UpdateDownloadState;

  loadSettings: () => Promise<AppSettingsDto>;
  updateSettings: (patch: Partial<AppSettingsDto>) => Promise<AppSettingsDto>;
  resetSettings: () => Promise<AppSettingsDto>;
  syncSystemTheme: () => void;

  checkUpdates: (opts?: {
    silent?: boolean;
    channel?: UpdateChannel;
    serverUrl?: string;
    appId?: string;
  }) => Promise<UpdateCheckResultDto | null>;
  startDownloadUpdate: () => Promise<void>;
  cancelDownload: () => Promise<void>;
  launchInstaller: () => Promise<void>;
  openDownloadPage: () => Promise<string | null>;
}

const initialLocalSettings = loadBrowserFallbackSettings();

export const useSettingsStore = create<SettingsStoreState>((set, get) => ({
  settings: initialLocalSettings,
  effectiveTheme: resolveEffectiveTheme(initialLocalSettings.theme),
  loaded: false,
  saving: false,

  updateChecking: false,
  updateResult: null,
  updateError: null,
  download: { ...INITIAL_DOWNLOAD_STATE },

  async loadSettings() {
    if (!isTauriRuntime) {
      const local = loadBrowserFallbackSettings();
      const effectiveTheme = applyAppearanceToDocument(local);
      set({ settings: local, effectiveTheme, loaded: true });
      return local;
    }
    try {
      const remote = await getAppSettings();
      const effectiveTheme = applyAppearanceToDocument(remote);
      set({ settings: remote, effectiveTheme, loaded: true });
      return remote;
    } catch {
      const fallback = get().settings;
      const effectiveTheme = applyAppearanceToDocument(fallback);
      set({ effectiveTheme, loaded: true });
      return fallback;
    }
  },

  async updateSettings(patch) {
    const prev = get().settings;
    const nextCandidate: AppSettingsDto = { ...prev, ...patch };
    set({ saving: true });
    try {
      let saved: AppSettingsDto;
      if (isTauriRuntime) {
        saved = await saveAppSettings(nextCandidate);
      } else {
        saved = nextCandidate;
        persistBrowserFallbackSettings(saved);
      }
      const effectiveTheme = applyAppearanceToDocument(saved);
      set({ settings: saved, effectiveTheme, saving: false });
      return saved;
    } catch (err) {
      set({ saving: false });
      throw err;
    }
  },

  async resetSettings() {
    set({ saving: true });
    try {
      let saved: AppSettingsDto;
      if (isTauriRuntime) {
        saved = await resetAppSettings();
      } else {
        saved = {
          ...DEFAULT_APP_SETTINGS,
          updateDeviceId: get().settings.updateDeviceId || `rivet-preview-${Date.now()}`,
        };
        persistBrowserFallbackSettings(saved);
      }
      const effectiveTheme = applyAppearanceToDocument(saved);
      set({ settings: saved, effectiveTheme, saving: false });
      return saved;
    } catch (err) {
      set({ saving: false });
      throw err;
    }
  },

  syncSystemTheme() {
    const settings = get().settings;
    if (settings.theme === 'system') {
      const effectiveTheme = applyAppearanceToDocument(settings);
      set({ effectiveTheme });
    }
  },

  async checkUpdates(opts) {
    if (get().updateChecking) return get().updateResult;
    set({ updateChecking: true, updateError: null });
    const cfg = get().settings;

    if (!isTauriRuntime) {
      const serverUrl = (opts?.serverUrl ?? cfg.updateServerUrl).replace(/\/+$/, '');
      const appId = opts?.appId ?? cfg.updateAppId;
      const previewResult: UpdateCheckResultDto = {
        status: 'notConfigured',
        message: `浏览器预览模式不发起真实网络请求。桌面端将请求 ${serverUrl}/api/v1/apps/${appId}/updates/latest。`,
        currentVersion: '0.1.0-dev',
        platform: 'windows',
        arch: 'x64',
        serverUrl,
        appId,
        channel: opts?.channel ?? cfg.updateChannel,
        checkedAt: new Date().toISOString(),
        hasUpdate: false,
        forceUpdate: false,
        minSupportedVersion: null,
        latestVersion: null,
        tagName: null,
        publishedAt: null,
        changelog: null,
        asset: null,
        downloadPageUrl: `${serverUrl}/download/${appId}`,
        requestId: null,
      };
      set({ updateChecking: false, updateResult: previewResult, updateError: null });
      return previewResult;
    }

    try {
      const res = await checkForUpdates({
        channel: opts?.channel,
        serverUrl: opts?.serverUrl,
        appId: opts?.appId,
      });
      set({
        updateChecking: false,
        updateResult: res,
        updateError: null,
        // Reset previous download state if asset sha changed
        download:
          get().download.sha256 &&
          res.asset?.sha256 &&
          get().download.sha256?.toLowerCase() === res.asset.sha256.toLowerCase()
            ? get().download
            : { ...INITIAL_DOWNLOAD_STATE },
      });
      return res;
    } catch (err) {
      const msg = formatIpcError(err);
      set({
        updateChecking: false,
        updateError: opts?.silent ? null : msg,
      });
      if (!opts?.silent) {
        throw err;
      }
      return null;
    }
  },

  async startDownloadUpdate() {
    const asset = get().updateResult?.asset;
    if (!asset) {
      throw new Error('当前没有可下载的更新包');
    }
    if (!isTauriRuntime) {
      throw new Error('仅 Tauri 桌面端支持应用内下载与 SHA-256 校验');
    }

    set({
      download: {
        ...INITIAL_DOWNLOAD_STATE,
        phase: 'downloading',
        fileName: asset.fileName,
        totalBytes: asset.sizeBytes,
      },
    });

    const handleEvent = (ev: UpdateDownloadEvent) => {
      if (ev.event === 'started') {
        set((s) => ({
          download: {
            ...s.download,
            phase: 'downloading',
            downloadId: ev.downloadId,
            fileName: ev.fileName,
            totalBytes: ev.totalBytes,
            downloadedBytes: 0,
            error: null,
          },
        }));
      } else if (ev.event === 'progress') {
        set((s) => ({
          download: {
            ...s.download,
            phase: 'downloading',
            downloadId: ev.downloadId,
            downloadedBytes: ev.downloadedBytes,
            totalBytes: ev.totalBytes,
          },
        }));
      } else if (ev.event === 'verifying') {
        set((s) => ({
          download: {
            ...s.download,
            phase: 'verifying',
            downloadId: ev.downloadId,
          },
        }));
      } else if (ev.event === 'completed') {
        set({
          download: {
            phase: 'ready',
            downloadId: ev.downloadId,
            fileName: ev.fileName,
            filePath: ev.filePath,
            sha256: ev.sha256,
            downloadedBytes: ev.sizeBytes,
            totalBytes: ev.sizeBytes,
            reusedCache: ev.reusedCache,
            error: null,
          },
        });
      } else if (ev.event === 'cancelled') {
        set({ download: { ...INITIAL_DOWNLOAD_STATE } });
      }
    };

    try {
      const done = await downloadVerifiedUpdate(
        {
          downloadUrl: asset.downloadUrl,
          fileName: asset.fileName,
          sha256: asset.sha256,
          sizeBytes: asset.sizeBytes,
        },
        handleEvent,
      );
      set({
        download: {
          phase: 'ready',
          downloadId: done.downloadId,
          fileName: done.fileName,
          filePath: done.filePath,
          sha256: done.sha256,
          downloadedBytes: done.sizeBytes,
          totalBytes: done.sizeBytes,
          reusedCache: done.reusedCache,
          error: null,
        },
      });
    } catch (err) {
      const msg = formatIpcError(err);
      if (msg.includes('取消') || msg.toLowerCase().includes('cancel')) {
        set({ download: { ...INITIAL_DOWNLOAD_STATE } });
        return;
      }
      set((s) => ({
        download: {
          ...s.download,
          phase: 'error',
          error: msg,
        },
      }));
      throw err;
    }
  },

  async cancelDownload() {
    const downloadId = get().download.downloadId ?? undefined;
    if (isTauriRuntime) {
      await cancelUpdateDownload(downloadId);
    }
    set({ download: { ...INITIAL_DOWNLOAD_STATE } });
  },

  async launchInstaller() {
    const downloadId = get().download.downloadId;
    if (!downloadId) {
      throw new Error('请先下载并校验安装包');
    }
    await openVerifiedInstaller(downloadId);
  },

  async openDownloadPage() {
    const cfg = get().settings;
    const fallbackUrl = `${cfg.updateServerUrl.replace(/\/+$/, '')}/download/${cfg.updateAppId}`;
    if (!isTauriRuntime) {
      window.open(fallbackUrl, '_blank', 'noopener,noreferrer');
      return fallbackUrl;
    }
    return openShipHubDownloadPage();
  },
}));
