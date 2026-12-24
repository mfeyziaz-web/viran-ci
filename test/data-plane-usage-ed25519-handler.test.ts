import { describe, expect, it, vi } from "vitest";
import type { DataPlaneUsageReport } from "../src/providers/data-plane";
import { buildDataPlaneUsageSignatureMessage } from "../src/services/data-plane-usage-ed25519-signature";
import { handleDataPlaneUsageEd25519Request } from "../src/services/data-plane-usage-ed25519-handler";

const report: DataPlaneUsageReport = {
  batchId: "batch-http-0001",
  idempotencyKey: "usage:lease-http-0001:sequence-0",
  sourceInstanceId: "source-http-0001",
  measurementEpoch: "epoch-http-0001",
  sequenceNumber: 0,
  subscriptionId: "subscription-http-0001",
  assignmentId: "assignment-http-0001",
  workerId: "worker-http-0001",
  leaseId: "lease-http-0001",
  bytesUp: 100,
  bytesDown: 200,
  observedAt: 2_000
};

const receivedAt = 2_100;
const context = {
  sourceInstanceId: report.sourceInstanceId,
  keyId: "key-http-0001",
  keyVersion: 1,
  leaseId: report.leaseId
};

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer as ArrayBuffer;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
}

async function signedRequest(body: Uint8Array): Promise<{
  signature: string;
  publicKeyRaw: ArrayBuffer;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
  const message = buildDataPlaneUsageSignatureMessage(body, context);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
  ));
  return { signature: "ed25519=" + toBase64Url(signature), publicKeyRaw };
}

function makeDatabase(publicKeyRaw: ArrayBuffer | null) {
  const calls: string[] = [];
  let batchCalls = 0;
  const database = {
    prepare(sql: string) {
      calls.push(sql);
      return {
        bind(..._values: unknown[]) {
          return {
            async first() {
              if (sql.includes("data_plane_lease_signing_key_pins")) {
                if (!publicKeyRaw) return null;
                return {
                  lease_id: report.leaseId,
                  source_instance_id: report.sourceInstanceId,
                  report_source_instance_id: report.sourceInstanceId,
                  report_lease_id: report.leaseId,
                  key_id: context.keyId,
                  key_version: context.keyVersion,
                  public_key_raw: publicKeyRaw,
                  algorithm: "Ed25519",
                  source_status: "active",
                  key_status: "active",
                  verify_until: null,
                  reporting_mode: "data_plane_stream",
                  reporting_state: "pending",
                  reservation_state: "held",
                  lease_status: "active",
                  issued_at: 1_000,
                  expires_at: 5_000,
                  closed_at: null,
                  reporting_cutoff_at: 6_000
                };
              }
              if (sql.includes("SELECT reporting_mode")) {
                return {
                  reporting_mode: "data_plane_stream",
                  reporting_state: "pending",
                  reservation_state: "held",
                  reservation_held_bytes: 10_000,
                  status: "active",
                  subscription_id: report.subscriptionId,
                  assignment_id: report.assignmentId,
                  worker_id: report.workerId,
                  source_instance_id: report.sourceInstanceId,
                  measurement_epoch: report.measurementEpoch,
                  issued_at: 1_000,
                  expires_at: 5_000,
                  closed_at: null,
                  reporting_cutoff_at: 6_000
                };
              }
              return null;
            },
            async all() {
              return { results: [] };
            }
          };
        }
      };
    },
    async batch(statements: unknown[]) {
      batchCalls += 1;
      return statements.map(() => ({
        success: true,
        meta: { changes: 1 }
      }));
    }
  };
  return {
    database: database as unknown as D1Database,
    calls,
    get batchCalls() { return batchCalls; }
  };
}

function request(body: Uint8Array, signature: string): Request {
  return new Request("https://viran.test/internal/data-plane/usage", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-viran-signature": signature
    },
    body: asArrayBuffer(body)
  });
}

function rawRequest(
  body: Uint8Array | null,
  headers: Record<string, string> = {
    "content-type": "application/json",
    "x-viran-signature": "ed25519=" + "A".repeat(86)
  },
  method = "POST"
): Request {
  return new Request("https://viran.test/internal/data-plane/usage", {
    method,
    headers,
    ...(body === null ? {} : { body: asArrayBuffer(body) })
  });
}

describe("Lease-pinned Ed25519 Usage HTTP handler", () => {
  it("authenticates with the pinned key and then commits through D1 ingestion", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const signed = await signedRequest(rawBody);
    const mock = makeDatabase(signed.publicKeyRaw);

    const response = await handleDataPlaneUsageEd25519Request(
      request(rawBody, signed.signature),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      status: "accepted",
      batch_id: report.batchId
    });
    expect(mock.batchCalls).toBe(1);
    expect(mock.calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
  });

  it("rejects a modified raw body before any usage batch is written", async () => {
    const signedBody = new TextEncoder().encode(JSON.stringify(report));
    const signed = await signedRequest(signedBody);
    const changedBody = new TextEncoder().encode(JSON.stringify({
      ...report,
      bytesDown: report.bytesDown + 1
    }));
    const mock = makeDatabase(signed.publicKeyRaw);

    const response = await handleDataPlaneUsageEd25519Request(
      request(changedBody, signed.signature),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(401);
    expect(mock.batchCalls).toBe(0);
    expect(mock.calls.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
  });

  it("fails closed when the Lease has no usable pinned key", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const signed = await signedRequest(rawBody);
    const mock = makeDatabase(null);

    const response = await handleDataPlaneUsageEd25519Request(
      request(rawBody, signed.signature),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(401);
    expect(mock.batchCalls).toBe(0);
  });

  it("rejects compressed bodies so signature bytes cannot be ambiguously transformed", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const response = await handleDataPlaneUsageEd25519Request(
      new Request("https://viran.test/internal/data-plane/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-encoding": "gzip"
        },
        body: asArrayBuffer(rawBody)
      }),
      { DB: makeDatabase(null).database },
      receivedAt
    );

    expect(response.status).toBe(415);
  });

  it("keeps the HTTP handler separate from route activation", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const response = await handleDataPlaneUsageEd25519Request(
      new Request("https://viran.test/other", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: asArrayBuffer(rawBody)
      }),
      { DB: makeDatabase(null).database },
      receivedAt
    );

    expect(response.status).toBe(404);
  });
});


describe("Lease-pinned Ed25519 Usage HTTP input guards", () => {
  function rawRequest(
    body: Uint8Array | null,
    headers: Record<string, string> = {
      "content-type": "application/json",
      "x-viran-signature": "ed25519=" + "A".repeat(86)
    },
    method = "POST"
  ): Request {
    return new Request("https://viran.test/internal/data-plane/usage", {
      method,
      headers,
      ...(body === null ? {} : { body: asArrayBuffer(body) })
    });
  }

  it("rejects a declared body larger than 16 KiB before reading or querying D1", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new Uint8Array([0x7b]), {
        "content-type": "application/json",
        "content-length": "16385",
        "x-viran-signature": "ed25519=" + "A".repeat(86)
      }),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(413);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });

  it("rejects invalid UTF-8 without querying D1", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new Uint8Array([0xff, 0xfe])),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(400);
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects malformed JSON without querying D1", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new TextEncoder().encode("{")),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(400);
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects a JSON object that is not a Usage report", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new TextEncoder().encode("{}")),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(400);
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects unsupported media types before querying D1", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new TextEncoder().encode(JSON.stringify(report)), {
        "content-type": "text/plain"
      }),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(415);
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects methods other than POST", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(null, { "content-type": "application/json" }, "GET"),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(405);
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects unsupported media types before revealing that the D1 binding is absent", async () => {
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new TextEncoder().encode(JSON.stringify(report)), {
        "content-type": "text/plain",
        "x-viran-signature": "ed25519=" + "A".repeat(86)
      }),
      {},
      receivedAt
    );

    expect(response.status).toBe(415);
  });

  it("rejects malformed signature headers before revealing that the D1 binding is absent", async () => {
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new TextEncoder().encode(JSON.stringify(report)), {
        "content-type": "application/json",
        "x-viran-signature": "ed25519=invalid"
      }),
      {},
      receivedAt
    );

    expect(response.status).toBe(401);
  });

  it("returns service unavailable for a preflight-valid request without reading its body when D1 is absent", async () => {
    let bodyPulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        bodyPulls += 1;
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      }
    }, { highWaterMark: 0 });
    const streamedRequest = new Request(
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

    const response = await handleDataPlaneUsageEd25519Request(
      streamedRequest,
      {},
      receivedAt
    );

    expect(response.status).toBe(503);
    expect(bodyPulls).toBe(0);
  });

  it("does not pull the request body stream when the signature header is malformed", async () => {
    let bodyPulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        bodyPulls += 1;
        controller.enqueue(new Uint8Array([0x7b]));
        controller.close();
      }
    }, { highWaterMark: 0 });
    const mock = makeDatabase(null);
    const streamedRequest = new Request(
      "https://viran.test/internal/data-plane/usage",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": "ed25519=invalid"
        },
        body,
        duplex: "half"
      } as RequestInit
    );

    const response = await handleDataPlaneUsageEd25519Request(
      streamedRequest,
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(401);
    expect(bodyPulls).toBe(0);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });

  it("rejects an invalid Ed25519 signature before invoking Usage ingestion", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const signed = await signedRequest(rawBody);
    const mock = makeDatabase(signed.publicKeyRaw);

    const response = await handleDataPlaneUsageEd25519Request(
      request(rawBody, "ed25519=invalid"),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(401);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });

  it("rejects an oversized signature header before any D1 lookup", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const mock = makeDatabase(null);

    const response = await handleDataPlaneUsageEd25519Request(
      request(rawBody, "ed25519=" + "A".repeat(4_096)),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(401);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });

  it("rejects an invalid signature before checking or reading an oversized body", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new Uint8Array([0x7b]), {
        "content-type": "application/json",
        "content-length": "16385",
        "x-viran-signature": "ed25519=invalid"
      }),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(401);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });
});


  it("cancels a streamed body as soon as the 16 KiB limit is exceeded", async () => {
    let chunksPulled = 0;
    let streamCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled === 1) {
          controller.enqueue(new Uint8Array(16 * 1024));
          return;
        }
        if (chunksPulled === 2) {
          controller.enqueue(new Uint8Array([0x7b]));
          return;
        }
        controller.enqueue(new Uint8Array([0x7d]));
      },
      cancel() {
        streamCancelled = true;
      }
    }, { highWaterMark: 0 });
    const streamedRequest = new Request(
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
    const mock = makeDatabase(null);

    const response = await handleDataPlaneUsageEd25519Request(
      streamedRequest,
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(413);
    expect(chunksPulled).toBe(2);
    expect(streamCancelled).toBe(true);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });

  it("still rejects an oversized streamed body when cancellation itself fails", async () => {
    let chunksPulled = 0;
    let cancellationAttempted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled === 1) {
          controller.enqueue(new Uint8Array(16 * 1024));
          return;
        }
        controller.enqueue(new Uint8Array([0x7b]));
      },
      cancel() {
        cancellationAttempted = true;
        throw new Error("stream cancellation failed");
      }
    }, { highWaterMark: 0 });
    const streamedRequest = new Request(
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
    const mock = makeDatabase(null);

    const response = await handleDataPlaneUsageEd25519Request(
      streamedRequest,
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(413);
    expect(chunksPulled).toBe(2);
    expect(cancellationAttempted).toBe(true);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });

  it("rejects a malformed Content-Length header", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new TextEncoder().encode("{}"), {
        "content-type": "application/json",
        "content-length": "not-a-number",
        "x-viran-signature": "ed25519=" + "A".repeat(86)
      }),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(400);
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects a missing request body", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(null),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(400);
    expect(mock.calls).toHaveLength(0);
  });


it("rejects a request with no Content-Type header before querying D1", async () => {
  const mock = makeDatabase(null);
  const response = await handleDataPlaneUsageEd25519Request(
    rawRequest(new TextEncoder().encode(JSON.stringify(report)), {}),
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(415);
  expect(mock.calls).toHaveLength(0);
});


  it("returns 413 without waiting for a stalled stream cancellation", async () => {
    let chunksPulled = 0;
    let cancellationAttempted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled === 1) {
          controller.enqueue(new Uint8Array(16 * 1024));
          return;
        }
        controller.enqueue(new Uint8Array([0x7b]));
      },
      cancel() {
        cancellationAttempted = true;
        return new Promise<void>(() => undefined);
      }
    }, { highWaterMark: 0 });
    const streamedRequest = new Request(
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
    const mock = makeDatabase(null);

    const response = await handleDataPlaneUsageEd25519Request(
      streamedRequest,
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(413);
    expect(chunksPulled).toBe(2);
    expect(cancellationAttempted).toBe(true);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });


  it("bounds empty-chunk streams before they can consume unbounded work", async () => {
    const maxChunks = 1024;
    let chunksPulled = 0;
    let streamCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(0));
      },
      cancel() {
        streamCancelled = true;
      }
    }, { highWaterMark: 0 });
    const streamedRequest = new Request(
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
    const mock = makeDatabase(null);

    const response = await handleDataPlaneUsageEd25519Request(
      streamedRequest,
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(400);
    expect(chunksPulled).toBe(maxChunks + 1);
    expect(streamCancelled).toBe(true);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });


  it("times out a stalled Usage body stream without querying D1", async () => {
    vi.useFakeTimers();
    let cancellationAttempted = false;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        // Deliberately never enqueue or close: the read remains pending.
      },
      cancel() {
        cancellationAttempted = true;
      }
    }, { highWaterMark: 0 });
    const streamedRequest = new Request(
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
    const mock = makeDatabase(null);

    try {
      const responsePromise = handleDataPlaneUsageEd25519Request(
        streamedRequest,
        { DB: mock.database },
        receivedAt
      );
      await vi.advanceTimersByTimeAsync(10_001);
      const response = await responsePromise;

      expect(response.status).toBe(400);
      expect(cancellationAttempted).toBe(true);
      expect(mock.calls).toHaveLength(0);
      expect(mock.batchCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });


it("enforces one total body-read deadline across multiple chunks", async () => {
  vi.useFakeTimers();
  let firstChunkScheduled = false;
  let cancellationAttempted = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (firstChunkScheduled) return;
      firstChunkScheduled = true;
      setTimeout(() => controller.enqueue(new Uint8Array([0x7b])), 9_000);
    },
    cancel() {
      cancellationAttempted = true;
    }
  }, { highWaterMark: 0 });
  const streamedRequest = new Request(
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
  const mock = makeDatabase(null);

  try {
    const responsePromise = handleDataPlaneUsageEd25519Request(
      streamedRequest,
      { DB: mock.database },
      receivedAt
    );

    await vi.advanceTimersByTimeAsync(9_000);
    await vi.advanceTimersByTimeAsync(1_001);
    const response = await responsePromise;

    expect(response.status).toBe(400);
    expect(cancellationAttempted).toBe(true);
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});


it("accepts a valid Usage body that completes just before the total read deadline", async () => {
  const rawBody = new TextEncoder().encode(JSON.stringify(report));
  const signed = await signedRequest(rawBody);
  vi.useFakeTimers();
  let cancellationAttempted = false;
  let streamPullStarted = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (streamPullStarted) return;
      streamPullStarted = true;
      setTimeout(() => {
        controller.enqueue(rawBody);
        controller.close();
      }, 9_999);
    },
    cancel() {
      cancellationAttempted = true;
    }
  }, { highWaterMark: 0 });
  const streamedRequest = new Request(
    "https://viran.test/internal/data-plane/usage",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-viran-signature": signed.signature
      },
      body,
      duplex: "half"
    } as RequestInit
  );
  const mock = makeDatabase(signed.publicKeyRaw);

  try {
    const responsePromise = handleDataPlaneUsageEd25519Request(
      streamedRequest,
      { DB: mock.database },
      receivedAt
    );

    await vi.advanceTimersByTimeAsync(9_999);
    const response = await responsePromise;

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      status: "accepted",
      batch_id: report.batchId
    });
    expect(cancellationAttempted).toBe(false);
    expect(mock.batchCalls).toBe(1);
    expect(mock.calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});


it("accepts a valid Usage body delivered in exactly 1,024 stream chunks", async () => {
  const rawBody = new TextEncoder().encode(JSON.stringify(report));
  const signed = await signedRequest(rawBody);
  const maxChunks = 1_024;
  let chunksPulled = 0;
  let streamCancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled < maxChunks) {
        controller.enqueue(new Uint8Array(0));
        return;
      }
      controller.enqueue(rawBody);
      controller.close();
    },
    cancel() {
      streamCancelled = true;
    }
  }, { highWaterMark: 0 });
  const streamedRequest = new Request(
    "https://viran.test/internal/data-plane/usage",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-viran-signature": signed.signature
      },
      body,
      duplex: "half"
    } as RequestInit
  );
  const mock = makeDatabase(signed.publicKeyRaw);

  const response = await handleDataPlaneUsageEd25519Request(
    streamedRequest,
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(202);
  await expect(response.json()).resolves.toEqual({
    status: "accepted",
    batch_id: report.batchId
  });
  expect(chunksPulled).toBe(maxChunks);
  expect(streamCancelled).toBe(false);
  expect(mock.batchCalls).toBe(1);
  expect(mock.calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
});


it("accepts a valid signed Usage body at exactly the 16 KiB byte limit", async () => {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(report));
  const rawBody = new Uint8Array(16 * 1024);
  rawBody.fill(0x20);
  rawBody.set(jsonBytes);

  expect(rawBody.byteLength).toBe(16 * 1024);
  const signed = await signedRequest(rawBody);
  const mock = makeDatabase(signed.publicKeyRaw);

  const response = await handleDataPlaneUsageEd25519Request(
    request(rawBody, signed.signature),
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(202);
  await expect(response.json()).resolves.toEqual({
    status: "accepted",
    batch_id: report.batchId
  });
  expect(mock.batchCalls).toBe(1);
  expect(mock.calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
});


it("accepts an exact 16 KiB body when Content-Length declares the inclusive limit", async () => {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(report));
  const rawBody = new Uint8Array(16 * 1024);
  rawBody.fill(0x20);
  rawBody.set(jsonBytes);
  const signed = await signedRequest(rawBody);
  const mock = makeDatabase(signed.publicKeyRaw);
  const boundedRequest = new Request(
    "https://viran.test/internal/data-plane/usage",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(16 * 1024),
        "x-viran-signature": signed.signature
      },
      body: asArrayBuffer(rawBody)
    }
  );

  const response = await handleDataPlaneUsageEd25519Request(
    boundedRequest,
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(202);
  await expect(response.json()).resolves.toEqual({
    status: "accepted",
    batch_id: report.batchId
  });
  expect(mock.batchCalls).toBe(1);
  expect(mock.calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
});


it("rejects a streamed body larger than 16 KiB even when Content-Length claims the exact limit", async () => {
  let chunksPulled = 0;
  let streamCancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled === 1) {
        controller.enqueue(new Uint8Array(16 * 1024));
        return;
      }
      controller.enqueue(new Uint8Array([0x7b]));
    },
    cancel() {
      streamCancelled = true;
    }
  }, { highWaterMark: 0 });
  const streamedRequest = new Request(
    "https://viran.test/internal/data-plane/usage",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(16 * 1024),
        "x-viran-signature": "ed25519=" + "A".repeat(86)
      },
      body,
      duplex: "half"
    } as RequestInit
  );
  const mock = makeDatabase(null);

  const response = await handleDataPlaneUsageEd25519Request(
    streamedRequest,
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(413);
  expect(chunksPulled).toBe(2);
  expect(streamCancelled).toBe(true);
  expect(mock.calls).toHaveLength(0);
  expect(mock.batchCalls).toBe(0);
});


it("accepts an exact 16 KiB body when Content-Length uses leading zeros", async () => {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(report));
  const rawBody = new Uint8Array(16 * 1024);
  rawBody.fill(0x20);
  rawBody.set(jsonBytes);
  const signed = await signedRequest(rawBody);
  const mock = makeDatabase(signed.publicKeyRaw);
  const boundedRequest = new Request(
    "https://viran.test/internal/data-plane/usage",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "00016384",
        "x-viran-signature": signed.signature
      },
      body: asArrayBuffer(rawBody)
    }
  );

  const response = await handleDataPlaneUsageEd25519Request(
    boundedRequest,
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(202);
  await expect(response.json()).resolves.toEqual({
    status: "accepted",
    batch_id: report.batchId
  });
  expect(mock.batchCalls).toBe(1);
  expect(mock.calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
});


it("accepts an exact 16 KiB body when Content-Length has many leading zeros", async () => {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(report));
  const rawBody = new Uint8Array(16 * 1024);
  rawBody.fill(0x20);
  rawBody.set(jsonBytes);
  const signed = await signedRequest(rawBody);
  const mock = makeDatabase(signed.publicKeyRaw);
  const contentLength = "0".repeat(400) + "16384";
  const boundedRequest = new Request(
    "https://viran.test/internal/data-plane/usage",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": contentLength,
        "x-viran-signature": signed.signature
      },
      body: asArrayBuffer(rawBody)
    }
  );

  expect(boundedRequest.headers.get("content-length")).toBe(contentLength);
  const response = await handleDataPlaneUsageEd25519Request(
    boundedRequest,
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(202);
  await expect(response.json()).resolves.toEqual({
    status: "accepted",
    batch_id: report.batchId
  });
  expect(mock.batchCalls).toBe(1);
  expect(mock.calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
});


it("enforces the streamed byte limit when Content-Length is zero with long leading zeros", async () => {
  let chunksPulled = 0;
  let streamCancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled === 1) {
        controller.enqueue(new Uint8Array(16 * 1024));
        return;
      }
      controller.enqueue(new Uint8Array([0x7b]));
    },
    cancel() {
      streamCancelled = true;
    }
  }, { highWaterMark: 0 });
  const contentLength = "0".repeat(400);
  const streamedRequest = new Request(
    "https://viran.test/internal/data-plane/usage",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": contentLength,
        "x-viran-signature": "ed25519=" + "A".repeat(86)
      },
      body,
      duplex: "half"
    } as RequestInit
  );
  const mock = makeDatabase(null);

  expect(streamedRequest.headers.get("content-length")).toBe(contentLength);
  const response = await handleDataPlaneUsageEd25519Request(
    streamedRequest,
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(413);
  expect(chunksPulled).toBe(2);
  expect(streamCancelled).toBe(true);
  expect(mock.calls).toHaveLength(0);
  expect(mock.batchCalls).toBe(0);
});


it("accepts a valid signed Usage body when Content-Length declares zero", async () => {
  const rawBody = new TextEncoder().encode(JSON.stringify(report));
  const signed = await signedRequest(rawBody);
  const mock = makeDatabase(signed.publicKeyRaw);
  const boundedRequest = new Request(
    "https://viran.test/internal/data-plane/usage",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "0",
        "x-viran-signature": signed.signature
      },
      body: asArrayBuffer(rawBody)
    }
  );

  expect(boundedRequest.headers.get("content-length")).toBe("0");
  const response = await handleDataPlaneUsageEd25519Request(
    boundedRequest,
    { DB: mock.database },
    receivedAt
  );

  expect(response.status).toBe(202);
  await expect(response.json()).resolves.toEqual({
    status: "accepted",
    batch_id: report.batchId
  });
  expect(mock.batchCalls).toBe(1);
  expect(mock.calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
});


describe("pinned Usage key infrastructure failures", () => {
  it("returns 503 when D1 key resolution is unavailable, not 401", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const signed = await signedRequest(rawBody);
    const database = {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                throw new Error("D1 unavailable");
              }
            };
          }
        };
      }
    } as unknown as D1Database;

    const response = await handleDataPlaneUsageEd25519Request(
      request(rawBody, signed.signature),
      { DB: database },
      receivedAt
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "service_unavailable" });
  });
});

describe("Usage ingress body decoding failure guards", () => {
  it("rejects invalid UTF-8 before any pinned-key D1 lookup", async () => {
    const mock = makeDatabase(null);
    const response = await handleDataPlaneUsageEd25519Request(
      rawRequest(new Uint8Array([0xff, 0xfe])),
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });

  it("rejects a body stream read failure without querying D1", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("upstream body read failed");
      }
    }, { highWaterMark: 0 });
    const streamedRequest = new Request(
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
    const mock = makeDatabase(null);

    const response = await handleDataPlaneUsageEd25519Request(
      streamedRequest,
      { DB: mock.database },
      receivedAt
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
  });
});
