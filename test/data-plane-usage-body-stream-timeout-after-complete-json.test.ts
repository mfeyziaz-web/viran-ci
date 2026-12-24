import { describe, expect, it, vi } from "vitest";
import { handleDataPlaneUsageEd25519Request } from "../src/services/data-plane-usage-ed25519-handler";

describe("Usage request stream timeout after a complete-looking JSON chunk", () => {
  it("waits for clean EOF and rejects without touching D1 when the stream stalls", async () => {
    const completeLookingJson = new TextEncoder().encode(JSON.stringify({
      batchId: "batch-stream-timeout",
      idempotencyKey: "usage:lease-stream-timeout:sequence-0",
      sourceInstanceId: "source-stream-timeout",
      measurementEpoch: "epoch-stream-timeout",
      sequenceNumber: 0,
      subscriptionId: "subscription-stream-timeout",
      assignmentId: "assignment-stream-timeout",
      workerId: "worker-stream-timeout",
      leaseId: "lease-stream-timeout",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: 2_000
    }));
    let chunksPulled = 0;
    let cancellationAttempted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled === 1) {
          controller.enqueue(completeLookingJson);
        }
        // Subsequent reads deliberately remain pending: no clean EOF.
      },
      cancel() {
        cancellationAttempted = true;
      }
    }, { highWaterMark: 0 });

    const request = new Request(
      "https://viran.test/internal/data-plane/usage",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": "ed25519=" + "A".repeat(86)
        },
        body,
        duplex: "half"
      } as RequestInit
    );

    const databaseCalls: string[] = [];
    let batchCalls = 0;
    const database = {
      prepare(sql: string) {
        databaseCalls.push(sql);
        return {
          bind() {
            return {
              async first() { return null; },
              async all() { return { results: [] }; }
            };
          }
        };
      },
      async batch(statements: unknown[]) {
        batchCalls += 1;
        return statements.map(() => ({ success: true, meta: { changes: 1 } }));
      }
    } as unknown as D1Database;

    vi.useFakeTimers();
    try {
      const responsePromise = handleDataPlaneUsageEd25519Request(
        request,
        { DB: database },
        2_100
      );

      await vi.advanceTimersByTimeAsync(10_001);
      const response = await responsePromise;

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
      expect(chunksPulled).toBe(2);
      expect(cancellationAttempted).toBe(true);
      expect(databaseCalls).toHaveLength(0);
      expect(batchCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
