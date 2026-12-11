# ChowOnCampus database

## Current production storage

The live application currently uses two PostgreSQL tables:

- `coc_app_store`: JSONB-backed application stores (students, merchants, settings, notifications, etc.).
- `coc_orders`: one row per order.

The application initialises these tables on startup. Production currently contains the 27 default store keys created by the app, but no student records or orders were present during the December 11, 2026 audit.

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

- Production: Neon branch `production` (`br-hidden-breeze-bi5gcgn3`). This remains on the app's current JSONB schema.
- Development: Neon branch `chowoncampus-development` (`br-gentle-block-bio6ukno`). Migration 001 has been applied here for schema testing.

The migration has **not** been applied to production and the live app has **not** been switched to the relational tables. Do not apply it to production until the application code has a tested dual-read/dual-write or controlled backfill path, validation checks, and a rollback plan.

## Next migration steps

1. Map every current JSONB store to its relational destination.
2. Build an idempotent backfill that preserves legacy IDs and timestamps.
3. Verify row counts and key fields before and after backfill.
4. Update the application to use transactions for checkout, payment confirmation, and merchant sub-order creation.
5. Run integration tests on the development branch.
6. Cut over only after backup, reconciliation, and explicit release approval.
