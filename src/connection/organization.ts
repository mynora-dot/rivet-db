import type { ConnectionView } from '../store/connection';

export type ConnectionSortMode = 'manual' | 'name' | 'environment' | 'recent';

const ENV_RANK: Record<ConnectionView['environment'], number> = {
  PROD: 0,
  STAGING: 1,
  DEV: 2,
};

export function sortConnections(
  list: ConnectionView[],
  mode: ConnectionSortMode,
): ConnectionView[] {
  const copy = [...list];
  copy.sort((a, b) => {
    // Favorites always surface first in manual mode
    if (mode === 'manual') {
      const favDiff = Number(Boolean(b.favorite)) - Number(Boolean(a.favorite));
      if (favDiff !== 0) return favDiff;
      const orderDiff = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
      if (orderDiff !== 0) return orderDiff;
      return a.name.localeCompare(b.name, 'zh-CN');
    }
    if (mode === 'name') {
      return a.name.localeCompare(b.name, 'zh-CN');
    }
    if (mode === 'environment') {
      const envDiff = ENV_RANK[a.environment] - ENV_RANK[b.environment];
      if (envDiff !== 0) return envDiff;
      return a.name.localeCompare(b.name, 'zh-CN');
    }
    // recent
    const at = a.lastConnectedAt ?? '';
    const bt = b.lastConnectedAt ?? '';
    if (bt !== at) return bt.localeCompare(at);
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return copy;
}

export interface GroupedConnections {
  favorites: ConnectionView[];
  groups: Array<{ name: string; items: ConnectionView[] }>;
  ungrouped: ConnectionView[];
}

export function groupConnections(
  list: ConnectionView[],
  mode: ConnectionSortMode,
): GroupedConnections {
  const sorted = sortConnections(list, mode);
  const favorites = sorted.filter((c) => c.favorite);
  const groupMap = new Map<string, ConnectionView[]>();
  const ungrouped: ConnectionView[] = [];

  for (const conn of sorted) {
    const g = conn.groupName?.trim();
    if (g) {
      const bucket = groupMap.get(g);
      if (bucket) {
        bucket.push(conn);
      } else {
        groupMap.set(g, [conn]);
      }
    } else {
      ungrouped.push(conn);
    }
  }

  const groups = Array.from(groupMap.entries())
    .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
    .map(([name, items]) => ({ name, items }));

  return { favorites, groups, ungrouped };
}
