import { DurableObject } from "cloudflare:workers";
import {
  abortPendingConnection,
  activateConnection,
  beginConnectionClose,
  confirmConnectionClose,
  connectionCoordinatorInvariantHolds,
  createConnectionCoordinator,
  markConnectionUncertain,
  occupiedConnectionCount,
  reserveConnection,
  renewConnection,
  revokeConnection,
  type ConnectionCommandIdentity,
  type ConnectionCommandType,
  type ConnectionCoordinatorState,
  type ConnectionRecord,
  type ConnectionResult
} from "./connection-coordinator-model";

interface ConnectionCoordinatorEnv {}

type ConnectionRow = {
  connection_id: string;
  worker_id: string;
  assignment_id: string;
  subscription_id: string;
  quota_session_id: string;
  source_instance_id: string;
  measurement_epoch: string;
  state: ConnectionRecord["state"];
  created_at_ms: number;
  pending_expires_at_ms: number;
  lease_expires_at_ms: number | null;
  last_renewed_at_ms: number | null;
  fencing_token: number;
  close_evidence_id: string | null;
  closed_at_ms: number | null;
  abort_evidence_id: string | null;
  aborted_at_ms: number | null;
};

type CommandRow = {
  command_id: string;
  command_type: string;
  payload_hash: string;
  connection_id: string;
  result_record_json: string;
};

type PublicResult<T> =
  | { ok: true; value: T; replayed: boolean }
  | { ok: false; code: string };

type ReserveInput = Omit<Parameters<typeof reserveConnection>[1], "workerId">;
type AbortPendingInput = Parameters<typeof abortPendingConnection>[1];
type ActivateInput = Parameters<typeof activateConnection>[1];
type RenewInput = Parameters<typeof renewConnection>[1];
type BeginCloseInput = Parameters<typeof beginConnectionClose>[1];
type ConfirmCloseInput = Parameters<typeof confirmConnectionClose>[1];
type RevokeInput = Parameters<typeof revokeConnection>[1];
type UncertainInput = Parameters<typeof markConnectionUncertain>[1];

/**
 * One deterministic SQLite-backed coordinator per internal VIRAN Worker ID.
 * This Stage B class is not wired into customer traffic or production bindings.
 */
export class ConnectionCoordinatorDO extends DurableObject<ConnectionCoordinatorEnv> {
  private readonly workerId: string;

  constructor(ctx: DurableObjectState, env: ConnectionCoordinatorEnv) {
    super(ctx, env);
    const canonicalWorkerId = ctx.id.name;
    if (!canonicalWorkerId || canonicalWorkerId.length > 128 ||
        canonicalWorkerId.trim() !== canonicalWorkerId) {
      throw new Error("connection_coordinator_requires_canonical_worker_name");
    }
    this.workerId = canonicalWorkerId;

    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql;
      sql.exec(`
        CREATE TABLE IF NOT EXISTS coordinator_meta (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          worker_id TEXT NOT NULL
        ) STRICT
      `);
      sql.exec(`
        CREATE TABLE IF NOT EXISTS connection_records (
          connection_id TEXT PRIMARY KEY,
          worker_id TEXT NOT NULL,
          assignment_id TEXT NOT NULL,
          subscription_id TEXT NOT NULL,
          quota_session_id TEXT NOT NULL,
          source_instance_id TEXT NOT NULL,
          measurement_epoch TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN (
            'pending','active','closing','uncertain','revoked','closed','aborted'
          )),
          created_at_ms INTEGER NOT NULL,
          pending_expires_at_ms INTEGER NOT NULL,
          lease_expires_at_ms INTEGER,
          last_renewed_at_ms INTEGER,
          fencing_token INTEGER NOT NULL CHECK (fencing_token > 0),
          close_evidence_id TEXT,
          closed_at_ms INTEGER,
          abort_evidence_id TEXT,
          aborted_at_ms INTEGER
        ) STRICT
      `);
      sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_connection_records_state ON connection_records(state)"
      );
      sql.exec(`
        CREATE TABLE IF NOT EXISTS command_receipts (
          command_id TEXT PRIMARY KEY,
          command_type TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          result_record_json TEXT NOT NULL CHECK (json_valid(result_record_json)),
          created_at_ms INTEGER NOT NULL
        ) STRICT
      `);
      sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_connection_command_connection ON command_receipts(connection_id)"
      );

      const existing = sql.exec<{ worker_id: string }>(
        "SELECT worker_id FROM coordinator_meta WHERE singleton_id = 1"
      ).toArray()[0];
      if (existing && existing.worker_id !== canonicalWorkerId) {
        throw new Error("connection_coordinator_worker_identity_conflict");
      }
      if (!existing) {
        sql.exec(
          "INSERT INTO coordinator_meta (singleton_id, worker_id) VALUES (1, ?)",
          canonicalWorkerId
        );
      }
    });
  }

  async reserve(input: ReserveInput): Promise<PublicResult<ConnectionRecord>> {
    return this.apply(input, state => reserveConnection(state, {
      ...input,
      workerId: this.workerId
    }));
  }

  async abortPending(input: AbortPendingInput): Promise<PublicResult<ConnectionRecord>> {
    return this.apply(input, state => abortPendingConnection(state, input));
  }

  async activate(input: ActivateInput): Promise<PublicResult<ConnectionRecord>> {
    return this.apply(input, state => activateConnection(state, input));
  }

  async renew(input: RenewInput): Promise<PublicResult<ConnectionRecord>> {
    return this.apply(input, state => renewConnection(state, input));
  }

  async beginClose(input: BeginCloseInput): Promise<PublicResult<ConnectionRecord>> {
    return this.apply(input, state => beginConnectionClose(state, input));
  }

  async confirmClose(input: ConfirmCloseInput): Promise<PublicResult<ConnectionRecord>> {
    return this.apply(input, state => confirmConnectionClose(state, input));
  }

  async revoke(input: RevokeInput): Promise<PublicResult<ConnectionRecord>> {
    return this.apply(input, state => revokeConnection(state, input));
  }

  async markUncertain(input: UncertainInput): Promise<PublicResult<ConnectionRecord>> {
    return this.apply(input, state => markConnectionUncertain(state, input));
  }

  async getConnection(connectionId: string): Promise<ConnectionRecord | null> {
    if (typeof connectionId !== "string" || !connectionId ||
        connectionId.length > 128 || connectionId.trim() !== connectionId) {
      return null;
    }
    const state = this.readState();
    if (!connectionCoordinatorInvariantHolds(state)) {
      throw new Error("connection_coordinator_storage_invariant_failed");
    }
    const record = state.connections[connectionId];
    return record ? { ...record } : null;
  }

  async getStatus(): Promise<{
    workerId: string;
    totalConnections: number;
    occupiedConnections: number;
    connections: Array<Pick<ConnectionRecord,
      "connectionId" | "state" | "createdAtMs" | "leaseExpiresAtMs" | "fencingToken">>;
  }> {
    const state = this.readState();
    if (!connectionCoordinatorInvariantHolds(state)) {
      throw new Error("connection_coordinator_storage_invariant_failed");
    }
    const records = Object.values(state.connections);
    return {
      workerId: this.workerId,
      totalConnections: records.length,
      occupiedConnections: occupiedConnectionCount(state),
      connections: records.map(record => ({
        connectionId: record.connectionId,
        state: record.state,
        createdAtMs: record.createdAtMs,
        leaseExpiresAtMs: record.leaseExpiresAtMs,
        fencingToken: record.fencingToken
      }))
    };
  }

  private apply(
    input: ConnectionCommandIdentity,
    operation: (state: ConnectionCoordinatorState) => ConnectionResult<ConnectionRecord>
  ): PublicResult<ConnectionRecord> {
    return this.ctx.storage.transactionSync(() => {
      const state = this.readState(input?.commandId);
      if (!connectionCoordinatorInvariantHolds(state)) {
        throw new Error("connection_coordinator_storage_invariant_failed");
      }

      const result = operation(state);
      if (!result.ok) return { ok: false, code: result.code };
      if (!result.replayed) {
        if (!connectionCoordinatorInvariantHolds(result.state)) {
          throw new Error("connection_coordinator_transition_invariant_failed");
        }
        const record = result.value;
        this.writeConnection(record);
        const receipt = result.state.commands[input.commandId];
        if (!receipt) throw new Error("connection_coordinator_command_receipt_missing");
        this.ctx.storage.sql.exec(
          `INSERT INTO command_receipts
            (command_id, command_type, payload_hash, connection_id, result_record_json, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
          receipt.commandId,
          receipt.commandType,
          receipt.payloadHash,
          receipt.connectionId,
          JSON.stringify(receipt.record),
          Date.now()
        );
      }
      return { ok: true, value: result.value, replayed: result.replayed };
    });
  }

  private readState(commandId?: string): ConnectionCoordinatorState {
    const connections: Record<string, ConnectionRecord> = {};
    const rows = this.ctx.storage.sql.exec<ConnectionRow>(
      `SELECT connection_id, worker_id, assignment_id, subscription_id,
              quota_session_id, source_instance_id, measurement_epoch, state,
              created_at_ms, pending_expires_at_ms, lease_expires_at_ms,
              last_renewed_at_ms, fencing_token, close_evidence_id, closed_at_ms,
              abort_evidence_id, aborted_at_ms
         FROM connection_records`
    ).toArray();

    for (const row of rows) {
      connections[row.connection_id] = {
        connectionId: row.connection_id,
        workerId: row.worker_id,
        assignmentId: row.assignment_id,
        subscriptionId: row.subscription_id,
        quotaSessionId: row.quota_session_id,
        sourceInstanceId: row.source_instance_id,
        measurementEpoch: row.measurement_epoch,
        state: row.state,
        createdAtMs: row.created_at_ms,
        pendingExpiresAtMs: row.pending_expires_at_ms,
        leaseExpiresAtMs: row.lease_expires_at_ms,
        lastRenewedAtMs: row.last_renewed_at_ms,
        fencingToken: row.fencing_token,
        closeEvidenceId: row.close_evidence_id,
        closedAtMs: row.closed_at_ms,
        abortEvidenceId: row.abort_evidence_id,
        abortedAtMs: row.aborted_at_ms
      };
    }

    const commands: ConnectionCoordinatorState["commands"] = {};
    if (commandId) {
      const row = this.ctx.storage.sql.exec<CommandRow>(
        `SELECT command_id, command_type, payload_hash, connection_id, result_record_json
           FROM command_receipts WHERE command_id = ?`,
        commandId
      ).toArray()[0];
      if (row) {
        let record: ConnectionRecord;
        try {
          record = JSON.parse(row.result_record_json) as ConnectionRecord;
        } catch {
          throw new Error("connection_coordinator_command_receipt_corrupt");
        }
        commands[row.command_id] = {
          commandId: row.command_id,
          commandType: row.command_type as ConnectionCommandType,
          payloadHash: row.payload_hash,
          connectionId: row.connection_id,
          result: "applied",
          record
        };
      }
    }
    return { workerId: this.workerId, connections, commands };
  }

  private writeConnection(record: ConnectionRecord): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO connection_records (
         connection_id, worker_id, assignment_id, subscription_id, quota_session_id,
         source_instance_id, measurement_epoch, state, created_at_ms,
         pending_expires_at_ms, lease_expires_at_ms, last_renewed_at_ms,
         fencing_token, close_evidence_id, closed_at_ms, abort_evidence_id, aborted_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id) DO UPDATE SET
         state = excluded.state,
         lease_expires_at_ms = excluded.lease_expires_at_ms,
         last_renewed_at_ms = excluded.last_renewed_at_ms,
         close_evidence_id = excluded.close_evidence_id,
         closed_at_ms = excluded.closed_at_ms,
         abort_evidence_id = excluded.abort_evidence_id,
         aborted_at_ms = excluded.aborted_at_ms`,
      record.connectionId,
      record.workerId,
      record.assignmentId,
      record.subscriptionId,
      record.quotaSessionId,
      record.sourceInstanceId,
      record.measurementEpoch,
      record.state,
      record.createdAtMs,
      record.pendingExpiresAtMs,
      record.leaseExpiresAtMs,
      record.lastRenewedAtMs,
      record.fencingToken,
      record.closeEvidenceId,
      record.closedAtMs,
      record.abortEvidenceId,
      record.abortedAtMs
    );
  }
}
