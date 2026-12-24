-- Persist the endpoint contract published by the trusted Worker provisioner.
-- NULL means no verified VLESS endpoint is available; issuance/resolution fail closed.

ALTER TABLE workers ADD COLUMN vless_endpoint_metadata_json TEXT
    CHECK (
      vless_endpoint_metadata_json IS NULL
      OR json_valid(vless_endpoint_metadata_json)
    );

CREATE INDEX idx_workers_vless_endpoint_metadata
    ON workers(id, status)
    WHERE vless_endpoint_metadata_json IS NOT NULL;
