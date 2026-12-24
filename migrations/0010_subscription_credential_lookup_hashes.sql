-- Versioned keyed lookup digests for recoverable subscription credentials.
-- Raw VLESS UUIDs and plaintext customer configs are never stored in this table.

CREATE TABLE subscription_credential_lookup_hashes (
    credential_id TEXT NOT NULL
        REFERENCES subscription_credentials(id) ON DELETE RESTRICT,
    key_version INTEGER NOT NULL CHECK (key_version > 0),
    lookup_hash TEXT NOT NULL CHECK (
        length(lookup_hash) = 64 AND lookup_hash NOT GLOB '*[^0-9a-f]*'
    ),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (credential_id, key_version),
    UNIQUE (key_version, lookup_hash)
) STRICT;

CREATE INDEX idx_subscription_credential_lookup_hash
    ON subscription_credential_lookup_hashes(key_version, lookup_hash);

CREATE TRIGGER trg_subscription_credential_lookup_identity_immutable
BEFORE UPDATE ON subscription_credential_lookup_hashes
WHEN OLD.credential_id IS NOT NEW.credential_id
  OR OLD.key_version IS NOT NEW.key_version
  OR OLD.lookup_hash IS NOT NEW.lookup_hash
  OR OLD.created_at IS NOT NEW.created_at
BEGIN
    SELECT RAISE(ABORT, 'subscription_credential_lookup_identity_is_immutable');
END;

CREATE TRIGGER trg_subscription_credential_lookup_no_delete
BEFORE DELETE ON subscription_credential_lookup_hashes
BEGIN
    SELECT RAISE(ABORT, 'subscription_credential_lookup_hash_cannot_be_deleted');
END;
