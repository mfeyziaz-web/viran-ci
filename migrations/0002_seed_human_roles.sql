-- VIRAN RBAC role catalog seed
-- Version: 0002
-- Defines the four owner-approved human roles only.
-- No permission grants are created here; the permission matrix remains subject
-- to final approval and must be applied in a later, separate migration.
-- This migration is intended only for a fresh, isolated Production D1 database.

INSERT INTO roles (id, code, name, description, is_system, created_at)
VALUES
  ('role-admin-v1', 'admin', 'Administrator',
   'Manages VIRAN administration and infrastructure; receives no finance permissions by default.',
   1, 0),
  ('role-finance-v1', 'finance', 'Finance',
   'Handles approved financial operations, refunds, and subscription cancellation.',
   1, 0),
  ('role-operator-v1', 'operator', 'Operator',
   'Performs approved operational, Worker health, capacity, failover, and limited support tasks.',
   1, 0),
  ('role-customer-v1', 'customer', 'Customer',
   'Uses customer-facing commerce, subscription, usage, and wallet features within own-data scope.',
   1, 0);
