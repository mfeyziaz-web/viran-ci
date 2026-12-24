import { describe, expect, it, vi } from "vitest";
import { handleDataPlaneUsageEd25519Request } from "../src/services/data-plane-usage-ed25519-handler";

describe("Usage request total read deadline across repeated empty chunks", () => {
  it("does not extend the original deadline when several empty chunks arrive", async () => {
    let chunksPulled = 0;
    let cancellationAttempted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled <= 3) {
          setTimeout(() => controller.enqueue(new Uint8Array(0)), 3_000);
        }
        // The fourth read remains pending after three delayed empty chunks.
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
      expect(chunksPulled).toBe(4);
      expect(cancellationAttempted).toBe(true);
      expect(databaseCalls).toHaveLength(0);
      expect(batchCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
