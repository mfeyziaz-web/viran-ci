/**
 * A single-consumer, bounded FIFO for binary relay chunks.
 *
 * The queue copies accepted chunks, bounds both queued bytes and chunk count,
 * and never waits for capacity in push(). A caller must treat false as a
 * backpressure/overflow signal and stop or close the producer side.
 */
export class BoundedByteQueue {
  private readonly maxBytes: number;
  private readonly maxChunks: number;
  private chunks: Uint8Array[] = [];
  private queuedBytes = 0;
  private closed = false;
  private failure: unknown;
  private failed = false;
  private pendingRead:
    | {
        resolve: (result: IteratorResult<Uint8Array>) => void;
        reject: (reason: unknown) => void;
      }
    | undefined;

  constructor(options: { maxBytes: number; maxChunks: number }) {
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) {
      throw new RangeError("maxBytes_must_be_a_positive_safe_integer");
    }
    if (!Number.isSafeInteger(options.maxChunks) || options.maxChunks <= 0) {
      throw new RangeError("maxChunks_must_be_a_positive_safe_integer");
    }

    this.maxBytes = options.maxBytes;
    this.maxChunks = options.maxChunks;
  }

  get sizeBytes(): number {
    return this.queuedBytes;
  }

  get sizeChunks(): number {
    return this.chunks.length;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Enqueue without waiting. False means the caller must apply backpressure
   * or terminate the relay; the queue never silently drops an accepted chunk.
   */
  push(chunk: Uint8Array): boolean {
    if (this.closed || this.failed) return false;
    if (chunk.byteLength === 0) return true;
    if (
      chunk.byteLength > this.maxBytes - this.queuedBytes ||
      this.chunks.length >= this.maxChunks
    ) {
      return false;
    }

    const ownedChunk = chunk.slice();
    if (this.pendingRead) {
      const pending = this.pendingRead;
      this.pendingRead = undefined;
      pending.resolve({ done: false, value: ownedChunk });
      return true;
    }

    this.chunks.push(ownedChunk);
    this.queuedBytes += ownedChunk.byteLength;
    return true;
  }

  /** Read one chunk. Only one outstanding reader is supported. */
  read(): Promise<IteratorResult<Uint8Array>> {
    if (this.failed) {
      return Promise.reject(this.failure);
    }

    const chunk = this.chunks.shift();
    if (chunk) {
      this.queuedBytes -= chunk.byteLength;
      return Promise.resolve({ done: false, value: chunk });
    }

    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined });
    }

    if (this.pendingRead) {
      return Promise.reject(new Error("concurrent_queue_reads_not_supported"));
    }

    return new Promise((resolve, reject) => {
      this.pendingRead = { resolve, reject };
    });
  }

  /** Stop accepting data; already queued chunks remain readable. */
  close(): void {
    if (this.closed) return;
    this.closed = true;

    if (this.pendingRead) {
      const pending = this.pendingRead;
      this.pendingRead = undefined;
      pending.resolve({ done: true, value: undefined });
    }
  }

  /** Fail closed, reject a waiting reader, and discard buffered data. */
  fail(reason: unknown): void {
    if (this.closed || this.failed) return;
    this.failure = reason;
    this.failed = true;
    this.closed = true;
    this.chunks = [];
    this.queuedBytes = 0;

    if (this.pendingRead) {
      const pending = this.pendingRead;
      this.pendingRead = undefined;
      pending.reject(reason);
    }
  }
}
