import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  onSelect?: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  title?: string;
  items: ContextMenuItem[];
}

export interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({ menu, onClose }) => {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useLayoutEffect(() => {
    if (!menu) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = menuRef.current?.getBoundingClientRect();
    const w = rect?.width ?? 210;
    const h = rect?.height ?? 240;
    const left = Math.max(8, Math.min(menu.x, vw - w - 8));
    const top = Math.max(8, Math.min(menu.y, vh - h - 8));
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onScroll = () => onClose();
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  return (
    <div
      ref={menuRef}
      className="rv-context-menu"
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.title && <div className="rv-context-menu-title mono">{menu.title}</div>}
      {menu.items.map((item) => {
        if (item.separator) {
          return <div key={item.id} className="rv-context-menu-sep" role="separator" />;
        }
        return (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            className={`rv-context-menu-item ${item.danger ? 'is-danger' : ''}`}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect?.();
            }}
          >
            <span className="rv-context-menu-icon">{item.icon}</span>
            <span className="rv-context-menu-label">{item.label}</span>
            {item.shortcut && <kbd className="rv-context-menu-kbd mono">{item.shortcut}</kbd>}
          </button>
        );
      })}
    </div>
  );
};
