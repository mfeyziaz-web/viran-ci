import { describe, expect, it } from "vitest";
import { handleDataPlaneUsageEd25519Request } from "../src/services/data-plane-usage-ed25519-handler";

describe("Usage request stream failure after a complete-looking JSON chunk", () => {
  it("does not ingest JSON bytes until the request stream reaches clean EOF", async () => {
    const completeLookingJson = new TextEncoder().encode(JSON.stringify({
      batchId: "batch-stream-failure",
      idempotencyKey: "usage:lease-stream-failure:sequence-0",
      sourceInstanceId: "source-stream-failure",
      measurementEpoch: "epoch-stream-failure",
      sequenceNumber: 0,
      subscriptionId: "subscription-stream-failure",
      assignmentId: "assignment-stream-failure",
      workerId: "worker-stream-failure",
      leaseId: "lease-stream-failure",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: 2_000
    }));
    let chunksPulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled === 1) {
          controller.enqueue(completeLookingJson);
          return;
        }
        controller.error(new Error("stream failed after complete JSON chunk"));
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

    const response = await handleDataPlaneUsageEd25519Request(
      request,
      { DB: database },
      2_100
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
    expect(chunksPulled).toBe(2);
    expect(databaseCalls).toHaveLength(0);
    expect(batchCalls).toBe(0);
  });
});
