import { describe, expect, it } from "vitest";
import { BoundedByteQueue } from "../src/providers/worker-native/bounded-byte-queue";

describe("BoundedByteQueue", () => {
  it("preserves FIFO order and releases byte capacity as chunks are read", async () => {
    const queue = new BoundedByteQueue({ maxBytes: 5, maxChunks: 2 });
    expect(queue.push(new Uint8Array([1, 2, 3]))).toBe(true);
    expect(queue.push(new Uint8Array([4, 5]))).toBe(true);
    expect(queue.sizeBytes).toBe(5);
    expect(queue.sizeChunks).toBe(2);

    expect(queue.push(new Uint8Array([6]))).toBe(false);
    expect(queue.sizeBytes).toBe(5);

    expect(Array.from((await queue.read()).value ?? [])).toEqual([1, 2, 3]);
    expect(queue.sizeBytes).toBe(2);
    expect(queue.push(new Uint8Array([6, 7, 8]))).toBe(true);
    expect(Array.from((await queue.read()).value ?? [])).toEqual([4, 5]);
    expect(Array.from((await queue.read()).value ?? [])).toEqual([6, 7, 8]);
    expect(queue.sizeBytes).toBe(0);
  });

  it("also enforces the chunk-count limit when byte capacity remains", () => {
    const queue = new BoundedByteQueue({ maxBytes: 100, maxChunks: 1 });
    expect(queue.push(new Uint8Array([1]))).toBe(true);
    expect(queue.push(new Uint8Array([2]))).toBe(false);
    expect(queue.sizeChunks).toBe(1);
  });

  it("copies accepted chunks so producer mutation cannot change queued data", async () => {
    const queue = new BoundedByteQueue({ maxBytes: 8, maxChunks: 2 });
    const source = new Uint8Array([10, 20]);
    expect(queue.push(source)).toBe(true);
    source[0] = 99;

    expect(Array.from((await queue.read()).value ?? [])).toEqual([10, 20]);
  });

  it("ignores empty chunks without consuming capacity", () => {
    const queue = new BoundedByteQueue({ maxBytes: 1, maxChunks: 1 });
    expect(queue.push(new Uint8Array())).toBe(true);
    expect(queue.sizeBytes).toBe(0);
    expect(queue.sizeChunks).toBe(0);
  });

  it("drains accepted chunks before returning done after close", async () => {
    const queue = new BoundedByteQueue({ maxBytes: 4, maxChunks: 2 });
    queue.push(new Uint8Array([7]));
    queue.close();

    expect(queue.isClosed).toBe(true);
    expect(queue.push(new Uint8Array([8]))).toBe(false);
    expect(Array.from((await queue.read()).value ?? [])).toEqual([7]);
    expect((await queue.read()).done).toBe(true);
  });

  it("wakes a waiting reader when a chunk arrives", async () => {
    const queue = new BoundedByteQueue({ maxBytes: 4, maxChunks: 1 });
    const pending = queue.read();
    expect(queue.push(new Uint8Array([3, 4]))).toBe(true);
    expect(Array.from((await pending).value ?? [])).toEqual([3, 4]);
  });

  it("does not allow multiple simultaneous readers", async () => {
    const queue = new BoundedByteQueue({ maxBytes: 4, maxChunks: 1 });
    const pending = queue.read();
    await expect(queue.read()).rejects.toThrow("concurrent_queue_reads_not_supported");
    queue.close();
    expect((await pending).done).toBe(true);
  });

  it("rejects a waiting reader and discards buffered data on failure", async () => {
    const queue = new BoundedByteQueue({ maxBytes: 4, maxChunks: 2 });
    const pending = queue.read();
    const failure = new Error("upstream_failed");
    queue.fail(failure);

    await expect(pending).rejects.toBe(failure);
    expect(queue.isClosed).toBe(true);
    expect(queue.sizeBytes).toBe(0);
    expect(queue.push(new Uint8Array([1]))).toBe(false);
    await expect(queue.read()).rejects.toBe(failure);
  });

  it("rejects invalid capacity settings", () => {
    expect(() => new BoundedByteQueue({ maxBytes: 0, maxChunks: 1 })).toThrow(RangeError);
    expect(() => new BoundedByteQueue({ maxBytes: 1, maxChunks: -1 })).toThrow(RangeError);
  });
});
