import React from 'react';

export interface NvIconProps {
  size?: number;
  className?: string;
}

/**
 * Navicat 17 Signature Duotone / Tinted Desktop Icons
 * Crafted for crisp readability at 15px (tree/tabs), 26px (toolbar), and 34px (object tiles).
 */

/* Connection: Iconic Navicat Emerald Database Cylinder + Green Plug Ring */
export const NvIconConnection: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <path
      d="M5.5 7.5C5.5 5.57 9.3 4 14 4s8.5 1.57 8.5 3.5v13c0 1.93-3.8 3.5-8.5 3.5s-8.5-1.57-8.5-3.5v-13Z"
      fill="var(--nv-duotone-conn-fill)"
      stroke="var(--nv-duotone-conn-stroke)"
      strokeWidth="1.5"
    />
    <ellipse
      cx="14"
      cy="7.5"
      rx="8.5"
      ry="3.2"
      fill="var(--nv-duotone-conn-top)"
      stroke="var(--nv-duotone-conn-stroke)"
      strokeWidth="1.5"
    />
    <path d="M5.5 13.8c0 1.75 3.8 3.2 8.5 3.2s8.5-1.45 8.5-3.2" stroke="var(--nv-duotone-conn-stroke)" strokeWidth="1.4" />
    <circle cx="21.5" cy="20.5" r="4.2" fill="var(--nv-duotone-conn-badge)" stroke="var(--bg-chrome)" strokeWidth="1.4" />
    <path d="M21.5 18.6v3.8M19.6 20.5h3.8" stroke="#FFFFFF" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

/* New Query: Classic Navicat SQL Document + Emerald Play Badge */
export const NvIconNewQuery: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <path
      d="M6.5 4.5h9.5l5 5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 5 22.5v-16.5A1.5 1.5 0 0 1 6.5 4.5Z"
      fill="var(--nv-duotone-query-fill)"
      stroke="var(--nv-duotone-query-stroke)"
      strokeWidth="1.5"
      strokeLinejoin="round"
    />
    <path d="M16 4.5V9.5h5" stroke="var(--nv-duotone-query-stroke)" strokeWidth="1.4" strokeLinejoin="round" />
    <path d="M8.5 12h7.5M8.5 15.5h5.5M8.5 19h4" stroke="var(--nv-duotone-query-stroke)" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="20.5" cy="19.5" r="4.6" fill="var(--nv-duotone-conn-badge)" stroke="var(--bg-chrome)" strokeWidth="1.4" />
    <path d="M19.3 17.5l3.3 2-3.3 2v-4Z" fill="#FFFFFF" />
  </svg>
);

/* Table: Iconic Navicat Blue-Header Spreadsheet Table */
export const NvIconTable: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <rect
      x="4"
      y="5"
      width="20"
      height="18"
      rx="2.5"
      fill="var(--nv-duotone-table-fill)"
      stroke="var(--nv-duotone-table-stroke)"
      strokeWidth="1.5"
    />
    <path
      d="M4.75 7.5A1.75 1.75 0 0 1 6.5 5.75h15a1.75 1.75 0 0 1 1.75 1.75V10.5H4.75V7.5Z"
      fill="var(--nv-duotone-table-header)"
    />
    <path d="M4.5 10.5h19M4.5 15h19M4.5 19.2h19M10.8 10.5v12M17.2 10.5v12" stroke="var(--nv-duotone-table-stroke)" strokeWidth="1.25" strokeOpacity="0.72" />
  </svg>
);

/* View: Navicat Teal-Blue Window + Eye Lens */
export const NvIconView: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <rect
      x="4"
      y="5"
      width="20"
      height="18"
      rx="2.5"
      fill="var(--nv-duotone-view-fill)"
      stroke="var(--nv-duotone-view-stroke)"
      strokeWidth="1.5"
    />
    <path
      d="M4.75 7.5A1.75 1.75 0 0 1 6.5 5.75h15a1.75 1.75 0 0 1 1.75 1.75V9.5H4.75V7.5Z"
      fill="var(--nv-duotone-view-header)"
    />
    <path
      d="M8.5 16.2c1.4-2.3 3.3-3.4 5.5-3.4s4.1 1.1 5.5 3.4c-1.4 2.3-3.3 3.4-5.5 3.4s-4.1-1.1-5.5-3.4Z"
      fill="var(--bg-surface)"
      stroke="var(--nv-duotone-view-stroke)"
      strokeWidth="1.4"
      strokeLinejoin="round"
    />
    <circle cx="14" cy="16.2" r="1.9" fill="var(--nv-duotone-view-header)" />
  </svg>
);

/* Function: Iconic Navicat Warm-Orange fx Badge */
export const NvIconFunction: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <rect
      x="4.5"
      y="5"
      width="19"
      height="18"
      rx="4"
      fill="var(--nv-duotone-fn-fill)"
      stroke="var(--nv-duotone-fn-stroke)"
      strokeWidth="1.5"
    />
    <path
      d="M12.6 10.2c-.9 0-1.5.5-1.6 1.5l-.8 7.6M8.8 14h3.6"
      stroke="var(--nv-duotone-fn-stroke)"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
    <path
      d="M15.4 13.6l3.8 5.2M19.2 13.6l-3.8 5.2"
      stroke="var(--nv-duotone-fn-stroke)"
      strokeWidth="1.7"
      strokeLinecap="round"
    />
  </svg>
);

/* Saved Queries: Navicat Warm-Amber SQL Script + Bookmark */
export const NvIconSavedQuery: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <path
      d="M6.5 4.5h15A1.5 1.5 0 0 1 23 6v16.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 5 22.5V6a1.5 1.5 0 0 1 1.5-1.5Z"
      fill="var(--nv-duotone-saved-fill)"
      stroke="var(--nv-duotone-saved-stroke)"
      strokeWidth="1.5"
    />
    <path d="M15.5 4.5h4.5v8.2l-2.25-1.6-2.25 1.6V4.5Z" fill="var(--nv-duotone-saved-stroke)" />
    <path d="M8.5 12h4.5M8.5 15.8h10.5M8.5 19.3h7.5" stroke="var(--nv-duotone-saved-stroke)" strokeWidth="1.45" strokeLinecap="round" />
  </svg>
);

/* Model (ER Diagram): Navicat Indigo Connected Entity Cards */
export const NvIconModel: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <path d="M11 9.5h4.5v9H17" stroke="var(--nv-duotone-model-stroke)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    <rect x="4" y="5.5" width="8.5" height="7.5" rx="1.6" fill="var(--nv-duotone-model-fill)" stroke="var(--nv-duotone-model-stroke)" strokeWidth="1.5" />
    <path d="M4.5 8.5h7.5" stroke="var(--nv-duotone-model-stroke)" strokeWidth="1.3" />
    <rect x="15.5" y="15" width="8.5" height="7.5" rx="1.6" fill="var(--nv-duotone-model-fill)" stroke="var(--nv-duotone-model-stroke)" strokeWidth="1.5" />
    <path d="M16 18h7.5" stroke="var(--nv-duotone-model-stroke)" strokeWidth="1.3" />
    <rect x="16.5" y="5.5" width="7" height="5.5" rx="1.4" fill="var(--nv-duotone-table-fill)" stroke="var(--nv-duotone-table-stroke)" strokeWidth="1.35" />
  </svg>
);

/* Schema Diff: Navicat Dual-Schema Compare */
export const NvIconDiff: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <rect x="4" y="5.5" width="9" height="11" rx="2" fill="var(--nv-duotone-table-fill)" stroke="var(--nv-duotone-table-stroke)" strokeWidth="1.5" />
    <rect x="15" y="11.5" width="9" height="11" rx="2" fill="var(--nv-duotone-fn-fill)" stroke="var(--nv-duotone-fn-stroke)" strokeWidth="1.5" />
    <path d="M15.5 7.8h5.2m0 0-2-2m2 2-2 2" stroke="var(--nv-duotone-table-stroke)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M12.5 20.2H7.3m0 0 2-2m-2 2 2 2" stroke="var(--nv-duotone-fn-stroke)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/* Backup: Navicat Database + Safe Shield/Clock */
export const NvIconBackup: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <path
      d="M5.5 7.5c0-1.65 3.35-3 7.5-3s7.5 1.35 7.5 3v11c0 1.65-3.35 3-7.5 3s-7.5-1.35-7.5-3v-11Z"
      fill="var(--nv-duotone-backup-fill)"
      stroke="var(--nv-duotone-backup-stroke)"
      strokeWidth="1.5"
    />
    <ellipse cx="13" cy="7.5" rx="7.5" ry="2.8" fill="var(--nv-duotone-backup-top)" stroke="var(--nv-duotone-backup-stroke)" strokeWidth="1.5" />
    <circle cx="20" cy="19.5" r="4.8" fill="var(--bg-surface)" stroke="var(--nv-duotone-backup-stroke)" strokeWidth="1.5" />
    <path d="M20 17.2v2.4l1.7 1.1" stroke="var(--nv-duotone-backup-stroke)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/* Sync: Navicat Cyan Bidirectional Data Transfer */
export const NvIconSync: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <rect x="4" y="6" width="20" height="16" rx="3.5" fill="var(--nv-duotone-sync-fill)" stroke="var(--nv-duotone-sync-stroke)" strokeWidth="1.5" />
    <path d="M8.5 11.5h11m0 0-2.6-2.5m2.6 2.5-2.6 2.5" stroke="var(--nv-duotone-sync-stroke)" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M19.5 16.5h-11m0 0 2.6-2.5m-2.6 2.5 2.6 2.5" stroke="var(--nv-duotone-sync-stroke)" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/* More Tools: Clean Duotone Layers */
export const NvIconMore: React.FC<NvIconProps> = ({ size = 26, className }) => (
  <svg width={size} height={size} viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <path d="M14 5.5 23 10l-9 4.5L5 10l9-4.5Z" fill="var(--nv-duotone-neutral-fill)" stroke="var(--nv-duotone-neutral-stroke)" strokeWidth="1.5" strokeLinejoin="round" />
    <path d="M5 14.5 14 19l9-4.5" stroke="var(--nv-duotone-neutral-stroke)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M5 18.8 14 23.3l9-4.5" stroke="var(--nv-duotone-neutral-stroke)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/* Objects Pinned Tab Icon: Iconic Navicat 4-Block Blue Object Grid */
export const NvIconObjects: React.FC<NvIconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <rect x="2" y="2" width="6" height="6" rx="1.4" fill="var(--nv-duotone-table-header)" />
    <rect x="10" y="2" width="6" height="6" rx="1.4" fill="var(--nv-duotone-view-header)" opacity="0.88" />
    <rect x="2" y="10" width="6" height="6" rx="1.4" fill="var(--nv-duotone-conn-badge)" opacity="0.9" />
    <rect x="10" y="10" width="6" height="6" rx="1.4" fill="var(--nv-duotone-fn-stroke)" opacity="0.9" />
  </svg>
);

/* Mini Tree / List Duotone Icons (15px crisp Navicat explorer look) */
export const NvMiniDb: React.FC<NvIconProps & { connected?: boolean; prod?: boolean }> = ({
  size = 15,
  className,
  connected = true,
  prod = false,
}) => {
  const fill = !connected
    ? 'var(--nv-duotone-neutral-fill)'
    : prod
      ? 'var(--nv-duotone-fn-fill)'
      : 'var(--nv-duotone-conn-fill)';
  const top = !connected
    ? 'var(--bg-elevated)'
    : prod
      ? 'var(--nv-duotone-saved-fill)'
      : 'var(--nv-duotone-conn-top)';
  const stroke = !connected
    ? 'var(--text-muted)'
    : prod
      ? 'var(--warn)'
      : 'var(--nv-duotone-conn-stroke)';

  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
      <path d="M3 4.8C3 3.53 5.69 2.5 9 2.5s6 1.03 6 2.3v8.4c0 1.27-2.69 2.3-6 2.3s-6-1.03-6-2.3V4.8Z" fill={fill} stroke={stroke} strokeWidth="1.35" />
      <ellipse cx="9" cy="4.8" rx="6" ry="2.1" fill={top} stroke={stroke} strokeWidth="1.35" />
      <path d="M3 9.2c0 1.15 2.69 2.1 6 2.1s6-.95 6-2.1" stroke={stroke} strokeWidth="1.2" />
    </svg>
  );
};

export const NvMiniTable: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <rect x="2.2" y="2.8" width="13.6" height="12.4" rx="1.8" fill="var(--nv-duotone-table-fill)" stroke="var(--nv-duotone-table-stroke)" strokeWidth="1.3" />
    <path d="M2.8 4.4A1.2 1.2 0 0 1 4 3.2h10a1.2 1.2 0 0 1 1.2 1.2V6.6H2.8V4.4Z" fill="var(--nv-duotone-table-header)" />
    <path d="M2.5 6.6h13M2.5 10.8h13M6.8 6.6v8.2M11.3 6.6v8.2" stroke="var(--nv-duotone-table-stroke)" strokeWidth="1.1" strokeOpacity="0.7" />
  </svg>
);

export const NvMiniView: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <rect x="2.2" y="2.8" width="13.6" height="12.4" rx="1.8" fill="var(--nv-duotone-view-fill)" stroke="var(--nv-duotone-view-stroke)" strokeWidth="1.3" />
    <path d="M2.8 4.4A1.2 1.2 0 0 1 4 3.2h10a1.2 1.2 0 0 1 1.2 1.2V6H2.8V4.4Z" fill="var(--nv-duotone-view-header)" />
    <path d="M5.2 10.6c1-1.5 2.2-2.2 3.8-2.2s2.8.7 3.8 2.2c-1 1.5-2.2 2.2-3.8 2.2s-2.8-.7-3.8-2.2Z" fill="var(--bg-surface)" stroke="var(--nv-duotone-view-stroke)" strokeWidth="1.15" />
    <circle cx="9" cy="10.6" r="1.25" fill="var(--nv-duotone-view-header)" />
  </svg>
);

export const NvMiniIndex: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <circle cx="6.2" cy="11.6" r="3.2" fill="var(--nv-duotone-saved-fill)" stroke="var(--nv-duotone-saved-stroke)" strokeWidth="1.35" />
    <path d="M8.7 9.2 14.8 3.2M12.5 5.5l2.2 2.2M14.2 3.8l1.6 1.6" stroke="var(--nv-duotone-saved-stroke)" strokeWidth="1.45" strokeLinecap="round" />
  </svg>
);

export const NvMiniTrigger: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <path
      d="M10.2 2.2 3.8 10h4.6l-.8 5.8L14.2 8H9.6l.6-5.8Z"
      fill="var(--nv-duotone-fn-fill)"
      stroke="var(--nv-duotone-fn-stroke)"
      strokeWidth="1.35"
      strokeLinejoin="round"
    />
  </svg>
);

export const NvMiniFunction: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <rect x="2.4" y="2.6" width="13.2" height="12.8" rx="2.8" fill="var(--nv-duotone-fn-fill)" stroke="var(--nv-duotone-fn-stroke)" strokeWidth="1.3" />
    <path d="M7.9 6.2c-.6 0-1 .35-1.1 1l-.55 5.2M5.4 8.9h2.5M10 8.5l2.7 3.6M12.7 8.5l-2.7 3.6" stroke="var(--nv-duotone-fn-stroke)" strokeWidth="1.35" strokeLinecap="round" />
  </svg>
);

export const NvMiniQuery: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <path d="M4 2.5h7l3 3v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1Z" fill="var(--nv-duotone-query-fill)" stroke="var(--nv-duotone-query-stroke)" strokeWidth="1.3" strokeLinejoin="round" />
    <path d="M11 2.5V5.5h3M5.8 8.5h6.2M5.8 11.4h4.2" stroke="var(--nv-duotone-query-stroke)" strokeWidth="1.25" strokeLinecap="round" />
  </svg>
);

/* ============================================================================
 * Rich Brand Database Emblems for Navicat 17 New Connection Dialog
 * ============================================================================ */

export const NvBrandPostgres: React.FC<NvIconProps> = ({ size = 44, className }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
    <rect x="3" y="3" width="42" height="42" rx="11" fill="url(#nv-pg-bg)" />
    <rect x="3.5" y="3.5" width="41" height="41" rx="10.5" stroke="rgba(255,255,255,0.28)" />
    <path
      d="M16.5 29.2c-3.8-.5-6.5-3.6-6.5-8.2 0-5.4 3.7-9.6 9.3-9.6 1.9 0 3.5.5 4.7 1.5 1.3-1 2.9-1.5 4.7-1.5 5.6 0 9.3 4.2 9.3 9.6 0 4.7-2.6 8.3-6.1 9"
      stroke="#FFFFFF"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M19.8 21.8c0 4.9-.4 10 2.7 12.6 1.9 1.5 4.3 1.8 5.8.5 1.2-1 1.4-2.9 1.4-5.2v-7.9"
      stroke="#FFFFFF"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path d="M29.7 31.3c0 3.4 1.4 6.2 3.9 6.2 1.8 0 3.2-1.3 3.2-3.4" stroke="#CFE5FF" strokeWidth="2.2" strokeLinecap="round" />
    <circle cx="20" cy="20" r="1.6" fill="#FFFFFF" />
    <circle cx="28" cy="20" r="1.6" fill="#FFFFFF" />
    <defs>
      <linearGradient id="nv-pg-bg" x1="6" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
        <stop stopColor="#4B86B8" />
        <stop offset="1" stopColor="#2A547B" />
      </linearGradient>
    </defs>
  </svg>
);

export const NvBrandMysql: React.FC<NvIconProps> = ({ size = 44, className }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
    <rect x="3" y="3" width="42" height="42" rx="11" fill="url(#nv-my-bg)" />
    <rect x="3.5" y="3.5" width="41" height="41" rx="10.5" stroke="rgba(255,255,255,0.28)" />
    <path
      d="M11 33.5c4.2-10.3 11.3-18.3 20.2-19.1 3-.3 5.5.8 7.2 3-1.5 1.5-3.6 2.3-6.1 2.5 1.8 2.7 2.5 6 2 9.5"
      stroke="#FFFFFF"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M16.8 24.8c3.6-1.3 7.6-.8 10.6 1.8 1.8 1.6 3 4 3.5 6.9"
      stroke="#FFE0B2"
      strokeWidth="2.3"
      strokeLinecap="round"
    />
    <path
      d="M10.5 36.8c3.6-1.9 7.6-1.9 11.2 0 3.6 1.9 7.6 1.9 11.2 0 1.9-1 3.7-1.4 5.5-1.4"
      stroke="#FFB74D"
      strokeWidth="2.3"
      strokeLinecap="round"
    />
    <circle cx="30.4" cy="18.3" r="1.7" fill="#FFFFFF" />
    <defs>
      <linearGradient id="nv-my-bg" x1="5" y1="4" x2="43" y2="44" gradientUnits="userSpaceOnUse">
        <stop stopColor="#0E95B5" />
        <stop offset="1" stopColor="#005F77" />
      </linearGradient>
    </defs>
  </svg>
);

export const NvBrandSqlite: React.FC<NvIconProps> = ({ size = 44, className }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
    <rect x="3" y="3" width="42" height="42" rx="11" fill="url(#nv-sq-bg)" />
    <rect x="3.5" y="3.5" width="41" height="41" rx="10.5" stroke="rgba(255,255,255,0.28)" />
    <path
      d="M15 11.5h12.5L35 19v17.5a2 2 0 0 1-2 2H15a2 2 0 0 1-2-2v-23a2 2 0 0 1 2-2Z"
      fill="rgba(255,255,255,0.16)"
      stroke="#FFFFFF"
      strokeWidth="2.2"
      strokeLinejoin="round"
    />
    <path d="M27.5 11.5V19H35" stroke="#FFFFFF" strokeWidth="2.1" strokeLinejoin="round" />
    <ellipse cx="24" cy="24.5" rx="6.2" ry="2.2" fill="rgba(255,255,255,0.25)" stroke="#FFFFFF" strokeWidth="1.9" />
    <path d="M17.8 24.5v7.4c0 1.2 2.8 2.2 6.2 2.2s6.2-1 6.2-2.2v-7.4" stroke="#FFFFFF" strokeWidth="1.9" />
    <path d="M17.8 28.2c0 1.2 2.8 2.2 6.2 2.2s6.2-1 6.2-2.2" stroke="#D1FAE5" strokeWidth="1.7" />
    <defs>
      <linearGradient id="nv-sq-bg" x1="5" y1="4" x2="43" y2="44" gradientUnits="userSpaceOnUse">
        <stop stopColor="#26B37A" />
        <stop offset="1" stopColor="#0E7C5A" />
      </linearGradient>
    </defs>
  </svg>
);

