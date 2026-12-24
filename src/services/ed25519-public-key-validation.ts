const FIELD_P = (1n << 255n) - 19n;
const GROUP_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const EDWARDS_D = mod(-121665n * inverse(121666n));
const SQRT_M1 = pow(2n, (FIELD_P - 1n) / 4n);

interface ExtendedPoint {
  x: bigint;
  y: bigint;
  z: bigint;
  t: bigint;
}

function mod(value: bigint): bigint {
  const result = value % FIELD_P;
  return result < 0n ? result + FIELD_P : result;
}

function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let value = mod(base);
  let power = exponent;
  while (power > 0n) {
    if (power & 1n) result = mod(result * value);
    value = mod(value * value);
    power >>= 1n;
  }
  return result;
}

function inverse(value: bigint): bigint {
  return pow(value, FIELD_P - 2n);
}

function decodePoint(encoded: Uint8Array): ExtendedPoint | null {
  if (!(encoded instanceof Uint8Array) || encoded.byteLength !== 32) return null;

  const bytes = Uint8Array.from(encoded);
  const sign = bytes[31] >>> 7;
  bytes[31] &= 0x7f;

  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    y = (y << 8n) | BigInt(bytes[i]);
  }
  if (y >= FIELD_P) return null;

  const y2 = mod(y * y);
  const numerator = mod(y2 - 1n);
  const denominator = mod(EDWARDS_D * y2 + 1n);
  if (denominator === 0n) return null;

  const x2 = mod(numerator * inverse(denominator));
  let x = pow(x2, (FIELD_P + 3n) / 8n);
  if (mod(x * x - x2) !== 0n) x = mod(x * SQRT_M1);
  if (mod(x * x - x2) !== 0n) return null;

  // RFC 8032 point decoding rejects the non-canonical negative-zero encoding.
  if (x === 0n && sign !== 0) return null;
  if (Number(x & 1n) !== sign) x = mod(-x);

  // Recheck the Edwards equation after selecting the encoded x sign.
  if (mod(-x * x + y2 - 1n - EDWARDS_D * x * x * y2) !== 0n) {
    return null;
  }

  return { x, y, z: 1n, t: mod(x * y) };
}

function addPoints(p: ExtendedPoint, q: ExtendedPoint): ExtendedPoint {
  const a = mod((p.y - p.x) * (q.y - q.x));
  const b = mod((p.y + p.x) * (q.y + q.x));
  const c = mod(2n * EDWARDS_D * p.t * q.t);
  const d = mod(2n * p.z * q.z);
  const e = mod(b - a);
  const f = mod(d - c);
  const g = mod(d + c);
  const h = mod(b + a);
  return {
    x: mod(e * f),
    y: mod(g * h),
    z: mod(f * g),
    t: mod(e * h)
  };
}

function multiplyPoint(point: ExtendedPoint, scalar: bigint): ExtendedPoint {
  let result: ExtendedPoint = { x: 0n, y: 1n, z: 1n, t: 0n };
  let addend = point;
  let value = scalar;
  while (value > 0n) {
    if (value & 1n) result = addPoints(result, addend);
    addend = addPoints(addend, addend);
    value >>= 1n;
  }
  return result;
}

function isIdentity(point: ExtendedPoint): boolean {
  return mod(point.x) === 0n && mod(point.y - point.z) === 0n;
}

/**
 * Accept only canonical, non-identity Ed25519 points in the prime-order
 * subgroup. This rejects malformed encodings, off-curve points, and every
 * point with a non-zero torsion component before Web Crypto verification.
 */
export function isValidEd25519PrimeOrderPublicKey(encoded: Uint8Array): boolean {
  const point = decodePoint(encoded);
  if (!point || isIdentity(point)) return false;
  return isIdentity(multiplyPoint(point, GROUP_L));
}
