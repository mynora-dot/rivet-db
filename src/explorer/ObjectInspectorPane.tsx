import { writeNotice } from '../ipc/writeOutcome';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconActivity,
  IconCheck,
  IconCode,
  IconColumns,
  IconCopy,
  IconEye,
  IconFileCode,
  IconKey,
  IconList,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconRotateCcw,
  IconSave,
  IconSettings,
  IconSparkles,
  IconTable,
  IconTerminal,
  IconTrash,
  IconX,
  IconZap,
} from '../components/Icons';
import { CustomSelect } from '../components/Select';
import { toast } from '../components/Toast';
import { DataGrid } from '../grid/DataGrid';
import { createInitialKeysetState, type PageSize } from '../grid/keyset';
import {
  ackQueryV1,
  executeSqlWrite,
  fetchSchemaObjectDetail,
  formatIpcError,
  QUERY_PROTOCOL_VERSION,
  startQueryV1,
  type QueryStreamEventV1,
  type RoutineKindDto,
  type SchemaObjectDetailDto,
  type SchemaObjectKindDto,
  type SchemaSnapshotDto,
  type ValueEnvelopeV2,
} from '../ipc/query_v1';
import { formatSqlScript } from '../sql/formatter';
import { SqlEditor, type SqlEditorHandle } from '../sql/SqlEditor';
import {
  buildIndexDdl,
  buildRoutineCallSql,
  buildRoutineDdl,
  buildTriggerDdl,
  formatRoutineOrTriggerBody,
  parseIndexDraft,
  parseRoutineDraft,
  parseTriggerDraft,
  type IndexDraftState,
  type IndexKindOption,
  type MysqlDataAccessOption,
  type ParamModeOption,
  type PgVolatilityOption,
  type RoutineCallArgInput,
  type RoutineDraftState,
  type TriggerDraftState,
  type TriggerEventOption,
  type TriggerGranularity,
  type TriggerTimingOption,
} from './objectDdl';
import {
  buildViewDdl,
  buildViewPreviewSql,
  inferColumnsFromSelectSql,
  parseViewDdl,
  type MysqlViewAlgorithm,
  type MysqlViewSecurity,
  type ViewCheckOption,
} from './viewDdl';

export interface ObjectInspectorPaneProps {
  connId: string;
  engine: 'sqlite' | 'mysql' | 'postgres';
  generation: number;
  kind: SchemaObjectKindDto;
  schema?: string | null;
  name: string;
  tableName?: string | null;
  schemaSnapshot?: SchemaSnapshotDto | null;
  readOnly?: boolean;
  writeCapability?: string | null;
  onDetailLoaded?: (detail: SchemaObjectDetailDto) => void;
  onSaved?: () => void;
  onOpenInSqlConsole?: (sql: string, title: string) => void;
  onOpenViewData?: (name: string) => void;
  onOpenTable?: (tableName: string) => void;
  onRequestDrop?: (detail: SchemaObjectDetailDto) => void;
}

type ViewDesignerTab = 'definition' | 'advanced' | 'columns' | 'sql_preview';
type IndexDesignerTab = 'general' | 'sql_preview';
type TriggerDesignerTab = 'definition' | 'advanced' | 'sql_preview';
type RoutineDesignerTab = 'definition' | 'parameters' | 'options' | 'sql_preview';

interface ViewDraftState {
  selectSql: string;
  algorithm: MysqlViewAlgorithm;
  definer: string;
  sqlSecurity: MysqlViewSecurity;
  checkOption: ViewCheckOption;
  isMaterialized: boolean;
}

interface PreviewGridState {
  open: boolean;
  loading: boolean;
  title: string;
  sqlExecuted: string;
  columns: string[];
  rows: ValueEnvelopeV2[][];
  totalRows: number;
  elapsedMs: number | null;
  error: string | null;
}

const isTauriRuntime =
  typeof window !== 'undefined' &&
  Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

const KIND_SHORT: Record<SchemaObjectKindDto, string> = {
  table: 'TABLE',
  view: 'VIEW',
  index: 'INDEX',
  trigger: 'TRIGGER',
  function: 'FUNCTION',
  procedure: 'PROCEDURE',
};

const EMPTY_PREVIEW: PreviewGridState = {
  open: false,
  loading: false,
  title: '实时预览',
  sqlExecuted: '',
  columns: [],
  rows: [],
  totalRows: 0,
  elapsedMs: null,
  error: null,
};

const MYSQL_INDEX_METHODS = ['BTREE', 'HASH'];
const PG_INDEX_METHODS = ['BTREE', 'HASH', 'GIN', 'GIST', 'SPGIST', 'BRIN'];

export const ObjectInspectorPane: React.FC<ObjectInspectorPaneProps> = ({
  connId,
  engine,
  generation,
  kind,
  schema,
  name,
  tableName,
  schemaSnapshot = null,
  readOnly = false,
  writeCapability = null,
  onDetailLoaded,
  onSaved,
  onOpenInSqlConsole,
  onOpenViewData,
  onOpenTable,
  onRequestDrop,
}) => {
  const isView = kind === 'view';
  const isIndex = kind === 'index';
  const isTrigger = kind === 'trigger';
  const isRoutine = kind === 'function' || kind === 'procedure';
  const routineKind: RoutineKindDto = kind === 'procedure' ? 'procedure' : 'function';

  const [detail, setDetail] = useState<SchemaObjectDetailDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [verifyBeforeSave, setVerifyBeforeSave] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Navicat-style sub-tabs per object type
  const [viewTab, setViewTab] = useState<ViewDesignerTab>('definition');
  const [indexTab, setIndexTab] = useState<IndexDesignerTab>('general');
  const [triggerTab, setTriggerTab] = useState<TriggerDesignerTab>('definition');
  const [routineTab, setRoutineTab] = useState<RoutineDesignerTab>('definition');

  // Editable draft + baseline states for dirty tracking across all object designers
  const [viewBaseline, setViewBaseline] = useState<ViewDraftState | null>(null);
  const [viewDraft, setViewDraft] = useState<ViewDraftState | null>(null);

  const [indexBaseline, setIndexBaseline] = useState<IndexDraftState | null>(null);
  const [indexDraft, setIndexDraft] = useState<IndexDraftState | null>(null);

  const [triggerBaseline, setTriggerBaseline] = useState<TriggerDraftState | null>(null);
  const [triggerDraft, setTriggerDraft] = useState<TriggerDraftState | null>(null);

  const [routineBaseline, setRoutineBaseline] = useState<RoutineDraftState | null>(null);
  const [routineDraft, setRoutineDraft] = useState<RoutineDraftState | null>(null);

  // Navicat Run Routine parameter input modal
  const [runModalOpen, setRunModalOpen] = useState(false);
  const [runArgInputs, setRunArgInputs] = useState<RoutineCallArgInput[]>([]);

  // Inline Live Preview / Execution Result bottom split drawer
  const [preview, setPreview] = useState<PreviewGridState>(EMPTY_PREVIEW);
  const [previewLimit, setPreviewLimit] = useState<PageSize>(100);
  const previewPageState = useMemo(() => createInitialKeysetState(previewLimit), [previewLimit]);
  const previewSeqRef = useRef(0);

  const defEditorRef = useRef<SqlEditorHandle | null>(null);
  const onDetailLoadedRef = useRef(onDetailLoaded);
  useEffect(() => {
    onDetailLoadedRef.current = onDetailLoaded;
  }, [onDetailLoaded]);

  const hydrateFromDetail = useCallback(
    (res: SchemaObjectDetailDto) => {
      if (res.kind === 'view') {
        const parsed = parseViewDdl(
          engine,
          res.ddlSql,
          res.view?.definitionSql,
          Boolean(res.view?.isMaterialized),
        );
        const snap: ViewDraftState = {
          selectSql: parsed.selectSql,
          algorithm: parsed.algorithm,
          definer: parsed.definer,
          sqlSecurity: parsed.sqlSecurity,
          checkOption: parsed.checkOption,
          isMaterialized: parsed.isMaterialized,
        };
        setViewBaseline(snap);
        setViewDraft(snap);
      } else if (res.kind === 'index') {
        const parsed = parseIndexDraft(engine, res.index, res.ddlSql, res.tableName ?? tableName);
        setIndexBaseline(parsed);
        setIndexDraft(parsed);
      } else if (res.kind === 'trigger') {
        const parsed = parseTriggerDraft(
          engine,
          res.trigger,
          res.ddlSql,
          res.tableName ?? tableName,
        );
        setTriggerBaseline(parsed);
        setTriggerDraft(parsed);
      } else if (res.kind === 'function' || res.kind === 'procedure') {
        const rk: RoutineKindDto = res.kind === 'procedure' ? 'procedure' : 'function';
        const parsed = parseRoutineDraft(engine, rk, res.routine, res.ddlSql);
        setRoutineBaseline(parsed);
        setRoutineDraft(parsed);
      }
    },
    [engine, tableName],
  );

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
        hydrateFromDetail(res);
        setVerifyBeforeSave(null);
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
    [connId, generation, hydrateFromDetail, kind, name, schema, tableName],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const effectiveSchema = detail?.schema ?? schema ?? null;

  // Parent table column suggestions for Index Designer (from live schema snapshot)
  const parentTableName = isIndex
    ? indexDraft?.tableName || detail?.tableName || tableName || ''
    : isTrigger
      ? triggerDraft?.tableName || detail?.tableName || tableName || ''
      : detail?.tableName || tableName || '';

  const parentTableColumns = useMemo(() => {
    if (!parentTableName || !schemaSnapshot) return [];
    const tbl = schemaSnapshot.tables.find((t) => t.name === parentTableName);
    return tbl?.columns.map((c) => c.name) ?? [];
  }, [parentTableName, schemaSnapshot]);

  const allTableNames = useMemo(
    () => schemaSnapshot?.tables.map((t) => t.name) ?? [],
    [schemaSnapshot],
  );

  // Dirty detection across all 4 designers
  const isDirty = useMemo(() => {
    if (isView && viewBaseline && viewDraft) {
      return JSON.stringify(viewBaseline) !== JSON.stringify(viewDraft);
    }
    if (isIndex && indexBaseline && indexDraft) {
      return !indexDraft.isPrimary && JSON.stringify(indexBaseline) !== JSON.stringify(indexDraft);
    }
    if (isTrigger && triggerBaseline && triggerDraft) {
      return JSON.stringify(triggerBaseline) !== JSON.stringify(triggerDraft);
    }
    if (isRoutine && routineBaseline && routineDraft) {
      return engine !== 'sqlite' && JSON.stringify(routineBaseline) !== JSON.stringify(routineDraft);
    }
    return false;
  }, [
    engine,
    indexBaseline,
    indexDraft,
    isIndex,
    isRoutine,
    isTrigger,
    isView,
    routineBaseline,
    routineDraft,
    triggerBaseline,
    triggerDraft,
    viewBaseline,
    viewDraft,
  ]);

  // Live SQL Preview for all 4 designers
  const livePreviewDdl = useMemo(() => {
    if (isView && viewDraft) {
      return buildViewDdl({
        engine,
        schema: effectiveSchema,
        name,
        selectSql: viewDraft.selectSql,
        algorithm: viewDraft.algorithm,
        definer: viewDraft.definer,
        sqlSecurity: viewDraft.sqlSecurity,
        checkOption: viewDraft.checkOption,
        isMaterialized: viewDraft.isMaterialized,
      });
    }
    if (isIndex && indexDraft) {
      return buildIndexDdl({
        engine,
        schema: effectiveSchema,
        name,
        draft: indexDraft,
        includeDrop: isDirty && !indexDraft.isPrimary,
      });
    }
    if (isTrigger && triggerDraft) {
      return buildTriggerDdl({
        engine,
        schema: effectiveSchema,
        name,
        draft: triggerDraft,
        includeDrop: isDirty,
      });
    }
    if (isRoutine && routineDraft) {
      return buildRoutineDdl({
        engine,
        schema: effectiveSchema,
        name,
        draft: routineDraft,
        includeDrop: isDirty && engine === 'mysql',
      });
    }
    return detail?.ddlSql ?? '';
  }, [
    detail?.ddlSql,
    effectiveSchema,
    engine,
    indexDraft,
    isDirty,
    isIndex,
    isRoutine,
    isTrigger,
    isView,
    name,
    routineDraft,
    triggerDraft,
    viewDraft,
  ]);

  // View output columns (real backend columns with SQL fallback)
  const viewColumns = useMemo(() => {
    if (!isView) return [];
    const serverCols = detail?.view?.columns ?? [];
    if (serverCols.length > 0) {
      return serverCols.map((c) => ({
        name: c.name,
        dataType: c.dataType || '—',
        nullable: c.nullable,
        inferred: false,
        expression: '',
      }));
    }
    const sqlForInfer = viewDraft?.selectSql || detail?.view?.definitionSql || '';
    return inferColumnsFromSelectSql(sqlForInfer).map((c) => ({
      name: c.name,
      dataType: '自动推导',
      nullable: true,
      inferred: true,
      expression: c.expression,
    }));
  }, [detail?.view?.columns, detail?.view?.definitionSql, isView, viewDraft?.selectSql]);

  const handleBeautify = useCallback(() => {
    if (isView && viewDraft) {
      const formatted = formatSqlScript(viewDraft.selectSql);
      setViewDraft((prev) => (prev ? { ...prev, selectSql: formatted } : prev));
      toast.success('已美化视图定义 SQL');
    } else if (isTrigger && triggerDraft) {
      const formatted = formatRoutineOrTriggerBody(triggerDraft.bodySql);
      setTriggerDraft((prev) => (prev ? { ...prev, bodySql: formatted } : prev));
      toast.success('已美化触发器定义 SQL');
    } else if (isRoutine && routineDraft) {
      const formatted = formatRoutineOrTriggerBody(routineDraft.bodySql);
      setRoutineDraft((prev) => (prev ? { ...prev, bodySql: formatted } : prev));
      toast.success('已美化函数/过程定义 SQL');
    }
  }, [isRoutine, isTrigger, isView, routineDraft, triggerDraft, viewDraft]);

  const handleRevert = useCallback(() => {
    if (isView && viewBaseline) setViewDraft(viewBaseline);
    else if (isIndex && indexBaseline) setIndexDraft(indexBaseline);
    else if (isTrigger && triggerBaseline) setTriggerDraft(triggerBaseline);
    else if (isRoutine && routineBaseline) setRoutineDraft(routineBaseline);
    toast.info('已撤销未保存修改');
  }, [
    indexBaseline,
    isIndex,
    isRoutine,
    isTrigger,
    isView,
    routineBaseline,
    triggerBaseline,
    viewBaseline,
  ]);

  // Unified Save for View, Index, Trigger, and Function/Procedure
  const handleSaveObject = useCallback(async () => {
    if (!isDirty || saving || verifyBeforeSave) return;
    if (readOnly) {
      toast.warn('当前连接为只读或生产保护状态，请先解锁后再保存对象');
      return;
    }
    if (!isTauriRuntime) {
      toast.info('当前处于浏览器预览模式，无法直连数据库执行 DDL');
      return;
    }

    let sqlToRun = '';
    let mode: 'single' | 'script' = 'single';

    if (isView && viewDraft) {
      if (!viewDraft.selectSql.trim()) {
        toast.warn('视图定义 SQL 不能为空');
        return;
      }
      sqlToRun = buildViewDdl({
        engine,
        schema: effectiveSchema,
        name,
        selectSql: viewDraft.selectSql,
        algorithm: viewDraft.algorithm,
        definer: viewDraft.definer,
        sqlSecurity: viewDraft.sqlSecurity,
        checkOption: viewDraft.checkOption,
        isMaterialized: viewDraft.isMaterialized,
      });
      mode = engine === 'sqlite' || viewDraft.isMaterialized ? 'script' : 'single';
    } else if (isIndex && indexDraft) {
      if (indexDraft.isPrimary) {
        toast.info('主键索引请在对应表的「表结构设计」中修改');
        return;
      }
      if (indexDraft.columns.filter((c) => c.name.trim()).length === 0) {
        toast.warn('请至少选择一个索引字段');
        return;
      }
      sqlToRun = buildIndexDdl({
        engine,
        schema: effectiveSchema,
        name,
        draft: indexDraft,
        includeDrop: true,
      });
      mode = 'script';
    } else if (isTrigger && triggerDraft) {
      if (!triggerDraft.bodySql.trim()) {
        toast.warn('触发器定义体不能为空');
        return;
      }
      sqlToRun = buildTriggerDdl({
        engine,
        schema: effectiveSchema,
        name,
        draft: triggerDraft,
        includeDrop: true,
      });
      mode = 'script';
    } else if (isRoutine && routineDraft) {
      if (engine === 'sqlite') {
        toast.warn('SQLite 不支持原生存储函数或存储过程');
        return;
      }
      if (!routineDraft.bodySql.trim()) {
        toast.warn('函数/存储过程定义体不能为空');
        return;
      }
      sqlToRun = buildRoutineDdl({
        engine,
        schema: effectiveSchema,
        name,
        draft: routineDraft,
        includeDrop: engine === 'mysql',
      });
      mode = engine === 'mysql' ? 'script' : 'single';
    }

    if (!sqlToRun) return;
    setSaving(true);
    try {
      const res = await executeSqlWrite(
        {
          connId,
          generation,
          ownerId: `obj-designer:${kind}:${name}`,
          sql: sqlToRun,
          writeCapability: writeCapability ?? null,
          confirmedTargetName: name,
        },
        mode,
      );
      toast.success(res.message || `${KIND_SHORT[kind]}「${name}」已保存`);
      onSaved?.();
      await load(false);
    } catch (err) {
      const notice = writeNotice(err, true);
      if (notice) {
        setVerifyBeforeSave(notice.message);
        toast.warn(notice.message);
      } else toast.error(`保存失败: ${formatIpcError(err)}`);
    } finally {
      setSaving(false);
    }
  }, [
    connId,
    effectiveSchema,
    engine,
    generation,
    indexDraft,
    isDirty,
    isIndex,
    isRoutine,
    isTrigger,
    isView,
    kind,
    load,
    name,
    onSaved,
    readOnly,
    routineDraft,
    saving,
    verifyBeforeSave,
    triggerDraft,
    viewDraft,
    writeCapability,
  ]);

  // Shared streaming runner for both View Live Preview and Function/Procedure Run
  const runInlineQuery = useCallback(
    async (sqlToRun: string, title: string, limit: PageSize) => {
      if (!sqlToRun.trim()) return;
      if (!isTauriRuntime) {
        setPreview({
          open: true,
          loading: false,
          title,
          sqlExecuted: sqlToRun,
          columns: [],
          rows: [],
          totalRows: 0,
          elapsedMs: null,
          error: '当前非桌面运行时环境，无法直接流式执行查询',
        });
        return;
      }

      const seq = ++previewSeqRef.current;
      const startedAt = performance.now();
      setPreview({
        open: true,
        loading: true,
        title,
        sqlExecuted: sqlToRun,
        columns: [],
        rows: [],
        totalRows: 0,
        elapsedMs: null,
        error: null,
      });

      let accCols: string[] = [];
      let accRows: ValueEnvelopeV2[][] = [];
      const ownerId = `obj-preview:${connId}:${kind}:${name}`;

      try {
        await startQueryV1(
          {
            protocolVersion: QUERY_PROTOCOL_VERSION,
            connId,
            generation,
            ownerId,
            sql: sqlToRun,
            page: { mode: 'offset', limit },
            readOnly: isView,
            maxRowsPerChunk: 200,
          },
          (ev: QueryStreamEventV1) => {
            if (seq !== previewSeqRef.current) return;
            if (ev.event === 'chunk') {
              if (ev.columns.length > 0) accCols = ev.columns;
              if (ev.rows.length > 0) accRows = accRows.concat(ev.rows);
              void ackQueryV1({
                protocolVersion: QUERY_PROTOCOL_VERSION,
                taskId: ev.taskId,
                connId: ev.connId,
                generation: ev.connGeneration,
                ownerId,
                ackSeq: ev.seq,
              }).catch(() => {});
              setPreview((prev) => ({
                ...prev,
                columns: accCols,
                rows: accRows,
                totalRows: accRows.length,
              }));
            } else if (ev.event === 'terminal') {
              const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
              setPreview({
                open: true,
                loading: false,
                title,
                sqlExecuted: sqlToRun,
                columns: accCols,
                rows: accRows,
                totalRows: ev.totalRows || accRows.length,
                elapsedMs,
                error: ev.status === 'Failed' ? ev.reason || '查询执行失败' : null,
              });
            }
          },
        );
      } catch (err) {
        if (seq !== previewSeqRef.current) return;
        setPreview({
          open: true,
          loading: false,
          title,
          sqlExecuted: sqlToRun,
          columns: [],
          rows: [],
          totalRows: 0,
          elapsedMs: Math.max(1, Math.round(performance.now() - startedAt)),
          error: formatIpcError(err),
        });
      }
    },
    [connId, generation, isView, kind, name],
  );

  const handleRunViewPreview = useCallback(
    (overrideLimit?: PageSize) => {
      if (!isView || !viewDraft) return;
      const lim = overrideLimit ?? previewLimit;
      const previewSql = buildViewPreviewSql(engine, viewDraft.selectSql, lim);
      if (!previewSql) {
        toast.warn('视图定义 SQL 为空，无法预览');
        return;
      }
      void runInlineQuery(previewSql, '实时预览', lim);
    },
    [engine, isView, previewLimit, runInlineQuery, viewDraft],
  );

  const handleExplainView = useCallback(() => {
    if (!isView || !viewDraft || !onOpenInSqlConsole) return;
    const clean = viewDraft.selectSql.trim().replace(/;+\s*$/, '');
    if (!clean) return;
    const explainSql =
      engine === 'sqlite'
        ? `EXPLAIN QUERY PLAN\n${clean};`
        : engine === 'postgres'
          ? `EXPLAIN (ANALYZE, BUFFERS)\n${clean};`
          : `EXPLAIN\n${clean};`;
    onOpenInSqlConsole(explainSql, `解释 · ${name}`);
  }, [engine, isView, name, onOpenInSqlConsole, viewDraft]);

  const handleOpenRunRoutine = useCallback(() => {
    if (!isRoutine || !routineDraft) return;
    const inputParams = routineDraft.params.filter((p) => p.mode !== 'OUT');
    if (inputParams.length === 0) {
      const callSql = buildRoutineCallSql({
        engine,
        schema: effectiveSchema,
        name,
        routineKind,
        args: [],
      });
      void runInlineQuery(callSql, `运行结果 · ${name}()`, previewLimit);
      return;
    }
    setRunArgInputs((prev) =>
      inputParams.map((p) => {
        const existing = prev.find((x) => x.param.name === p.name);
        return (
          existing
            ? { ...existing, param: p }
            : { param: p, value: p.defaultValue || '', isNull: false, rawMode: false }
        );
      }),
    );
    setRunModalOpen(true);
  }, [effectiveSchema, engine, isRoutine, name, previewLimit, routineDraft, routineKind, runInlineQuery]);

  const computedCallSql = useMemo(() => {
    if (!isRoutine) return '';
    return buildRoutineCallSql({
      engine,
      schema: effectiveSchema,
      name,
      routineKind,
      args: runArgInputs,
    });
  }, [effectiveSchema, engine, isRoutine, name, routineKind, runArgInputs]);

  const handleExecuteRoutineCall = () => {
    setRunModalOpen(false);
    void runInlineQuery(computedCallSql, `运行结果 · ${name}`, previewLimit);
  };

  // Keyboard shortcuts: Cmd/Ctrl+S to save, Cmd/Ctrl+Shift+F to beautify
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isDirty) void handleSaveObject();
      } else if (e.shiftKey && e.key.toLowerCase() === 'f' && (isView || isTrigger || isRoutine)) {
        e.preventDefault();
        handleBeautify();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleBeautify, handleSaveObject, isDirty, isRoutine, isTrigger, isView]);

  const icon = isView ? (
    <IconEye size={13} />
  ) : isIndex ? (
    <IconKey size={13} />
  ) : isTrigger ? (
    <IconZap size={13} />
  ) : (
    <IconFileCode size={13} />
  );

  // Index columns mutations
  const handleAddIndexColumn = () => {
    if (!indexDraft || indexDraft.isPrimary) return;
    const used = new Set(indexDraft.columns.map((c) => c.name));
    const suggested = parentTableColumns.find((c) => !used.has(c)) ?? '';
    setIndexDraft({
      ...indexDraft,
      columns: [
        ...indexDraft.columns,
        {
          id: `icol-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          name: suggested,
          order: 'ASC',
          subPart: '',
        },
      ],
    });
  };

  const moveIndexColumn = (idx: number, delta: -1 | 1) => {
    if (!indexDraft) return;
    const target = idx + delta;
    if (target < 0 || target >= indexDraft.columns.length) return;
    const next = [...indexDraft.columns];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved!);
    setIndexDraft({ ...indexDraft, columns: next });
  };

  // Routine params mutations
  const handleAddRoutineParam = () => {
    if (!routineDraft) return;
    const nextIdx = routineDraft.params.length + 1;
    setRoutineDraft({
      ...routineDraft,
      params: [
        ...routineDraft.params,
        {
          id: `rparam-${Date.now()}-${nextIdx}`,
          mode: 'IN',
          name: `p_arg${nextIdx}`,
          dataType: engine === 'postgres' ? 'text' : 'VARCHAR(64)',
          defaultValue: '',
        },
      ],
    });
  };

  const moveRoutineParam = (idx: number, delta: -1 | 1) => {
    if (!routineDraft) return;
    const target = idx + delta;
    if (target < 0 || target >= routineDraft.params.length) return;
    const next = [...routineDraft.params];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved!);
    setRoutineDraft({ ...routineDraft, params: next });
  };

  const toggleTriggerEvent = (ev: TriggerEventOption) => {
    if (!triggerDraft || readOnly) return;
    if (engine === 'mysql') {
      setTriggerDraft({ ...triggerDraft, events: [ev] });
      return;
    }
    const exists = triggerDraft.events.includes(ev);
    if (exists && triggerDraft.events.length === 1) return; // keep at least one
    setTriggerDraft({
      ...triggerDraft,
      events: exists
        ? triggerDraft.events.filter((x) => x !== ev)
        : [...triggerDraft.events, ev],
    });
  };

  const canSaveKind =
    isView ||
    (isIndex && !indexDraft?.isPrimary) ||
    isTrigger ||
    (isRoutine && engine !== 'sqlite');

  return (
    <div className="rv-sql-workspace rv-obj-designer">
      {/* Navicat-style Single-Row Compact Toolbar */}
      <div className="rv-grid-toolbar is-table-bar rv-obj-toolbar">
        <div className="rv-grid-tb-group">
          <span className="rv-obj-title">
            <span className="rv-obj-title-icon">{icon}</span>
            <strong className="mono rv-truncate">{name}</strong>
            {isDirty && (
              <span className="rv-obj-dirty-dot" title="存在未保存的对象修改">
                ●
              </span>
            )}
          </span>

          <span className="rv-grid-tb-sep" aria-hidden="true" />

          {canSaveKind && (
            <button
              type="button"
              className={`rv-grid-tb-btn ${isDirty ? 'is-primary' : ''}`}
              disabled={!isDirty || saving || readOnly || !!verifyBeforeSave}
              onClick={() => void handleSaveObject()}
              title={
                readOnly
                  ? '当前连接为只读/生产锁定状态'
                  : isDirty
                    ? '保存对象更改 (Ctrl+S)'
                    : '暂无未保存更改'
              }
            >
              <IconSave size={12} />
              <span>{saving ? '保存中...' : '保存'}</span>
            </button>
          )}

          {isView && (
            <>
              <button
                type="button"
                className={`rv-grid-tb-btn ${preview.open ? 'is-active' : ''}`}
                disabled={loading || !viewDraft?.selectSql.trim()}
                onClick={() => {
                  if (preview.open && !preview.loading && !isDirty) {
                    setPreview((p) => ({ ...p, open: false }));
                  } else {
                    handleRunViewPreview();
                  }
                }}
                title="即时执行当前定义 SQL 预览前 100 行结果（无需先保存）"
              >
                <IconPlay size={11} />
                <span>{preview.loading ? '预览中...' : '预览'}</span>
              </button>
              <button
                type="button"
                className="rv-grid-tb-btn"
                disabled={!viewDraft?.selectSql.trim()}
                onClick={handleBeautify}
                title="格式化/美化定义 SQL (Ctrl+Shift+F)"
              >
                <IconSparkles size={12} />
                <span>美化 SQL</span>
              </button>
              {onOpenInSqlConsole && (
                <button
                  type="button"
                  className="rv-grid-tb-btn"
                  disabled={!viewDraft?.selectSql.trim()}
                  onClick={handleExplainView}
                  title="在 SQL 控制台执行 EXPLAIN 分析视图查询计划"
                >
                  <IconActivity size={12} />
                  <span>解释</span>
                </button>
              )}
            </>
          )}

          {isRoutine && (
            <>
              <button
                type="button"
                className={`rv-grid-tb-btn ${preview.open ? 'is-active' : ''}`}
                disabled={loading || engine === 'sqlite'}
                onClick={handleOpenRunRoutine}
                title="输入参数并运行该函数 / 存储过程"
              >
                <IconPlay size={11} />
                <span>{preview.loading ? '运行中...' : '运行'}</span>
              </button>
              <button
                type="button"
                className="rv-grid-tb-btn"
                disabled={!routineDraft?.bodySql.trim()}
                onClick={handleBeautify}
                title="格式化函数/过程定义体 (Ctrl+Shift+F)"
              >
                <IconSparkles size={12} />
                <span>美化 SQL</span>
              </button>
            </>
          )}

          {isTrigger && (
            <button
              type="button"
              className="rv-grid-tb-btn"
              disabled={!triggerDraft?.bodySql.trim()}
              onClick={handleBeautify}
              title="格式化触发器定义体 (Ctrl+Shift+F)"
            >
              <IconSparkles size={12} />
              <span>美化 SQL</span>
            </button>
          )}

          {(isIndex || isTrigger) && parentTableName && onOpenTable && (
            <button
              type="button"
              className="rv-grid-tb-btn"
              onClick={() => onOpenTable(parentTableName)}
              title={`打开所属表 ${parentTableName}`}
            >
              <IconTable size={12} />
              <span>所属表</span>
            </button>
          )}
        </div>

        <div className="rv-grid-tb-group">
          {isView && onOpenViewData && (
            <button
              type="button"
              className="rv-grid-tb-btn"
              onClick={() => onOpenViewData(name)}
              title="在新标签页中完整浏览视图数据"
            >
              <IconTable size={12} />
              <span>浏览数据</span>
            </button>
          )}
          {onOpenInSqlConsole && (
            <button
              type="button"
              className="rv-grid-tb-btn"
              disabled={!livePreviewDdl}
              onClick={() => livePreviewDdl && onOpenInSqlConsole(livePreviewDdl, `DDL · ${name}`)}
              title="在 SQL 控制台打开完整 DDL"
            >
              <IconTerminal size={12} />
              <span>控制台</span>
            </button>
          )}
          <button
            type="button"
            className="rv-grid-tb-btn"
            disabled={!livePreviewDdl}
            onClick={() => {
              if (!livePreviewDdl) return;
              void navigator.clipboard
                ?.writeText(livePreviewDdl)
                .then(() => toast.success(`已复制 ${name} 的 DDL`));
            }}
            title="复制完整 DDL"
          >
            <IconCopy size={12} />
            <span>复制 DDL</span>
          </button>
          <button
            type="button"
            className="rv-grid-tb-btn is-icon-only"
            disabled={loading}
            onClick={() => void load(true)}
            title="刷新当前对象定义"
            aria-label="刷新当前对象定义"
          >
            <IconRefresh size={12} />
          </button>
          {verifyBeforeSave && <span role="alert" className="rv-error-banner">{verifyBeforeSave}</span>}
          {onRequestDrop && detail && (
            <>
              <span className="rv-grid-tb-sep" aria-hidden="true" />
              <button
                type="button"
                className="rv-grid-tb-btn is-danger"
                onClick={() => onRequestDrop(detail)}
                title={`删除 ${KIND_SHORT[kind]} ${name}`}
              >
                <IconTrash size={12} />
                <span>删除</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Navicat-style Sub-Tab Bar per Object Kind */}
      <div className="rv-obj-subtabs" role="tablist">
        {isView && (
          <>
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === 'definition'}
              className={`rv-obj-subtab ${viewTab === 'definition' ? 'is-active' : ''}`}
              onClick={() => setViewTab('definition')}
            >
              <IconCode size={12} />
              <span>定义</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === 'advanced'}
              className={`rv-obj-subtab ${viewTab === 'advanced' ? 'is-active' : ''}`}
              onClick={() => setViewTab('advanced')}
            >
              <IconSettings size={12} />
              <span>高级</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === 'columns'}
              className={`rv-obj-subtab ${viewTab === 'columns' ? 'is-active' : ''}`}
              onClick={() => setViewTab('columns')}
            >
              <IconColumns size={12} />
              <span>字段</span>
              <span className="rv-obj-subtab-count mono">{viewColumns.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewTab === 'sql_preview'}
              className={`rv-obj-subtab ${viewTab === 'sql_preview' ? 'is-active' : ''}`}
              onClick={() => setViewTab('sql_preview')}
            >
              <IconFileCode size={12} />
              <span>SQL 预览</span>
            </button>
          </>
        )}

        {isIndex && (
          <>
            <button
              type="button"
              role="tab"
              aria-selected={indexTab === 'general'}
              className={`rv-obj-subtab ${indexTab === 'general' ? 'is-active' : ''}`}
              onClick={() => setIndexTab('general')}
            >
              <IconColumns size={12} />
              <span>字段与配置</span>
              <span className="rv-obj-subtab-count mono">{indexDraft?.columns.length ?? 0}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={indexTab === 'sql_preview'}
              className={`rv-obj-subtab ${indexTab === 'sql_preview' ? 'is-active' : ''}`}
              onClick={() => setIndexTab('sql_preview')}
            >
              <IconFileCode size={12} />
              <span>SQL 预览</span>
            </button>
          </>
        )}

        {isTrigger && (
          <>
            <button
              type="button"
              role="tab"
              aria-selected={triggerTab === 'definition'}
              className={`rv-obj-subtab ${triggerTab === 'definition' ? 'is-active' : ''}`}
              onClick={() => setTriggerTab('definition')}
            >
              <IconCode size={12} />
              <span>定义</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={triggerTab === 'advanced'}
              className={`rv-obj-subtab ${triggerTab === 'advanced' ? 'is-active' : ''}`}
              onClick={() => setTriggerTab('advanced')}
            >
              <IconSettings size={12} />
              <span>高级</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={triggerTab === 'sql_preview'}
              className={`rv-obj-subtab ${triggerTab === 'sql_preview' ? 'is-active' : ''}`}
              onClick={() => setTriggerTab('sql_preview')}
            >
              <IconFileCode size={12} />
              <span>SQL 预览</span>
            </button>
          </>
        )}

        {isRoutine && (
          <>
            <button
              type="button"
              role="tab"
              aria-selected={routineTab === 'definition'}
              className={`rv-obj-subtab ${routineTab === 'definition' ? 'is-active' : ''}`}
              onClick={() => setRoutineTab('definition')}
            >
              <IconCode size={12} />
              <span>定义</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={routineTab === 'parameters'}
              className={`rv-obj-subtab ${routineTab === 'parameters' ? 'is-active' : ''}`}
              onClick={() => setRoutineTab('parameters')}
            >
              <IconList size={12} />
              <span>参数</span>
              <span className="rv-obj-subtab-count mono">{routineDraft?.params.length ?? 0}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={routineTab === 'options'}
              className={`rv-obj-subtab ${routineTab === 'options' ? 'is-active' : ''}`}
              onClick={() => setRoutineTab('options')}
            >
              <IconSettings size={12} />
              <span>选项</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={routineTab === 'sql_preview'}
              className={`rv-obj-subtab ${routineTab === 'sql_preview' ? 'is-active' : ''}`}
              onClick={() => setRoutineTab('sql_preview')}
            >
              <IconFileCode size={12} />
              <span>SQL 预览</span>
            </button>
          </>
        )}
      </div>

      {error && <div className="rv-error-banner mono">{error}</div>}

      {/* Main Workspace Area */}
      <div className="rv-obj-body">
        {loading && !detail ? (
          <div className="rv-grid-empty rv-grid-empty-centered">
            正在读取 {name} 的定义与元数据...
          </div>
        ) : detail ? (
          <>
            <div className="rv-obj-main-pane">
              {/* ================= 1. VIEW DESIGNER ================= */}
              {isView && viewDraft && (
                <>
                  {viewTab === 'definition' && (
                    <div className="rv-obj-editor-wrap">
                      <SqlEditor
                        ref={defEditorRef}
                        value={viewDraft.selectSql}
                        engine={engine}
                        schemaSnapshot={schemaSnapshot}
                        readOnly={readOnly}
                        placeholder="输入视图的 SELECT 定义语句（按 Ctrl+Enter 即时预览结果，Ctrl+S 保存视图）..."
                        onChange={(next) =>
                          setViewDraft((prev) => (prev ? { ...prev, selectSql: next } : prev))
                        }
                        onRunShortcut={() => handleRunViewPreview()}
                      />
                    </div>
                  )}

                  {viewTab === 'advanced' && (
                    <div className="rv-obj-panel-scroll">
                      <div className="rv-obj-adv-card">
                        <div className="rv-obj-adv-head">
                          <strong>视图高级选项</strong>
                          <span className="rv-muted mono">
                            {engine.toUpperCase()} · {viewDraft.isMaterialized ? 'MATERIALIZED VIEW' : 'VIEW'}
                          </span>
                        </div>

                        {engine === 'mysql' ? (
                          <div className="rv-obj-adv-form">
                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>算法 (Algorithm)</span>
                                <small>决定 MySQL 处理视图查询的合并策略</small>
                              </div>
                              <CustomSelect
                                className="mono"
                                style={{ width: 230 }}
                                ariaLabel="视图算法"
                                disabled={readOnly}
                                value={viewDraft.algorithm}
                                options={[
                                  { value: 'UNDEFINED', label: 'UNDEFINED（自动选择）' },
                                  { value: 'MERGE', label: 'MERGE（合并到外层查询）' },
                                  { value: 'TEMPTABLE', label: 'TEMPTABLE（物化临时表）' },
                                ]}
                                onChange={(v) =>
                                  setViewDraft((prev) =>
                                    prev ? { ...prev, algorithm: v as MysqlViewAlgorithm } : prev,
                                  )
                                }
                              />
                            </div>

                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>定义者 (Definer)</span>
                                <small>留空则由服务端自动使用 CURRENT_USER</small>
                              </div>
                              <input
                                className="rv-input mono"
                                style={{ width: 230, height: 27 }}
                                disabled={readOnly}
                                placeholder="`root`@`localhost`"
                                value={viewDraft.definer}
                                onChange={(e) =>
                                  setViewDraft((prev) =>
                                    prev ? { ...prev, definer: e.target.value } : prev,
                                  )
                                }
                              />
                            </div>

                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>SQL 安全性 (SQL Security)</span>
                                <small>决定执行视图时的权限校验上下文</small>
                              </div>
                              <CustomSelect
                                className="mono"
                                style={{ width: 230 }}
                                ariaLabel="SQL 安全性"
                                disabled={readOnly}
                                value={viewDraft.sqlSecurity}
                                options={[
                                  { value: 'DEFINER', label: 'DEFINER（定义者权限）' },
                                  { value: 'INVOCATOR', label: 'INVOCATOR（调用者权限）' },
                                ]}
                                onChange={(v) =>
                                  setViewDraft((prev) =>
                                    prev ? { ...prev, sqlSecurity: v as MysqlViewSecurity } : prev,
                                  )
                                }
                              />
                            </div>

                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>检查选项 (Check Option)</span>
                                <small>约束通过可更新视图写入的行是否必须满足 WHERE</small>
                              </div>
                              <CustomSelect
                                className="mono"
                                style={{ width: 230 }}
                                ariaLabel="检查选项"
                                disabled={readOnly}
                                value={viewDraft.checkOption}
                                options={[
                                  { value: 'NONE', label: '无 (NONE)' },
                                  { value: 'CASCADED', label: 'CASCADED（级联检查）' },
                                  { value: 'LOCAL', label: 'LOCAL（仅当前视图）' },
                                ]}
                                onChange={(v) =>
                                  setViewDraft((prev) =>
                                    prev ? { ...prev, checkOption: v as ViewCheckOption } : prev,
                                  )
                                }
                              />
                            </div>
                          </div>
                        ) : engine === 'postgres' ? (
                          <div className="rv-obj-adv-form">
                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>视图类型</span>
                                <small>普通视图支持 CREATE OR REPLACE，物化视图保存时重建</small>
                              </div>
                              <span className="rv-status-pill mono">
                                {viewDraft.isMaterialized ? 'MATERIALIZED VIEW' : 'STANDARD VIEW'}
                              </span>
                            </div>
                            {!viewDraft.isMaterialized && (
                              <div className="rv-obj-adv-row">
                                <div className="rv-obj-adv-label">
                                  <span>检查选项 (Check Option)</span>
                                  <small>限制通过视图 INSERT / UPDATE 的数据范围</small>
                                </div>
                                <CustomSelect
                                  className="mono"
                                  style={{ width: 230 }}
                                  ariaLabel="检查选项"
                                  disabled={readOnly}
                                  value={viewDraft.checkOption}
                                  options={[
                                    { value: 'NONE', label: '无 (NONE)' },
                                    { value: 'LOCAL', label: 'LOCAL' },
                                    { value: 'CASCADED', label: 'CASCADED' },
                                  ]}
                                  onChange={(v) =>
                                    setViewDraft((prev) =>
                                      prev ? { ...prev, checkOption: v as ViewCheckOption } : prev,
                                    )
                                  }
                                />
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="rv-obj-adv-empty">
                            SQLite 视图不支持 Algorithm / Definer / Check Option 等扩展选项；保存修改时将自动通过{' '}
                            <code>DROP VIEW + CREATE VIEW</code> 重建。
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {viewTab === 'columns' && (
                    <div className="rv-obj-panel-scroll">
                      <table className="rv-schema-table rv-obj-cols-table">
                        <thead>
                          <tr>
                            <th style={{ width: 46, textAlign: 'center' }}>#</th>
                            <th style={{ width: '32%' }}>字段名</th>
                            <th style={{ width: '26%' }}>数据类型</th>
                            <th style={{ width: 92, textAlign: 'center' }}>允许 NULL</th>
                            <th>来源说明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {viewColumns.length === 0 ? (
                            <tr>
                              <td
                                colSpan={5}
                                style={{ textAlign: 'center', padding: 24, color: 'var(--text-muted)' }}
                              >
                                暂未解析出视图输出字段
                              </td>
                            </tr>
                          ) : (
                            viewColumns.map((col, idx) => (
                              <tr key={`${col.name}-${idx}`}>
                                <td className="mono rv-muted" style={{ textAlign: 'center' }}>
                                  {idx + 1}
                                </td>
                                <td className="mono">
                                  <button
                                    type="button"
                                    className="rv-obj-col-copy"
                                    title="点击复制字段名"
                                    onClick={() =>
                                      void navigator.clipboard
                                        ?.writeText(col.name)
                                        .then(() => toast.success(`已复制字段名 ${col.name}`))
                                    }
                                  >
                                    <span>{col.name}</span>
                                  </button>
                                </td>
                                <td className="mono rv-muted">{col.dataType}</td>
                                <td style={{ textAlign: 'center' }}>
                                  {col.inferred ? (
                                    <span className="rv-muted">—</span>
                                  ) : col.nullable ? (
                                    <span className="rv-muted mono">YES</span>
                                  ) : (
                                    <span className="mono" style={{ color: 'var(--accent-text)' }}>
                                      NOT NULL
                                    </span>
                                  )}
                                </td>
                                <td className="mono rv-muted rv-truncate" style={{ maxWidth: 260 }}>
                                  {col.inferred ? col.expression : '服务端 Schema 元数据'}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {viewTab === 'sql_preview' && (
                    <div className="rv-obj-editor-wrap">
                      <SqlEditor value={livePreviewDdl} engine={engine} readOnly onChange={() => {}} />
                    </div>
                  )}
                </>
              )}

              {/* ================= 2. INDEX DESIGNER ================= */}
              {isIndex && indexDraft && (
                <>
                  {indexTab === 'general' && (
                    <div className="rv-obj-panel-scroll">
                      <div className="rv-obj-designer-stack">
                        {indexDraft.isPrimary && (
                          <div className="rv-info-banner" style={{ fontSize: 12 }}>
                            主键索引（PRIMARY KEY）由表结构统一管理，此处以只读方式展示；如需变更主键请打开所属表设计器。
                          </div>
                        )}

                        {/* Navicat-style Index General Properties Card */}
                        <div className="rv-obj-adv-card" style={{ maxWidth: 'none' }}>
                          <div className="rv-obj-adv-head">
                            <strong>索引属性</strong>
                            <span className="rv-muted mono">
                              {engine.toUpperCase()} · {indexDraft.tableName || '—'}
                            </span>
                          </div>
                          <div className="rv-obj-form-grid">
                            <label className="rv-obj-field">
                              <span>所属表</span>
                              <input
                                className="rv-input mono"
                                style={{ height: 27 }}
                                disabled
                                value={indexDraft.tableName}
                              />
                            </label>

                            <label className="rv-obj-field">
                              <span>索引类型 (Index Type)</span>
                              <CustomSelect
                                className="mono"
                                ariaLabel="索引类型"
                                disabled={readOnly || indexDraft.isPrimary}
                                value={indexDraft.indexType}
                                options={
                                  indexDraft.isPrimary
                                    ? [{ value: 'PRIMARY', label: 'PRIMARY KEY' }]
                                    : engine === 'mysql'
                                      ? [
                                          { value: 'NORMAL', label: 'NORMAL（普通索引）' },
                                          { value: 'UNIQUE', label: 'UNIQUE（唯一索引）' },
                                          { value: 'FULLTEXT', label: 'FULLTEXT（全文索引）' },
                                          { value: 'SPATIAL', label: 'SPATIAL（空间索引）' },
                                        ]
                                      : [
                                          { value: 'NORMAL', label: 'NORMAL（普通索引）' },
                                          { value: 'UNIQUE', label: 'UNIQUE（唯一索引）' },
                                        ]
                                }
                                onChange={(v) =>
                                  setIndexDraft((prev) =>
                                    prev ? { ...prev, indexType: v as IndexKindOption } : prev,
                                  )
                                }
                              />
                            </label>

                            <label className="rv-obj-field">
                              <span>索引方法 (Index Method)</span>
                              {engine === 'sqlite' ? (
                                <input
                                  className="rv-input mono"
                                  style={{ height: 27 }}
                                  disabled
                                  value="BTREE (SQLite 默认)"
                                />
                              ) : (
                                <CustomSelect
                                  className="mono"
                                  ariaLabel="索引方法"
                                  disabled={
                                    readOnly ||
                                    indexDraft.isPrimary ||
                                    indexDraft.indexType === 'FULLTEXT' ||
                                    indexDraft.indexType === 'SPATIAL'
                                  }
                                  value={indexDraft.method || 'BTREE'}
                                  options={(engine === 'postgres'
                                    ? PG_INDEX_METHODS
                                    : MYSQL_INDEX_METHODS
                                  ).map((m) => ({ value: m, label: m }))}
                                  onChange={(v) =>
                                    setIndexDraft((prev) => (prev ? { ...prev, method: v } : prev))
                                  }
                                />
                              )}
                            </label>

                            {engine !== 'mysql' && (
                              <label className="rv-obj-field">
                                <span>部分索引条件 (WHERE)</span>
                                <input
                                  className="rv-input mono"
                                  style={{ height: 27 }}
                                  disabled={readOnly || indexDraft.isPrimary}
                                  placeholder="例如 status = 'PAID'"
                                  value={indexDraft.whereClause}
                                  onChange={(e) =>
                                    setIndexDraft((prev) =>
                                      prev ? { ...prev, whereClause: e.target.value } : prev,
                                    )
                                  }
                                />
                              </label>
                            )}

                            {engine !== 'sqlite' && (
                              <label className="rv-obj-field">
                                <span>备注 (Comment)</span>
                                <input
                                  className="rv-input"
                                  style={{ height: 27 }}
                                  disabled={readOnly || indexDraft.isPrimary}
                                  placeholder="说明该索引服务的查询场景..."
                                  value={indexDraft.comment}
                                  onChange={(e) =>
                                    setIndexDraft((prev) =>
                                      prev ? { ...prev, comment: e.target.value } : prev,
                                    )
                                  }
                                />
                              </label>
                            )}
                          </div>
                        </div>

                        {/* Navicat-style Indexed Columns Grid */}
                        <div className="rv-obj-adv-card" style={{ maxWidth: 'none' }}>
                          <div className="rv-obj-adv-head">
                            <strong>索引字段顺序（联合索引按最左前缀生效）</strong>
                            {!indexDraft.isPrimary && !readOnly && (
                              <button
                                type="button"
                                className="rv-grid-tb-btn is-primary"
                                onClick={handleAddIndexColumn}
                              >
                                <IconPlus size={11} />
                                <span>添加字段</span>
                              </button>
                            )}
                          </div>

                          <table className="rv-schema-table">
                            <thead>
                              <tr>
                                <th style={{ width: 44, textAlign: 'center' }}>#</th>
                                <th>字段名</th>
                                <th style={{ width: 120 }}>排序方向</th>
                                {engine === 'mysql' && <th style={{ width: 120 }}>前缀长度</th>}
                                {!indexDraft.isPrimary && !readOnly && (
                                  <th style={{ width: 92, textAlign: 'center' }}>操作</th>
                                )}
                              </tr>
                            </thead>
                            <tbody>
                              {indexDraft.columns.length === 0 ? (
                                <tr>
                                  <td
                                    colSpan={engine === 'mysql' ? 5 : 4}
                                    style={{ textAlign: 'center', padding: 20, color: 'var(--text-muted)' }}
                                  >
                                    暂无索引字段，点击右上角「添加字段」配置
                                  </td>
                                </tr>
                              ) : (
                                indexDraft.columns.map((col, idx) => (
                                  <tr key={col.id}>
                                    <td className="mono rv-muted" style={{ textAlign: 'center' }}>
                                      {idx + 1}
                                    </td>
                                    <td>
                                      {parentTableColumns.length > 0 && !indexDraft.isPrimary && !readOnly ? (
                                        <CustomSelect
                                          size="sm"
                                          className="mono"
                                          style={{ width: '100%' }}
                                          ariaLabel="选择索引字段"
                                          value={col.name}
                                          options={[
                                            ...(!parentTableColumns.includes(col.name) && col.name
                                              ? [{ value: col.name, label: col.name }]
                                              : []),
                                            ...parentTableColumns.map((tc) => ({
                                              value: tc,
                                              label: tc,
                                            })),
                                          ]}
                                          onChange={(v) =>
                                            setIndexDraft((prev) =>
                                              prev
                                                ? {
                                                    ...prev,
                                                    columns: prev.columns.map((c) =>
                                                      c.id === col.id ? { ...c, name: v } : c,
                                                    ),
                                                  }
                                                : prev,
                                            )
                                          }
                                        />
                                      ) : (
                                        <input
                                          className="rv-input mono"
                                          style={{ width: '100%', height: 24, fontSize: 11.5 }}
                                          disabled={readOnly || indexDraft.isPrimary}
                                          value={col.name}
                                          placeholder="字段名"
                                          onChange={(e) =>
                                            setIndexDraft((prev) =>
                                              prev
                                                ? {
                                                    ...prev,
                                                    columns: prev.columns.map((c) =>
                                                      c.id === col.id
                                                        ? { ...c, name: e.target.value }
                                                        : c,
                                                    ),
                                                  }
                                                : prev,
                                            )
                                          }
                                        />
                                      )}
                                    </td>
                                    <td>
                                      <CustomSelect
                                        size="sm"
                                        className="mono"
                                        style={{ width: 96 }}
                                        ariaLabel="排序方向"
                                        disabled={readOnly || indexDraft.isPrimary}
                                        value={col.order}
                                        options={[
                                          { value: 'ASC', label: 'ASC' },
                                          { value: 'DESC', label: 'DESC' },
                                        ]}
                                        onChange={(v) =>
                                          setIndexDraft((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  columns: prev.columns.map((c) =>
                                                    c.id === col.id
                                                      ? { ...c, order: v as 'ASC' | 'DESC' }
                                                      : c,
                                                  ),
                                                }
                                              : prev,
                                          )
                                        }
                                      />
                                    </td>
                                    {engine === 'mysql' && (
                                      <td>
                                        <input
                                          className="rv-input mono"
                                          style={{ width: 88, height: 24, fontSize: 11.5 }}
                                          disabled={readOnly || indexDraft.isPrimary}
                                          placeholder="可选"
                                          value={col.subPart}
                                          onChange={(e) =>
                                            setIndexDraft((prev) =>
                                              prev
                                                ? {
                                                    ...prev,
                                                    columns: prev.columns.map((c) =>
                                                      c.id === col.id
                                                        ? { ...c, subPart: e.target.value }
                                                        : c,
                                                    ),
                                                  }
                                                : prev,
                                            )
                                          }
                                        />
                                      </td>
                                    )}
                                    {!indexDraft.isPrimary && !readOnly && (
                                      <td style={{ textAlign: 'center' }}>
                                        <div style={{ display: 'inline-flex', gap: 2 }}>
                                          <button
                                            type="button"
                                            className="rv-icon-btn-xs"
                                            disabled={idx === 0}
                                            title="上移"
                                            onClick={() => moveIndexColumn(idx, -1)}
                                          >
                                            ↑
                                          </button>
                                          <button
                                            type="button"
                                            className="rv-icon-btn-xs"
                                            disabled={idx === indexDraft.columns.length - 1}
                                            title="下移"
                                            onClick={() => moveIndexColumn(idx, 1)}
                                          >
                                            ↓
                                          </button>
                                          <button
                                            type="button"
                                            className="rv-icon-btn-xs"
                                            title="移除字段"
                                            onClick={() =>
                                              setIndexDraft((prev) =>
                                                prev
                                                  ? {
                                                      ...prev,
                                                      columns: prev.columns.filter(
                                                        (c) => c.id !== col.id,
                                                      ),
                                                    }
                                                  : prev,
                                              )
                                            }
                                          >
                                            <IconX size={11} />
                                          </button>
                                        </div>
                                      </td>
                                    )}
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  )}

                  {indexTab === 'sql_preview' && (
                    <div className="rv-obj-editor-wrap">
                      <SqlEditor value={livePreviewDdl} engine={engine} readOnly onChange={() => {}} />
                    </div>
                  )}
                </>
              )}

              {/* ================= 3. TRIGGER DESIGNER ================= */}
              {isTrigger && triggerDraft && (
                <>
                  {triggerTab === 'definition' && (
                    <div className="rv-obj-trigger-layout">
                      {/* Navicat-style Compact Trigger Rules Strip right above the Definition Editor */}
                      <div className="rv-obj-rule-strip">
                        <div className="rv-obj-rule-item">
                          <span className="rv-muted">表</span>
                          {allTableNames.length > 0 && !readOnly ? (
                            <CustomSelect
                              size="sm"
                              className="mono"
                              style={{ width: 136 }}
                              ariaLabel="触发器所属表"
                              value={triggerDraft.tableName}
                              options={[
                                ...(!allTableNames.includes(triggerDraft.tableName) &&
                                triggerDraft.tableName
                                  ? [{ value: triggerDraft.tableName, label: triggerDraft.tableName }]
                                  : []),
                                ...allTableNames.map((t) => ({ value: t, label: t })),
                              ]}
                              onChange={(v) =>
                                setTriggerDraft((prev) => (prev ? { ...prev, tableName: v } : prev))
                              }
                            />
                          ) : (
                            <span className="mono" style={{ fontWeight: 600 }}>
                              {triggerDraft.tableName || '—'}
                            </span>
                          )}
                        </div>

                        <span className="rv-grid-tb-sep" aria-hidden="true" />

                        <div className="rv-obj-rule-item">
                          <span className="rv-muted">时机</span>
                          <CustomSelect
                            size="sm"
                            className="mono"
                            style={{ width: 108 }}
                            ariaLabel="触发时机"
                            disabled={readOnly}
                            value={triggerDraft.timing}
                            options={
                              engine === 'mysql'
                                ? [
                                    { value: 'BEFORE', label: 'BEFORE' },
                                    { value: 'AFTER', label: 'AFTER' },
                                  ]
                                : [
                                    { value: 'BEFORE', label: 'BEFORE' },
                                    { value: 'AFTER', label: 'AFTER' },
                                    { value: 'INSTEAD OF', label: 'INSTEAD OF' },
                                  ]
                            }
                            onChange={(v) =>
                              setTriggerDraft((prev) =>
                                prev ? { ...prev, timing: v as TriggerTimingOption } : prev,
                              )
                            }
                          />
                        </div>

                        <span className="rv-grid-tb-sep" aria-hidden="true" />

                        <div className="rv-obj-rule-item">
                          <span className="rv-muted">事件</span>
                          <div className="rv-obj-event-chips">
                            {(['INSERT', 'UPDATE', 'DELETE'] as TriggerEventOption[]).map((ev) => {
                              const active = triggerDraft.events.includes(ev);
                              return (
                                <button
                                  key={ev}
                                  type="button"
                                  disabled={readOnly}
                                  className={`rv-obj-event-chip mono ${active ? 'is-active' : ''}`}
                                  onClick={() => toggleTriggerEvent(ev)}
                                >
                                  {ev}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <span className="rv-grid-tb-sep" aria-hidden="true" />

                        <span className="rv-muted mono" style={{ fontSize: 11 }}>
                          FOR EACH {triggerDraft.granularity}
                        </span>
                      </div>

                      <div className="rv-obj-editor-wrap">
                        <SqlEditor
                          ref={defEditorRef}
                          value={triggerDraft.bodySql}
                          engine={engine}
                          schemaSnapshot={schemaSnapshot}
                          readOnly={readOnly}
                          placeholder="输入触发器执行体（如 BEGIN ... END 或 EXECUTE FUNCTION ...）..."
                          onChange={(next) =>
                            setTriggerDraft((prev) => (prev ? { ...prev, bodySql: next } : prev))
                          }
                        />
                      </div>
                    </div>
                  )}

                  {triggerTab === 'advanced' && (
                    <div className="rv-obj-panel-scroll">
                      <div className="rv-obj-adv-card">
                        <div className="rv-obj-adv-head">
                          <strong>触发器高级选项</strong>
                          <span className="rv-muted mono">
                            {engine.toUpperCase()} · TRIGGER
                          </span>
                        </div>
                        <div className="rv-obj-adv-form">
                          {engine === 'mysql' && (
                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>定义者 (Definer)</span>
                                <small>留空则由服务端使用 CURRENT_USER</small>
                              </div>
                              <input
                                className="rv-input mono"
                                style={{ width: 230, height: 27 }}
                                disabled={readOnly}
                                placeholder="`root`@`localhost`"
                                value={triggerDraft.definer}
                                onChange={(e) =>
                                  setTriggerDraft((prev) =>
                                    prev ? { ...prev, definer: e.target.value } : prev,
                                  )
                                }
                              />
                            </div>
                          )}

                          {engine === 'postgres' && (
                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>触发粒度 (For Each)</span>
                                <small>按每行触发或按每条语句触发</small>
                              </div>
                              <CustomSelect
                                className="mono"
                                style={{ width: 230 }}
                                ariaLabel="触发粒度"
                                disabled={readOnly}
                                value={triggerDraft.granularity}
                                options={[
                                  { value: 'ROW', label: 'FOR EACH ROW（行级）' },
                                  { value: 'STATEMENT', label: 'FOR EACH STATEMENT（语句级）' },
                                ]}
                                onChange={(v) =>
                                  setTriggerDraft((prev) =>
                                    prev
                                      ? { ...prev, granularity: v as TriggerGranularity }
                                      : prev,
                                  )
                                }
                              />
                            </div>
                          )}

                          {engine !== 'mysql' && (
                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>触发条件 (WHEN)</span>
                                <small>可选布尔表达式，仅满足条件时执行触发器体</small>
                              </div>
                              <input
                                className="rv-input mono"
                                style={{ width: 260, height: 27 }}
                                disabled={readOnly}
                                placeholder="例如 OLD.status IS DISTINCT FROM NEW.status"
                                value={triggerDraft.whenClause}
                                onChange={(e) =>
                                  setTriggerDraft((prev) =>
                                    prev ? { ...prev, whenClause: e.target.value } : prev,
                                  )
                                }
                              />
                            </div>
                          )}

                          <div className="rv-obj-adv-row">
                            <div className="rv-obj-adv-label">
                              <span>保存策略说明</span>
                              <small>
                                修改触发器保存时将执行 DROP TRIGGER IF EXISTS + CREATE TRIGGER 重建
                              </small>
                            </div>
                            <span className="rv-status-pill mono">DROP + CREATE</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {triggerTab === 'sql_preview' && (
                    <div className="rv-obj-editor-wrap">
                      <SqlEditor value={livePreviewDdl} engine={engine} readOnly onChange={() => {}} />
                    </div>
                  )}
                </>
              )}

              {/* ================= 4. FUNCTION / PROCEDURE DESIGNER ================= */}
              {isRoutine && routineDraft && (
                <>
                  {routineTab === 'definition' && (
                    <div className="rv-obj-editor-wrap">
                      <SqlEditor
                        ref={defEditorRef}
                        value={routineDraft.bodySql}
                        engine={engine}
                        schemaSnapshot={schemaSnapshot}
                        readOnly={readOnly || engine === 'sqlite'}
                        placeholder="输入函数 / 存储过程体（如 BEGIN ... END），按 Ctrl+S 保存..."
                        onChange={(next) =>
                          setRoutineDraft((prev) => (prev ? { ...prev, bodySql: next } : prev))
                        }
                        onRunShortcut={handleOpenRunRoutine}
                      />
                    </div>
                  )}

                  {routineTab === 'parameters' && (
                    <div className="rv-obj-panel-scroll">
                      <div className="rv-obj-designer-stack">
                        {routineKind === 'function' && (
                          <div className="rv-obj-adv-card" style={{ maxWidth: 'none' }}>
                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>返回类型 (RETURNS)</span>
                                <small>函数返回值的数据类型，如 DECIMAL(14,2)、VARCHAR(64)、INT</small>
                              </div>
                              <input
                                className="rv-input mono"
                                style={{ width: 240, height: 27 }}
                                disabled={readOnly || engine === 'sqlite'}
                                value={routineDraft.returnType}
                                placeholder="DECIMAL(14,2)"
                                onChange={(e) =>
                                  setRoutineDraft((prev) =>
                                    prev ? { ...prev, returnType: e.target.value } : prev,
                                  )
                                }
                              />
                            </div>
                          </div>
                        )}

                        <div className="rv-obj-adv-card" style={{ maxWidth: 'none' }}>
                          <div className="rv-obj-adv-head">
                            <strong>参数列表 (Parameters)</strong>
                            {!readOnly && engine !== 'sqlite' && (
                              <button
                                type="button"
                                className="rv-grid-tb-btn is-primary"
                                onClick={handleAddRoutineParam}
                              >
                                <IconPlus size={11} />
                                <span>添加参数</span>
                              </button>
                            )}
                          </div>

                          <table className="rv-schema-table">
                            <thead>
                              <tr>
                                <th style={{ width: 44, textAlign: 'center' }}>#</th>
                                <th style={{ width: 108 }}>模式</th>
                                <th style={{ width: '30%' }}>参数名</th>
                                <th>数据类型</th>
                                {engine === 'postgres' && <th style={{ width: '20%' }}>默认值</th>}
                                {!readOnly && engine !== 'sqlite' && (
                                  <th style={{ width: 92, textAlign: 'center' }}>操作</th>
                                )}
                              </tr>
                            </thead>
                            <tbody>
                              {routineDraft.params.length === 0 ? (
                                <tr>
                                  <td
                                    colSpan={engine === 'postgres' ? 6 : 5}
                                    style={{ textAlign: 'center', padding: 22, color: 'var(--text-muted)' }}
                                  >
                                    无输入参数（点击右上角「添加参数」可新增）
                                  </td>
                                </tr>
                              ) : (
                                routineDraft.params.map((p, idx) => (
                                  <tr key={p.id}>
                                    <td className="mono rv-muted" style={{ textAlign: 'center' }}>
                                      {idx + 1}
                                    </td>
                                    <td>
                                      <CustomSelect
                                        size="sm"
                                        className="mono"
                                        style={{ width: 88 }}
                                        ariaLabel="参数模式"
                                        disabled={
                                          readOnly ||
                                          (engine === 'mysql' && routineKind === 'function')
                                        }
                                        value={p.mode}
                                        options={
                                          engine === 'mysql' && routineKind === 'function'
                                            ? [{ value: 'IN', label: 'IN' }]
                                            : [
                                                { value: 'IN', label: 'IN' },
                                                { value: 'OUT', label: 'OUT' },
                                                { value: 'INOUT', label: 'INOUT' },
                                              ]
                                        }
                                        onChange={(v) =>
                                          setRoutineDraft((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  params: prev.params.map((item) =>
                                                    item.id === p.id
                                                      ? { ...item, mode: v as ParamModeOption }
                                                      : item,
                                                  ),
                                                }
                                              : prev,
                                          )
                                        }
                                      />
                                    </td>
                                    <td>
                                      <input
                                        className="rv-input mono"
                                        style={{ width: '100%', height: 24, fontSize: 11.5 }}
                                        disabled={readOnly}
                                        value={p.name}
                                        onChange={(e) =>
                                          setRoutineDraft((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  params: prev.params.map((item) =>
                                                    item.id === p.id
                                                      ? { ...item, name: e.target.value }
                                                      : item,
                                                  ),
                                                }
                                              : prev,
                                          )
                                        }
                                      />
                                    </td>
                                    <td>
                                      <input
                                        className="rv-input mono"
                                        style={{ width: '100%', height: 24, fontSize: 11.5 }}
                                        disabled={readOnly}
                                        value={p.dataType}
                                        onChange={(e) =>
                                          setRoutineDraft((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  params: prev.params.map((item) =>
                                                    item.id === p.id
                                                      ? { ...item, dataType: e.target.value }
                                                      : item,
                                                  ),
                                                }
                                              : prev,
                                          )
                                        }
                                      />
                                    </td>
                                    {engine === 'postgres' && (
                                      <td>
                                        <input
                                          className="rv-input mono"
                                          style={{ width: '100%', height: 24, fontSize: 11.5 }}
                                          disabled={readOnly}
                                          placeholder="可选"
                                          value={p.defaultValue}
                                          onChange={(e) =>
                                            setRoutineDraft((prev) =>
                                              prev
                                                ? {
                                                    ...prev,
                                                    params: prev.params.map((item) =>
                                                      item.id === p.id
                                                        ? { ...item, defaultValue: e.target.value }
                                                        : item,
                                                    ),
                                                  }
                                                : prev,
                                            )
                                          }
                                        />
                                      </td>
                                    )}
                                    {!readOnly && engine !== 'sqlite' && (
                                      <td style={{ textAlign: 'center' }}>
                                        <div style={{ display: 'inline-flex', gap: 2 }}>
                                          <button
                                            type="button"
                                            className="rv-icon-btn-xs"
                                            disabled={idx === 0}
                                            title="上移"
                                            onClick={() => moveRoutineParam(idx, -1)}
                                          >
                                            ↑
                                          </button>
                                          <button
                                            type="button"
                                            className="rv-icon-btn-xs"
                                            disabled={idx === routineDraft.params.length - 1}
                                            title="下移"
                                            onClick={() => moveRoutineParam(idx, 1)}
                                          >
                                            ↓
                                          </button>
                                          <button
                                            type="button"
                                            className="rv-icon-btn-xs"
                                            title="删除参数"
                                            onClick={() =>
                                              setRoutineDraft((prev) =>
                                                prev
                                                  ? {
                                                      ...prev,
                                                      params: prev.params.filter(
                                                        (item) => item.id !== p.id,
                                                      ),
                                                    }
                                                  : prev,
                                              )
                                            }
                                          >
                                            <IconX size={11} />
                                          </button>
                                        </div>
                                      </td>
                                    )}
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  )}

                  {routineTab === 'options' && (
                    <div className="rv-obj-panel-scroll">
                      <div className="rv-obj-adv-card">
                        <div className="rv-obj-adv-head">
                          <strong>{routineKind === 'procedure' ? '存储过程选项' : '函数选项'}</strong>
                          <span className="rv-muted mono">
                            {engine.toUpperCase()} · {routineKind.toUpperCase()}
                          </span>
                        </div>

                        {engine === 'mysql' ? (
                          <div className="rv-obj-adv-form">
                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>定义者 (Definer)</span>
                                <small>留空则由服务端自动使用 CURRENT_USER</small>
                              </div>
                              <input
                                className="rv-input mono"
                                style={{ width: 230, height: 27 }}
                                disabled={readOnly}
                                placeholder="`root`@`localhost`"
                                value={routineDraft.definer}
                                onChange={(e) =>
                                  setRoutineDraft((prev) =>
                                    prev ? { ...prev, definer: e.target.value } : prev,
                                  )
                                }
                              />
                            </div>

                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>SQL 安全性 (SQL Security)</span>
                                <small>执行时的权限校验上下文</small>
                              </div>
                              <CustomSelect
                                className="mono"
                                style={{ width: 230 }}
                                ariaLabel="SQL 安全性"
                                disabled={readOnly}
                                value={routineDraft.sqlSecurity}
                                options={[
                                  { value: 'DEFINER', label: 'DEFINER（定义者权限）' },
                                  { value: 'INVOCATOR', label: 'INVOCATOR（调用者权限）' },
                                ]}
                                onChange={(v) =>
                                  setRoutineDraft((prev) =>
                                    prev
                                      ? { ...prev, sqlSecurity: v as 'DEFINER' | 'INVOKER' }
                                      : prev,
                                  )
                                }
                              />
                            </div>

                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>数据访问特征 (Data Access)</span>
                                <small>声明例程是否读写数据库表数据</small>
                              </div>
                              <CustomSelect
                                className="mono"
                                style={{ width: 230 }}
                                ariaLabel="数据访问特征"
                                disabled={readOnly}
                                value={routineDraft.dataAccess}
                                options={[
                                  { value: 'CONTAINS SQL', label: 'CONTAINS SQL' },
                                  { value: 'NO SQL', label: 'NO SQL' },
                                  { value: 'READS SQL DATA', label: 'READS SQL DATA' },
                                  { value: 'MODIFIES SQL DATA', label: 'MODIFIES SQL DATA' },
                                ]}
                                onChange={(v) =>
                                  setRoutineDraft((prev) =>
                                    prev
                                      ? { ...prev, dataAccess: v as MysqlDataAccessOption }
                                      : prev,
                                  )
                                }
                              />
                            </div>

                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>确定性 (Deterministic)</span>
                                <small>相同输入参数是否始终返回相同结果</small>
                              </div>
                              <label className="rv-inline-label" style={{ cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  disabled={readOnly}
                                  checked={routineDraft.deterministic}
                                  onChange={(e) =>
                                    setRoutineDraft((prev) =>
                                      prev ? { ...prev, deterministic: e.target.checked } : prev,
                                    )
                                  }
                                />
                                <span className="mono">
                                  {routineDraft.deterministic ? 'DETERMINISTIC' : 'NOT DETERMINISTIC'}
                                </span>
                              </label>
                            </div>

                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>备注 (Comment)</span>
                                <small>描述该例程的业务用途</small>
                              </div>
                              <input
                                className="rv-input"
                                style={{ width: 230, height: 27 }}
                                disabled={readOnly}
                                placeholder="可选注释..."
                                value={routineDraft.comment}
                                onChange={(e) =>
                                  setRoutineDraft((prev) =>
                                    prev ? { ...prev, comment: e.target.value } : prev,
                                  )
                                }
                              />
                            </div>
                          </div>
                        ) : engine === 'postgres' ? (
                          <div className="rv-obj-adv-form">
                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>语言 (Language)</span>
                                <small>PostgreSQL 过程语言</small>
                              </div>
                              <CustomSelect
                                className="mono"
                                style={{ width: 230 }}
                                ariaLabel="语言"
                                disabled={readOnly}
                                value={routineDraft.language}
                                options={[
                                  { value: 'plpgsql', label: 'plpgsql' },
                                  { value: 'sql', label: 'sql' },
                                ]}
                                onChange={(v) =>
                                  setRoutineDraft((prev) => (prev ? { ...prev, language: v } : prev))
                                }
                              />
                            </div>

                            {routineKind === 'function' && (
                              <>
                                <div className="rv-obj-adv-row">
                                  <div className="rv-obj-adv-label">
                                    <span>易变性 (Volatility)</span>
                                    <small>供优化器判断函数结果是否可缓存或内联</small>
                                  </div>
                                  <CustomSelect
                                    className="mono"
                                    style={{ width: 230 }}
                                    ariaLabel="易变性"
                                    disabled={readOnly}
                                    value={routineDraft.volatility}
                                    options={[
                                      { value: 'VOLATILE', label: 'VOLATILE（默认）' },
                                      { value: 'STABLE', label: 'STABLE（同语句稳定）' },
                                      { value: 'IMMUTABLE', label: 'IMMUTABLE（纯函数）' },
                                    ]}
                                    onChange={(v) =>
                                      setRoutineDraft((prev) =>
                                        prev
                                          ? { ...prev, volatility: v as PgVolatilityOption }
                                          : prev,
                                      )
                                    }
                                  />
                                </div>

                                <div className="rv-obj-adv-row">
                                  <div className="rv-obj-adv-label">
                                    <span>严格模式 (STRICT)</span>
                                    <small>任意参数为 NULL 时直接返回 NULL</small>
                                  </div>
                                  <label className="rv-inline-label" style={{ cursor: 'pointer' }}>
                                    <input
                                      type="checkbox"
                                      disabled={readOnly}
                                      checked={routineDraft.strict}
                                      onChange={(e) =>
                                        setRoutineDraft((prev) =>
                                          prev ? { ...prev, strict: e.target.checked } : prev,
                                        )
                                      }
                                    />
                                    <span className="mono">
                                      {routineDraft.strict ? 'STRICT' : 'CALLED ON NULL INPUT'}
                                    </span>
                                  </label>
                                </div>
                              </>
                            )}

                            <div className="rv-obj-adv-row">
                              <div className="rv-obj-adv-label">
                                <span>SQL 安全性</span>
                                <small>INVOKER（调用者权限）或 DEFINER（定义者权限）</small>
                              </div>
                              <CustomSelect
                                className="mono"
                                style={{ width: 230 }}
                                ariaLabel="SQL 安全性"
                                disabled={readOnly}
                                value={routineDraft.sqlSecurity}
                                options={[
                                  { value: 'INVOKER', label: 'SECURITY INVOKER' },
                                  { value: 'DEFINER', label: 'SECURITY DEFINER' },
                                ]}
                                onChange={(v) =>
                                  setRoutineDraft((prev) =>
                                    prev
                                      ? { ...prev, sqlSecurity: v as 'DEFINER' | 'INVOKER' }
                                      : prev,
                                  )
                                }
                              />
                            </div>
                          </div>
                        ) : (
                          <div className="rv-obj-adv-empty">
                            SQLite 不支持原生存储函数或存储过程。
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {routineTab === 'sql_preview' && (
                    <div className="rv-obj-editor-wrap">
                      <SqlEditor value={livePreviewDdl} engine={engine} readOnly onChange={() => {}} />
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Navicat-style Inline Live Preview / Routine Run Result Drawer */}
            {(isView || isRoutine) && preview.open && (
              <div className="rv-obj-preview-pane">
                <div className="rv-obj-preview-head">
                  <div className="rv-grid-tb-group mono">
                    <IconTable size={12} />
                    <strong>{preview.title}</strong>
                    {preview.loading ? (
                      <span className="rv-muted">正在执行...</span>
                    ) : preview.error ? (
                      <span style={{ color: 'var(--danger-text)' }}>执行失败</span>
                    ) : (
                      <span className="rv-muted">
                        {preview.rows.length} 行
                        {preview.elapsedMs != null ? ` · ${preview.elapsedMs} ms` : ''}
                      </span>
                    )}
                    {isView && isDirty && (
                      <span className="rv-obj-preview-draft-tag">预览未保存草稿</span>
                    )}
                  </div>
                  <div className="rv-grid-tb-group">
                    <button
                      type="button"
                      className="rv-grid-footer-btn"
                      disabled={preview.loading}
                      onClick={() => {
                        if (isView) handleRunViewPreview();
                        else if (preview.sqlExecuted) {
                          void runInlineQuery(preview.sqlExecuted, preview.title, previewLimit);
                        }
                      }}
                      title="重新执行"
                    >
                      <IconRefresh size={11} />
                      <span>重新执行</span>
                    </button>
                    {isView && onOpenViewData && (
                      <button
                        type="button"
                        className="rv-grid-footer-btn"
                        onClick={() => onOpenViewData(name)}
                        title="在新标签页中打开完整数据视图"
                      >
                        <IconTable size={11} />
                        <span>完整浏览</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="rv-icon-btn-xs"
                      onClick={() => setPreview((p) => ({ ...p, open: false }))}
                      title="关闭结果窗格"
                      aria-label="关闭结果窗格"
                    >
                      <IconX size={12} />
                    </button>
                  </div>
                </div>

                {preview.error ? (
                  <div className="rv-error-banner mono" style={{ margin: 8 }}>
                    {preview.error}
                  </div>
                ) : (
                  <div className="rv-obj-preview-grid">
                    <DataGrid
                      connId={connId}
                      generation={generation}
                      ownerId={`obj-preview:${kind}:${name}`}
                      tableSchema={effectiveSchema}
                      tableName={name}
                      engine={engine}
                      columns={preview.columns}
                      rows={preview.rows}
                      totalRows={preview.totalRows}
                      pageState={previewPageState}
                      isLoading={preview.loading}
                      chromeMode="result"
                      emptyStateHint="执行完成，返回 0 行"
                      onChangePageSize={(sz) => {
                        setPreviewLimit(sz);
                        if (isView) handleRunViewPreview(sz);
                        else if (preview.sqlExecuted) {
                          void runInlineQuery(preview.sqlExecuted, preview.title, sz);
                        }
                      }}
                      onRefresh={() => {
                        if (isView) handleRunViewPreview();
                        else if (preview.sqlExecuted) {
                          void runInlineQuery(preview.sqlExecuted, preview.title, previewLimit);
                        }
                      }}
                    />
                  </div>
                )}
              </div>
            )}
          </>
        ) : null}
      </div>

      {/* Navicat-style Compact Bottom Status Strip */}
      <div className="rv-grid-result-footer rv-obj-statusbar mono">
        <div className="rv-grid-result-footer-group">
          <span className="rv-muted">
            {engine.toUpperCase()} · {KIND_SHORT[kind]}
            {effectiveSchema ? ` · ${effectiveSchema}` : ''}
          </span>
          {isView && (
            <>
              <span className="rv-grid-tb-sep" aria-hidden="true" />
              <span className="rv-muted">{viewColumns.length} 列</span>
              {engine === 'mysql' && viewDraft && (
                <>
                  <span className="rv-grid-tb-sep" aria-hidden="true" />
                  <span className="rv-muted">
                    {viewDraft.algorithm} · {viewDraft.sqlSecurity}
                    {viewDraft.definer ? ` · ${viewDraft.definer}` : ''}
                  </span>
                </>
              )}
            </>
          )}
          {isIndex && indexDraft && (
            <>
              <span className="rv-grid-tb-sep" aria-hidden="true" />
              <span className="rv-muted">
                表 {indexDraft.tableName} · {indexDraft.indexType} · {indexDraft.method} ·{' '}
                {indexDraft.columns.length} 列
              </span>
            </>
          )}
          {isTrigger && triggerDraft && (
            <>
              <span className="rv-grid-tb-sep" aria-hidden="true" />
              <span className="rv-muted">
                表 {triggerDraft.tableName} · {triggerDraft.timing}{' '}
                {triggerDraft.events.join('/')} · FOR EACH {triggerDraft.granularity}
              </span>
            </>
          )}
          {isRoutine && routineDraft && (
            <>
              <span className="rv-grid-tb-sep" aria-hidden="true" />
              <span className="rv-muted">
                {routineDraft.params.length} 个参数
                {routineKind === 'function' && routineDraft.returnType
                  ? ` · 返回 ${routineDraft.returnType}`
                  : ''}
                {routineDraft.language ? ` · ${routineDraft.language}` : ''}
              </span>
            </>
          )}
        </div>

        <div className="rv-grid-result-footer-group">
          {isDirty ? (
            <>
              <span className="rv-obj-dirty-text">未保存修改</span>
              <button type="button" className="rv-grid-footer-btn" onClick={handleRevert}>
                <IconRotateCcw size={11} />
                <span>撤销</span>
              </button>
            </>
          ) : detail ? (
            <span className="rv-muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <IconCheck size={11} />
              <span>已同步 · Gen #{detail.generation}</span>
            </span>
          ) : null}
        </div>
      </div>

      {/* Navicat-style Run Routine Parameter Input Dialog */}
      {runModalOpen && isRoutine && (
        <div className="rv-modal-backdrop" onClick={() => setRunModalOpen(false)}>
          <div className="rv-modal" style={{ maxWidth: 540 }} onClick={(e) => e.stopPropagation()}>
            <div className="rv-modal-header">
              <h3 className="mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <IconPlay size={13} />
                <span>运行 {KIND_SHORT[kind]} · {name}</span>
              </h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setRunModalOpen(false)}
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="rv-obj-run-list">
                {runArgInputs.map((item, idx) => (
                  <div key={item.param.id} className="rv-obj-run-row">
                    <div className="rv-obj-run-meta mono">
                      <strong>{item.param.name}</strong>
                      <span className="rv-muted">{item.param.dataType}</span>
                    </div>
                    <input
                      autoFocus={idx === 0}
                      className="rv-input mono"
                      style={{ flex: 1, height: 26, fontSize: 12 }}
                      disabled={item.isNull}
                      placeholder={item.rawMode ? '原始 SQL 表达式...' : '输入参数值...'}
                      value={item.value}
                      onChange={(e) =>
                        setRunArgInputs((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, value: e.target.value } : x)),
                        )
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleExecuteRoutineCall();
                        }
                      }}
                    />
                    <label className="rv-obj-run-flag" title="传入 SQL NULL">
                      <input
                        type="checkbox"
                        checked={item.isNull}
                        onChange={(e) =>
                          setRunArgInputs((prev) =>
                            prev.map((x, i) => (i === idx ? { ...x, isNull: e.target.checked } : x)),
                          )
                        }
                      />
                      <span>NULL</span>
                    </label>
                    <label
                      className="rv-obj-run-flag"
                      title="原始模式 (Raw Mode)：不加引号直接作为 SQL 表达式传入"
                    >
                      <input
                        type="checkbox"
                        disabled={item.isNull}
                        checked={item.rawMode}
                        onChange={(e) =>
                          setRunArgInputs((prev) =>
                            prev.map((x, i) =>
                              i === idx ? { ...x, rawMode: e.target.checked } : x,
                            ),
                          )
                        }
                      />
                      <span>原始</span>
                    </label>
                  </div>
                ))}
              </div>

              <div className="rv-obj-run-preview mono">
                <span className="rv-muted" style={{ fontSize: 10.5 }}>
                  执行预览：
                </span>
                <code>{computedCallSql}</code>
              </div>
            </div>
            <div className="rv-modal-footer">
              <button type="button" className="btn" onClick={() => setRunModalOpen(false)}>
                取消
              </button>
              {onOpenInSqlConsole && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setRunModalOpen(false);
                    onOpenInSqlConsole(computedCallSql, `运行 · ${name}`);
                  }}
                >
                  <IconTerminal size={12} />
                  <span>在控制台运行</span>
                </button>
              )}
              <button type="button" className="btn btn-primary" onClick={handleExecuteRoutineCall}>
                <IconPlay size={12} />
                <span>立即运行</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
