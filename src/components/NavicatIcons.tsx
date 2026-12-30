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

/* Mini Tree / List Icons (Authentic Navicat 17 Soft 3D / Harmonious Blue-Green-Gray Palette) */
export const NvMiniPlug: React.FC<NvIconProps> = ({ size = 14, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <path d="M12.2 3.2 14.8 5.8M10.4 5l2.6 2.6" stroke="#64748B" strokeWidth="1.45" strokeLinecap="round" />
    <path
      d="M8.6 5.2 12.8 9.4l-2.1 2.1a3 3 0 0 1-4.24 0l-.1-.1a3 3 0 0 1 0-4.24L8.6 5.2Z"
      fill="#94A3B8"
      stroke="#64748B"
      strokeWidth="1.15"
      strokeLinejoin="round"
    />
    <path d="M6.4 11.6 3.4 14.6" stroke="#64748B" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

export const NvMiniConn: React.FC<
  NvIconProps & { engine?: 'mysql' | 'postgres' | 'sqlite'; connected?: boolean; prod?: boolean }
> = ({ size = 15, className, engine = 'mysql', connected = true, prod = false }) => {
  const bg = !connected
    ? '#94A3B8'
    : prod
      ? '#E59516'
      : engine === 'postgres'
        ? '#3C8AF7'
        : engine === 'sqlite'
          ? '#5BD6C8'
          : '#2FC841';

  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
      <rect x="3" y="3" width="42" height="42" rx="7" fill={bg} />
      {engine === 'mysql' ? (
        <>
          <path
            d="M10.2 9.8c2.2-.8 5.2-.1 7.6 1.5 1.8.3 3.7 1.1 5.4 2.5 4.4 3.6 7.4 9.2 9.3 15.2 2.4.7 4.7 2.2 6.4 4.2-1.8.6-3.7.7-5.5.4 2 2 3.9 4.3 5.2 6.8-3.5-.1-7.4-1.3-11.2-3.4-4-2.2-7.3-5.2-9.5-8.4-.4 1.9-1.1 3.7-2.2 5.1-1.7-1.6-2.4-4.2-1.8-7.4.3-1.6.9-3.1 1.6-4.5-1.1-2.9-2.3-5.6-4-7.8-1-1.2-2.2-2.4-2.4-3.3-.2-.5.3-.7 1.1-.9Z"
            fill="#FFFFFF"
          />
          <circle cx="17.5" cy="15.8" r="1.8" fill={bg} />
        </>
      ) : engine === 'postgres' ? (
        /* Classic PostgreSQL Slonik Elephant Head Silhouette */
        <g transform="translate(8, 7.5) scale(0.074)">
          <path
            d="M312.8 47.6c-27.7-8.4-58.2-4.6-83.4 9.7-21.5-10.3-47.5-15.4-73.3-11.9-37.3 5-66.6 28.4-76.2 63.4-10.9 39.8-2.2 91.6 18.6 135.7 13.7 29.1 33.4 55.6 56.1 69.2 10.6 6.3 24.4 9.2 35.8 5.2 2.2 25.3-5.2 52.8-20.1 72.1-6.5 8.4-5.2 17.5 3.4 22.8 14.3 8.8 38.6 5.9 56.1-8.7 18.8-15.7 31.1-42.6 35.2-74.9 10.5 1.8 21.8 2.2 33.1 1.2 10.8 29.3 27.6 54.4 48.2 66.8 12.1 7.3 26.8 7.5 35.9.5 6.4-4.9 7.8-13.9 2.7-21.2-11.2-16-19.3-37.7-21.6-60.4 23.1-13.9 43.3-41.1 55.7-74.2 17.7-47.4 22.3-98.3 8.8-137.4-11.7-33.9-37.4-50.6-65-57.9Z"
            fill="#FFFFFF"
          />
          <path
            d="M174 114c-31 19-46 66-31 122 10 38 30 69 52 84"
            stroke={bg}
            strokeWidth="22"
            strokeLinecap="round"
            fill="none"
          />
          <path
            d="M322 118c26 19 37 60 22 111-8 28-23 55-42 74"
            stroke={bg}
            strokeWidth="22"
            strokeLinecap="round"
            fill="none"
          />
          <path
            d="M276 194c9 48 6 104-14 148"
            stroke={bg}
            strokeWidth="22"
            strokeLinecap="round"
            fill="none"
          />
          <circle cx="294" cy="158" r="19" fill={bg} />
        </g>
      ) : (
        <>
          <path
            d="M34.2 8.2c-4.2.5-8.5 3.2-11.8 7.5-3.6 4.6-6.2 10.6-7.2 17.4l-.8 6.4c-.1 1.1-.1 2.2 0 3.2l2.7.5c.3-2.5.8-5.1 1.5-7.6 3.9-.3 7.8-2.3 10.9-5.8-1.8.2-3.5.1-5-.3 2.7-1.6 5.2-4 7-7-1.5.2-3 .1-4.3-.2 3.3-2.6 5.7-6.1 7-10.2.5-1.5.7-2.8.8-3.7l-.8-.2Z"
            fill="#FFFFFF"
          />
          <path
            d="M31.6 12.2c-6.2 6.6-11.4 15.5-14.6 27.6"
            stroke={bg}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
};

export const NvMiniDb: React.FC<NvIconProps & { connected?: boolean; prod?: boolean }> = ({
  size = 15,
  className,
  connected = true,
  prod = false,
}) => {
  const uid = `nvdb-${connected ? 'on' : 'off'}-${prod ? 'p' : 'd'}`;
  const bodyTop = !connected ? '#A9B2BE' : prod ? '#FBBF24' : '#34D399';
  const bodyBot = !connected ? '#6E7785' : prod ? '#D97706' : '#059669';
  const capFill = !connected ? '#C4CBD6' : prod ? '#FDE68A' : '#6EE7B7';
  const ring = !connected ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.42)';

  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
      <defs>
        <linearGradient id={uid} x1="3" y1="3" x2="15" y2="15" gradientUnits="userSpaceOnUse">
          <stop stopColor={bodyTop} />
          <stop offset="1" stopColor={bodyBot} />
        </linearGradient>
      </defs>
      <path
        d="M3.2 4.9C3.2 3.7 5.8 2.7 9 2.7s5.8 1 5.8 2.2v8.2c0 1.2-2.6 2.2-5.8 2.2s-5.8-1-5.8-2.2V4.9Z"
        fill={`url(#${uid})`}
      />
      <ellipse cx="9" cy="4.9" rx="5.8" ry="2.05" fill={capFill} />
      <path d="M3.3 8.9c0 1.05 2.55 1.9 5.7 1.9s5.7-.85 5.7-1.9" stroke={ring} strokeWidth="1.05" />
      <path d="M3.3 11.7c0 1.05 2.55 1.9 5.7 1.9s5.7-.85 5.7-1.9" stroke={ring} strokeWidth="0.95" strokeOpacity="0.65" />
    </svg>
  );
};

export const NvMiniTable: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <defs>
      <linearGradient id="nvt-head" x1="2" y1="2.5" x2="16" y2="6.5" gradientUnits="userSpaceOnUse">
        <stop stopColor="#3B9DF8" />
        <stop offset="1" stopColor="#1E7AE0" />
      </linearGradient>
      <linearGradient id="nvt-body" x1="2" y1="6" x2="16" y2="15.5" gradientUnits="userSpaceOnUse">
        <stop stopColor="#E0F2FE" />
        <stop offset="1" stopColor="#BAE6FD" />
      </linearGradient>
    </defs>
    <rect x="2.2" y="2.6" width="13.6" height="12.8" rx="2.1" fill="url(#nvt-body)" stroke="#60A5FA" strokeWidth="0.9" />
    <path d="M2.2 4.7c0-1.16.94-2.1 2.1-2.1h9.4c1.16 0 2.1.94 2.1 2.1v1.8H2.2V4.7Z" fill="url(#nvt-head)" />
    <path d="M2.6 9.5h12.8M2.6 12.4h12.8M6.8 6.5v8.5M11.2 6.5v8.5" stroke="#FFFFFF" strokeWidth="1" strokeOpacity="0.88" />
  </svg>
);

export const NvMiniView: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <defs>
      <linearGradient id="nvv-body" x1="2" y1="3" x2="16" y2="15" gradientUnits="userSpaceOnUse">
        <stop stopColor="#7DD3FC" />
        <stop offset="1" stopColor="#38BDF8" />
      </linearGradient>
    </defs>
    <rect x="2.2" y="3.2" width="13.6" height="10.4" rx="2.2" fill="url(#nvv-body)" />
    <path d="M2.2 5.4c0-1.2.98-2.2 2.2-2.2h9.2c1.22 0 2.2 1 2.2 2.2v1H2.2v-1Z" fill="#0284C7" />
    <circle cx="6.6" cy="12.6" r="2.5" fill="#E0F2FE" stroke="#0284C7" strokeWidth="1.25" />
    <circle cx="11.4" cy="12.6" r="2.5" fill="#E0F2FE" stroke="#0284C7" strokeWidth="1.25" />
    <circle cx="6.6" cy="12.6" r="0.95" fill="#0369A1" />
    <circle cx="11.4" cy="12.6" r="0.95" fill="#0369A1" />
  </svg>
);

export const NvMiniColumn: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <defs>
      <linearGradient id="nvcol-mid" x1="7" y1="2.5" x2="11" y2="15.5" gradientUnits="userSpaceOnUse">
        <stop stopColor="#60B2FA" />
        <stop offset="1" stopColor="#2580E6" />
      </linearGradient>
    </defs>
    <rect x="2.4" y="2.6" width="13.2" height="12.8" rx="1.6" fill="#E2E8F0" />
    <rect x="6.7" y="2.6" width="4.6" height="12.8" fill="url(#nvcol-mid)" />
    <path d="M2.4 6.2h13.2M2.4 9.5h13.2M2.4 12.6h13.2M6.7 2.6v12.8M11.3 2.6v12.8" stroke="#FFFFFF" strokeWidth="0.9" strokeOpacity="0.82" />
  </svg>
);

export const NvMiniPrimaryKey: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <defs>
      <linearGradient id="nvpk-gold" x1="3" y1="3" x2="15" y2="15" gradientUnits="userSpaceOnUse">
        <stop stopColor="#FBBF24" />
        <stop offset="1" stopColor="#D97706" />
      </linearGradient>
    </defs>
    <circle cx="11.6" cy="6.4" r="3.4" fill="url(#nvpk-gold)" stroke="#B45309" strokeWidth="0.9" />
    <circle cx="12.3" cy="5.7" r="1.15" fill="#FEF3C7" />
    <path d="M9.1 8.9 3.6 14.4M5.4 12.6l1.7 1.7M7.1 10.9l1.5 1.5" stroke="#D97706" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export const NvMiniIndex: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <text
      x="9"
      y="12.4"
      textAnchor="middle"
      fill="#1E88E5"
      fontSize="8.8"
      fontWeight="700"
      fontFamily="system-ui, -apple-system, 'Segoe UI', sans-serif"
      letterSpacing="-0.4"
    >
      A-Z
    </text>
  </svg>
);

export const NvMiniForeignKey: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <path
      d="M7.6 10.4 10.4 7.6M6.2 8.2 4.4 10a2.55 2.55 0 0 0 3.6 3.6l1.8-1.8M11.8 9.8l1.8-1.8a2.55 2.55 0 0 0-3.6-3.6L8.2 6.2"
      stroke="#0284C7"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const NvMiniCheck: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <defs>
      <linearGradient id="nvchk-bg" x1="3" y1="3" x2="15" y2="15" gradientUnits="userSpaceOnUse">
        <stop stopColor="#DBEAFE" />
        <stop offset="1" stopColor="#93C5FD" />
      </linearGradient>
    </defs>
    <circle cx="9" cy="9" r="6.4" fill="url(#nvchk-bg)" stroke="#60A5FA" strokeWidth="0.9" />
    <path
      d="M6.1 9.2 8.1 11.2 12.1 6.8"
      stroke="#1D70D8"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const NvMiniTrigger: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <defs>
      <linearGradient id="nvtrg-amber" x1="5" y1="2" x2="13" y2="16" gradientUnits="userSpaceOnUse">
        <stop stopColor="#FBBF24" />
        <stop offset="1" stopColor="#EA8C00" />
      </linearGradient>
    </defs>
    <path
      d="M10.4 2.1 4.2 9.8h4.2l-.9 6.1 6.3-7.7H9.6l.8-6.1Z"
      fill="url(#nvtrg-amber)"
      stroke="#D97706"
      strokeWidth="0.9"
      strokeLinejoin="round"
    />
  </svg>
);

export const NvMiniFunction: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <path
      d="M9.6 3.5c-1.15 0-1.75.62-1.95 1.85l-1.05 7.4c-.16 1.05-.68 1.65-1.65 1.65"
      stroke="#1D8FE1"
      strokeWidth="1.65"
      strokeLinecap="round"
    />
    <path d="M5.2 7.8h4.1" stroke="#1D8FE1" strokeWidth="1.55" strokeLinecap="round" />
    <path d="M10.2 8.4l3.5 4.8M13.7 8.4l-3.5 4.8" stroke="#1D8FE1" strokeWidth="1.6" strokeLinecap="round" />
  </svg>
);

export const NvMiniQuery: React.FC<NvIconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className={className} aria-hidden="true">
    <rect x="6.2" y="2.6" width="8.6" height="8.2" rx="1.6" fill="#FDBA74" stroke="#EA580C" strokeWidth="0.95" />
    <path d="M6.2 4.2c0-.88.72-1.6 1.6-1.6h5.4c.88 0 1.6.72 1.6 1.6v1H6.2v-1Z" fill="#EA580C" />
    <rect x="3.2" y="7.2" width="8.8" height="8.2" rx="1.6" fill="#BAE6FD" stroke="#2563EB" strokeWidth="0.95" />
    <path d="M3.2 8.8c0-.88.72-1.6 1.6-1.6h5.6c.88 0 1.6.72 1.6 1.6v1H3.2v-1Z" fill="#2563EB" />
  </svg>
);

/* ============================================================================
 * Authentic Navicat 17 Brand Database Emblems
 * - MySQL: Flat #2FC841 green tile + diagonal leaping white dolphin (top-left snout -> bottom-right flukes)
 * - PostgreSQL: Flat #3C8AF7 royal blue tile + filled white Slonik elephant head with crisp inner blue contours
 * - SQLite: Flat #5BD6C8 turquoise tile + tall white notched feather quill reaching the bottom edge
 * ============================================================================ */

export const NvBrandPostgres: React.FC<NvIconProps> = ({ size = 44, className }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
    <rect x="3" y="3" width="42" height="42" rx="6" fill="#3C8AF7" />
    {/* Navicat Iconic White Slonik Elephant Head (Asymmetric Left Ear + Curved Trunk + Right Ear + Tusks) */}
    <path
      d="M19.8 8.6c2.7-.6 5.6-.4 8.2.9 2.4-1.3 5.2-1.6 7.7-.6 3.1 1.2 4.6 4.7 3.7 9.1-.8 3.8-2.6 7.7-4.8 10.6-.8 1.1-1.7 2-2.6 2.7-.1 2.5-.6 5-1.7 7-.8 1.5-2.1 2.4-3.4 2.1-1.4-.3-2.1-1.8-1.7-3.8.3-1.4.8-2.9 1.3-4.3-1.5.3-3 .4-4.5.1-.8 3-2.1 5.6-4.1 7.2-1.5 1.2-3.4 1.4-4.7.5-.7-.5-.7-1.4.1-2 1.5-1.1 2.5-3.1 2.8-5.7-2.6-.9-5-3.5-6.6-7.2-1.8-4.2-2.2-9.2-.7-12.5 1.4-3.1 4.4-4.5 7.7-4.2 1.1.1 2.2.4 3.3.9.2-.4.1-.6 0-.8Z"
      fill="#FFFFFF"
    />
    {/* Crisp Blue Interior Slonik Linework */}
    <path
      d="M17.4 13.8c-3.1 2.1-4.1 7.2-2.4 12.6.9 2.8 2.4 5 4.2 6.2"
      stroke="#3C8AF7"
      strokeWidth="1.65"
      strokeLinecap="round"
    />
    <path
      d="M32.4 13.4c2.6 1.8 3.4 5.8 1.9 10.4-.8 2.3-2.1 4.4-3.6 5.9"
      stroke="#3C8AF7"
      strokeWidth="1.65"
      strokeLinecap="round"
    />
    <path
      d="M27.6 19.6c.8 4.4.5 9.2-1.2 13.2"
      stroke="#3C8AF7"
      strokeWidth="1.65"
      strokeLinecap="round"
    />
    <path
      d="M21.8 20.8c.7 3.8.6 7.7-.5 11.3"
      stroke="#3C8AF7"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
    {/* White Right Tusk Accent */}
    <path
      d="M32.2 31.2c2.1.6 4 .5 5.4-.3"
      stroke="#FFFFFF"
      strokeWidth="2.1"
      strokeLinecap="round"
    />
    {/* Eye */}
    <circle cx="29.4" cy="16.8" r="1.4" fill="#3C8AF7" />
  </svg>
);

export const NvBrandMysql: React.FC<NvIconProps> = ({ size = 44, className }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
    <rect x="3" y="3" width="42" height="42" rx="6" fill="#2FC841" />
    {/* Navicat Iconic Diagonal White Dolphin (Snout Top-Left -> Forked Tail Bottom-Right) */}
    <path
      d="M9.8 9.6c2.1-.9 5-.2 7.5 1.4 2 .2 4.1 1.1 6 2.7 4.4 3.6 7.5 9.2 9.4 15.2 2.5.7 4.9 2.2 6.6 4.2-1.8.6-3.7.8-5.5.5 2 2 3.9 4.3 5.2 6.9-3.6-.1-7.6-1.3-11.4-3.5-4.1-2.3-7.4-5.3-9.6-8.6-.4 1.9-1.1 3.7-2.2 5.2-1.7-1.6-2.4-4.2-1.8-7.4.3-1.6.9-3.1 1.6-4.5-1.1-2.9-2.3-5.6-4-7.8-1-1.3-2.2-2.4-2.5-3.3-.2-.5.2-.8.7-1Z"
      fill="#FFFFFF"
    />
    {/* Subtle Eye Mark near Upper-Left Head */}
    <path
      d="M16.1 15.4c.8-.5 1.8-.4 2.5.2"
      stroke="#2FC841"
      strokeWidth="1.75"
      strokeLinecap="round"
    />
  </svg>
);

export const NvBrandSqlite: React.FC<NvIconProps> = ({ size = 44, className }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
    <rect x="3" y="3" width="42" height="42" rx="6" fill="#5BD6C8" />
    {/* Navicat Iconic Tall White Notched Feather Quill Reaching Bottom Edge */}
    <path
      d="M34.5 7.6c-4.3.5-8.7 3.2-12 7.5-3.7 4.7-6.3 10.8-7.3 17.7l-.9 7.2c-.1 1.5-.1 3 0 4.5l2.5.4c.3-3.1.8-6.2 1.6-9.2 4.1-.3 8.1-2.3 11.2-5.9-1.9.2-3.6.1-5.2-.3 2.8-1.6 5.4-4.1 7.2-7.1-1.6.2-3.1.1-4.4-.2 3.4-2.6 5.9-6.2 7.2-10.4.5-1.5.7-2.9.8-3.9l-.7-.3Z"
      fill="#FFFFFF"
    />
    {/* Clean Curved Central Feather Rachis */}
    <path
      d="M31.9 11.6c-6.3 6.7-11.6 15.8-14.9 28.4-.4 1.6-.7 3.2-.9 4.8"
      stroke="#5BD6C8"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
    {/* Subtle Feather Barbs on Left Edge */}
    <path
      d="M17.2 26.8l2.6 1.5M19.8 21.8l2.5 1.4"
      stroke="#5BD6C8"
      strokeWidth="1.35"
      strokeLinecap="round"
    />
  </svg>
);

