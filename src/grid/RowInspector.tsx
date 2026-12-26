import React from 'react';
import { IconCheck, IconCopy, IconKey, IconLink, IconX } from '../components/Icons';
import { toast } from '../components/Toast';
import type { ForeignKeyMetaDto, SchemaColumnDto, ValueEnvelopeV2 } from '../ipc/query_v1';
import { formatEnvelopeForGrid } from './masking';
import type { StagedRowSnapshot } from './staging';

export interface RowInspectorProps {
  rowIndex: number;
  columns: string[];
  columnMeta?: SchemaColumnDto[];
  foreignKeys?: ForeignKeyMetaDto[];
  row: ValueEnvelopeV2[];
  stagedRow?: StagedRowSnapshot;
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
  onClose,
}) => {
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

  return (
    <aside className="rv-inspector" aria-label="行详情检查器">
      <div className="rv-inspector-header">
        <span className="mono">行详情 #{rowIndex + 1}</span>
        <button type="button" className="rv-icon-btn-xs" onClick={onClose} aria-label="关闭行详情">
          <IconX size={13} />
        </button>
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

          return (
            <div key={colName} className="rv-inspector-field">
              <div className="rv-inspector-field-head">
                <span className="rv-th-left">
                  {meta?.isPrimaryKey && <IconKey size={11} className="rv-th-pk-icon" />}
                  {fk && <IconLink size={11} className="rv-th-fk-icon" />}
                  <strong style={{ color: 'var(--text-primary)' }}>{colName}</strong>
                  {meta?.dataType && <span className="rv-th-type mono">{meta.dataType}</span>}
                  {fk && (
                    <span className="rv-th-type mono" style={{ color: 'var(--info-text)' }}>
                      → {fk.toTable}
                    </span>
                  )}
                  {isDirty && <span className="warn mono">· 已修改</span>}
                </span>
                {!formatted.isNull && (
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
