import type { DataPlaneUsageReport } from "../providers/data-plane";
import { resolveDataPlaneUsagePinnedKey } from "./data-plane-usage-pinned-key";
import { verifyDataPlaneUsageEd25519Signature } from "./data-plane-usage-ed25519-signature";

export type PinnedUsageVerificationResult =
  | { status: "authenticated" }
  | { status: "invalid_signature" }
  | { status: "key_not_found" }
  | { status: "key_untrusted" }
  | { status: "key_unavailable" }
  | { status: "invalid_input" };

/**
 * Authenticate the exact raw body using only the immutable Lease-pinned key.
 * This does not decide Lease reporting eligibility or accounting acceptance.
 */
export async function verifyDataPlaneUsageReportWithPinnedKey(input: {
  database: D1Database;
  report: DataPlaneUsageReport;
  rawBody: Uint8Array;
  signatureHeader: string;
  receivedAt: number;
}): Promise<PinnedUsageVerificationResult> {
  const resolved = await resolveDataPlaneUsagePinnedKey(input.database, {
    leaseId: input.report.leaseId,
    sourceInstanceId: input.report.sourceInstanceId,
    receivedAt: input.receivedAt
  });

  if (resolved.status === "unavailable") return { status: "key_unavailable" };
  if (resolved.status === "not_found") return { status: "key_not_found" };
  if (resolved.status === "untrusted") return { status: "key_untrusted" };
  if (resolved.status === "invalid_input") return { status: "invalid_input" };

  const valid = await verifyDataPlaneUsageEd25519Signature({
    rawBody: input.rawBody,
    signatureHeader: input.signatureHeader,
    publicKeyRaw: resolved.resolution.publicKeyRaw,
    context: resolved.resolution.context
  });

  return valid ? { status: "authenticated" } : { status: "invalid_signature" };
}
