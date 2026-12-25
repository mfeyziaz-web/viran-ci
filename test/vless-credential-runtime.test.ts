import { describe, expect, it } from "vitest";
import {
  createVlessCredentialRuntimeResolver,
  parseCredentialEncryptionKeyringJson,
  parseCredentialLookupKeyringJson
} from "../src/services/vless-credential-runtime";

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function encryptionKey(
  version: number,
  status: "active" | "verify_only",
  fill: number
) {
  return { version, status, secretBase64Url: base64Url(new Uint8Array(32).fill(fill)) };
}

function lookupKey(
  version: number,
  status: "active" | "verify_only",
  secret: string
) {
  return { version, status, secret };
}

describe("VLESS credential runtime keyrings", () => {
  it("parses independent encryption and lookup keyrings", () => {
    const encryption = [
      encryptionKey(1, "verify_only", 11),
      encryptionKey(2, "active", 12)
    ];
    const lookup = [
      lookupKey(4, "verify_only", "old-lookup-secret-material-at-least-32"),
      lookupKey(5, "active", "active-lookup-secret-material-at-least-32")
    ];

    expect(parseCredentialEncryptionKeyringJson(JSON.stringify(encryption))).toEqual(encryption);
    expect(parseCredentialLookupKeyringJson(JSON.stringify(lookup))).toEqual(lookup);
  });

  it("rejects malformed encryption keyrings and non-canonical or wrong-length keys", () => {
    const active = encryptionKey(1, "active", 13);
    expect(parseCredentialEncryptionKeyringJson("not-json")).toBeNull();
    expect(parseCredentialEncryptionKeyringJson("{}")).toBeNull();
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify([
      { ...active, unexpected: true }
    ]))).toBeNull();
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify([
      { ...active, secretBase64Url: "short" }
    ]))).toBeNull();
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify([
      { ...active, secretBase64Url: base64Url(new Uint8Array(31).fill(1)) }
    ]))).toBeNull();
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify([
      { ...active, secretBase64Url: active.secretBase64Url + "A" }
    ]))).toBeNull();
  });

  it("rejects duplicate versions, zero or multiple active keys, and more than eight keys", () => {
    const first = encryptionKey(1, "active", 14);
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify([
      first, { ...encryptionKey(1, "verify_only", 15) }
    ]))).toBeNull();
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify([
      { ...first, version: 0 }
    ]))).toBeNull();
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify([
      { ...first, status: "verify_only" }
    ]))).toBeNull();
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify([
      first, encryptionKey(2, "active", 16)
    ]))).toBeNull();
    const tooMany = Array.from({ length: 9 }, (_, index) =>
      encryptionKey(index + 1, index === 8 ? "active" : "verify_only", index + 20)
    );
    expect(parseCredentialEncryptionKeyringJson(JSON.stringify(tooMany))).toBeNull();
  });

  it("rejects malformed lookup secrets and extra fields", () => {
    const active = lookupKey(1, "active", "active-lookup-secret-material-at-least-32");
    expect(parseCredentialLookupKeyringJson(JSON.stringify([
      { ...active, unexpected: true }
    ]))).toBeNull();
    expect(parseCredentialLookupKeyringJson(JSON.stringify([
      { ...active, secret: "too-short" }
    ]))).toBeNull();
    expect(parseCredentialLookupKeyringJson(JSON.stringify([
      { ...active, secret: " " + active.secret }
    ]))).toBeNull();
    expect(parseCredentialLookupKeyringJson(JSON.stringify([
      { ...active, secret: active.secret + "\n" }
    ]))).toBeNull();
    expect(parseCredentialLookupKeyringJson(JSON.stringify([
      { ...active, secret: "x".repeat(257) }
    ]))).toBeNull();
  });

  it("requires one active key per keyring and caps the serialized input size", () => {
    const lookup = lookupKey(1, "active", "active-lookup-secret-material-at-least-32");
    expect(parseCredentialLookupKeyringJson(JSON.stringify([
      { ...lookup, status: "verify_only" }
    ]))).toBeNull();
    expect(parseCredentialLookupKeyringJson(JSON.stringify([
      lookup, lookupKey(2, "active", "another-active-lookup-secret-material-32")
    ]))).toBeNull();
    expect(parseCredentialLookupKeyringJson("x".repeat(32 * 1024 + 1))).toBeNull();
  });

  it("does not construct a runtime resolver when any binding or keyring is absent or invalid", () => {
    const db = {} as D1Database;
    const encryption = JSON.stringify([encryptionKey(1, "active", 17)]);
    const lookup = JSON.stringify([
      lookupKey(1, "active", "runtime-lookup-secret-material-at-least-32")
    ]);

    expect(createVlessCredentialRuntimeResolver({})).toBeNull();
    expect(createVlessCredentialRuntimeResolver({
      DB: db,
      VIRAN_CREDENTIAL_ENCRYPTION_KEYRING: encryption
    })).toBeNull();
    expect(createVlessCredentialRuntimeResolver({
      DB: db,
      VIRAN_CREDENTIAL_ENCRYPTION_KEYRING: "invalid",
      VIRAN_CREDENTIAL_LOOKUP_KEYRING: lookup
    })).toBeNull();
    expect(createVlessCredentialRuntimeResolver({
      DB: db,
      VIRAN_CREDENTIAL_ENCRYPTION_KEYRING: encryption,
      VIRAN_CREDENTIAL_LOOKUP_KEYRING: "invalid"
    })).toBeNull();
  });

  it("constructs a resolver only after both independent keyrings validate", () => {
    const db = {} as D1Database;
    const resolver = createVlessCredentialRuntimeResolver({
      DB: db,
      VIRAN_CREDENTIAL_ENCRYPTION_KEYRING: JSON.stringify([
        encryptionKey(1, "active", 18)
      ]),
      VIRAN_CREDENTIAL_LOOKUP_KEYRING: JSON.stringify([
        lookupKey(1, "active", "runtime-lookup-secret-material-at-least-32")
      ])
    });
    expect(typeof resolver).toBe("function");
  });
});
