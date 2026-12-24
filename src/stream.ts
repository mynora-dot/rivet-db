import {
  ackStreamingTask,
  cancelStreamingTask,
  startStreamingTask,
  StreamEvent,
  TerminalStatus,
  ValueEnvelope,
} from './ipc';

export const SNOWFLAKE_BASE = 1871549203847000000n;

export interface StreamMetrics {
  taskId: string | null;
  status: 'Idle' | 'Running' | TerminalStatus;
  chunksReceived: number;
  rowsReceived: number;
  maxChunkBytes: number;
  sumAmount: string;
  snowflakeMismatches: number;
  seqGaps: number;
  duplicateTerminals: number;
  sampleFirstSnowflake: string;
  sampleLastSnowflake: string;
  elapsedMs: number;
  terminalReason: string | null;
}

export interface StreamControllerOptions {
  ownerId: string;
  connGeneration: number;
  sql: string;
  isAckPaused: () => boolean;
  onUpdate: (metrics: StreamMetrics) => void;
}

export class SpikeStreamSession {
  private disposed = false;
  private taskId: string | null = null;
  private expectedSeq = 0;
  private pendingAckSeqs: number[] = [];
  private sumAmount = 0n;
  private terminalSeen = false;
  private startedAt = 0;
  private metrics: StreamMetrics;

  constructor(private readonly opts: StreamControllerOptions) {
    this.metrics = {
      taskId: null,
      status: 'Idle',
      chunksReceived: 0,
      rowsReceived: 0,
      maxChunkBytes: 0,
      sumAmount: '0',
      snowflakeMismatches: 0,
      seqGaps: 0,
      duplicateTerminals: 0,
      sampleFirstSnowflake: '—',
      sampleLastSnowflake: '—',
      elapsedMs: 0,
      terminalReason: null,
    };
  }

  async start(): Promise<void> {
    this.startedAt = performance.now();
    this.metrics.status = 'Running';
    this.emit();

    const resp = await startStreamingTask(
      {
        sql: this.opts.sql,
        ownerId: this.opts.ownerId,
        connGeneration: this.opts.connGeneration,
        ackTimeoutMs: 25_000,
      },
      (ev) => this.handleEvent(ev),
    );

    if (this.disposed) {
      await cancelStreamingTask({
        taskId: resp.taskId,
        ownerId: this.opts.ownerId,
        connGeneration: this.opts.connGeneration,
        reason: 'session disposed before start resolved',
      }).catch(() => {});
      return;
    }

    this.taskId = resp.taskId;
    this.metrics.taskId = resp.taskId;
    this.emit();
    await this.flushPendingAcks();
  }

  async flushPendingAcks(): Promise<void> {
    if (this.disposed || !this.taskId || this.opts.isAckPaused() || this.pendingAckSeqs.length === 0) {
      return;
    }
    const highestSeq = this.pendingAckSeqs[this.pendingAckSeqs.length - 1];
    this.pendingAckSeqs = [];
    await ackStreamingTask({
      taskId: this.taskId,
      ackSeq: highestSeq,
      ownerId: this.opts.ownerId,
      connGeneration: this.opts.connGeneration,
    }).catch(() => {});
  }

  async cancel(reason = 'user cancelled'): Promise<void> {
    if (!this.taskId) return;
    await cancelStreamingTask({
      taskId: this.taskId,
      ownerId: this.opts.ownerId,
      connGeneration: this.opts.connGeneration,
      reason,
    }).catch(() => {});
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.cancel('tab/view closed');
  }

  private handleEvent(ev: StreamEvent): void {
    // Drop any late events after tab/component disposal
    if (this.disposed) return;
    if (this.taskId && ev.taskId !== this.taskId) return;
    if (ev.connGeneration !== this.opts.connGeneration) return;

    if (ev.event === 'chunk') {
      if (ev.seq !== this.expectedSeq) {
        this.metrics.seqGaps += 1;
      }
      this.expectedSeq = ev.seq + 1;
      this.metrics.chunksReceived += 1;
      this.metrics.maxChunkBytes = Math.max(this.metrics.maxChunkBytes, ev.byteSize);

      for (const row of ev.rows) {
        this.metrics.rowsReceived += 1;
        this.verifyRow(row, BigInt(this.metrics.rowsReceived));
      }

      this.metrics.sumAmount = this.sumAmount.toString();
      this.metrics.elapsedMs = Math.round(performance.now() - this.startedAt);
      this.emit();

      this.pendingAckSeqs.push(ev.seq);
      if (!this.opts.isAckPaused() && this.taskId) {
        void this.flushPendingAcks();
      }
      return;
    }

    if (ev.event === 'terminal') {
      if (this.terminalSeen) {
        this.metrics.duplicateTerminals += 1;
      }
      this.terminalSeen = true;
      this.metrics.status = ev.status;
      this.metrics.terminalReason = ev.reason ?? null;
      this.metrics.elapsedMs = Math.round(performance.now() - this.startedAt);
      this.emit();
    }
  }

  private verifyRow(row: ValueEnvelope[], rowIndex: bigint): void {
    const sfCell = row[1];
    const amtCell = row[2];
    const expectedSf = (SNOWFLAKE_BASE + rowIndex).toString();
    if (sfCell && sfCell.kind === 'Int64') {
      if (this.metrics.rowsReceived === 1) {
        this.metrics.sampleFirstSnowflake = sfCell.text;
      }
      this.metrics.sampleLastSnowflake = sfCell.text;
      if (sfCell.text !== expectedSf) {
        this.metrics.snowflakeMismatches += 1;
      }
    }
    if (amtCell && amtCell.kind === 'Int64') {
      this.sumAmount += BigInt(amtCell.text);
    }
  }

  private emit(): void {
    this.opts.onUpdate({ ...this.metrics });
  }
}
