import React, { useEffect, useRef, useState } from 'react';
import { IconCheck, IconChevronDown } from './Icons';

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
}

export interface CustomSelectProps<T extends string = string> {
  value: T;
  options: Array<SelectOption<T>>;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  style?: React.CSSProperties;
  onChange: (value: T) => void;
}

export function CustomSelect<T extends string = string>({
  value,
  options,
  placeholder = '请选择',
  ariaLabel,
  className = '',
  style,
  onChange,
}: CustomSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const selected = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`rv-cselect ${open ? 'is-open' : ''} ${className}`} style={style}>
      <button
        type="button"
        className="rv-cselect-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={`rv-truncate ${selected ? '' : 'rv-muted'}`}>
          {selected ? selected.label : placeholder}
        </span>
        <IconChevronDown size={12} className="rv-cselect-chevron" />
      </button>

      {open && (
        <div className="rv-cselect-menu" role="listbox" aria-label={ariaLabel}>
          {options.map((opt) => {
            const isSel = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSel}
                className={`rv-cselect-item ${isSel ? 'is-selected' : ''}`}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
              >
                <span className="rv-truncate">{opt.label}</span>
                {isSel && <IconCheck size={12} className="rv-cselect-check" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
