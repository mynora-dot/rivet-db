import { writeNotice } from '../ipc/writeOutcome';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  cancelActivitySession,
  cancelTransferTask,
  deletePiiRule,
  executeDataSync,
  executeLogicalRestore,
  exportAuditReport,
  fetchActivitySnapshot,
  formatIpcError,
  inspectAuditRecord,
  listAuditRecords,
  listPiiRules,
  previewDataDiff,
  previewLogicalRestore,
  registerScopedTransferFile,
  savePiiRule,
  stageImportCsvBytes,
  startLogicalBackup,
  type ActivityCancelTargetKindDto,
  type ActivitySnapshotResponseDto,
  type AuditExportResultDto,
  type AuditListPageDto,
  type AuditRecordDetailDto,
  type BackupResultDto,
  type DataDiffPreviewResponseDto,
  type DataSyncExecuteResponseDto,
  type DataSyncModeDto,
  type PiiClassDto,
  type PiiRuleRecordDto,
  type RestoreExecuteResponseDto,
  type RestorePreviewResponseDto,
  type SchemaSnapshotDto,
  type ValueEnvelopeV2,
} from '../ipc/query_v1';
import {
  IconActivity,
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconDatabase,
  IconDownload,
  IconEye,
  IconFileCode,
  IconFolderOpen,
  IconLock,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconRotateCcw,
  IconSave,
  IconSearch,
  IconShield,
  IconTransfer,
  IconTrash,
  IconUnlock,
  IconX,
} from '../components/Icons';
import { NvMiniTable } from '../components/NavicatIcons';
import { CustomSelect } from '../components/Select';
import { toast } from '../components/Toast';
import type { ConnectionView } from '../store/connection';
import type { CapabilityView } from '../store/security';
import {
  buildInitialColumnMappings,
  evaluateDataSyncExecutionGate,
  evaluateRestoreExecutionGate,
  formatAuditActionLabel,
  formatAuditStatusLabel,
  toActiveColumnMappings,
  type DataSyncColumnMappingRow,
  type OpsSubView,
} from './types';

export interface OpsWorkbenchProps {
  conn: ConnectionView;
  generation: number;
  ownerId: string;
  schemaSnapshot: SchemaSnapshotDto | null;
  capability?: CapabilityView;
  allConnections?: ConnectionView[];
  generationById?: Record<string, number>;
  schemasByConnId?: Record<string, SchemaSnapshotDto>;
  capabilityByConnId?: Record<string, CapabilityView>;
  initialSubView?: OpsSubView;
  onRequestUnlockProd: () => void;
  onRequestUnlockConnection?: (conn: ConnectionView, generation: number) => void;
  onSchemaChanged?: () => void;
}

function shortEnvelopeText(v: ValueEnvelopeV2 | undefined): string {
  if (!v) return '';
  if (v.kind === 'null') return 'NULL';
  if (v.kind === 'blob') return `BLOB(${v.byteLen}B)`;
  return 'text' in v ? v.text : '';
}

function formatAuditCompactTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function makeBackupFilename(connName: string, database?: string | null, engine?: string): string {
  const cleanPart = (raw?: string | null): string =>
    (raw ?? '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '');
  const safeName = cleanPart(connName);
  const safeDb = cleanPart(database);
  const safeEngine = cleanPart(engine) || 'db';
  const base = safeName || safeDb || safeEngine;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return `backups/${base}-${stamp}.sql`;
}

const PII_CLASS_OPTIONS: Array<{ value: PiiClassDto; label: string; sample: string }> = [
  { value: 'email', label: '邮箱 (Email)', sample: 'a***@x.com' },
  { value: 'phone', label: '手机号 (Phone)', sample: '138****8001' },
  { value: 'identity', label: '证件号 (Identity)', sample: '110***1234' },
  { value: 'token', label: '令牌 (Token)', sample: '[MASKED]' },
  { value: 'secret', label: '密钥 (Secret)', sample: '[MASKED]' },
  { value: 'structuredJson', label: 'JSON 递归脱敏', sample: '{"key":"***"}' },
];

const SYNC_MODE_OPTIONS: Array<{
  value: DataSyncModeDto;
  title: string;
  desc: string;
  danger?: boolean;
}> = [
  {
    value: 'migrateAppend',
    title: '仅追加缺失行',
    desc: '只写入目标表不存在的新行，不覆盖已有数据',
  },
  {
    value: 'upsertSync',
    title: '增量同步 (Upsert)',
    desc: '新增缺失行并更新差异行，不删除目标多余行',
  },
  {
    value: 'fullMirror',
    title: '全量镜像同步',
    desc: '新增、更新并删除目标多余行（需二次确认）',
    danger: true,
  },
];

export const OpsWorkbench: React.FC<OpsWorkbenchProps> = ({
  conn,
  generation,
  ownerId,
  schemaSnapshot,
  capability,
  allConnections,
  generationById,
  schemasByConnId,
  capabilityByConnId,
  initialSubView = 'backup',
  onRequestUnlockProd,
  onRequestUnlockConnection,
  onSchemaChanged,
}) => {
  const [subView, setSubView] = useState<OpsSubView>(initialSubView);
  const [backupSubMode, setBackupSubMode] = useState<'backup' | 'restore'>('backup');
  const [backupTableSearch, setBackupTableSearch] = useState('');
  const [syncWorkTab, setSyncWorkTab] = useState<'mapping' | 'diff'>('mapping');

  useEffect(() => {
    setSubView(initialSubView);
  }, [initialSubView]);

  const hasValidCapability = Boolean(
    capability && !capability.revoked && capability.expiresAtMs > Date.now(),
  );

  // ==========================================================================
  // 1. Backup & Restore state
  // ==========================================================================
  const availableTableMetas = useMemo(() => schemaSnapshot?.tables ?? [], [schemaSnapshot]);
  const availableTables = useMemo(
    () => availableTableMetas.map((t) => t.name),
    [availableTableMetas],
  );
  const [backupAllTables, setBackupAllTables] = useState(true);
  const [selectedTables, setSelectedTables] = useState<string[]>([]);
  const taskIds = useRef({ backup: '', restore: '', sync: '' });
  const backupMasterCheckRef = useRef<HTMLInputElement | null>(null);
  const [backupFileName, setBackupFileName] = useState<string>(() =>
    makeBackupFilename(conn.name, conn.database, conn.engine),
  );
  const [wantSchema, setIncludeSchema] = useState(true);
  const includeSchema = conn.engine === 'sqlite' && wantSchema;
  const [includeData, setIncludeData] = useState(true);
  const [wantDrop, setDropIfExists] = useState(false);
  const dropIfExists = includeSchema && wantDrop;
  const [maskMode, setMaskMode] = useState<'masked' | 'unmaskedAuthorized'>('masked');
  const [backupRunning, setBackupRunning] = useState(false);
  const [backupResult, setBackupResult] = useState<BackupResultDto | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);

  const restoreFileInputRef = useRef<HTMLInputElement | null>(null);
  const [restoreDragOver, setRestoreDragOver] = useState(false);
  const [restoreFileName, setRestoreFileName] = useState<string>('');
  const [restoreHandle, setRestoreHandle] = useState<string | null>(null);
  const [restoreStaging, setRestoreStaging] = useState(false);
  const [restorePreview, setRestorePreview] = useState<RestorePreviewResponseDto | null>(null);
  const [restoreConfirmInput, setRestoreConfirmInput] = useState('');
  const [restoreRunning, setRestoreRunning] = useState(false);
  const [restoreResult, setRestoreResult] = useState<RestoreExecuteResponseDto | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  // ==========================================================================
  // 2. Activity Monitor state
  // ==========================================================================
  const [activity, setActivity] = useState<ActivitySnapshotResponseDto | null>(null);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [autoRefreshActivity, setAutoRefreshActivity] = useState(false);

  // ==========================================================================
  // 3. AEAD Audit Viewer state
  // ==========================================================================
  const [auditPage, setAuditPage] = useState<AuditListPageDto | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditConnScope, setAuditConnScope] = useState<'current' | 'all'>('current');
  const [auditActionFilter, setAuditActionFilter] = useState('');
  const [auditStatusFilter, setAuditStatusFilter] = useState('');
  const [auditSearch, setAuditSearch] = useState('');
  const [selectedAuditDetail, setSelectedAuditDetail] = useState<AuditRecordDetailDto | null>(null);
  const [auditDetailLoading, setAuditDetailLoading] = useState(false);
  const [auditDetailTab, setAuditDetailTab] = useState<'meta' | 'before' | 'after'>('meta');
  const [auditExportOpen, setAuditExportOpen] = useState(false);
  const auditExportRef = useRef<HTMLDivElement | null>(null);
  const [auditExportFormat, setAuditExportFormat] = useState<'json' | 'csv'>('json');
  const [auditExportVerifyAead, setAuditExportVerifyAead] = useState(true);
  const [auditExportIncludePreviews, setAuditExportIncludePreviews] = useState(true);
  const [auditExporting, setAuditExporting] = useState(false);
  const [auditExportResult, setAuditExportResult] = useState<AuditExportResultDto | null>(null);

  useEffect(() => {
    if (!auditExportOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (!auditExportRef.current?.contains(e.target as Node)) {
        setAuditExportOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAuditExportOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [auditExportOpen]);

  // ==========================================================================
  // 4. PII Rules state
  // ==========================================================================
  const [piiRules, setPiiRules] = useState<PiiRuleRecordDto[]>([]);
  const [piiLoading, setPiiLoading] = useState(false);
  const [piiError, setPiiError] = useState<string | null>(null);
  const [newRuleScopeGlobal, setNewRuleScopeGlobal] = useState(false);
  const [newRuleTable, setNewRuleTable] = useState('');
  const [newRuleColumn, setNewRuleColumn] = useState('');
  const [newRuleClass, setNewRuleClass] = useState<PiiClassDto>('email');
  const [piiSaving, setPiiSaving] = useState(false);

  // ==========================================================================
  // 5. Cross-Table / Cross-Connection Data Diff & Sync state (P1-Pro)
  // ==========================================================================
  const connChoices = useMemo(
    () => (allConnections && allConnections.length > 0 ? allConnections : [conn]),
    [allConnections, conn],
  );
  const [syncSourceConnId, setSyncSourceConnId] = useState(conn.id);
  const [syncTargetConnId, setSyncTargetConnId] = useState(conn.id);
  const syncSourceTables = useMemo(
    () =>
      (schemasByConnId?.[syncSourceConnId] ??
        (syncSourceConnId === conn.id ? schemaSnapshot : null))?.tables ?? [],
    [conn.id, schemaSnapshot, schemasByConnId, syncSourceConnId],
  );
  const syncTargetTables = useMemo(
    () =>
      (schemasByConnId?.[syncTargetConnId] ??
        (syncTargetConnId === conn.id ? schemaSnapshot : null))?.tables ?? [],
    [conn.id, schemaSnapshot, schemasByConnId, syncTargetConnId],
  );
  const [syncSourceTable, setSyncSourceTable] = useState<string>('');
  const [syncTargetTable, setSyncTargetTable] = useState<string>('');
  const [syncMappingRows, setSyncMappingRows] = useState<DataSyncColumnMappingRow[]>([]);
  const [syncKeyColsInput, setSyncKeyColsInput] = useState<string>('');
  const [syncMode, setSyncMode] = useState<DataSyncModeDto>('upsertSync');
  const [syncTruncateFirst, setSyncTruncateFirst] = useState(false);
  const [syncMaskMode, setSyncMaskMode] = useState<'masked' | 'unmaskedAuthorized'>('masked');
  const [syncConfirmInput, setSyncConfirmInput] = useState('');
  const [syncPreviewing, setSyncPreviewing] = useState(false);
  const [syncPreview, setSyncPreview] = useState<DataDiffPreviewResponseDto | null>(null);
  const [syncRunning, setSyncRunning] = useState(false);
  const [syncResult, setSyncResult] = useState<DataSyncExecuteResponseDto | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const syncSourceTableMeta = useMemo(
    () => syncSourceTables.find((t) => t.name === syncSourceTable) ?? null,
    [syncSourceTable, syncSourceTables],
  );
  const syncTargetTableMeta = useMemo(
    () => syncTargetTables.find((t) => t.name === syncTargetTable) ?? null,
    [syncTargetTable, syncTargetTables],
  );

  useEffect(() => {
    if (syncSourceTables.length > 0 && !syncSourceTables.some((t) => t.name === syncSourceTable)) {
      setSyncSourceTable(syncSourceTables[0]!.name);
    }
  }, [syncSourceTable, syncSourceTables]);

  useEffect(() => {
    if (syncTargetTables.length > 0 && !syncTargetTables.some((t) => t.name === syncTargetTable)) {
      setSyncTargetTable(syncTargetTables[0]!.name);
    }
  }, [syncTargetTable, syncTargetTables]);

  useEffect(() => {
    if (syncSourceTableMeta && syncTargetTableMeta) {
      setSyncMappingRows(
        buildInitialColumnMappings(syncSourceTableMeta.columns, syncTargetTableMeta.columns),
      );
    } else {
      setSyncMappingRows([]);
    }
  }, [syncSourceTableMeta, syncTargetTableMeta]);

  const validatedSyncMappings = useMemo(
    () => toActiveColumnMappings(syncMappingRows),
    [syncMappingRows],
  );

  const handleAutoMatchMappings = () => {
    if (!syncSourceTableMeta || !syncTargetTableMeta) return;
    setSyncMappingRows(
      buildInitialColumnMappings(syncSourceTableMeta.columns, syncTargetTableMeta.columns),
    );
    setSyncPreview(null);
  };

  const handleAddMappingRow = () => {
    const srcCols = syncSourceTableMeta?.columns ?? [];
    const dstCols = syncTargetTableMeta?.columns ?? [];
    if (srcCols.length === 0 || dstCols.length === 0) return;
    const usedTargets = new Set(syncMappingRows.map((r) => r.targetColumn.toLowerCase()));
    const nextTarget =
      dstCols.find((c) => !usedTargets.has(c.name.toLowerCase()))?.name ?? dstCols[0]!.name;
    const usedSources = new Set(syncMappingRows.map((r) => r.sourceColumn.toLowerCase()));
    const nextSource =
      srcCols.find((c) => !usedSources.has(c.name.toLowerCase()))?.name ?? srcCols[0]!.name;
    setSyncMappingRows((prev) => [
      ...prev,
      {
        id: `map-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        sourceColumn: nextSource,
        targetColumn: nextTarget,
        enabled: true,
      },
    ]);
    setSyncPreview(null);
  };

  const syncSourceCap =
    capabilityByConnId?.[syncSourceConnId] ??
    (syncSourceConnId === conn.id ? capability : undefined);
  const syncTargetCap =
    capabilityByConnId?.[syncTargetConnId] ??
    (syncTargetConnId === conn.id ? capability : undefined);
  const hasSyncSourceCap = Boolean(
    syncSourceCap && !syncSourceCap.revoked && syncSourceCap.expiresAtMs > Date.now(),
  );
  const hasSyncTargetCap = Boolean(
    syncTargetCap && !syncTargetCap.revoked && syncTargetCap.expiresAtMs > Date.now(),
  );
  const syncGate = evaluateDataSyncExecutionGate(
    syncPreview,
    syncMode,
    syncTruncateFirst,
    syncMaskMode,
    hasSyncSourceCap,
    hasSyncTargetCap,
    syncConfirmInput,
  );

  const handlePreviewDataDiff = async () => {
    if (!syncSourceTable || !syncTargetTable) {
      toast.warn('请先选择源表和目标表');
      return;
    }
    if (syncMappingRows.length > 0 && validatedSyncMappings.error) {
      setSyncError(validatedSyncMappings.error);
      toast.warn(validatedSyncMappings.error);
      return;
    }
    setSyncPreviewing(true);
    setSyncError(null);
    setSyncResult(null);
    setSyncConfirmInput('');
    try {
      const keys = syncKeyColsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await previewDataDiff({
        sourceConnId: syncSourceConnId,
        sourceGeneration: generationById?.[syncSourceConnId] ?? generation,
        sourceTable: { schema: syncSourceTableMeta?.schema ?? null, name: syncSourceTable },
        targetConnId: syncTargetConnId,
        targetGeneration: generationById?.[syncTargetConnId] ?? generation,
        targetTable: { schema: syncTargetTableMeta?.schema ?? null, name: syncTargetTable },
        ownerId,
        keyColumns: keys,
        columnMappings: validatedSyncMappings.mappings,
      });
      setSyncPreview(res);
      setSyncWorkTab('diff');
      toast.info(
        `比对完成：新增 ${res.insertCount} · 更新 ${res.updateCount} · 删除 ${res.deleteCount} · 一致 ${res.unchangedCount}`,
      );
    } catch (err) {
      const msg = formatIpcError(err);
      setSyncError(msg);
      setSyncPreview(null);
      toast.error(`数据比对失败: ${msg}`);
    } finally {
      setSyncPreviewing(false);
    }
  };

  const handleExecuteDataSync = async () => {
    if (!syncPreview || !syncGate.allowed) return;
    setSyncRunning(true);
    setSyncError(null);
    setSyncResult(null);
    try {
      const srcMeta = syncSourceTables.find((t) => t.name === syncSourceTable);
      const dstMeta = syncTargetTables.find((t) => t.name === syncTargetTable);
      taskIds.current.sync = crypto.randomUUID();
      const res = await executeDataSync({
        taskId: taskIds.current.sync,
        revision: syncPreview.revision,
        sourceConnId: syncSourceConnId,
        sourceGeneration: generationById?.[syncSourceConnId] ?? generation,
        sourceTable: { schema: srcMeta?.schema ?? null, name: syncSourceTable },
        targetConnId: syncTargetConnId,
        targetGeneration: generationById?.[syncTargetConnId] ?? generation,
        targetTable: { schema: dstMeta?.schema ?? null, name: syncTargetTable },
        ownerId,
        mode: syncMode,
        keyColumns: syncPreview.keyColumns,
        columnMappings: syncPreview.mappedColumns,
        truncateTargetFirst: syncTruncateFirst,
        maskMode: syncMaskMode,
        sourceWriteCapability: syncSourceCap?.token ?? null,
        targetWriteCapability: syncTargetCap?.token ?? null,
        confirmedTargetName: syncConfirmInput.trim() || null,
      });
      setSyncResult(res);
      if (res.cancelled) {
        toast.warn(res.message);
      } else {
        toast.success(`${res.message}（审计 ${res.auditId.slice(0, 8)}）`);
        onSchemaChanged?.();
      }
    } catch (err) {
      const notice = writeNotice(err);
      if (notice) {
        setSyncPreview(null);
        setSyncConfirmInput('');
        setSyncError(`${notice.message} 请重新比对目标数据。`);
        return;
      }
      const msg = formatIpcError(err);
      setSyncError(msg);
      toast.error(`数据同步未完成，请核对目标状态: ${msg}`);
    } finally {
      setSyncRunning(false);
    }
  };

  // Reset per-connection state when switching connections
  useEffect(() => {
    setBackupFileName(makeBackupFilename(conn.name, conn.database, conn.engine));
    setBackupAllTables(true);
    setSelectedTables([]);
    setRestoreHandle(null);
    setRestoreFileName('');
    setRestorePreview(null);
    setRestoreResult(null);
    setRestoreError(null);
    setRestoreConfirmInput('');
  }, [conn.database, conn.engine, conn.id, conn.name]);

  const loadActivity = useCallback(async () => {
    setActivityLoading(true);
    setActivityError(null);
    try {
      const snap = await fetchActivitySnapshot(conn.id, generation);
      setActivity(snap);
    } catch (err) {
      setActivityError(formatIpcError(err));
    } finally {
      setActivityLoading(false);
    }
  }, [conn.id, generation]);

  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    setAuditError(null);
    try {
      const page = await listAuditRecords({
        connId: auditConnScope === 'current' ? conn.id : null,
        action: auditActionFilter || null,
        status: auditStatusFilter || null,
        search: auditSearch.trim() || null,
        limit: 100,
        offset: 0,
      });
      setAuditPage(page);
    } catch (err) {
      setAuditError(formatIpcError(err));
    } finally {
      setAuditLoading(false);
    }
  }, [auditActionFilter, auditConnScope, auditSearch, auditStatusFilter, conn.id]);

  const loadPiiRules = useCallback(async () => {
    setPiiLoading(true);
    setPiiError(null);
    try {
      const list = await listPiiRules(conn.id);
      setPiiRules(list);
    } catch (err) {
      setPiiError(formatIpcError(err));
    } finally {
      setPiiLoading(false);
    }
  }, [conn.id]);

  useEffect(() => {
    if (subView === 'activity') {
      void loadActivity();
    } else if (subView === 'audit') {
      void loadAudit();
    } else if (subView === 'pii') {
      void loadPiiRules();
    }
  }, [loadActivity, loadAudit, loadPiiRules, subView]);

  useEffect(() => {
    if (subView !== 'activity' || !autoRefreshActivity) return;
    const timer = window.setInterval(() => {
      void loadActivity();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefreshActivity, loadActivity, subView]);

  // ==========================================================================
  // Backup & Restore handlers
  // ==========================================================================
  const handleRunBackup = async () => {
    setBackupRunning(true);
    setBackupError(null);
    setBackupResult(null);
    try {
      const trimmedName = backupFileName.trim() || `backups/${conn.id}.sql`;
      const destHandle = await registerScopedTransferFile(trimmedName);
      taskIds.current.backup = crypto.randomUUID();
      const res = await startLogicalBackup({
        taskId: taskIds.current.backup,
        connId: conn.id,
        generation,
        ownerId,
        destinationHandle: destHandle,
        tables: backupAllTables ? [] : selectedTables,
        includeSchema,
        includeData,
        dropIfExists,
        maskMode,
        writeCapability: capability?.token ?? null,
      });
      setBackupResult(res);
      if (res.cancelled) {
        toast.warn('逻辑备份已取消（临时文件已清理，未写入目标文件）');
      } else {
        toast.success(
          `备份完成：${res.tablesBackedUp} 张表 / ${res.rowsWritten} 行（审计 ${res.auditId.slice(0, 8)}）`,
        );
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setBackupError(msg);
      toast.error(`备份失败: ${msg}`);
    } finally {
      setBackupRunning(false);
    }
  };

  const handleCancelTransfer = async (kind: 'backup' | 'restore' | 'sync') => {
    try {
      const ok = await cancelTransferTask(taskIds.current[kind]);
      toast.info(ok ? '已发送取消信号到 Rust 后端' : '该任务尚未开始或已结束');
    } catch (err) {
      toast.error(`取消失败: ${formatIpcError(err)}`);
    }
  };

  const stageRestoreFile = async (file: File) => {
    setRestoreFileName(file.name);
    setRestoreStaging(true);
    setRestoreError(null);
    setRestoreResult(null);
    setRestorePreview(null);
    setRestoreHandle(null);
    setRestoreConfirmInput('');
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error('脚本超过 64 MiB，请分表处理');
      const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      const handle = await stageImportCsvBytes(file.name, content);
      setRestoreHandle(handle);
      const preview = await previewLogicalRestore({
        connId: conn.id,
        generation,
        sourceHandle: handle,
      });
      setRestorePreview(preview);
      toast.info(`已解析 ${file.name}：共 ${preview.statementCount} 条可执行语句`);
    } catch (err) {
      const msg = formatIpcError(err);
      setRestoreError(msg);
      toast.error(`恢复脚本解析被拦截: ${msg}`);
    } finally {
      setRestoreStaging(false);
    }
  };

  const handlePickRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await stageRestoreFile(file);
  };

  const handleDropRestoreFile = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setRestoreDragOver(false);
    if (restoreStaging || restoreRunning) return;
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    await stageRestoreFile(file);
  };

  const restoreGate = evaluateRestoreExecutionGate(
    restorePreview,
    hasValidCapability,
    restoreConfirmInput,
  );

  const handleExecuteRestore = async () => {
    if (!restoreHandle || !restoreGate.allowed) return;
    setRestoreRunning(true);
    setRestoreError(null);
    setRestoreResult(null);
    try {
      taskIds.current.restore = crypto.randomUUID();
      const res = await executeLogicalRestore({
        taskId: taskIds.current.restore,
        connId: conn.id,
        generation,
        ownerId,
        sourceHandle: restoreHandle,
        writeCapability: capability?.token ?? null,
        confirmedTargetName: restoreConfirmInput.trim() || null,
      });
      setRestoreResult(res);
      setRestoreHandle(null);
      if (res.cancelled) {
        toast.warn(res.message);
      } else {
        toast.success(`${res.message}（审计 ${res.auditId.slice(0, 8)}）`);
        onSchemaChanged?.();
      }
    } catch (err) {
      const notice = writeNotice(err);
      if (notice) {
        setRestorePreview(null);
        setRestoreHandle(null);
        setRestoreConfirmInput('');
        setRestoreError(`${notice.message} 请核对目标表后重新预检。`);
        return;
      }
      const msg = formatIpcError(err);
      setRestoreError(msg);
      toast.error(`恢复未完成，请核对目标状态: ${msg}`);
    } finally {
      setRestoreRunning(false);
    }
  };

  // ==========================================================================
  // Activity Cancel handler
  // ==========================================================================
  const handleCancelActivityTarget = async (
    targetKind: ActivityCancelTargetKindDto,
    targetId: string,
  ) => {
    try {
      const res = await cancelActivitySession({
        connId: conn.id,
        generation,
        ownerId,
        targetKind,
        targetId,
        writeCapability: capability?.token ?? null,
      });
      toast.info(res.message);
      void loadActivity();
    } catch (err) {
      toast.error(`取消失败: ${formatIpcError(err)}`);
    }
  };

  // ==========================================================================
  // Audit Inspect & Compliance Export handlers
  // ==========================================================================
  const handleInspectAudit = async (auditId: string) => {
    setAuditDetailLoading(true);
    setAuditDetailTab('meta');
    try {
      const detail = await inspectAuditRecord(auditId);
      setSelectedAuditDetail(detail);
    } catch (err) {
      toast.error(`读取审计详情失败: ${formatIpcError(err)}`);
    } finally {
      setAuditDetailLoading(false);
    }
  };

  const handleExportAuditReport = async () => {
    setAuditExporting(true);
    setAuditError(null);
    setAuditExportResult(null);
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const scopeTag =
        auditConnScope === 'current' ? conn.id.replace(/[^a-zA-Z0-9_-]/g, '_') : 'all';
      const relPath = `audit-reports/audit-${scopeTag}-${stamp}.${auditExportFormat}`;
      const handle = await registerScopedTransferFile(relPath);
      const res = await exportAuditReport({
        filter: {
          connId: auditConnScope === 'current' ? conn.id : null,
          action: auditActionFilter || null,
          status: auditStatusFilter || null,
          search: auditSearch.trim() || null,
        },
        format: auditExportFormat,
        destinationHandle: handle,
        verifyAead: auditExportVerifyAead,
        includeRedactedPreviews: auditExportIncludePreviews,
      });
      setAuditExportResult(res);
      if (res.tamperedCount > 0) {
        toast.warn(
          `审计报告已导出（${res.recordsExported} 条），但检测到 ${res.tamperedCount} 条 AEAD 验签失败记录！`,
        );
      } else {
        toast.success(
          `合规审计报告已导出：${res.recordsExported} 条（AEAD 验签通过 ${res.verifiedCount} 条）`,
        );
      }
    } catch (err) {
      const msg = formatIpcError(err);
      setAuditError(msg);
      toast.error(`审计报告导出失败: ${msg}`);
    } finally {
      setAuditExporting(false);
    }
  };

  // ==========================================================================
  // PII Rule handlers
  // ==========================================================================
  const handleSavePiiRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRuleTable.trim() || !newRuleColumn.trim()) {
      toast.warn('请填写表名（支持 * 匹配所有表）和列名');
      return;
    }
    setPiiSaving(true);
    try {
      await savePiiRule({
        connId: newRuleScopeGlobal ? null : conn.id,
        tableName: newRuleTable.trim(),
        columnName: newRuleColumn.trim(),
        piiClass: newRuleClass,
        maskStrategy: 'default',
        enabled: true,
      });
      setNewRuleColumn('');
      toast.success('已保存自定义 PII 脱敏规则并实时同步至脱敏引擎');
      await loadPiiRules();
    } catch (err) {
      toast.error(`保存 PII 规则失败: ${formatIpcError(err)}`);
    } finally {
      setPiiSaving(false);
    }
  };

  const handleTogglePiiRule = async (rule: PiiRuleRecordDto) => {
    try {
      await savePiiRule({
        connId: rule.connectionId ?? null,
        tableName: rule.tableName,
        columnName: rule.columnName,
        piiClass: (rule.piiClass as PiiClassDto) || 'email',
        maskStrategy: rule.maskStrategy,
        enabled: !rule.enabled,
      });
      await loadPiiRules();
    } catch (err) {
      toast.error(`切换规则状态失败: ${formatIpcError(err)}`);
    }
  };

  const handleDeletePiiRule = async (id: string) => {
    try {
      await deletePiiRule(id);
      toast.info('已删除自定义 PII 脱敏规则');
      await loadPiiRules();
    } catch (err) {
      toast.error(`删除失败: ${formatIpcError(err)}`);
    }
  };

  const effectiveBackupCount = backupAllTables
    ? availableTables.length
    : selectedTables.length;
  const allBackupTablesSelected =
    availableTables.length > 0 &&
    (backupAllTables || selectedTables.length === availableTables.length);
  const someBackupTablesSelected =
    !backupAllTables &&
    selectedTables.length > 0 &&
    selectedTables.length < availableTables.length;

  useEffect(() => {
    if (backupMasterCheckRef.current) {
      backupMasterCheckRef.current.indeterminate = someBackupTablesSelected;
    }
  }, [someBackupTablesSelected]);

  const toggleAllBackupTables = () => {
    if (allBackupTablesSelected) {
      setBackupAllTables(false);
      setSelectedTables([]);
    } else {
      setBackupAllTables(true);
      setSelectedTables([]);
    }
  };

  const toggleTableSelection = (tbl: string) => {
    if (backupAllTables) {
      const remaining = availableTables.filter((x) => x !== tbl);
      setBackupAllTables(false);
      setSelectedTables(remaining);
      return;
    }
    setSelectedTables((prev) => {
      const next = prev.includes(tbl) ? prev.filter((x) => x !== tbl) : [...prev, tbl];
      if (availableTables.length > 0 && next.length === availableTables.length) {
        setBackupAllTables(true);
        return [];
      }
      return next;
    });
  };

  const envTone =
    conn.environment === 'PROD' ? 'is-prod' : conn.environment === 'STAGING' ? 'is-staging' : 'is-dev';

  const backupCanRun =
    (includeSchema || includeData) && (backupAllTables || selectedTables.length > 0);

  const backupSummaryText = useMemo(() => {
    if (!includeSchema && !includeData) return '请至少勾选一项导出内容（结构或数据）';
    if (!backupAllTables && selectedTables.length === 0) {
      return '请至少勾选 1 张要备份的数据表';
    }
    const tablePart = backupAllTables
      ? `全部 ${availableTables.length} 张表`
      : `已选 ${selectedTables.length} / ${availableTables.length} 张表`;
    const parts = [
      includeSchema ? 'DDL' : null,
      includeData ? '数据' : null,
      dropIfExists ? 'DROP' : null,
    ].filter(Boolean);
    return `将备份 ${tablePart} · 含 ${parts.join(' + ')} · 原子临时文件写入`;
  }, [
    availableTables.length,
    backupAllTables,
    dropIfExists,
    includeData,
    includeSchema,
    selectedTables.length,
  ]);

  const filteredBackupTableMetas = useMemo(() => {
    const q = backupTableSearch.trim().toLowerCase();
    if (!q) return availableTableMetas;
    return availableTableMetas.filter((t) => t.name.toLowerCase().includes(q));
  }, [availableTableMetas, backupTableSearch]);

  const navItems: Array<{ key: OpsSubView; label: string; icon: React.ReactNode }> = [
    { key: 'backup', label: '备份与恢复', icon: <IconDatabase size={12} /> },
    { key: 'sync', label: '数据同步', icon: <IconTransfer size={12} /> },
    { key: 'activity', label: '活动监控', icon: <IconActivity size={12} /> },
    { key: 'audit', label: '审计日志', icon: <IconShield size={12} /> },
    { key: 'pii', label: '脱敏规则', icon: <IconEye size={12} /> },
  ];

  return (
    <div className="rv-ops-workbench">
      {/* Slim 36px Navicat 17 Tool Header */}
      <header className="rv-nv-ops-bar">
        <nav className="rv-nv-ops-seg" role="tablist" aria-label="运维中心模块">
          {navItems.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={subView === item.key}
              className={`rv-nv-ops-seg-btn ${subView === item.key ? 'is-active' : ''}`}
              onClick={() => setSubView(item.key)}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="rv-nv-ops-ctx mono">
          <span className={`rv-ops-env-pill ${envTone}`}>{conn.environment}</span>
          <span className="rv-truncate" style={{ maxWidth: 150, color: 'var(--text-primary)', fontWeight: 500 }}>
            {conn.name}
          </span>
          <span className="rv-muted">·</span>
          <span>{conn.engine === 'sqlite' ? 'main' : conn.database || conn.engine.toUpperCase()}</span>
          <span className="rv-muted">·</span>
          <span className="rv-ops-cap-inline">
            {conn.environment === 'PROD' ? (
              hasValidCapability ? (
                <>
                  <IconUnlock size={11} />
                  <span>临时解锁</span>
                </>
              ) : (
                <>
                  <IconLock size={11} />
                  <span>只读保护</span>
                </>
              )
            ) : conn.readOnly ? (
              <>
                <IconLock size={11} />
                <span>只读</span>
              </>
            ) : (
              <>
                <IconUnlock size={11} />
                <span>可读写</span>
              </>
            )}
          </span>
        </div>
      </header>

      {/* ==================================================================== */}
      {/* Sub-view 1: Navicat 17 Logical Backup & Safe Transactional Restore   */}
      {/* ==================================================================== */}
      {subView === 'backup' && (
        <div className="rv-nv-ops-pane">
          {/* Calm Mode Strip: Single-Border Joined Switcher (NO stacked underline tabs) */}
          <div className="rv-nv-ops-modebar">
            <div className="rv-nv-ops-seg rv-nv-ops-seg-md" role="tablist" aria-label="备份与恢复模式">
              <button
                type="button"
                role="tab"
                aria-selected={backupSubMode === 'backup'}
                className={`rv-nv-ops-seg-btn ${backupSubMode === 'backup' ? 'is-active' : ''}`}
                onClick={() => setBackupSubMode('backup')}
              >
                <IconSave size={12} />
                <span>逻辑 SQL 备份</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={backupSubMode === 'restore'}
                className={`rv-nv-ops-seg-btn ${backupSubMode === 'restore' ? 'is-active' : ''}`}
                onClick={() => setBackupSubMode('restore')}
              >
                <IconRotateCcw size={12} />
                <span>安全事务恢复</span>
              </button>
            </div>
            <span className="rv-nv-ops-subbar-meta mono">
              {conn.engine.toUpperCase()} · {conn.engine === 'sqlite' ? 'main' : conn.database || 'main'} · {availableTables.length} 张表
            </span>
          </div>

          {backupSubMode === 'backup' ? (
            <>
              <div className="rv-nv-ops-workspace">
                {/* Block 1: Aligned Backup Configuration Panel */}
                <section className="rv-nv-config-panel" aria-label="备份配置">
                  <div className="rv-nv-form-grid">
                    <label className="rv-nv-form-label" htmlFor="ops-backup-path">
                      输出路径
                    </label>
                    <div className="rv-nv-form-field">
                      <div className="rv-nv-path-group">
                        <div className="rv-nv-path-box">
                          <span className="rv-nv-path-prefix mono">exports/</span>
                          <input
                            id="ops-backup-path"
                            type="text"
                            className="rv-nv-path-input mono"
                            value={backupFileName}
                            onChange={(e) => setBackupFileName(e.target.value)}
                            placeholder="backups/db-snapshot.sql"
                          />
                        </div>
                        <button
                          type="button"
                          className="btn rv-nv-ctrl-btn"
                          onClick={() =>
                            setBackupFileName(
                              makeBackupFilename(conn.name, conn.database, conn.engine),
                            )
                          }
                          title="按当前时间重新生成文件名"
                        >
                          <IconRefresh size={12} />
                          <span>刷新</span>
                        </button>
                      </div>
                    </div>

                    <span className="rv-nv-form-label">导出内容</span>
                    <div className="rv-nv-form-field">
                      <div className="rv-nv-check-row">
                        <label className="rv-nv-check-item">
                          <input
                            type="checkbox"
                            disabled={conn.engine !== 'sqlite'}
                            checked={includeSchema}
                            onChange={(e) => setIncludeSchema(e.target.checked)}
                          />
                          <span>表结构 DDL</span>
                        </label>
                        <label className="rv-nv-check-item">
                          <input
                            type="checkbox"
                            checked={includeData}
                            onChange={(e) => setIncludeData(e.target.checked)}
                          />
                          <span>表数据 INSERT</span>
                        </label>
                        <label className="rv-nv-check-item">
                          <input
                            type="checkbox"
                            disabled={!includeSchema}
                            checked={dropIfExists}
                            onChange={(e) => setDropIfExists(e.target.checked)}
                          />
                          <span>重建前附加 DROP IF EXISTS</span>
                        </label>
                      </div>
                    </div>

                    <span className="rv-nv-form-label">适用范围</span>
                    <div className="rv-nv-form-field">
                      {conn.engine === 'sqlite' ? '支持表结构和数据。' : '仅导出表数据，恢复前须具备匹配的表结构。完整备份请使用数据库原生工具。'}
                      文件上限 64 MiB、25 万条语句。脱敏副本不能还原原值。
                    </div>
                    <span className="rv-nv-form-label">脱敏策略</span>
                    <div className="rv-nv-form-field">
                      <div className="rv-nv-inline-group">
                        <div className="rv-nv-ops-seg rv-nv-ops-seg-md">
                          <button
                            type="button"
                            className={`rv-nv-ops-seg-btn ${maskMode === 'masked' ? 'is-active' : ''}`}
                            onClick={() => setMaskMode('masked')}
                          >
                            安全脱敏备份（推荐）
                          </button>
                          <button
                            type="button"
                            className={`rv-nv-ops-seg-btn ${maskMode === 'unmaskedAuthorized' ? 'is-active' : ''}`}
                            onClick={() => setMaskMode('unmaskedAuthorized')}
                          >
                            保留原值
                          </button>
                        </div>
                        <span className="rv-nv-inline-caption">
                          {maskMode === 'masked'
                            ? '自动屏蔽邮箱、手机号、证件号与密钥等 PII 字段'
                            : '保留原始字段值，需具备 export_unmasked 临时授权'}
                        </span>
                      </div>
                    </div>
                  </div>
                </section>

                {maskMode === 'unmaskedAuthorized' && !hasValidCapability && (
                  <div className="rv-ops-banner rv-ops-banner-warn">
                    <div className="rv-ops-banner-inline">
                      <IconAlertTriangle size={14} />
                      <span>明文备份需要含 export_unmasked 权限的临时授权。</span>
                    </div>
                    <button type="button" className="btn btn-sm" onClick={onRequestUnlockProd}>
                      申请临时授权
                    </button>
                  </div>
                )}

                {backupError && (
                  <div className="rv-ops-banner rv-ops-banner-err">{backupError}</div>
                )}

                {backupResult && (
                  <div className="rv-ops-banner rv-ops-banner-ok">
                    <div className="rv-ops-banner-row">
                      <div className="rv-ops-banner-inline">
                        <IconCheck size={14} />
                        <strong>{backupResult.cancelled ? '已取消' : '备份完成'}</strong>
                        <span className="mono">
                          {backupResult.tablesBackedUp} 表 · {backupResult.rowsWritten} 行 ·{' '}
                          {(backupResult.bytesWritten / 1024).toFixed(1)} KiB
                        </span>
                      </div>
                      <button
                        type="button"
                        className="rv-nv-link-btn mono"
                        onClick={() =>
                          void navigator.clipboard
                            ?.writeText(backupResult.auditId)
                            .then(() => toast.success('已复制审计 ID'))
                        }
                      >
                        <IconCopy size={11} /> 审计 {backupResult.auditId.slice(0, 8)}
                      </button>
                    </div>
                    {backupResult.destinationPath && (
                      <div
                        className="rv-muted mono rv-truncate"
                        style={{ fontSize: 11 }}
                        title={backupResult.destinationPath}
                      >
                        {backupResult.destinationPath}
                      </div>
                    )}
                  </div>
                )}

                {/* Block 2: Full-Width Aligned Backup Objects Sheet */}
                <section className="rv-nv-sheet-section" aria-label="选择要备份的数据表">
                  <div className="rv-nv-sheet-head">
                    <div className="rv-nv-sheet-head-left">
                      <span className="rv-nv-sheet-title">备份对象</span>
                      <span className="rv-nv-sheet-count mono">
                        {effectiveBackupCount} / {availableTables.length} 张表
                      </span>
                      {availableTables.length > 0 && (
                        <div className="rv-nv-sheet-quick">
                          <button
                            type="button"
                            className="rv-nv-link-btn"
                            disabled={allBackupTablesSelected}
                            onClick={() => {
                              setBackupAllTables(true);
                              setSelectedTables([]);
                            }}
                          >
                            全选
                          </button>
                          <span className="rv-nv-sep-dot">·</span>
                          <button
                            type="button"
                            className="rv-nv-link-btn"
                            disabled={effectiveBackupCount === 0}
                            onClick={() => {
                              setBackupAllTables(false);
                              setSelectedTables([]);
                            }}
                          >
                            清空
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="rv-nv-sheet-search">
                      <IconSearch size={12} />
                      <input
                        type="text"
                        placeholder="筛选数据表..."
                        value={backupTableSearch}
                        onChange={(e) => setBackupTableSearch(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="rv-nv-sheet-scroll">
                    {filteredBackupTableMetas.length === 0 ? (
                      <div className="rv-objects-empty">
                        <IconDatabase size={22} />
                        <div className="rv-objects-empty-title">
                          {availableTables.length === 0 ? '暂无已加载表元数据' : '无匹配数据表'}
                        </div>
                      </div>
                    ) : (
                      <table className="rv-nv-sheet-table">
                        <colgroup>
                          <col style={{ width: 44 }} />
                          <col />
                          <col style={{ width: 140 }} />
                          <col style={{ width: 76 }} />
                          <col style={{ width: 96 }} />
                        </colgroup>
                        <thead>
                          <tr>
                            <th style={{ textAlign: 'center' }}>
                              <input
                                ref={backupMasterCheckRef}
                                type="checkbox"
                                aria-label="全选或取消全选数据表"
                                checked={allBackupTablesSelected}
                                onChange={toggleAllBackupTables}
                              />
                            </th>
                            <th>数据表</th>
                            <th>主键</th>
                            <th style={{ textAlign: 'right' }}>列数</th>
                            <th style={{ textAlign: 'right' }}>估计行数</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredBackupTableMetas.map((tbl) => {
                            const checked =
                              backupAllTables || selectedTables.includes(tbl.name);
                            const pks = tbl.columns
                              .filter((c) => c.isPrimaryKey)
                              .map((c) => c.name);
                            return (
                              <tr
                                key={tbl.name}
                                className={checked ? 'is-checked-row' : 'is-unchecked-row'}
                                onClick={() => toggleTableSelection(tbl.name)}
                              >
                                <td
                                  style={{ textAlign: 'center' }}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    aria-label={`备份 ${tbl.name}`}
                                    checked={checked}
                                    onChange={() => toggleTableSelection(tbl.name)}
                                  />
                                </td>
                                <td>
                                  <div className="rv-nv-table-name-cell">
                                    <NvMiniTable size={14} />
                                    <span className="mono rv-truncate" title={tbl.name}>
                                      {tbl.name}
                                    </span>
                                  </div>
                                </td>
                                <td className="mono rv-muted rv-truncate" title={pks.join(', ')}>
                                  {pks.length > 0 ? pks.join(', ') : '—'}
                                </td>
                                <td className="mono rv-num-cell">{tbl.columns.length}</td>
                                <td className="mono rv-num-cell rv-muted">
                                  {tbl.rowCountEstimate != null
                                    ? tbl.rowCountEstimate.toLocaleString()
                                    : '—'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                </section>
              </div>

              <footer className="rv-nv-ops-footer">
                <span className="rv-nv-ops-footer-msg">{backupSummaryText}</span>
                <div className="rv-nv-ops-footer-actions">
                  {backupRunning && (
                    <button
                      type="button"
                      className="btn btn-danger rv-nv-ctrl-btn"
                      onClick={() => void handleCancelTransfer('backup')}
                    >
                      取消备份
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary rv-nv-ctrl-btn"
                    disabled={backupRunning || !backupCanRun}
                    onClick={() => void handleRunBackup()}
                  >
                    <IconPlay size={12} />
                    <span>{backupRunning ? '正在流式备份...' : '开始逻辑备份'}</span>
                  </button>
                </div>
              </footer>
            </>
          ) : (
            <>
              <div className="rv-nv-ops-workspace is-scrollable">
                <input
                  ref={restoreFileInputRef}
                  type="file"
                  accept=".sql,.txt"
                  style={{ display: 'none' }}
                  disabled={restoreStaging || restoreRunning}
                  onChange={(e) => void handlePickRestoreFile(e)}
                />

                {!restorePreview ? (
                  <div
                    role="button"
                    tabIndex={0}
                    className={`rv-nv-dropstrip ${restoreDragOver ? 'is-drag-over' : ''}`}
                    onClick={() => {
                      if (!restoreStaging && !restoreRunning) {
                        restoreFileInputRef.current?.click();
                      }
                    }}
                    onKeyDown={(e) => {
                      if (
                        (e.key === 'Enter' || e.key === ' ') &&
                        !restoreStaging &&
                        !restoreRunning
                      ) {
                        e.preventDefault();
                        restoreFileInputRef.current?.click();
                      }
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (!restoreStaging && !restoreRunning) setRestoreDragOver(true);
                    }}
                    onDragLeave={() => setRestoreDragOver(false)}
                    onDrop={(e) => void handleDropRestoreFile(e)}
                  >
                    <div className="rv-nv-dropstrip-left">
                      <span className="rv-nv-dropstrip-icon">
                        <IconFolderOpen size={18} />
                      </span>
                      <div className="rv-nv-dropstrip-text">
                        <strong>
                          {restoreStaging
                            ? '正在暂存并通过 SQL Guard 预检...'
                            : '选择或拖拽 .sql / .txt 备份文件到此执行恢复'}
                        </strong>
                        <span>仅限 UTF-8，最大 64 MiB、25 万条语句。MySQL 仅支持事务表的 INSERT、UPDATE 和 DELETE。</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn rv-nv-ctrl-btn"
                      disabled={restoreStaging || restoreRunning}
                    >
                      选择文件...
                    </button>
                  </div>
                ) : (
                  <div className="rv-ops-file-bar">
                    <div className="rv-ops-file-bar-main">
                      <span className="rv-nv-dropstrip-icon" style={{ width: 28, height: 28 }}>
                        <IconFileCode size={14} />
                      </span>
                      <div className="rv-ops-file-meta">
                        <strong className="mono rv-truncate" title={restoreFileName}>
                          {restoreFileName}
                        </strong>
                        <span className="rv-muted">
                          已通过 SQL Guard 语法解析 · 共 {restorePreview.statementCount} 条可执行语句
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn rv-nv-ctrl-btn"
                      disabled={restoreStaging || restoreRunning}
                      onClick={() => restoreFileInputRef.current?.click()}
                    >
                      重新选择
                    </button>
                  </div>
                )}

                <div className="rv-nv-pipeline-line">
                  <span className="rv-nv-pipeline-step">
                    <span className="rv-nv-pipeline-num mono">1</span>
                    <span>沙箱暂存解析</span>
                  </span>
                  <span className="rv-nv-pipeline-arrow">→</span>
                  <span className="rv-nv-pipeline-step">
                    <span className="rv-nv-pipeline-num mono">2</span>
                    <span>SQL Guard 风险预检</span>
                  </span>
                  <span className="rv-nv-pipeline-arrow">→</span>
                  <span className="rv-nv-pipeline-step">
                    <span className="rv-nv-pipeline-num mono">3</span>
                    <span>事务执行并记录审计</span>
                  </span>
                </div>

                {restorePreview && (
                  <>
                    <div
                      className="rv-nv-diff-summary-strip"
                      style={{ borderRadius: 6, border: '1px solid var(--border-default)' }}
                    >
                      <span className="rv-nv-diff-stat">
                        <span className="rv-muted">总语句</span>
                        <strong className="mono">{restorePreview.statementCount}</strong>
                      </span>
                      <span className="rv-nv-diff-stat is-accent">
                        <span className="rv-muted">DDL</span>
                        <strong className="mono">{restorePreview.ddlCount}</strong>
                      </span>
                      <span className="rv-nv-diff-stat is-ok">
                        <span className="rv-muted">DML</span>
                        <strong className="mono">{restorePreview.dmlCount}</strong>
                      </span>
                      <span
                        className={`rv-nv-diff-stat ${restorePreview.dangerousCount > 0 ? 'is-danger' : ''}`}
                      >
                        <span className="rv-muted">破坏性</span>
                        <strong className="mono">{restorePreview.dangerousCount}</strong>
                      </span>
                      {restorePreview.targetTables.length > 0 && (
                        <span className="rv-muted mono" style={{ marginLeft: 'auto', fontSize: 11 }}>
                          涉及表: {restorePreview.targetTables.join(', ')}
                        </span>
                      )}
                    </div>

                    {restorePreview.warnings.length > 0 && (
                      <div
                        className="rv-ops-banner rv-ops-banner-warn"
                        style={{ flexDirection: 'column', alignItems: 'stretch' }}
                      >
                        {restorePreview.warnings.map((w, idx) => (
                          <div key={idx} className="rv-ops-banner-inline">
                            <IconAlertTriangle size={13} />
                            <span>{w}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {restorePreview.sampleStatements.length > 0 && (
                      <pre className="rv-ops-sql-sample mono">
                        {restorePreview.sampleStatements.join(';\n') + ';'}
                      </pre>
                    )}

                    {restorePreview.requiresWriteCapability && !hasValidCapability && (
                      <div className="rv-ops-banner rv-ops-banner-warn">
                        <div className="rv-ops-banner-inline">
                          <IconLock size={14} />
                          <span>目标连接处于只读/PROD 保护，请先解锁临时写入权限。</span>
                        </div>
                        <button type="button" className="btn btn-sm" onClick={onRequestUnlockProd}>
                          解锁 PROD
                        </button>
                      </div>
                    )}

                    {restorePreview.requiresConfirmation && (
                      <div className="rv-nv-form-grid" style={{ maxWidth: 520 }}>
                        <label className="rv-nv-form-label" htmlFor="ops-restore-confirm">
                          安全确认
                        </label>
                        <div className="rv-nv-form-field">
                          <input
                            id="ops-restore-confirm"
                            type="text"
                            className="rv-input mono"
                            value={restoreConfirmInput}
                            onChange={(e) => setRestoreConfirmInput(e.target.value)}
                            placeholder={`输入目标连接 ID: ${restorePreview.confirmationTarget}`}
                          />
                        </div>
                      </div>
                    )}
                  </>
                )}

                {restoreError && <div className="rv-ops-banner rv-ops-banner-err">{restoreError}</div>}
                {restoreResult && (
                  <div className="rv-ops-banner rv-ops-banner-ok">
                    <div className="rv-ops-banner-row">
                      <div className="rv-ops-banner-inline">
                        <IconCheck size={14} />
                        <span>{restoreResult.message}</span>
                      </div>
                      <span className="rv-muted mono" style={{ fontSize: 11 }}>
                        审计 {restoreResult.auditId.slice(0, 8)}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              <footer className="rv-nv-ops-footer">
                <span className="rv-nv-ops-footer-msg">
                  {restorePreview
                    ? !restoreGate.allowed && restoreGate.reason
                      ? restoreGate.reason
                      : `预检通过 · 将在单事务内执行 ${restorePreview.statementCount} 条语句`
                    : '请先选择 .sql 备份文件完成 SQL Guard 预检'}
                </span>
                <div className="rv-nv-ops-footer-actions">
                  {restoreRunning && (
                    <button
                      type="button"
                      className="btn btn-danger rv-nv-ctrl-btn"
                      onClick={() => void handleCancelTransfer('restore')}
                    >
                      取消并回滚
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary rv-nv-ctrl-btn"
                    disabled={!restoreHandle || !restorePreview || restoreRunning || !restoreGate.allowed}
                    title={restoreGate.reason}
                    onClick={() => void handleExecuteRestore()}
                  >
                    <IconRotateCcw size={12} />
                    <span>{restoreRunning ? '事务恢复中...' : '执行恢复'}</span>
                  </button>
                </div>
              </footer>
            </>
          )}
        </div>
      )}

      {/* ==================================================================== */}
      {/* Sub-view 2: Navicat 17 Data Synchronization (Symmetric Axis Grid)    */}
      {/* ==================================================================== */}
      {subView === 'sync' && (
        <div className="rv-nv-ops-pane">
          <div className="rv-nv-ops-workspace">
            {/* Block 1: Symmetric Source -> Target & Uniform Options Panel */}
            <section className="rv-nv-config-panel rv-nv-sync-panel" aria-label="同步源目标与参数配置">
              {/* Row 1: Exact 50/50 split with dead-center 36px arrow track */}
              <div className="rv-nv-sync-endpoints">
                <div className="rv-nv-sync-side">
                  <span className="rv-nv-sync-tag">源端</span>
                  <select
                    className="rv-nv-sync-select rv-nv-sync-conn"
                    aria-label="源连接"
                    value={syncSourceConnId}
                    onChange={(e) => {
                      setSyncSourceConnId(e.target.value);
                      setSyncPreview(null);
                    }}
                  >
                    {connChoices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.engine.toUpperCase()})
                      </option>
                    ))}
                  </select>
                  <select
                    className="rv-nv-sync-select rv-nv-sync-tbl mono"
                    aria-label="源表"
                    value={syncSourceTable}
                    onChange={(e) => {
                      setSyncSourceTable(e.target.value);
                      setSyncPreview(null);
                    }}
                  >
                    {syncSourceTables.map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>

                <span className="rv-nv-sync-arrow" aria-hidden="true">→</span>

                <div className="rv-nv-sync-side">
                  <span className="rv-nv-sync-tag is-target">目标</span>
                  <select
                    className="rv-nv-sync-select rv-nv-sync-conn"
                    aria-label="目标连接"
                    value={syncTargetConnId}
                    onChange={(e) => {
                      setSyncTargetConnId(e.target.value);
                      setSyncPreview(null);
                    }}
                  >
                    {connChoices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.engine.toUpperCase()})
                      </option>
                    ))}
                  </select>
                  <select
                    className="rv-nv-sync-select rv-nv-sync-tbl mono"
                    aria-label="目标表"
                    value={syncTargetTable}
                    onChange={(e) => {
                      setSyncTargetTable(e.target.value);
                      setSyncPreview(null);
                    }}
                  >
                    {syncTargetTables.map((t) => (
                      <option key={t.name} value={t.name}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rv-nv-config-divider" />

              {/* Row 2: Full-width aligned options grid (uniform 28px height, flush left & right) */}
              <div className="rv-nv-sync-opts-grid">
                <div className="rv-nv-sync-opt-item">
                  <span className="rv-nv-sync-opt-label">策略</span>
                  <div className="rv-nv-ops-seg rv-nv-ops-seg-md rv-nv-sync-strategy-seg">
                    {SYNC_MODE_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        title={opt.desc}
                        className={`rv-nv-ops-seg-btn ${syncMode === opt.value ? 'is-active' : ''}`}
                        onClick={() => {
                          setSyncMode(opt.value);
                          setSyncPreview(null);
                        }}
                      >
                        {opt.value === 'migrateAppend'
                          ? '仅追加'
                          : opt.value === 'upsertSync'
                            ? '增量 Upsert'
                            : '全量镜像'}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="rv-nv-sync-opt-item is-stretch">
                  <span className="rv-nv-sync-opt-label">比对键</span>
                  <input
                    type="text"
                    className="rv-nv-sync-input mono"
                    value={syncKeyColsInput}
                    onChange={(e) => setSyncKeyColsInput(e.target.value)}
                    placeholder="留空自动用主键"
                  />
                </label>

                <label className="rv-nv-sync-opt-item is-stretch">
                  <span className="rv-nv-sync-opt-label">脱敏</span>
                  <select
                    className="rv-nv-sync-select"
                    value={syncMaskMode}
                    onChange={(e) =>
                      setSyncMaskMode(e.target.value as 'masked' | 'unmaskedAuthorized')
                    }
                  >
                    <option value="masked">安全脱敏 (推荐)</option>
                    <option value="unmaskedAuthorized">明文授权</option>
                  </select>
                </label>

                <div className="rv-nv-sync-opt-item">
                  <span className="rv-nv-sync-opt-label">选项</span>
                  <label
                    className="rv-nv-check-item"
                    title="破坏性操作，执行前需输入目标表名二次确认"
                  >
                    <input
                      type="checkbox"
                      checked={syncTruncateFirst}
                      onChange={(e) => setSyncTruncateFirst(e.target.checked)}
                    />
                    <span>先清空目标表</span>
                  </label>
                </div>
              </div>
            </section>

            {syncError && (
              <div className="rv-ops-banner rv-ops-banner-err">{syncError}</div>
            )}
            {validatedSyncMappings.error && (
              <div className="rv-ops-banner rv-ops-banner-warn">
                <span>{validatedSyncMappings.error}</span>
              </div>
            )}

            {/* Block 2: Symmetric Field Mapping / Diff Preview Sheet */}
            <section className="rv-nv-sheet-section">
              <div className="rv-nv-sheet-head">
                <div className="rv-nv-ops-seg" role="tablist" aria-label="同步工作视图">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={syncWorkTab === 'mapping'}
                    className={`rv-nv-ops-seg-btn ${syncWorkTab === 'mapping' ? 'is-active' : ''}`}
                    onClick={() => setSyncWorkTab('mapping')}
                  >
                    字段映射 ({validatedSyncMappings.mappings.length}/{syncMappingRows.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={syncWorkTab === 'diff'}
                    className={`rv-nv-ops-seg-btn ${syncWorkTab === 'diff' ? 'is-active' : ''}`}
                    onClick={() => setSyncWorkTab('diff')}
                  >
                    比对预览
                    {syncPreview
                      ? ` (+${syncPreview.insertCount} / ~${syncPreview.updateCount} / -${syncPreview.deleteCount})`
                      : ''}
                  </button>
                </div>

                {syncWorkTab === 'mapping' && (
                  <div className="rv-nv-sheet-actions">
                    <button
                      type="button"
                      className="btn rv-nv-sheet-btn"
                      onClick={handleAutoMatchMappings}
                    >
                      自动匹配
                    </button>
                    <button
                      type="button"
                      className="btn rv-nv-sheet-btn"
                      onClick={handleAddMappingRow}
                    >
                      <IconPlus size={11} />
                      <span>添加</span>
                    </button>
                    <button
                      type="button"
                      className="btn rv-nv-sheet-btn"
                      onClick={() => {
                        setSyncMappingRows([]);
                        setSyncPreview(null);
                      }}
                    >
                      清空
                    </button>
                  </div>
                )}
              </div>

              <div className="rv-nv-sheet-scroll">
                {syncWorkTab === 'mapping' ? (
                  syncSourceTableMeta && syncTargetTableMeta ? (
                    syncMappingRows.length === 0 ? (
                      <div className="rv-objects-empty">
                        <IconTransfer size={24} />
                        <div className="rv-objects-empty-title">尚未配置字段映射</div>
                        <div className="rv-objects-empty-desc">
                          点击右上角「自动匹配」按同名字段自动关联，或点击「添加」手动映射源列与目标列。
                        </div>
                      </div>
                    ) : (
                      <table className="rv-nv-map-table mono">
                        <colgroup>
                          <col style={{ width: 52 }} />
                          <col />
                          <col style={{ width: 36 }} />
                          <col />
                          <col style={{ width: 52 }} />
                        </colgroup>
                        <thead>
                          <tr>
                            <th style={{ textAlign: 'center' }}>启用</th>
                            <th>源列 ({syncSourceTable})</th>
                            <th style={{ textAlign: 'center' }}>→</th>
                            <th>目标列 ({syncTargetTable})</th>
                            <th style={{ textAlign: 'center' }}>移除</th>
                          </tr>
                        </thead>
                        <tbody>
                          {syncMappingRows.map((row) => (
                            <tr key={row.id} className={row.enabled ? '' : 'is-disabled-row'}>
                              <td style={{ textAlign: 'center' }}>
                                <input
                                  type="checkbox"
                                  aria-label={`启用映射 ${row.sourceColumn}`}
                                  checked={row.enabled}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    setSyncMappingRows((prev) =>
                                      prev.map((r) =>
                                        r.id === row.id ? { ...r, enabled: checked } : r,
                                      ),
                                    );
                                    setSyncPreview(null);
                                  }}
                                />
                              </td>
                              <td className="rv-nv-map-select-cell">
                                <select
                                  className="rv-nv-map-select mono"
                                  value={row.sourceColumn}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setSyncMappingRows((prev) =>
                                      prev.map((r) =>
                                        r.id === row.id ? { ...r, sourceColumn: val } : r,
                                      ),
                                    );
                                    setSyncPreview(null);
                                  }}
                                >
                                  {syncSourceTableMeta.columns.map((c) => (
                                    <option key={c.name} value={c.name}>
                                      {c.name} ({c.dataType})
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="rv-nv-map-arrow-cell">→</td>
                              <td className="rv-nv-map-select-cell">
                                <select
                                  className="rv-nv-map-select mono"
                                  value={row.targetColumn}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setSyncMappingRows((prev) =>
                                      prev.map((r) =>
                                        r.id === row.id ? { ...r, targetColumn: val } : r,
                                      ),
                                    );
                                    setSyncPreview(null);
                                  }}
                                >
                                  {syncTargetTableMeta.columns.map((c) => (
                                    <option key={c.name} value={c.name}>
                                      {c.name} ({c.dataType}
                                      {c.isPrimaryKey ? ' · PK' : ''})
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td style={{ textAlign: 'center' }}>
                                <button
                                  type="button"
                                  className="rv-icon-btn-xs"
                                  title="移除映射"
                                  aria-label="移除映射"
                                  onClick={() => {
                                    setSyncMappingRows((prev) =>
                                      prev.filter((r) => r.id !== row.id),
                                    );
                                    setSyncPreview(null);
                                  }}
                                >
                                  <IconTrash size={12} />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )
                  ) : (
                    <div className="rv-objects-empty">
                      <IconDatabase size={24} />
                      <div className="rv-objects-empty-title">请先选择源表与目标表</div>
                      <div className="rv-objects-empty-desc">
                        选择已加载结构的源连接/源表与目标连接/目标表后，将自动生成同名字段映射。
                      </div>
                    </div>
                  )
                ) : !syncPreview ? (
                  <div className="rv-objects-empty">
                    <IconPlay size={24} />
                    <div className="rv-objects-empty-title">尚未运行数据比对</div>
                    <div className="rv-objects-empty-desc">
                      点击右下角「运行数据比对」执行只读差异分析，确认新增、更新与删除明细后再原子写入。
                    </div>
                  </div>
                ) : (
                  <div>
                    <div className="rv-nv-diff-summary-strip mono">
                      <span className="rv-nv-diff-stat is-ok">
                        <span className="rv-muted">待新增</span>
                        <strong>+{syncPreview.insertCount}</strong>
                      </span>
                      <span className="rv-nv-diff-stat is-accent">
                        <span className="rv-muted">待更新</span>
                        <strong>~{syncPreview.updateCount}</strong>
                      </span>
                      <span className="rv-nv-diff-stat is-danger">
                        <span className="rv-muted">待删除</span>
                        <strong>-{syncPreview.deleteCount}</strong>
                      </span>
                      <span className="rv-nv-diff-stat">
                        <span className="rv-muted">一致</span>
                        <strong>{syncPreview.unchangedCount}</strong>
                      </span>
                      <span className="rv-muted" style={{ marginLeft: 'auto', fontSize: 11 }}>
                        键列: {syncPreview.keyColumns.join(', ')}
                      </span>
                    </div>

                    <div
                      style={{
                        padding: '10px 14px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      {syncPreview.crossEnvMaskingRecommended && (
                        <div className="rv-ops-banner rv-ops-banner-info">
                          检测到跨环境同步（PROD → 非 PROD）：默认保持安全脱敏模式。
                        </div>
                      )}

                      {syncPreview.warnings.map((w, i) => (
                        <div key={i} className="rv-ops-banner rv-ops-banner-warn">
                          <span>{w}</span>
                        </div>
                      ))}

                      {syncPreview.targetRequiresWriteCapability && !hasSyncTargetCap && (
                        <div className="rv-ops-banner rv-ops-banner-warn">
                          <span>目标连接处于只读/PROD 锁定状态，执行同步前须先解锁目标连接。</span>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              const targetConn = connChoices.find(
                                (c) => c.id === syncTargetConnId,
                              );
                              if (targetConn && onRequestUnlockConnection) {
                                onRequestUnlockConnection(
                                  targetConn,
                                  generationById?.[targetConn.id] ?? generation,
                                );
                              } else {
                                onRequestUnlockProd();
                              }
                            }}
                          >
                            解锁目标连接
                          </button>
                        </div>
                      )}

                      {syncGate.requiresConfirmation && (
                        <div className="rv-nv-form-grid" style={{ maxWidth: 520 }}>
                          <label className="rv-nv-form-label" htmlFor="ops-sync-confirm">
                            安全确认
                          </label>
                          <div className="rv-nv-form-field">
                            <input
                              id="ops-sync-confirm"
                              type="text"
                              className="rv-input mono"
                              value={syncConfirmInput}
                              onChange={(e) => setSyncConfirmInput(e.target.value)}
                              placeholder={`输入目标表名 ${syncPreview.confirmationTarget} 确认删除/清空`}
                            />
                          </div>
                        </div>
                      )}

                      {syncResult && (
                        <div className="rv-ops-banner rv-ops-banner-ok">
                          <div className="rv-ops-banner-row">
                            <span>{syncResult.message}</span>
                            <span className="rv-muted mono" style={{ fontSize: 11 }}>
                              审计 {syncResult.auditId.slice(0, 8)}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>

                    {syncPreview.samples.length > 0 && (
                      <table className="rv-nv-map-table mono">
                        <thead>
                          <tr>
                            <th style={{ width: 78 }}>差异</th>
                            <th style={{ width: 120 }}>主键</th>
                            <th style={{ width: 140 }}>差异列</th>
                            <th>源行摘要</th>
                            <th>目标行摘要</th>
                          </tr>
                        </thead>
                        <tbody>
                          {syncPreview.samples.map((s, idx) => (
                            <tr key={`${s.kind}-${s.keyDisplay}-${idx}`}>
                              <td>
                                <span
                                  className={`rv-status-pill ${
                                    s.kind === 'insert'
                                      ? 'rv-status-completed'
                                      : s.kind === 'delete'
                                        ? 'rv-status-failed'
                                        : 'rv-status-blocked'
                                  }`}
                                >
                                  {s.kind.toUpperCase()}
                                </span>
                              </td>
                              <td>{s.keyDisplay}</td>
                              <td>{s.changedColumns.join(', ') || '—'}</td>
                              <td className="rv-truncate" style={{ maxWidth: 240 }}>
                                {s.sourceValues
                                  ? s.sourceValues.map(shortEnvelopeText).join(' | ')
                                  : '—'}
                              </td>
                              <td className="rv-truncate" style={{ maxWidth: 240 }}>
                                {s.targetValues
                                  ? s.targetValues.map(shortEnvelopeText).join(' | ')
                                  : '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* Sticky Bottom Action Bar */}
          <footer className="rv-nv-ops-footer">
            <span className="rv-nv-ops-footer-msg">
              {syncPreview
                ? !syncGate.allowed && syncGate.reason
                  ? syncGate.reason
                  : `比对完成 · 新增 ${syncPreview.insertCount} / 更新 ${syncPreview.updateCount} / 删除 ${syncPreview.deleteCount}`
                : '步骤 1：配置映射并运行只读数据比对，确认差异后再单事务原子同步'}
            </span>
            <div className="rv-nv-ops-footer-actions">
              {syncRunning && (
                <button
                  type="button"
                  className="btn btn-danger rv-nv-ctrl-btn"
                  onClick={() => void handleCancelTransfer('sync')}
                >
                  取消并回滚
                </button>
              )}
              <button
                type="button"
                className={syncPreview ? 'btn rv-nv-ctrl-btn' : 'btn btn-primary rv-nv-ctrl-btn'}
                disabled={syncPreviewing || syncRunning || !syncSourceTable || !syncTargetTable}
                onClick={() => void handlePreviewDataDiff()}
              >
                <IconPlay size={12} />
                <span>{syncPreviewing ? '正在比对...' : '运行数据比对'}</span>
              </button>
              <button
                type="button"
                className="btn btn-primary rv-nv-ctrl-btn"
                disabled={!syncPreview || syncRunning || !syncGate.allowed}
                title={syncGate.reason}
                onClick={() => void handleExecuteDataSync()}
              >
                <IconTransfer size={12} />
                <span>{syncRunning ? '正在同步...' : '执行数据同步'}</span>
              </button>
            </div>
          </footer>
        </div>
      )}

      {/* ==================================================================== */}
      {/* Sub-view 4: AEAD Audit Log Viewer (Native Full-Height Desktop Sheet) */}
      {/* ==================================================================== */}
      {subView === 'audit' && (
        <div className="rv-nv-ops-pane rv-nv-audit-pane">
          {/* Compact Single-Row Filter & Export Toolbar */}
          <div className="rv-nv-audit-bar">
            <div className="rv-nv-audit-filters">
              <CustomSelect
                size="sm"
                className="rv-nv-audit-select"
                menuMinWidth={132}
                ariaLabel="连接范围"
                value={auditConnScope}
                options={[
                  { value: 'current', label: '当前连接' },
                  { value: 'all', label: '全部连接' },
                ]}
                onChange={(v) => setAuditConnScope(v)}
              />
              <CustomSelect
                size="sm"
                className="rv-nv-audit-select"
                menuMinWidth={136}
                ariaLabel="动作类型"
                value={auditActionFilter}
                options={[
                  { value: '', label: '全部动作' },
                  { value: 'query', label: 'SQL 写/会话' },
                  { value: 'grid_commit', label: '网格提交' },
                  { value: 'ddl', label: 'DDL 迁移' },
                  { value: 'import', label: '导入/恢复' },
                  { value: 'export', label: '导出/备份' },
                  { value: 'unlock', label: 'PROD 解锁' },
                ]}
                onChange={(v) => setAuditActionFilter(v)}
              />
              <CustomSelect
                size="sm"
                className="rv-nv-audit-select is-status"
                menuMinWidth={124}
                ariaLabel="执行状态"
                value={auditStatusFilter}
                options={[
                  { value: '', label: '全部状态' },
                  { value: 'committed', label: '已提交' },
                  { value: 'failed', label: '失败/回滚' },
                  { value: 'pending', label: '待确认' },
                  { value: 'compensated', label: '已补偿' },
                ]}
                onChange={(v) => setAuditStatusFilter(v)}
              />
              <div className="rv-nv-audit-search">
                <IconSearch size={12} />
                <input
                  type="text"
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                  placeholder="搜索对象 / 审计 ID…"
                  aria-label="搜索审计记录"
                />
                {auditSearch && (
                  <button
                    type="button"
                    className="rv-nv-audit-clear"
                    aria-label="清空搜索"
                    onClick={() => setAuditSearch('')}
                  >
                    <IconX size={11} />
                  </button>
                )}
              </div>
            </div>

            <div className="rv-nv-audit-actions">
              <button
                type="button"
                className="btn rv-nv-audit-btn"
                disabled={auditLoading}
                onClick={() => void loadAudit()}
                title="刷新审计记录"
              >
                <IconRefresh size={12} />
                <span>{auditLoading ? '刷新中' : '刷新'}</span>
              </button>

              <div ref={auditExportRef} className="rv-nv-audit-export-wrap">
                <button
                  type="button"
                  className="btn btn-primary rv-nv-audit-btn"
                  aria-haspopup="dialog"
                  aria-expanded={auditExportOpen}
                  onClick={() => setAuditExportOpen((v) => !v)}
                >
                  <IconDownload size={12} />
                  <span>导出</span>
                  <IconChevronDown size={11} />
                </button>

                {auditExportOpen && (
                  <div className="rv-nv-audit-export-pop" role="dialog" aria-label="合规报告导出选项">
                    <div className="rv-nv-audit-pop-row">
                      <span>导出格式</span>
                      <div className="rv-nv-ops-seg">
                        {(['json', 'csv'] as const).map((fmt) => (
                          <button
                            key={fmt}
                            type="button"
                            className={`rv-nv-ops-seg-btn mono ${auditExportFormat === fmt ? 'is-active' : ''}`}
                            onClick={() => setAuditExportFormat(fmt)}
                          >
                            {fmt.toUpperCase()}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="rv-nv-audit-pop-row">
                      <span>逐条 AEAD 验签</span>
                      <label className="rv-toggle">
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label="逐条 AEAD 验签"
                          checked={auditExportVerifyAead}
                          onChange={(e) => setAuditExportVerifyAead(e.target.checked)}
                        />
                        <span className="rv-toggle-track" aria-hidden="true">
                          <span className="rv-toggle-thumb" />
                        </span>
                      </label>
                    </div>

                    <div className="rv-nv-audit-pop-row">
                      <span>附带脱敏快照</span>
                      <label className="rv-toggle">
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label="附带脱敏快照"
                          checked={auditExportIncludePreviews}
                          onChange={(e) => setAuditExportIncludePreviews(e.target.checked)}
                        />
                        <span className="rv-toggle-track" aria-hidden="true">
                          <span className="rv-toggle-thumb" />
                        </span>
                      </label>
                    </div>

                    <button
                      type="button"
                      className="btn btn-primary rv-nv-audit-pop-submit"
                      disabled={auditExporting}
                      onClick={() => {
                        setAuditExportOpen(false);
                        void handleExportAuditReport();
                      }}
                    >
                      <IconDownload size={12} />
                      <span>{auditExporting ? '验签并导出中…' : '导出合规报告'}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Workspace Body */}
          <div className="rv-nv-ops-workspace rv-nv-audit-workspace">
            {auditExportResult && (
              <div
                className={`rv-ops-banner mono ${
                  auditExportResult.tamperedCount > 0 ? 'rv-ops-banner-warn' : 'rv-ops-banner-ok'
                }`}
              >
                <div className="rv-ops-banner-row">
                  <div className="rv-ops-banner-inline">
                    {auditExportResult.tamperedCount > 0 ? (
                      <IconAlertTriangle size={13} />
                    ) : (
                      <IconCheck size={13} />
                    )}
                    <span>
                      已导出 {auditExportResult.recordsExported} 条 ({auditExportResult.format.toUpperCase()}) · 验签通过 {auditExportResult.verifiedCount}
                      {auditExportResult.tamperedCount > 0
                        ? ` / 异常 ${auditExportResult.tamperedCount}`
                        : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    aria-label="关闭导出提示"
                    onClick={() => setAuditExportResult(null)}
                  >
                    <IconX size={11} />
                  </button>
                </div>
                <div className="rv-truncate" style={{ fontSize: 11 }} title={auditExportResult.destinationPath}>
                  {auditExportResult.destinationPath}
                </div>
              </div>
            )}

            {auditError && <div className="rv-ops-banner rv-ops-banner-err">{auditError}</div>}

            <div
              className={`rv-nv-audit-split ${
                selectedAuditDetail || auditDetailLoading ? 'has-detail' : ''
              }`}
            >
              {/* Left / Top: Crisp Full-Width Audit Records Sheet */}
              <section className="rv-nv-sheet-section rv-nv-audit-sheet">
                <div className="rv-nv-sheet-head">
                  <div className="rv-nv-sheet-head-left">
                    <span className="rv-nv-sheet-title">加密审计记录</span>
                    <span className="rv-nv-sheet-count mono">
                      {auditPage?.records.length ?? 0} / {auditPage?.totalCount ?? 0}
                    </span>
                  </div>
                  {auditPage && (
                    <span
                      className="rv-nv-audit-keyref mono rv-truncate"
                      title={`KeyRef: ${auditPage.keyRef}`}
                    >
                      {auditPage.keyRef}
                    </span>
                  )}
                </div>

                <div className="rv-nv-sheet-scroll">
                  {!auditPage || auditPage.records.length === 0 ? (
                    <div className="rv-objects-empty">
                      <IconShield size={22} />
                      <div className="rv-objects-empty-title">暂无匹配的审计记录</div>
                    </div>
                  ) : (
                    <table className="rv-nv-sheet-table rv-nv-audit-table">
                      <colgroup>
                        <col style={{ width: 150 }} />
                        <col style={{ width: 84 }} />
                        <col style={{ width: 82 }} />
                        <col />
                        <col style={{ width: 58 }} />
                      </colgroup>
                      <thead>
                        <tr>
                          <th>时间</th>
                          <th>动作</th>
                          <th>状态</th>
                          <th>目标对象</th>
                          <th style={{ textAlign: 'center' }}>快照</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditPage.records.map((rec) => {
                          const active = selectedAuditDetail?.record.id === rec.id;
                          return (
                            <tr
                              key={rec.id}
                              className={active ? 'is-selected-audit' : ''}
                              onClick={() => void handleInspectAudit(rec.id)}
                            >
                              <td className="mono rv-audit-time-cell" title={rec.createdAt}>
                                {formatAuditCompactTime(rec.createdAt)}
                              </td>
                              <td className="rv-audit-nowrap">{formatAuditActionLabel(rec.action)}</td>
                              <td className="rv-audit-nowrap">
                                <span
                                  className={`rv-nv-audit-status is-${
                                    rec.status === 'committed'
                                      ? 'ok'
                                      : rec.status === 'failed'
                                        ? 'err'
                                        : 'warn'
                                  }`}
                                >
                                  {formatAuditStatusLabel(rec.status)}
                                </span>
                              </td>
                              <td className="mono rv-truncate" title={rec.targetObject ?? '—'}>
                                {rec.targetObject ?? '—'}
                              </td>
                              <td style={{ textAlign: 'center' }}>
                                <span className="rv-audit-snap-pair mono">
                                  <span
                                    className={`rv-audit-snap-chip ${rec.hasBeforePayload ? 'is-on' : ''}`}
                                    title={rec.hasBeforePayload ? '含修改前快照' : '无修改前快照'}
                                  >
                                    B
                                  </span>
                                  <span
                                    className={`rv-audit-snap-chip ${rec.hasAfterPayload ? 'is-on' : ''}`}
                                    title={rec.hasAfterPayload ? '含修改后快照' : '无修改后快照'}
                                  >
                                    A
                                  </span>
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </section>

              {/* Right / Bottom: AEAD Integrity Verification & Detail Inspector */}
              <section
                className={`rv-nv-sheet-section rv-nv-audit-detail ${
                  selectedAuditDetail || auditDetailLoading ? 'is-open' : 'is-idle'
                }`}
                aria-label="AEAD 验签与详情"
              >
                <div className="rv-nv-sheet-head">
                  <div className="rv-nv-sheet-head-left">
                    <span className="rv-nv-sheet-title">AEAD 验签详情</span>
                    {selectedAuditDetail && (
                      <span
                        className={`rv-nv-audit-status ${
                          selectedAuditDetail.integrityVerified ? 'is-ok' : 'is-err'
                        }`}
                      >
                        {selectedAuditDetail.integrityVerified ? '验签通过' : '验签异常'}
                      </span>
                    )}
                  </div>
                  <div className="rv-nv-sheet-actions">
                    {selectedAuditDetail && (
                      <button
                        type="button"
                        className="btn rv-nv-sheet-btn"
                        onClick={() =>
                          void navigator.clipboard
                            ?.writeText(selectedAuditDetail.record.id)
                            .then(() => toast.success('已复制审计 ID'))
                        }
                        title="复制审计 ID"
                      >
                        <IconCopy size={11} />
                        <span>复制 ID</span>
                      </button>
                    )}
                    {(selectedAuditDetail || auditDetailLoading) && (
                      <button
                        type="button"
                        className="rv-icon-btn-xs"
                        aria-label="收起详情"
                        title="收起详情"
                        onClick={() => setSelectedAuditDetail(null)}
                      >
                        <IconX size={12} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="rv-nv-audit-detail-body">
                  {auditDetailLoading ? (
                    <div className="rv-objects-empty">
                      <IconShield size={20} />
                      <div className="rv-objects-empty-title">校验 ChaCha20-Poly1305 标签…</div>
                    </div>
                  ) : !selectedAuditDetail ? (
                    <div className="rv-objects-empty">
                      <IconShield size={22} />
                      <div className="rv-objects-empty-title">选择记录执行 AEAD 验签</div>
                    </div>
                  ) : (
                    <>
                      {!selectedAuditDetail.integrityVerified && (
                        <div className="rv-ops-banner rv-ops-banner-err">
                          <div className="rv-ops-banner-inline">
                            <IconAlertTriangle size={13} />
                            <span>
                              {selectedAuditDetail.verificationError ?? '密文或 KeyRef AAD 校验异常'}
                            </span>
                          </div>
                        </div>
                      )}

                      <div className="rv-nv-audit-kv mono">
                        <span className="rv-muted">审计 ID</span>
                        <span className="rv-truncate" title={selectedAuditDetail.record.id}>
                          {selectedAuditDetail.record.id}
                        </span>
                        <span className="rv-muted">连接</span>
                        <span className="rv-truncate">
                          {selectedAuditDetail.record.connId ?? '(non-relational)'} · Gen #
                          {selectedAuditDetail.record.generation}
                        </span>
                        <span className="rv-muted">Owner</span>
                        <span className="rv-truncate" title={selectedAuditDetail.record.ownerIdHash}>
                          {selectedAuditDetail.record.ownerIdHash}
                        </span>
                        <span className="rv-muted">Request</span>
                        <span className="rv-truncate" title={selectedAuditDetail.record.requestHash}>
                          {selectedAuditDetail.record.requestHash}
                        </span>
                      </div>

                      <div className="rv-nv-audit-payload-head">
                        <div className="rv-nv-ops-seg">
                          <button
                            type="button"
                            className={`rv-nv-ops-seg-btn ${auditDetailTab === 'meta' ? 'is-active' : ''}`}
                            onClick={() => setAuditDetailTab('meta')}
                          >
                            Metadata
                          </button>
                          {selectedAuditDetail.beforePreview && (
                            <button
                              type="button"
                              className={`rv-nv-ops-seg-btn ${auditDetailTab === 'before' ? 'is-active' : ''}`}
                              onClick={() => setAuditDetailTab('before')}
                            >
                              Before 快照
                            </button>
                          )}
                          {selectedAuditDetail.afterPreview && (
                            <button
                              type="button"
                              className={`rv-nv-ops-seg-btn ${auditDetailTab === 'after' ? 'is-active' : ''}`}
                              onClick={() => setAuditDetailTab('after')}
                            >
                              After 快照
                            </button>
                          )}
                        </div>
                      </div>

                      <pre className="rv-ops-sql-sample rv-nv-audit-pre mono">
                        {auditDetailTab === 'before' && selectedAuditDetail.beforePreview
                          ? selectedAuditDetail.beforePreview
                          : auditDetailTab === 'after' && selectedAuditDetail.afterPreview
                            ? selectedAuditDetail.afterPreview
                            : selectedAuditDetail.record.metadataJson}
                      </pre>
                    </>
                  )}
                </div>
              </section>
            </div>
          </div>

          {!selectedAuditDetail && !auditDetailLoading && (
            <div className="rv-nv-audit-hintbar">
              <IconShield size={12} />
              <span>点击任意审计记录执行 ChaCha20-Poly1305 AEAD 验签并查看脱敏快照</span>
            </div>
          )}
        </div>
      )}

      {/* ==================================================================== */}
      {/* Sub-view 5: Custom PII Masking Rules (Full-Height Desktop Sheet)     */}
      {/* ==================================================================== */}
      {subView === 'pii' && (
        <div className="rv-nv-ops-pane">
          <div className="rv-nv-ops-workspace rv-nv-pii-workspace">
            {/* Compact Full-Width Horizontal Rule Builder */}
            <form
              className="rv-nv-config-panel rv-nv-pii-builder"
              onSubmit={(e) => void handleSavePiiRule(e)}
            >
              <div className="rv-nv-pii-row-top">
                <div className="rv-nv-pii-field is-scope">
                  <span className="rv-nv-pii-label">范围</span>
                  <div className="rv-nv-ops-seg rv-nv-ops-seg-md">
                    <button
                      type="button"
                      className={`rv-nv-ops-seg-btn ${!newRuleScopeGlobal ? 'is-active' : ''}`}
                      onClick={() => setNewRuleScopeGlobal(false)}
                      title={`仅作用于 ${conn.name}`}
                    >
                      当前连接
                    </button>
                    <button
                      type="button"
                      className={`rv-nv-ops-seg-btn ${newRuleScopeGlobal ? 'is-active' : ''}`}
                      onClick={() => setNewRuleScopeGlobal(true)}
                      title="作用于所有已注册连接"
                    >
                      全局
                    </button>
                  </div>
                </div>

                <label className="rv-nv-pii-field is-grow">
                  <span className="rv-nv-pii-label">表名</span>
                  <input
                    type="text"
                    className="rv-nv-sync-input mono"
                    list="ops-pii-tables-list"
                    value={newRuleTable}
                    onChange={(e) => setNewRuleTable(e.target.value)}
                    placeholder="表名或 *"
                  />
                  <datalist id="ops-pii-tables-list">
                    <option value="*" />
                    {availableTables.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                </label>

                <label className="rv-nv-pii-field is-grow">
                  <span className="rv-nv-pii-label">列名</span>
                  <input
                    type="text"
                    className="rv-nv-sync-input mono"
                    list="ops-pii-cols-list"
                    value={newRuleColumn}
                    onChange={(e) => setNewRuleColumn(e.target.value)}
                    placeholder="列名，如 phone"
                  />
                  <datalist id="ops-pii-cols-list">
                    {(
                      availableTableMetas.find(
                        (t) => t.name.toLowerCase() === newRuleTable.trim().toLowerCase(),
                      )?.columns ?? []
                    ).map((c) => (
                      <option key={c.name} value={c.name} />
                    ))}
                  </datalist>
                </label>
              </div>

              <div className="rv-nv-pii-row-bottom">
                <div className="rv-nv-pii-field is-class">
                  <span className="rv-nv-pii-label">类别</span>
                  <CustomSelect
                    size="sm"
                    className="rv-nv-pii-select"
                    menuMinWidth={248}
                    ariaLabel="脱敏类别"
                    value={newRuleClass}
                    options={PII_CLASS_OPTIONS.map((opt) => ({
                      value: opt.value,
                      label: opt.label,
                      badge: opt.sample,
                    }))}
                    onChange={(v) => setNewRuleClass(v)}
                  />
                </div>

                <button
                  type="submit"
                  className="btn btn-primary rv-nv-ctrl-btn"
                  disabled={piiSaving}
                >
                  <IconPlus size={12} />
                  <span>{piiSaving ? '保存中…' : '添加规则'}</span>
                </button>
              </div>
            </form>

            {piiError && <div className="rv-ops-banner rv-ops-banner-err">{piiError}</div>}

            {/* Full-Width Bordered Rules Sheet */}
            <section className="rv-nv-sheet-section">
              <div className="rv-nv-sheet-head">
                <div className="rv-nv-sheet-head-left">
                  <span className="rv-nv-sheet-title">自定义脱敏规则</span>
                  <span className="rv-nv-sheet-count mono">{piiRules.length}</span>
                  <span
                    className="rv-nv-pii-builtin-chip"
                    title="内置高敏密钥保护始终优先，覆盖表格、查询、导出与备份"
                  >
                    <IconShield size={11} />
                    <span>内置启发式保护已开启</span>
                  </span>
                </div>
                <button
                  type="button"
                  className="btn rv-nv-sheet-btn"
                  disabled={piiLoading}
                  onClick={() => void loadPiiRules()}
                >
                  <IconRefresh size={11} />
                  <span>刷新</span>
                </button>
              </div>

              <div className="rv-nv-sheet-scroll">
                {piiRules.length === 0 ? (
                  <div className="rv-objects-empty rv-nv-pii-empty">
                    <IconShield size={22} />
                    <div className="rv-objects-empty-title">暂无自定义列级规则</div>
                    <div className="rv-nv-pii-empty-chips mono">
                      <span>Email</span>
                      <span>Phone</span>
                      <span>Identity</span>
                      <span>Token</span>
                      <span>Secret</span>
                      <span>JSON</span>
                    </div>
                  </div>
                ) : (
                  <table className="rv-nv-sheet-table rv-nv-pii-table">
                    <colgroup>
                      <col style={{ width: 88 }} />
                      <col />
                      <col style={{ width: 146 }} />
                      <col style={{ width: 68 }} />
                      <col style={{ width: 52 }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>范围</th>
                        <th>目标列</th>
                        <th>脱敏类别</th>
                        <th style={{ textAlign: 'center' }}>启用</th>
                        <th style={{ textAlign: 'center' }}>删除</th>
                      </tr>
                    </thead>
                    <tbody>
                      {piiRules.map((rule) => {
                        const clsMeta = PII_CLASS_OPTIONS.find((o) => o.value === rule.piiClass);
                        return (
                          <tr key={rule.id} className={rule.enabled ? '' : 'is-unchecked-row'}>
                            <td className="rv-audit-nowrap">
                              <span className="rv-ops-pill">
                                {rule.connectionId ? '当前连接' : '全局'}
                              </span>
                            </td>
                            <td
                              className="mono rv-truncate"
                              title={`${rule.tableName}.${rule.columnName}`}
                            >
                              {rule.tableName}.{rule.columnName}
                            </td>
                            <td className="rv-audit-nowrap">
                              <span className="rv-badge mono">
                                {clsMeta ? clsMeta.label : rule.piiClass}
                              </span>
                            </td>
                            <td style={{ textAlign: 'center' }}>
                              <label className="rv-toggle">
                                <input
                                  type="checkbox"
                                  role="switch"
                                  aria-label={`启用规则 ${rule.tableName}.${rule.columnName}`}
                                  checked={rule.enabled}
                                  onChange={() => void handleTogglePiiRule(rule)}
                                />
                                <span className="rv-toggle-track" aria-hidden="true">
                                  <span className="rv-toggle-thumb" />
                                </span>
                              </label>
                            </td>
                            <td style={{ textAlign: 'center' }}>
                              <button
                                type="button"
                                className="rv-icon-btn-xs"
                                title="删除规则"
                                aria-label={`删除规则 ${rule.tableName}.${rule.columnName}`}
                                onClick={() => void handleDeletePiiRule(rule.id)}
                              >
                                <IconTrash size={12} />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </section>
          </div>
        </div>
      )}

      {subView === 'activity' && (
      <div className="rv-ops-content">

        {/* ==================================================================== */}
        {/* Sub-view 3: Activity Monitor & Active Tasks                          */}
        {/* ==================================================================== */}
        {subView === 'activity' && (
          <div className="rv-ops-stack">
            <div className="rv-ops-toolbar-card">
              <div className="rv-ops-toolbar">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={activityLoading}
                  onClick={() => void loadActivity()}
                >
                  <IconRefresh size={12} />
                  <span>{activityLoading ? '刷新中...' : '立即刷新'}</span>
                </button>
                <label className="rv-check-inline">
                  <input
                    type="checkbox"
                    checked={autoRefreshActivity}
                    onChange={(e) => setAutoRefreshActivity(e.target.checked)}
                  />
                  <span>每 5 秒自动轮询</span>
                </label>
                {autoRefreshActivity && (
                  <span className="rv-ops-live-pill">
                    <span className="rv-ops-live-dot" />
                    <span>实时轮询中</span>
                  </span>
                )}
              </div>
              {activity && (
                <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                  最近采样：{new Date(activity.capturedAt).toLocaleTimeString()}
                </span>
              )}
            </div>

            {activityError && (
              <div className="rv-ops-banner rv-ops-banner-err">{activityError}</div>
            )}

            {activity && (
              <>
                <div className="rv-ops-metrics-grid">
                  {activity.engineMetrics.map((m) => (
                    <div key={m.key} className="rv-ops-metric-tile">
                      <span className="rv-muted">{m.label}</span>
                      <strong className="mono">{m.value}</strong>
                    </div>
                  ))}
                  <div className="rv-ops-metric-tile is-accent">
                    <span className="rv-muted">活跃查询流</span>
                    <strong className="mono">{activity.localQueryTasks.length}</strong>
                  </div>
                  <div className="rv-ops-metric-tile">
                    <span className="rv-muted">传输 / 备份任务</span>
                    <strong className="mono">{activity.localTransferTasks.length}</strong>
                  </div>
                  <div
                    className={`rv-ops-metric-tile ${activity.localTransactions.length > 0 ? 'is-warn' : ''}`}
                  >
                    <span className="rv-muted">未提交显式事务</span>
                    <strong className="mono">{activity.localTransactions.length}</strong>
                  </div>
                </div>

                {activity.notes.map((n, i) => (
                  <div key={i} className="rv-ops-banner rv-ops-banner-info">
                    {n}
                  </div>
                ))}

                <section className="rv-ops-card">
                  <div className="rv-ops-card-head">
                    <h3>本地运行中任务与显式事务</h3>
                    <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                      共{' '}
                      {activity.localQueryTasks.length +
                        activity.localTransferTasks.length +
                        activity.localTransactions.length}{' '}
                      项
                    </span>
                  </div>
                  {activity.localQueryTasks.length === 0 &&
                  activity.localTransferTasks.length === 0 &&
                  activity.localTransactions.length === 0 ? (
                    <div className="rv-ops-empty">
                      <IconActivity size={20} />
                      <span>当前连接没有正在运行的查询流、传输任务或未提交显式事务</span>
                    </div>
                  ) : (
                    <div className="rv-ops-table-wrap">
                      <table className="rv-ops-table mono">
                        <thead>
                          <tr>
                            <th>类型</th>
                            <th>标识 / Owner</th>
                            <th>详情</th>
                            <th>状态</th>
                            <th>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activity.localQueryTasks.map((t) => (
                            <tr key={t.taskId}>
                              <td>流式查询</td>
                              <td>{t.taskId}</td>
                              <td>
                                已读 {t.rowsRead} 行 · owner={t.ownerId}
                              </td>
                              <td>{t.cancelRequested ? '取消中' : '运行中'}</td>
                              <td>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  onClick={() =>
                                    void handleCancelActivityTarget('localQueryTask', t.taskId)
                                  }
                                >
                                  取消查询
                                </button>
                              </td>
                            </tr>
                          ))}
                          {activity.localTransferTasks.map((t) => (
                            <tr key={t.taskId}>
                              <td>{t.kind}</td>
                              <td>{t.taskId}</td>
                              <td>启动于 {new Date(t.startedAt).toLocaleTimeString()}</td>
                              <td>{t.cancelRequested ? '取消中' : '运行中'}</td>
                              <td>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  onClick={() =>
                                    void handleCancelActivityTarget('localTransferTask', t.taskId)
                                  }
                                >
                                  中断任务
                                </button>
                              </td>
                            </tr>
                          ))}
                          {activity.localTransactions.map((tx) => (
                            <tr key={`${tx.connId}-${tx.ownerId}`}>
                              <td>显式事务</td>
                              <td>{tx.ownerId}</td>
                              <td>
                                已执行 {tx.statementCount} 句 · Savepoints: {tx.savepoints.length}
                              </td>
                              <td>进行中</td>
                              <td>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  onClick={() =>
                                    void handleCancelActivityTarget('localTransaction', tx.ownerId)
                                  }
                                >
                                  强制回滚
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>

                {activity.engine !== 'sqlite' && (
                  <section className="rv-ops-card">
                    <div className="rv-ops-card-head">
                      <h3>数据库服务端活动会话与锁等待</h3>
                      <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                        {activity.engine === 'postgres'
                          ? 'pg_stat_activity'
                          : 'information_schema.processlist'}
                      </span>
                    </div>
                    {activity.serverSessions.length === 0 ? (
                      <div className="rv-ops-empty">
                        <IconDatabase size={20} />
                        <span>当前无其他服务端活动会话</span>
                      </div>
                    ) : (
                      <div className="rv-ops-table-wrap">
                        <table className="rv-ops-table mono">
                          <thead>
                            <tr>
                              <th>PID</th>
                              <th>用户 / 库</th>
                              <th>状态 / 等待</th>
                              <th>阻塞源</th>
                              <th>耗时</th>
                              <th>脱敏 SQL</th>
                              <th>操作</th>
                            </tr>
                          </thead>
                          <tbody>
                            {activity.serverSessions.map((s) => (
                              <tr key={s.sessionId} className={s.isLongRunning ? 'is-warn-row' : ''}>
                                <td>{s.sessionId}</td>
                                <td>
                                  {s.user}
                                  {s.database ? ` / ${s.database}` : ''}
                                </td>
                                <td>
                                  {s.state}
                                  {s.waitEvent ? ` (${s.waitEvent})` : ''}
                                </td>
                                <td>
                                  {s.blockingPids.length > 0 ? s.blockingPids.join(', ') : '—'}
                                </td>
                                <td>{s.durationSecs != null ? `${s.durationSecs}s` : '—'}</td>
                                <td
                                  className="rv-truncate"
                                  style={{ maxWidth: 320 }}
                                  title={s.queryRedacted}
                                >
                                  {s.queryRedacted || '—'}
                                </td>
                                <td>
                                  {s.cancellable ? (
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-danger"
                                      onClick={() =>
                                        void handleCancelActivityTarget(
                                          'serverSession',
                                          s.sessionId,
                                        )
                                      }
                                    >
                                      Kill Query
                                    </button>
                                  ) : (
                                    <span className="rv-muted">—</span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                )}
              </>
            )}
          </div>
        )}

      </div>
      )}
    </div>
  );
};
