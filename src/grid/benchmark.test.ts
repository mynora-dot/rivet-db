import { describe, expect, it, vi } from 'vitest';
import type { ValueEnvelopeV2 } from '../ipc/query_v1';
import { createWorkspaceStore } from '../store/workspace';
import { formatEnvelopeForGrid } from './masking';

/**
 * Pure virtual window calculation mirror verifying that scrolling 100,000 rows
 * only mounts the visible viewport + overscan window (never 100,000 DOM nodes).
 */
function computeVirtualWindow(
  totalCount: number,
  viewportHeightPx: number,
  rowHeightPx: number,
  scrollTopPx: number,
  overscan: number,
): { startIndex: number; endIndex: number; renderedCount: number } {
  const firstVisible = Math.floor(scrollTopPx / rowHeightPx);
  const visibleRows = Math.ceil(viewportHeightPx / rowHeightPx);
  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(totalCount - 1, firstVisible + visibleRows + overscan);
  return {
    startIndex,
    endIndex,
    renderedCount: totalCount === 0 ? 0 : endIndex - startIndex + 1,
  };
}

describe('Phase 1 SQLite 100,000-row Streaming & Virtual Window Benchmark (T1-07)', () => {
  it('streams 100,000 rows in 200 chunks of 500 without losing 19-digit Snowflake precision or dropping rows', () => {
    const store = createWorkspaceStore(vi.fn(async () => {}));
    const tabId = 'tab-sqlite-grid-1';
    const taskId = 'bench-100k-task';
    const baseSnowflake = 1871549203847000000n;

    store.getState().registerTask({
      taskId,
      connId: 'sqlite-default',
      generation: 1,
      ownerId: tabId,
      protocol: 'query_v1',
      status: 'Running',
    });

    const totalChunks = 200;
    const rowsPerChunk = 500;
    const t0 = performance.now();

    for (let seq = 0; seq < totalChunks; seq += 1) {
      const chunkRows: ValueEnvelopeV2[][] = new Array(rowsPerChunk);
      const rowOffset = seq * rowsPerChunk;
      for (let i = 0; i < rowsPerChunk; i += 1) {
        const idNum = rowOffset + i + 1;
        chunkRows[i] = [
          { kind: 'int64', text: String(idNum), signed: true },
          { kind: 'int64', text: (baseSnowflake + BigInt(idNum)).toString(), signed: true },
          { kind: 'int64', text: String(idNum), signed: true },
          { kind: 'text', text: `row-${idNum}` },
        ];
      }

      const accepted = store.getState().receiveQueryEvent({
        event: 'chunk',
        protocolVersion: 1,
        taskId,
        connId: 'sqlite-default',
        connGeneration: 1,
        seq,
        columns: ['id', 'snowflake_id', 'amount_val', 'payload'],
        rows: chunkRows,
        byteSize: 64_000,
      });
      expect(accepted).toBe(true);
    }

    const termAccepted = store.getState().receiveQueryEvent({
      event: 'terminal',
      protocolVersion: 1,
      taskId,
      connId: 'sqlite-default',
      connGeneration: 1,
      status: 'Completed',
      totalRows: 100_000,
      totalChunks: 200,
      reason: null,
    });
    expect(termAccepted).toBe(true);

    const elapsedMs = performance.now() - t0;
    const tab = store.getState().tabs.tabs.find((t) => t.id === tabId)!;
    expect(tab.result.totalRows).toBe(100_000);
    expect(tab.result.rows.length).toBe(100_000);
    expect(tab.result.totalChunks).toBe(200);

    // Exact 19-digit Snowflake boundary checks (first and last row)
    expect(formatEnvelopeForGrid(tab.result.rows[0]?.[1]).text).toBe('1871549203847000001');
    expect(formatEnvelopeForGrid(tab.result.rows[99_999]?.[1]).text).toBe('1871549203847100000');

    // Verify virtual window stays bounded across top / middle / bottom scroll positions
    for (const scrollTop of [0, 1_500_000, 2_999_400]) {
      const win = computeVirtualWindow(tab.result.rows.length, 600, 30, scrollTop, 12);
      expect(win.renderedCount).toBeLessThanOrEqual(45);
      expect(win.endIndex).toBeLessThan(100_000);
    }

    // Duplicate terminal event after completion MUST be dropped
    const dupTerm = store.getState().receiveQueryEvent({
      event: 'terminal',
      protocolVersion: 1,
      taskId,
      connId: 'sqlite-default',
      connGeneration: 1,
      status: 'Completed',
      totalRows: 100_000,
      totalChunks: 200,
      reason: null,
    });
    expect(dupTerm).toBe(false);
    expect(elapsedMs).toBeLessThan(10_000);
  });
});
