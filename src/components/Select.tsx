import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconCheck, IconChevronDown, IconSearch } from './Icons';

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  badge?: string;
  icon?: React.ReactNode;
  muted?: boolean;
}

export interface CustomSelectProps<T extends string = string> {
  value: T;
  options: Array<SelectOption<T>>;
  placeholder?: string;
  ariaLabel?: string;
  title?: string;
  leadingIcon?: React.ReactNode;
  disabled?: boolean;
  size?: 'xs' | 'sm' | 'md';
  placement?: 'down' | 'up';
  searchable?: boolean;
  menuMinWidth?: number;
  className?: string;
  style?: React.CSSProperties;
  onChange: (value: T) => void;
}

interface MenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  minWidth: number;
  maxHeight: number;
  direction: 'down' | 'up';
}

export function CustomSelect<T extends string = string>({
  value,
  options,
  placeholder = '请选择',
  ariaLabel,
  title,
  leadingIcon,
  disabled = false,
  size = 'md',
  placement = 'down',
  searchable = false,
  menuMinWidth,
  className = '',
  style,
  onChange,
}: CustomSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [highlightIdx, setHighlightIdx] = useState<number>(-1);
  const [menuPos, setMenuPos] = useState<MenuPosition | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selected = options.find((o) => o.value === value);

  const filteredOptions = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.badge && o.badge.toLowerCase().includes(q)),
    );
  }, [options, search]);

  const computeMenuPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const desiredMin = Math.max(rect.width, menuMinWidth ?? 0);
    const maxWidth = Math.min(340, window.innerWidth - margin * 2);
    const minW = Math.min(desiredMin, maxWidth);

    let left = rect.left;
    if (left + minW > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - margin - minW);
    }

    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const preferUp = placement === 'up' || (spaceBelow < 180 && spaceAbove > spaceBelow);

    if (preferUp) {
      setMenuPos({
        left,
        bottom: window.innerHeight - rect.top + 4,
        minWidth: minW,
        maxHeight: Math.max(120, Math.min(280, spaceAbove - 6)),
        direction: 'up',
      });
    } else {
      setMenuPos({
        left,
        top: rect.bottom + 4,
        minWidth: minW,
        maxHeight: Math.max(120, Math.min(280, spaceBelow - 6)),
        direction: 'down',
      });
    }
  }, [menuMinWidth, placement]);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null);
      return;
    }
    computeMenuPosition();
  }, [computeMenuPosition, open]);

  useEffect(() => {
    if (!open) {
      setSearch('');
      setHighlightIdx(-1);
      return;
    }
    const selIndex = filteredOptions.findIndex((o) => o.value === value);
    setHighlightIdx(selIndex >= 0 ? selIndex : 0);
  }, [open, filteredOptions, value]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        rootRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((i) =>
          filteredOptions.length === 0 ? -1 : (i + 1) % filteredOptions.length,
        );
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((i) =>
          filteredOptions.length === 0
            ? -1
            : (i - 1 + filteredOptions.length) % filteredOptions.length,
        );
      } else if (e.key === 'Enter' && highlightIdx >= 0 && filteredOptions[highlightIdx]) {
        e.preventDefault();
        onChange(filteredOptions[highlightIdx]!.value);
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onRelayout = () => computeMenuPosition();

    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onRelayout);
    window.addEventListener('scroll', onRelayout, true);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onRelayout);
      window.removeEventListener('scroll', onRelayout, true);
    };
  }, [computeMenuPosition, filteredOptions, highlightIdx, onChange, open]);

  const showSearch = searchable && options.length >= 7;

  const menuEl =
    open && menuPos
      ? createPortal(
          <div
            ref={menuRef}
            className={`rv-cselect-menu rv-cselect-portal ${menuPos.direction === 'up' ? 'is-up' : ''}`}
            role="listbox"
            aria-label={ariaLabel}
            style={{
              position: 'fixed',
              left: `${menuPos.left}px`,
              top: menuPos.top !== undefined ? `${menuPos.top}px` : undefined,
              bottom: menuPos.bottom !== undefined ? `${menuPos.bottom}px` : undefined,
              minWidth: `${menuPos.minWidth}px`,
              maxHeight: `${menuPos.maxHeight}px`,
            }}
          >
            {showSearch && (
              <div className="rv-cselect-search">
                <IconSearch size={11} />
                <input
                  autoFocus
                  className="rv-cselect-search-input"
                  placeholder="筛选..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            )}
            <div className="rv-cselect-list">
              {filteredOptions.length === 0 ? (
                <div className="rv-cselect-empty">无匹配项</div>
              ) : (
                filteredOptions.map((opt, idx) => {
                  const isSel = opt.value === value;
                  const isHi = idx === highlightIdx;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="option"
                      aria-selected={isSel}
                      className={`rv-cselect-item ${isSel ? 'is-selected' : ''} ${isHi ? 'is-highlighted' : ''} ${opt.muted ? 'is-muted-opt' : ''}`}
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onClick={() => {
                        onChange(opt.value);
                        setOpen(false);
                      }}
                    >
                      <span className="rv-cselect-item-left">
                        {opt.icon && <span className="rv-cselect-opt-icon">{opt.icon}</span>}
                        <span className="rv-truncate">{opt.label}</span>
                      </span>
                      <span className="rv-cselect-item-right">
                        {opt.badge && <span className="rv-cselect-badge mono">{opt.badge}</span>}
                        {isSel && <IconCheck size={12} className="rv-cselect-check" />}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      ref={rootRef}
      className={`rv-cselect is-size-${size} ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''} ${className}`}
      style={style}
      title={title}
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className="rv-cselect-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          if (!disabled) setOpen((o) => !o);
        }}
      >
        <span className="rv-cselect-trigger-left">
          {leadingIcon && <span className="rv-cselect-leading">{leadingIcon}</span>}
          <span className={`rv-truncate ${selected ? '' : 'rv-muted'}`}>
            {selected ? selected.label : placeholder}
          </span>
        </span>
        <IconChevronDown size={11} className="rv-cselect-chevron" />
      </button>

      {menuEl}
    </div>
  );
}
