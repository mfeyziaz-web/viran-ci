/**
 * Pure local model for the Worker-native quota coordinator.
 *
 * This is a deterministic policy model, NOT a Durable Object implementation.
 * State transitions are synchronous so tests can explore serialized DO command
 * ordering without creating any Cloudflare resources.
 */

export type QuotaStatus = "active" | "revoked";
export type QuotaSessionStatus = "active" | "uncertain" | "closed" | "revoked";
export type ByteGrantStatus = "open" | "uncertain" | "settled";

export type QuotaSession = {
  sessionId: string;
  assignmentId: string | null;
  workerId: string | null;
  sourceInstanceId: string | null;
  measurementEpoch: string | null;
  status: QuotaSessionStatus;
  lastSequence: number;
};

export type ByteGrant = {
  grantId: string;
  sessionId: string;
  sequence: number;
  requestedBytes: number;
  grantedBytes: number;
  status: ByteGrantStatus;
  reportedBytes: number | null;
  bytesUp: number | null;
  bytesDown: number | null;
  reportId: string | null;
  issuedAtMs: number | null;
  expiresAtMs: number | null;
  reportingCutoffAtMs: number | null;
};

export type QuotaReport = {
  reportId: string;
  grantId: string;
  reportedBytes: number;
  bytesUp: number | null;
  bytesDown: number | null;
  observedAtMs: number | null;
  settledAtMs: number | null;
};

export type QuotaLedgerState = {
  subscriptionId: string | null;
  limitBytes: number;
  consumedBytes: number;
  reservedBytes: number;
  expiresAtMs: number;
  status: QuotaStatus;
  sessions: Record<string, QuotaSession>;
  grants: Record<string, ByteGrant>;
  reports: Record<string, QuotaReport>;
};

export type QuotaResult<T> =
  | { ok: true; state: QuotaLedgerState; value: T }
  | { ok: false; state: QuotaLedgerState; code: string };

function isSafePositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function copyState(state: QuotaLedgerState): QuotaLedgerState {
  return {
    ...state,
    sessions: Object.fromEntries(
      Object.entries(state.sessions).map(([key, value]) => [key, { ...value }])
    ),
    grants: Object.fromEntries(
      Object.entries(state.grants).map(([key, value]) => [key, { ...value }])
    ),
    reports: Object.fromEntries(
      Object.entries(state.reports).map(([key, value]) => [key, { ...value }])
    )
  };
}

export function createQuotaLedger(
  subscriptionId: string,
  limitBytes: number,
  expiresAtMs: number
): QuotaLedgerState {
  if (!subscriptionId || subscriptionId.length > 128) throw new Error("invalid_subscription_id");
  if (!isSafePositiveInteger(limitBytes)) throw new Error("invalid_quota_limit");
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0) {
    throw new Error("invalid_expiry");
  }
  return {
    subscriptionId,
    limitBytes,
    consumedBytes: 0,
    reservedBytes: 0,
    expiresAtMs,
    status: "active",
    sessions: {},
    grants: {},
    reports: {}
  };
}

function canAllocate(state: QuotaLedgerState, nowMs: number): string | null {
  if (state.status !== "active") return "subscription_not_active";
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return "invalid_timestamp";
  if (nowMs >= state.expiresAtMs) return "subscription_expired";
  if (!Number.isSafeInteger(state.limitBytes) || state.limitBytes <= 0 ||
      !Number.isSafeInteger(state.consumedBytes) || state.consumedBytes < 0 ||
      !Number.isSafeInteger(state.reservedBytes) || state.reservedBytes < 0) {
    return "quota_invariant_violation";
  }
  const occupiedBytes = state.consumedBytes + state.reservedBytes;
  if (!Number.isSafeInteger(occupiedBytes) || occupiedBytes > state.limitBytes) {
    return "quota_invariant_violation";
  }
  return null;
}

export function openQuotaSession(
  state: QuotaLedgerState,
  input: {
    sessionId: string;
    assignmentId: string;
    workerId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
    nowMs: number;
  }
): QuotaResult<QuotaSession> {
  const blocked = canAllocate(state, input.nowMs);
  if (blocked) return { ok: false, state, code: blocked };
  if (!state.subscriptionId) return { ok: false, state, code: "ledger_identity_missing" };
  const identity = [input.sessionId, input.assignmentId, input.workerId,
    input.sourceInstanceId, input.measurementEpoch];
  if (identity.some(value => typeof value !== "string" || !value || value.length > 128)) {
    return { ok: false, state, code: "invalid_session_identity" };
  }
  const { sessionId } = input;
  const existing = state.sessions[sessionId];
  if (existing) {
    const sameIdentity = existing.assignmentId === input.assignmentId &&
      existing.workerId === input.workerId &&
      existing.sourceInstanceId === input.sourceInstanceId &&
      existing.measurementEpoch === input.measurementEpoch;
    if (existing.status === "active" && sameIdentity) {
      return { ok: true, state, value: existing };
    }
    return {
      ok: false,
      state,
      code: existing.status === "active" ? "session_id_conflict" : "session_id_already_used"
    };
  }
  const next = copyState(state);
  const session: QuotaSession = {
    sessionId,
    assignmentId: input.assignmentId,
    workerId: input.workerId,
    sourceInstanceId: input.sourceInstanceId,
    measurementEpoch: input.measurementEpoch,
    status: "active",
    lastSequence: 0
  };
  next.sessions[sessionId] = session;
  return { ok: true, state: next, value: session };
}

export function issueByteGrant(
  state: QuotaLedgerState,
  input: {
    sessionId: string;
    grantId: string;
    sequence: number;
    requestedBytes: number;
    nowMs: number;
    issuedAtMs: number;
    expiresAtMs: number;
    reportingCutoffAtMs: number;
  }
): QuotaResult<ByteGrant> {
  if (!input.grantId || input.grantId.length > 128 ||
      !isSafePositiveInteger(input.requestedBytes) ||
      !Number.isSafeInteger(input.sequence) || input.sequence < 1 ||
      !Number.isSafeInteger(input.issuedAtMs) || input.issuedAtMs < 0 ||
      !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= input.issuedAtMs ||
      !Number.isSafeInteger(input.reportingCutoffAtMs) ||
      input.reportingCutoffAtMs !== input.expiresAtMs + 600_000 ||
      !Number.isSafeInteger(input.nowMs) || input.nowMs < input.issuedAtMs ||
      input.expiresAtMs > state.expiresAtMs) {
    return { ok: false, state, code: "invalid_grant_request" };
  }

  // Resolve retries before checking current allocation eligibility. A grant
  // already committed must remain discoverable after expiry or revocation.
  const prior = state.grants[input.grantId];
  if (prior) {
    const same = prior.sessionId === input.sessionId &&
      prior.sequence === input.sequence &&
      prior.requestedBytes === input.requestedBytes &&
      prior.issuedAtMs === input.issuedAtMs &&
      prior.expiresAtMs === input.expiresAtMs &&
      prior.reportingCutoffAtMs === input.reportingCutoffAtMs;
    return same
      ? { ok: true, state, value: prior }
      : { ok: false, state, code: "grant_id_conflict" };
  }

  const blocked = canAllocate(state, input.nowMs);
  if (blocked) return { ok: false, state, code: blocked };

  if (input.nowMs >= input.expiresAtMs) {
    return { ok: false, state, code: "grant_lease_expired" };
  }

  const session = state.sessions[input.sessionId];
  if (!session || session.status !== "active") {
    return { ok: false, state, code: "session_not_active" };
  }
  if (input.sequence !== session.lastSequence + 1) {
    return { ok: false, state, code: "invalid_grant_sequence" };
  }
  const hasOpenGrant = Object.values(state.grants).some(grant =>
    grant.sessionId === input.sessionId && grant.status !== "settled"
  );
  if (hasOpenGrant) return { ok: false, state, code: "session_has_unsettled_grant" };

  const available = state.limitBytes - state.consumedBytes - state.reservedBytes;
  if (available <= 0) return { ok: false, state, code: "quota_exhausted" };
  const grantedBytes = Math.min(input.requestedBytes, available);

  const next = copyState(state);
  const grant: ByteGrant = {
    grantId: input.grantId,
    sessionId: input.sessionId,
    sequence: input.sequence,
    requestedBytes: input.requestedBytes,
    grantedBytes,
    status: "open",
    reportedBytes: null,
    bytesUp: null,
    bytesDown: null,
    reportId: null,
    issuedAtMs: input.issuedAtMs,
    expiresAtMs: input.expiresAtMs,
    reportingCutoffAtMs: input.reportingCutoffAtMs
  };
  next.grants[input.grantId] = grant;
  next.reservedBytes += grantedBytes;
  next.sessions[input.sessionId].lastSequence = input.sequence;
  return { ok: true, state: next, value: grant };
}

export type QuotaAdmission = {
  session: QuotaSession;
  grant: ByteGrant;
};

/**
 * Atomically admits a new session and reserves its first byte grant.
 * A retry is accepted only when both immutable session identity and the
 * original first-grant request match exactly.
 */
export function admitQuotaSession(
  state: QuotaLedgerState,
  input: {
    sessionId: string;
    assignmentId: string;
    workerId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
    grantId: string;
    requestedBytes: number;
    nowMs: number;
    issuedAtMs: number;
    expiresAtMs: number;
    reportingCutoffAtMs: number;
  }
): QuotaResult<QuotaAdmission> {
  const existingSession = state.sessions[input.sessionId];
  const existingGrant = state.grants[input.grantId];

  if (existingSession || existingGrant) {
    const identityMatches = !!existingSession &&
      existingSession.assignmentId === input.assignmentId &&
      existingSession.workerId === input.workerId &&
      existingSession.sourceInstanceId === input.sourceInstanceId &&
      existingSession.measurementEpoch === input.measurementEpoch;
    if (!identityMatches) {
      return { ok: false, state, code: existingSession ? "session_id_conflict" : "grant_id_conflict" };
    }
    if (!existingGrant) {
      return { ok: false, state, code: "admission_incomplete" };
    }
    const grantMatches = existingGrant.sessionId === input.sessionId &&
      existingGrant.sequence === 1 &&
      existingGrant.requestedBytes === input.requestedBytes &&
      existingGrant.issuedAtMs === input.issuedAtMs &&
      existingGrant.expiresAtMs === input.expiresAtMs &&
      existingGrant.reportingCutoffAtMs === input.reportingCutoffAtMs;
    if (!grantMatches) return { ok: false, state, code: "grant_id_conflict" };
    return {
      ok: true,
      state,
      value: { session: existingSession, grant: existingGrant }
    };
  }

  const opened = openQuotaSession(state, {
    sessionId: input.sessionId,
    assignmentId: input.assignmentId,
    workerId: input.workerId,
    sourceInstanceId: input.sourceInstanceId,
    measurementEpoch: input.measurementEpoch,
    nowMs: input.nowMs
  });
  if (!opened.ok) return opened;

  const granted = issueByteGrant(opened.state, {
    sessionId: input.sessionId,
    grantId: input.grantId,
    sequence: 1,
    requestedBytes: input.requestedBytes,
    nowMs: input.nowMs,
    issuedAtMs: input.issuedAtMs,
    expiresAtMs: input.expiresAtMs,
    reportingCutoffAtMs: input.reportingCutoffAtMs
  });
  if (!granted.ok) return { ok: false, state, code: granted.code };

  return {
    ok: true,
    state: granted.state,
    value: { session: granted.state.sessions[input.sessionId], grant: granted.value }
  };
}

export function markByteGrantUncertain(
  state: QuotaLedgerState,
  grantId: string
): QuotaResult<ByteGrant> {
  const grant = state.grants[grantId];
  if (!grant) return { ok: false, state, code: "grant_not_found" };
  if (grant.status === "settled") {
    return { ok: false, state, code: "grant_already_settled" };
  }
  if (grant.status === "uncertain") return { ok: true, state, value: grant };

  const next = copyState(state);
  next.grants[grantId].status = "uncertain";
  next.sessions[grant.sessionId].status = "uncertain";
  return { ok: true, state: next, value: next.grants[grantId] };
}

export function settleByteGrant(
  state: QuotaLedgerState,
  input: { grantId: string; reportId: string; bytesUp: number; bytesDown: number; observedAtMs: number; settledAtMs: number }
): QuotaResult<ByteGrant> {
  const grant = state.grants[input.grantId];
  if (!grant) return { ok: false, state, code: "grant_not_found" };
  const reportedBytes = input.bytesUp + input.bytesDown;
  if (!input.reportId || input.reportId.length > 128 ||
      !Number.isSafeInteger(input.observedAtMs) || input.observedAtMs < 0 ||
      !Number.isSafeInteger(input.settledAtMs) || input.settledAtMs < input.observedAtMs ||
      !Number.isSafeInteger(input.bytesUp) || input.bytesUp < 0 ||
      !Number.isSafeInteger(input.bytesDown) || input.bytesDown < 0 ||
      !Number.isSafeInteger(reportedBytes) || reportedBytes < 0) {
    return { ok: false, state, code: "invalid_usage_report" };
  }

  const existingReport = state.reports[input.reportId];
  if (existingReport) {
    const same = existingReport.grantId === input.grantId &&
      existingReport.reportedBytes === reportedBytes &&
      existingReport.bytesUp === input.bytesUp &&
      existingReport.bytesDown === input.bytesDown &&
      existingReport.observedAtMs === input.observedAtMs &&
      existingReport.settledAtMs === input.settledAtMs;
    return same
      ? { ok: true, state, value: grant }
      : { ok: false, state, code: "report_id_conflict" };
  }
  if (grant.status === "settled") {
    const same = grant.reportId === input.reportId &&
      grant.reportedBytes === reportedBytes &&
      grant.bytesUp === input.bytesUp &&
      grant.bytesDown === input.bytesDown &&
      state.reports[grant.reportId ?? ""]?.observedAtMs === input.observedAtMs &&
      state.reports[grant.reportId ?? ""]?.settledAtMs === input.settledAtMs;
    return same
      ? { ok: true, state, value: grant }
      : { ok: false, state, code: "grant_already_settled" };
  }
  if (grant.issuedAtMs == null || grant.expiresAtMs == null || grant.reportingCutoffAtMs == null) {
    return { ok: false, state, code: "grant_lease_metadata_missing" };
  }
  if (input.observedAtMs < grant.issuedAtMs || input.observedAtMs > grant.expiresAtMs ||
      input.settledAtMs > grant.reportingCutoffAtMs) {
    return { ok: false, state, code: "report_outside_lease_window" };
  }
  if (reportedBytes > grant.grantedBytes) {
    return { ok: false, state, code: "reported_bytes_exceed_grant" };
  }
  if (state.reservedBytes < grant.grantedBytes) {
    return { ok: false, state, code: "quota_invariant_violation" };
  }

  const next = copyState(state);
  const settled = next.grants[input.grantId];
  next.reservedBytes -= settled.grantedBytes;
  next.consumedBytes += reportedBytes;
  settled.status = "settled";
  settled.reportedBytes = reportedBytes;
  settled.bytesUp = input.bytesUp;
  settled.bytesDown = input.bytesDown;
  settled.reportId = input.reportId;
  next.reports[input.reportId] = {
    reportId: input.reportId,
    grantId: input.grantId,
    reportedBytes,
    bytesUp: input.bytesUp,
    bytesDown: input.bytesDown,
    observedAtMs: input.observedAtMs,
    settledAtMs: input.settledAtMs
  };

  const session = next.sessions[settled.sessionId];
  if (session.status === "uncertain") session.status = "closed";

  return { ok: true, state: next, value: settled };
}

export function closeQuotaSession(
  state: QuotaLedgerState,
  sessionId: string
): QuotaResult<QuotaSession> {
  const session = state.sessions[sessionId];
  if (!session) return { ok: false, state, code: "session_not_found" };
  // Closed and revoked are terminal states. A delayed close request must not
  // downgrade a revoked session or emit another persistence/outbox transition.
  if (session.status === "closed" || session.status === "revoked") {
    return { ok: true, state, value: session };
  }

  const hasUnsettledGrant = Object.values(state.grants).some(grant =>
    grant.sessionId === sessionId && grant.status !== "settled"
  );
  const hasOpenGrant = Object.values(state.grants).some(grant =>
    grant.sessionId === sessionId && grant.status === "open"
  );
  const nextStatus: QuotaSessionStatus = hasUnsettledGrant ? "uncertain" : "closed";
  if (session.status === nextStatus && !hasOpenGrant) {
    return { ok: true, state, value: session };
  }

  const next = copyState(state);
  next.sessions[sessionId].status = nextStatus;
  for (const grant of Object.values(next.grants)) {
    if (grant.sessionId === sessionId && grant.status === "open") {
      grant.status = "uncertain";
    }
  }
  return { ok: true, state: next, value: next.sessions[sessionId] };
}

export function revokeQuotaSubscription(state: QuotaLedgerState): QuotaLedgerState {
  const next = copyState(state);
  next.status = "revoked";
  for (const session of Object.values(next.sessions)) {
    if (session.status !== "closed") session.status = "revoked";
  }
  for (const grant of Object.values(next.grants)) {
    if (grant.status !== "settled") grant.status = "uncertain";
  }
  return next;
}

/** Diagnostic invariant used by tests and future storage-adapter checks. */
export function quotaLedgerInvariantHolds(state: QuotaLedgerState): boolean {
  if (!Number.isSafeInteger(state.limitBytes) ||
      !Number.isSafeInteger(state.consumedBytes) ||
      !Number.isSafeInteger(state.reservedBytes)) return false;
  if (state.limitBytes <= 0 || state.consumedBytes < 0 || state.reservedBytes < 0) return false;
  const occupiedBytes = state.consumedBytes + state.reservedBytes;
  if (!Number.isSafeInteger(occupiedBytes) || occupiedBytes > state.limitBytes) return false;

  const openReserved = Object.values(state.grants)
    .filter(grant => grant.status !== "settled")
    .reduce((sum, grant) => sum + grant.grantedBytes, 0);
  if (!Number.isSafeInteger(openReserved) || openReserved !== state.reservedBytes) return false;

  const settledConsumed = Object.values(state.grants)
    .filter(grant => grant.status === "settled")
    .reduce((sum, grant) => sum + (grant.reportedBytes ?? 0), 0);
  const leaseMetadataValid = Object.values(state.grants).every(grant =>
    (grant.issuedAtMs == null && grant.expiresAtMs == null && grant.reportingCutoffAtMs == null) ||
    (Number.isSafeInteger(grant.issuedAtMs) && Number.isSafeInteger(grant.expiresAtMs) &&
     Number.isSafeInteger(grant.reportingCutoffAtMs) && (grant.issuedAtMs as number) >= 0 &&
     (grant.expiresAtMs as number) > (grant.issuedAtMs as number) &&
     (grant.reportingCutoffAtMs as number) === (grant.expiresAtMs as number) + 600_000)
  );
  const reportTimesValid = Object.values(state.reports).every(report => {
    if (report.observedAtMs == null && report.settledAtMs == null) return true;
    const grant = state.grants[report.grantId];
    return Number.isSafeInteger(report.observedAtMs) && Number.isSafeInteger(report.settledAtMs) &&
      (report.observedAtMs as number) >= 0 &&
      (report.settledAtMs as number) >= (report.observedAtMs as number) &&
      !!grant && grant.issuedAtMs != null && grant.expiresAtMs != null && grant.reportingCutoffAtMs != null &&
      (report.observedAtMs as number) >= grant.issuedAtMs &&
      (report.observedAtMs as number) <= grant.expiresAtMs &&
      (report.settledAtMs as number) <= grant.reportingCutoffAtMs;
  });
  const directionalTotalsValid = Object.values(state.grants).every(grant =>
    grant.status === "settled"
      ? (grant.bytesUp == null && grant.bytesDown == null) ||
        (Number.isSafeInteger(grant.bytesUp) && (grant.bytesUp ?? -1) >= 0 &&
         Number.isSafeInteger(grant.bytesDown) && (grant.bytesDown ?? -1) >= 0 &&
         grant.reportedBytes === (grant.bytesUp as number) + (grant.bytesDown as number))
      : grant.bytesUp == null && grant.bytesDown == null
  );
  return leaseMetadataValid && reportTimesValid && directionalTotalsValid && Number.isSafeInteger(settledConsumed) &&
    settledConsumed === state.consumedBytes;
}
