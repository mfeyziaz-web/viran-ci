import { describe, expect, it } from "vitest";
import { handleDataPlaneUsageEd25519Request } from "../src/services/data-plane-usage-ed25519-handler";

describe("Usage Content-Length syntax preflight", () => {
  it.each(["", "+1", "-1", "1.5", "1e3", "1, 2"])(
    "rejects malformed Content-Length %j before pulling the body",
    async contentLength => {
      let bodyPulls = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          bodyPulls += 1;
          controller.enqueue(new Uint8Array([0x7b]));
          controller.close();
        }
      }, { highWaterMark: 0 });

      const calls: string[] = [];
      let batchCalls = 0;
      const database = {
        prepare(sql: string) {
          calls.push(sql);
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

      const request = new Request("https://viran.test/internal/data-plane/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": contentLength,
          "x-viran-signature": "ed25519=" + "A".repeat(86)
        },
        body,
        duplex: "half"
      } as RequestInit);

      const response = await handleDataPlaneUsageEd25519Request(
        request,
        { DB: database },
        2_100
      );

      expect(response.status).toBe(400);
      expect(bodyPulls).toBe(0);
      expect(calls).toHaveLength(0);
      expect(batchCalls).toBe(0);
    }
  );
});
