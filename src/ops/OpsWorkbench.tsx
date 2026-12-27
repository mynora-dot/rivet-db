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
  IconCopy,
  IconDatabase,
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
  IconTable,
  IconTransfer,
  IconTrash,
  IconUnlock,
} from '../components/Icons';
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

function makeBackupFilename(connName: string): string {
  const safe = connName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return `backups/${safe}-${stamp}.sql`;
}

const PII_CLASS_OPTIONS: Array<{ value: PiiClassDto; label: string; desc: string }> = [
  { value: 'email', label: 'Email · 邮箱脱敏', desc: '保留首字符与域名' },
  { value: 'phone', label: 'Phone · 手机号脱敏', desc: '隐藏中间号段' },
  { value: 'identity', label: 'Identity · 证件号脱敏', desc: '仅保留首尾位' },
  { value: 'token', label: 'Token · 令牌遮蔽', desc: '替换为 [MASKED_SECRET]' },
  { value: 'secret', label: 'Secret · 密钥遮蔽', desc: '替换为 [MASKED_SECRET]' },
  { value: 'structuredJson', label: 'JSON · 递归脱敏', desc: '深度脱敏 JSON 敏感键' },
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
  const hasValidCapability = Boolean(
    capability && !capability.revoked && capability.expiresAtMs > Date.now(),
  );

  // ==========================================================================
  // 1. Backup & Restore state
  // ==========================================================================
  const availableTables = useMemo(
    () => (schemaSnapshot?.tables ?? []).map((t) => t.name),
    [schemaSnapshot],
  );
  const [selectedTables, setSelectedTables] = useState<string[]>([]);
  const [backupFileName, setBackupFileName] = useState<string>(() =>
    makeBackupFilename(conn.name),
  );
  const [includeSchema, setIncludeSchema] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [dropIfExists, setDropIfExists] = useState(false);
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
  const [auditExportFormat, setAuditExportFormat] = useState<'json' | 'csv'>('json');
  const [auditExportVerifyAead, setAuditExportVerifyAead] = useState(true);
  const [auditExportIncludePreviews, setAuditExportIncludePreviews] = useState(true);
  const [auditExporting, setAuditExporting] = useState(false);
  const [auditExportResult, setAuditExportResult] = useState<AuditExportResultDto | null>(null);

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
      const res = await executeDataSync({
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
      const msg = formatIpcError(err);
      setSyncError(msg);
      toast.error(`数据同步失败并已回滚: ${msg}`);
    } finally {
      setSyncRunning(false);
    }
  };

  // Reset per-connection state when switching connections
  useEffect(() => {
    setBackupFileName(makeBackupFilename(conn.name));
    setSelectedTables([]);
    setRestoreHandle(null);
    setRestoreFileName('');
    setRestorePreview(null);
    setRestoreResult(null);
    setRestoreError(null);
    setRestoreConfirmInput('');
  }, [conn.id, conn.name]);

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
      const res = await startLogicalBackup({
        connId: conn.id,
        generation,
        ownerId,
        destinationHandle: destHandle,
        tables: selectedTables,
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

  const handleCancelBackupOrRestore = async () => {
    try {
      const ok = await cancelTransferTask();
      toast.info(ok ? '已发送取消信号到 Rust 后端' : '当前无运行中的备份/恢复任务');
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
      const content = await file.text();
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
      const res = await executeLogicalRestore({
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
      const msg = formatIpcError(err);
      setRestoreError(msg);
      toast.error(`恢复失败并已回滚: ${msg}`);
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

  const toggleTableSelection = (tbl: string) => {
    setSelectedTables((prev) =>
      prev.includes(tbl) ? prev.filter((x) => x !== tbl) : [...prev, tbl],
    );
  };

  const envTone =
    conn.environment === 'PROD' ? 'is-prod' : conn.environment === 'STAGING' ? 'is-staging' : 'is-dev';

  const backupSummaryText = useMemo(() => {
    if (!includeSchema && !includeData) return '请至少勾选一项导出内容（结构或数据）';
    const tablePart =
      selectedTables.length === 0
        ? `全部 ${availableTables.length} 张表`
        : `已选 ${selectedTables.length} / ${availableTables.length} 张表`;
    const parts = [
      includeSchema ? 'DDL' : null,
      includeData ? '数据' : null,
      dropIfExists ? 'DROP' : null,
    ].filter(Boolean);
    return `将备份 ${tablePart} · 含 ${parts.join(' + ')}`;
  }, [availableTables.length, dropIfExists, includeData, includeSchema, selectedTables.length]);

  const navItems: Array<{ key: OpsSubView; label: string; icon: React.ReactNode }> = [
    { key: 'backup', label: '备份与恢复', icon: <IconDatabase size={13} /> },
    { key: 'sync', label: '数据迁移与同步', icon: <IconTransfer size={13} /> },
    { key: 'activity', label: '活动监控', icon: <IconActivity size={13} /> },
    { key: 'audit', label: '审计日志', icon: <IconShield size={13} /> },
    { key: 'pii', label: '脱敏规则', icon: <IconEye size={13} /> },
  ];

  return (
    <div className="rv-ops-workbench">
      {/* Crisp Top Shell Header */}
      <header className="rv-ops-header">
        <div className="rv-ops-header-inner">
          <div className="rv-ops-brand">
            <span className="rv-ops-brand-icon">
              <IconShield size={16} />
            </span>
            <div className="rv-ops-brand-text">
              <div className="rv-ops-brand-row">
                <h2 className="rv-ops-title">运维与安全中心</h2>
                <span className={`rv-ops-env-pill mono ${envTone}`}>{conn.environment}</span>
              </div>
              <div className="rv-ops-subtitle mono">
                <span>{conn.name}</span>
                <span className="rv-ops-sep">·</span>
                <span>{conn.engine.toUpperCase()}</span>
                {conn.database && (
                  <>
                    <span className="rv-ops-sep">·</span>
                    <span>{conn.database}</span>
                  </>
                )}
                <span className="rv-ops-sep">·</span>
                <span className="rv-ops-cap-inline">
                  {conn.environment === 'PROD' ? (
                    hasValidCapability ? (
                      <>
                        <IconUnlock size={11} />
                        <span>临时写入已解锁</span>
                      </>
                    ) : (
                      <>
                        <IconLock size={11} />
                        <span>生产只读保护</span>
                      </>
                    )
                  ) : conn.readOnly ? (
                    <>
                      <IconLock size={11} />
                      <span>只读模式</span>
                    </>
                  ) : (
                    <>
                      <IconUnlock size={11} />
                      <span>可读写</span>
                    </>
                  )}
                </span>
              </div>
            </div>
          </div>

          <nav className="rv-ops-subtabs" role="tablist" aria-label="运维中心模块">
            {navItems.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={subView === item.key}
                className={`rv-ops-subtab ${subView === item.key ? 'is-active' : ''}`}
                onClick={() => setSubView(item.key)}
              >
                <span className="rv-ops-subtab-icon">{item.icon}</span>
                <span>{item.label}</span>
              </button>
            ))}
          </nav>
        </div>
      </header>

      <div className="rv-ops-content">
        {/* ==================================================================== */}
        {/* Sub-view 1: Logical Backup & Transactional Restore                   */}
        {/* ==================================================================== */}
        {subView === 'backup' && (
          <div className="rv-ops-stack">
            {/* Compact Overview KPI Strip */}
            <div className="rv-ops-kpi-row">
              <div className="rv-ops-kpi-card">
                <span className="rv-ops-kpi-label">当前目标</span>
                <strong className="rv-ops-kpi-val rv-truncate" title={conn.name}>
                  {conn.name}
                </strong>
                <span className="rv-ops-kpi-sub mono">
                  {conn.engine.toUpperCase()} · {conn.database || 'default'}
                </span>
              </div>
              <div className="rv-ops-kpi-card">
                <span className="rv-ops-kpi-label">备份范围</span>
                <strong className="rv-ops-kpi-val mono">
                  {selectedTables.length === 0
                    ? `全部 ${availableTables.length} 张表`
                    : `${selectedTables.length} / ${availableTables.length} 张表`}
                </strong>
                <span className="rv-ops-kpi-sub">
                  {includeSchema && includeData
                    ? '表结构 DDL + 数据 INSERT'
                    : includeSchema
                      ? '仅表结构 DDL'
                      : includeData
                        ? '仅表数据 INSERT'
                        : '未选择导出项'}
                </span>
              </div>
              <div className="rv-ops-kpi-card">
                <span className="rv-ops-kpi-label">隐私脱敏策略</span>
                <strong
                  className={`rv-ops-kpi-val ${maskMode === 'masked' ? 'is-ok' : 'is-warn'}`}
                >
                  {maskMode === 'masked' ? '安全脱敏' : '明文授权'}
                </strong>
                <span className="rv-ops-kpi-sub">
                  {maskMode === 'masked'
                    ? '自动屏蔽邮箱、手机、密钥等字段'
                    : hasValidCapability
                      ? '已持有临时明文导出授权'
                      : '需申请临时 WriteCapability'}
                </span>
              </div>
              <div className="rv-ops-kpi-card">
                <span className="rv-ops-kpi-label">写入与回滚保障</span>
                <strong className="rv-ops-kpi-val">原子级保护</strong>
                <span className="rv-ops-kpi-sub">临时文件落盘 · 单事务回滚 · 加密审计</span>
              </div>
            </div>

            <div className="rv-ops-grid-2 is-equal">
              {/* Left: Logical SQL Backup */}
              <section className="rv-ops-card">
                <div className="rv-ops-card-head">
                  <div className="rv-ops-card-title-wrap">
                    <span className="rv-ops-card-icon is-emerald">
                      <IconSave size={15} />
                    </span>
                    <div>
                      <h3>逻辑 SQL 备份</h3>
                      <p className="rv-ops-card-desc">
                        原子写入受控导出目录，中断或失败自动清理临时文件
                      </p>
                    </div>
                  </div>
                </div>

                <div className="rv-ops-form">
                  <div className="rv-ops-field">
                    <div className="rv-ops-field-head">
                      <label htmlFor="ops-backup-path">导出文件相对路径</label>
                      <button
                        type="button"
                        className="rv-ops-link-btn"
                        onClick={() => setBackupFileName(makeBackupFilename(conn.name))}
                        title="按当前时间重新生成文件名"
                      >
                        <IconRefresh size={11} />
                        <span>刷新时间戳</span>
                      </button>
                    </div>
                    <div className="rv-ops-input-group">
                      <span className="rv-ops-input-prefix mono">exports/</span>
                      <input
                        id="ops-backup-path"
                        type="text"
                        className="rv-ops-input-bare mono"
                        value={backupFileName}
                        onChange={(e) => setBackupFileName(e.target.value)}
                        placeholder="backups/db-snapshot.sql"
                      />
                    </div>
                  </div>

                  <div className="rv-ops-field">
                    <div className="rv-ops-field-head">
                      <span>导出内容</span>
                    </div>
                    <div className="rv-ops-toggle-grid">
                      <label className={`rv-ops-toggle-card ${includeSchema ? 'is-checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={includeSchema}
                          onChange={(e) => setIncludeSchema(e.target.checked)}
                        />
                        <div className="rv-ops-toggle-body">
                          <strong>表结构 DDL</strong>
                          <span>表、索引与触发器</span>
                        </div>
                      </label>
                      <label className={`rv-ops-toggle-card ${includeData ? 'is-checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={includeData}
                          onChange={(e) => setIncludeData(e.target.checked)}
                        />
                        <div className="rv-ops-toggle-body">
                          <strong>表数据 INSERT</strong>
                          <span>流式无损值序列化</span>
                        </div>
                      </label>
                      <label className={`rv-ops-toggle-card ${dropIfExists ? 'is-checked' : ''}`}>
                        <input
                          type="checkbox"
                          checked={dropIfExists}
                          onChange={(e) => setDropIfExists(e.target.checked)}
                        />
                        <div className="rv-ops-toggle-body">
                          <strong>重建前 DROP</strong>
                          <span>附加 DROP IF EXISTS</span>
                        </div>
                      </label>
                    </div>
                  </div>

                  <div className="rv-ops-field">
                    <div className="rv-ops-field-head">
                      <span>PII 脱敏策略</span>
                    </div>
                    <div className="rv-ops-radio-grid">
                      <button
                        type="button"
                        className={`rv-ops-radio-card ${maskMode === 'masked' ? 'is-selected' : ''}`}
                        onClick={() => setMaskMode('masked')}
                      >
                        <span className="rv-ops-radio-dot" />
                        <div className="rv-ops-radio-body">
                          <strong>安全脱敏备份（推荐）</strong>
                          <span>自动屏蔽敏感列，安全用于开发联调</span>
                        </div>
                      </button>
                      <button
                        type="button"
                        className={`rv-ops-radio-card ${maskMode === 'unmaskedAuthorized' ? 'is-selected is-warn' : ''}`}
                        onClick={() => setMaskMode('unmaskedAuthorized')}
                      >
                        <span className="rv-ops-radio-dot" />
                        <div className="rv-ops-radio-body">
                          <strong>明文完整备份</strong>
                          <span>保留原始字段值，需后端临时授权</span>
                        </div>
                      </button>
                    </div>
                  </div>

                  {maskMode === 'unmaskedAuthorized' && !hasValidCapability && (
                    <div className="rv-ops-banner rv-ops-banner-warn">
                      <div className="rv-ops-banner-inline">
                        <IconAlertTriangle size={14} />
                        <span>明文备份需要含 export_unmasked 权限的临时授权。</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={onRequestUnlockProd}
                      >
                        申请临时授权
                      </button>
                    </div>
                  )}

                  <div className="rv-ops-field">
                    <div className="rv-ops-field-head">
                      <span>
                        选择数据表{' '}
                        <em className="rv-ops-hint">
                          （留空默认备份全部 {availableTables.length} 张；已选{' '}
                          {selectedTables.length} 张）
                        </em>
                      </span>
                      {availableTables.length > 0 && (
                        <div className="rv-ops-inline-links">
                          <button
                            type="button"
                            className="rv-ops-link-btn"
                            onClick={() => setSelectedTables([...availableTables])}
                          >
                            全选
                          </button>
                          <button
                            type="button"
                            className="rv-ops-link-btn"
                            disabled={selectedTables.length === 0}
                            onClick={() => setSelectedTables([])}
                          >
                            清空
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="rv-ops-table-chips">
                      {availableTables.length === 0 ? (
                        <span className="rv-muted" style={{ fontSize: 12 }}>
                          当前连接暂无已加载的表元数据，请先在左侧连接并展开数据库。
                        </span>
                      ) : (
                        availableTables.map((tbl) => {
                          const active = selectedTables.includes(tbl);
                          return (
                            <button
                              key={tbl}
                              type="button"
                              className={`rv-ops-chip mono ${active ? 'is-selected' : ''}`}
                              onClick={() => toggleTableSelection(tbl)}
                            >
                              {active ? <IconCheck size={11} /> : <IconTable size={11} />}
                              <span>{tbl}</span>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>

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
                          className="rv-ops-link-btn mono"
                          onClick={() =>
                            void navigator.clipboard
                              ?.writeText(backupResult.auditId)
                              .then(() => toast.success('已复制审计 ID'))
                          }
                        >
                          <IconCopy size={11} />
                          <span>审计 {backupResult.auditId.slice(0, 8)}</span>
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
                </div>

                <div className="rv-ops-card-footer">
                  <span className="rv-ops-footer-summary">{backupSummaryText}</span>
                  <div className="rv-ops-actions">
                    {backupRunning && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => void handleCancelBackupOrRestore()}
                      >
                        取消备份
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={backupRunning || (!includeSchema && !includeData)}
                      onClick={() => void handleRunBackup()}
                    >
                      <IconPlay size={12} />
                      <span>{backupRunning ? '正在流式备份...' : '开始原子备份'}</span>
                    </button>
                  </div>
                </div>
              </section>

              {/* Right: Safe Transactional Restore */}
              <section className="rv-ops-card">
                <div className="rv-ops-card-head">
                  <div className="rv-ops-card-title-wrap">
                    <span className="rv-ops-card-icon is-blue">
                      <IconRotateCcw size={15} />
                    </span>
                    <div>
                      <h3>安全事务恢复</h3>
                      <p className="rv-ops-card-desc">
                        导入前经 SQL Guard 解析与风险预检，单事务失败自动回滚
                      </p>
                    </div>
                  </div>
                </div>

                <div className="rv-ops-form" style={{ flex: 1 }}>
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
                      className={`rv-ops-dropzone ${restoreDragOver ? 'is-drag-over' : ''} ${restoreStaging ? 'is-loading' : ''}`}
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
                      <span className="rv-ops-dropzone-icon">
                        <IconFolderOpen size={20} />
                      </span>
                      <strong>
                        {restoreStaging
                          ? '正在暂存并通过 SQL Guard 预检...'
                          : '点击选择或拖拽 SQL 备份文件到此处'}
                      </strong>
                      <span className="rv-ops-dropzone-sub">
                        支持 .sql / .txt · 文件仅暂存于受控沙箱，不暴露本地原始路径
                      </span>
                    </div>
                  ) : (
                    <div className="rv-ops-file-bar">
                      <div className="rv-ops-file-bar-main">
                        <span className="rv-ops-card-icon is-blue" style={{ width: 28, height: 28 }}>
                          <IconFileCode size={14} />
                        </span>
                        <div className="rv-ops-file-meta">
                          <strong className="mono rv-truncate" title={restoreFileName}>
                            {restoreFileName}
                          </strong>
                          <span className="rv-muted">
                            已通过语法解析 · {restorePreview.statementCount} 条可执行语句
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={restoreStaging || restoreRunning}
                        onClick={() => restoreFileInputRef.current?.click()}
                      >
                        重新选择
                      </button>
                    </div>
                  )}

                  {!restorePreview && !restoreError && (
                    <div className="rv-ops-steps">
                      <div className="rv-ops-step-item">
                        <span className="rv-ops-step-num mono">1</span>
                        <div>
                          <strong>沙箱暂存解析</strong>
                          <span>导入文件仅写入受控临时区，隔离本地文件系统路径</span>
                        </div>
                      </div>
                      <div className="rv-ops-step-item">
                        <span className="rv-ops-step-num mono">2</span>
                        <div>
                          <strong>SQL Guard 风险预检</strong>
                          <span>提前统计 DDL、DML 及破坏性语句并生成样本预览</span>
                        </div>
                      </div>
                      <div className="rv-ops-step-item">
                        <span className="rv-ops-step-num mono">3</span>
                        <div>
                          <strong>单事务原子回滚</strong>
                          <span>全部语句在单一事务中提交，异常即回滚并留存审计记录</span>
                        </div>
                      </div>
                    </div>
                  )}

                  {restorePreview && (
                    <div className="rv-ops-preview-box">
                      <div className="rv-ops-mini-stats">
                        <div className="rv-ops-mini-stat">
                          <span>总语句</span>
                          <strong className="mono">{restorePreview.statementCount}</strong>
                        </div>
                        <div className="rv-ops-mini-stat">
                          <span>DDL</span>
                          <strong className="mono">{restorePreview.ddlCount}</strong>
                        </div>
                        <div className="rv-ops-mini-stat">
                          <span>DML</span>
                          <strong className="mono">{restorePreview.dmlCount}</strong>
                        </div>
                        <div
                          className={`rv-ops-mini-stat ${restorePreview.dangerousCount > 0 ? 'is-danger' : ''}`}
                        >
                          <span>破坏性语句</span>
                          <strong className="mono">{restorePreview.dangerousCount}</strong>
                        </div>
                      </div>

                      {restorePreview.targetTables.length > 0 && (
                        <div className="rv-ops-inline-tags">
                          <span className="rv-muted" style={{ fontSize: 11 }}>
                            涉及表：
                          </span>
                          {restorePreview.targetTables.map((t) => (
                            <span key={t} className="rv-ops-pill mono">
                              {t}
                            </span>
                          ))}
                        </div>
                      )}

                      {restorePreview.warnings.length > 0 && (
                        <div className="rv-ops-banner rv-ops-banner-warn" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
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
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={onRequestUnlockProd}
                          >
                            解锁 PROD
                          </button>
                        </div>
                      )}

                      {restorePreview.requiresConfirmation && (
                        <div className="rv-ops-field">
                          <label htmlFor="ops-restore-confirm">
                            脚本包含破坏性语句，请输入目标连接 ID{' '}
                            <code className="rv-ops-inline-code mono">
                              {restorePreview.confirmationTarget}
                            </code>{' '}
                            确认执行
                          </label>
                          <input
                            id="ops-restore-confirm"
                            type="text"
                            className="rv-input mono"
                            value={restoreConfirmInput}
                            onChange={(e) => setRestoreConfirmInput(e.target.value)}
                            placeholder={restorePreview.confirmationTarget}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {restoreError && (
                    <div className="rv-ops-banner rv-ops-banner-err">{restoreError}</div>
                  )}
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

                <div className="rv-ops-card-footer">
                  <span className="rv-ops-footer-summary">
                    {restorePreview
                      ? !restoreGate.allowed && restoreGate.reason
                        ? restoreGate.reason
                        : `准备就绪 · 将在单事务内执行 ${restorePreview.statementCount} 条语句`
                      : '请先选择 .sql 备份文件完成预检'}
                  </span>
                  <div className="rv-ops-actions">
                    {restoreRunning && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => void handleCancelBackupOrRestore()}
                      >
                        取消并回滚
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!restorePreview || restoreRunning || !restoreGate.allowed}
                      title={restoreGate.reason}
                      onClick={() => void handleExecuteRestore()}
                    >
                      <IconRotateCcw size={12} />
                      <span>{restoreRunning ? '事务恢复中...' : '原子执行恢复'}</span>
                    </button>
                  </div>
                </div>
              </section>
            </div>
          </div>
        )}

        {/* ==================================================================== */}
        {/* Sub-view 2: Cross-Table / Cross-Connection Data Diff & Sync          */}
        {/* ==================================================================== */}
        {subView === 'sync' && (
          <div className="rv-ops-stack">
            <section className="rv-ops-card">
              <div className="rv-ops-card-head">
                <div className="rv-ops-card-title-wrap">
                  <span className="rv-ops-card-icon is-indigo">
                    <IconTransfer size={15} />
                  </span>
                  <div>
                    <h3>跨表 / 跨连接数据迁移与同步</h3>
                    <p className="rv-ops-card-desc">
                      基于无损值信封逐行比对差异，支持可视化列映射、脱敏迁移与单事务原子同步
                    </p>
                  </div>
                </div>
              </div>

              {/* Source -> Target Endpoint Flow */}
              <div className="rv-ops-flow-row">
                <div className="rv-ops-endpoint-box">
                  <span className="rv-ops-endpoint-tag">源端 SOURCE</span>
                  <div className="rv-ops-form">
                    <label className="rv-ops-field">
                      <span>源连接</span>
                      <select
                        className="rv-input"
                        value={syncSourceConnId}
                        onChange={(e) => {
                          setSyncSourceConnId(e.target.value);
                          setSyncPreview(null);
                        }}
                      >
                        {connChoices.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} ({c.engine.toUpperCase()} · {c.environment})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="rv-ops-field">
                      <span>源表</span>
                      <select
                        className="rv-input mono"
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
                    </label>
                  </div>
                </div>

                <div className="rv-ops-flow-arrow" aria-hidden="true">
                  <span>→</span>
                </div>

                <div className="rv-ops-endpoint-box">
                  <span className="rv-ops-endpoint-tag is-target">目标端 TARGET</span>
                  <div className="rv-ops-form">
                    <label className="rv-ops-field">
                      <span>目标连接</span>
                      <select
                        className="rv-input"
                        value={syncTargetConnId}
                        onChange={(e) => {
                          setSyncTargetConnId(e.target.value);
                          setSyncPreview(null);
                        }}
                      >
                        {connChoices.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} ({c.engine.toUpperCase()} · {c.environment})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="rv-ops-field">
                      <span>目标表</span>
                      <select
                        className="rv-input mono"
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
                    </label>
                  </div>
                </div>
              </div>

              {/* Sync Strategy Cards */}
              <div className="rv-ops-field">
                <div className="rv-ops-field-head">
                  <span>同步策略</span>
                </div>
                <div className="rv-ops-radio-grid is-cols-3">
                  {SYNC_MODE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`rv-ops-radio-card ${
                        syncMode === opt.value ? (opt.danger ? 'is-selected is-warn' : 'is-selected') : ''
                      }`}
                      onClick={() => setSyncMode(opt.value)}
                    >
                      <span className="rv-ops-radio-dot" />
                      <div className="rv-ops-radio-body">
                        <strong>{opt.title}</strong>
                        <span>{opt.desc}</span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="rv-ops-grid-2">
                <label className="rv-ops-field">
                  <span>比对键列（逗号分隔；留空自动使用目标表主键）</span>
                  <input
                    type="text"
                    className="rv-input mono"
                    value={syncKeyColsInput}
                    onChange={(e) => setSyncKeyColsInput(e.target.value)}
                    placeholder="例如 id 或 tenant_id, order_id"
                  />
                </label>

                <label className="rv-ops-field">
                  <span>PII 脱敏策略</span>
                  <select
                    className="rv-input"
                    value={syncMaskMode}
                    onChange={(e) =>
                      setSyncMaskMode(e.target.value as 'masked' | 'unmaskedAuthorized')
                    }
                  >
                    <option value="masked">Masked（脱敏迁移 · 推荐用于 PROD → DEV）</option>
                    <option value="unmaskedAuthorized">
                      UnmaskedAuthorized（明文同步 · PROD 源需授权）
                    </option>
                  </select>
                </label>
              </div>

              {/* Visual Column Mapping Editor */}
              {syncSourceTableMeta && syncTargetTableMeta && (
                <div className="rv-ops-preview-box">
                  <div className="rv-ops-card-head">
                    <span style={{ fontSize: 12, fontWeight: 600 }}>
                      字段映射（已启用 {validatedSyncMappings.mappings.length} /{' '}
                      {syncMappingRows.length} 列）
                    </span>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={handleAutoMatchMappings}
                      >
                        自动同名匹配
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={handleAddMappingRow}
                      >
                        <IconPlus size={11} />
                        <span>添加映射</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setSyncMappingRows([]);
                          setSyncPreview(null);
                        }}
                      >
                        清空
                      </button>
                    </div>
                  </div>
                  {syncMappingRows.length === 0 ? (
                    <div className="rv-muted" style={{ fontSize: 12, padding: '6px 0' }}>
                      源表与目标表无同名列或已清空，请点击「添加映射」手动指定字段对应关系。
                    </div>
                  ) : (
                    <div className="rv-ops-table-wrap" style={{ maxHeight: 210 }}>
                      <table className="rv-ops-table mono">
                        <thead>
                          <tr>
                            <th style={{ width: 44 }}>启用</th>
                            <th>源列（{syncSourceTable}）</th>
                            <th style={{ width: 28, textAlign: 'center' }}>→</th>
                            <th>目标列（{syncTargetTable}）</th>
                            <th style={{ width: 56 }}>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {syncMappingRows.map((row) => (
                            <tr key={row.id}>
                              <td>
                                <input
                                  type="checkbox"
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
                              <td>
                                <select
                                  className="rv-input mono"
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
                              <td style={{ textAlign: 'center', color: 'var(--text-muted)' }}>→</td>
                              <td>
                                <select
                                  className="rv-input mono"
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
                              <td>
                                <button
                                  type="button"
                                  className="rv-icon-btn-xs"
                                  title="移除映射"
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
                    </div>
                  )}
                  {validatedSyncMappings.error && (
                    <div className="rv-ops-banner rv-ops-banner-warn">
                      <span>{validatedSyncMappings.error}</span>
                    </div>
                  )}
                </div>
              )}

              <label className="rv-check-inline">
                <input
                  type="checkbox"
                  checked={syncTruncateFirst}
                  onChange={(e) => setSyncTruncateFirst(e.target.checked)}
                />
                <span>先清空目标表再全量写入（破坏性操作，执行前需确认目标表名）</span>
              </label>

              {syncError && <div className="rv-ops-banner rv-ops-banner-err">{syncError}</div>}

              <div className="rv-ops-card-footer">
                <span className="rv-ops-footer-summary">
                  步骤 1：先运行只读差异比对，确认变更明细后再执行写入
                </span>
                <div className="rv-ops-actions">
                  {syncRunning && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => void handleCancelBackupOrRestore()}
                    >
                      取消并回滚
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={syncPreviewing || syncRunning || !syncSourceTable || !syncTargetTable}
                    onClick={() => void handlePreviewDataDiff()}
                  >
                    <IconPlay size={12} />
                    <span>{syncPreviewing ? '正在比对...' : '运行数据比对'}</span>
                  </button>
                </div>
              </div>
            </section>

            {syncPreview && (
              <section className="rv-ops-card">
                <div className="rv-ops-card-head">
                  <h3>
                    比对结果摘要（{syncPreview.sourceEngine.toUpperCase()} →{' '}
                    {syncPreview.targetEngine.toUpperCase()}）
                  </h3>
                  <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                    键列: {syncPreview.keyColumns.join(', ')} · 映射列:{' '}
                    {syncPreview.mappedColumns.length}
                  </span>
                </div>

                <div className="rv-ops-metrics-grid">
                  <div className="rv-ops-metric-tile is-ok">
                    <span className="rv-muted">待新增 (INSERT)</span>
                    <strong className="mono">{syncPreview.insertCount}</strong>
                  </div>
                  <div className="rv-ops-metric-tile is-accent">
                    <span className="rv-muted">待更新 (UPDATE)</span>
                    <strong className="mono">{syncPreview.updateCount}</strong>
                  </div>
                  <div className="rv-ops-metric-tile is-danger">
                    <span className="rv-muted">目标多余 (DELETE)</span>
                    <strong className="mono">{syncPreview.deleteCount}</strong>
                  </div>
                  <div className="rv-ops-metric-tile">
                    <span className="rv-muted">完全一致</span>
                    <strong className="mono">{syncPreview.unchangedCount}</strong>
                  </div>
                </div>

                {syncPreview.crossEnvMaskingRecommended && (
                  <div className="rv-ops-banner rv-ops-banner-info">
                    检测到跨环境同步（PROD → 非 PROD）：默认保持安全脱敏模式以保护生产隐私数据。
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
                        const targetConn = connChoices.find((c) => c.id === syncTargetConnId);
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
                  <div className="rv-ops-field">
                    <label htmlFor="ops-sync-confirm">
                      当前同步包含删除或清空目标表操作，请输入目标表名{' '}
                      <code className="rv-ops-inline-code mono">
                        {syncPreview.confirmationTarget}
                      </code>{' '}
                      确认
                    </label>
                    <input
                      id="ops-sync-confirm"
                      type="text"
                      className="rv-input mono"
                      value={syncConfirmInput}
                      onChange={(e) => setSyncConfirmInput(e.target.value)}
                      placeholder={syncPreview.confirmationTarget}
                    />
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

                {syncPreview.samples.length > 0 && (
                  <div className="rv-ops-table-wrap" style={{ maxHeight: 280 }}>
                    <table className="rv-ops-table mono">
                      <thead>
                        <tr>
                          <th>差异</th>
                          <th>主键</th>
                          <th>差异列</th>
                          <th>源行摘要（已脱敏）</th>
                          <th>目标行摘要（已脱敏）</th>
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
                            <td className="rv-truncate" style={{ maxWidth: 260 }}>
                              {s.sourceValues
                                ? s.sourceValues.map(shortEnvelopeText).join(' | ')
                                : '—'}
                            </td>
                            <td className="rv-truncate" style={{ maxWidth: 260 }}>
                              {s.targetValues
                                ? s.targetValues.map(shortEnvelopeText).join(' | ')
                                : '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <div className="rv-ops-card-footer">
                  <span className="rv-ops-footer-summary">
                    {!syncGate.allowed && syncGate.reason
                      ? syncGate.reason
                      : '步骤 2：确认无误后在单事务内原子写入目标表'}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={syncRunning || !syncGate.allowed}
                    title={syncGate.reason}
                    onClick={() => void handleExecuteDataSync()}
                  >
                    <IconTransfer size={12} />
                    <span>{syncRunning ? '正在原子同步...' : '执行数据同步'}</span>
                  </button>
                </div>
              </section>
            )}
          </div>
        )}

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

        {/* ==================================================================== */}
        {/* Sub-view 4: AEAD Audit Log Viewer                                    */}
        {/* ==================================================================== */}
        {subView === 'audit' && (
          <div className="rv-ops-stack">
            <div className="rv-ops-toolbar-card is-column">
              <div className="rv-ops-toolbar" style={{ width: '100%' }}>
                <select
                  className="rv-input"
                  style={{ width: 126 }}
                  value={auditConnScope}
                  onChange={(e) => setAuditConnScope(e.target.value as 'current' | 'all')}
                >
                  <option value="current">仅当前连接</option>
                  <option value="all">全部连接</option>
                </select>
                <select
                  className="rv-input"
                  style={{ width: 126 }}
                  value={auditActionFilter}
                  onChange={(e) => setAuditActionFilter(e.target.value)}
                >
                  <option value="">全部动作</option>
                  <option value="query">SQL 写/会话</option>
                  <option value="grid_commit">网格提交</option>
                  <option value="ddl">DDL 迁移</option>
                  <option value="import">导入/恢复</option>
                  <option value="export">导出/备份</option>
                  <option value="unlock">PROD 解锁</option>
                </select>
                <select
                  className="rv-input"
                  style={{ width: 114 }}
                  value={auditStatusFilter}
                  onChange={(e) => setAuditStatusFilter(e.target.value)}
                >
                  <option value="">全部状态</option>
                  <option value="committed">已提交</option>
                  <option value="failed">失败/回滚</option>
                  <option value="pending">进行中</option>
                </select>
                <div className="rv-ops-search-input">
                  <IconSearch size={13} />
                  <input
                    type="text"
                    className="rv-ops-input-bare"
                    value={auditSearch}
                    onChange={(e) => setAuditSearch(e.target.value)}
                    placeholder="搜索目标对象 / 元数据 / 审计 ID..."
                  />
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={auditLoading}
                  onClick={() => void loadAudit()}
                >
                  <IconRefresh size={12} />
                  <span>{auditLoading ? '查询中...' : '刷新'}</span>
                </button>
              </div>

              <div className="rv-ops-export-strip">
                <div className="rv-ops-toolbar">
                  <span className="rv-muted" style={{ fontSize: 12, fontWeight: 500 }}>
                    合规报告导出
                  </span>
                  <select
                    className="rv-input mono"
                    style={{ width: 84, height: 27 }}
                    value={auditExportFormat}
                    onChange={(e) => setAuditExportFormat(e.target.value as 'json' | 'csv')}
                  >
                    <option value="json">JSON</option>
                    <option value="csv">CSV</option>
                  </select>
                  <label className="rv-check-inline">
                    <input
                      type="checkbox"
                      checked={auditExportVerifyAead}
                      onChange={(e) => setAuditExportVerifyAead(e.target.checked)}
                    />
                    <span>逐条 AEAD 防篡改验签</span>
                  </label>
                  <label className="rv-check-inline">
                    <input
                      type="checkbox"
                      checked={auditExportIncludePreviews}
                      onChange={(e) => setAuditExportIncludePreviews(e.target.checked)}
                    />
                    <span>附带脱敏前后快照</span>
                  </label>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={auditExporting}
                  onClick={() => void handleExportAuditReport()}
                >
                  {auditExporting ? '正在验签并导出...' : '导出合规报告'}
                </button>
              </div>
            </div>

            {auditExportResult && (
              <div
                className={`rv-ops-banner mono ${
                  auditExportResult.tamperedCount > 0 ? 'rv-ops-banner-warn' : 'rv-ops-banner-ok'
                }`}
              >
                <div>
                  <strong>审计合规报告已导出</strong> · {auditExportResult.format.toUpperCase()} ·{' '}
                  {auditExportResult.recordsExported} 条 · 验签通过{' '}
                  {auditExportResult.verifiedCount} / 异常 {auditExportResult.tamperedCount} ·{' '}
                  {(auditExportResult.bytesWritten / 1024).toFixed(1)} KiB
                </div>
                <div className="rv-truncate" title={auditExportResult.destinationPath}>
                  文件：{auditExportResult.destinationPath}
                </div>
              </div>
            )}

            {auditError && <div className="rv-ops-banner rv-ops-banner-err">{auditError}</div>}

            <div className="rv-ops-audit-split">
              <div className="rv-ops-card">
                <div className="rv-ops-card-head">
                  <h3>
                    加密审计记录（{auditPage?.records.length ?? 0} / {auditPage?.totalCount ?? 0}）
                  </h3>
                  {auditPage && (
                    <span className="rv-muted mono" style={{ fontSize: 11 }}>
                      KeyRef: {auditPage.keyRef}
                    </span>
                  )}
                </div>
                {!auditPage || auditPage.records.length === 0 ? (
                  <div className="rv-ops-empty">
                    <IconShield size={20} />
                    <span>暂无匹配的审计记录</span>
                  </div>
                ) : (
                  <div className="rv-ops-table-wrap" style={{ maxHeight: 460 }}>
                    <table className="rv-ops-table mono">
                      <thead>
                        <tr>
                          <th>时间</th>
                          <th>动作</th>
                          <th>状态</th>
                          <th>目标对象</th>
                          <th>快照</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditPage.records.map((rec) => {
                          const active = selectedAuditDetail?.record.id === rec.id;
                          return (
                            <tr
                              key={rec.id}
                              className={`is-clickable ${active ? 'is-selected-row' : ''}`}
                              onClick={() => void handleInspectAudit(rec.id)}
                            >
                              <td>{new Date(rec.createdAt).toLocaleString()}</td>
                              <td>{formatAuditActionLabel(rec.action)}</td>
                              <td>
                                <span
                                  className={`rv-status-pill rv-status-${
                                    rec.status === 'committed'
                                      ? 'completed'
                                      : rec.status === 'failed'
                                        ? 'failed'
                                        : 'blocked'
                                  }`}
                                >
                                  {formatAuditStatusLabel(rec.status)}
                                </span>
                              </td>
                              <td className="rv-truncate" style={{ maxWidth: 180 }}>
                                {rec.targetObject ?? '—'}
                              </td>
                              <td>
                                {rec.hasBeforePayload ? 'B' : '-'} /{' '}
                                {rec.hasAfterPayload ? 'A' : '-'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="rv-ops-card">
                <div className="rv-ops-card-head">
                  <h3>AEAD 完整性验签与详情</h3>
                </div>
                {auditDetailLoading ? (
                  <div className="rv-ops-empty">
                    <IconShield size={20} />
                    <span>正在校验 ChaCha20-Poly1305 标签...</span>
                  </div>
                ) : !selectedAuditDetail ? (
                  <div className="rv-ops-empty">
                    <IconShield size={20} />
                    <span>点击左侧任意审计记录，执行防篡改验签并查看脱敏快照</span>
                  </div>
                ) : (
                  <div className="rv-ops-form mono" style={{ fontSize: 12 }}>
                    <div
                      className={`rv-ops-banner ${
                        selectedAuditDetail.integrityVerified
                          ? 'rv-ops-banner-ok'
                          : 'rv-ops-banner-err'
                      }`}
                    >
                      <div className="rv-ops-banner-inline">
                        {selectedAuditDetail.integrityVerified ? (
                          <IconCheck size={14} />
                        ) : (
                          <IconAlertTriangle size={14} />
                        )}
                        <span>
                          {selectedAuditDetail.integrityVerified
                            ? 'ChaCha20-Poly1305 AEAD 与 KeyRef AAD 验签通过'
                            : `AEAD 验签失败：${selectedAuditDetail.verificationError ?? '密文或 AAD 异常'}`}
                        </span>
                      </div>
                    </div>
                    <div className="rv-ops-kv-grid">
                      <span>审计 ID</span>
                      <span className="rv-truncate" title={selectedAuditDetail.record.id}>
                        {selectedAuditDetail.record.id}
                      </span>
                      <span>来源连接</span>
                      <span>
                        {selectedAuditDetail.record.connId ?? '(non-relational)'} · Gen #
                        {selectedAuditDetail.record.generation}
                      </span>
                      <span>Owner Hash</span>
                      <span className="rv-truncate">{selectedAuditDetail.record.ownerIdHash}</span>
                      <span>Request Hash</span>
                      <span className="rv-truncate">{selectedAuditDetail.record.requestHash}</span>
                    </div>
                    <div className="rv-ops-field">
                      <span>Metadata</span>
                      <pre className="rv-ops-sql-sample">
                        {selectedAuditDetail.record.metadataJson}
                      </pre>
                    </div>
                    {selectedAuditDetail.beforePreview && (
                      <div className="rv-ops-field">
                        <span>Before Payload（脱敏预览）</span>
                        <pre className="rv-ops-sql-sample">
                          {selectedAuditDetail.beforePreview}
                        </pre>
                      </div>
                    )}
                    {selectedAuditDetail.afterPreview && (
                      <div className="rv-ops-field">
                        <span>After Payload（脱敏预览）</span>
                        <pre className="rv-ops-sql-sample">
                          {selectedAuditDetail.afterPreview}
                        </pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ==================================================================== */}
        {/* Sub-view 5: Custom PII Masking Rules                                 */}
        {/* ==================================================================== */}
        {subView === 'pii' && (
          <div className="rv-ops-grid-2 is-equal">
            <section className="rv-ops-card">
              <div className="rv-ops-card-head">
                <div className="rv-ops-card-title-wrap">
                  <span className="rv-ops-card-icon is-amber">
                    <IconEye size={15} />
                  </span>
                  <div>
                    <h3>新增 / 更新 PII 脱敏规则</h3>
                    <p className="rv-ops-card-desc">
                      保存后实时同步至后端脱敏引擎，覆盖表格、查询、导出与备份
                    </p>
                  </div>
                </div>
              </div>

              <form
                className="rv-ops-form"
                style={{ flex: 1 }}
                onSubmit={(e) => void handleSavePiiRule(e)}
              >
                <div className="rv-ops-field">
                  <div className="rv-ops-field-head">
                    <span>生效范围</span>
                  </div>
                  <div className="rv-ops-radio-grid">
                    <button
                      type="button"
                      className={`rv-ops-radio-card ${!newRuleScopeGlobal ? 'is-selected' : ''}`}
                      onClick={() => setNewRuleScopeGlobal(false)}
                    >
                      <span className="rv-ops-radio-dot" />
                      <div className="rv-ops-radio-body">
                        <strong>仅当前连接</strong>
                        <span className="mono rv-truncate">{conn.name}</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      className={`rv-ops-radio-card ${newRuleScopeGlobal ? 'is-selected' : ''}`}
                      onClick={() => setNewRuleScopeGlobal(true)}
                    >
                      <span className="rv-ops-radio-dot" />
                      <div className="rv-ops-radio-body">
                        <strong>全局生效</strong>
                        <span>作用于所有已注册连接</span>
                      </div>
                    </button>
                  </div>
                </div>

                <div className="rv-ops-grid-2">
                  <label className="rv-ops-field">
                    <span>表名（输入 * 匹配全部表）</span>
                    <input
                      type="text"
                      className="rv-input mono"
                      list="ops-pii-tables-list"
                      value={newRuleTable}
                      onChange={(e) => setNewRuleTable(e.target.value)}
                      placeholder="例如 users 或 *"
                    />
                    <datalist id="ops-pii-tables-list">
                      <option value="*" />
                      {availableTables.map((t) => (
                        <option key={t} value={t} />
                      ))}
                    </datalist>
                  </label>

                  <label className="rv-ops-field">
                    <span>列名</span>
                    <input
                      type="text"
                      className="rv-input mono"
                      value={newRuleColumn}
                      onChange={(e) => setNewRuleColumn(e.target.value)}
                      placeholder="例如 phone / api_key"
                    />
                  </label>
                </div>

                <label className="rv-ops-field">
                  <span>脱敏类别</span>
                  <select
                    className="rv-input"
                    value={newRuleClass}
                    onChange={(e) => setNewRuleClass(e.target.value as PiiClassDto)}
                  >
                    {PII_CLASS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} — {opt.desc}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="rv-ops-banner rv-ops-banner-info">
                  自定义规则与内置 Secret / Token 启发式检测协同生效；内置高敏密钥保护始终优先，不允许被降级绕过。
                </div>

                <div className="rv-ops-card-footer">
                  <span className="rv-ops-footer-summary">规则写入后立即生效，无需重启连接</span>
                  <button type="submit" className="btn btn-primary" disabled={piiSaving}>
                    <IconCheck size={12} />
                    <span>{piiSaving ? '保存中...' : '保存并立即生效'}</span>
                  </button>
                </div>
              </form>
            </section>

            <section className="rv-ops-card">
              <div className="rv-ops-card-head">
                <div className="rv-ops-card-title-wrap">
                  <span className="rv-ops-card-icon is-emerald">
                    <IconShield size={15} />
                  </span>
                  <div>
                    <h3>已生效的自定义规则（{piiRules.length}）</h3>
                    <p className="rv-ops-card-desc">
                      可按需启停或移除列级脱敏策略
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={piiLoading}
                  onClick={() => void loadPiiRules()}
                >
                  <IconRefresh size={12} />
                  <span>刷新</span>
                </button>
              </div>
              {piiError && <div className="rv-ops-banner rv-ops-banner-err">{piiError}</div>}
              {piiRules.length === 0 ? (
                <div className="rv-ops-empty" style={{ flex: 1 }}>
                  <IconShield size={22} />
                  <strong>尚未配置自定义列级规则</strong>
                  <span>
                    内置 Email / Phone / Identity / Token / Secret / JSON 启发式脱敏仍默认开启
                  </span>
                </div>
              ) : (
                <div className="rv-ops-table-wrap">
                  <table className="rv-ops-table mono">
                    <thead>
                      <tr>
                        <th>范围</th>
                        <th>表.列</th>
                        <th>类别</th>
                        <th style={{ width: 64 }}>启用</th>
                        <th style={{ width: 56 }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {piiRules.map((rule) => (
                        <tr key={rule.id}>
                          <td>
                            <span className="rv-ops-pill">
                              {rule.connectionId ? '当前连接' : '全局'}
                            </span>
                          </td>
                          <td>
                            {rule.tableName}.{rule.columnName}
                          </td>
                          <td>{rule.piiClass}</td>
                          <td>
                            <input
                              type="checkbox"
                              checked={rule.enabled}
                              onChange={() => void handleTogglePiiRule(rule)}
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="rv-icon-btn-xs"
                              title="删除规则"
                              onClick={() => void handleDeletePiiRule(rule.id)}
                            >
                              <IconTrash size={12} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
};
