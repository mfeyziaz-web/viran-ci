import {
  encryptCredentialPayload,
  type CredentialCryptoKey
} from "./credential-crypto";
import { computeCredentialLookupHash, type CredentialLookupKey } from "./active-credential-resolver";
import {
  parseVlessWebSocketEndpointMetadata
} from "./vless-endpoint-metadata";
import { isVlessConfigBoundToServiceUrl } from "./vless-config-validation";

export interface PrepareVlessCredentialInput {
  credentialId: string;
  credentialVersion: number;
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  serviceUrl: string;
  endpointMetadataJson: string;
  displayName: string;
  encryptionKeys: readonly CredentialCryptoKey[];
  lookupKeys: readonly CredentialLookupKey[];
}

export interface PreparedVlessCredential {
  credentialId: string;
  credentialVersion: number;
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  serviceUrl: string;
  endpointRevision: string;
  credentialUserId: string;
  configText: string;
  credentialCiphertext: string;
  credentialKeyVersion: number;
  lookupHash: string;
  lookupKeyVersion: number;
}

function validIdentity(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function activeLookupKey(keys: readonly CredentialLookupKey[]): CredentialLookupKey | null {
  const versions = new Set<number>();
  let active: CredentialLookupKey | null = null;
  for (const key of keys) {
    if (!Number.isSafeInteger(key.version) || key.version <= 0 ||
        typeof key.secret !== "string" || key.secret.length < 32 ||
        key.secret.length > 256 || key.secret.trim() !== key.secret ||
        /[\u0000-\u001f\u007f]/.test(key.secret) ||
        (key.status !== "active" && key.status !== "verify_only") ||
        versions.has(key.version)) return null;
    versions.add(key.version);
    if (key.status === "active") {
      if (active) return null;
      active = key;
    }
  }
  return active;
}

/**
 * Prepares one encrypted VLESS credential for a trusted persistence layer.
 *
 * This function has no D1 access and performs no provisioning, assignment,
 * subscription activation, Telegram delivery, or external network operation.
 * Its caller must persist the credential and lookup digest atomically with
 * the exact active Assignment identity before exposing configText.
 *
 * endpointMetadataJson must originate from the trusted provider provisioning
 * result; parsing it validates shape and URL binding, not provenance or liveness.
 */
export async function prepareVlessCredential(
  input: PrepareVlessCredentialInput
): Promise<PreparedVlessCredential> {
  if (!validIdentity(input.credentialId) ||
      !Number.isSafeInteger(input.credentialVersion) || input.credentialVersion <= 0 ||
      !validIdentity(input.subscriptionId) ||
      !validIdentity(input.assignmentId) ||
      !validIdentity(input.workerId) ||
      typeof input.serviceUrl !== "string" || input.serviceUrl.length === 0 ||
      typeof input.displayName !== "string" ||
      input.displayName.length === 0 || input.displayName.length > 64 ||
      input.displayName.trim() !== input.displayName ||
      /[\u0000-\u001f\u007f]/.test(input.displayName) ||
      typeof input.endpointMetadataJson !== "string" ||
      input.endpointMetadataJson.length === 0) {
    throw new Error("invalid_vless_credential_issuance_input");
  }

  let rawMetadata: unknown;
  try {
    rawMetadata = JSON.parse(input.endpointMetadataJson) as unknown;
  } catch {
    throw new Error("vless_endpoint_metadata_invalid");
  }
  const metadata = parseVlessWebSocketEndpointMetadata(rawMetadata, input.serviceUrl);
  if (!metadata) throw new Error("vless_endpoint_metadata_invalid");

  const lookupKey = activeLookupKey(input.lookupKeys);
  if (!lookupKey) throw new Error("credential_lookup_keyring_invalid");

  const credentialUserId = crypto.randomUUID();
  const endpoint = new URL(metadata.publicBaseUrl);
  const config = new URL(`vless://${credentialUserId}@${endpoint.hostname}:443`);
  config.searchParams.set("security", "tls");
  config.searchParams.set("type", "ws");
  config.searchParams.set("path", metadata.webSocketPath);
  if (metadata.tlsServerName !== undefined) {
    config.searchParams.set("sni", metadata.tlsServerName);
  }
  if (metadata.webSocketHost !== undefined) {
    config.searchParams.set("host", metadata.webSocketHost);
  }
  config.hash = input.displayName;
  const configText = config.toString();

  if (!isVlessConfigBoundToServiceUrl(
    configText,
    credentialUserId,
    input.serviceUrl,
    input.endpointMetadataJson
  )) {
    throw new Error("generated_vless_config_failed_endpoint_validation");
  }

  const envelope = JSON.stringify({
    schemaVersion: 1,
    credentialUserId,
    configText
  });
  const encrypted = await encryptCredentialPayload(
    envelope,
    { credentialId: input.credentialId, credentialVersion: input.credentialVersion },
    input.encryptionKeys
  );
  const lookupHash = await computeCredentialLookupHash(credentialUserId, lookupKey.secret);

  return {
    credentialId: input.credentialId,
    credentialVersion: input.credentialVersion,
    subscriptionId: input.subscriptionId,
    assignmentId: input.assignmentId,
    workerId: input.workerId,
    serviceUrl: input.serviceUrl,
    endpointRevision: metadata.endpointRevision,
    credentialUserId,
    configText,
    credentialCiphertext: encrypted.ciphertext,
    credentialKeyVersion: encrypted.keyVersion,
    lookupHash,
    lookupKeyVersion: lookupKey.version
  };
}
