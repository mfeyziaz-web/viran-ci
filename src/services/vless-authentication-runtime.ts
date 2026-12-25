import {
  authenticateVlessTcpRequest,
  type VlessAuthenticationResult
} from "../providers/worker-native/vless-authentication";
import {
  createVlessCredentialRuntimeResolver,
  type VlessCredentialRuntimeBindings
} from "./vless-credential-runtime";

export type VlessAuthenticationRuntime = (
  input: Uint8Array,
  now: number
) => Promise<VlessAuthenticationResult>;

/**
 * Composes the validated Worker credential keyrings with the VLESS
 * authentication primitive. This factory performs no route registration,
 * network operation, quota mutation, Coordinator call, or Relay handoff.
 *
 * A missing or invalid binding disables authentication at runtime.
 */
export function createVlessAuthenticationRuntime(
  bindings: VlessCredentialRuntimeBindings
): VlessAuthenticationRuntime | null {
  const resolveCredential = createVlessCredentialRuntimeResolver(bindings);
  if (!resolveCredential) return null;

  return (input, now) =>
    authenticateVlessTcpRequest(input, now, resolveCredential);
}
