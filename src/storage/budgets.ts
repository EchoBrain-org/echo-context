import type { CaptureEvent } from './interface.js';

/** Default and hard ceilings on the rows of one page. */
export const STORAGE_DEFAULT_ROW_LIMIT = 1_000;
export const STORAGE_MAX_ROW_LIMIT = 5_000;

/** Rows one query inspects before it ends its page, matched or not. Storage
 * reads are synchronous, so this bounds how long one call holds the process. */
export const STORAGE_MAX_SCANNED_ROWS = 8_192;

/** An id, source or timestamp longer than this is refused, not read. */
export const STORAGE_DESCRIPTOR_ID_BYTES = 256;
export const STORAGE_DESCRIPTOR_SOURCE_BYTES = 16 * 1024;
export const STORAGE_DESCRIPTOR_TIMESTAMP_BYTES = 128;

/** The largest event that is stored, and so the largest that is read back. */
export const STORAGE_PAYLOAD_PAGE_BYTES = 4 * 1024 * 1024;
/** The stored bytes of the events of one page. */
export const STORAGE_QUERY_STORED_BYTES = 32 * 1024 * 1024;

/** A fetch by id is refused before any read when given more ids than this. */
export const STORAGE_GET_BY_IDS_MAX_IDS = 100;

export type StoragePayloadOperation =
  | 'append'
  | 'query'
  | 'getByIds';

/** What one read did, reported twice: the rows it inspected ('descriptor')
 * and the events it loaded ('payload'). */
export interface StorageSelectPageObservation {
  operation: StoragePayloadOperation;
  phase: 'descriptor' | 'payload';
  rows: number;
  stored_bytes: number;
}

export interface SqliteStorageOptions {
  onSelectPage?: (observation: StorageSelectPageObservation) => void;
}

/** One event is larger than storage will write or read back. */
export class StorageBudgetExceededError extends Error {
  readonly code: 'event_too_large';
  readonly operation: StoragePayloadOperation;
  readonly stored_bytes: number;
  readonly budget_bytes: number;

  constructor(args: {
    code: 'event_too_large';
    operation: StoragePayloadOperation;
    stored_bytes: number;
    budget_bytes: number;
  }) {
    super(
      `${args.operation}: ${args.code}; stored bytes ${args.stored_bytes} exceed budget ${args.budget_bytes}`,
    );
    this.name = 'StorageBudgetExceededError';
    this.code = args.code;
    this.operation = args.operation;
    this.stored_bytes = args.stored_bytes;
    this.budget_bytes = args.budget_bytes;
  }
}

export type StorageDescriptorField = 'id' | 'source' | 'timestamp';

export const STORAGE_DESCRIPTOR_FIELD_BUDGETS: Readonly<
  Record<StorageDescriptorField, number>
> = {
  id: STORAGE_DESCRIPTOR_ID_BYTES,
  source: STORAGE_DESCRIPTOR_SOURCE_BYTES,
  timestamp: STORAGE_DESCRIPTOR_TIMESTAMP_BYTES,
};

export class StorageDescriptorFieldExceededError extends Error {
  readonly code = 'descriptor_field_too_large';
  readonly operation: StoragePayloadOperation;
  readonly field: StorageDescriptorField;
  readonly field_bytes: number;
  readonly budget_bytes: number;

  constructor(args: {
    operation: StoragePayloadOperation;
    field: StorageDescriptorField;
    field_bytes: number;
    budget_bytes: number;
  }) {
    super(
      `${args.operation}: descriptor_field_too_large; ${args.field} bytes ${args.field_bytes} exceed budget ${args.budget_bytes}`,
    );
    this.name = 'StorageDescriptorFieldExceededError';
    this.operation = args.operation;
    this.field = args.field;
    this.field_bytes = args.field_bytes;
    this.budget_bytes = args.budget_bytes;
  }
}

/** Reject caller-provided descriptor values before they reach storage. */
export function assertStorageDescriptorField(
  operation: StoragePayloadOperation,
  field: StorageDescriptorField,
  value: string,
): void {
  const fieldBytes = Buffer.byteLength(value);
  const budgetBytes = STORAGE_DESCRIPTOR_FIELD_BUDGETS[field];
  if (fieldBytes > budgetBytes) {
    throw new StorageDescriptorFieldExceededError({
      operation,
      field,
      field_bytes: fieldBytes,
      budget_bytes: budgetBytes,
    });
  }
}

export function cappedStorageRowLimit(requested: number | undefined): number {
  if (requested === undefined) return STORAGE_DEFAULT_ROW_LIMIT;
  if (!Number.isInteger(requested) || requested < 0) {
    throw new RangeError('storage row limit must be a non-negative integer');
  }
  return Math.min(requested, STORAGE_MAX_ROW_LIMIT);
}

/** What a stored event counts for against the event and page budgets. */
export function storedBytesOf(event: CaptureEvent): number {
  return eventStoredBytes({
    id: event.id,
    source: event.source,
    timestamp: event.timestamp,
    content: event.content,
    metadataJson: event.metadata === undefined ? null : JSON.stringify(event.metadata),
  });
}

export function eventStoredBytes(args: {
  id: string;
  source: string;
  timestamp: string;
  content: string;
  metadataJson: string | null;
}): number {
  return (
    Buffer.byteLength(args.id) +
    Buffer.byteLength(args.source) +
    Buffer.byteLength(args.timestamp) +
    Buffer.byteLength(args.content) +
    (args.metadataJson === null ? 0 : Buffer.byteLength(args.metadataJson))
  );
}
