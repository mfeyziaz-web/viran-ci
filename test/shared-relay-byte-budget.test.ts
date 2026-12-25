import { describe, expect, it } from "vitest";
import { SharedRelayByteBudget } from "../src/providers/worker-native/shared-relay-byte-budget";

function budget(limitBytes = 10) {
  return new SharedRelayByteBudget({
    grantId: "grant-1",
    sessionId: "session-1",
    subscriptionId: "subscription-1",
    fencingToken: 7,
    assignmentId: "assignment-1",
    workerId: "worker-1",
    sourceInstanceId: "instance-1",
    measurementEpoch: "epoch-1",
    connectionId: "connection-1",
    limitBytes
  });
}

describe("SharedRelayByteBudget", () => {
  it("uses one combined counter for upload and download", () => {
    const value = budget(10);
    expect(value.reserve("up", 6)).toEqual({
      acceptedBytes: 6, remainingBytes: 4, exhausted: false
    });
    expect(value.reserve("down", 4)).toEqual({
      acceptedBytes: 4, remainingBytes: 0, exhausted: true
    });
    expect(value.snapshot()).toMatchObject({
      bytesUp: 6, bytesDown: 4, totalBytes: 10, remainingBytes: 0, exhausted: true
    });
  });

  it("accepts only the remaining prefix and permanently stops", () => {
    const value = budget(7);
    value.reserve("up", 5);
    expect(value.reserve("down", 4)).toEqual({
      acceptedBytes: 2, remainingBytes: 0, exhausted: true
    });
    expect(value.reserve("up", 1).acceptedBytes).toBe(0);
    expect(value.totalBytes).toBe(7);
    expect(value.bytesDown).toBe(2);
  });

  it("does not refund ambiguous transport reservations", () => {
    const value = budget(8);
    value.reserve("up", 3);
    value.stop();
    expect(value.reserve("down", 5).acceptedBytes).toBe(0);
    expect(value.totalBytes).toBe(3);
    expect(value.remainingBytes).toBe(5);
  });

  it("validates the complete admission identity", () => {
    const value = budget();
    expect(value.matchesIdentity({
      grantId: "grant-1",
      sessionId: "session-1",
      subscriptionId: "subscription-1",
      fencingToken: 7,
      assignmentId: "assignment-1",
      workerId: "worker-1",
      sourceInstanceId: "instance-1",
      measurementEpoch: "epoch-1",
      connectionId: "connection-1"
    })).toBe(true);
    expect(value.matchesIdentity({
      grantId: "grant-1",
      sessionId: "session-1",
      subscriptionId: "subscription-1",
      fencingToken: 7,
      assignmentId: "assignment-1",
      workerId: "worker-1",
      sourceInstanceId: "instance-1",
      measurementEpoch: "epoch-2",
      connectionId: "connection-1"
    })).toBe(false);
  });

  it("rejects invalid limits, identities, directions, and byte counts", () => {
    expect(() => budget(0)).toThrow("relay_grant_limit_invalid");
    expect(() => new SharedRelayByteBudget({
      grantId: " ",
      sessionId: "s",
      subscriptionId: "sub",
      fencingToken: 1,
      assignmentId: "a",
      workerId: "w",
      sourceInstanceId: "i",
      measurementEpoch: "e",
      connectionId: "c",
      limitBytes: 1
    })).toThrow("relay_grant_identity_invalid");
    const value = budget();
    expect(() => value.reserve("other" as "up", 1)).toThrow("relay_byte_direction_invalid");
    expect(() => value.reserve("up", -1)).toThrow("relay_byte_reservation_invalid");
    expect(() => value.reserve("up", Number.MAX_SAFE_INTEGER + 1)).toThrow("relay_byte_reservation_invalid");
  });

  it("keeps total bytes equal to directional counters under interleaved calls", () => {
    const value = budget(101);
    for (let index = 0; index < 80; index += 1) {
      value.reserve(index % 2 === 0 ? "up" : "down", 2);
    }
    const state = value.snapshot();
    expect(state.totalBytes).toBe(state.bytesUp + state.bytesDown);
    expect(state.totalBytes).toBe(101);
    expect(state.totalBytes).toBeLessThanOrEqual(state.limitBytes);
  });
});
