-- VIRAN scoped commerce and subscription operation permissions
-- Version: 0003
-- Adds only the owner-approved, non-financial operational transition permissions.
-- This migration seeds the permission catalog only: it grants nothing to any role.
-- Actual transition allowlists and domain guards must be enforced by services.

INSERT INTO permissions (id, code, description, created_at)
VALUES
  (
    'permission-commerce-orders-operations-transition-v1',
    'commerce.orders.operations.transition',
    'Perform only explicitly allowlisted operational order status transitions through the commerce domain service; excludes financial decisions and direct database writes.',
    0
  ),
  (
    'permission-subscriptions-operations-transition-v1',
    'subscriptions.operations.transition',
    'Perform only explicitly allowlisted operational subscription status transitions through the subscription domain service; excludes cancellation, renewal, quota changes, and direct database writes.',
    0
  );
