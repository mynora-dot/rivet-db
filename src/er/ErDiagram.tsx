import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconChevronRight,
  IconKey,
  IconRotateCcw,
  IconSave,
  IconShare2,
  IconTable,
} from '../components/Icons';
import { toast } from '../components/Toast';
import {
  formatIpcError,
  getErLayout,
  saveErLayout,
  type SchemaSnapshotDto,
  type SchemaTableDto,
} from '../ipc/query_v1';

export interface ErDiagramProps {
  connId: string;
  snapshot?: SchemaSnapshotDto;
  onOpenTable?: (tableName: string) => void;
}

interface NodePos {
  x: number;
  y: number;
}

const CARD_WIDTH = 228;
const CARD_HEADER_H = 34;
const ROW_H = 26;

function computeAutoLayout(tables: SchemaTableDto[]): Record<string, NodePos> {
  const out: Record<string, NodePos> = {};
  const cols = Math.max(1, Math.min(3, Math.ceil(Math.sqrt(tables.length || 1))));
  const rowsCount = Math.ceil(tables.length / cols);
  const rowY: number[] = [];
  let curY = 40;
  for (let r = 0; r < rowsCount; r++) {
    rowY.push(curY);
    let maxH = 180;
    for (let c = 0; c < cols; c++) {
      const tbl = tables[r * cols + c];
      if (tbl) {
        const h = CARD_HEADER_H + Math.max(1, tbl.columns.length) * ROW_H + 16;
        if (h > maxH) maxH = h;
      }
    }
    curY += maxH + 44;
  }
  tables.forEach((t, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    out[t.name] = {
      x: 44 + col * (CARD_WIDTH + 96),
      y: rowY[row] ?? 40,
    };
  });
  return out;
}

export const ErDiagram: React.FC<ErDiagramProps> = ({ connId, snapshot, onOpenTable }) => {
  const tables = useMemo(() => snapshot?.tables ?? [], [snapshot?.tables]);
  const schemaHash = snapshot?.schemaHash ?? '';

  const [positions, setPositions] = useState<Record<string, NodePos>>(() =>
    computeAutoLayout(tables),
  );
  const [zoom, setZoom] = useState(1);
  const [saving, setSaving] = useState(false);
  const [layoutStatus, setLayoutStatus] = useState<'auto' | 'loaded' | 'modified'>('auto');
  const dragRef = useRef<{
    table: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);

  // T4-01 invariant: strictly key persisted ER layouts by `(connId, schemaHash)`.
  // If `schemaHash` changes, stale layouts are NEVER reused and auto-layout runs cleanly!
  useEffect(() => {
    const fallback = computeAutoLayout(tables);
    setPositions(fallback);
    setLayoutStatus('auto');
    if (!connId || !schemaHash || tables.length === 0) return;

    let cancelled = false;
    void getErLayout(connId, schemaHash)
      .then((rawJson) => {
        if (cancelled || !rawJson) return;
        const parsed = JSON.parse(rawJson) as Record<string, NodePos>;
        const merged: Record<string, NodePos> = { ...fallback };
        for (const t of tables) {
          const p = parsed[t.name];
          if (p && typeof p.x === 'number' && typeof p.y === 'number') {
            merged[t.name] = { x: p.x, y: p.y };
          }
        }
        setPositions(merged);
        setLayoutStatus('loaded');
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [connId, schemaHash, tables]);

  const handleCardMouseDown = (tableName: string, e: React.MouseEvent) => {
    e.preventDefault();
    const pos = positions[tableName] ?? { x: 40, y: 40 };
    dragRef.current = {
      table: tableName,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: pos.x,
      origY: pos.y,
    };

    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = (ev.clientX - d.startClientX) / zoom;
      const dy = (ev.clientY - d.startClientY) / zoom;
      setPositions((prev) => ({
        ...prev,
        [d.table]: {
          x: Math.max(16, Math.round(d.origX + dx)),
          y: Math.max(16, Math.round(d.origY + dy)),
        },
      }));
      setLayoutStatus('modified');
    };

    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleSaveLayout = useCallback(async () => {
    if (!connId || !schemaHash) return;
    setSaving(true);
    try {
      await saveErLayout(connId, schemaHash, JSON.stringify(positions));
      setLayoutStatus('loaded');
      toast.success(`已保存 ER 布局（绑定 schemaHash ${schemaHash.slice(0, 14)}）`);
    } catch (err) {
      toast.error(`保存 ER 布局失败: ${formatIpcError(err)}`);
    } finally {
      setSaving(false);
    }
  }, [connId, positions, schemaHash]);

  const handleResetLayout = () => {
    setPositions(computeAutoLayout(tables));
    setZoom(1);
    setLayoutStatus('modified');
  };

  const edges = useMemo(() => {
    const out: Array<{
      id: string;
      fromTable: string;
      fromCol: string;
      toTable: string;
      toCol: string;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      cardinality: '1:1' | 'N:1';
    }> = [];

    for (const t of tables) {
      const fromPos = positions[t.name];
      if (!fromPos) continue;
      for (const fk of t.foreignKeys ?? []) {
        const toTableObj = tables.find((x) => x.name === fk.toTable);
        const toPos = positions[fk.toTable];
        if (!toTableObj || !toPos) continue;

        const fromIdx = Math.max(0, t.columns.findIndex((c) => c.name === fk.fromColumn));
        const toIdx = Math.max(0, toTableObj.columns.findIndex((c) => c.name === fk.toColumn));
        const fromColMeta = t.columns[fromIdx];

        const y1 = fromPos.y + CARD_HEADER_H + fromIdx * ROW_H + ROW_H / 2;
        const y2 = toPos.y + CARD_HEADER_H + toIdx * ROW_H + ROW_H / 2;
        const rightSide = fromPos.x + CARD_WIDTH < toPos.x;
        const x1 = rightSide ? fromPos.x + CARD_WIDTH : fromPos.x;
        const x2 = rightSide ? toPos.x : toPos.x + CARD_WIDTH;

        out.push({
          id: `${t.name}.${fk.fromColumn}->${fk.toTable}.${fk.toColumn}`,
          fromTable: t.name,
          fromCol: fk.fromColumn,
          toTable: fk.toTable,
          toCol: fk.toColumn,
          x1,
          y1,
          x2,
          y2,
          cardinality: fromColMeta?.isPrimaryKey ? '1:1' : 'N:1',
        });
      }
    }
    return out;
  }, [positions, tables]);

  const fkSetByTable = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const t of tables) {
      m.set(
        t.name,
        new Set((t.foreignKeys ?? []).map((f) => f.fromColumn)),
      );
    }
    return m;
  }, [tables]);

  const stageSize = useMemo(() => {
    let maxX = 760;
    let maxY = 520;
    for (const t of tables) {
      const pos = positions[t.name] ?? { x: 40, y: 40 };
      const cardH = CARD_HEADER_H + Math.max(1, t.columns.length) * ROW_H + 16;
      maxX = Math.max(maxX, pos.x + CARD_WIDTH + 96);
      maxY = Math.max(maxY, pos.y + cardH + 72);
    }
    return { width: maxX, height: maxY };
  }, [positions, tables]);

  return (
    <div className="rv-sql-workspace">
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          <IconShare2 size={14} />
          <strong>交互式 ER 关系图</strong>
          <span
            className="rv-muted mono"
            title={schemaHash ? `Schema Hash: ${schemaHash}` : undefined}
          >
            · {tables.length} 表 · {snapshot?.views?.length ?? 0} 视图 ·{' '}
            {snapshot?.indexes?.length ?? 0} 索引 · {edges.length} 条外键
          </span>
        </div>

        <div className="rv-grid-toolbar-group">
          <button
            type="button"
            className="btn"
            onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.1).toFixed(1))))}
          >
            −
          </button>
          <span className="rv-muted mono" style={{ minWidth: 42, textAlign: 'center' }}>
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            className="btn"
            onClick={() => setZoom((z) => Math.min(1.6, Number((z + 0.1).toFixed(1))))}
          >
            +
          </button>
          <button type="button" className="btn" onClick={handleResetLayout}>
            <IconRotateCcw size={12} />
            <span>重置布局</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || !schemaHash || tables.length === 0}
            onClick={() => void handleSaveLayout()}
          >
            <IconSave size={12} />
            <span>
              {saving ? '保存中...' : layoutStatus === 'modified' ? '保存布局 *' : '保存布局'}
            </span>
          </button>
        </div>
      </div>

      {tables.length === 0 ? (
        <div className="rv-grid-empty">
          <IconShare2 size={24} />
          <span>当前连接暂无可渲染的数据表结构</span>
        </div>
      ) : (
        <div className="rv-er-viewport">
          <div
            className="rv-er-stage"
            style={{
              width: stageSize.width,
              height: stageSize.height,
              transform: `scale(${zoom})`,
              transformOrigin: '0 0',
            }}
          >
            <svg className="rv-er-svg" width={stageSize.width} height={stageSize.height}>
              {edges.map((e) => {
                const dx = Math.max(48, Math.abs(e.x2 - e.x1) * 0.45);
                const c1x = e.x1 <= e.x2 ? e.x1 + dx : e.x1 - dx;
                const c2x = e.x1 <= e.x2 ? e.x2 - dx : e.x2 + dx;
                const d = `M ${e.x1} ${e.y1} C ${c1x} ${e.y1}, ${c2x} ${e.y2}, ${e.x2} ${e.y2}`;
                const mx = (e.x1 + e.x2) / 2;
                const my = (e.y1 + e.y2) / 2;
                return (
                  <g key={e.id}>
                    <path d={d} className="rv-er-edge" />
                    <circle cx={e.x1} cy={e.y1} r={3.5} className="rv-er-dot" />
                    <circle cx={e.x2} cy={e.y2} r={3.5} className="rv-er-dot" />
                    <rect
                      x={mx - 15}
                      y={my - 9}
                      width={30}
                      height={18}
                      rx={4}
                      className="rv-er-badge-bg"
                    />
                    <text x={mx} y={my + 3.5} textAnchor="middle" className="rv-er-badge-text mono">
                      {e.cardinality}
                    </text>
                  </g>
                );
              })}
            </svg>

            {tables.map((t) => {
              const pos = positions[t.name] ?? { x: 40, y: 40 };
              const fkSet = fkSetByTable.get(t.name);
              return (
                <div
                  key={t.name}
                  className="rv-er-card"
                  style={{ left: pos.x, top: pos.y, width: CARD_WIDTH }}
                >
                  <div
                    className="rv-er-card-header"
                    onMouseDown={(e) => handleCardMouseDown(t.name, e)}
                    title="拖拽移动实体卡片"
                  >
                    <span className="rv-th-left">
                      <IconTable size={12} />
                      <span className="mono rv-truncate">{t.name}</span>
                    </span>
                    {onOpenTable && (
                      <button
                        type="button"
                        className="rv-icon-btn-xs"
                        title="打开数据表"
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={() => onOpenTable(t.name)}
                      >
                        <IconChevronRight size={12} />
                      </button>
                    )}
                  </div>
                  <div className="rv-er-card-cols">
                    {t.columns.map((c) => {
                      const isFk = Boolean(fkSet?.has(c.name));
                      return (
                        <div key={c.name} className="rv-er-col-row mono">
                          <span className="rv-th-left">
                            {c.isPrimaryKey && <IconKey size={10} className="rv-th-pk-icon" />}
                            {isFk && <span className="rv-er-fk-pill">FK</span>}
                            <span className="rv-truncate">{c.name}</span>
                          </span>
                          <span className="rv-th-type">{c.dataType}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
