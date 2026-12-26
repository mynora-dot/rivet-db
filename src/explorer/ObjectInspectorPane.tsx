import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  IconCopy,
  IconEye,
  IconFileCode,
  IconKey,
  IconRefresh,
  IconTable,
  IconTerminal,
  IconTrash,
  IconZap,
} from '../components/Icons';
import { toast } from '../components/Toast';
import {
  fetchSchemaObjectDetail,
  formatIpcError,
  type SchemaObjectDetailDto,
  type SchemaObjectKindDto,
} from '../ipc/query_v1';

export interface ObjectInspectorPaneProps {
  connId: string;
  engine: 'sqlite' | 'mysql' | 'postgres';
  generation: number;
  kind: SchemaObjectKindDto;
  schema?: string | null;
  name: string;
  tableName?: string | null;
  onDetailLoaded?: (detail: SchemaObjectDetailDto) => void;
  onOpenInSqlConsole?: (sql: string, title: string) => void;
  onOpenViewData?: (name: string) => void;
  onRequestDrop?: (detail: SchemaObjectDetailDto) => void;
}

const KIND_LABEL: Record<SchemaObjectKindDto, string> = {
  table: '表 (TABLE)',
  view: '视图 (VIEW)',
  index: '索引 (INDEX)',
  trigger: '触发器 (TRIGGER)',
  function: '函数 (FUNCTION)',
  procedure: '存储过程 (PROCEDURE)',
};

export const ObjectInspectorPane: React.FC<ObjectInspectorPaneProps> = ({
  connId,
  engine,
  generation,
  kind,
  schema,
  name,
  tableName,
  onDetailLoaded,
  onOpenInSqlConsole,
  onOpenViewData,
  onRequestDrop,
}) => {
  const [detail, setDetail] = useState<SchemaObjectDetailDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onDetailLoadedRef = useRef(onDetailLoaded);

  useEffect(() => {
    onDetailLoadedRef.current = onDetailLoaded;
  }, [onDetailLoaded]);

  const load = useCallback(
    async (notify = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchSchemaObjectDetail({
          connId,
          generation,
          schema: schema ?? null,
          kind,
          name,
          tableName: tableName ?? null,
        });
        setDetail(res);
        onDetailLoadedRef.current?.(res);
        if (notify) toast.success(`已刷新对象「${name}」`);
      } catch (err) {
        const msg = formatIpcError(err);
        setError(msg);
        if (notify) toast.error(`刷新对象失败: ${msg}`);
      } finally {
        setLoading(false);
      }
    },
    [connId, generation, kind, name, schema, tableName],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const icon =
    kind === 'view' ? (
      <IconEye size={14} />
    ) : kind === 'index' ? (
      <IconKey size={14} />
    ) : kind === 'trigger' ? (
      <IconZap size={14} />
    ) : (
      <IconFileCode size={14} />
    );

  return (
    <div className="rv-sql-workspace">
      <div className="rv-sql-toolbar">
        <div className="rv-grid-toolbar-group">
          {icon}
          <strong className="mono">{name}</strong>
          <span className="rv-status-pill mono">{KIND_LABEL[kind]}</span>
          {schema && <span className="rv-muted mono">· {schema}</span>}
          {detail?.tableName && kind !== 'table' && (
            <span className="rv-muted mono">· 所属表 {detail.tableName}</span>
          )}
        </div>
        <div className="rv-grid-toolbar-group">
          {kind === 'view' && onOpenViewData && (
            <button type="button" className="btn" onClick={() => onOpenViewData(name)}>
              <IconTable size={12} />
              <span>浏览数据</span>
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={loading}
            onClick={() => void load(true)}
            title="仅刷新当前对象，不刷新整个连接"
          >
            <IconRefresh size={12} />
            <span>{loading ? '刷新中...' : '刷新对象'}</span>
          </button>
          <button
            type="button"
            className="btn"
            disabled={!detail?.ddlSql}
            onClick={() => {
              if (!detail?.ddlSql) return;
              void navigator.clipboard
                ?.writeText(detail.ddlSql)
                .then(() => toast.success(`已复制 ${name} 的 DDL`));
            }}
          >
            <IconCopy size={12} />
            <span>复制 DDL</span>
          </button>
          {onOpenInSqlConsole && (
            <button
              type="button"
              className="btn"
              disabled={!detail?.ddlSql}
              onClick={() => detail?.ddlSql && onOpenInSqlConsole(detail.ddlSql, `DDL · ${name}`)}
            >
              <IconTerminal size={12} />
              <span>在控制台打开</span>
            </button>
          )}
          {onRequestDrop && detail && (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => onRequestDrop(detail)}
            >
              <IconTrash size={12} />
              <span>删除对象</span>
            </button>
          )}
        </div>
      </div>

      {error && <div className="rv-error-banner mono">{error}</div>}

      <div className="rv-history-list">
        {loading && !detail ? (
          <div className="rv-grid-empty">正在读取对象定义与 DDL...</div>
        ) : detail ? (
          <>
            <div className="rv-history-item" style={{ gap: 8 }}>
              <div className="rv-history-meta mono">
                <strong style={{ color: 'var(--text-primary)' }}>对象元数据</strong>
                <span>引擎: {engine.toUpperCase()}</span>
                <span>Generation: #{detail.generation}</span>
              </div>
              <div className="rv-object-meta-grid mono">
                {detail.view && (
                  <>
                    <div>类型：{detail.view.isMaterialized ? 'MATERIALIZED VIEW' : 'VIEW'}</div>
                    <div>列数：{detail.view.columns.length}</div>
                  </>
                )}
                {detail.index && (
                  <>
                    <div>所属表：{detail.index.tableName}</div>
                    <div>唯一性：{detail.index.isPrimary ? 'PRIMARY KEY' : detail.index.unique ? 'UNIQUE' : 'NORMAL'}</div>
                    <div>索引方法：{detail.index.method || '—'}</div>
                    <div>列：{detail.index.columns.join(', ') || '（见 DDL）'}</div>
                  </>
                )}
                {detail.trigger && (
                  <>
                    <div>所属表：{detail.trigger.tableName}</div>
                    <div>时机：{detail.trigger.timing || '—'}</div>
                    <div>事件：{detail.trigger.events.join(' / ') || '—'}</div>
                  </>
                )}
                {detail.routine && (
                  <>
                    <div>类型：{detail.routine.kind.toUpperCase()}</div>
                    <div>语言：{detail.routine.language || '—'}</div>
                    <div>参数：{detail.routine.arguments || '()'}</div>
                    <div>返回：{detail.routine.returnType || 'void'}</div>
                  </>
                )}
              </div>
            </div>

            <div className="rv-history-item" style={{ gap: 8 }}>
              <div className="rv-history-meta mono">
                <strong style={{ color: 'var(--text-primary)' }}>原生 DDL / 定义源码</strong>
              </div>
              <pre className="rv-object-ddl mono">{detail.ddlSql || '-- 服务端未返回定义 DDL'}</pre>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
};
