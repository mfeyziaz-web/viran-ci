import { describe, expect, it } from "vitest";
import { isCanonicalDataPlaneUsageSignatureHeader } from "../src/services/data-plane-usage-ed25519-signature";

describe("Ed25519 Usage signature Base64URL trailing pad bits", () => {
  it("accepts the canonical encoding for a 64-byte signature", () => {
    expect(isCanonicalDataPlaneUsageSignatureHeader("ed25519=" + "A".repeat(86))).toBe(true);
  });

  it.each("BCDEFGHIJKLMNOP".split(""))(
    "rejects a same-length encoding with non-zero unused trailing bits (%s)",
    finalCharacter => {
      // A 64-byte value leaves four unused bits in the final Base64URL sextet.
      // Changing only those bits must not create an alternate accepted encoding.
      const nonCanonical = "ed25519=" + "A".repeat(85) + finalCharacter;
      expect(nonCanonical.length).toBe("ed25519=".length + 86);
      expect(isCanonicalDataPlaneUsageSignatureHeader(nonCanonical)).toBe(false);
    }
  );
});
