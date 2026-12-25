import React from 'react';
import { IconCopy, IconKey, IconX } from '../components/Icons';
import { toast } from '../components/Toast';
import type { SchemaColumnDto, ValueEnvelopeV2 } from '../ipc/query_v1';
import { formatEnvelopeForGrid } from './masking';
import type { StagedRowSnapshot } from './staging';

export interface RowInspectorProps {
  rowIndex: number;
  columns: string[];
  columnMeta?: SchemaColumnDto[];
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

export const RowInspector: React.FC<RowInspectorProps> = ({
  rowIndex,
  columns,
  columnMeta,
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
          if (!effectiveVal) return null;

          const formatted = formatEnvelopeForGrid(effectiveVal);
          const prettyJson =
            !formatted.isNull && (effectiveVal.kind === 'json' || effectiveVal.kind === 'text')
              ? tryFormatPrettyJson(effectiveVal.text)
              : null;
          const displayVal = formatted.isNull
            ? 'NULL'
            : prettyJson ?? (formatted.isEmptyString ? '' : formatted.text);

          return (
            <div key={colName} className="rv-inspector-field">
              <div className="rv-inspector-field-head">
                <span className="rv-th-left">
                  {meta?.isPrimaryKey && <IconKey size={11} className="rv-th-pk-icon" />}
                  <strong className="mono" style={{ color: 'var(--text-primary)' }}>
                    {colName}
                  </strong>
                  {meta?.dataType && <span className="rv-th-type mono">{meta.dataType}</span>}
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
                {formatted.isNull ? 'NULL' : displayVal === '' ? '"" (空字符串)' : displayVal}
              </pre>
            </div>
          );
        })}
      </div>
    </aside>
  );
};
