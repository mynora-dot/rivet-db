import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IconAlertTriangle,
  IconArrowDown,
  IconArrowUp,
  IconCopy,
  IconPlay,
  IconSave,
  IconSparkles,
  IconUnlock,
  IconX,
  IconZap,
} from '../components/Icons';
import { NvMiniPrimaryKey } from '../components/NavicatIcons';
import { toast } from '../components/Toast';
import type {
  CheckConstraintDraftDto,
  ColumnDraftDto,
  ForeignKeyMetaDto,
  IndexDraftDto,
  MigrationPlanDto,
  SchemaTableDto,
  TableOptionsDraftDto,
} from '../ipc/query_v1';
import type { CapabilityView } from '../store/security';
import {
  buildLiveTablePreviewSql,
  classifyNavicatTypeGroup,
  composeColumnDataType,
  defaultLengthForType,
  getEngineTypeOptions,
  parseColumnDataType,
  type ExtendedCheckMeta,
  type ExtendedColumnMeta,
  type ExtendedFkMeta,
  type ExtendedIndexMeta,
  type ExtendedTableOptions,
  type TriggerDraft,
} from './navicatTableModel';
import {
  evaluateMigrationExecutionGate,
  type DdlFailureRecoveryInfo,
} from './types';

export type DesignerSection =
  | 'columns'
  | 'indexes'
  | 'fks'
  | 'checks'
  | 'triggers'
  | 'options'
  | 'comment'
  | 'sql';

export interface SchemaDesignerProps {
  connId: string;
  connName?: string;
  schemaName?: string | null;
  engine?: 'sqlite' | 'mysql' | 'postgres';
  generation: number;
  isProd: boolean;
  readOnly?: boolean;
  mode?: 'create' | 'alter';
  initialSection?: DesignerSection;
  tableName: string;
  onChangeTableName?: (nextName: string) => void;
  columns: ColumnDraftDto[];
  indexes?: IndexDraftDto[];
  checks?: CheckConstraintDraftDto[];
  foreignKeys?: ForeignKeyMetaDto[];
  tableOptions?: TableOptionsDraftDto;
  allowDestructiveDrop?: boolean;
  availableTables?: SchemaTableDto[];
  plan: MigrationPlanDto | null;
  failureRecovery?: DdlFailureRecoveryInfo | null;
  capability?: CapabilityView;
  onChangeColumns: (cols: ColumnDraftDto[]) => void;
  onChangeIndexes?: (indexes: IndexDraftDto[]) => void;
  onChangeChecks?: (checks: CheckConstraintDraftDto[]) => void;
  onChangeForeignKeys?: (fks: ForeignKeyMetaDto[]) => void;
  onChangeTableOptions?: (opts: TableOptionsDraftDto) => void;
  onChangeAllowDestructiveDrop?: (allow: boolean) => void;
  onRunDryRun: (overrideTableName?: string) => void | Promise<MigrationPlanDto | null>;
  onExecutePlan: (planId: string, confirmedTableName: string) => void;
  onRequestUnlockProd?: () => void;
  onAskAi?: (prompt: string) => void;
}

const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];
const MYSQL_ENGINES = ['InnoDB', 'MyISAM', 'MEMORY', 'ARCHIVE', 'CSV'];
const MYSQL_CHARSETS = ['utf8mb4', 'utf8', 'latin1', 'ascii', 'gbk'];
const MYSQL_COLLATIONS = [
  'utf8mb4_0900_ai_ci',
  'utf8mb4_general_ci',
  'utf8mb4_unicode_ci',
  'utf8mb4_bin',
  'utf8_general_ci',
  'latin1_swedish_ci',
];
const MYSQL_ROW_FORMATS = ['DEFAULT', 'DYNAMIC', 'FIXED', 'COMPRESSED', 'REDUNDANT', 'COMPACT'];

const TABS: Array<{ id: DesignerSection; label: string }> = [
  { id: 'columns', label: '字段' },
  { id: 'indexes', label: '索引' },
  { id: 'fks', label: '外键' },
  { id: 'checks', label: '检查' },
  { id: 'triggers', label: '触发器' },
  { id: 'options', label: '选项' },
  { id: 'comment', label: '注释' },
  { id: 'sql', label: 'SQL 预览' },
];

const SQL_KW_REGEX =
  /\b(CREATE|ALTER|DROP|TABLE|INDEX|UNIQUE|FULLTEXT|SPATIAL|PRIMARY|KEY|FOREIGN|REFERENCES|CONSTRAINT|CHECK|NOT|NULL|DEFAULT|AUTO_INCREMENT|AUTOINCREMENT|UNSIGNED|ZEROFILL|CHARACTER|SET|COLLATE|COMMENT|USING|BTREE|HASH|GIN|GIST|ON|DELETE|UPDATE|INSERT|BEFORE|AFTER|FOR|EACH|ROW|BEGIN|END|TRIGGER|ENGINE|ROW_FORMAT|TABLESPACE|AVG_ROW_LENGTH|MAX_ROWS|MIN_ROWS|KEY_BLOCK_SIZE|PARTITION|BY|PARTITIONS|GENERATED|ALWAYS|AS|VIRTUAL|STORED|ENFORCED|INVISIBLE|WITH|PARSER|WHERE|IS|CASCADE|RESTRICT|ACTION|CURRENT_TIMESTAMP)\b/g;

function renderHighlightedSql(sql: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  SQL_KW_REGEX.lastIndex = 0;
  let keyIdx = 0;
  while ((match = SQL_KW_REGEX.exec(sql)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(sql.slice(lastIndex, match.index));
    }
    tokens.push(
      <span key={keyIdx++} className="rv-nv-sql-kw">
        {match[0]}
      </span>,
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < sql.length) {
    tokens.push(sql.slice(lastIndex));
  }
  return tokens;
}

export const SchemaDesigner: React.FC<SchemaDesignerProps> = ({
  connId,
  connName,
  schemaName,
  engine = 'sqlite',
  generation,
  isProd,
  readOnly = false,
  mode = 'alter',
  initialSection = 'columns',
  tableName,
  onChangeTableName,
  columns,
  indexes = [],
  checks = [],
  foreignKeys = [],
  tableOptions = {},
  allowDestructiveDrop = false,
  availableTables = [],
  plan,
  failureRecovery = null,
  capability,
  onChangeColumns,
  onChangeIndexes,
  onChangeChecks,
  onChangeForeignKeys,
  onChangeTableOptions,
  onChangeAllowDestructiveDrop,
  onRunDryRun,
  onExecutePlan,
  onRequestUnlockProd,
  onAskAi,
}) => {
  const isCreate = mode === 'create';
  const [section, setSection] = useState<DesignerSection>(initialSection);
  const [sqlPreviewMode, setSqlPreviewMode] = useState<'changes' | 'ddl'>('changes');
  const [selectedColIdx, setSelectedColIdx] = useState<number>(0);
  const [selectedIdxRow, setSelectedIdxRow] = useState<number>(0);
  const [selectedFkRow, setSelectedFkRow] = useState<number>(0);
  const [selectedChkRow, setSelectedChkRow] = useState<number>(0);
  const [selectedTrgRow, setSelectedTrgRow] = useState<number>(0);

  const [triggers, setTriggers] = useState<TriggerDraft[]>([]);
  const [extMetaByIdx, setExtMetaByIdx] = useState<Record<number, ExtendedColumnMeta>>({});
  const [extIndexByIdx, setExtIndexByIdx] = useState<Record<number, ExtendedIndexMeta>>({});
  const [extFkByIdx, setExtFkByIdx] = useState<Record<number, ExtendedFkMeta>>({});
  const [extCheckByIdx, setExtCheckByIdx] = useState<Record<number, ExtendedCheckMeta>>({});

  const [extOpts, setExtOpts] = useState<ExtendedTableOptions>({
    engineName: '',
    tablespace: '',
    rowFormat: '',
    avgRowLength: '0',
    maxRows: '0',
    minRows: '0',
    keyBlockSize: '0',
    autoIncrementValue: '',
    partitionBy: '',
    partitionExpr: '',
    partitionCount: '',
  });
  const [partitionOpen, setPartitionOpen] = useState(false);

  const [confirmedTableName, setConfirmedTableName] = useState('');
  const [saveNameModalOpen, setSaveNameModalOpen] = useState(false);
  const [saveNameDraft, setSaveNameDraft] = useState('');
  const [splitRatio, setSplitRatio] = useState<number>(0.78);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const nameInputRefs = useRef<Record<number, HTMLInputElement | null>>({});

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (columns.length > 0 && selectedColIdx >= columns.length) {
      setSelectedColIdx(columns.length - 1);
    }
  }, [columns.length, selectedColIdx]);

  const engineTypeOptions = useMemo(() => getEngineTypeOptions(engine), [engine]);

  const pkOrderMap = useMemo(() => {
    const map = new Map<number, number>();
    let seq = 1;
    columns.forEach((c, idx) => {
      if (c.isPrimaryKey) {
        map.set(idx, seq);
        seq += 1;
      }
    });
    return map;
  }, [columns]);

  const gate = useMemo(() => {
    if (!plan) return null;
    return evaluateMigrationExecutionGate({
      plan,
      tableName: tableName || saveNameDraft,
      isProd,
      connId,
      generation,
      capability,
      confirmedTableName,
    });
  }, [capability, confirmedTableName, connId, generation, isProd, plan, saveNameDraft, tableName]);

  const selectedCol = columns[selectedColIdx] ?? null;
  const selectedParsedType = useMemo(
    () => (selectedCol ? parseColumnDataType(selectedCol.dataType) : null),
    [selectedCol],
  );
  const selectedTypeGroup = selectedParsedType
    ? classifyNavicatTypeGroup(selectedParsedType.baseType)
    : 'other';
  const selectedExtMeta = extMetaByIdx[selectedColIdx] ?? {};

  const selectedIndex = indexes[selectedIdxRow] ?? null;
  const selectedExtIndex = extIndexByIdx[selectedIdxRow] ?? {};

  const updateColumnAt = useCallback(
    (idx: number, patch: Partial<ColumnDraftDto>) => {
      const next = [...columns];
      const cur = next[idx];
      if (!cur) return;
      next[idx] = { ...cur, ...patch };
      onChangeColumns(next);
    },
    [columns, onChangeColumns],
  );

  const updateExtMetaAt = useCallback((idx: number, patch: Partial<ExtendedColumnMeta>) => {
    setExtMetaByIdx((prev) => ({
      ...prev,
      [idx]: { ...(prev[idx] ?? {}), ...patch },
    }));
  }, []);

  const shiftRecord = <T,>(
    setter: React.Dispatch<React.SetStateAction<Record<number, T>>>,
    updater: (entries: Array<[number, T]>) => Array<[number, T]>,
  ) => {
    setter((prev) => {
      const entries = Object.entries(prev).map(([k, v]) => [Number(k), v] as [number, T]);
      const next: Record<number, T> = {};
      for (const [k, v] of updater(entries)) {
        if (k >= 0) next[k] = v;
      }
      return next;
    });
  };

  const makeBlankColumn = (): ColumnDraftDto => ({
    name: '',
    dataType: '',
    nullable: true,
    isPrimaryKey: false,
    autoIncrement: false,
    defaultExpr: null,
    comment: null,
  });

  const handleAddField = () => {
    const nextIdx = columns.length;
    onChangeColumns([...columns, makeBlankColumn()]);
    setSelectedColIdx(nextIdx);
    requestAnimationFrame(() => nameInputRefs.current[nextIdx]?.focus());
  };

  const handleInsertField = () => {
    const insertAt = columns.length === 0 ? 0 : Math.max(0, selectedColIdx);
    const next = [...columns];
    next.splice(insertAt, 0, makeBlankColumn());
    shiftRecord(setExtMetaByIdx, (entries) => entries.map(([k, v]) => [k >= insertAt ? k + 1 : k, v]));
    onChangeColumns(next);
    setSelectedColIdx(insertAt);
    requestAnimationFrame(() => nameInputRefs.current[insertAt]?.focus());
  };

  const handleDeleteField = () => {
    if (columns.length === 0 || selectedColIdx < 0 || selectedColIdx >= columns.length) return;
    const delAt = selectedColIdx;
    const next = columns.filter((_, i) => i !== delAt);
    shiftRecord(setExtMetaByIdx, (entries) =>
      entries.filter(([k]) => k !== delAt).map(([k, v]) => [k > delAt ? k - 1 : k, v]),
    );
    onChangeColumns(next.length > 0 ? next : [makeBlankColumn()]);
    setSelectedColIdx(Math.max(0, Math.min(delAt, next.length - 1)));
  };

  const handleTogglePrimaryKey = (idx = selectedColIdx) => {
    const col = columns[idx];
    if (!col) return;
    const nextPk = !col.isPrimaryKey;
    updateColumnAt(idx, {
      isPrimaryKey: nextPk,
      nullable: nextPk ? false : col.nullable,
    });
  };

  const handleMoveField = (delta: -1 | 1) => {
    const target = selectedColIdx + delta;
    if (selectedColIdx < 0 || target < 0 || target >= columns.length) return;
    const next = [...columns];
    const [item] = next.splice(selectedColIdx, 1);
    next.splice(target, 0, item!);
    shiftRecord(setExtMetaByIdx, (entries) =>
      entries.map(([k, v]) => {
        if (k === selectedColIdx) return [target, v];
        if (k === target) return [selectedColIdx, v];
        return [k, v];
      }),
    );
    onChangeColumns(next);
    setSelectedColIdx(target);
  };

  const handleAddIndex = () => {
    if (!onChangeIndexes) return;
    const firstNamed = columns.find((c) => c.name.trim())?.name ?? '';
    const next = [
      ...indexes,
      {
        name: '',
        columns: firstNamed ? [firstNamed] : [],
        unique: false,
        method: engine === 'postgres' ? 'btree' : '',
        whereClause: null,
      },
    ];
    onChangeIndexes(next);
    setSelectedIdxRow(next.length - 1);
  };

  const handleDeleteIndex = () => {
    if (!onChangeIndexes || indexes.length === 0) return;
    const delAt = selectedIdxRow;
    const next = indexes.filter((_, i) => i !== delAt);
    shiftRecord(setExtIndexByIdx, (entries) =>
      entries.filter(([k]) => k !== delAt).map(([k, v]) => [k > delAt ? k - 1 : k, v]),
    );
    onChangeIndexes(next);
    setSelectedIdxRow(Math.max(0, Math.min(delAt, next.length - 1)));
  };

  const handleAddFk = () => {
    if (!onChangeForeignKeys) return;
    const fromCol = columns.find((c) => c.name.trim())?.name ?? '';
    const refTbl = availableTables.find((t) => t.name !== tableName) ?? availableTables[0];
    const toTable = refTbl?.name ?? '';
    const toColumn =
      refTbl?.columns.find((c) => c.isPrimaryKey)?.name ?? refTbl?.columns[0]?.name ?? '';
    const nextGroupId =
      foreignKeys.reduce((max, f) => Math.max(max, f.constraintId ?? 0), 0) + 1;
    const nextIdx = foreignKeys.length;
    const next = [
      ...foreignKeys,
      {
        constraintId: nextGroupId,
        seq: 0,
        fromColumn: fromCol,
        toTable,
        toColumn,
        onDelete: 'NO ACTION',
        onUpdate: 'NO ACTION',
      },
    ];
    setExtFkByIdx((prev) => ({
      ...prev,
      [nextIdx]: {
        name: fromCol ? `fk_${tableName || 'tbl'}_${fromCol}` : '',
        refSchema: schemaName ?? (engine === 'sqlite' ? 'main' : ''),
      },
    }));
    onChangeForeignKeys(next);
    setSelectedFkRow(nextIdx);
  };

  const handleDeleteFk = () => {
    if (!onChangeForeignKeys || foreignKeys.length === 0) return;
    const delAt = selectedFkRow;
    const next = foreignKeys.filter((_, i) => i !== delAt);
    shiftRecord(setExtFkByIdx, (entries) =>
      entries.filter(([k]) => k !== delAt).map(([k, v]) => [k > delAt ? k - 1 : k, v]),
    );
    onChangeForeignKeys(next);
    setSelectedFkRow(Math.max(0, Math.min(delAt, next.length - 1)));
  };

  const handleAddCheck = () => {
    if (!onChangeChecks) return;
    const next = [
      ...checks,
      {
        name: '',
        expression: '',
      },
    ];
    onChangeChecks(next);
    setSelectedChkRow(next.length - 1);
  };

  const handleDeleteCheck = () => {
    if (!onChangeChecks || checks.length === 0) return;
    const delAt = selectedChkRow;
    const next = checks.filter((_, i) => i !== delAt);
    shiftRecord(setExtCheckByIdx, (entries) =>
      entries.filter(([k]) => k !== delAt).map(([k, v]) => [k > delAt ? k - 1 : k, v]),
    );
    onChangeChecks(next);
    setSelectedChkRow(Math.max(0, Math.min(delAt, next.length - 1)));
  };

  const makeBlankTrigger = (): TriggerDraft => ({
    name: '',
    timing: 'BEFORE',
    onInsert: false,
    onUpdate: false,
    onDelete: false,
    body: '',
  });

  const handleAddTrigger = () => {
    const next = [...triggers, makeBlankTrigger()];
    setTriggers(next);
    setSelectedTrgRow(next.length - 1);
  };

  const handleInsertTrigger = () => {
    const insertAt = triggers.length === 0 ? 0 : Math.max(0, selectedTrgRow);
    const next = [...triggers];
    next.splice(insertAt, 0, makeBlankTrigger());
    setTriggers(next);
    setSelectedTrgRow(insertAt);
  };

  const handleDeleteTrigger = () => {
    if (triggers.length === 0) return;
    const next = triggers.filter((_, i) => i !== selectedTrgRow);
    setTriggers(next);
    setSelectedTrgRow(Math.max(0, Math.min(selectedTrgRow, next.length - 1)));
  };

  const handleMoveTrigger = (delta: -1 | 1) => {
    const target = selectedTrgRow + delta;
    if (selectedTrgRow < 0 || target < 0 || target >= triggers.length) return;
    const next = [...triggers];
    const [item] = next.splice(selectedTrgRow, 1);
    next.splice(target, 0, item!);
    setTriggers(next);
    setSelectedTrgRow(target);
  };

  const triggerSaveFlow = useCallback(async () => {
    const namedCols = columns.filter((c) => c.name.trim().length > 0);
    if (namedCols.length === 0) {
      toast.warn('请先在「字段」中填写至少一个字段名');
      setSection('columns');
      return;
    }
    if (isCreate && !tableName.trim()) {
      setSaveNameDraft('');
      setSaveNameModalOpen(true);
      return;
    }
    const generated = await onRunDryRun();
    if (generated && generated.executable && !isProd && !generated.statements.some((s) => s.destructive)) {
      onExecutePlan(generated.planId, tableName.trim());
    } else {
      setSection('sql');
    }
  }, [columns, isCreate, isProd, onExecutePlan, onRunDryRun, tableName]);

  const handleConfirmSaveName = async () => {
    const clean = saveNameDraft.trim();
    if (!clean) {
      toast.warn('请输入表名');
      return;
    }
    onChangeTableName?.(clean);
    setSaveNameModalOpen(false);
    const generated = await onRunDryRun(clean);
    if (generated && generated.executable && !isProd && !generated.statements.some((s) => s.destructive)) {
      onExecutePlan(generated.planId, clean);
    } else {
      setSection('sql');
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void triggerSaveFlow();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [triggerSaveFlow]);

  const fullDdlSql = useMemo(
    () =>
      buildLiveTablePreviewSql({
        engine,
        schemaName,
        tableName: tableName || 'Untitled',
        columns,
        extendedByIndex: extMetaByIdx,
        indexes,
        extendedIndexByIdx: extIndexByIdx,
        foreignKeys,
        extendedFkByIdx: extFkByIdx,
        checks,
        extendedCheckByIdx: extCheckByIdx,
        triggers,
        tableOptions: {
          ...tableOptions,
          ...extOpts,
        },
      }),
    [
      checks,
      columns,
      engine,
      extCheckByIdx,
      extFkByIdx,
      extIndexByIdx,
      extMetaByIdx,
      extOpts,
      foreignKeys,
      indexes,
      schemaName,
      tableName,
      tableOptions,
      triggers,
    ],
  );

  const changesSql = useMemo(() => {
    if (plan && plan.statements.length > 0) {
      return plan.statements.map((s) => s.sql).join('\n\n');
    }
    return fullDdlSql;
  }, [fullDdlSql, plan]);

  const activePreviewSql = sqlPreviewMode === 'ddl' ? fullDdlSql : changesSql;

  const copyPreviewSql = () => {
    void navigator.clipboard
      ?.writeText(activePreviewSql)
      .then(() => toast.success('已复制 SQL 预览脚本'))
      .catch(() => toast.warn('无法访问系统剪贴板'));
  };

  const handleStartSplitDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const next = (ev.clientY - rect.top) / Math.max(1, rect.height);
      setSplitRatio(Math.max(0.32, Math.min(0.84, next)));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const ttlRemainingSec = useMemo(() => {
    if (!plan?.expiresAtEpochMs) return null;
    return Math.max(0, Math.floor((plan.expiresAtEpochMs - Date.now()) / 1000));
  }, [plan?.expiresAtEpochMs]);

  const handleAskAiTable = () => {
    const existingList = columns
      .filter((c) => c.name.trim())
      .map((c) => `${c.name} ${c.dataType || 'TEXT'}`)
      .join(', ');
    const targetDesc = tableName.trim() ? `表「${tableName.trim()}」` : `数据库「${schemaName || connName || engine}」的新表`;
    const prompt = existingList
      ? `请帮我优化 ${engine.toUpperCase()} ${targetDesc} 的结构设计（当前字段：${existingList}），建议更合理的数据类型、索引、约束与字段注释。`
      : `请为 ${engine.toUpperCase()} ${targetDesc} 设计一张规范的业务表，给出完整字段名、类型、主键、索引与注释建议。`;
    onAskAi?.(prompt);
  };

  const namedFieldCount = useMemo(() => columns.filter((c) => c.name.trim()).length, [columns]);
  const triggerBodyLines = useMemo(() => {
    const body = triggers[selectedTrgRow]?.body ?? '';
    return Math.max(1, body.split('\n').length);
  }, [selectedTrgRow, triggers]);

  const availableSchemas = useMemo(() => {
    const set = new Set<string>();
    if (schemaName) set.add(schemaName);
    for (const t of availableTables) {
      if (t.schema) set.add(t.schema);
    }
    return Array.from(set);
  }, [availableTables, schemaName]);

  return (
    <div className="rv-nv-td-root">
      {/* Navicat 17 Row 1: Flat Context-Sensitive Action Toolbar */}
      <div className="rv-nv-td-toolbar">
        <button
          type="button"
          className="rv-nv-td-btn"
          disabled={readOnly}
          onClick={() => void triggerSaveFlow()}
          title={
            readOnly
              ? '当前连接处于只读模式，无法保存表结构修改'
              : isCreate
                ? '保存新建表 (Ctrl+S)'
                : '保存表结构修改 (Ctrl+S)'
          }
        >
          <IconSave size={13} className="rv-nv-td-ico is-blue" />
          <span>保存</span>
        </button>

        {section === 'columns' && (
          <>
            <span className="rv-nv-td-sep" />
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly}
              onClick={handleAddField}
              title={readOnly ? '当前连接处于只读模式' : '在末尾添加新字段'}
            >
              <span className="rv-nv-td-circle is-green" aria-hidden="true">+</span>
              <span>添加字段</span>
            </button>
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly}
              onClick={handleInsertField}
              title={readOnly ? '当前连接处于只读模式' : '在当前行上方插入字段'}
            >
              <span className="rv-nv-td-circle is-blue" aria-hidden="true">←</span>
              <span>插入字段</span>
            </button>
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || columns.length === 0}
              onClick={handleDeleteField}
              title={readOnly ? '当前连接处于只读模式' : '删除当前选中字段'}
            >
              <span className="rv-nv-td-circle is-red" aria-hidden="true">−</span>
              <span>删除字段</span>
            </button>

            <span className="rv-nv-td-sep" />

            <button
              type="button"
              className={`rv-nv-td-btn ${selectedCol?.isPrimaryKey ? 'is-active' : ''}`}
              disabled={readOnly || !selectedCol}
              onClick={() => handleTogglePrimaryKey(selectedColIdx)}
              title={readOnly ? '当前连接处于只读模式' : '切换当前字段为主键'}
            >
              <NvMiniPrimaryKey size={13} />
              <span>主键</span>
            </button>

            <span className="rv-nv-td-sep" />

            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || selectedColIdx <= 0}
              onClick={() => handleMoveField(-1)}
              title="将当前字段上移一行"
            >
              <IconArrowUp size={13} className="rv-nv-td-ico" />
              <span>上移</span>
            </button>
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || selectedColIdx < 0 || selectedColIdx >= columns.length - 1}
              onClick={() => handleMoveField(1)}
              title="将当前字段下移一行"
            >
              <IconArrowDown size={13} className="rv-nv-td-ico" />
              <span>下移</span>
            </button>
          </>
        )}

        {section === 'indexes' && (
          <>
            <span className="rv-nv-td-sep" />
            <button type="button" className="rv-nv-td-btn" disabled={readOnly} onClick={handleAddIndex}>
              <span className="rv-nv-td-circle is-green" aria-hidden="true">+</span>
              <span>添加索引</span>
            </button>
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || indexes.length === 0}
              onClick={handleDeleteIndex}
            >
              <span className="rv-nv-td-circle is-red" aria-hidden="true">−</span>
              <span>删除索引</span>
            </button>
          </>
        )}

        {section === 'fks' && (
          <>
            <span className="rv-nv-td-sep" />
            <button type="button" className="rv-nv-td-btn" disabled={readOnly} onClick={handleAddFk}>
              <span className="rv-nv-td-circle is-green" aria-hidden="true">+</span>
              <span>添加外键</span>
            </button>
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || foreignKeys.length === 0}
              onClick={handleDeleteFk}
            >
              <span className="rv-nv-td-circle is-red" aria-hidden="true">−</span>
              <span>删除外键</span>
            </button>
          </>
        )}

        {section === 'checks' && (
          <>
            <span className="rv-nv-td-sep" />
            <button type="button" className="rv-nv-td-btn" disabled={readOnly} onClick={handleAddCheck}>
              <span className="rv-nv-td-circle is-green" aria-hidden="true">+</span>
              <span>添加检查</span>
            </button>
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || checks.length === 0}
              onClick={handleDeleteCheck}
            >
              <span className="rv-nv-td-circle is-red" aria-hidden="true">−</span>
              <span>删除检查</span>
            </button>
          </>
        )}

        {section === 'triggers' && (
          <>
            <span className="rv-nv-td-sep" />
            <button type="button" className="rv-nv-td-btn" disabled={readOnly} onClick={handleAddTrigger}>
              <span className="rv-nv-td-circle is-green" aria-hidden="true">+</span>
              <span>添加触发器</span>
            </button>
            <button type="button" className="rv-nv-td-btn" disabled={readOnly} onClick={handleInsertTrigger}>
              <span className="rv-nv-td-circle is-blue" aria-hidden="true">←</span>
              <span>插入触发器</span>
            </button>
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || triggers.length === 0}
              onClick={handleDeleteTrigger}
            >
              <span className="rv-nv-td-circle is-red" aria-hidden="true">−</span>
              <span>删除触发器</span>
            </button>
            <span className="rv-nv-td-sep" />
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || selectedTrgRow <= 0}
              onClick={() => handleMoveTrigger(-1)}
            >
              <IconArrowUp size={13} className="rv-nv-td-ico" />
              <span>上移</span>
            </button>
            <button
              type="button"
              className="rv-nv-td-btn"
              disabled={readOnly || selectedTrgRow < 0 || selectedTrgRow >= triggers.length - 1}
              onClick={() => handleMoveTrigger(1)}
            >
              <IconArrowDown size={13} className="rv-nv-td-ico" />
              <span>下移</span>
            </button>
          </>
        )}

        {onAskAi && (
          <>
            {(section === 'columns' || section === 'triggers') && <span className="rv-nv-td-sep" />}
            <button
              type="button"
              className="rv-nv-td-btn"
              onClick={handleAskAiTable}
              title="让 AI 辅助设计字段、类型与索引"
            >
              <IconSparkles size={13} className="rv-nv-td-ico is-amber" />
              <span>询问 AI</span>
            </button>
          </>
        )}

        <div className="rv-nv-td-toolbar-right">
          {section === 'sql' && (
            <>
              <button type="button" className="rv-nv-td-btn" onClick={copyPreviewSql}>
                <IconCopy size={12} className="rv-nv-td-ico" />
                <span>复制 SQL</span>
              </button>
              <button
                type="button"
                className="rv-nv-td-btn"
                onClick={() => {
                  if (isCreate && !tableName.trim()) {
                    setSaveNameDraft('');
                    setSaveNameModalOpen(true);
                    return;
                  }
                  void onRunDryRun();
                }}
              >
                <IconZap size={12} className="rv-nv-td-ico is-amber" />
                <span>校验计划</span>
              </button>
            </>
          )}
          {readOnly && (
            <span
              className="rv-grid-readonly-chip"
              title="当前连接处于只读模式，仅可浏览表结构与 DDL"
            >
              只读
            </span>
          )}
          {!isCreate && tableName && (
            <span className="rv-nv-td-meta mono" title={`${engine.toUpperCase()} · Gen #${generation}`}>
              {tableName} · {engine.toUpperCase()}
            </span>
          )}
          {isCreate && tableName.trim() && (
            <button
              type="button"
              className="rv-nv-td-name-chip mono"
              title="点击修改待创建的表名"
              onClick={() => {
                setSaveNameDraft(tableName);
                setSaveNameModalOpen(true);
              }}
            >
              {tableName}
            </button>
          )}
        </div>
      </div>

      {/* Navicat 17 Row 2: 8 Classic Attached Folder Sub-Tabs */}
      <div className="rv-nv-td-tabs" role="tablist" aria-label="表设计标签页">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={section === t.id}
            className={`rv-nv-td-tab ${section === t.id ? 'is-active' : ''}`}
            onClick={() => setSection(t.id)}
          >
            <span>{t.label}</span>
          </button>
        ))}
      </div>

      {/* Main Designer Workspace */}
      <div ref={splitContainerRef} className="rv-nv-td-body">
        <datalist id={`rv-nv-types-${connId}`}>
          {engineTypeOptions.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>

        {/* ================= TAB 1: 字段 (Fields Grid + Bottom Field Properties) ================= */}
        {section === 'columns' && (
          <>
            <div
              className="rv-nv-td-grid-pane"
              style={{ flex: `0 0 ${Math.round(splitRatio * 100)}%` }}
            >
              <table className="rv-nv-td-grid">
                <thead>
                  <tr>
                    <th className="rv-nv-td-gutter-th" aria-label="行指示器" />
                    <th style={{ width: '21%' }}>名称</th>
                    <th style={{ width: '15%' }}>类型</th>
                    <th style={{ width: 68 }}>长度</th>
                    <th style={{ width: 64 }}>小数点</th>
                    <th style={{ width: 76, textAlign: 'center' }}>不是 NULL</th>
                    <th style={{ width: 48, textAlign: 'center' }}>虚拟</th>
                    <th style={{ width: 52, textAlign: 'center' }}>键</th>
                    <th>注释</th>
                  </tr>
                </thead>
                <tbody>
                  {columns.map((col, idx) => {
                    const parsed = parseColumnDataType(col.dataType);
                    const ext = extMetaByIdx[idx] ?? {};
                    const isSelected = idx === selectedColIdx;
                    const pkSeq = pkOrderMap.get(idx);
                    const typeGrp = classifyNavicatTypeGroup(parsed.baseType);
                    const canDecimal = typeGrp === 'decimal';
                    return (
                      <tr
                        key={idx}
                        className={isSelected ? 'is-selected' : ''}
                        onClick={() => setSelectedColIdx(idx)}
                      >
                        <td className="rv-nv-td-gutter-td" title={`第 ${idx + 1} 列`}>
                          {isSelected ? <span className="rv-nv-td-row-caret" /> : null}
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            ref={(el) => {
                              nameInputRefs.current[idx] = el;
                            }}
                            className="rv-nv-td-input mono"
                            value={col.name}
                            onFocus={() => setSelectedColIdx(idx)}
                            onChange={(e) => updateColumnAt(idx, { name: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'ArrowDown' && idx === columns.length - 1) {
                                e.preventDefault();
                                handleAddField();
                              }
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            className="rv-nv-td-input mono"
                            list={`rv-nv-types-${connId}`}
                            value={parsed.baseType}
                            onFocus={() => setSelectedColIdx(idx)}
                            onChange={(e) => {
                              const nextBase = e.target.value;
                              const defaults = defaultLengthForType(nextBase, engine);
                              const nextType = composeColumnDataType(
                                {
                                  ...parsed,
                                  baseType: nextBase,
                                  length: parsed.length || defaults.length,
                                  decimals: parsed.decimals || defaults.decimals,
                                },
                                engine,
                              );
                              updateColumnAt(idx, { dataType: nextType });
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            className="rv-nv-td-input mono"
                            value={parsed.length}
                            onFocus={() => setSelectedColIdx(idx)}
                            onChange={(e) => {
                              const nextType = composeColumnDataType(
                                { ...parsed, length: e.target.value },
                                engine,
                              );
                              updateColumnAt(idx, { dataType: nextType });
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            className="rv-nv-td-input mono"
                            disabled={!canDecimal && !parsed.decimals}
                            value={parsed.decimals}
                            onFocus={() => setSelectedColIdx(idx)}
                            onChange={(e) => {
                              const nextType = composeColumnDataType(
                                { ...parsed, decimals: e.target.value },
                                engine,
                              );
                              updateColumnAt(idx, { dataType: nextType });
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell is-center">
                          <input
                            type="checkbox"
                            className="rv-nv-td-chk"
                            aria-label={`${col.name || `第${idx + 1}列`} 不是 NULL`}
                            checked={!col.nullable || col.isPrimaryKey}
                            disabled={col.isPrimaryKey}
                            onChange={(e) => updateColumnAt(idx, { nullable: !e.target.checked })}
                          />
                        </td>
                        <td className="rv-nv-td-cell is-center">
                          <input
                            type="checkbox"
                            className="rv-nv-td-chk"
                            aria-label={`${col.name || `第${idx + 1}列`} 虚拟列`}
                            checked={Boolean(ext.virtual)}
                            onChange={(e) => {
                              const nextV = e.target.checked;
                              updateExtMetaAt(idx, {
                                virtual: nextV,
                                virtualType: ext.virtualType ?? (engine === 'postgres' ? 'STORED' : 'VIRTUAL'),
                              });
                            }}
                          />
                        </td>
                        <td
                          className="rv-nv-td-cell is-center is-key-cell"
                          title={col.isPrimaryKey ? '点击取消主键' : '点击设为主键'}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedColIdx(idx);
                            handleTogglePrimaryKey(idx);
                          }}
                        >
                          {col.isPrimaryKey && (
                            <span className="rv-nv-td-key-badge">
                              <NvMiniPrimaryKey size={13} />
                              {pkOrderMap.size > 1 && pkSeq ? (
                                <span className="rv-nv-td-key-seq mono">{pkSeq}</span>
                              ) : null}
                            </span>
                          )}
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            className="rv-nv-td-input"
                            value={col.comment ?? ''}
                            onFocus={() => setSelectedColIdx(idx)}
                            onChange={(e) =>
                              updateColumnAt(idx, { comment: e.target.value ? e.target.value : null })
                            }
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div
              className="rv-nv-td-splitter"
              role="separator"
              aria-orientation="horizontal"
              title="拖拽调整字段属性面板高度"
              onMouseDown={handleStartSplitDrag}
            >
              <span className="rv-nv-td-splitter-pill" />
            </div>

            <div className="rv-nv-td-props-pane">
              {selectedCol && selectedParsedType ? (
                <div className="rv-nv-td-props-form">
                  <div className="rv-nv-td-prop-row">
                    <label className="rv-nv-td-prop-label">默认:</label>
                    <div className="rv-nv-td-prop-control">
                      <input
                        className="rv-nv-td-prop-input mono"
                        list={`rv-nv-default-presets-${connId}`}
                        disabled={!selectedParsedType.baseType || Boolean(selectedExtMeta.virtual)}
                        value={selectedCol.defaultExpr ?? ''}
                        onChange={(e) =>
                          updateColumnAt(selectedColIdx, {
                            defaultExpr: e.target.value ? e.target.value : null,
                          })
                        }
                      />
                      <datalist id={`rv-nv-default-presets-${connId}`}>
                        <option value="NULL" />
                        <option value="''" />
                        <option value="0" />
                        <option value="CURRENT_TIMESTAMP" />
                      </datalist>
                    </div>
                  </div>

                  {selectedTypeGroup === 'integer' && (
                    <>
                      <div className="rv-nv-td-prop-row">
                        <span className="rv-nv-td-prop-label" />
                        <label className="rv-nv-td-prop-check">
                          <input
                            type="checkbox"
                            checked={Boolean(selectedCol.autoIncrement)}
                            onChange={(e) =>
                              updateColumnAt(selectedColIdx, { autoIncrement: e.target.checked })
                            }
                          />
                          <span>自动递增</span>
                        </label>
                      </div>
                      {engine === 'mysql' && (
                        <>
                          <div className="rv-nv-td-prop-row">
                            <span className="rv-nv-td-prop-label" />
                            <label className="rv-nv-td-prop-check">
                              <input
                                type="checkbox"
                                checked={selectedParsedType.unsigned}
                                onChange={(e) =>
                                  updateColumnAt(selectedColIdx, {
                                    dataType: composeColumnDataType(
                                      { ...selectedParsedType, unsigned: e.target.checked },
                                      engine,
                                    ),
                                  })
                                }
                              />
                              <span>无符号</span>
                            </label>
                          </div>
                          <div className="rv-nv-td-prop-row">
                            <span className="rv-nv-td-prop-label" />
                            <label className="rv-nv-td-prop-check">
                              <input
                                type="checkbox"
                                checked={selectedParsedType.zerofill}
                                onChange={(e) =>
                                  updateColumnAt(selectedColIdx, {
                                    dataType: composeColumnDataType(
                                      { ...selectedParsedType, zerofill: e.target.checked },
                                      engine,
                                    ),
                                  })
                                }
                              />
                              <span>填充零</span>
                            </label>
                          </div>
                        </>
                      )}
                    </>
                  )}

                  {selectedTypeGroup === 'decimal' && engine === 'mysql' && (
                    <>
                      <div className="rv-nv-td-prop-row">
                        <span className="rv-nv-td-prop-label" />
                        <label className="rv-nv-td-prop-check">
                          <input
                            type="checkbox"
                            checked={selectedParsedType.unsigned}
                            onChange={(e) =>
                              updateColumnAt(selectedColIdx, {
                                dataType: composeColumnDataType(
                                  { ...selectedParsedType, unsigned: e.target.checked },
                                  engine,
                                ),
                              })
                            }
                          />
                          <span>无符号</span>
                        </label>
                      </div>
                      <div className="rv-nv-td-prop-row">
                        <span className="rv-nv-td-prop-label" />
                        <label className="rv-nv-td-prop-check">
                          <input
                            type="checkbox"
                            checked={selectedParsedType.zerofill}
                            onChange={(e) =>
                              updateColumnAt(selectedColIdx, {
                                dataType: composeColumnDataType(
                                  { ...selectedParsedType, zerofill: e.target.checked },
                                  engine,
                                ),
                              })
                            }
                          />
                          <span>填充零</span>
                        </label>
                      </div>
                    </>
                  )}

                  {selectedTypeGroup === 'string' && engine === 'mysql' && (
                    <>
                      <div className="rv-nv-td-prop-row">
                        <label className="rv-nv-td-prop-label">字符集:</label>
                        <div className="rv-nv-td-prop-control">
                          <select
                            className="rv-nv-td-prop-select mono"
                            value={selectedExtMeta.charset ?? ''}
                            onChange={(e) =>
                              updateExtMetaAt(selectedColIdx, { charset: e.target.value || undefined })
                            }
                          >
                            <option value="" />
                            {MYSQL_CHARSETS.map((c) => (
                              <option key={c} value={c}>{c}</option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="rv-nv-td-prop-row">
                        <label className="rv-nv-td-prop-label">排序规则:</label>
                        <div className="rv-nv-td-prop-control">
                          <select
                            className="rv-nv-td-prop-select mono"
                            value={selectedExtMeta.collation ?? ''}
                            onChange={(e) =>
                              updateExtMetaAt(selectedColIdx, { collation: e.target.value || undefined })
                            }
                          >
                            <option value="" />
                            {MYSQL_COLLATIONS.map((c) => (
                              <option key={c} value={c}>{c}</option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </>
                  )}

                  {selectedTypeGroup === 'datetime' && engine === 'mysql' && (
                    <div className="rv-nv-td-prop-row">
                      <span className="rv-nv-td-prop-label" />
                      <label className="rv-nv-td-prop-check">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedExtMeta.onUpdateCurrentTimestamp)}
                          onChange={(e) =>
                            updateExtMetaAt(selectedColIdx, {
                              onUpdateCurrentTimestamp: e.target.checked,
                            })
                          }
                        />
                        <span>根据当前时间戳更新</span>
                      </label>
                    </div>
                  )}

                  {selectedTypeGroup === 'enum' && (
                    <div className="rv-nv-td-prop-row">
                      <label className="rv-nv-td-prop-label">值:</label>
                      <div className="rv-nv-td-prop-control">
                        <input
                          className="rv-nv-td-prop-input mono"
                          placeholder="'pending','paid','shipped'"
                          value={selectedParsedType.enumValues}
                          onChange={(e) =>
                            updateColumnAt(selectedColIdx, {
                              dataType: composeColumnDataType(
                                { ...selectedParsedType, enumValues: e.target.value },
                                engine,
                              ),
                            })
                          }
                        />
                      </div>
                    </div>
                  )}

                  {selectedExtMeta.virtual && (
                    <>
                      <div className="rv-nv-td-prop-row">
                        <label className="rv-nv-td-prop-label">虚拟类型:</label>
                        <div className="rv-nv-td-prop-control">
                          <select
                            className="rv-nv-td-prop-select mono"
                            value={selectedExtMeta.virtualType ?? 'VIRTUAL'}
                            onChange={(e) =>
                              updateExtMetaAt(selectedColIdx, {
                                virtualType: e.target.value as 'VIRTUAL' | 'STORED',
                              })
                            }
                          >
                            {engine !== 'postgres' && <option value="VIRTUAL">VIRTUAL</option>}
                            <option value="STORED">STORED</option>
                          </select>
                        </div>
                      </div>
                      <div className="rv-nv-td-prop-row">
                        <label className="rv-nv-td-prop-label">表达式:</label>
                        <div className="rv-nv-td-prop-control">
                          <input
                            className="rv-nv-td-prop-input mono"
                            placeholder="例如 quantity * unit_price"
                            value={selectedExtMeta.virtualExpr ?? ''}
                            onChange={(e) =>
                              updateExtMetaAt(selectedColIdx, { virtualExpr: e.target.value })
                            }
                          />
                        </div>
                      </div>
                    </>
                  )}
                </div>
              ) : null}
            </div>
          </>
        )}

        {/* ================= TAB 2: 索引 (Indexes Grid + Bottom Index Properties) ================= */}
        {section === 'indexes' && (
          <>
            <div className="rv-nv-td-grid-pane" style={{ flex: '1 1 74%' }}>
              <table className="rv-nv-td-grid">
                <thead>
                  <tr>
                    <th className="rv-nv-td-gutter-th" />
                    <th style={{ width: engine === 'sqlite' ? '26%' : '20%' }}>名称</th>
                    <th style={{ width: engine === 'sqlite' ? '34%' : '30%' }}>字段</th>
                    <th style={{ width: engine === 'sqlite' ? '16%' : '13%' }}>索引类型</th>
                    {engine !== 'sqlite' && <th style={{ width: '13%' }}>索引方法</th>}
                    <th>注释</th>
                  </tr>
                </thead>
                <tbody>
                  {indexes.length === 0 ? (
                    <tr>
                      <td colSpan={engine === 'sqlite' ? 5 : 6} className="rv-nv-td-empty">
                        暂无索引，点击上方「添加索引」新增
                      </td>
                    </tr>
                  ) : (
                    indexes.map((ix, idx) => {
                      const extIdx = extIndexByIdx[idx] ?? {};
                      const idxType = extIdx.indexType ?? (ix.unique ? 'UNIQUE' : 'NORMAL');
                      return (
                        <tr
                          key={idx}
                          className={idx === selectedIdxRow ? 'is-selected' : ''}
                          onClick={() => setSelectedIdxRow(idx)}
                        >
                          <td className="rv-nv-td-gutter-td">
                            {idx === selectedIdxRow ? <span className="rv-nv-td-row-caret" /> : null}
                          </td>
                          <td className="rv-nv-td-cell">
                            <input
                              className="rv-nv-td-input mono"
                              value={ix.name}
                              onFocus={() => setSelectedIdxRow(idx)}
                              onChange={(e) => {
                                if (!onChangeIndexes) return;
                                const next = [...indexes];
                                next[idx] = { ...ix, name: e.target.value };
                                onChangeIndexes(next);
                              }}
                            />
                          </td>
                          <td className="rv-nv-td-cell">
                            <input
                              className="rv-nv-td-input mono"
                              placeholder="col1, col2"
                              value={ix.columns.join(', ')}
                              onFocus={() => setSelectedIdxRow(idx)}
                              onChange={(e) => {
                                if (!onChangeIndexes) return;
                                const cols = e.target.value
                                  .split(',')
                                  .map((s) => s.trim())
                                  .filter(Boolean);
                                const next = [...indexes];
                                next[idx] = { ...ix, columns: cols };
                                onChangeIndexes(next);
                              }}
                            />
                          </td>
                          <td className="rv-nv-td-cell">
                            <select
                              className="rv-nv-td-select mono"
                              value={idxType}
                              onFocus={() => setSelectedIdxRow(idx)}
                              onChange={(e) => {
                                const nextType = e.target.value as 'NORMAL' | 'UNIQUE' | 'FULLTEXT' | 'SPATIAL';
                                setExtIndexByIdx((prev) => ({
                                  ...prev,
                                  [idx]: { ...(prev[idx] ?? {}), indexType: nextType },
                                }));
                                if (!onChangeIndexes) return;
                                const next = [...indexes];
                                next[idx] = { ...ix, unique: nextType === 'UNIQUE' };
                                onChangeIndexes(next);
                              }}
                            >
                              <option value="NORMAL">NORMAL</option>
                              <option value="UNIQUE">UNIQUE</option>
                              {engine === 'mysql' && <option value="FULLTEXT">FULLTEXT</option>}
                              {engine === 'mysql' && <option value="SPATIAL">SPATIAL</option>}
                            </select>
                          </td>
                          {engine !== 'sqlite' && (
                            <td className="rv-nv-td-cell">
                              <select
                                className="rv-nv-td-select mono"
                                value={(ix.method ?? '').toUpperCase()}
                                onFocus={() => setSelectedIdxRow(idx)}
                                onChange={(e) => {
                                  if (!onChangeIndexes) return;
                                  const next = [...indexes];
                                  next[idx] = { ...ix, method: e.target.value || null };
                                  onChangeIndexes(next);
                                }}
                              >
                                <option value="" />
                                <option value="BTREE">BTREE</option>
                                <option value="HASH">HASH</option>
                                {engine === 'postgres' && <option value="GIN">GIN</option>}
                                {engine === 'postgres' && <option value="GIST">GIST</option>}
                              </select>
                            </td>
                          )}
                          <td className="rv-nv-td-cell">
                            <input
                              className="rv-nv-td-input"
                              value={extIdx.comment ?? ''}
                              onFocus={() => setSelectedIdxRow(idx)}
                              onChange={(e) =>
                                setExtIndexByIdx((prev) => ({
                                  ...prev,
                                  [idx]: { ...(prev[idx] ?? {}), comment: e.target.value },
                                }))
                              }
                            />
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Engine-Aware Bottom Index Properties Inspector */}
            <div className="rv-nv-td-bottom-divider" />
            <div className="rv-nv-td-props-pane is-index-props">
              <div className="rv-nv-td-props-form">
                {engine === 'mysql' && (
                  <>
                    <div className="rv-nv-td-prop-row">
                      <label className={`rv-nv-td-prop-label ${!selectedIndex ? 'is-disabled' : ''}`}>排序规则:</label>
                      <div className="rv-nv-td-prop-control">
                        <input className="rv-nv-td-prop-input mono" disabled value="" />
                      </div>
                    </div>
                    <div className="rv-nv-td-prop-row">
                      <label className={`rv-nv-td-prop-label ${!selectedIndex ? 'is-disabled' : ''}`}>基数:</label>
                      <div className="rv-nv-td-prop-control">
                        <input className="rv-nv-td-prop-input mono" disabled value="" />
                      </div>
                    </div>
                    <div className="rv-nv-td-prop-row">
                      <label className={`rv-nv-td-prop-label ${!selectedIndex ? 'is-disabled' : ''}`}>已封装:</label>
                      <div className="rv-nv-td-prop-control">
                        <input className="rv-nv-td-prop-input mono" disabled value="" />
                      </div>
                    </div>
                    <div className="rv-nv-td-prop-row">
                      <label className={`rv-nv-td-prop-label ${!selectedIndex ? 'is-disabled' : ''}`}>键块大小:</label>
                      <div className="rv-nv-td-prop-control">
                        <input
                          className="rv-nv-td-prop-input mono is-num-right"
                          disabled={!selectedIndex}
                          value={selectedIndex ? (selectedExtIndex.keyBlockSize ?? '0') : ''}
                          onChange={(e) =>
                            setExtIndexByIdx((prev) => ({
                              ...prev,
                              [selectedIdxRow]: { ...(prev[selectedIdxRow] ?? {}), keyBlockSize: e.target.value },
                            }))
                          }
                        />
                      </div>
                    </div>
                    <div className="rv-nv-td-prop-row">
                      <label className={`rv-nv-td-prop-label ${!selectedIndex ? 'is-disabled' : ''}`}>分析器:</label>
                      <div className="rv-nv-td-prop-control">
                        <input
                          className="rv-nv-td-prop-input mono"
                          disabled={!selectedIndex}
                          value={selectedIndex ? (selectedExtIndex.parser ?? '') : ''}
                          onChange={(e) =>
                            setExtIndexByIdx((prev) => ({
                              ...prev,
                              [selectedIdxRow]: { ...(prev[selectedIdxRow] ?? {}), parser: e.target.value },
                            }))
                          }
                        />
                      </div>
                    </div>
                  </>
                )}
                {engine !== 'mysql' && (
                  <div className="rv-nv-td-prop-row">
                    <label className={`rv-nv-td-prop-label ${!selectedIndex ? 'is-disabled' : ''}`}>部分索引 WHERE:</label>
                    <div className="rv-nv-td-prop-control">
                      <input
                        className="rv-nv-td-prop-input mono"
                        disabled={!selectedIndex}
                        placeholder="status = 'ACTIVE'"
                        value={selectedIndex?.whereClause ?? ''}
                        onChange={(e) => {
                          if (!onChangeIndexes || !selectedIndex) return;
                          const next = [...indexes];
                          next[selectedIdxRow] = {
                            ...selectedIndex,
                            whereClause: e.target.value.trim() || null,
                          };
                          onChangeIndexes(next);
                        }}
                      />
                    </div>
                  </div>
                )}
                {engine === 'mysql' && (
                  <div className="rv-nv-td-prop-row is-full-check">
                    <label className={`rv-nv-td-prop-check ${!selectedIndex ? 'is-disabled' : ''}`}>
                      <input
                        type="checkbox"
                        disabled={!selectedIndex}
                        checked={Boolean(selectedExtIndex.invisible)}
                        onChange={(e) =>
                          setExtIndexByIdx((prev) => ({
                            ...prev,
                            [selectedIdxRow]: { ...(prev[selectedIdxRow] ?? {}), invisible: e.target.checked },
                          }))
                        }
                      />
                      <span>不可视</span>
                    </label>
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {/* ================= TAB 3: 外键 (Exact 7 Navicat Columns, Zero Right-Edge Clipping) ================= */}
        {section === 'fks' && (
          <div className="rv-nv-td-full-pane">
            <table className="rv-nv-td-grid">
              <thead>
                <tr>
                  <th className="rv-nv-td-gutter-th" />
                  <th style={{ width: '15%' }}>名称</th>
                  <th style={{ width: '13%' }}>字段</th>
                  <th style={{ width: '13%' }}>被引用的模式</th>
                  <th style={{ width: '14%' }}>被引用的表</th>
                  <th style={{ width: '13%' }}>被引用的字段</th>
                  <th style={{ width: '14%' }}>删除时</th>
                  <th>更新时</th>
                </tr>
              </thead>
              <tbody>
                {foreignKeys.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="rv-nv-td-empty">
                      暂无外键，点击上方「添加外键」新增
                    </td>
                  </tr>
                ) : (
                  foreignKeys.map((fk, idx) => {
                    const extFk = extFkByIdx[idx] ?? {};
                    const targetTableMeta = availableTables.find((t) => t.name === fk.toTable);
                    return (
                      <tr
                        key={idx}
                        className={idx === selectedFkRow ? 'is-selected' : ''}
                        onClick={() => setSelectedFkRow(idx)}
                      >
                        <td className="rv-nv-td-gutter-td">
                          {idx === selectedFkRow ? <span className="rv-nv-td-row-caret" /> : null}
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            className="rv-nv-td-input mono"
                            value={extFk.name ?? (fk.fromColumn ? `fk_${tableName || 'tbl'}_${fk.fromColumn}` : '')}
                            onFocus={() => setSelectedFkRow(idx)}
                            onChange={(e) =>
                              setExtFkByIdx((prev) => ({
                                ...prev,
                                [idx]: { ...(prev[idx] ?? {}), name: e.target.value },
                              }))
                            }
                          />
                        </td>
                        <td className="rv-nv-td-cell">
                          <select
                            className="rv-nv-td-select mono"
                            value={fk.fromColumn}
                            onFocus={() => setSelectedFkRow(idx)}
                            onChange={(e) => {
                              if (!onChangeForeignKeys) return;
                              const next = [...foreignKeys];
                              next[idx] = { ...fk, fromColumn: e.target.value };
                              onChangeForeignKeys(next);
                            }}
                          >
                            <option value="" />
                            {columns
                              .filter((c) => c.name.trim())
                              .map((c) => (
                                <option key={c.name} value={c.name}>
                                  {c.name}
                                </option>
                              ))}
                          </select>
                        </td>
                        <td className="rv-nv-td-cell">
                          <select
                            className="rv-nv-td-select mono"
                            value={extFk.refSchema ?? schemaName ?? ''}
                            onFocus={() => setSelectedFkRow(idx)}
                            onChange={(e) =>
                              setExtFkByIdx((prev) => ({
                                ...prev,
                                [idx]: { ...(prev[idx] ?? {}), refSchema: e.target.value },
                              }))
                            }
                          >
                            <option value="" />
                            {availableSchemas.map((sc) => (
                              <option key={sc} value={sc}>{sc}</option>
                            ))}
                          </select>
                        </td>
                        <td className="rv-nv-td-cell">
                          {availableTables.length > 0 ? (
                            <select
                              className="rv-nv-td-select mono"
                              value={fk.toTable}
                              onFocus={() => setSelectedFkRow(idx)}
                              onChange={(e) => {
                                if (!onChangeForeignKeys) return;
                                const chosen = availableTables.find((t) => t.name === e.target.value);
                                const defaultToCol =
                                  chosen?.columns.find((c) => c.isPrimaryKey)?.name ??
                                  chosen?.columns[0]?.name ??
                                  'id';
                                const next = [...foreignKeys];
                                next[idx] = { ...fk, toTable: e.target.value, toColumn: defaultToCol };
                                onChangeForeignKeys(next);
                              }}
                            >
                              <option value="" />
                              {availableTables.map((t) => (
                                <option key={t.name} value={t.name}>
                                  {t.name}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              className="rv-nv-td-input mono"
                              value={fk.toTable}
                              onFocus={() => setSelectedFkRow(idx)}
                              onChange={(e) => {
                                if (!onChangeForeignKeys) return;
                                const next = [...foreignKeys];
                                next[idx] = { ...fk, toTable: e.target.value };
                                onChangeForeignKeys(next);
                              }}
                            />
                          )}
                        </td>
                        <td className="rv-nv-td-cell">
                          {targetTableMeta && targetTableMeta.columns.length > 0 ? (
                            <select
                              className="rv-nv-td-select mono"
                              value={fk.toColumn}
                              onFocus={() => setSelectedFkRow(idx)}
                              onChange={(e) => {
                                if (!onChangeForeignKeys) return;
                                const next = [...foreignKeys];
                                next[idx] = { ...fk, toColumn: e.target.value };
                                onChangeForeignKeys(next);
                              }}
                            >
                              <option value="" />
                              {targetTableMeta.columns.map((c) => (
                                <option key={c.name} value={c.name}>
                                  {c.name}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              className="rv-nv-td-input mono"
                              value={fk.toColumn}
                              onFocus={() => setSelectedFkRow(idx)}
                              onChange={(e) => {
                                if (!onChangeForeignKeys) return;
                                const next = [...foreignKeys];
                                next[idx] = { ...fk, toColumn: e.target.value };
                                onChangeForeignKeys(next);
                              }}
                            />
                          )}
                        </td>
                        <td className="rv-nv-td-cell">
                          <select
                            className="rv-nv-td-select mono"
                            value={fk.onDelete ?? 'NO ACTION'}
                            onFocus={() => setSelectedFkRow(idx)}
                            onChange={(e) => {
                              if (!onChangeForeignKeys) return;
                              const next = [...foreignKeys];
                              next[idx] = { ...fk, onDelete: e.target.value };
                              onChangeForeignKeys(next);
                            }}
                          >
                            {FK_ACTIONS.map((a) => (
                              <option key={a} value={a}>{a}</option>
                            ))}
                          </select>
                        </td>
                        <td className="rv-nv-td-cell">
                          <select
                            className="rv-nv-td-select mono"
                            value={fk.onUpdate ?? 'NO ACTION'}
                            onFocus={() => setSelectedFkRow(idx)}
                            onChange={(e) => {
                              if (!onChangeForeignKeys) return;
                              const next = [...foreignKeys];
                              next[idx] = { ...fk, onUpdate: e.target.value };
                              onChangeForeignKeys(next);
                            }}
                          >
                            {FK_ACTIONS.map((a) => (
                              <option key={a} value={a}>{a}</option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* ================= TAB 4: 检查 (Exact 3 Navicat Columns: 名称 | 检查 | 不强制实施) ================= */}
        {section === 'checks' && (
          <div className="rv-nv-td-full-pane">
            <table className="rv-nv-td-grid">
              <thead>
                <tr>
                  <th className="rv-nv-td-gutter-th" />
                  <th style={{ width: '24%' }}>名称</th>
                  <th>检查</th>
                  <th style={{ width: 96, textAlign: 'center' }}>不强制实施</th>
                </tr>
              </thead>
              <tbody>
                {checks.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="rv-nv-td-empty">
                      暂无检查约束，点击上方「添加检查」新增（例如 amount &gt;= 0）
                    </td>
                  </tr>
                ) : (
                  checks.map((chk, idx) => {
                    const extChk = extCheckByIdx[idx] ?? {};
                    return (
                      <tr
                        key={idx}
                        className={idx === selectedChkRow ? 'is-selected' : ''}
                        onClick={() => setSelectedChkRow(idx)}
                      >
                        <td className="rv-nv-td-gutter-td">
                          {idx === selectedChkRow ? <span className="rv-nv-td-row-caret" /> : null}
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            className="rv-nv-td-input mono"
                            value={chk.name}
                            onFocus={() => setSelectedChkRow(idx)}
                            onChange={(e) => {
                              if (!onChangeChecks) return;
                              const next = [...checks];
                              next[idx] = { ...chk, name: e.target.value };
                              onChangeChecks(next);
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            className="rv-nv-td-input mono"
                            value={chk.expression}
                            onFocus={() => setSelectedChkRow(idx)}
                            onChange={(e) => {
                              if (!onChangeChecks) return;
                              const next = [...checks];
                              next[idx] = { ...chk, expression: e.target.value };
                              onChangeChecks(next);
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell is-center">
                          <input
                            type="checkbox"
                            className="rv-nv-td-chk"
                            aria-label="不强制实施"
                            checked={Boolean(extChk.notEnforced)}
                            onChange={(e) =>
                              setExtCheckByIdx((prev) => ({
                                ...prev,
                                [idx]: { ...(prev[idx] ?? {}), notEnforced: e.target.checked },
                              }))
                            }
                          />
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* ================= TAB 5: 触发器 (Exact Screenshot 5: Top Grid + Bottom "定义" Line-Numbered Editor) ================= */}
        {section === 'triggers' && (
          <>
            <div className="rv-nv-td-grid-pane" style={{ flex: '1 1 70%' }}>
              <table className="rv-nv-td-grid">
                <thead>
                  <tr>
                    <th className="rv-nv-td-gutter-th" />
                    <th style={{ width: '26%' }}>名称</th>
                    <th style={{ width: 108 }}>触发</th>
                    <th style={{ width: 72, textAlign: 'center' }}>插入</th>
                    <th style={{ width: 72, textAlign: 'center' }}>更新</th>
                    <th style={{ width: 72, textAlign: 'center' }}>删除</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {triggers.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="rv-nv-td-empty">
                        暂无触发器，点击上方「添加触发器」新增
                      </td>
                    </tr>
                  ) : (
                    triggers.map((tr, idx) => (
                      <tr
                        key={idx}
                        className={idx === selectedTrgRow ? 'is-selected' : ''}
                        onClick={() => setSelectedTrgRow(idx)}
                      >
                        <td className="rv-nv-td-gutter-td">
                          {idx === selectedTrgRow ? <span className="rv-nv-td-row-caret" /> : null}
                        </td>
                        <td className="rv-nv-td-cell">
                          <input
                            className="rv-nv-td-input mono"
                            value={tr.name}
                            onFocus={() => setSelectedTrgRow(idx)}
                            onChange={(e) => {
                              const next = [...triggers];
                              next[idx] = { ...tr, name: e.target.value };
                              setTriggers(next);
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell">
                          <select
                            className="rv-nv-td-select mono"
                            value={tr.timing}
                            onFocus={() => setSelectedTrgRow(idx)}
                            onChange={(e) => {
                              const next = [...triggers];
                              next[idx] = { ...tr, timing: e.target.value as 'BEFORE' | 'AFTER' };
                              setTriggers(next);
                            }}
                          >
                            <option value="BEFORE">BEFORE</option>
                            <option value="AFTER">AFTER</option>
                          </select>
                        </td>
                        <td className="rv-nv-td-cell is-center">
                          <input
                            type="checkbox"
                            className="rv-nv-td-chk"
                            checked={tr.onInsert}
                            onChange={(e) => {
                              const next = [...triggers];
                              next[idx] = { ...tr, onInsert: e.target.checked };
                              setTriggers(next);
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell is-center">
                          <input
                            type="checkbox"
                            className="rv-nv-td-chk"
                            checked={tr.onUpdate}
                            onChange={(e) => {
                              const next = [...triggers];
                              next[idx] = { ...tr, onUpdate: e.target.checked };
                              setTriggers(next);
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell is-center">
                          <input
                            type="checkbox"
                            className="rv-nv-td-chk"
                            checked={tr.onDelete}
                            onChange={(e) => {
                              const next = [...triggers];
                              next[idx] = { ...tr, onDelete: e.target.checked };
                              setTriggers(next);
                            }}
                          />
                        </td>
                        <td className="rv-nv-td-cell" />
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="rv-nv-td-trigger-def-wrap">
              <div className="rv-nv-td-subtab-strip">
                <span className="rv-nv-td-subtab-item is-active">定义</span>
              </div>
              <div className="rv-nv-td-code-editor-shell mono">
                <div className="rv-nv-td-sql-gutter" aria-hidden="true">
                  {Array.from({ length: triggerBodyLines }, (_, i) => (
                    <div key={i}>{i + 1}</div>
                  ))}
                </div>
                <textarea
                  className="rv-nv-td-code-textarea mono"
                  disabled={!triggers[selectedTrgRow]}
                  placeholder={triggers[selectedTrgRow] ? 'BEGIN\n  -- 在此编写触发器定义\nEND;' : ''}
                  value={triggers[selectedTrgRow]?.body ?? ''}
                  onChange={(e) => {
                    if (!triggers[selectedTrgRow]) return;
                    const next = [...triggers];
                    next[selectedTrgRow] = { ...next[selectedTrgRow]!, body: e.target.value };
                    setTriggers(next);
                  }}
                />
              </div>
            </div>
          </>
        )}

        {/* ================= TAB 6: 选项 (Exact Screenshot 6 Fields + 分区) ================= */}
        {section === 'options' && (
          <div className="rv-nv-td-form-pane">
            <div className="rv-nv-td-props-form is-options-form">
              <div className="rv-nv-td-prop-row">
                <label className="rv-nv-td-prop-label">引擎:</label>
                <div className="rv-nv-td-prop-control">
                  <select
                    className="rv-nv-td-prop-select mono"
                    disabled={engine !== 'mysql'}
                    value={extOpts.engineName ?? ''}
                    onChange={(e) => setExtOpts((p) => ({ ...p, engineName: e.target.value }))}
                  >
                    <option value="" />
                    {MYSQL_ENGINES.map((eng) => (
                      <option key={eng} value={eng}>{eng}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rv-nv-td-prop-row">
                <label className="rv-nv-td-prop-label">表空间:</label>
                <div className="rv-nv-td-prop-control">
                  <input
                    className="rv-nv-td-prop-input mono"
                    value={extOpts.tablespace ?? ''}
                    onChange={(e) => setExtOpts((p) => ({ ...p, tablespace: e.target.value }))}
                  />
                </div>
              </div>

              <div className="rv-nv-td-prop-row">
                <label className="rv-nv-td-prop-label">字符集:</label>
                <div className="rv-nv-td-prop-control">
                  <select
                    className="rv-nv-td-prop-select mono"
                    value={tableOptions.charset ?? ''}
                    onChange={(e) =>
                      onChangeTableOptions?.({
                        ...tableOptions,
                        charset: e.target.value || null,
                      })
                    }
                  >
                    <option value="" />
                    {MYSQL_CHARSETS.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rv-nv-td-prop-row">
                <label className="rv-nv-td-prop-label">排序规则:</label>
                <div className="rv-nv-td-prop-control">
                  <select
                    className="rv-nv-td-prop-select mono"
                    value={tableOptions.collation ?? ''}
                    onChange={(e) =>
                      onChangeTableOptions?.({
                        ...tableOptions,
                        collation: e.target.value || null,
                      })
                    }
                  >
                    <option value="" />
                    {MYSQL_COLLATIONS.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rv-nv-td-prop-row">
                <label className="rv-nv-td-prop-label">行格式:</label>
                <div className="rv-nv-td-prop-control">
                  <select
                    className="rv-nv-td-prop-select mono"
                    disabled={engine !== 'mysql'}
                    value={extOpts.rowFormat ?? ''}
                    onChange={(e) => setExtOpts((p) => ({ ...p, rowFormat: e.target.value }))}
                  >
                    <option value="" />
                    {MYSQL_ROW_FORMATS.map((rf) => (
                      <option key={rf} value={rf}>{rf}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="rv-nv-td-prop-row is-short-num">
                <label className="rv-nv-td-prop-label">平均行长度:</label>
                <div className="rv-nv-td-prop-control">
                  <input
                    className="rv-nv-td-prop-input mono"
                    value={extOpts.avgRowLength ?? '0'}
                    onChange={(e) => setExtOpts((p) => ({ ...p, avgRowLength: e.target.value }))}
                  />
                </div>
              </div>

              <div className="rv-nv-td-prop-row is-short-num">
                <label className="rv-nv-td-prop-label">最大行数:</label>
                <div className="rv-nv-td-prop-control">
                  <input
                    className="rv-nv-td-prop-input mono"
                    value={extOpts.maxRows ?? '0'}
                    onChange={(e) => setExtOpts((p) => ({ ...p, maxRows: e.target.value }))}
                  />
                </div>
              </div>

              <div className="rv-nv-td-prop-row is-short-num">
                <label className="rv-nv-td-prop-label">最小行数:</label>
                <div className="rv-nv-td-prop-control">
                  <input
                    className="rv-nv-td-prop-input mono"
                    value={extOpts.minRows ?? '0'}
                    onChange={(e) => setExtOpts((p) => ({ ...p, minRows: e.target.value }))}
                  />
                </div>
              </div>

              <div className="rv-nv-td-prop-row is-short-num">
                <label className="rv-nv-td-prop-label">键块大小:</label>
                <div className="rv-nv-td-prop-control">
                  <input
                    className="rv-nv-td-prop-input mono"
                    value={extOpts.keyBlockSize ?? '0'}
                    onChange={(e) => setExtOpts((p) => ({ ...p, keyBlockSize: e.target.value }))}
                  />
                </div>
              </div>

              <div className="rv-nv-td-partition-row">
                <button
                  type="button"
                  className="rv-nv-td-partition-btn"
                  onClick={() => setPartitionOpen((v) => !v)}
                >
                  分区
                </button>
              </div>

              {partitionOpen && (
                <div className="rv-nv-td-partition-box">
                  <div className="rv-nv-td-prop-row">
                    <label className="rv-nv-td-prop-label">分区方式:</label>
                    <div className="rv-nv-td-prop-control">
                      <select
                        className="rv-nv-td-prop-select mono"
                        value={extOpts.partitionBy ?? ''}
                        onChange={(e) =>
                          setExtOpts((p) => ({
                            ...p,
                            partitionBy: e.target.value as ExtendedTableOptions['partitionBy'],
                          }))
                        }
                      >
                        <option value="">无分区</option>
                        <option value="HASH">HASH</option>
                        <option value="KEY">KEY</option>
                        <option value="RANGE">RANGE</option>
                        <option value="LIST">LIST</option>
                      </select>
                    </div>
                  </div>
                  <div className="rv-nv-td-prop-row">
                    <label className="rv-nv-td-prop-label">分区表达式:</label>
                    <div className="rv-nv-td-prop-control">
                      <input
                        className="rv-nv-td-prop-input mono"
                        placeholder="例如 id 或 YEAR(created_at)"
                        value={extOpts.partitionExpr ?? ''}
                        onChange={(e) => setExtOpts((p) => ({ ...p, partitionExpr: e.target.value }))}
                      />
                    </div>
                  </div>
                  <div className="rv-nv-td-prop-row is-short-num">
                    <label className="rv-nv-td-prop-label">分区数:</label>
                    <div className="rv-nv-td-prop-control">
                      <input
                        className="rv-nv-td-prop-input mono"
                        placeholder="4"
                        value={extOpts.partitionCount ?? ''}
                        onChange={(e) => setExtOpts((p) => ({ ...p, partitionCount: e.target.value }))}
                      />
                    </div>
                  </div>
                </div>
              )}

              {!isCreate && onChangeAllowDestructiveDrop && (
                <div className="rv-nv-td-prop-row is-full-check" style={{ marginTop: 6 }}>
                  <label className="rv-nv-td-prop-check">
                    <input
                      type="checkbox"
                      checked={allowDestructiveDrop}
                      onChange={(e) => onChangeAllowDestructiveDrop(e.target.checked)}
                    />
                    <span className={allowDestructiveDrop ? 'warn' : ''}>
                      允许执行破坏性 DROP 变更（执行前需二次确认表名）
                    </span>
                  </label>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================= TAB 7: 注释 (Exact Screenshot 7: Borderless Pure-White Canvas) ================= */}
        {section === 'comment' && (
          <div className="rv-nv-td-comment-pane">
            <textarea
              className="rv-nv-td-comment-area"
              placeholder=""
              aria-label="表注释"
              value={tableOptions.comment ?? ''}
              onChange={(e) =>
                onChangeTableOptions?.({
                  ...tableOptions,
                  comment: e.target.value ? e.target.value : null,
                })
              }
            />
          </div>
        )}

        {/* ================= TAB 8: SQL 预览 (Exact Screenshot 8: 更改 | DDL Sub-Tabs + Blue SQL Keywords) ================= */}
        {section === 'sql' && (
          <div className="rv-nv-td-sql-pane">
            <div className="rv-nv-td-sql-subtabs" role="tablist" aria-label="SQL 预览模式">
              <button
                type="button"
                role="tab"
                aria-selected={sqlPreviewMode === 'changes'}
                className={`rv-nv-td-sql-subtab ${sqlPreviewMode === 'changes' ? 'is-active' : ''}`}
                onClick={() => setSqlPreviewMode('changes')}
              >
                更改
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sqlPreviewMode === 'ddl'}
                className={`rv-nv-td-sql-subtab ${sqlPreviewMode === 'ddl' ? 'is-active' : ''}`}
                onClick={() => setSqlPreviewMode('ddl')}
              >
                DDL
              </button>
            </div>

            {failureRecovery && (
              <div className="rv-ddl-recovery-card" style={{ margin: '10px 12px 0' }}>
                <div className="rv-history-meta mono" style={{ color: 'var(--danger)' }}>
                  <IconAlertTriangle size={13} />
                  <strong>DDL 执行失败 · 已安全回滚并保留诊断</strong>
                  {failureRecovery.auditId && (
                    <span>审计 {failureRecovery.auditId.slice(0, 8)}</span>
                  )}
                </div>
                <div className="mono" style={{ fontSize: 12 }}>{failureRecovery.message}</div>
                <ul className="rv-ddl-recovery-list">
                  {failureRecovery.recoverySteps.map((step, idx) => (
                    <li key={idx}>{step}</li>
                  ))}
                </ul>
              </div>
            )}

            {plan && (
              <div className="rv-nv-td-plan-banner">
                <div className="rv-history-meta mono" style={{ flexWrap: 'wrap' }}>
                  <span className="rv-status-pill rv-status-completed">PLAN {plan.planId.slice(0, 8)}</span>
                  <span>{plan.sourceEngine.toUpperCase()}</span>
                  {ttlRemainingSec != null && <span>TTL {ttlRemainingSec}s</span>}
                  <span className={plan.executable ? 'ok' : 'warn'}>
                    {plan.executable ? '可执行' : '仅预览（需重建表）'}
                  </span>
                </div>

                {plan.warnings.map((w, i) => (
                  <div
                    key={`${w.code}-${i}`}
                    className={w.severity === 'danger' ? 'rv-error-banner mono' : 'rv-warn-banner mono'}
                  >
                    <IconAlertTriangle size={12} />
                    <span>[{w.code}] {w.message}</span>
                  </div>
                ))}

                {gate?.requiresDestructiveConfirm && (
                  <label className="rv-field">
                    <span>高危变更确认：请输入表名 “{tableName}”</span>
                    <input
                      className="rv-input mono"
                      value={confirmedTableName}
                      onChange={(e) => setConfirmedTableName(e.target.value)}
                      placeholder={tableName}
                    />
                  </label>
                )}

                {gate?.reason === 'CAPABILITY_REQUIRED_OR_EXPIRED' && (
                  <div className="rv-error-banner mono" style={{ justifyContent: 'space-between', borderRadius: 4 }}>
                    <span>生产环境 DDL 需要先解锁写入权限</span>
                    {onRequestUnlockProd && (
                      <button type="button" className="btn" onClick={onRequestUnlockProd}>
                        <IconUnlock size={12} />
                        <span>申请生产临时解锁</span>
                      </button>
                    )}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!gate?.canExecute}
                    onClick={() => onExecutePlan(plan.planId, confirmedTableName)}
                  >
                    <IconPlay size={12} />
                    <span>{isCreate ? '确认创建表' : '执行迁移计划'}</span>
                  </button>
                </div>
              </div>
            )}

            <div className="rv-nv-td-sql-viewer mono">
              <pre className="rv-nv-td-sql-code">{renderHighlightedSql(activePreviewSql)}</pre>
            </div>
          </div>
        )}
      </div>

      {/* Navicat Bottom Summary Strip (Matches Screenshots 3 & 6: 字段数: N | 索引数 / 外键数) */}
      <div className="rv-nv-td-footer">
        <span className="rv-nv-td-footer-cell">字段数: {namedFieldCount}</span>
        {section === 'indexes' && (
          <span className="rv-nv-td-footer-cell">索引数: {indexes.length}</span>
        )}
        {section === 'fks' && (
          <span className="rv-nv-td-footer-cell">外键数: {foreignKeys.length}</span>
        )}
        {section === 'checks' && (
          <span className="rv-nv-td-footer-cell">检查数: {checks.length}</span>
        )}
        {section === 'triggers' && (
          <span className="rv-nv-td-footer-cell">触发器数: {triggers.length}</span>
        )}
      </div>

      {/* Navicat "输入表名" Modal on Save (Untitled Create Mode) */}
      {saveNameModalOpen && (
        <div className="rv-modal-backdrop" onClick={() => setSaveNameModalOpen(false)}>
          <div
            className="rv-modal"
            role="dialog"
            aria-modal="true"
            aria-label="输入表名"
            style={{ maxWidth: 400 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rv-modal-header">
              <h3>输入表名</h3>
              <button
                type="button"
                className="rv-icon-btn-xs"
                onClick={() => setSaveNameModalOpen(false)}
                aria-label="关闭"
              >
                <IconX size={14} />
              </button>
            </div>
            <div className="rv-modal-body">
              <label className="rv-field">
                <span>表名:</span>
                <input
                  className="rv-input mono"
                  autoFocus
                  placeholder="例如 users / order_logs"
                  value={saveNameDraft}
                  onChange={(e) => setSaveNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleConfirmSaveName();
                    }
                  }}
                />
              </label>
            </div>
            <div className="rv-modal-footer">
              <button type="button" className="btn" onClick={() => setSaveNameModalOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!saveNameDraft.trim()}
                onClick={() => void handleConfirmSaveName()}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
