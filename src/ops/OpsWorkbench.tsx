import React, { useCallback, useEffect, useMemo, useState } from 'react';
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

const PII_CLASS_OPTIONS: Array<{ value: PiiClassDto; label: string }> = [
  { value: 'email', label: 'Email（邮箱脱敏）' },
  { value: 'phone', label: 'Phone（手机号脱敏）' },
  { value: 'identity', label: 'Identity（证件号脱敏）' },
  { value: 'token', label: 'Token（[MASKED_SECRET]）' },
  { value: 'secret', label: 'Secret（[MASKED_SECRET]）' },
  { value: 'structuredJson', label: 'StructuredJson（递归 JSON 脱敏）' },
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
  const [backupFileName, setBackupFileName] = useState<string>(() => {
    const safe = conn.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    return `backups/${safe}-${stamp}.sql`;
  });
  const [includeSchema, setIncludeSchema] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [dropIfExists, setDropIfExists] = useState(false);
  const [maskMode, setMaskMode] = useState<'masked' | 'unmaskedAuthorized'>('masked');
  const [backupRunning, setBackupRunning] = useState(false);
  const [backupResult, setBackupResult] = useState<BackupResultDto | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);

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
    () => (schemasByConnId?.[syncSourceConnId] ?? (syncSourceConnId === conn.id ? schemaSnapshot : null))?.tables ?? [],
    [conn.id, schemaSnapshot, schemasByConnId, syncSourceConnId],
  );
  const syncTargetTables = useMemo(
    () => (schemasByConnId?.[syncTargetConnId] ?? (syncTargetConnId === conn.id ? schemaSnapshot : null))?.tables ?? [],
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

  // Auto-populate visual column mappings whenever source/target table metadata changes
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

  const syncSourceCap = capabilityByConnId?.[syncSourceConnId] ?? (syncSourceConnId === conn.id ? capability : undefined);
  const syncTargetCap = capabilityByConnId?.[syncTargetConnId] ?? (syncTargetConnId === conn.id ? capability : undefined);
  const hasSyncSourceCap = Boolean(syncSourceCap && !syncSourceCap.revoked && syncSourceCap.expiresAtMs > Date.now());
  const hasSyncTargetCap = Boolean(syncTargetCap && !syncTargetCap.revoked && syncTargetCap.expiresAtMs > Date.now());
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

  // Reset per-connection filename when switching connections
  useEffect(() => {
    const safe = conn.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    setBackupFileName(`backups/${safe}-${stamp}.sql`);
    setSelectedTables([]);
    setRestoreHandle(null);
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

  const handlePickRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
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
      e.target.value = '';
    }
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
      const scopeTag = auditConnScope === 'current' ? conn.id.replace(/[^a-zA-Z0-9_-]/g, '_') : 'all';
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
      toast.success('已保存自定义 PII 脱敏规则并实时同步至 Rust MaskingPolicy');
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

  return (
    <div className="rv-ops-workbench">
      {/* Header & sub-navigation */}
      <div className="rv-ops-header">
        <div className="rv-ops-title-group">
          <strong>运维与安全中心 (P1 Ops)</strong>
          <span className="rv-badge mono">{conn.name}</span>
          <span className="rv-badge mono">{conn.engine.toUpperCase()}</span>
          <span className={`rv-badge mono ${conn.environment === 'PROD' ? 'rv-badge-prod' : ''}`}>
            {conn.environment} · Gen #{generation}
          </span>
        </div>
        <div className="rv-ops-subtabs" role="tablist">
          {(
            [
              ['backup', '备份与恢复'],
              ['sync', '数据迁移与同步'],
              ['activity', '活动监控与任务'],
              ['audit', 'AEAD 审计日志'],
              ['pii', 'PII 脱敏规则'],
            ] as Array<[OpsSubView, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={subView === key}
              className={`rv-ops-subtab ${subView === key ? 'is-active' : ''}`}
              onClick={() => setSubView(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* ==================================================================== */}
      {/* Sub-view 1: Logical Backup & Transactional Restore                   */}
      {/* ==================================================================== */}
      {subView === 'backup' && (
        <div className="rv-ops-grid-2">
          <section className="rv-ops-card">
            <div className="rv-ops-card-head">
              <h3>逻辑 SQL 备份（原子写入 + 脱敏保护）</h3>
              <span className="rv-muted mono">ScopedFS · AtomicTempFile</span>
            </div>

            <div className="rv-ops-form">
              <label className="rv-field">
                <span>备份相对路径（受控 exports/ 目录内）</span>
                <input
                  type="text"
                  className="rv-input mono"
                  value={backupFileName}
                  onChange={(e) => setBackupFileName(e.target.value)}
                  placeholder="backups/db-snapshot.sql"
                />
              </label>

              <div className="rv-ops-check-row">
                <label className="rv-check-inline">
                  <input
                    type="checkbox"
                    checked={includeSchema}
                    onChange={(e) => setIncludeSchema(e.target.checked)}
                  />
                  <span>包含结构 DDL（表/索引/触发器）</span>
                </label>
                <label className="rv-check-inline">
                  <input
                    type="checkbox"
                    checked={includeData}
                    onChange={(e) => setIncludeData(e.target.checked)}
                  />
                  <span>包含数据 INSERT</span>
                </label>
                <label className="rv-check-inline">
                  <input
                    type="checkbox"
                    checked={dropIfExists}
                    onChange={(e) => setDropIfExists(e.target.checked)}
                  />
                  <span>添加 DROP TABLE IF EXISTS</span>
                </label>
              </div>

              <label className="rv-field">
                <span>PII 脱敏策略（Rust MaskingPolicy 强制执行）</span>
                <select
                  className="rv-input"
                  value={maskMode}
                  onChange={(e) =>
                    setMaskMode(e.target.value as 'masked' | 'unmaskedAuthorized')
                  }
                >
                  <option value="masked">Masked（默认安全脱敏备份）</option>
                  <option value="unmaskedAuthorized">
                    UnmaskedAuthorized（明文备份 · 需 WriteCapability 授权）
                  </option>
                </select>
              </label>

              {maskMode === 'unmaskedAuthorized' && !hasValidCapability && (
                <div className="rv-ops-banner rv-ops-banner-warn">
                  <span>明文备份需要后端签发含 export_unmasked 权限的临时 WriteCapability。</span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={onRequestUnlockProd}
                  >
                    申请临时授权
                  </button>
                </div>
              )}

              <div className="rv-field">
                <span>
                  选择表（留空 = 备份全部 {availableTables.length} 张表；已选{' '}
                  {selectedTables.length} 张）
                </span>
                <div className="rv-ops-table-chips">
                  {availableTables.length === 0 ? (
                    <span className="rv-muted">当前连接暂无已加载的表元数据</span>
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
                          {tbl}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="rv-ops-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={backupRunning || (!includeSchema && !includeData)}
                  onClick={() => void handleRunBackup()}
                >
                  {backupRunning ? '正在流式备份...' : '开始原子备份'}
                </button>
                {backupRunning && (
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={() => void handleCancelBackupOrRestore()}
                  >
                    取消备份
                  </button>
                )}
              </div>

              {backupError && <div className="rv-ops-banner rv-ops-banner-err">{backupError}</div>}
              {backupResult && (
                <div className="rv-ops-banner rv-ops-banner-ok mono">
                  <div>
                    <strong>{backupResult.cancelled ? '已取消' : '备份成功'}</strong> ·{' '}
                    {backupResult.tablesBackedUp} 表 · {backupResult.rowsWritten} 行 ·{' '}
                    {(backupResult.bytesWritten / 1024).toFixed(1)} KiB
                  </div>
                  {backupResult.destinationPath && (
                    <div className="rv-truncate" title={backupResult.destinationPath}>
                      文件：{backupResult.destinationPath}
                    </div>
                  )}
                  <div>AEAD 审计 ID：{backupResult.auditId}</div>
                </div>
              )}
            </div>
          </section>

          <section className="rv-ops-card">
            <div className="rv-ops-card-head">
              <h3>安全事务恢复（SQL Guard 预检 + 原子回滚）</h3>
              <span className="rv-muted mono">ImportSource · Single Tx</span>
            </div>

            <div className="rv-ops-form">
              <label className="rv-field">
                <span>选择 SQL 备份文件（仅上传暂存至受控沙箱，不暴露原始路径）</span>
                <input
                  type="file"
                  accept=".sql,.txt"
                  className="rv-input"
                  disabled={restoreStaging || restoreRunning}
                  onChange={(e) => void handlePickRestoreFile(e)}
                />
              </label>

              {restoreStaging && <div className="rv-muted">正在暂存并通过 Rust SQL Guard 预检...</div>}

              {restorePreview && (
                <div className="rv-ops-preview-box">
                  <div className="rv-ops-stat-row mono">
                    <span>文件：{restoreFileName}</span>
                    <span>总语句：{restorePreview.statementCount}</span>
                    <span>DDL：{restorePreview.ddlCount}</span>
                    <span>DML：{restorePreview.dmlCount}</span>
                    <span className={restorePreview.dangerousCount > 0 ? 'warn' : ''}>
                      破坏性语句：{restorePreview.dangerousCount}
                    </span>
                  </div>
                  {restorePreview.targetTables.length > 0 && (
                    <div className="rv-muted mono" style={{ fontSize: 11 }}>
                      涉及表：{restorePreview.targetTables.join(', ')}
                    </div>
                  )}
                  {restorePreview.warnings.length > 0 && (
                    <ul className="rv-ddl-recovery-list">
                      {restorePreview.warnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  )}
                  {restorePreview.sampleStatements.length > 0 && (
                    <pre className="rv-ops-sql-sample mono">
                      {restorePreview.sampleStatements.join(';\n') + ';'}
                    </pre>
                  )}

                  {restorePreview.requiresWriteCapability && !hasValidCapability && (
                    <div className="rv-ops-banner rv-ops-banner-warn">
                      <span>目标连接当前为只读/PROD 模式，执行恢复前必须先解锁临时 WriteCapability。</span>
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
                    <label className="rv-field">
                      <span>
                        脚本包含破坏性语句，请输入目标连接 ID{' '}
                        <code className="mono">{restorePreview.confirmationTarget}</code> 以确认恢复
                      </span>
                      <input
                        type="text"
                        className="rv-input mono"
                        value={restoreConfirmInput}
                        onChange={(e) => setRestoreConfirmInput(e.target.value)}
                        placeholder={restorePreview.confirmationTarget}
                      />
                    </label>
                  )}

                  <div className="rv-ops-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={restoreRunning || !restoreGate.allowed}
                      title={restoreGate.reason}
                      onClick={() => void handleExecuteRestore()}
                    >
                      {restoreRunning ? '事务恢复中...' : '原子执行恢复'}
                    </button>
                    {restoreRunning && (
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => void handleCancelBackupOrRestore()}
                      >
                        取消并回滚
                      </button>
                    )}
                    {!restoreGate.allowed && restoreGate.reason && (
                      <span className="rv-muted" style={{ fontSize: 12 }}>
                        {restoreGate.reason}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {restoreError && <div className="rv-ops-banner rv-ops-banner-err">{restoreError}</div>}
              {restoreResult && (
                <div className="rv-ops-banner rv-ops-banner-ok mono">
                  <div>{restoreResult.message}</div>
                  <div>AEAD 审计 ID：{restoreResult.auditId}</div>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* ==================================================================== */}
      {/* Sub-view 1.5: Cross-Table / Cross-Connection Data Diff & Sync        */}
      {/* ==================================================================== */}
      {subView === 'sync' && (
        <div className="rv-ops-stack">
          <section className="rv-ops-card">
            <div className="rv-ops-card-head">
              <h3>表到表 / 跨连接数据迁移与同步（无损 ValueEnvelopeV2 比对）</h3>
              <span className="rv-muted mono">Atomic Tx · MaskingPolicy · AEAD Audit</span>
            </div>

            <div className="rv-ops-grid-2">
              <div className="rv-ops-form">
                <label className="rv-field">
                  <span>源连接 (Source)</span>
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
                <label className="rv-field">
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

              <div className="rv-ops-form">
                <label className="rv-field">
                  <span>目标连接 (Target)</span>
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
                <label className="rv-field">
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

            <div className="rv-ops-grid-2">
              <label className="rv-field">
                <span>比对键列（逗号分隔；留空自动使用目标表主键）</span>
                <input
                  type="text"
                  className="rv-input mono"
                  value={syncKeyColsInput}
                  onChange={(e) => setSyncKeyColsInput(e.target.value)}
                  placeholder="例如 id 或 tenant_id, order_id"
                />
              </label>

              <label className="rv-field">
                <span>同步策略</span>
                <select
                  className="rv-input"
                  value={syncMode}
                  onChange={(e) => setSyncMode(e.target.value as DataSyncModeDto)}
                >
                  <option value="migrateAppend">MigrateAppend（仅追加缺失行，不覆盖已有行）</option>
                  <option value="upsertSync">UpsertSync（新增缺失行 + 更新变更行，不删除）</option>
                  <option value="fullMirror">FullMirror（全量镜像：新增 + 更新 + 删除目标多余行）</option>
                </select>
              </label>
            </div>

            {/* Visual Column Mapping Editor */}
            {syncSourceTableMeta && syncTargetTableMeta && (
              <div className="rv-ops-preview-box">
                <div className="rv-ops-card-head">
                  <span style={{ fontSize: 12, fontWeight: 600 }}>
                    可视化列映射（已启用 {validatedSyncMappings.mappings.length} / {syncMappingRows.length} 列）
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
                      + 添加映射列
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
                  <div className="rv-muted" style={{ fontSize: 12 }}>
                    源表与目标表无同名列或已清空，请点击「+ 添加映射列」手动指定字段映射。
                  </div>
                ) : (
                  <div style={{ maxHeight: 200, overflow: 'auto' }}>
                    <table className="rv-ops-table mono">
                      <thead>
                        <tr>
                          <th style={{ width: 42 }}>启用</th>
                          <th>源列（{syncSourceTable}）</th>
                          <th style={{ width: 28, textAlign: 'center' }}>→</th>
                          <th>目标列（{syncTargetTable}）</th>
                          <th style={{ width: 64 }}>操作</th>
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
                            <td style={{ textAlign: 'center' }}>→</td>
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
                                className="btn btn-sm btn-danger"
                                onClick={() => {
                                  setSyncMappingRows((prev) =>
                                    prev.filter((r) => r.id !== row.id),
                                  );
                                  setSyncPreview(null);
                                }}
                              >
                                移除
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

            <div className="rv-ops-check-row">
              <label className="rv-check-inline">
                <input
                  type="checkbox"
                  checked={syncTruncateFirst}
                  onChange={(e) => setSyncTruncateFirst(e.target.checked)}
                />
                <span>先清空目标表再全量写入（破坏性操作，需确认目标表名）</span>
              </label>
              <label className="rv-check-inline">
                <span>PII 策略：</span>
                <select
                  className="rv-input"
                  style={{ width: 240 }}
                  value={syncMaskMode}
                  onChange={(e) =>
                    setSyncMaskMode(e.target.value as 'masked' | 'unmaskedAuthorized')
                  }
                >
                  <option value="masked">Masked（脱敏迁移 · 推荐用于 PROD→DEV）</option>
                  <option value="unmaskedAuthorized">
                    UnmaskedAuthorized（明文同步 · PROD 源需授权）
                  </option>
                </select>
              </label>
            </div>

            <div className="rv-ops-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={syncPreviewing || syncRunning || !syncSourceTable || !syncTargetTable}
                onClick={() => void handlePreviewDataDiff()}
              >
                {syncPreviewing ? '正在无损比对...' : '1. 运行数据比对 (Data Diff)'}
              </button>
              {syncRunning && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => void handleCancelBackupOrRestore()}
                >
                  取消并回滚
                </button>
              )}
            </div>

            {syncError && <div className="rv-ops-banner rv-ops-banner-err">{syncError}</div>}
          </section>

          {syncPreview && (
            <section className="rv-ops-card">
              <div className="rv-ops-card-head">
                <h3>
                  比对结果摘要（{syncPreview.sourceEngine.toUpperCase()} →{' '}
                  {syncPreview.targetEngine.toUpperCase()}）
                </h3>
                <span className="rv-muted mono">
                  键列: {syncPreview.keyColumns.join(', ')} · 映射列: {syncPreview.mappedColumns.length}
                </span>
              </div>

              <div className="rv-ops-metrics-grid">
                <div className="rv-ops-metric-tile">
                  <span className="rv-muted">待新增 (INSERT)</span>
                  <strong className="mono">{syncPreview.insertCount}</strong>
                </div>
                <div className="rv-ops-metric-tile">
                  <span className="rv-muted">待更新 (UPDATE)</span>
                  <strong className="mono">{syncPreview.updateCount}</strong>
                </div>
                <div className="rv-ops-metric-tile">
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
                  检测到跨环境同步（PROD → 非 PROD）：默认保持 Masked 脱敏模式以保护生产隐私数据。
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
                <label className="rv-field">
                  <span>
                    当前同步包含删除或清空目标表操作，请输入目标表名{' '}
                    <code className="mono">{syncPreview.confirmationTarget}</code> 确认
                  </span>
                  <input
                    type="text"
                    className="rv-input mono"
                    value={syncConfirmInput}
                    onChange={(e) => setSyncConfirmInput(e.target.value)}
                    placeholder={syncPreview.confirmationTarget}
                  />
                </label>
              )}

              <div className="rv-ops-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={syncRunning || !syncGate.allowed}
                  title={syncGate.reason}
                  onClick={() => void handleExecuteDataSync()}
                >
                  {syncRunning ? '正在原子同步...' : '2. 原子执行数据同步'}
                </button>
                {!syncGate.allowed && syncGate.reason && (
                  <span className="rv-muted" style={{ fontSize: 12 }}>
                    {syncGate.reason}
                  </span>
                )}
              </div>

              {syncResult && (
                <div className="rv-ops-banner rv-ops-banner-ok mono">
                  <div>{syncResult.message}</div>
                  <div>AEAD 审计 ID：{syncResult.auditId}</div>
                </div>
              )}

              {syncPreview.samples.length > 0 && (
                <div style={{ overflow: 'auto', maxHeight: 280 }}>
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
            </section>
          )}
        </div>
      )}

      {/* ==================================================================== */}
      {/* Sub-view 2: Activity Monitor & Active Tasks                          */}
      {/* ==================================================================== */}
      {subView === 'activity' && (
        <div className="rv-ops-stack">
          <div className="rv-ops-toolbar">
            <button
              type="button"
              className="btn btn-sm"
              disabled={activityLoading}
              onClick={() => void loadActivity()}
            >
              {activityLoading ? '刷新中...' : '立即刷新'}
            </button>
            <label className="rv-check-inline">
              <input
                type="checkbox"
                checked={autoRefreshActivity}
                onChange={(e) => setAutoRefreshActivity(e.target.checked)}
              />
              <span>每 5 秒自动轮询</span>
            </label>
            {activity && (
              <span className="rv-muted mono" style={{ marginLeft: 'auto', fontSize: 11 }}>
                最近采样：{new Date(activity.capturedAt).toLocaleTimeString()}
              </span>
            )}
          </div>

          {activityError && <div className="rv-ops-banner rv-ops-banner-err">{activityError}</div>}

          {activity && (
            <>
              <div className="rv-ops-metrics-grid">
                {activity.engineMetrics.map((m) => (
                  <div key={m.key} className="rv-ops-metric-tile">
                    <span className="rv-muted">{m.label}</span>
                    <strong className="mono">{m.value}</strong>
                  </div>
                ))}
                <div className="rv-ops-metric-tile">
                  <span className="rv-muted">Rivet 活跃查询流</span>
                  <strong className="mono">{activity.localQueryTasks.length}</strong>
                </div>
                <div className="rv-ops-metric-tile">
                  <span className="rv-muted">活跃传输/备份任务</span>
                  <strong className="mono">{activity.localTransferTasks.length}</strong>
                </div>
                <div className="rv-ops-metric-tile">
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
                  <h3>Rivet 本地运行中任务与显式事务</h3>
                </div>
                {activity.localQueryTasks.length === 0 &&
                activity.localTransferTasks.length === 0 &&
                activity.localTransactions.length === 0 ? (
                  <div className="rv-muted" style={{ padding: '12px 0' }}>
                    当前连接没有正在运行的查询流、传输任务或未提交显式事务。
                  </div>
                ) : (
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
                          <td>已读 {t.rowsRead} 行 · owner={t.ownerId}</td>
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
                )}
              </section>

              {activity.engine !== 'sqlite' && (
                <section className="rv-ops-card">
                  <div className="rv-ops-card-head">
                    <h3>数据库服务端活动会话与锁等待</h3>
                    <span className="rv-muted mono">
                      {activity.engine === 'postgres'
                        ? 'pg_stat_activity · control_pool'
                        : 'information_schema.processlist · control_pool'}
                    </span>
                  </div>
                  {activity.serverSessions.length === 0 ? (
                    <div className="rv-muted" style={{ padding: '12px 0' }}>
                      当前无其他服务端活动会话。
                    </div>
                  ) : (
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
                            <td className="rv-truncate" style={{ maxWidth: 320 }} title={s.queryRedacted}>
                              {s.queryRedacted || '—'}
                            </td>
                            <td>
                              {s.cancellable ? (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger"
                                  onClick={() =>
                                    void handleCancelActivityTarget('serverSession', s.sessionId)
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
                  )}
                </section>
              )}
            </>
          )}
        </div>
      )}

      {/* ==================================================================== */}
      {/* Sub-view 3: AEAD Audit Log Viewer                                    */}
      {/* ==================================================================== */}
      {subView === 'audit' && (
        <div className="rv-ops-stack">
          <div className="rv-ops-toolbar">
            <select
              className="rv-input"
              style={{ width: 130 }}
              value={auditConnScope}
              onChange={(e) => setAuditConnScope(e.target.value as 'current' | 'all')}
            >
              <option value="current">仅当前连接</option>
              <option value="all">全部连接</option>
            </select>
            <select
              className="rv-input"
              style={{ width: 130 }}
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
              style={{ width: 120 }}
              value={auditStatusFilter}
              onChange={(e) => setAuditStatusFilter(e.target.value)}
            >
              <option value="">全部状态</option>
              <option value="committed">已提交</option>
              <option value="failed">失败/回滚</option>
              <option value="pending">进行中</option>
            </select>
            <input
              type="text"
              className="rv-input"
              style={{ flex: 1, minWidth: 160 }}
              value={auditSearch}
              onChange={(e) => setAuditSearch(e.target.value)}
              placeholder="搜索目标对象 / 元数据 / 审计 ID..."
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={auditLoading}
              onClick={() => void loadAudit()}
            >
              {auditLoading ? '查询中...' : '刷新'}
            </button>
          </div>

          <div className="rv-ops-toolbar" style={{ paddingTop: 2 }}>
            <span className="rv-muted" style={{ fontSize: 12 }}>
              合规报告导出：
            </span>
            <select
              className="rv-input mono"
              style={{ width: 96 }}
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
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={auditExporting}
              onClick={() => void handleExportAuditReport()}
            >
              {auditExporting ? '正在验签并导出...' : '导出合规报告'}
            </button>
          </div>

          {auditExportResult && (
            <div
              className={`rv-ops-banner mono ${auditExportResult.tamperedCount > 0 ? 'rv-ops-banner-warn' : 'rv-ops-banner-ok'}`}
            >
              <div>
                <strong>审计合规报告已原子导出</strong> · 格式{' '}
                {auditExportResult.format.toUpperCase()} · {auditExportResult.recordsExported} 条 ·
                AEAD 通过 {auditExportResult.verifiedCount} / 异常{' '}
                {auditExportResult.tamperedCount} ·{' '}
                {(auditExportResult.bytesWritten / 1024).toFixed(1)} KiB
              </div>
              <div className="rv-truncate" title={auditExportResult.destinationPath}>
                文件：{auditExportResult.destinationPath}
              </div>
            </div>
          )}

          {auditError && <div className="rv-ops-banner rv-ops-banner-err">{auditError}</div>}

          <div className="rv-ops-audit-split">
            <div className="rv-ops-card" style={{ overflow: 'auto' }}>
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
                <div className="rv-muted" style={{ padding: '16px 0' }}>
                  暂无匹配的审计记录。
                </div>
              ) : (
                <table className="rv-ops-table mono">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>动作</th>
                      <th>状态</th>
                      <th>目标对象</th>
                      <th>密文</th>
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
                            <span className={`rv-status-pill rv-status-${rec.status === 'committed' ? 'completed' : rec.status === 'failed' ? 'failed' : 'blocked'}`}>
                              {formatAuditStatusLabel(rec.status)}
                            </span>
                          </td>
                          <td className="rv-truncate" style={{ maxWidth: 180 }}>
                            {rec.targetObject ?? '—'}
                          </td>
                          <td>
                            {rec.hasBeforePayload ? 'B' : '-'} / {rec.hasAfterPayload ? 'A' : '-'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            <div className="rv-ops-card">
              <div className="rv-ops-card-head">
                <h3>AEAD 完整性验签与脱敏详情</h3>
              </div>
              {auditDetailLoading ? (
                <div className="rv-muted">正在使用 OS Keyring 主密钥校验 ChaCha20-Poly1305 标签...</div>
              ) : !selectedAuditDetail ? (
                <div className="rv-muted">点击左侧任意审计记录，实时执行 AEAD 防篡改验签并查看脱敏前后快照。</div>
              ) : (
                <div className="rv-ops-form mono" style={{ fontSize: 12 }}>
                  <div
                    className={`rv-ops-banner ${selectedAuditDetail.integrityVerified ? 'rv-ops-banner-ok' : 'rv-ops-banner-err'}`}
                  >
                    {selectedAuditDetail.integrityVerified
                      ? 'ChaCha20-Poly1305 AEAD 认证标签与 KeyRef AAD 验签通过（未被篡改）'
                      : `AEAD 验签失败：${selectedAuditDetail.verificationError ?? '密文或 AAD 异常'}`}
                  </div>
                  <div>ID: {selectedAuditDetail.record.id}</div>
                  <div>
                    连接: {selectedAuditDetail.record.connId ?? '(non-relational)'} · Gen #
                    {selectedAuditDetail.record.generation}
                  </div>
                  <div>Owner Hash: {selectedAuditDetail.record.ownerIdHash}</div>
                  <div>Request Hash: {selectedAuditDetail.record.requestHash}</div>
                  <div>Metadata:</div>
                  <pre className="rv-ops-sql-sample">{selectedAuditDetail.record.metadataJson}</pre>
                  {selectedAuditDetail.beforePreview && (
                    <>
                      <div>Before Payload（脱敏预览）：</div>
                      <pre className="rv-ops-sql-sample">{selectedAuditDetail.beforePreview}</pre>
                    </>
                  )}
                  {selectedAuditDetail.afterPreview && (
                    <>
                      <div>After Payload（脱敏预览）：</div>
                      <pre className="rv-ops-sql-sample">{selectedAuditDetail.afterPreview}</pre>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* Sub-view 4: Custom PII Masking Rules                                 */}
      {/* ==================================================================== */}
      {subView === 'pii' && (
        <div className="rv-ops-grid-2">
          <section className="rv-ops-card">
            <div className="rv-ops-card-head">
              <h3>新增 / 更新自定义 PII 脱敏规则</h3>
              <span className="rv-muted mono">实时同步至 Rust DefaultMaskingPolicy</span>
            </div>
            <form className="rv-ops-form" onSubmit={(e) => void handleSavePiiRule(e)}>
              <label className="rv-check-inline">
                <input
                  type="checkbox"
                  checked={newRuleScopeGlobal}
                  onChange={(e) => setNewRuleScopeGlobal(e.target.checked)}
                />
                <span>全局生效（勾选后作用于全部连接；取消仅作用于当前连接 {conn.name}）</span>
              </label>

              <label className="rv-field">
                <span>表名（输入 * 匹配全部表）</span>
                <input
                  type="text"
                  className="rv-input mono"
                  list="ops-pii-tables-list"
                  value={newRuleTable}
                  onChange={(e) => setNewRuleTable(e.target.value)}
                  placeholder="例如 orders 或 *"
                />
                <datalist id="ops-pii-tables-list">
                  <option value="*" />
                  {availableTables.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
              </label>

              <label className="rv-field">
                <span>列名</span>
                <input
                  type="text"
                  className="rv-input mono"
                  value={newRuleColumn}
                  onChange={(e) => setNewRuleColumn(e.target.value)}
                  placeholder="例如 coupon_code / contact_info"
                />
              </label>

              <label className="rv-field">
                <span>脱敏类别</span>
                <select
                  className="rv-input"
                  value={newRuleClass}
                  onChange={(e) => setNewRuleClass(e.target.value as PiiClassDto)}
                >
                  {PII_CLASS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="rv-ops-banner rv-ops-banner-info">
                自定义规则在 DataGrid、SQL 查询结果、FK Peek、导出与逻辑备份中统一生效；且内置
                Secret/Token 检测始终优先，不允许被降级绕过。
              </div>

              <div className="rv-ops-actions">
                <button type="submit" className="btn btn-primary" disabled={piiSaving}>
                  {piiSaving ? '保存中...' : '保存并立即生效'}
                </button>
              </div>
            </form>
          </section>

          <section className="rv-ops-card">
            <div className="rv-ops-card-head">
              <h3>已生效的自定义规则（{piiRules.length}）</h3>
              <button
                type="button"
                className="btn btn-sm"
                disabled={piiLoading}
                onClick={() => void loadPiiRules()}
              >
                刷新
              </button>
            </div>
            {piiError && <div className="rv-ops-banner rv-ops-banner-err">{piiError}</div>}
            {piiRules.length === 0 ? (
              <div className="rv-muted" style={{ padding: '14px 0' }}>
                尚未配置自定义列级规则（内置 Email/Phone/Token/Secret/Identity/JSON 启发式脱敏仍默认开启）。
              </div>
            ) : (
              <table className="rv-ops-table mono">
                <thead>
                  <tr>
                    <th>范围</th>
                    <th>表.列</th>
                    <th>类别</th>
                    <th>启用</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {piiRules.map((rule) => (
                    <tr key={rule.id}>
                      <td>{rule.connectionId ? '当前连接' : '全局'}</td>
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
                          className="btn btn-sm btn-danger"
                          onClick={() => void handleDeletePiiRule(rule.id)}
                        >
                          删除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
