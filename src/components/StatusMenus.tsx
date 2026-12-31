import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";

// The status bar menus of Visual Studio: the branch picker and the network
// operations menu both fly up from the bottom-right corner.
export interface StatusMenuItem {
  id: string;
  label: string;
  checked?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  section?: string;
}

export default function StatusMenu({
  anchor,
  title,
  items,
  busy,
  onSelect,
  onItemContextMenu,
  tabs,
  activeTab,
  onTabChange,
  className = "",
  onClose,
}: {
  anchor: HTMLElement | null;
  title?: string;
  items: StatusMenuItem[];
  busy?: boolean;
  onSelect: (id: string) => void;
  onItemContextMenu?: (item: StatusMenuItem, anchor: HTMLElement) => void;
  tabs?: { id: string; label: string }[];
  activeTab?: string;
  onTabChange?: (id: string) => void;
  className?: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  // 高度随内容变化（切换标签、分支名换行），每次变化都重新贴到状态栏上方。
  useLayoutEffect(() => {
    const element = ref.current;
    if (!anchor || !element) return;
    const place = () => {
      const target = anchor.getBoundingClientRect();
      const rect = element.getBoundingClientRect();
      setPosition({
        x: Math.max(
          8,
          Math.min(
            target.right - rect.width,
            window.innerWidth - rect.width - 8,
          ),
        ),
        y: Math.max(8, target.top - rect.height - 6),
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, [anchor, items.length, activeTab]);
  useEffect(() => {
    if (!anchor) return;
    const outside = (event: Event) => {
      const node = event.target as Node;
      if (!ref.current?.contains(node) && !anchor.contains(node)) onClose();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", key);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", outside, true);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", key);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", outside, true);
    };
  }, [anchor, onClose]);
  if (!anchor) return null;
  return createPortal(
    <div
      ref={ref}
      className={`dropdown status-menu ${className}`}
      role="menu"
      aria-label={title || "菜单"}
      style={{ left: position.x, top: position.y }}
    >
      {title && <div className="status-menu-title">{title}</div>}
      {tabs && tabs.length > 0 && (
        <div className="status-menu-tabs" role="tablist">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.id === activeTab}
              className="status-menu-tab"
              onClick={() => onTabChange?.(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}
      {items.map((item) => (
        <Fragment key={item.id}>
          {item.separatorBefore && <div className="status-menu-separator" />}
          {item.section && (
            <div className="status-menu-section">{item.section}</div>
          )}
          <button
            role="menuitem"
            aria-checked={item.checked}
            disabled={item.disabled || busy}
            onClick={() => onSelect(item.id)}
            onContextMenu={(event) => {
              if (!onItemContextMenu) return;
              event.preventDefault();
              onItemContextMenu(item, event.currentTarget);
            }}
          >
            <span className="status-menu-check">
              {item.checked ? <Check size={13} /> : null}
            </span>
            <span className="status-menu-label">{item.label}</span>
          </button>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
