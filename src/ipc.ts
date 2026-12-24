import { Channel, invoke } from '@tauri-apps/api/core';

export type ValueEnvelope =
  | { kind: 'Null' }
  | { kind: 'Int64'; text: string }
  | { kind: 'Float64'; text: string }
  | { kind: 'Text'; text: string }
  | { kind: 'Blob'; byteLen: number; previewHex: string };

export type TerminalStatus = 'Completed' | 'Cancelled' | 'Failed';

export type StreamEvent =
  | {
      event: 'chunk';
      taskId: string;
      connGeneration: number;
      seq: number;
      columns: string[];
      rows: ValueEnvelope[][];
      byteSize: number;
    }
  | {
      event: 'terminal';
      taskId: string;
      connGeneration: number;
      status: TerminalStatus;
      totalRows: number;
      totalChunks: number;
      reason?: string | null;
    };

export interface DatasetInfo {
  dbPath: string;
  rowCount: number;
  expectedSum: string;
  connGeneration: number;
}

export interface TaskStartRequest {
  sql: string;
  ownerId: string;
  connGeneration: number;
  ackTimeoutMs?: number;
  maxRowsPerChunk?: number;
}

export interface TaskStartResponse {
  taskId: string;
  connGeneration: number;
  maxInFlight: number;
  maxRowsPerChunk: number;
  maxChunkBytes: number;
}

export interface TaskAckRequest {
  taskId: string;
  ackSeq: number;
  ownerId: string;
  connGeneration: number;
}

export interface TaskAckResponse {
  taskId: string;
  acceptedSeq: number;
  inFlight: number;
}

export interface TaskCancelRequest {
  taskId: string;
  ownerId: string;
  connGeneration: number;
  reason?: string;
}

export interface CancelAck {
  taskId: string;
  state: 'Signaled' | 'AlreadyTerminal';
}

export async function getSpikeDatasetInfo(): Promise<DatasetInfo> {
  return invoke<DatasetInfo>('spike_dataset_info');
}

export async function startStreamingTask(
  request: TaskStartRequest,
  onEvent: (event: StreamEvent) => void,
): Promise<TaskStartResponse> {
  const channel = new Channel<StreamEvent>();
  channel.onmessage = onEvent;
  return invoke<TaskStartResponse>('task_start', {
    request,
    onEvent: channel,
  });
}

export async function ackStreamingTask(request: TaskAckRequest): Promise<TaskAckResponse> {
  return invoke<TaskAckResponse>('task_ack', { request });
}

export async function cancelStreamingTask(request: TaskCancelRequest): Promise<CancelAck> {
  return invoke<CancelAck>('task_cancel', { request });
}

export {
  QUERY_PROTOCOL_VERSION,
  startQueryV1,
  ackQueryV1,
  cancelQueryV1,
} from './ipc/query_v1';
export type {
  ErrorCode,
  ApiErrorShape,
  FloatSpecial,
  ValueEnvelopeV2,
  PageMode,
  PageRequest,
  QueryRequest,
  QueryV1StartResponse,
  QueryV1AckRequest,
  QueryV1AckResponse,
  QueryV1CancelRequest,
  QueryV1CancelAck,
  QueryStreamEventV1,
} from './ipc/query_v1';
