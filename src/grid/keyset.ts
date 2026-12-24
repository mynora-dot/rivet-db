import type { PageRequest } from '../ipc/query_v1';

export const ALLOWED_PAGE_SIZES = [50, 100, 500, 1000] as const;
export type PageSize = (typeof ALLOWED_PAGE_SIZES)[number];
export const DEFAULT_PAGE_SIZE: PageSize = 500;

export type SortDirection = 'asc' | 'desc';

export interface KeysetPageState {
  limit: PageSize;
  /** Opaque cursor issued exclusively by Rust Core; never synthesized in JS. */
  cursor: string | null;
  prevCursors: (string | null)[];
  nextCursor: string | null;
  sortColumn: string | null;
  sortDirection: SortDirection;
}

export function createInitialKeysetState(limit: PageSize = DEFAULT_PAGE_SIZE): KeysetPageState {
  return {
    limit,
    cursor: null,
    prevCursors: [],
    nextCursor: null,
    sortColumn: null,
    sortDirection: 'asc',
  };
}

export function normalizePageSize(candidate: number): PageSize {
  if ((ALLOWED_PAGE_SIZES as readonly number[]).includes(candidate)) {
    return candidate as PageSize;
  }
  return DEFAULT_PAGE_SIZE;
}

export function buildKeysetPageRequest(state: KeysetPageState): PageRequest {
  return {
    mode: 'keyset',
    limit: normalizePageSize(state.limit),
    cursor: state.cursor,
  };
}

export function advanceKeysetCursor(state: KeysetPageState): KeysetPageState {
  if (!state.nextCursor) return state;
  return {
    ...state,
    prevCursors: [...state.prevCursors, state.cursor],
    cursor: state.nextCursor,
    nextCursor: null,
  };
}

export function rewindKeysetCursor(state: KeysetPageState): KeysetPageState {
  if (state.prevCursors.length === 0) return state;
  const nextPrev = state.prevCursors.slice(0, -1);
  const previousCursor = state.prevCursors[state.prevCursors.length - 1] ?? null;
  return {
    ...state,
    cursor: previousCursor,
    prevCursors: nextPrev,
    nextCursor: state.cursor,
  };
}
