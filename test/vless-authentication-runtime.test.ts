import { describe, expect, it } from "vitest";
import { createVlessAuthenticationRuntime } from "../src/services/vless-authentication-runtime";

function keyrings() {
  const bytes = new Uint8Array(32).fill(41);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encryption = btoa(binary).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  return {
    VIRAN_CREDENTIAL_ENCRYPTION_KEYRING: JSON.stringify([{
      version: 1,
      secretBase64Url: encryption,
      status: "active"
    }]),
    VIRAN_CREDENTIAL_LOOKUP_KEYRING: JSON.stringify([{
      version: 1,
      secret: "runtime-lookup-secret-material-at-least-32",
      status: "active"
    }])
  };
}

describe("VLESS authentication runtime composition", () => {
  it("disables the runtime when D1 or either keyring is absent", () => {
    const keys = keyrings();
    expect(createVlessAuthenticationRuntime({})).toBeNull();
    expect(createVlessAuthenticationRuntime({
      DB: {} as D1Database,
      ...keys,
      VIRAN_CREDENTIAL_LOOKUP_KEYRING: undefined
    })).toBeNull();
  });

  it("disables the runtime when a keyring is malformed", () => {
    expect(createVlessAuthenticationRuntime({
      DB: {} as D1Database,
      ...keyrings(),
      VIRAN_CREDENTIAL_ENCRYPTION_KEYRING: "not-json"
    })).toBeNull();
  });

  it("composes the runtime and preserves incomplete VLESS parsing without a D1 lookup", async () => {
    const runtime = createVlessAuthenticationRuntime({
      DB: {} as D1Database,
      ...keyrings()
    });
    expect(typeof runtime).toBe("function");
    if (!runtime) return;

    await expect(runtime(new Uint8Array([0, 1]), 1_800_000_000_000))
      .resolves.toEqual({ status: "incomplete" });
  });

  it("rejects invalid timestamps before any credential lookup", async () => {
    const runtime = createVlessAuthenticationRuntime({
      DB: {} as D1Database,
      ...keyrings()
    });
    expect(runtime).not.toBeNull();
    await expect(runtime!(new Uint8Array([0, 1]), 0)).resolves.toEqual({
      status: "rejected",
      code: "invalid_vless_authentication_input"
    });
  });
});
