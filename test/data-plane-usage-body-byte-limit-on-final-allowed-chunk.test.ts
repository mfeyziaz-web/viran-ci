import { describe, expect, it } from "vitest";
import { handleDataPlaneUsageEd25519Request } from "../src/services/data-plane-usage-ed25519-handler";

describe("Usage request stream byte limit on final allowed chunk", () => {
  it("rejects byte overflow on chunk 1024 while the chunk-count limit is still satisfied", async () => {
    let chunksPulled = 0;
    let cancellationAttempted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled <= 1023) {
          controller.enqueue(new Uint8Array(16));
          return;
        }
        controller.enqueue(new Uint8Array(17));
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

    const response = await handleDataPlaneUsageEd25519Request(
      request,
      { DB: database },
      2_100
    );

    // 1023 chunks contribute 16,368 bytes. Chunk 1024 adds 17 bytes,
    // crossing 16 KiB while remaining within the independent chunk cap.
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "payload_too_large" });
    expect(chunksPulled).toBe(1024);
    expect(cancellationAttempted).toBe(true);
    expect(databaseCalls).toHaveLength(0);
    expect(batchCalls).toBe(0);
  });
});
