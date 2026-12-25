# Stage D1: Database-Boundary Lease Fencing for Credential Issuance

**Status:** implementation contract / offline-only
**Parent:** PR47 fenced endpoint verification and commerce issuance orchestration plan
**Scope:** prove current Job lease at every credential mutation statement
**Non-goals:** commerce orchestration, endpoint adapters, Cloudflare API calls, live probes, D1 production migrations, Worker deployment, public routes, Relay, Telegram webhook, or production activation.

## 1. Why a caller-side check is insufficient

The current issuer validates Subscription, Assignment, Worker, Account, and VLESS config before writing. It then builds a D1 batch that may rotate an existing credential, insert a new credential, and insert a lookup hash. It has no Job ID or lock token.

A check performed in JavaScript before that batch is vulnerable to a time-of-check/time-of-use race: the lease can expire or be reclaimed after the check but before the mutations.

A second subtlety matters: passing the same caller-supplied `now` into every SQL predicate is not a database-boundary proof. That timestamp can become stale while the issuer performs reads, hashing, encryption, or other asynchronous work.

## 2. Required issuer contract

The commerce issuance path must receive a lease identity containing:

- `jobId`;
- `lockToken`;
- the Subscription ID already present in the issuance request.

The issuer must reject malformed lease identity before any write. The Job row must match both Job ID and Subscription ID. The lock token must match exactly, and Job status must be `processing`.

The lease deadline must be checked using the database's current clock inside each state-changing SQL statement, not a timestamp captured earlier in application code. With the repository's millisecond epoch convention, the SQLite expression is:

```sql
CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
```

The live-lease predicate is therefore equivalent to:

```sql
j.id = ? AND j.subscription_id = ?
AND j.status = 'processing'
AND j.lock_token = ?
AND j.locked_until >
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
```

This predicate must be repeated in every mutation statement. A prior SELECT or a single guard statement does not authorize later writes.

## 3. Atomic mutation batch

The issuer's state-changing batch must retain one D1 atomic batch and apply the same live-lease predicate to:

1. rotating the previous active credential, if one exists;
2. inserting the new encrypted Credential;
3. inserting its lookup-hash row.

Use guarded `UPDATE ... WHERE EXISTS (...)` and `INSERT ... SELECT ... WHERE EXISTS (...)` forms. Do not use an unconditional `VALUES` insert after a separate lease check.

If the lease is lost, every guarded mutation must affect zero rows. The issuer must not return an issued result merely because the batch call itself resolved. It must read back the exact idempotency key and verify the full Credential identity and active status.

If a rotation precondition or later insert fails, D1 batch atomicity must roll back the entire batch so the old Credential cannot be left rotated without its replacement and lookup hash.

## 4. Result classification and replay

- If no exact idempotency row exists and the Job no longer owns a live lease, return a typed `lease_lost` rejection.
- If the lease remains live but the batch made no valid complete result, return `issuance_conflict`.
- If an exact idempotency row exists, compare its stored fingerprint using the original lookup-key version and verify Subscription, Assignment, Worker, and active status before returning `already_issued`.
- Read-only exact replay may be reconciled after a lease change, but a stale runner must not perform any further mutation. Intent settlement and Job completion remain separately fenced by the same live token.
- A mismatched fingerprint remains `idempotency_conflict`; an inactive or mismatched Credential must never be treated as successful replay.

No UUID, plaintext VLESS config, encryption key, lookup secret, or lock token may be written to logs or public configuration.

## 5. Required offline tests

Use D1/SQLite migration integration tests with Job rows whose lease deadlines are based on the actual test clock. Preserve the existing issuance fixtures for Subscription, Assignment, Worker, Account, encryption, lookup hashes, and Resolver readback.

The tests must prove:

1. valid current Job ID + Subscription ID + lock token permits issue;
2. missing or malformed lease identity rejects before mutation;
3. wrong Job ID or Subscription binding rejects;
4. wrong token rejects;
5. a Job whose lease has expired according to the database clock rejects;
6. a reclaimed Job with a new token blocks the old token;
7. a valid token cannot mutate a Job that is no longer `processing`;
8. all three mutations are guarded by the same lease predicate;
9. an induced failure after the rotation statement rolls the whole batch back;
10. exact idempotent retry returns the exact existing Credential without duplication;
11. changed payload under the same idempotency key remains rejected;
12. a zero-row guarded batch is classified as `lease_lost` versus `issuance_conflict` using fresh readback;
13. existing non-commerce issuance callers are either explicitly preserved through a separate non-commerce API or migrated to a lease-required contract; no implicit bypass is allowed;
14. all existing credential encryption, lookup-hash, rotation, resolver, schema, quota, and runtime tests remain green.

## 6. Implementation boundary

Implement this contract as a standalone change to the issuer and its integration tests. Do not wire it into the commerce Job Runner yet. Do not add a fallback path that accepts no lease for commerce. The next orchestration slice may call the issuer only after this boundary is tested and reviewed.

No production D1 database, Worker, Cloudflare account, credential, route, or customer data is touched by this work.
