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


## Relational integration work in progress

Feature branch: `feature/relational-integration-v1`.

### Migration 002 — credentials

`migrations/002_account_credentials.sql` adds a dedicated credential table and a student password-salt column. It preserves the existing scrypt salt/hash pair for migrated student, merchant, and agent accounts. It does not copy the Ultimate Admin credentials: `SUPERADMIN_USERNAME` and `SUPERADMIN_PASSWORD` remain Render environment variables.

Migration 002 is applied to the development Neon branch only. It has not been applied to production.

### Idempotent backfill

Run from a trusted environment with a direct (non-pooler) `DATABASE_URL`:

```bash
node scripts/backfill-relational.js
node scripts/backfill-relational.js --apply
```

The first command is read-only and reports source counts. The second runs the backfill in one transaction. It does not delete, rename, or rewrite legacy JSONB records. Re-running it updates the same relational identities instead of creating duplicate students, merchants, agents, parent orders, sub-orders, items, payments, or delivery assignments. Legacy status-history entries use deterministic keys to avoid duplicate audit events.

Receipt contents are not copied into relational JSON. The backfill records receipt-presence metadata only; receipt files need a private object-storage migration before the relational payment record can hold a storage key.

### Optional application shadow sync

The application branch contains an opt-in `COC_RELATIONAL_SHADOW_SYNC=true` mode. When enabled, the server backfills the relational projection at startup and after relevant legacy-store writes. Legacy JSONB remains the source of truth, and a shadow-sync error is logged without blocking the legacy write. This is a compatibility/shadow phase, not a production cutover.

Do not enable this flag on the live Render service until the development test suite and staging verification pass. The flag is not enabled in production by this change.

### Remaining before cutover

- Complete a local/staging integration run against a development database containing a representative legacy data fixture.
- Verify multi-restaurant parent checkout and child-order creation; the current live order API is still single-merchant.
- Move encrypted payment receipts to private object storage and persist only storage keys.
- Add transactional relational write paths for checkout, payment confirmation, merchant preparation, dispatch, delivery and admin audit.
- Add coverage for merchant/agent authorization isolation and rollback/retry behavior.
- Compare legacy and relational rows, then test rollback before requesting a production cutover.
- Keep production on legacy reads/writes until a separately approved release.


## Multi-restaurant parent checkout (migration 003)

`migrations/003_multi_merchant_checkout.sql` adds:
- parent-level idempotency and five-minute payment-request expiry metadata;
- delivery coordinates and room-delivery metadata on the parent;
- packaging and delivery fee allocations on each merchant sub-order;
- payment idempotency/expiry metadata.

Migration 003 is applied to the development Neon branch only. Production has not been altered by this stage.

The feature branch also adds `lib/multi-merchant-orders.js`. It groups cart selections by merchant, reads prices from relational menu rows (never trusts browser prices), calculates one parent total and creates one child order per merchant plus item snapshots, payment-pending row and status events inside the caller's transaction. The caller must wrap it in `BEGIN/COMMIT/ROLLBACK`.

The service deliberately creates **pending payment records only**. It does not mark payment as confirmed, issue a handover code, or release restaurant/agent fulfilment. The existing application still verifies bank transfers against an individual merchant, and the approved centralized collection/merchant-settlement route for a multi-restaurant parent payment has not yet been finalized. Therefore this helper is not wired into the student checkout or enabled in production. FoodBack is also excluded until its single-parent wallet debit, full-order approval and settlement path is implemented.

Tests in `tests/multi-merchant-orders.test.js` cover cart grouping, server-side price lookup, invalid quantities, unavailable items, fee allocation and parent totals. They are committed but have not yet been executed in a CI environment.


## Agent-specific collection and merchant settlement (migration 004)

Migration `004_agent_collection_settlements.sql` adds a verified payout-account record per agent, an account-change audit trail, the assigned-agent/account snapshot on the parent payment, and one settlement ledger row per merchant sub-order. It has been applied to the development Neon branch only; production has not been changed.

`lib/agent-collection-settlements.js` provides transaction-scoped operations to:
- submit an agent's encrypted bank account details for review;
- allow only Ultimate Admin to verify and activate an account;
- bind the accepted order's assigned agent's verified account to checkout (the server decrypts the account number for the checkout response; plaintext is never stored);
- confirm the parent collection payment as Ultimate Admin;
- create per-merchant settlement obligations;
- accept transfer evidence from the assigned agent and require the relevant merchant or Ultimate Admin to confirm it.

Restaurant settlement amounts are the merchant food subtotal plus packaging fee. Delivery fees are not included in restaurant payouts; they belong to the delivery side of the order. Platform service-fee reconciliation and a final release of restaurant preparation/dispatch still need integration with the existing live order workflow.

**Not production-ready:** these functions are not yet wired into the live legacy JSONB checkout, assignment, payment-review, merchant dashboard, or agent dashboard routes. They must be integrated with the existing authentication and encryption helpers and exercised end-to-end before merge/cutover. The live app and production Neon schema remain unchanged.
