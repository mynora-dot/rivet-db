import React, { useMemo, useState } from 'react';
import {
  previewCsvFourState,
  type ConflictMode,
  type ExportFormat,
  type ExportMaskMode,
  type ImportRowError,
} from './types';

export interface TransferWizardProps {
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
  const [mode, setMode] = useState<'import' | 'export'>('import');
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
    // R4-02: Immediately clear any previous handle BEFORE starting async staging!
    onInvalidateImportHandle();
    setStagedCsvSnapshot(content);
    onStageImportFile(fileName, content);
  };

  return (
    <div className="rv-modal-backdrop" onClick={onClose}>
      <div className="rv-command-palette rv-transfer-modal" onClick={(e) => e.stopPropagation()}>
        <div className="rv-palette-header">
          <span>数据导入 / 导出向导 · {tableName}</span>
          <div className="rv-grid-toolbar-group">
            <button
              type="button"
              className={`btn ${mode === 'import' ? 'btn-active' : ''}`}
              onClick={() => setMode('import')}
            >
              导入 (RFC-4180)
            </button>
            <button
              type="button"
              className={`btn ${mode === 'export' ? 'btn-active' : ''}`}
              onClick={() => setMode('export')}
            >
              原子导出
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
            <div className="rv-grid-toolbar-group">
              <span className="rv-muted mono rv-truncate">
                {mode === 'import'
                  ? isStaging
                    ? '正在暂存新 CSV 文件...'
                    : importSourceHandle ?? '尚未暂存导入 CSV'
                  : exportDestHandle ?? '尚未分配导出目标'}
              </span>
              {mode === 'import' ? (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,text/csv"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      // R4-02: Invalidate previous handle synchronously the instant a new file is picked!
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
                </>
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
              <div className="rv-grid-toolbar-group">
                <label className="rv-inline-label">
                  <span>冲突策略</span>
                  <select
                    className="rv-select mono"
                    value={conflict}
                    onChange={(e) => setConflict(e.target.value as ConflictMode)}
                  >
                    <option value="insert">INSERT (冲突报错)</option>
                    <option value="upsert">UPSERT (仅更新显式列)</option>
                    <option value="ignore">IGNORE (跳过冲突行)</option>
                  </select>
                </label>

                <label className="rv-inline-label">
                  <input
                    type="checkbox"
                    checked={literalNullAsSqlNull}
                    onChange={(e) => setLiteralNullAsSqlNull(e.target.checked)}
                  />
                  <span>将未加引号的 NULL 文本视为 SQL NULL</span>
                </label>
              </div>

              <label className="rv-field">
                <span>四态预览样本（敏感邮箱/Token 自动脱敏预览）</span>
                <textarea
                  className="rv-sql-editor mono"
                  style={{ height: 76 }}
                  value={sampleCsv}
                  onChange={(e) => handleSampleChange(e.target.value)}
                  placeholder="可粘贴前几行 CSV 预览 Missing / NULL / Empty / Value 四态映射..."
                />
              </label>

              {isImportStale && (
                <div className="rv-error-banner mono">
                  预览内容已修改，旧导入句柄已作废；请点击「暂存下方 CSV」后再执行导入
                </div>
              )}

              {preview.parseError && (
                <div className="rv-error-banner mono">{preview.parseError}</div>
              )}

              {preview.rows.length > 0 && (
                <div className="rv-muted mono">
                  已解析 {preview.rows.length} 行预览（缺失列标记为 Missing，UPSERT 不覆盖原值）
                </div>
              )}

              {errors.length > 0 && (
                <div className="rv-error-banner mono">
                  错误行 {errors[0]?.rowNumber}（{errors[0]?.errorCode}）：{errors[0]?.message}
                </div>
              )}
            </>
          ) : (
            <div className="rv-grid-toolbar-group">
              <label className="rv-inline-label">
                <span>导出格式</span>
                <select
                  className="rv-select mono"
                  value={exportFormat}
                  onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
                >
                  <option value="csv">CSV (RFC-4180)</option>
                  <option value="json">JSON</option>
                  <option value="sql">SQL INSERT</option>
                </select>
              </label>

              <label className="rv-inline-label">
                <span>脱敏策略 (Rust MaskingPolicy)</span>
                <select
                  className="rv-select"
                  value={maskMode}
                  onChange={(e) => setMaskMode(e.target.value as ExportMaskMode)}
                >
                  <option value="masked">默认强制脱敏 (推荐)</option>
                  <option value="unmaskedAuthorized">明文导出 (需后端 WriteCapability)</option>
                </select>
              </label>
            </div>
          )}

          {progressText && <div className="rv-muted mono">{progressText}</div>}

          <div className="rv-modal-actions">
            {isRunning && (
              <button type="button" className="btn btn-danger" onClick={onCancelTask}>
                取消任务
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
                开始导入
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
                开始原子导出
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
