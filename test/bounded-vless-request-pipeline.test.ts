import { describe, expect, it } from "vitest";
import {
  createBoundedVlessRequestPipeline,
  type VlessRequestAuthenticator
} from "../src/services/bounded-vless-request-pipeline";
import type { AuthenticatedVlessIdentity } from "../src/providers/worker-native/vless-authentication";

const NOW = 1_800_000_000_000;
const USER_ID = "00112233-4455-6677-8899-aabbccddeeff";

function requestBytes(): Uint8Array {
  const hex = USER_ID.replace(/-/g, "");
  const uuid = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    uuid[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const host = new TextEncoder().encode("example.com");
  return new Uint8Array([
    0, ...uuid, 0, 1, 0x01, 0xbb, 0x02, host.length, ...host, 0xde, 0xad
  ]);
}

const identity: AuthenticatedVlessIdentity = {
  credentialId: "credential-1",
  credentialVersion: 1,
  subscriptionId: "subscription-1",
  assignmentId: "assignment-1",
  workerId: "worker-1",
  vlessUserId: USER_ID,
  expiresAt: NOW + 60_000
};

const authenticate: VlessRequestAuthenticator = async input => {
  const hostLength = input[22];
  const hostStart = 23;
  return {
    status: "ready",
    identity,
    request: {
      version: 0,
      userId: USER_ID,
      command: "tcp",
      host: new TextDecoder().decode(input.slice(hostStart, hostStart + hostLength)),
      port: 443,
      headerLength: hostStart + hostLength,
      initialPayload: input.slice(hostStart + hostLength)
    }
  };
};

describe("bounded internal VLESS request pipeline", () => {
  it("buffers a fragmented header and authenticates exactly once after completion", async () => {
    let calls = 0;
    const pipeline = createBoundedVlessRequestPipeline(async (input, now) => {
      calls += 1;
      expect(now).toBe(NOW);
      return authenticate(input, now);
    });
    const bytes = requestBytes();

    const first = await pipeline.pushBinaryMessage(bytes.slice(0, 10), NOW);
    expect(first.status).toBe("buffering");
    expect(calls).toBe(0);

    const second = await pipeline.pushBinaryMessage(bytes.slice(10, 22), NOW);
    expect(second.status).toBe("buffering");
    expect(calls).toBe(0);

    const third = await pipeline.pushBinaryMessage(bytes.slice(22), NOW);
    expect(third.status).toBe("ready");
    expect(calls).toBe(1);
    if (third.status !== "ready") return;
    expect(third.identity).toEqual(identity);
    expect(third.request.host).toBe("example.com");
    expect(third.request.initialPayload).toEqual(new Uint8Array([0xde, 0xad]));
    expect(pipeline.bufferedBytes).toBe(0);
  });

  it("rejects text messages and becomes terminal", async () => {
    let calls = 0;
    const pipeline = createBoundedVlessRequestPipeline(async () => {
      calls += 1;
      return authenticate(requestBytes(), NOW);
    });
    expect(await pipeline.pushBinaryMessage("vless", NOW)).toEqual({
      status: "rejected",
      code: "binary_message_required"
    });
    expect(await pipeline.pushBinaryMessage(requestBytes(), NOW)).toEqual({
      status: "rejected",
      code: "binary_message_required"
    });
    expect(calls).toBe(0);
  });

  it("rejects message, aggregate-buffer and message-count overflows", async () => {
    const tooLarge = createBoundedVlessRequestPipeline(authenticate, {
      maxMessages: 4, maxMessageBytes: 8, maxBufferedBytes: 16
    });
    expect(await tooLarge.pushBinaryMessage(new Uint8Array(9), NOW)).toEqual({
      status: "rejected", code: "message_too_large"
    });

    const aggregate = createBoundedVlessRequestPipeline(authenticate, {
      maxMessages: 4, maxMessageBytes: 8, maxBufferedBytes: 8
    });
    expect(await aggregate.pushBinaryMessage(new Uint8Array([0, 1, 2, 3]), NOW)).toMatchObject({
      status: "buffering"
    });
    expect(await aggregate.pushBinaryMessage(new Uint8Array([4, 5, 6, 7, 8]), NOW)).toEqual({
      status: "rejected", code: "request_buffer_too_large"
    });

    const count = createBoundedVlessRequestPipeline(authenticate, {
      maxMessages: 1, maxMessageBytes: 8, maxBufferedBytes: 8
    });
    expect(await count.pushBinaryMessage(new Uint8Array([0]), NOW)).toMatchObject({
      status: "buffering"
    });
    expect(await count.pushBinaryMessage(new Uint8Array([1]), NOW)).toEqual({
      status: "rejected", code: "too_many_messages"
    });
  });

  it("fails closed on malformed VLESS and invalid time without calling auth", async () => {
    let calls = 0;
    const pipeline = createBoundedVlessRequestPipeline(async () => {
      calls += 1;
      return authenticate(requestBytes(), NOW);
    });
    expect(await pipeline.pushBinaryMessage(new Uint8Array([1, ...requestBytes().slice(1)]), NOW)).toEqual({
      status: "rejected", code: "unsupported_vless_version"
    });
    expect(calls).toBe(0);

    const invalidTime = createBoundedVlessRequestPipeline(authenticate);
    expect(await invalidTime.pushBinaryMessage(new Uint8Array([0]), 0)).toEqual({
      status: "rejected", code: "invalid_request_time"
    });
  });

  it("does not expose buffered credential bytes after terminal authentication failure", async () => {
    const pipeline = createBoundedVlessRequestPipeline(async () => ({
      status: "rejected", code: "credential_not_authorized"
    }));
    expect(await pipeline.pushBinaryMessage(requestBytes(), NOW)).toEqual({
      status: "rejected", code: "credential_not_authorized"
    });
    expect(pipeline.bufferedBytes).toBe(0);
  });
});
