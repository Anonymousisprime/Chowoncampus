# ChowOnCampus database

## Production storage status (December 11, 2026)

The live application currently reads and writes its legacy PostgreSQL storage:

- `coc_app_store`: JSONB-backed application stores.
- `coc_orders`: one row per order.

The production Neon database had 27 application-store keys and zero order rows at the time of migration. The student, added-restaurant, delivery-agent, other-business, and notification stores were empty. Operational settings and academy content were present and have been retained unchanged.

Before the relational migration, point-in-time copies were created:

- `coc_legacy_backup_20261211_app_store`
- `coc_legacy_backup_20261211_orders`

The production application-store tables were not dropped, renamed, or rewritten.

## Relational schema v1

`migrations/001_core_relational_schema.sql` defines a staged relational foundation for:

- student accounts
- restaurants and other businesses as merchants
- merchant menu items
- delivery agents
- parent checkouts and per-merchant sub-orders
- order line-item snapshots
- one parent-level payment flow
- delivery assignments
- order status/audit events

Money is represented in minor units (kobo) as integer values. Receipt files should live in file/object storage; the database stores a storage key, not a large image blob.

## Environments

- Production: Neon branch `production` (`br-hidden-breeze-bi5gcgn3`). Migration 001 has been applied additively. The original JSONB application storage remains the live app's source of truth.
- Development: Neon branch `chowoncampus-development` (`br-gentle-block-bio6ukno`). Migration 001 has also been applied here.

Production verification after applying migration 001: 15 public tables total (including the two legacy tables and two backup snapshots), 0 relational student/merchant/agent/order/payment records, and migration 001 recorded.

## Ultimate Admin

The Ultimate Admin is configured in the Render environment using `SUPERADMIN_USERNAME` and `SUPERADMIN_PASSWORD`. Those secrets remain outside the database and source control. Keep the environment variables as the authoritative login configuration; do not duplicate or expose the password in database rows.

## Remaining application migration

The schema is now present in production, but the application has **not** been switched to use the new relational tables. Do not remove the legacy JSONB tables.

1. Map each live JSONB store to its relational destination, including settings, FoodBack, ads, notifications, KYC metadata, and operational records.
2. Implement idempotent backfill adapters that preserve legacy IDs, timestamps, password hashes, and audit history.
3. Add transactional writes for checkout, payment confirmation, merchant sub-orders, and agent assignment.
4. Keep the current app-store tables as a compatibility layer during rollout.
5. Run integration tests on the development branch and reconcile row counts and critical fields.
6. Cut over the app only after backup, reconciliation, rollback testing, and explicit release approval.
