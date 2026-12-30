import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  IconAlertTriangle,
  IconCheck,
  IconFileCode,
  IconFolderOpen,
  IconRefresh,
  IconSquare,
  IconTransfer,
  IconX,
} from '../components/Icons';
import { NvMiniTable } from '../components/NavicatIcons';
import { CustomSelect } from '../components/Select';
import {
  previewCsvFourState,
  type ConflictMode,
  type ExportFormat,
  type ExportMaskMode,
  type ImportCell,
  type ImportRowError,
} from './types';

const isTauriRuntime =
  typeof window !== 'undefined' &&
  '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>);

export interface TransferWizardProps {
  canImport: boolean;
  tableName: string;
  tableColumns: string[];
  importSourceHandle: string | null;
  exportDestHandle: string | null;
  isStaging: boolean;
  isRunning: boolean;
  progressText: string | null;
  errors: ImportRowError[];
  onSelectExportTarget: (format: ExportFormat) => void;
  onStageImportFile: (fileName: string, content: string) => void;
  onInvalidateImportHandle: () => void;
  onStartImport: (opts: {
    conflict: ConflictMode;
    literalNullAsSqlNull: boolean;
    nullTokens: string[];
    delimiter: number;
    batchSize: number;
    scopedHandle: string;
  }) => void;
  onStartExport: (opts: {
    format: ExportFormat;
    maskMode: ExportMaskMode;
    includeUtf8Bom: boolean;
    csvNullToken: string;
    scopedHandle: string;
  }) => void;
  onCancelTask: () => void;
  onClose: () => void;
}

const DELIMITER_OPTIONS: Array<{ value: string; code: number; label: string }> = [
  { value: '44', code: 44, label: '逗号 (,)' },
  { value: '59', code: 59, label: '分号 (;)' },
  { value: '9', code: 9, label: '制表符 (Tab)' },
  { value: '124', code: 124, label: '竖线 (|)' },
];

const BATCH_SIZE_OPTIONS = [
  { value: '100', label: '100 行' },
  { value: '500', label: '500 行' },
  { value: '1000', label: '1000 行' },
  { value: '2000', label: '2000 行' },
];

const CONFLICT_OPTIONS: Array<{ value: ConflictMode; label: string; hint: string }> = [
  { value: 'upsert', label: '添加或更新记录 (UPSERT)', hint: '主键匹配则仅更新显式列，否则新增' },
  { value: 'insert', label: '添加记录 (INSERT)', hint: '全部作为新记录追加，主键冲突报错' },
  { value: 'ignore', label: '跳过重复记录 (IGNORE)', hint: '保留目标表已有数据，跳过冲突行' },
];

const EXPORT_FORMATS: Array<{ id: ExportFormat; label: string }> = [
  { id: 'csv', label: 'CSV 文件 (*.csv)' },
  { id: 'json', label: 'JSON 文件 (*.json)' },
  { id: 'sql', label: 'SQL 脚本文件 (*.sql)' },
];

const CSV_NULL_TOKEN_OPTIONS = [
  { value: '\\N', label: '\\N' },
  { value: 'NULL', label: 'NULL' },
  { value: '', label: '留空 (空字符串)' },
];

function renderPreviewCell(cell: ImportCell | undefined): React.ReactNode {
  if (!cell || cell.state === 'missing') {
    return <span className="rv-transfer-cell-missing">—</span>;
  }
  if (cell.state === 'sqlNull') {
    return <span className="rv-transfer-cell-null mono">NULL</span>;
  }
  if (cell.state === 'emptyString') {
    return <span className="rv-transfer-cell-empty mono">&quot;&quot;</span>;
  }
  return (
    <span className="rv-truncate" title={cell.value}>
      {cell.value}
    </span>
  );
}

function formatBytesSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const TransferWizard: React.FC<TransferWizardProps> = ({
  canImport,
  tableName,
  tableColumns,
  importSourceHandle,
  exportDestHandle,
  isStaging,
  isRunning,
  progressText,
  errors,
  onSelectExportTarget,
  onStageImportFile,
  onInvalidateImportHandle,
  onStartImport,
  onStartExport,
  onCancelTask,
  onClose,
}) => {
  const [mode, setMode] = useState<'import' | 'export'>(canImport ? 'import' : 'export');
  const [step, setStep] = useState<number>(1);
  const maxStep = 4;

  // Import state
  const [importInputKind, setImportInputKind] = useState<'file' | 'paste'>('file');
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [selectedFileBytes, setSelectedFileBytes] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [delimiter, setDelimiter] = useState<number>(44);
  const [batchSize, setBatchSize] = useState<number>(500);
  const [conflict, setConflict] = useState<ConflictMode>('upsert');
  const [literalNullAsSqlNull, setLiteralNullAsSqlNull] = useState(false);
  const [sampleCsv, setSampleCsv] = useState('');
  const [stagedCsvSnapshot, setStagedCsvSnapshot] = useState<string | null>(null);

  // Export state
  const [exportFormat, setExportFormat] = useState<ExportFormat>('csv');
  const [maskMode, setMaskMode] = useState<ExportMaskMode>('masked');
  const [includeUtf8Bom, setIncludeUtf8Bom] = useState<boolean>(true);
  const [csvNullToken, setCsvNullToken] = useState<string>('\\N');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileReadSeqRef = useRef(0);
  const lastExportFmtRef = useRef<ExportFormat | null>(null);

  const switchMode = (nextMode: 'import' | 'export') => {
    if (isRunning || nextMode === mode) return;
    setMode(nextMode);
    setStep(1);
  };

  // Auto-allocate export destination handle when entering export step >= 2 or changing format
  useEffect(() => {
    if (mode !== 'export' || step < 2 || !isTauriRuntime) return;
    if (!exportDestHandle || lastExportFmtRef.current !== exportFormat) {
      lastExportFmtRef.current = exportFormat;
      onSelectExportTarget(exportFormat);
    }
  }, [exportDestHandle, exportFormat, mode, onSelectExportTarget, step]);

  const preview = useMemo(
    () =>
      previewCsvFourState(sampleCsv, tableColumns, {
        literalNullAsSqlNull,
        nullTokens: ['\\N'],
        delimiter,
      }),
    [delimiter, literalNullAsSqlNull, sampleCsv, tableColumns],
  );

  // P0-C / R4-02 invariant: preview text MUST match exact staged CSV bytes AND staging MUST be complete!
  const isImportStale =
    Boolean(sampleCsv.trim()) && (stagedCsvSnapshot === null || sampleCsv !== stagedCsvSnapshot);
  const isSourceReady =
    !isStaging && Boolean(importSourceHandle) && !isImportStale && !preview.parseError;
  const canStartImport = !isRunning && isSourceReady;
  const canStartExport = !isRunning && Boolean(exportDestHandle);

  const handleSampleChange = (nextText: string) => {
    fileReadSeqRef.current += 1;
    setSampleCsv(nextText);
    setSelectedFileBytes(new Blob([nextText]).size);
    if (stagedCsvSnapshot !== null || importSourceHandle !== null || isStaging) {
      setStagedCsvSnapshot(null);
      onInvalidateImportHandle();
    }
  };

  const handleStage = (fileName: string, content: string) => {
    onInvalidateImportHandle();
    setStagedCsvSnapshot(content);
    onStageImportFile(fileName, content);
  };

  const loadLocalCsvFile = (file: File) => {
    const readSeq = ++fileReadSeqRef.current;
    setSelectedFileName(file.name);
    setSelectedFileBytes(file.size);
    setStagedCsvSnapshot(null);
    onInvalidateImportHandle();
    void file.text().then((text) => {
      if (fileReadSeqRef.current !== readSeq) return;
      setSampleCsv(text);
      handleStage(file.name, text);
    });
  };

  const headerSet = useMemo(() => new Set(preview.headers), [preview.headers]);
  const tableColSet = useMemo(() => new Set(tableColumns), [tableColumns]);

  const matchedColumns = useMemo(
    () => tableColumns.filter((c) => headerSet.has(c)),
    [headerSet, tableColumns],
  );

  const unmatchedCsvHeaders = useMemo(
    () => preview.headers.filter((h) => !tableColSet.has(h)),
    [preview.headers, tableColSet],
  );

  const previewColumns = useMemo(() => {
    if (preview.headers.length > 0) {
      const ordered = [
        ...tableColumns.filter((c) => headerSet.has(c)),
        ...tableColumns.filter((c) => !headerSet.has(c)),
      ];
      return ordered.slice(0, 6);
    }
    return tableColumns.slice(0, 6);
  }, [headerSet, preview.headers.length, tableColumns]);

  const canGoNext = useMemo(() => {
    if (isRunning || step >= maxStep) return false;
    if (mode === 'import') {
      return isSourceReady;
    }
    if (step === 1) return true;
    return Boolean(exportDestHandle);
  }, [exportDestHandle, isRunning, isSourceReady, mode, step]);

  const canSkipToEnd = useMemo(() => {
    if (isRunning || step >= maxStep) return false;
    if (mode === 'import') return isSourceReady;
    return Boolean(exportDestHandle);
  }, [exportDestHandle, isRunning, isSourceReady, mode, step]);

  const stepHeading = useMemo(() => {
    if (mode === 'export') {
      switch (step) {
        case 1:
          return '向导可以让你指定导出数据的细节。你要使用哪一种导出格式？';
        case 2:
          return '你可以选择导出文件并查看目标路径。';
        case 3:
          return '你可以定义一些附加的选项。';
        default:
          return '我们已经收集了向导导出数据所需的所有信息。点击「开始」开始导出。';
      }
    }
    switch (step) {
      case 1:
        return '向导可以让你指定导入数据的细节。请选择要导入的 CSV 数据源。';
      case 2:
        return '你可以定义栏位分隔符并预览数据格式。';
      case 3:
        return '你可以检查目标栏位映射并选择导入模式。';
      default:
        return '我们已经收集了向导导入数据所需的所有信息。点击「开始」开始导入。';
    }
  }, [mode, step]);

  const activeDelimiter = DELIMITER_OPTIONS.find((d) => d.code === delimiter) ?? DELIMITER_OPTIONS[0]!;
  const activeConflict = CONFLICT_OPTIONS.find((c) => c.value === conflict) ?? CONFLICT_OPTIONS[0]!;

  return (
    <div className="rv-modal-backdrop is-centered" onClick={onClose}>
      <div
        className="rv-modal rv-nv-classic-wizard"
        role="dialog"
        aria-modal="true"
        aria-label={`${mode === 'import' ? '导入向导' : '导出向导'} · ${tableName}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Clean Native Window Titlebar */}
        <div className="rv-nv-cwiz-titlebar">
          <div className="rv-nv-cwiz-title-left">
            <IconTransfer size={14} className="rv-nv-cwiz-icon" />
            <span>{mode === 'import' ? '导入向导' : '导出向导'}</span>
            <span className="rv-nv-cwiz-table mono">{tableName}</span>
          </div>
          <div className="rv-nv-cwiz-title-right">
            <div className="rv-segmented is-uniform-xs" role="tablist" aria-label="向导切换">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'import'}
                className={`rv-seg-btn ${mode === 'import' ? 'is-active' : ''}`}
                disabled={!canImport || isRunning}
                title={canImport ? '导入向导' : 'CSV 导入仅支持 SQLite 连接'}
                onClick={() => switchMode('import')}
              >
                导入
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'export'}
                className={`rv-seg-btn ${mode === 'export' ? 'is-active' : ''}`}
                disabled={isRunning}
                onClick={() => switchMode('export')}
              >
                导出
              </button>
            </div>
            <button
              type="button"
              className="rv-icon-btn-xs"
              onClick={onClose}
              aria-label="关闭"
            >
              <IconX size={14} />
            </button>
          </div>
        </div>

        {/* Clean Navicat White Wizard Page (No Sidebar, Iconic Blue Heading) */}
        <div className="rv-nv-cwiz-body">
          <h2 className="rv-nv-cwiz-heading">{stepHeading}</h2>

          {/* ================= EXPORT STEPS (1:1 Authentic Navicat) ================= */}
          {mode === 'export' && step === 1 && (
            <div className="rv-nv-cwiz-pane">
              <div className="rv-nv-cwiz-label">导出格式:</div>
              <div className="rv-nv-cwiz-radios" role="radiogroup" aria-label="导出格式">
                {EXPORT_FORMATS.map((fmt) => (
                  <label key={fmt.id} className="rv-nv-cwiz-radio">
                    <input
                      type="radio"
                      name="nv-export-format"
                      checked={exportFormat === fmt.id}
                      onChange={() => setExportFormat(fmt.id)}
                    />
                    <span>{fmt.label}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {mode === 'export' && step === 2 && (
            <div className="rv-nv-cwiz-pane is-stretch">
              <div className="rv-nv-cwiz-listbox">
                <table className="rv-nv-cwiz-list-table">
                  <colgroup>
                    <col style={{ width: 34 }} />
                    <col style={{ width: '34%' }} />
                    <col />
                  </colgroup>
                  <thead>
                    <tr>
                      <th />
                      <th>源</th>
                      <th>导出到</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td style={{ textAlign: 'center' }}>
                        <input type="checkbox" checked readOnly aria-label={`导出 ${tableName}`} />
                      </td>
                      <td>
                        <span className="rv-nv-cwiz-src-cell mono">
                          <NvMiniTable size={14} />
                          <span className="rv-truncate" title={tableName}>
                            {tableName}
                          </span>
                        </span>
                      </td>
                      <td className="mono rv-truncate" title={exportDestHandle ?? undefined}>
                        {exportDestHandle ?? '尚未分配输出文件…'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div className="rv-nv-cwiz-list-actions">
                <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                  已选 1 个对象 · {tableColumns.length} 个栏位 · {exportFormat.toUpperCase()}
                </span>
                <button
                  type="button"
                  className="btn rv-nv-cwiz-action-btn"
                  disabled={isRunning}
                  onClick={() => onSelectExportTarget(exportFormat)}
                >
                  <IconRefresh size={12} />
                  <span>{exportDestHandle ? '重新分配文件' : '分配导出文件'}</span>
                </button>
              </div>
            </div>
          )}

          {mode === 'export' && step === 3 && (
            <div className="rv-nv-cwiz-pane rv-nv-cwiz-options">
              <div className="rv-nv-cwiz-sec-title">安全策略</div>
              <div className="rv-nv-cwiz-form-row">
                <span className="rv-nv-cwiz-form-label">敏感字段脱敏:</span>
                <CustomSelect
                  size="sm"
                  className="rv-nv-cwiz-select"
                  menuMinWidth={210}
                  ariaLabel="敏感字段脱敏"
                  value={maskMode}
                  options={[
                    { value: 'masked', label: '安全脱敏（推荐）' },
                    { value: 'unmaskedAuthorized', label: '保留原值（需临时授权）' },
                  ]}
                  onChange={(v) => setMaskMode(v as ExportMaskMode)}
                />
              </div>

              {exportFormat === 'csv' && (
                <>
                  <div className="rv-nv-cwiz-sec-title">文件格式</div>
                  <label className="rv-nv-cwiz-check">
                    <input
                      type="checkbox"
                      checked={includeUtf8Bom}
                      onChange={(e) => setIncludeUtf8Bom(e.target.checked)}
                    />
                    <span>包含 UTF-8 BOM（Excel 打开中文不乱码）</span>
                  </label>
                  <div className="rv-nv-cwiz-form-row">
                    <span className="rv-nv-cwiz-form-label">NULL 导出符号:</span>
                    <CustomSelect
                      size="sm"
                      className="rv-nv-cwiz-select mono"
                      menuMinWidth={180}
                      ariaLabel="NULL 导出符号"
                      value={csvNullToken}
                      options={CSV_NULL_TOKEN_OPTIONS}
                      onChange={(v) => setCsvNullToken(v)}
                    />
                  </div>
                </>
              )}

              {tableColumns.length > 0 && (
                <>
                  <div className="rv-nv-cwiz-sec-title">导出栏位 ({tableColumns.length})</div>
                  <div className="rv-nv-cwiz-cols-box mono">
                    {tableColumns.join(', ')}
                  </div>
                </>
              )}
            </div>
          )}

          {mode === 'export' && step === 4 && (
            <div className="rv-nv-cwiz-pane is-stretch">
              <div className="rv-nv-cwiz-summary-list">
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">源数据表:</span>
                  <span className="mono">{tableName}</span>
                </div>
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">导出格式:</span>
                  <span className="mono">{exportFormat.toUpperCase()}</span>
                </div>
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">脱敏策略:</span>
                  <span>{maskMode === 'masked' ? '安全脱敏' : '保留原值'}</span>
                </div>
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">目标文件:</span>
                  <span className="mono rv-truncate" title={exportDestHandle ?? undefined}>
                    {exportDestHandle ?? '未分配'}
                  </span>
                </div>
              </div>

              {isRunning && (
                <div className="rv-progress-track">
                  <div className="rv-progress-fill rv-progress-indeterminate" />
                </div>
              )}

              <div className="rv-nv-cwiz-logbox mono">
                {progressText ? (
                  <div>{progressText}</div>
                ) : (
                  <span className="rv-muted">就绪 — 等待点击「开始」执行导出。</span>
                )}
              </div>
            </div>
          )}

          {/* ================= IMPORT STEPS (1:1 Authentic Navicat) ================= */}
          {mode === 'import' && step === 1 && (
            <div className="rv-nv-cwiz-pane is-stretch">
              <div className="rv-nv-cwiz-src-bar">
                <div className="rv-nv-cwiz-radios-inline" role="radiogroup" aria-label="来源方式">
                  <label className="rv-nv-cwiz-radio">
                    <input
                      type="radio"
                      name="nv-import-kind"
                      checked={importInputKind === 'file'}
                      onChange={() => setImportInputKind('file')}
                    />
                    <span>本地 CSV 文件</span>
                  </label>
                  <label className="rv-nv-cwiz-radio">
                    <input
                      type="radio"
                      name="nv-import-kind"
                      checked={importInputKind === 'paste'}
                      onChange={() => setImportInputKind('paste')}
                    />
                    <span>粘贴 CSV 文本</span>
                  </label>
                </div>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,text/csv"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) loadLocalCsvFile(file);
                }}
              />

              {importInputKind === 'file' ? (
                <>
                  <div className="rv-nv-cwiz-form-row is-full">
                    <span className="rv-nv-cwiz-form-label">导入从:</span>
                    <div className="rv-nv-wiz-filebar" style={{ flex: 1 }}>
                      <div className="rv-nv-wiz-pathbox mono">
                        <IconFileCode size={13} />
                        <span className="rv-truncate">
                          {selectedFileName ?? '请选择 .csv 文件…'}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn rv-nv-ctrl-btn"
                        disabled={isRunning}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <IconFolderOpen size={12} />
                        <span>浏览…</span>
                      </button>
                    </div>
                  </div>

                  <div
                    role="button"
                    tabIndex={0}
                    className={`rv-nv-cwiz-dropzone ${dragOver ? 'is-drag-over' : ''} ${isSourceReady ? 'is-ready' : ''}`}
                    onClick={() => !isRunning && fileInputRef.current?.click()}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && !isRunning) {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (!isRunning) setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOver(false);
                      if (isRunning) return;
                      const file = e.dataTransfer.files?.[0];
                      if (file) loadLocalCsvFile(file);
                    }}
                  >
                    <span className="rv-nv-cwiz-drop-icon">
                      {isSourceReady ? <IconCheck size={16} /> : <IconFolderOpen size={16} />}
                    </span>
                    <div className="rv-nv-wiz-drop-body">
                      <strong>
                        {isStaging
                          ? '正在暂存并校验文件…'
                          : isSourceReady
                            ? `${selectedFileName ?? `${tableName}.csv`} 已就绪`
                            : '拖拽 CSV 文件到此处，或点击「浏览…」'}
                      </strong>
                      <span className="mono">
                        {isSourceReady
                          ? `${selectedFileBytes != null ? formatBytesSize(selectedFileBytes) : ''} · ${preview.headers.length} 列 · 预览 ${preview.rows.length} 行`
                          : 'RFC-4180 CSV · UTF-8 编码 · 首行为列名'}
                      </span>
                    </div>
                  </div>
                </>
              ) : (
                <div className="rv-nv-cwiz-paste-wrap">
                  <textarea
                    className="rv-nv-cwiz-textarea mono"
                    value={sampleCsv}
                    onChange={(e) => handleSampleChange(e.target.value)}
                    placeholder={
                      tableColumns.length > 0
                        ? `${tableColumns.slice(0, 4).join(',')}\n...`
                        : 'id,name,email\n1,alice,alice@example.com'
                    }
                  />
                  <div className="rv-nv-cwiz-list-actions">
                    <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                      {preview.headers.length > 0
                        ? `${preview.headers.length} 列 · ${preview.rows.length} 行预览`
                        : '首行为列名'}
                    </span>
                    {isSourceReady ? (
                      <span className="rv-badge is-ok">
                        <IconCheck size={10} /> 已暂存
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={
                          isRunning ||
                          isStaging ||
                          !sampleCsv.trim() ||
                          Boolean(preview.parseError)
                        }
                        onClick={() =>
                          handleStage(selectedFileName ?? `${tableName}.csv`, sampleCsv)
                        }
                      >
                        {isStaging ? '暂存中…' : '暂存并解析'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {preview.parseError && (
                <div className="rv-error-banner rv-settings-banner mono">
                  <IconAlertTriangle size={13} />
                  <span>{preview.parseError}</span>
                </div>
              )}
            </div>
          )}

          {mode === 'import' && step === 2 && (
            <div className="rv-nv-cwiz-pane is-stretch">
              <div className="rv-nv-cwiz-options">
                <div className="rv-nv-cwiz-sec-title">文件格式</div>
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">栏位分隔符:</span>
                  <CustomSelect
                    size="sm"
                    className="rv-nv-cwiz-select"
                    menuMinWidth={180}
                    ariaLabel="栏位分隔符"
                    value={String(delimiter)}
                    options={DELIMITER_OPTIONS.map((d) => ({ value: d.value, label: d.label }))}
                    onChange={(v) => setDelimiter(Number(v) || 44)}
                  />
                </div>
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">单批提交行数:</span>
                  <CustomSelect
                    size="sm"
                    className="rv-nv-cwiz-select mono"
                    menuMinWidth={180}
                    ariaLabel="单批提交行数"
                    value={String(batchSize)}
                    options={BATCH_SIZE_OPTIONS}
                    onChange={(v) => setBatchSize(Number(v) || 500)}
                  />
                </div>
                <label className="rv-nv-cwiz-check">
                  <input
                    type="checkbox"
                    checked={literalNullAsSqlNull}
                    onChange={(e) => setLiteralNullAsSqlNull(e.target.checked)}
                  />
                  <span>未加引号的 NULL 视为 SQL NULL</span>
                </label>
              </div>

              {preview.parseError ? (
                <div className="rv-error-banner rv-settings-banner mono">
                  <IconAlertTriangle size={13} />
                  <span>{preview.parseError}</span>
                </div>
              ) : (
                <>
                  <div className="rv-nv-cwiz-sec-title" style={{ marginTop: 4 }}>
                    数据预览（前 {Math.min(preview.rows.length, 5)} 行）
                  </div>
                  <div className="rv-nv-cwiz-listbox">
                    {preview.rows.length === 0 ? (
                      <div className="rv-nv-wiz-empty-inline">当前分隔符下未解析出数据行</div>
                    ) : (
                      <table className="rv-nv-cwiz-list-table mono">
                        <thead>
                          <tr>
                            {previewColumns.map((col) => (
                              <th key={col}>{col}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {preview.rows.slice(0, 5).map((row, rIdx) => (
                            <tr key={rIdx}>
                              {previewColumns.map((col) => (
                                <td key={col}>{renderPreviewCell(row[col])}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {mode === 'import' && step === 3 && (
            <div className="rv-nv-cwiz-pane is-stretch">
              <div className="rv-nv-cwiz-sec-title">
                栏位映射（已匹配 {matchedColumns.length} / {tableColumns.length}）
              </div>
              <div className="rv-nv-cwiz-listbox rv-nv-cwiz-map-box">
                <table className="rv-nv-cwiz-list-table mono">
                  <colgroup>
                    <col style={{ width: '32%' }} />
                    <col style={{ width: '16%' }} />
                    <col style={{ width: '26%' }} />
                    <col style={{ width: '26%' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>目标栏位</th>
                      <th>状态</th>
                      <th>源栏位</th>
                      <th>样本</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tableColumns.map((col) => {
                      const matched = headerSet.has(col);
                      return (
                        <tr key={col} className={matched ? '' : 'is-unmatched-col'}>
                          <td>{col}</td>
                          <td>{matched ? '已匹配' : '跳过'}</td>
                          <td>{matched ? col : '—'}</td>
                          <td>{renderPreviewCell(preview.rows[0]?.[col])}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {unmatchedCsvHeaders.length > 0 && (
                <div className="rv-muted mono" style={{ fontSize: 11 }}>
                  忽略多余源栏位：{unmatchedCsvHeaders.join(', ')}
                </div>
              )}

              <div className="rv-nv-cwiz-sec-title" style={{ marginTop: 4 }}>
                导入模式
              </div>
              <div className="rv-nv-cwiz-radios" role="radiogroup" aria-label="导入模式">
                {CONFLICT_OPTIONS.map((opt) => (
                  <label key={opt.value} className="rv-nv-cwiz-radio" title={opt.hint}>
                    <input
                      type="radio"
                      name="nv-import-conflict"
                      checked={conflict === opt.value}
                      onChange={() => setConflict(opt.value)}
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {mode === 'import' && step === 4 && (
            <div className="rv-nv-cwiz-pane is-stretch">
              <div className="rv-nv-cwiz-summary-list">
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">源文件:</span>
                  <span className="mono rv-truncate">{selectedFileName ?? `${tableName}.csv`}</span>
                </div>
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">目标表:</span>
                  <span className="mono">{tableName}（匹配 {matchedColumns.length}/{tableColumns.length} 列）</span>
                </div>
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">导入模式:</span>
                  <span>{activeConflict.label}</span>
                </div>
                <div className="rv-nv-cwiz-form-row">
                  <span className="rv-nv-cwiz-form-label">分隔符 / 批次:</span>
                  <span className="mono">{activeDelimiter.label} · {batchSize} 行/批</span>
                </div>
              </div>

              {isRunning && (
                <div className="rv-progress-track">
                  <div className="rv-progress-fill rv-progress-indeterminate" />
                </div>
              )}

              <div className="rv-nv-cwiz-logbox mono">
                {progressText ? (
                  <div>{progressText}</div>
                ) : (
                  <span className="rv-muted">就绪 — 等待点击「开始」执行导入。</span>
                )}
                {errors.length > 0 && (
                  <div className="rv-nv-wiz-err-list">
                    {errors.slice(0, 8).map((err, i) => (
                      <div key={i} className="rv-nv-wiz-err-item">
                        第 {err.rowNumber} 行 [{err.errorCode}]：{err.message}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Classic Navicat Right-Aligned Wizard Footer: <<  < 上一步  下一步 >  >>  取消 */}
        <div className="rv-nv-cwiz-footer">
          <div className="rv-nv-cwiz-footer-left">
            {isRunning ? (
              <button type="button" className="btn btn-danger" onClick={onCancelTask}>
                <IconSquare size={10} />
                <span>中止</span>
              </button>
            ) : (
              <span className="rv-muted mono" style={{ fontSize: 11.5 }}>
                第 {step} / {maxStep} 步
              </span>
            )}
          </div>

          <div className="rv-nv-cwiz-footer-nav">
            {step > 1 && (
              <>
                <button
                  type="button"
                  className="btn rv-nv-cwiz-nav-icon"
                  disabled={isRunning}
                  title="回到第一步"
                  onClick={() => setStep(1)}
                >
                  &lt;&lt;
                </button>
                <button
                  type="button"
                  className="btn rv-nv-cwiz-nav-btn"
                  disabled={isRunning}
                  onClick={() => setStep((s) => Math.max(1, s - 1))}
                >
                  &lt; 上一步
                </button>
              </>
            )}

            {step < maxStep ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary rv-nv-cwiz-nav-btn is-next"
                  disabled={!canGoNext}
                  onClick={() => setStep((s) => Math.min(maxStep, s + 1))}
                >
                  下一步 &gt;
                </button>
                <button
                  type="button"
                  className="btn rv-nv-cwiz-nav-icon"
                  disabled={!canSkipToEnd}
                  title="跳至最后一步"
                  onClick={() => setStep(maxStep)}
                >
                  &gt;&gt;
                </button>
              </>
            ) : mode === 'import' ? (
              <button
                type="button"
                className="btn btn-primary rv-nv-cwiz-nav-btn"
                disabled={!canStartImport}
                onClick={() =>
                  importSourceHandle &&
                  onStartImport({
                    conflict,
                    literalNullAsSqlNull,
                    nullTokens: ['\\N'],
                    delimiter,
                    batchSize,
                    scopedHandle: importSourceHandle,
                  })
                }
              >
                {isRunning ? '导入中…' : '开始'}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary rv-nv-cwiz-nav-btn"
                disabled={!canStartExport}
                onClick={() =>
                  exportDestHandle &&
                  onStartExport({
                    format: exportFormat,
                    maskMode,
                    includeUtf8Bom,
                    csvNullToken,
                    scopedHandle: exportDestHandle,
                  })
                }
              >
                {isRunning ? '导出中…' : '开始'}
              </button>
            )}

            <button
              type="button"
              className="btn rv-nv-cwiz-nav-btn"
              onClick={onClose}
            >
              取消
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
