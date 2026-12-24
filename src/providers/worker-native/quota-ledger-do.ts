import { DurableObject } from "cloudflare:workers";
import {
  admitQuotaSession,
  closeQuotaSession,
  createQuotaLedger,
  issueByteGrant,
  markByteGrantUncertain,
  openQuotaSession,
  quotaLedgerInvariantHolds,
  revokeQuotaSubscription,
  settleByteGrant,
  type ByteGrant,
  type QuotaAdmission,
  type QuotaLedgerState,
  type QuotaReport,
  type QuotaResult,
  type QuotaSession
} from "./quota-ledger-model";

interface QuotaLedgerEnv {}

type LedgerRow = {
  subscription_id: string | null;
  limit_bytes: number;
  consumed_bytes: number;
  reserved_bytes: number;
  expires_at_ms: number;
  status: "active" | "revoked";
};
type SessionRow = {
  session_id: string;
  assignment_id: string | null;
  worker_id: string | null;
  source_instance_id: string | null;
  measurement_epoch: string | null;
  status: QuotaSession["status"];
  last_sequence: number;
};
type GrantRow = {
  grant_id: string;
  session_id: string;
  sequence: number;
  requested_bytes: number;
  granted_bytes: number;
  status: ByteGrant["status"];
  reported_bytes: number | null;
  report_id: string | null;
  bytes_up: number | null;
  bytes_down: number | null;
  issued_at_ms: number | null;
  expires_at_ms: number | null;
  reporting_cutoff_at_ms: number | null;
};
type ReportRow = {
  report_id: string;
  grant_id: string;
  reported_bytes: number;
  bytes_up: number | null;
  bytes_down: number | null;
  observed_at_ms: number | null;
  settled_at_ms: number | null;
};
type OutboxRow = {
  event_id: number;
  event_type: string;
  payload_json: string;
  created_at_ms: number;
  delivered_at_ms: number | null;
};
export type QuotaOutboxDetail = {
  eventId: string;
  schemaVersion: 1 | 2;
  eventType: string;
  occurredAtMs: number;
  subscriptionId: string | null;
  sessionId: string | null;
  assignmentId: string | null;
  workerId: string | null;
  sourceInstanceId: string | null;
  measurementEpoch: string | null;
  grantId: string | null;
  reportId: string | null;
  grantSequence: number | null;
  batchSequence: number | null;
  requestedBytes: number | null;
  grantedBytes: number | null;
  settledBytes: number | null;
  bytesUp: number | null;
  bytesDown: number | null;
  issuedAtMs: number | null;
  expiresAtMs: number | null;
  reportingCutoffAtMs: number | null;
  observedAtMs: number | null;
  settledAtMs: number | null;
  grantStatus: ByteGrant["status"] | null;
  sessionStatus: QuotaSession["status"] | null;
};

export type QuotaOutboxPayload =
  | {
      schemaVersion: 0 | 1;
      revision: number;
      limitBytes: number;
      consumedBytes: number;
      reservedBytes: number;
      status: QuotaLedgerState["status"];
    }
  | {
      schemaVersion: 2;
      revision: number;
      limitBytes: number;
      consumedBytes: number;
      reservedBytes: number;
      status: QuotaLedgerState["status"];
      detail: QuotaOutboxDetail;
    };

export type QuotaOutboxEvent = {
  eventId: number;
  eventType: string;
  payload: QuotaOutboxPayload;
  createdAtMs: number;
  deliveredAtMs: number | null;
};

export type QuotaOutboxRawEvent = {
  eventId: number;
  eventType: string;
  payloadJson: string;
  createdAtMs: number;
  deliveredAtMs: number | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Decodes legacy unversioned outbox snapshots as schema version 0.
 * Newly written events use version 2. Invalid or unknown payloads fail closed.
 */
export function parseQuotaOutboxPayload(payloadJson: string): QuotaOutboxPayload {
  let value: unknown;
  try {
    value = JSON.parse(payloadJson) as unknown;
  } catch {
    throw new Error("quota_outbox_payload_invalid");
  }

  if (!isRecord(value)) throw new Error("quota_outbox_payload_invalid");
  const schemaVersion = value.schemaVersion === undefined ? 0 : value.schemaVersion;
  if (schemaVersion !== 0 && schemaVersion !== 1 && schemaVersion !== 2) {
    throw new Error("quota_outbox_payload_invalid");
  }

  const { revision, limitBytes, consumedBytes, reservedBytes, status } = value;
  if (!Number.isSafeInteger(revision) || (revision as number) < 1 ||
      !Number.isSafeInteger(limitBytes) || (limitBytes as number) <= 0 ||
      !Number.isSafeInteger(consumedBytes) || (consumedBytes as number) < 0 ||
      !Number.isSafeInteger(reservedBytes) || (reservedBytes as number) < 0 ||
      !Number.isSafeInteger((consumedBytes as number) + (reservedBytes as number)) ||
      (consumedBytes as number) + (reservedBytes as number) > (limitBytes as number) ||
      (status !== "active" && status !== "revoked")) {
    throw new Error("quota_outbox_payload_invalid");
  }

  const snapshot = {
    revision: revision as number,
    limitBytes: limitBytes as number,
    consumedBytes: consumedBytes as number,
    reservedBytes: reservedBytes as number,
    status: status as QuotaLedgerState["status"]
  };
  if (schemaVersion !== 2) {
    return { schemaVersion, ...snapshot } as QuotaOutboxPayload;
  }

  const detail = value.detail;
  if (!isRecord(detail) ||
      typeof detail.eventId !== "string" || detail.eventId.length > 512 ||
      (detail.schemaVersion !== 1 && detail.schemaVersion !== 2) ||
      typeof detail.eventType !== "string" || detail.eventType.length < 1 || detail.eventType.length > 128 ||
      !Number.isSafeInteger(detail.occurredAtMs) || (detail.occurredAtMs as number) < 0) {
    throw new Error("quota_outbox_payload_invalid");
  }
  const legacyIdentity = detail.eventId.endsWith(`:quota-ledger:${revision as number}`) &&
    detail.eventId.length > `:quota-ledger:${revision as number}`.length;
  const entityIdentity = detail.eventId.match(/:quota-ledger:(\d+):(grant|session|ledger):([^:]+)$/);
  if (!legacyIdentity && (!entityIdentity || Number(entityIdentity[1]) !== revision)) {
    throw new Error("quota_outbox_payload_invalid");
  }
  const nullableStrings = ["subscriptionId", "sessionId", "assignmentId", "workerId",
    "sourceInstanceId", "measurementEpoch", "grantId", "reportId"] as const;
  for (const key of nullableStrings) {
    if (detail[key] !== null && (typeof detail[key] !== "string" ||
        (detail[key] as string).length < 1 || (detail[key] as string).length > 128)) {
      throw new Error("quota_outbox_payload_invalid");
    }
  }
  if (entityIdentity) {
    let decodedEntityId: string;
    try {
      decodedEntityId = decodeURIComponent(entityIdentity[3]);
    } catch {
      throw new Error("quota_outbox_payload_invalid");
    }
    const entityType = entityIdentity[2];
    const expectedType = detail.eventType === "session.admitted" || detail.eventType.startsWith("grant.")
      ? "grant"
      : detail.eventType.startsWith("session.") ? "session" : "ledger";
    const expectedId = expectedType === "grant" ? detail.grantId
      : expectedType === "session" ? detail.sessionId
      : (detail.subscriptionId ?? "legacy");
    if (entityType !== expectedType || typeof expectedId !== "string" || decodedEntityId !== expectedId) {
      throw new Error("quota_outbox_payload_invalid");
    }
  }
  const nullableNumbers = ["grantSequence", "batchSequence", "requestedBytes",
    "grantedBytes", "settledBytes", "bytesUp", "bytesDown", "issuedAtMs", "expiresAtMs",
    "reportingCutoffAtMs", "observedAtMs", "settledAtMs"] as const;
  for (const key of nullableNumbers) {
    if (detail[key] != null && (!Number.isSafeInteger(detail[key]) || (detail[key] as number) < 0)) {
      throw new Error("quota_outbox_payload_invalid");
    }
  }
  const leaseTimes = [detail.issuedAtMs ?? null, detail.expiresAtMs ?? null, detail.reportingCutoffAtMs ?? null];
  const reportTimes = [detail.observedAtMs ?? null, detail.settledAtMs ?? null];
  if (!(leaseTimes.every(value => value === null) ||
        (leaseTimes.every(value => typeof value === "number") &&
         (detail.expiresAtMs as number) > (detail.issuedAtMs as number) &&
         (detail.reportingCutoffAtMs as number) === (detail.expiresAtMs as number) + 600_000)) ||
      !(reportTimes.every(value => value === null) ||
        (reportTimes.every(value => typeof value === "number") &&
         (detail.observedAtMs as number) <= (detail.settledAtMs as number))) ||
      (detail.observedAtMs != null &&
        (detail.issuedAtMs == null || detail.expiresAtMs == null ||
         (detail.observedAtMs as number) < (detail.issuedAtMs as number) ||
         (detail.observedAtMs as number) > (detail.expiresAtMs as number) ||
         (detail.settledAtMs as number) > (detail.reportingCutoffAtMs as number))) ||
      (detail.schemaVersion === 2 && detail.grantId !== null && !leaseTimes.every(value => typeof value === "number")) ||
      (detail.schemaVersion === 2 && detail.reportId !== null &&
        (detail.grantId === null || !reportTimes.every(value => typeof value === "number"))) ||
      (detail.schemaVersion === 2 && detail.grantId === null && leaseTimes.some(value => value !== null)) ||
      (detail.schemaVersion === 2 && detail.reportId === null && reportTimes.some(value => value !== null)) ||
      (detail.grantSequence === null) !== (detail.batchSequence === null) ||
      (detail.grantSequence !== null &&
        detail.batchSequence !== (detail.grantSequence as number) - 1) ||
      ((detail.bytesUp === null) !== (detail.bytesDown === null)) ||
      (detail.bytesUp !== null &&
        detail.settledBytes !== (detail.bytesUp as number) + (detail.bytesDown as number)) ||
      ![null, "open", "uncertain", "settled"].includes(detail.grantStatus as string | null) ||
      ![null, "active", "uncertain", "closed", "revoked"].includes(detail.sessionStatus as string | null)) {
    throw new Error("quota_outbox_payload_invalid");
  }

  const normalizedDetail = {
    ...detail,
    issuedAtMs: detail.issuedAtMs ?? null,
    expiresAtMs: detail.expiresAtMs ?? null,
    reportingCutoffAtMs: detail.reportingCutoffAtMs ?? null,
    observedAtMs: detail.observedAtMs ?? null,
    settledAtMs: detail.settledAtMs ?? null
  };
  return { schemaVersion: 2, ...snapshot, detail: normalizedDetail as unknown as QuotaOutboxDetail };
}


export function isQuotaLedgerSnapshot(value: unknown): value is QuotaLedgerState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<QuotaLedgerState>;
  if ((state.subscriptionId !== null && state.subscriptionId !== undefined &&
       (typeof state.subscriptionId !== "string" || !state.subscriptionId || state.subscriptionId.length > 128)) ||
      !Number.isSafeInteger(state.limitBytes) || (state.limitBytes ?? 0) <= 0 ||
      !Number.isSafeInteger(state.consumedBytes) || (state.consumedBytes ?? -1) < 0 ||
      !Number.isSafeInteger(state.reservedBytes) || (state.reservedBytes ?? -1) < 0 ||
      !Number.isSafeInteger(state.expiresAtMs) || (state.expiresAtMs ?? 0) <= 0 ||
      (state.status !== "active" && state.status !== "revoked") ||
      !state.sessions || typeof state.sessions !== "object" ||
      !state.grants || typeof state.grants !== "object" ||
      !state.reports || typeof state.reports !== "object") return false;

  for (const [key, session] of Object.entries(state.sessions)) {
    const identity = [session?.assignmentId, session?.workerId,
      session?.sourceInstanceId, session?.measurementEpoch];
    const identityIsLegacy = identity.every(value => value === null || value === undefined);
    const identityIsComplete = identity.every(value =>
      typeof value === "string" && value.length > 0 && value.length <= 128
    );
    if (!session || session.sessionId !== key || !key || key.length > 128 ||
        (!identityIsLegacy && !identityIsComplete) ||
        !Number.isSafeInteger(session.lastSequence) || session.lastSequence < 0 ||
        !["active", "uncertain", "closed", "revoked"].includes(session.status)) return false;
  }

  const grantSequences = new Set<string>();
  for (const [key, grant] of Object.entries(state.grants)) {
    if (!grant || grant.grantId !== key || !key || key.length > 128 ||
        !state.sessions[grant.sessionId] ||
        !Number.isSafeInteger(grant.sequence) || grant.sequence < 1 ||
        !Number.isSafeInteger(grant.requestedBytes) || grant.requestedBytes <= 0 ||
        !Number.isSafeInteger(grant.grantedBytes) || grant.grantedBytes <= 0 ||
        !((grant.issuedAtMs == null && grant.expiresAtMs == null && grant.reportingCutoffAtMs == null) ||
          (Number.isSafeInteger(grant.issuedAtMs) && Number.isSafeInteger(grant.expiresAtMs) &&
           Number.isSafeInteger(grant.reportingCutoffAtMs) && (grant.issuedAtMs as number) >= 0 &&
           (grant.expiresAtMs as number) > (grant.issuedAtMs as number) &&
           (grant.reportingCutoffAtMs as number) === (grant.expiresAtMs as number) + 600_000)) ||
        grant.grantedBytes > grant.requestedBytes ||
        !["open", "uncertain", "settled"].includes(grant.status) ||
        (grant.reportedBytes !== null &&
          (!Number.isSafeInteger(grant.reportedBytes) || grant.reportedBytes < 0)) ||
        (grant.bytesUp != null && (!Number.isSafeInteger(grant.bytesUp) || grant.bytesUp < 0)) ||
        (grant.bytesDown != null && (!Number.isSafeInteger(grant.bytesDown) || grant.bytesDown < 0)) ||
        ((grant.bytesUp === null) !== (grant.bytesDown === null)) ||
        (grant.bytesUp != null && grant.reportedBytes !== (grant.bytesUp as number) + (grant.bytesDown as number)) ||
        (grant.reportId !== null &&
          (typeof grant.reportId !== "string" || grant.reportId.length < 1 || grant.reportId.length > 128)) ||
        state.sessions[grant.sessionId].lastSequence < grant.sequence) return false;

    const sequenceKey = `${grant.sessionId}:${grant.sequence}`;
    if (grantSequences.has(sequenceKey)) return false;
    grantSequences.add(sequenceKey);

    if (grant.status === "settled") {
      if (grant.reportedBytes === null || grant.reportId === null) return false;
      const report = state.reports[grant.reportId];
      if (!report || report.grantId !== key || report.reportedBytes !== grant.reportedBytes) return false;
    } else if (grant.reportedBytes !== null || grant.reportId !== null) {
      return false;
    }
  }

  for (const [key, report] of Object.entries(state.reports)) {
    if (!report || report.reportId !== key || !key || key.length > 128 ||
        !Number.isSafeInteger(report.reportedBytes) || report.reportedBytes < 0 ||
        !((report.observedAtMs == null && report.settledAtMs == null) ||
          (Number.isSafeInteger(report.observedAtMs) && Number.isSafeInteger(report.settledAtMs) &&
           (report.observedAtMs as number) >= 0 && (report.settledAtMs as number) >= (report.observedAtMs as number))) ||
        (report.bytesUp != null && (!Number.isSafeInteger(report.bytesUp) || report.bytesUp < 0)) ||
        (report.bytesDown != null && (!Number.isSafeInteger(report.bytesDown) || report.bytesDown < 0)) ||
        ((report.bytesUp === null) !== (report.bytesDown === null)) ||
        (report.bytesUp != null && report.reportedBytes !== (report.bytesUp as number) + (report.bytesDown as number))) return false;
    const grant = state.grants[report.grantId];
    if (!grant || grant.status !== "settled" ||
        grant.reportId !== key || grant.reportedBytes !== report.reportedBytes) return false;
  }

  return quotaLedgerInvariantHolds(state as QuotaLedgerState);
}

export class QuotaLedgerDO extends DurableObject<QuotaLedgerEnv> {
  constructor(ctx: DurableObjectState, env: QuotaLedgerEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = this.ctx.storage.sql;
      sql.exec(`
        CREATE TABLE IF NOT EXISTS quota_ledger (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          limit_bytes INTEGER NOT NULL CHECK (limit_bytes > 0),
          consumed_bytes INTEGER NOT NULL CHECK (consumed_bytes >= 0),
          reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= 0),
          expires_at_ms INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
          revision INTEGER NOT NULL CHECK (revision > 0),
          CHECK (consumed_bytes + reserved_bytes <= limit_bytes)
        )
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS quota_sessions (
          session_id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (status IN ('active', 'uncertain', 'closed', 'revoked')),
          last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0)
        )
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS quota_byte_grants (
          grant_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          sequence INTEGER NOT NULL CHECK (sequence > 0),
          requested_bytes INTEGER NOT NULL CHECK (requested_bytes > 0),
          granted_bytes INTEGER NOT NULL CHECK (granted_bytes > 0),
          status TEXT NOT NULL CHECK (status IN ('open', 'uncertain', 'settled')),
          reported_bytes INTEGER,
          report_id TEXT,
          UNIQUE (session_id, sequence)
        )
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS quota_usage_reports (
          report_id TEXT PRIMARY KEY,
          grant_id TEXT NOT NULL UNIQUE,
          reported_bytes INTEGER NOT NULL CHECK (reported_bytes >= 0)
        )
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS quota_outbox (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          delivered_at_ms INTEGER
        )
      `);
      this.ensureColumn("quota_ledger", "subscription_id", "TEXT");
      this.ensureColumn("quota_sessions", "assignment_id", "TEXT");
      this.ensureColumn("quota_sessions", "worker_id", "TEXT");
      this.ensureColumn("quota_sessions", "source_instance_id", "TEXT");
      this.ensureColumn("quota_sessions", "measurement_epoch", "TEXT");
      this.ensureColumn("quota_byte_grants", "bytes_up", "INTEGER");
      this.ensureColumn("quota_byte_grants", "bytes_down", "INTEGER");
      this.ensureColumn("quota_usage_reports", "bytes_up", "INTEGER");
      this.ensureColumn("quota_usage_reports", "bytes_down", "INTEGER");
      this.ensureColumn("quota_byte_grants", "issued_at_ms", "INTEGER");
      this.ensureColumn("quota_byte_grants", "expires_at_ms", "INTEGER");
      this.ensureColumn("quota_byte_grants", "reporting_cutoff_at_ms", "INTEGER");
      this.ensureColumn("quota_usage_reports", "observed_at_ms", "INTEGER");
      this.ensureColumn("quota_usage_reports", "settled_at_ms", "INTEGER");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_quota_grants_session_status ON quota_byte_grants(session_id, status)");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_quota_outbox_pending ON quota_outbox(delivered_at_ms, event_id)");
      this.migrateLegacySnapshot();
    });
  }

  async createLedger(subscriptionId: string, limitBytes: number, expiresAtMs: number): Promise<QuotaLedgerState> {
    return this.ctx.storage.transactionSync(() => {
      if (this.readState()) throw new Error("quota_ledger_already_initialized");
      const state = createQuotaLedger(subscriptionId, limitBytes, expiresAtMs);
      this.writeState(state, "ledger.created");
      return state;
    });
  }

  async getState(): Promise<QuotaLedgerState | null> {
    return this.readState();
  }

  async admitSession(input: {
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
  }): Promise<QuotaResult<QuotaAdmission>> {
    return this.transition("session.admitted", state => admitQuotaSession(state, input));
  }

  async openSession(input: {
    sessionId: string;
    assignmentId: string;
    workerId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
    nowMs: number;
  }): Promise<QuotaResult<QuotaSession>> {
    return this.transition("session.opened", state => openQuotaSession(state, input));
  }

  async issueGrant(input: {
    sessionId: string;
    grantId: string;
    sequence: number;
    requestedBytes: number;
    nowMs: number;
    issuedAtMs: number;
    expiresAtMs: number;
    reportingCutoffAtMs: number;
  }): Promise<QuotaResult<ByteGrant>> {
    return this.transition("grant.issued", state => issueByteGrant(state, input));
  }

  async markGrantUncertain(grantId: string): Promise<QuotaResult<ByteGrant>> {
    return this.transition("grant.uncertain", state => markByteGrantUncertain(state, grantId));
  }

  async settleGrant(input: {
    grantId: string;
    reportId: string;
    bytesUp: number;
    bytesDown: number;
    observedAtMs: number;
  }): Promise<QuotaResult<ByteGrant>> {
    return this.transition("grant.settled", state => {
      // Replays reuse the immutable settlement time from the first committed report.
      // A retry must not become a different payload merely because the clock advanced.
      const priorReport = state.reports[input.reportId];
      return settleByteGrant(state, {
        ...input,
        settledAtMs: priorReport?.settledAtMs ?? Date.now()
      });
    });
  }

  async closeSession(sessionId: string): Promise<QuotaResult<QuotaSession>> {
    return this.transition("session.closed", state => closeQuotaSession(state, sessionId));
  }

  async revoke(): Promise<QuotaLedgerState> {
    return this.ctx.storage.transactionSync(() => {
      const current = this.requireState();
      if (current.status === "revoked") return current;
      const next = revokeQuotaSubscription(current);
      this.writeState(next, "ledger.revoked", current);
      return next;
    });
  }

  async getPendingOutboxRaw(limit = 100): Promise<QuotaOutboxRawEvent[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error("invalid_outbox_limit");
    }
    return this.ctx.storage.sql.exec<OutboxRow>(
      `SELECT event_id, event_type, payload_json, created_at_ms, delivered_at_ms
         FROM quota_outbox
        WHERE delivered_at_ms IS NULL
        ORDER BY event_id
        LIMIT ?`,
      limit
    ).toArray().map(row => ({
      eventId: row.event_id,
      eventType: row.event_type,
      payloadJson: row.payload_json,
      createdAtMs: row.created_at_ms,
      deliveredAtMs: row.delivered_at_ms
    }));
  }

  async getPendingOutbox(limit = 100): Promise<QuotaOutboxEvent[]> {
    return (await this.getPendingOutboxRaw(limit)).map(row => this.toOutboxEvent({
      event_id: row.eventId,
      event_type: row.eventType,
      payload_json: row.payloadJson,
      created_at_ms: row.createdAtMs,
      delivered_at_ms: row.deliveredAtMs
    }));
  }

  /**
   * Acknowledge only after the downstream durable transaction has committed.
   * If the consumer crashes before this call, the event remains pending and is
   * replayed (at-least-once); downstream consumers must deduplicate by the numeric outbox row eventId.
   */
  async markOutboxDelivered(eventId: number, deliveredAtMs: number): Promise<boolean> {
    if (!Number.isSafeInteger(eventId) || eventId < 1 ||
        !Number.isSafeInteger(deliveredAtMs) || deliveredAtMs < 0) {
      throw new Error("invalid_outbox_delivery");
    }
    return this.ctx.storage.transactionSync(() => {
      const row = this.ctx.storage.sql.exec<{ delivered_at_ms: number | null }>(
        "SELECT delivered_at_ms FROM quota_outbox WHERE event_id = ?",
        eventId
      ).toArray()[0];
      if (!row || row.delivered_at_ms !== null) return false;
      this.ctx.storage.sql.exec(
        "UPDATE quota_outbox SET delivered_at_ms = ? WHERE event_id = ? AND delivered_at_ms IS NULL",
        deliveredAtMs,
        eventId
      );
      return true;
    });
  }

  private transition<T>(
    eventType: string,
    operation: (state: QuotaLedgerState) => QuotaResult<T>
  ): QuotaResult<T> {
    return this.ctx.storage.transactionSync(() => {
      const current = this.requireState();
      const result = operation(current);
      if (result.ok && result.state !== current) this.writeState(result.state, eventType, current);
      return result;
    });
  }

  private requireState(): QuotaLedgerState {
    const state = this.readState();
    if (!state) throw new Error("quota_ledger_not_initialized");
    return state;
  }

  private readState(): QuotaLedgerState | null {
    const ledger = this.ctx.storage.sql.exec<LedgerRow>(
      `SELECT subscription_id, limit_bytes, consumed_bytes, reserved_bytes, expires_at_ms, status
         FROM quota_ledger WHERE singleton_id = 1`
    ).toArray()[0];
    if (!ledger) return null;

    const sessions: Record<string, QuotaSession> = {};
    for (const row of this.ctx.storage.sql.exec<SessionRow>(
      "SELECT session_id, assignment_id, worker_id, source_instance_id, measurement_epoch, status, last_sequence FROM quota_sessions"
    ).toArray()) {
      sessions[row.session_id] = {
        sessionId: row.session_id,
        assignmentId: row.assignment_id,
        workerId: row.worker_id,
        sourceInstanceId: row.source_instance_id,
        measurementEpoch: row.measurement_epoch,
        status: row.status,
        lastSequence: row.last_sequence
      };
    }

    const grants: Record<string, ByteGrant> = {};
    for (const row of this.ctx.storage.sql.exec<GrantRow>(
      `SELECT grant_id, session_id, sequence, requested_bytes, granted_bytes,
              status, reported_bytes, report_id, bytes_up, bytes_down,
              issued_at_ms, expires_at_ms, reporting_cutoff_at_ms
         FROM quota_byte_grants`
    ).toArray()) {
      grants[row.grant_id] = {
        grantId: row.grant_id,
        sessionId: row.session_id,
        sequence: row.sequence,
        requestedBytes: row.requested_bytes,
        grantedBytes: row.granted_bytes,
        status: row.status,
        reportedBytes: row.reported_bytes,
        bytesUp: row.bytes_up,
        bytesDown: row.bytes_down,
        reportId: row.report_id,
        issuedAtMs: row.issued_at_ms,
        expiresAtMs: row.expires_at_ms,
        reportingCutoffAtMs: row.reporting_cutoff_at_ms
      };
    }

    const reports: Record<string, QuotaReport> = {};
    for (const row of this.ctx.storage.sql.exec<ReportRow>(
      "SELECT report_id, grant_id, reported_bytes, bytes_up, bytes_down, observed_at_ms, settled_at_ms FROM quota_usage_reports"
    ).toArray()) {
      reports[row.report_id] = {
        reportId: row.report_id,
        grantId: row.grant_id,
        reportedBytes: row.reported_bytes,
        bytesUp: row.bytes_up,
        bytesDown: row.bytes_down,
        observedAtMs: row.observed_at_ms,
        settledAtMs: row.settled_at_ms
      };
    }

    const state: QuotaLedgerState = {
      subscriptionId: ledger.subscription_id,
      limitBytes: ledger.limit_bytes,
      consumedBytes: ledger.consumed_bytes,
      reservedBytes: ledger.reserved_bytes,
      expiresAtMs: ledger.expires_at_ms,
      status: ledger.status,
      sessions,
      grants,
      reports
    };
    if (!isQuotaLedgerSnapshot(state)) {
      throw new Error("quota_ledger_storage_state_invalid");
    }
    return state;
  }

  private writeState(
    state: QuotaLedgerState,
    eventType: string,
    previousState?: QuotaLedgerState
  ): void {
    if (!quotaLedgerInvariantHolds(state) ||
        !Number.isSafeInteger(state.expiresAtMs) || state.expiresAtMs <= 0) {
      throw new Error("quota_ledger_state_invalid");
    }

    const sql = this.ctx.storage.sql;
    const previousRevision = sql.exec<{ revision: number }>(
      "SELECT revision FROM quota_ledger WHERE singleton_id = 1"
    ).toArray()[0]?.revision ?? 0;
    const revision = previousRevision + 1;

    sql.exec(
      `INSERT INTO quota_ledger
         (singleton_id, subscription_id, limit_bytes, consumed_bytes, reserved_bytes, expires_at_ms, status, revision)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(singleton_id) DO UPDATE SET
         subscription_id = excluded.subscription_id,
         limit_bytes = excluded.limit_bytes,
         consumed_bytes = excluded.consumed_bytes,
         reserved_bytes = excluded.reserved_bytes,
         expires_at_ms = excluded.expires_at_ms,
         status = excluded.status,
         revision = excluded.revision`,
      state.subscriptionId,
      state.limitBytes,
      state.consumedBytes,
      state.reservedBytes,
      state.expiresAtMs,
      state.status,
      revision
    );

    // Entity rows are append/update-only. Existing sessions, grants and
    // reports are never wholesale deleted and reinserted on each transition.
    for (const session of Object.values(state.sessions)) {
      const prior = previousState?.sessions[session.sessionId];
      if (prior && prior.status === session.status &&
          prior.lastSequence === session.lastSequence &&
          prior.assignmentId === session.assignmentId &&
          prior.workerId === session.workerId &&
          prior.sourceInstanceId === session.sourceInstanceId &&
          prior.measurementEpoch === session.measurementEpoch) continue;
      sql.exec(
        `INSERT INTO quota_sessions
           (session_id, assignment_id, worker_id, source_instance_id, measurement_epoch, status, last_sequence)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           assignment_id = excluded.assignment_id,
           worker_id = excluded.worker_id,
           source_instance_id = excluded.source_instance_id,
           measurement_epoch = excluded.measurement_epoch,
           status = excluded.status,
           last_sequence = excluded.last_sequence`,
        session.sessionId,
        session.assignmentId,
        session.workerId,
        session.sourceInstanceId,
        session.measurementEpoch,
        session.status,
        session.lastSequence
      );
    }

    for (const grant of Object.values(state.grants)) {
      const prior = previousState?.grants[grant.grantId];
      if (prior &&
          prior.sessionId === grant.sessionId &&
          prior.sequence === grant.sequence &&
          prior.requestedBytes === grant.requestedBytes &&
          prior.grantedBytes === grant.grantedBytes &&
          prior.status === grant.status &&
          prior.reportedBytes === grant.reportedBytes &&
          prior.bytesUp === grant.bytesUp &&
          prior.bytesDown === grant.bytesDown &&
          prior.reportId === grant.reportId &&
          prior.issuedAtMs === grant.issuedAtMs &&
          prior.expiresAtMs === grant.expiresAtMs &&
          prior.reportingCutoffAtMs === grant.reportingCutoffAtMs) continue;
      sql.exec(
        `INSERT INTO quota_byte_grants
           (grant_id, session_id, sequence, requested_bytes, granted_bytes, status, reported_bytes, report_id, bytes_up, bytes_down, issued_at_ms, expires_at_ms, reporting_cutoff_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(grant_id) DO UPDATE SET
           session_id = excluded.session_id,
           sequence = excluded.sequence,
           requested_bytes = excluded.requested_bytes,
           granted_bytes = excluded.granted_bytes,
           status = excluded.status,
           reported_bytes = excluded.reported_bytes,
           report_id = excluded.report_id,
           bytes_up = excluded.bytes_up,
           bytes_down = excluded.bytes_down,
           issued_at_ms = excluded.issued_at_ms,
           expires_at_ms = excluded.expires_at_ms,
           reporting_cutoff_at_ms = excluded.reporting_cutoff_at_ms`,
        grant.grantId,
        grant.sessionId,
        grant.sequence,
        grant.requestedBytes,
        grant.grantedBytes,
        grant.status,
        grant.reportedBytes,
        grant.reportId,
        grant.bytesUp,
        grant.bytesDown,
        grant.issuedAtMs,
        grant.expiresAtMs,
        grant.reportingCutoffAtMs
      );
    }

    for (const report of Object.values(state.reports)) {
      if (previousState?.reports[report.reportId]) continue;
      sql.exec(
        "INSERT INTO quota_usage_reports (report_id, grant_id, reported_bytes, bytes_up, bytes_down, observed_at_ms, settled_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
        report.reportId,
        report.grantId,
        report.reportedBytes,
        report.bytesUp,
        report.bytesDown,
        report.observedAtMs,
        report.settledAtMs
      );
    }

    const occurredAtMs = Date.now();
    const changedSessions = Object.values(state.sessions).filter(item =>
      !previousState?.sessions[item.sessionId] ||
      JSON.stringify(previousState.sessions[item.sessionId]) !== JSON.stringify(item)
    );
    const changedGrants = Object.values(state.grants).filter(item =>
      !previousState?.grants[item.grantId] ||
      JSON.stringify(previousState.grants[item.grantId]) !== JSON.stringify(item)
    );

    type PendingEvent = {
      eventType: string;
      entityType: "grant" | "session" | "ledger";
      entityId: string;
      grant: ByteGrant | null;
      session: QuotaSession | null;
    };
    const pendingEvents: PendingEvent[] = [];
    const appendGrantUncertaintyEvents = () => {
      for (const grant of changedGrants) {
        const previous = previousState?.grants[grant.grantId];
        if (previous && previous.status !== "uncertain" && previous.status !== "settled" && grant.status === "uncertain") {
          pendingEvents.push({
            eventType: "grant.uncertain",
            entityType: "grant",
            entityId: grant.grantId,
            grant,
            session: state.sessions[grant.sessionId] ?? null
          });
        }
      }
    };

    if (eventType === "session.closed") {
      appendGrantUncertaintyEvents();
      const session = changedSessions[0] ?? null;
      if (!session) throw new Error("quota_session_close_event_missing");
      pendingEvents.push({
        eventType: "session.closed",
        entityType: "session",
        entityId: session.sessionId,
        grant: null,
        session
      });
    } else if (eventType === "ledger.revoked") {
      appendGrantUncertaintyEvents();
      pendingEvents.push({
        eventType: "ledger.revoked",
        entityType: "ledger",
        entityId: state.subscriptionId ?? "legacy",
        grant: null,
        session: null
      });
    } else {
      const changedGrant = changedGrants[0] ?? null;
      const changedSession = changedSessions[0] ?? null;
      const eventSession = changedSession ??
        (changedGrant ? state.sessions[changedGrant.sessionId] ?? null : null);
      const entityType = eventType === "session.admitted" || eventType.startsWith("grant.")
        ? "grant"
        : eventType.startsWith("session.") ? "session" : "ledger";
      const entityId = entityType === "grant" ? changedGrant?.grantId
        : entityType === "session" ? changedSession?.sessionId
        : state.subscriptionId ?? "legacy";
      if (!entityId) throw new Error("quota_outbox_event_entity_missing");
      pendingEvents.push({
        eventType,
        entityType,
        entityId,
        grant: changedGrant,
        session: eventSession
      });
    }

    for (const pending of pendingEvents) {
      const grant = pending.grant;
      const session = pending.session;
      const report = grant?.reportId ? state.reports[grant.reportId] ?? null : null;
      const detailSchemaVersion: 1 | 2 =
        grant && grant.issuedAtMs == null ? 1 : 2;
      const detail: QuotaOutboxDetail = {
        eventId: `${this.ctx.id.toString()}:quota-ledger:${revision}:${pending.entityType}:${encodeURIComponent(pending.entityId)}`,
        schemaVersion: detailSchemaVersion,
        eventType: pending.eventType,
        occurredAtMs,
        subscriptionId: state.subscriptionId,
        sessionId: grant?.sessionId ?? session?.sessionId ?? null,
        assignmentId: session?.assignmentId ?? null,
        workerId: session?.workerId ?? null,
        sourceInstanceId: session?.sourceInstanceId ?? null,
        measurementEpoch: session?.measurementEpoch ?? null,
        grantId: grant?.grantId ?? null,
        reportId: grant?.reportId ?? null,
        grantSequence: grant?.sequence ?? null,
        // Versioned MVP mapping: exactly one D1 usage batch per grant.
        batchSequence: grant ? grant.sequence - 1 : null,
        requestedBytes: grant?.requestedBytes ?? null,
        grantedBytes: grant?.grantedBytes ?? null,
        settledBytes: report?.reportedBytes ?? null,
        bytesUp: report?.bytesUp ?? null,
        bytesDown: report?.bytesDown ?? null,
        issuedAtMs: grant?.issuedAtMs ?? null,
        expiresAtMs: grant?.expiresAtMs ?? null,
        reportingCutoffAtMs: grant?.reportingCutoffAtMs ?? null,
        observedAtMs: report?.observedAtMs ?? null,
        settledAtMs: report?.settledAtMs ?? null,
        grantStatus: grant?.status ?? null,
        sessionStatus: session?.status ?? null
      };
      sql.exec(
        "INSERT INTO quota_outbox (event_type, payload_json, created_at_ms) VALUES (?, ?, ?)",
        pending.eventType,
        JSON.stringify({
          schemaVersion: 2,
          revision,
          limitBytes: state.limitBytes,
          consumedBytes: state.consumedBytes,
          reservedBytes: state.reservedBytes,
          status: state.status,
          detail
        }),
        occurredAtMs
      );
    }
  }

  private toOutboxEvent(row: OutboxRow): QuotaOutboxEvent {
    if (!Number.isSafeInteger(row.event_id) || row.event_id < 1 ||
        typeof row.event_type !== "string" || row.event_type.length < 1 || row.event_type.length > 128 ||
        !Number.isSafeInteger(row.created_at_ms) || row.created_at_ms < 0 ||
        (row.delivered_at_ms !== null &&
          (!Number.isSafeInteger(row.delivered_at_ms) || row.delivered_at_ms < 0))) {
      throw new Error("quota_outbox_event_invalid");
    }
    const payload = parseQuotaOutboxPayload(row.payload_json);
    if (payload.schemaVersion === 2 &&
        !payload.detail.eventId.startsWith(`${this.ctx.id.toString()}:quota-ledger:`)) {
      throw new Error("quota_outbox_event_identity_mismatch");
    }
    if (payload.schemaVersion === 2 && payload.detail.eventType !== row.event_type) {
      throw new Error("quota_outbox_event_type_mismatch");
    }
    return {
      eventId: row.event_id,
      eventType: row.event_type,
      payload,
      createdAtMs: row.created_at_ms,
      deliveredAtMs: row.delivered_at_ms
    };
  }

  private ensureColumn(table: string, column: string, type: string): void {
    const columns = this.ctx.storage.sql.exec<{ name: string }>(
      `PRAGMA table_info(${table})`
    ).toArray();
    if (!columns.some(item => item.name === column)) {
      this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  private migrateLegacySnapshot(): void {
    const exists = this.ctx.storage.sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quota_ledger_state'"
    ).toArray().length > 0;
    if (!exists) return;

    const legacy = this.ctx.storage.sql.exec<{ state_json: string }>(
      "SELECT state_json FROM quota_ledger_state WHERE singleton_id = 1"
    ).toArray()[0];
    if (!legacy) throw new Error("quota_legacy_snapshot_missing");

    let snapshot: unknown;
    try {
      snapshot = JSON.parse(legacy.state_json) as unknown;
    } catch {
      throw new Error("quota_legacy_snapshot_invalid_json");
    }
    if (!isQuotaLedgerSnapshot(snapshot)) {
      throw new Error("quota_legacy_snapshot_invalid");
    }
    const legacyState = snapshot as QuotaLedgerState;
    const normalized: QuotaLedgerState = {
      ...legacyState,
      subscriptionId: legacyState.subscriptionId ?? null,
      sessions: Object.fromEntries(Object.entries(legacyState.sessions).map(([key, session]) => [key, {
        ...session,
        assignmentId: session.assignmentId ?? null,
        workerId: session.workerId ?? null,
        sourceInstanceId: session.sourceInstanceId ?? null,
        measurementEpoch: session.measurementEpoch ?? null
      }])),
      grants: Object.fromEntries(Object.entries(legacyState.grants).map(([key, grant]) => [key, {
        ...grant, bytesUp: grant.bytesUp ?? null, bytesDown: grant.bytesDown ?? null,
        issuedAtMs: grant.issuedAtMs ?? null, expiresAtMs: grant.expiresAtMs ?? null,
        reportingCutoffAtMs: grant.reportingCutoffAtMs ?? null
      }])),
      reports: Object.fromEntries(Object.entries(legacyState.reports).map(([key, report]) => [key, {
        ...report, bytesUp: report.bytesUp ?? null, bytesDown: report.bytesDown ?? null,
        observedAtMs: report.observedAtMs ?? null, settledAtMs: report.settledAtMs ?? null
      }]))
    };

    this.ctx.storage.transactionSync(() => {
      // Never discard the only legacy copy when normalized rows already exist.
      // A conflict must be investigated and reconciled explicitly.
      if (this.readState()) throw new Error("quota_legacy_snapshot_conflict");
      this.writeState(normalized, "ledger.migrated_from_snapshot");
      this.ctx.storage.sql.exec("DROP TABLE quota_ledger_state");
    });
  }
}
