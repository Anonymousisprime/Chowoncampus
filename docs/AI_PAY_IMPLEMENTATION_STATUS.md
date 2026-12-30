# AI Pay implementation status

Updated: 2026-12-30

## Implemented in the feature branch

- Session expiry, login and registration throttling, same-origin request checks, and baseline response security headers are implemented in the application.
- `lib/ai-pay-core.js` provides a deterministic, provider-independent eligibility evaluator and non-live request/state-transition helpers.
- Eligibility checks require the assigned agent, confirmed collection, a valid merchant allocation, an active approved beneficiary matching the merchant and the submitted account fingerprint, and no existing active request for the allocation.
- The amount is read from the server-side merchant allocation in minor units. The module does not accept an agent-selected amount.
- Request records created by the core explicitly set `liveTransferEnabled: false`.
- Tests cover eligibility, agent ownership, confirmed collection, beneficiary mismatch, duplicate allocation requests, blocked orders, state transitions, and public response redaction.
- `migrations/20261230_ai_pay_foundation.sql` defines versioned beneficiary records, AI Pay requests, transfer-status records, and append-only audit events. It includes one-active-beneficiary-per-merchant and one-open-request-per-allocation constraints.

## Not yet connected or activated

This is a code foundation, not an end-to-end payment feature. The migration has **not** been applied to any database. The new core is not yet wired into Express routes or the agent/admin dashboards. No provider adapter, account-name enquiry, signed webhook, reconciliation worker, or live transfer operation exists. No production data or bank account was changed.

The current legacy merchant-payment settings still use a single encrypted account field. They must not be treated as versioned beneficiaries, and the new schema must not be considered active until a reviewed migration and data migration are implemented. The existing approved merchant account must remain usable while a replacement is pending; activation must be atomic and audited.

## Required before a controlled pilot

1. Review and apply the schema migration through the authorized database owner after backup and staging validation.
2. Implement an explicit legacy-account migration that preserves the current approved beneficiary as version 1, with encrypted account data and a keyed fingerprint. Do not copy raw account numbers into logs or request records.
3. Wire the core to transaction-safe database queries and enforce authorization in Express routes. Do not rely on JSON-file writes or process-local maps for payout idempotency.
4. Add Ultimate Admin beneficiary version review, activation, suspension, and audit-history endpoints and dashboard views.
5. Add agent request and admin monitor routes with strict ownership checks, masked read models, pagination, and audit events.
6. Add persistent shared sessions/rate limits, privileged-action step-up authentication, and production CSP nonce/hash migration.
7. Add provider-specific account verification, signed webhook verification, idempotency, status reconciliation, reversal handling, and sandbox integration tests only after the business/provider arrangement is approved.
8. Run automated tests and an independent security review before any live-money pilot.

## Operational boundary

No live transfers are enabled. Agent-entered account information must never replace a stored approved beneficiary. The AI may explain deterministic decisions and flag exceptions, but cannot approve a beneficiary, choose a payout amount, or execute a transfer. Provider credentials and business onboarding must be handled by an authorized adult business representative and kept outside chat and source control.
