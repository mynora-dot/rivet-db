import React, { useMemo, useState } from 'react';
import { IconAlertTriangle, IconPlay, IconSquare, IconTransfer, IconX } from '../components/Icons';
import { CustomSelect } from '../components/Select';
import {
  previewCsvFourState,
  type ConflictMode,
  type ExportFormat,
  type ExportMaskMode,
  type ImportRowError,
} from './types';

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
    scopedHandle: string;
  }) => void;
  onStartExport: (opts: {
    format: ExportFormat;
    maskMode: ExportMaskMode;
    scopedHandle: string;
  }) => void;
  onCancelTask: () => void;
  onClose: () => void;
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
  const [conflict, setConflict] = useState<ConflictMode>('upsert');
  const [literalNullAsSqlNull, setLiteralNullAsSqlNull] = useState(false);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('csv');
  const [maskMode, setMaskMode] = useState<ExportMaskMode>('masked');
  const [sampleCsv, setSampleCsv] = useState('');
  const [stagedCsvSnapshot, setStagedCsvSnapshot] = useState<string | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const fileReadSeqRef = React.useRef(0);

  const preview = useMemo(
    () =>
      previewCsvFourState(sampleCsv, tableColumns, {
        literalNullAsSqlNull,
        nullTokens: ['\\N'],
      }),
    [literalNullAsSqlNull, sampleCsv, tableColumns],
  );

  // P0-C / R4-02 invariant: preview text MUST match exact staged CSV bytes AND staging MUST be complete!
  const isImportStale =
    Boolean(sampleCsv.trim()) && (stagedCsvSnapshot === null || sampleCsv !== stagedCsvSnapshot);
  const canStartImport =
    !isRunning && !isStaging && Boolean(importSourceHandle) && !isImportStale && !preview.parseError;
  const canStartExport = !isRunning && Boolean(exportDestHandle);

  const handleSampleChange = (nextText: string) => {
    fileReadSeqRef.current += 1;
    setSampleCsv(nextText);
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

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <div
        className="rv-command-palette rv-transfer-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`数据导入 / 导出 · ${tableName}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rv-palette-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <IconTransfer size={14} />
            <span>数据导入 / 导出 · {tableName}</span>
          </span>
          <div className="rv-grid-toolbar-group">
            <div className="rv-segmented">
              <button
                type="button"
                className={`rv-seg-btn ${mode === 'import' ? 'is-active' : ''}`}
                disabled={!canImport}
                onClick={() => setMode('import')}
              >
                {canImport ? '导入 (RFC-4180)' : 'CSV 导入仅支持 SQLite'}
              </button>
              <button
                type="button"
                className={`rv-seg-btn ${mode === 'export' ? 'is-active' : ''}`}
                onClick={() => setMode('export')}
              >
                原子导出
              </button>
            </div>
            <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭">
              <IconX size={14} />
            </button>
          </div>
        </div>

        <div className="rv-modal-body">
          <div className="rv-field">
            <span>
              {mode === 'import'
                ? '已暂存导入 CSV 受控句柄（独立于导出目标；切换或编辑预览会立即作废旧句柄）'
                : '已授权 Scoped 导出目标句柄（单次消费，独立于导入源文件，禁止跨表复用）'}
            </span>
            <div className="rv-grid-toolbar-group" style={{ justifyContent: 'space-between' }}>
              <span className="rv-muted mono rv-truncate" style={{ maxWidth: 320 }}>
                {mode === 'import'
                  ? isStaging
                    ? '正在暂存新 CSV 文件...'
                    : importSourceHandle ?? '尚未暂存导入 CSV'
                  : exportDestHandle ?? '尚未分配导出目标'}
              </span>
              {mode === 'import' ? (
                <div className="rv-grid-toolbar-group">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,text/csv"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      const readSeq = ++fileReadSeqRef.current;
                      setStagedCsvSnapshot(null);
                      onInvalidateImportHandle();
                      void file.text().then((text) => {
                        if (fileReadSeqRef.current !== readSeq) return;
                        setSampleCsv(text);
                        handleStage(file.name, text);
                      });
                    }}
                  />
                  <button
                    type="button"
                    className="btn"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isRunning}
                  >
                    选择本地 CSV
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => handleStage(`${tableName}.csv`, sampleCsv)}
                    disabled={isRunning || isStaging || !sampleCsv.trim() || Boolean(preview.parseError)}
                  >
                    暂存下方 CSV
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn"
                  onClick={() => onSelectExportTarget(exportFormat)}
                  disabled={isRunning}
                >
                  分配导出目标句柄
                </button>
              )}
            </div>
          </div>

          {mode === 'import' ? (
            <>
              <div className="rv-grid-toolbar-group" style={{ justifyContent: 'space-between' }}>
                <label className="rv-inline-label">
                  <span>冲突策略</span>
                  <CustomSelect
                    className="mono"
                    style={{ width: 205 }}
                    ariaLabel="冲突策略"
                    value={conflict}
                    options={[
                      { value: 'insert', label: 'INSERT (冲突报错)' },
                      { value: 'upsert', label: 'UPSERT (仅更新显式列)' },
                      { value: 'ignore', label: 'IGNORE (跳过冲突行)' },
                    ]}
                    onChange={(v) => setConflict(v as ConflictMode)}
                  />
                </label>

                <label className="rv-inline-label">
                  <input
                    type="checkbox"
                    checked={literalNullAsSqlNull}
                    onChange={(e) => setLiteralNullAsSqlNull(e.target.checked)}
                  />
                  <span>未加引号的 NULL 视为 SQL NULL</span>
                </label>
              </div>

              <label className="rv-field">
                <span>四态预览样本（敏感邮箱 / Token 自动脱敏预览）</span>
                <textarea
                  className="rv-sql-editor mono"
                  style={{ height: 84, resize: 'vertical', maxWidth: '100%' }}
                  value={sampleCsv}
                  onChange={(e) => handleSampleChange(e.target.value)}
                  placeholder="选择本地 CSV 或直接粘贴样本，预览 Missing / NULL / Empty / Value 四态映射..."
                />
              </label>

              {isImportStale && (
                <div className="rv-warn-banner mono">
                  <IconAlertTriangle size={13} />
                  <span>预览内容已修改，旧导入句柄已作废；请点击「暂存下方 CSV」后再执行导入</span>
                </div>
              )}

              {preview.parseError && (
                <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>
                  {preview.parseError}
                </div>
              )}

              {preview.rows.length > 0 && (
                <div className="rv-muted mono">
                  已解析 {preview.rows.length} 行预览（缺失列标记为 Missing，UPSERT 不覆盖原值）
                </div>
              )}

              {errors.length > 0 && (
                <div className="rv-error-banner mono" style={{ borderRadius: 6 }}>
                  错误行 {errors[0]?.rowNumber}（{errors[0]?.errorCode}）：{errors[0]?.message}
                </div>
              )}
            </>
          ) : (
            <div className="rv-form-row">
              <div className="rv-field">
                <span>导出格式</span>
                <CustomSelect
                  className="mono"
                  style={{ width: '100%' }}
                  ariaLabel="导出格式"
                  value={exportFormat}
                  options={[
                    { value: 'csv', label: 'CSV (RFC-4180)' },
                    { value: 'json', label: 'JSON' },
                    { value: 'sql', label: 'SQL INSERT' },
                  ]}
                  onChange={(v) => setExportFormat(v as ExportFormat)}
                />
              </div>

              <div className="rv-field">
                <span>脱敏策略 (Rust MaskingPolicy)</span>
                <CustomSelect
                  style={{ width: '100%' }}
                  ariaLabel="脱敏策略"
                  value={maskMode}
                  options={[
                    { value: 'masked', label: '默认强制脱敏（推荐）' },
                    { value: 'unmaskedAuthorized', label: '明文导出（需后端 WriteCapability）' },
                  ]}
                  onChange={(v) => setMaskMode(v as ExportMaskMode)}
                />
              </div>
            </div>
          )}

          {progressText && <div className="rv-muted mono">{progressText}</div>}

          <div className="rv-modal-actions">
            {isRunning && (
              <button type="button" className="btn btn-danger" onClick={onCancelTask}>
                <IconSquare size={11} />
                <span>取消任务</span>
              </button>
            )}
            <button type="button" className="btn" onClick={onClose}>
              关闭
            </button>
            {mode === 'import' ? (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canStartImport}
                onClick={() =>
                  importSourceHandle &&
                  onStartImport({
                    conflict,
                    literalNullAsSqlNull,
                    nullTokens: ['\\N'],
                    scopedHandle: importSourceHandle,
                  })
                }
              >
                <IconPlay size={12} />
                <span>开始导入</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canStartExport}
                onClick={() =>
                  exportDestHandle &&
                  onStartExport({
                    format: exportFormat,
                    maskMode,
                    scopedHandle: exportDestHandle,
                  })
                }
              >
                <IconPlay size={12} />
                <span>开始原子导出</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
