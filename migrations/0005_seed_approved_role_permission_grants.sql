-- VIRAN approved human-role permission catalog and grants
-- Version: 0005
-- Owner-approved matrix: admin, finance, operator, customer.
-- Admin intentionally receives no finance permissions unless separately assigned
-- the finance role. Customer-facing read permissions require ownership scoping
-- in every domain query; RBAC grants alone never authorize cross-customer access.
-- worker.failover.notify is granted to admin and operator as approved in the matrix.
-- No service/secret permissions are defined here.

INSERT OR IGNORE INTO permissions (id, code, description, created_at)
VALUES
  ('permission-identity-users-read-v1', 'identity.users.read', 'View user directory and non-secret user details.', 0),
  ('permission-identity-users-suspend-v1', 'identity.users.suspend', 'Suspend or reactivate user accounts.', 0),
  ('permission-identity-roles-read-v1', 'identity.roles.read', 'View roles and role assignments.', 0),
  ('permission-identity-roles-assign-v1', 'identity.roles.assign', 'Assign or revoke human roles.', 0),
  ('permission-catalog-products-read-v1', 'catalog.products.read', 'View active product catalog and versions.', 0),
  ('permission-catalog-products-manage-v1', 'catalog.products.manage', 'Create and manage products and versions.', 0),
  ('permission-commerce-orders-read-v1', 'commerce.orders.read', 'View orders subject to mandatory customer ownership scope.', 0),
  ('permission-commerce-orders-operations-transition-v1', 'commerce.orders.operations.transition', 'Request only allowlisted operational order transitions through the domain service.', 0),
  ('permission-subscriptions-read-v1', 'subscriptions.read', 'View subscriptions subject to mandatory customer ownership scope.', 0),
  ('permission-subscriptions-operations-transition-v1', 'subscriptions.operations.transition', 'Request only allowlisted operational subscription transitions through the domain service.', 0),
  ('permission-subscriptions-cancel-v1', 'subscriptions.cancel', 'Cancel active subscriptions with reason and audit.', 0),
  ('permission-support-customer-read-v1', 'support.customer.read', 'View minimum non-secret customer support data.', 0),
  ('permission-support-credentials-rotate-v1', 'support.credentials.rotate', 'Rotate or revoke customer credentials without exposing raw values.', 0),
  ('permission-finance-deposits-read-v1', 'finance.deposits.read', 'View deposit requests and receipts subject to ownership scope.', 0),
  ('permission-finance-deposits-review-v1', 'finance.deposits.review', 'Approve or reject manual deposit requests.', 0),
  ('permission-finance-wallets-read-v1', 'finance.wallets.read', 'View wallets subject to ownership scope.', 0),
  ('permission-finance-adjustments-create-v1', 'finance.adjustments.create', 'Create audited balanced wallet adjustment operations.', 0),
  ('permission-finance-adjustments-approve-v1', 'finance.adjustments.approve', 'Approve wallet adjustments under finance_direct policy.', 0),
  ('permission-finance-refunds-review-v1', 'finance.refunds.review', 'Review and decide refund requests.', 0),
  ('permission-finance-ledger-read-v1', 'finance.ledger.read', 'View ledger data subject to ownership scope.', 0),
  ('permission-infrastructure-accounts-read-v1', 'infrastructure.accounts.read', 'View Cloudflare account metadata without secrets.', 0),
  ('permission-infrastructure-accounts-manage-v1', 'infrastructure.accounts.manage', 'Manage Cloudflare account metadata.', 0),
  ('permission-infrastructure-workers-read-v1', 'infrastructure.workers.read', 'View Worker health and capacity.', 0),
  ('permission-infrastructure-workers-manage-v1', 'infrastructure.workers.manage', 'Manage Worker lifecycle.', 0),
  ('permission-capacity-read-v1', 'capacity.read', 'View capacity pools and reservations.', 0),
  ('permission-capacity-manage-v1', 'capacity.manage', 'Manage operational capacity limits and policies.', 0),
  ('permission-operations-failover-execute-v1', 'operations.failover.execute', 'Execute controlled Worker failover.', 0),
  ('permission-worker-failover-notify-v1', 'worker.failover.notify', 'Receive Worker failover notifications.', 0),
  ('permission-audit-logs-read-v1', 'audit.logs.read', 'View audit logs.', 0),
  ('permission-system-settings-read-v1', 'system.settings.read', 'View non-secret system settings.', 0),
  ('permission-system-settings-manage-v1', 'system.settings.manage', 'Manage non-secret system settings.', 0);

WITH approved_grants(role_code, permission_code) AS (
VALUES
  ('admin', 'identity.users.read'),
  ('admin', 'identity.users.suspend'),
  ('admin', 'identity.roles.read'),
  ('admin', 'identity.roles.assign'),
  ('admin', 'catalog.products.read'),
  ('admin', 'catalog.products.manage'),
  ('admin', 'commerce.orders.read'),
  ('admin', 'commerce.orders.operations.transition'),
  ('admin', 'subscriptions.read'),
  ('admin', 'subscriptions.operations.transition'),
  ('admin', 'subscriptions.cancel'),
  ('admin', 'support.customer.read'),
  ('admin', 'support.credentials.rotate'),
  ('admin', 'infrastructure.accounts.read'),
  ('admin', 'infrastructure.accounts.manage'),
  ('admin', 'infrastructure.workers.read'),
  ('admin', 'infrastructure.workers.manage'),
  ('admin', 'capacity.read'),
  ('admin', 'capacity.manage'),
  ('admin', 'operations.failover.execute'),
  ('admin', 'worker.failover.notify'),
  ('admin', 'audit.logs.read'),
  ('admin', 'system.settings.read'),
  ('admin', 'system.settings.manage'),
  ('finance', 'catalog.products.read'),
  ('finance', 'subscriptions.cancel'),
  ('finance', 'finance.deposits.read'),
  ('finance', 'finance.deposits.review'),
  ('finance', 'finance.wallets.read'),
  ('finance', 'finance.adjustments.create'),
  ('finance', 'finance.adjustments.approve'),
  ('finance', 'finance.refunds.review'),
  ('finance', 'finance.ledger.read'),
  ('operator', 'identity.users.read'),
  ('operator', 'catalog.products.read'),
  ('operator', 'commerce.orders.read'),
  ('operator', 'commerce.orders.operations.transition'),
  ('operator', 'subscriptions.read'),
  ('operator', 'subscriptions.operations.transition'),
  ('operator', 'support.customer.read'),
  ('operator', 'support.credentials.rotate'),
  ('operator', 'infrastructure.workers.read'),
  ('operator', 'capacity.read'),
  ('operator', 'operations.failover.execute'),
  ('operator', 'worker.failover.notify'),
  ('operator', 'system.settings.read'),
  ('customer', 'catalog.products.read'),
  ('customer', 'commerce.orders.read'),
  ('customer', 'subscriptions.read'),
  ('customer', 'finance.deposits.read'),
  ('customer', 'finance.wallets.read'),
  ('customer', 'finance.ledger.read')
)
INSERT INTO role_permissions (role_id, permission_id, created_at)
SELECT r.id, p.id, 0
FROM approved_grants g
JOIN roles r ON r.code = g.role_code
JOIN permissions p ON p.code = g.permission_code;
