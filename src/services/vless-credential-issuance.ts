import {
  parseVlessWebSocketEndpointMetadata
} from "./vless-endpoint-metadata";
import { isVlessConfigBoundToServiceUrl } from "./vless-config-validation";

export interface BuildVlessCredentialConfigInput {
  serviceUrl: string;
  endpointMetadataJson: string;
  displayName: string;
}

export interface BuiltVlessCredentialConfig {
  endpointRevision: string;
  credentialUserId: string;
  configText: string;
}

function validDisplayName(value: string): boolean {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    value.trim() === value &&
    !/[\\u0000-\\u001f\\u007f]/.test(value);
}

/**
 * Builds only the customer-facing VLESS URI and its fresh UUID.
 *
 * This pure preparation boundary does not encrypt, hash, persist, provision,
 * assign, activate, deliver, or perform network operations. The caller must
 * obtain endpoint metadata from the trusted provisioner and verify that its
 * revision is the currently health-checked revision for the selected Worker.
 * The existing issueVlessCredential service remains the sole owner of
 * encryption, lookup hashes, issuance fingerprints, idempotency and D1 writes.
 */
export function buildVlessCredentialConfig(
  input: BuildVlessCredentialConfigInput
): BuiltVlessCredentialConfig {
  if (typeof input.serviceUrl !== "string" ||
      input.serviceUrl.length === 0 ||
      input.serviceUrl.length > 2048 ||
      typeof input.endpointMetadataJson !== "string" ||
      input.endpointMetadataJson.length === 0 ||
      input.endpointMetadataJson.length > 16 * 1024 ||
      !validDisplayName(input.displayName)) {
    throw new Error("invalid_vless_credential_config_input");
  }

  let rawMetadata: unknown;
  try {
    rawMetadata = JSON.parse(input.endpointMetadataJson) as unknown;
  } catch {
    throw new Error("vless_endpoint_metadata_invalid");
  }

  const metadata = parseVlessWebSocketEndpointMetadata(rawMetadata, input.serviceUrl);
  if (!metadata) throw new Error("vless_endpoint_metadata_invalid");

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

  return {
    endpointRevision: metadata.endpointRevision,
    credentialUserId,
    configText
  };
}
