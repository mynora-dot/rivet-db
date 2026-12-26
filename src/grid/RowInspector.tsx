import React, { useState } from 'react';
import { IconCheck, IconCopy, IconEdit, IconKey, IconLink, IconX } from '../components/Icons';
import { toast } from '../components/Toast';
import type { ForeignKeyMetaDto, SchemaColumnDto, ValueEnvelopeV2 } from '../ipc/query_v1';
import { formatEnvelopeForGrid } from './masking';
import type { StagedRowSnapshot } from './staging';
import { classifyColumnEditorKind, parseEnumOptions, validateTypedCellInput } from './typeEditors';

export interface RowInspectorProps {
  rowIndex: number;
  columns: string[];
  columnMeta?: SchemaColumnDto[];
  foreignKeys?: ForeignKeyMetaDto[];
  row: ValueEnvelopeV2[];
  stagedRow?: StagedRowSnapshot;
  editable?: boolean;
  onStageCellEdit?: (rowIndex: number, colIndex: number, nextRaw: string, isNull: boolean) => void;
  onFkJump?: (targetTable: string, targetColumn: string, value: ValueEnvelopeV2) => void;
  onClose: () => void;
}

function tryFormatPrettyJson(text: string): string | null {
  const trimmed = text.trim();
  if (
    !(trimmed.startsWith('{') && trimmed.endsWith('}')) &&
    !(trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return null;
  }
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return null;
  }
}

function renderHighlightedJson(pretty: string): React.ReactNode[] {
  const regex =
    /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;
  const out: React.ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  let k = 0;
  while ((match = regex.exec(pretty)) !== null) {
    if (match.index > last) out.push(pretty.slice(last, match.index));
    const tok = match[0];
    if (tok.startsWith('"')) {
      const isKey = tok.endsWith(':');
      out.push(
        <span key={k++} className={isKey ? 'rv-json-key' : 'rv-json-str'}>
          {tok}
        </span>,
      );
    } else if (tok === 'true' || tok === 'false' || tok === 'null') {
      out.push(
        <span key={k++} className="rv-json-bool">
          {tok}
        </span>,
      );
    } else {
      out.push(
        <span key={k++} className="rv-json-num">
          {tok}
        </span>,
      );
    }
    last = match.index + tok.length;
  }
  if (last < pretty.length) out.push(pretty.slice(last));
  return out;
}

export const RowInspector: React.FC<RowInspectorProps> = ({
  rowIndex,
  columns,
  columnMeta,
  foreignKeys,
  row,
  stagedRow,
  editable = false,
  onStageCellEdit,
  onFkJump,
  onClose,
}) => {
  const [formEditMode, setFormEditMode] = useState(false);
  const [draftByCol, setDraftByCol] = useState<Record<string, string>>({});

  const metaByName = React.useMemo(() => {
    const map = new Map<string, SchemaColumnDto>();
    for (const c of columnMeta ?? []) {
      map.set(c.name, c);
    }
    return map;
  }, [columnMeta]);

  const fkByColumn = React.useMemo(() => {
    const map = new Map<string, ForeignKeyMetaDto>();
    for (const fk of foreignKeys ?? []) {
      if (!map.has(fk.fromColumn)) {
        map.set(fk.fromColumn, fk);
      }
    }
    return map;
  }, [foreignKeys]);

  const copyText = (label: string, text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success(`已复制 ${label}`))
      .catch(() => toast.warn('当前环境不支持自动复制'));
  };

  const applyFieldEdit = (colName: string, colIdx: number, raw: string, isNull: boolean) => {
    if (!onStageCellEdit) return;
    const meta = metaByName.get(colName);
    const kind = classifyColumnEditorKind(meta, row[colIdx], colName);
    const verdict = validateTypedCellInput(kind, raw, isNull, meta);
    if (!verdict.ok) {
      toast.error(verdict.error ?? '输入值不符合列类型');
      return;
    }
    onStageCellEdit(rowIndex, colIdx, verdict.normalized, isNull);
    toast.success(`已暂存字段 ${colName} 修改`);
  };

  return (
    <aside className="rv-inspector" aria-label="行表单与详情检查器">
      <div className="rv-inspector-header">
        <span className="mono">表单视图 · 行 #{rowIndex + 1}</span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {editable && onStageCellEdit && (
            <button
              type="button"
              className={`btn rv-btn-xs ${formEditMode ? 'btn-active' : ''}`}
              onClick={() => {
                setFormEditMode((v) => !v);
                setDraftByCol({});
              }}
              title="切换表单直接编辑模式"
            >
              <IconEdit size={11} />
              <span>{formEditMode ? '完成编辑' : '表单编辑'}</span>
            </button>
          )}
          <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭行详情">
            <IconX size={13} />
          </button>
        </div>
      </div>
      <div className="rv-inspector-body">
        {columns.map((colName, colIdx) => {
          const stagedVal = stagedRow?.edits[colName];
          const effectiveVal = stagedVal ?? row[colIdx];
          const isDirty = Boolean(stagedVal);
          const meta = metaByName.get(colName);
          const fk = fkByColumn.get(colName);
          if (!effectiveVal) return null;

          const formatted = formatEnvelopeForGrid(effectiveVal);
          const editorKind = classifyColumnEditorKind(meta, effectiveVal, colName);
          const canEditField =
            formEditMode && editable && Boolean(onStageCellEdit) && !meta?.isPrimaryKey && editorKind !== 'blob';
          const prettyJson =
            !formatted.isNull && (effectiveVal.kind === 'json' || effectiveVal.kind === 'text')
              ? tryFormatPrettyJson(effectiveVal.text)
              : null;
          const displayVal = formatted.isNull
            ? 'NULL'
            : prettyJson ?? (formatted.isEmptyString ? '' : formatted.text);
          const isHighPrecisionInt =
            (effectiveVal.kind === 'int64' || effectiveVal.kind === 'uInt64') &&
            effectiveVal.text.replace('-', '').length >= 16;

          const currentDraft =
            draftByCol[colName] !== undefined
              ? draftByCol[colName]!
              : formatted.isNull || formatted.isEmptyString
                ? ''
                : prettyJson ?? formatted.text;

          return (
            <div key={colName} className="rv-inspector-field">
              <div className="rv-inspector-field-head">
                <span className="rv-th-left">
                  {meta?.isPrimaryKey && <IconKey size={11} className="rv-th-pk-icon" />}
                  {fk && <IconLink size={11} className="rv-th-fk-icon" />}
                  <strong style={{ color: 'var(--text-primary)' }}>{colName}</strong>
                  {meta?.dataType && <span className="rv-th-type mono">{meta.dataType}</span>}
                  {fk && !formatted.isNull && onFkJump && (
                    <button
                      type="button"
                      className="rv-th-type mono"
                      style={{ color: 'var(--info-text)', cursor: 'pointer', border: 'none', background: 'transparent' }}
                      title={`跳转到目标表 ${fk.toTable}.${fk.toColumn}`}
                      onClick={() => onFkJump(fk.toTable, fk.toColumn, effectiveVal)}
                    >
                      → {fk.toTable}
                    </button>
                  )}
                  {isDirty && <span className="warn mono">· 已修改</span>}
                </span>
                {!formatted.isNull && !canEditField && (
                  <button
                    type="button"
                    className="rv-icon-btn-xs"
                    title="复制字段值"
                    onClick={() => copyText(colName, displayVal)}
                  >
                    <IconCopy size={11} />
                  </button>
                )}
              </div>

              {canEditField ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {editorKind === 'boolean' ? (
                    <select
                      className="rv-input mono"
                      value={['1', 'true'].includes(currentDraft.toLowerCase()) ? '1' : '0'}
                      onChange={(e) => {
                        setDraftByCol((p) => ({ ...p, [colName]: e.target.value }));
                        applyFieldEdit(colName, colIdx, e.target.value, false);
                      }}
                    >
                      <option value="1">true (1)</option>
                      <option value="0">false (0)</option>
                    </select>
                  ) : editorKind === 'enum' && parseEnumOptions(meta?.dataType).length > 0 ? (
                    <select
                      className="rv-input mono"
                      value={currentDraft}
                      onChange={(e) => {
                        setDraftByCol((p) => ({ ...p, [colName]: e.target.value }));
                        applyFieldEdit(colName, colIdx, e.target.value, false);
                      }}
                    >
                      {parseEnumOptions(meta?.dataType).map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  ) : editorKind === 'json' ? (
                    <textarea
                      className="rv-sql-editor mono"
                      rows={4}
                      value={currentDraft}
                      onChange={(e) => setDraftByCol((p) => ({ ...p, [colName]: e.target.value }))}
                    />
                  ) : (
                    <input
                      type={editorKind === 'date' ? 'date' : 'text'}
                      className="rv-input mono"
                      value={currentDraft}
                      onChange={(e) => setDraftByCol((p) => ({ ...p, [colName]: e.target.value }))}
                    />
                  )}
                  <div style={{ display: 'inline-flex', gap: 5 }}>
                    <button
                      type="button"
                      className="btn btn-primary rv-btn-xs"
                      onClick={() => applyFieldEdit(colName, colIdx, currentDraft, false)}
                    >
                      暂存
                    </button>
                    {meta?.nullable !== false && (
                      <button
                        type="button"
                        className="btn rv-btn-xs"
                        onClick={() => applyFieldEdit(colName, colIdx, '', true)}
                      >
                        设为 NULL
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <pre
                  className={`rv-inspector-value mono ${formatted.isNull ? 'rv-cell-null' : ''}`}
                  style={isDirty ? { borderColor: 'var(--warn-border)' } : undefined}
                >
                  {formatted.isNull ? (
                    <span className="rv-val-null">NULL</span>
                  ) : prettyJson ? (
                    renderHighlightedJson(prettyJson)
                  ) : displayVal === '' ? (
                    <span className="rv-val-empty">"" (空字符串)</span>
                  ) : (
                    displayVal
                  )}
                </pre>
              )}
              {isHighPrecisionInt && (
                <span className="rv-inspector-bigint-note">
                  <IconCheck size={11} />
                  <span>BIGINT 19 位无损字符串直传（规避 JS Number 精度丢失）</span>
                </span>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
};
