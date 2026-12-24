import { describe, expect, it } from "vitest";
import { handleDataPlaneUsageEd25519Request } from "../src/services/data-plane-usage-ed25519-handler";

describe("Usage request stream non-blocking cancellation", () => {
  it("returns the chunk-limit rejection without awaiting a stalled underlying cancel", async () => {
    let chunksPulled = 0;
    let cancellationStarted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(0));
      },
      cancel() {
        cancellationStarted = true;
        // Simulate an untrusted source whose cancellation never settles.
        return new Promise<void>(() => {});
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

    const responseOrTimeout = await Promise.race([
      handleDataPlaneUsageEd25519Request(request, { DB: database }, 2_100),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 250))
    ]);

    expect(responseOrTimeout).not.toBeNull();
    if (responseOrTimeout === null) {
      throw new Error("handler waited for the stalled stream cancellation");
    }
    expect(responseOrTimeout.status).toBe(400);
    await expect(responseOrTimeout.json()).resolves.toEqual({ error: "invalid_request" });
    expect(chunksPulled).toBe(1025);
    expect(cancellationStarted).toBe(true);
    expect(databaseCalls).toHaveLength(0);
    expect(batchCalls).toBe(0);
  });
});
