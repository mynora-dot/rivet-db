# Rivet DB — Navicat 17 Desktop Design System (MASTER)

> Derived from `ui-ux-pro-max` App Shell (Dense / Minimalism & Swiss Style, Density 9/10, Motion 2/10, Variance 2/10) tailored to authentic **Navicat 17** macOS/Windows native desktop aesthetics.

## 1. Visual Philosophy
- **Native Desktop Calm**: Restrained neutral surfaces, hairline borders, compact control heights (24–32px), and crisp 4–6px border radii. No bubbly SaaS cards, no neon dark-mode glows, no rainbow icon clutter.
- **Spatial Depth through Neutral Luminance**:
  - **Light Mode (Default)**: Cool neutral chrome (`#F1F2F5`) → Sidebar tint (`#F5F6F8`) → Recessed tab strip (`#E8EAEF`) → Crisp white active canvas (`#FFFFFF`).
  - **Dark Mode**: True neutral graphite (zero blue-black cast) — Recessed tab strip (`#17181B`) → Canvas (`#1B1C1F`) → Sidebar (`#202226`) → Active surface (`#222428`) → Top chrome (`#27292E`).
- **Functional Color Discipline**:
  - **Navicat Blue** (`#1677E6` light / `#3B8AF7` dark): Selection, focus ring, primary action, table/object icons.
  - **Navicat Emerald** (`#1E9E58` light / `#22B063` dark): Connected database status, Run SQL split button.
  - **Safety Amber** (`#D97706` light / `#F59E0B` dark): `PROD` environment accent line, read-only lock, uncommitted staged edits.
  - **Destructive Red** (`#DC2626` light / `#EF4444` dark): Errors, destructive confirmations, stop execution.

## 2. Shell Architecture (Single-Tier Navicat 17 Chrome)
1. **Unified Top Toolbar (54px)**:
   - Left: Brand mark + Big-icon desktop toolbar (`连接`, `新建查询` | `表`, `视图`, `函数`, `查询` | `模型`, `比对`, `备份`, `同步`, `更多 ▾`).
   - Right: Active connection status pill (env dot + name + env tag + PROD lock), `AI` button, `Ctrl+K` quick search, theme toggle, settings, right inspector toggle.
2. **3-Pane Resizable Body**:
   - **Left Connection Tree (`我的连接`)**: Native macOS-style disclosure tree, neutral sidebar tint, compact bottom filter & favorites bar.
   - **Center Workspace**:
     - Attached desktop tab strip with **permanently pinned `对象` (Objects)** tab on the left + dynamic draggable workspace tabs + overflow switcher.
     - `ObjectsBrowserPane`: Navicat-style object action bar, category pills (`表 / 视图 / 索引 / 触发器 / 函数 / 查询`), Details/List/Grid view modes, live selection sync with Right Inspector.
   - **Right Inspector (`信息 / 代码段 / 字段速查`)**: Clean metadata grid + quick DDL/columns + SQL snippets (zero emojis, pure SVG icons).
3. **Bottom Status Bar (24px)**: Crisp connection diagnostics popover, schema completion indicator, row count, elapsed time, execution status.

## 3. Typography & Density
- **UI Sans**: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Microsoft YaHei UI", sans-serif` (13px base, 12px dense table/tree/toolbar, 11px metadata).
- **Monospace**: `'JetBrains Mono', 'SF Mono', 'Fira Code', ui-monospace, Menlo, Monaco, Consolas, monospace` with `font-variant-numeric: tabular-nums` on all numeric grid cells, timings, row numbers, and counts.
- **Radii**: `4px` (compact inputs/chips/buttons), `5px` (toolbar items/tabs), `6px` (cards/menus), `8px` (modals/popovers).

## 4. Accessibility & Motion Rules (`ui-ux-pro-max`)
- All text pairs verified ≥ 4.5:1 WCAG AA contrast in both light & dark themes.
- Visible `:focus-visible` keyboard focus rings (`2px solid var(--accent)` with subtle halo).
- Zero emoji icons — 100% consistent stroke-width SVG icons.
- Smooth subtle state transitions (`100–160ms ease`) and full `@media (prefers-reduced-motion: reduce)` respect.
