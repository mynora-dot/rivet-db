import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconCheck, IconChevronRight } from './Icons';

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  separator?: boolean;
  children?: ContextMenuItem[];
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
  const subMenuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [openSubId, setOpenSubId] = useState<string | null>(null);
  const [subAnchorRect, setSubAnchorRect] = useState<{
    left: number;
    right: number;
    top: number;
  } | null>(null);
  const [subPos, setSubPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useEffect(() => {
    setOpenSubId(null);
    setSubAnchorRect(null);
  }, [menu]);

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

  useLayoutEffect(() => {
    if (!openSubId || !subAnchorRect) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = subMenuRef.current?.getBoundingClientRect();
    const w = rect?.width ?? 180;
    const h = rect?.height ?? 160;
    let left = subAnchorRect.right - 2;
    if (left + w > vw - 8) {
      left = Math.max(8, subAnchorRect.left - w + 2);
    }
    const top = Math.max(8, Math.min(subAnchorRect.top - 5, vh - h - 8));
    setSubPos({ left, top });
  }, [openSubId, subAnchorRect]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const inMain = menuRef.current?.contains(target) ?? false;
      const inSub = subMenuRef.current?.contains(target) ?? false;
      if (!inMain && !inSub) {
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
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (
        target &&
        ((menuRef.current && menuRef.current.contains(target)) ||
          (subMenuRef.current && subMenuRef.current.contains(target)))
      ) {
        return;
      }
      onClose();
    };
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

  const activeSubItem = openSubId
    ? menu.items.find((it) => it.id === openSubId && it.children && it.children.length > 0) ?? null
    : null;

  const renderIcon = (item: ContextMenuItem) => {
    if (item.icon) return item.icon;
    if (item.checked) return <IconCheck size={12} />;
    return null;
  };

  return (
    <>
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
          const hasSub = Boolean(item.children && item.children.length > 0);
          const leading = renderIcon(item);
          return (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              aria-haspopup={hasSub ? 'menu' : undefined}
              aria-expanded={hasSub ? openSubId === item.id : undefined}
              disabled={item.disabled}
              className={`rv-context-menu-item ${item.danger ? 'is-danger' : ''} ${
                hasSub && openSubId === item.id ? 'is-sub-open' : ''
              }`}
              onMouseEnter={(e) => {
                if (hasSub && !item.disabled) {
                  const r = e.currentTarget.getBoundingClientRect();
                  setOpenSubId(item.id);
                  setSubAnchorRect({ left: r.left, right: r.right, top: r.top });
                } else if (openSubId !== null) {
                  setOpenSubId(null);
                  setSubAnchorRect(null);
                }
              }}
              onClick={(e) => {
                if (item.disabled) return;
                if (hasSub) {
                  const r = e.currentTarget.getBoundingClientRect();
                  setOpenSubId(item.id);
                  setSubAnchorRect({ left: r.left, right: r.right, top: r.top });
                  return;
                }
                onClose();
                item.onSelect?.();
              }}
            >
              <span className="rv-context-menu-icon">{leading}</span>
              <span className="rv-context-menu-label">{item.label}</span>
              {item.shortcut && <kbd className="rv-context-menu-kbd mono">{item.shortcut}</kbd>}
              {hasSub && (
                <span className="rv-context-menu-arrow">
                  <IconChevronRight size={11} />
                </span>
              )}
            </button>
          );
        })}
      </div>

      {activeSubItem && activeSubItem.children && (
        <div
          ref={subMenuRef}
          className="rv-context-menu rv-context-submenu"
          role="menu"
          style={{ left: subPos.left, top: subPos.top }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {activeSubItem.children.map((child) => {
            if (child.separator) {
              return <div key={child.id} className="rv-context-menu-sep" role="separator" />;
            }
            const childLeading = renderIcon(child);
            return (
              <button
                key={child.id}
                type="button"
                role="menuitem"
                disabled={child.disabled}
                className={`rv-context-menu-item ${child.danger ? 'is-danger' : ''}`}
                onClick={() => {
                  if (child.disabled) return;
                  onClose();
                  child.onSelect?.();
                }}
              >
                <span className="rv-context-menu-icon">{childLeading}</span>
                <span className="rv-context-menu-label">{child.label}</span>
                {child.checked && child.icon && (
                  <span className="rv-context-menu-arrow" style={{ color: 'var(--accent-text)' }}>
                    <IconCheck size={11} />
                  </span>
                )}
                {child.shortcut && <kbd className="rv-context-menu-kbd mono">{child.shortcut}</kbd>}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
};
