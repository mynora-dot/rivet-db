import type { SavedQueryDto } from '../ipc/query_v1';

export interface SavedQueryFolderBucket {
  name: string;
  items: SavedQueryDto[];
}

export interface GroupedSavedQueries {
  pinned: SavedQueryDto[];
  folders: SavedQueryFolderBucket[];
  unfiled: SavedQueryDto[];
  totalMatched: number;
}

/**
 * Organizes saved SQL queries into Pinned, collapsible named Folders, and Unfiled buckets
 * with case-insensitive filtering across title, folder name, and SQL text.
 */
export function groupSavedQueries(
  queries: SavedQueryDto[],
  searchQuery: string,
): GroupedSavedQueries {
  const q = searchQuery.trim().toLowerCase();
  const matched = q
    ? queries.filter(
        (sq) =>
          sq.title.toLowerCase().includes(q) ||
          (sq.folder ?? '').toLowerCase().includes(q) ||
          sq.sqlText.toLowerCase().includes(q),
      )
    : [...queries];

  const byUpdatedDesc = (a: SavedQueryDto, b: SavedQueryDto) =>
    b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title);

  const pinned: SavedQueryDto[] = [];
  const folderMap = new Map<string, SavedQueryDto[]>();
  const unfiled: SavedQueryDto[] = [];

  for (const sq of matched) {
    if (sq.pinned) {
      pinned.push(sq);
    }
    const folderName = sq.folder?.trim() ?? '';
    if (folderName) {
      const list = folderMap.get(folderName) ?? [];
      list.push(sq);
      folderMap.set(folderName, list);
    } else if (!sq.pinned) {
      unfiled.push(sq);
    }
  }

  pinned.sort(byUpdatedDesc);
  unfiled.sort(byUpdatedDesc);

  const folders: SavedQueryFolderBucket[] = Array.from(folderMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, items]) => ({
      name,
      items: items.sort(byUpdatedDesc),
    }));

  return {
    pinned,
    folders,
    unfiled,
    totalMatched: matched.length,
  };
}
