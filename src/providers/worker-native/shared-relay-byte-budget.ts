export type RelayByteDirection = "up" | "down";

export type RelayByteReservation = {
  acceptedBytes: number;
  remainingBytes: number;
  exhausted: boolean;
};

/**
 * One synchronous, shared byte budget for both Relay directions.
 *
 * Reservations are deliberately never refunded: after a transport write/send
 * is attempted its outcome may be ambiguous. A caller must stop forwarding
 * when exhausted is true and reconcile the reservation through the quota
 * protocol rather than resetting this counter.
 */
export class SharedRelayByteBudget {
  readonly grantId: string;
  readonly sessionId: string;
  readonly subscriptionId: string;
  readonly fencingToken: number;
  readonly assignmentId: string;
  readonly workerId: string;
  readonly sourceInstanceId: string;
  readonly measurementEpoch: string;
  readonly connectionId: string;
  readonly limitBytes: number;

  private upBytes = 0;
  private downBytes = 0;
  private spentBytes = 0;
  private stopped = false;

  constructor(input: {
    grantId: string;
    sessionId: string;
    subscriptionId: string;
    fencingToken: number;
    assignmentId: string;
    workerId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
    connectionId: string;
    limitBytes: number;
  }) {
    const ids = [
      input.grantId,
      input.sessionId,
      input.subscriptionId,
      input.assignmentId,
      input.workerId,
      input.sourceInstanceId,
      input.measurementEpoch,
      input.connectionId
    ];
    if (ids.some(value => typeof value !== "string" ||
        value.length < 1 || value.length > 128 || value.trim() !== value)) {
      throw new TypeError("relay_grant_identity_invalid");
    }
    if (!Number.isSafeInteger(input.fencingToken) || input.fencingToken <= 0) {
      throw new RangeError("relay_grant_fencing_token_invalid");
    }
    if (!Number.isSafeInteger(input.limitBytes) || input.limitBytes <= 0) {
      throw new RangeError("relay_grant_limit_invalid");
    }

    this.grantId = input.grantId;
    this.sessionId = input.sessionId;
    this.subscriptionId = input.subscriptionId;
    this.fencingToken = input.fencingToken;
    this.assignmentId = input.assignmentId;
    this.workerId = input.workerId;
    this.sourceInstanceId = input.sourceInstanceId;
    this.measurementEpoch = input.measurementEpoch;
    this.connectionId = input.connectionId;
    this.limitBytes = input.limitBytes;
  }

  get bytesUp(): number {
    return this.upBytes;
  }

  get bytesDown(): number {
    return this.downBytes;
  }

  get totalBytes(): number {
    return this.spentBytes;
  }

  get remainingBytes(): number {
    return this.limitBytes - this.spentBytes;
  }

  get exhausted(): boolean {
    return this.stopped || this.spentBytes >= this.limitBytes;
  }

  matchesIdentity(input: {
    grantId: string;
    sessionId: string;
    subscriptionId: string;
    fencingToken: number;
    assignmentId: string;
    workerId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
    connectionId: string;
  }): boolean {
    return input.grantId === this.grantId &&
      input.sessionId === this.sessionId &&
      input.subscriptionId === this.subscriptionId &&
      input.fencingToken === this.fencingToken &&
      input.assignmentId === this.assignmentId &&
      input.workerId === this.workerId &&
      input.sourceInstanceId === this.sourceInstanceId &&
      input.measurementEpoch === this.measurementEpoch &&
      input.connectionId === this.connectionId;
  }

  /**
   * Synchronously reserves the permitted prefix of a chunk. Both directions
   * call this same method, so concurrent async pumps cannot overspend.
   */
  reserve(direction: RelayByteDirection, requestedBytes: number): RelayByteReservation {
    if (direction !== "up" && direction !== "down") {
      throw new TypeError("relay_byte_direction_invalid");
    }
    if (!Number.isSafeInteger(requestedBytes) || requestedBytes < 0) {
      throw new RangeError("relay_byte_reservation_invalid");
    }
    if (this.stopped || requestedBytes === 0) {
      return {
        acceptedBytes: 0,
        remainingBytes: this.remainingBytes,
        exhausted: this.exhausted
      };
    }

    const acceptedBytes = Math.min(requestedBytes, this.remainingBytes);
    if (direction === "up") this.upBytes += acceptedBytes;
    else this.downBytes += acceptedBytes;
    this.spentBytes += acceptedBytes;

    const truncated = acceptedBytes < requestedBytes;
    if (truncated || this.spentBytes === this.limitBytes) this.stopped = true;

    return {
      acceptedBytes,
      remainingBytes: this.remainingBytes,
      exhausted: this.exhausted
    };
  }

  /** Permanently closes the budget without refunding any reserved bytes. */
  stop(): void {
    this.stopped = true;
  }

  snapshot(): {
    grantId: string;
    limitBytes: number;
    bytesUp: number;
    bytesDown: number;
    totalBytes: number;
    remainingBytes: number;
    exhausted: boolean;
  } {
    return {
      grantId: this.grantId,
      limitBytes: this.limitBytes,
      bytesUp: this.upBytes,
      bytesDown: this.downBytes,
      totalBytes: this.spentBytes,
      remainingBytes: this.remainingBytes,
      exhausted: this.exhausted
    };
  }
}
