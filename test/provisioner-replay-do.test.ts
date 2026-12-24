import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ProvisionerReplayDO } from "../src/providers/worker-native/provisioner-replay-do";

type ReplayTestEnv = {
  PROVISIONER_REPLAY: DurableObjectNamespace<ProvisionerReplayDO>;
};
const replayEnv = env as typeof env & ReplayTestEnv;
let sequence = 0;

const BASE = {
  provisionerId: "viran_provisioner_0001",
  audienceWorkerId: "worker_instance_000001",
  keyId: "provisioner_signing_key_0001",
  nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  expiresAtMs: 1_900_000_030_000,
  nowMs: 1_900_000_000_000
};

function newStub() {
  sequence += 1;
  const id = replayEnv.PROVISIONER_REPLAY.idFromName(`provisioner-replay-test-${sequence}`);
  return replayEnv.PROVISIONER_REPLAY.get(id);
}

describe("SQLite-backed Provisioner replay Durable Object", () => {
  it("atomically accepts a nonce once and rejects the exact replay", async () => {
    const stub = newStub();
    await expect(stub.consume(BASE)).resolves.toBe(true);
    await expect(stub.consume(BASE)).resolves.toBe(false);
  });

  it("allows the same nonce only in a distinct authenticated scope", async () => {
    const stub = newStub();
    await expect(stub.consume(BASE)).resolves.toBe(true);
    await expect(stub.consume({ ...BASE, audienceWorkerId: "worker_instance_000002" })).resolves.toBe(true);
    await expect(stub.consume({ ...BASE, keyId: "provisioner_signing_key_0002" })).resolves.toBe(true);
    await expect(stub.consume({ ...BASE, provisionerId: "viran_provisioner_0002" })).resolves.toBe(true);
  });

  it("allows only one winner under concurrent duplicate claims", async () => {
    const stub = newStub();
    const results = await Promise.all(Array.from({ length: 20 }, () => stub.consume(BASE)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter(value => !value)).toHaveLength(19);
  });

  it("rejects expired, overlong, malformed and non-canonical claims", async () => {
    const stub = newStub();
    await expect(stub.consume({ ...BASE, expiresAtMs: BASE.nowMs })).resolves.toBe(false);
    await expect(stub.consume({ ...BASE, expiresAtMs: BASE.nowMs + 240_001 })).resolves.toBe(false);
    await expect(stub.consume({ ...BASE, nonce: "not-a-nonce" })).resolves.toBe(false);
    await expect(stub.consume({ ...BASE, keyId: "bad key id" })).resolves.toBe(false);
    await expect(stub.consume({ ...BASE, nowMs: Number.MAX_SAFE_INTEGER + 1 })).resolves.toBe(false);
  });

  it("releases an expired claim before accepting a newly admissible claim", async () => {
    const stub = newStub();
    await expect(stub.consume({ ...BASE, expiresAtMs: BASE.nowMs + 1_000 })).resolves.toBe(true);
    await expect(stub.consume({
      ...BASE,
      nowMs: BASE.nowMs + 1_000,
      expiresAtMs: BASE.nowMs + 31_000
    })).resolves.toBe(true);
  });
});
