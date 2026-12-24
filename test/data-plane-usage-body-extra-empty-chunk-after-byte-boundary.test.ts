import { describe, expect, it } from "vitest";
import { handleDataPlaneUsageEd25519Request } from "../src/services/data-plane-usage-ed25519-handler";

describe("Usage request stream chunk limit after exact byte boundary", () => {
  it("rejects an extra empty chunk after exactly 16 KiB in 1024 chunks", async () => {
    let chunksPulled = 0;
    let cancellationAttempted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled <= 1024) {
          controller.enqueue(new Uint8Array(16));
          return;
        }
        controller.enqueue(new Uint8Array(0));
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

    // The byte limit is exactly satisfied by the first 1024 chunks.
    // The additional empty chunk must still violate the independent chunk cap.
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
    expect(chunksPulled).toBe(1025);
    expect(cancellationAttempted).toBe(true);
    expect(databaseCalls).toHaveLength(0);
    expect(batchCalls).toBe(0);
  });
});
