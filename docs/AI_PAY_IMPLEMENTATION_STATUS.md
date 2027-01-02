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


## Read-only API and transactional repository layer (2026-12-30)

- `lib/ai-pay-repository.js` adds PostgreSQL transaction-wrapped request creation, beneficiary revalidation under a row lock, idempotency checks, allowed state transitions, and audit-event writes.
- Request creation uses serializable transactions and refuses a beneficiary that is no longer approved, active, or the exact merchant/version evaluated by the server.
- Matching idempotency retries return the existing request; conflicting retries are rejected.
- The repository provides parameterized, agent-scoped request listing and audit timeline reads.
- `server.js` now exposes Ultimate Admin read-only schema/readiness and request/audit endpoints, plus an agent-scoped request-history endpoint. All responses explicitly keep live transfers disabled. The endpoints return an unavailable response until the required database tables exist.
- `tests/ai-pay-repository.test.js` covers transaction boundaries, beneficiary revalidation, idempotency, conflicts, audit writes, and agent-scoped queries. The GitHub Actions workflow now syntax-checks both AI Pay modules.

These endpoints are read-only. There is still no endpoint to submit a new AI Pay request or approve/execute a transfer. The request repository is not proof of production readiness until the migration is reviewed/applied and the full CI suite passes. The existing order data model has not yet been mapped to a verified multi-merchant allocation structure, so no request-creation route has been connected.


## Versioned beneficiary lifecycle operations (2026-12-30)

The PostgreSQL repository now also includes:
- Pending beneficiary creation with a per-merchant advisory transaction lock and monotonically increasing version.
- Approval that rechecks the pending state, serializes activation for the merchant, deactivates the previous active version, activates the reviewed version, and writes an audit event in the same transaction.
- Rejection limited to pending, inactive versions; rejecting a replacement does not deactivate the currently approved beneficiary.
- Repository tests for pending creation, inactive-by-default behavior, atomic activation, and rejection constraints.

The repository expects the account payload to already be encrypted and the account fingerprint to be generated by trusted server-side code. It must never receive or store plaintext account numbers, PINs, OTPs, or banking credentials. These lifecycle methods are not exposed as HTTP endpoints yet. Admin approval UI and step-up authentication are still required before beneficiary review can be used operationally.


## Ultimate Admin beneficiary metadata view (2026-12-30)

A read-only `GET /api/superadmin/ai-pay/beneficiaries` endpoint now returns version, merchant, bank name/code, review state, active state, and reviewer metadata. It deliberately excludes encrypted account payloads and account fingerprints. The repository query is parameterized and validates optional merchant/status filters. This is a metadata view only; it does not decrypt, display, approve, reject, or modify banking information.


## Settlement safety hardening (2026-12-30)

- Generic repository and core state-transition helpers cannot set requests to `paid`, `failed`, or `reversed`.
- Those terminal outcomes are reserved for a future provider reconciliation path that verifies authenticated provider evidence. An admin status edit or an agent action must not be able to declare a transfer complete.
- Tests now assert that generic transitions cannot settle a payment request.


## Verified current order-model gap (2026-12-30)

Inspection of the current `POST /api/orders` implementation shows that each order currently stores one `restaurantId`/merchant record and one `items` array. There is no persisted per-merchant allocation collection, no `payableAmountMinor` allocation field, and no trusted `collectionConfirmed` / `collectionConfirmedAt` field. Agent assignment is stored separately as `assignedAgentId`.

The existing bank-transfer flow is based on a student receipt and merchant-side payment verification. That is not interchangeable with a verified customer-funds collection event for the proposed agent-to-merchant payout flow. Therefore, do not derive merchant payout amounts from the order total, do not treat a submitted receipt as confirmed collection, and do not enable AI Pay request submission from the current order record. The order/allocation and collection-ledger design must be agreed and implemented before the eligibility evaluator can be connected to live order data.


## Allocation and collection schema foundation (2026-12-30)

- Added `migrations/20261230_ai_pay_allocations_and_collection.sql` with a separate per-order/per-merchant allocation table and provider collection-evidence table.
- Added `docs/AI_PAY_ALLOCATION_AND_COLLECTION.md` documenting the required versioned merchant-payable formula and trusted collection-verification boundary.
- The allocation schema stores merchant payable amounts in minor units, a calculation-policy version, and a calculation snapshot. It deliberately does not derive merchant payout from the customer's total.
- Collection evidence requires verification metadata before an event can be marked confirmed. Student receipt uploads and merchant acknowledgements are not platform collection confirmation.
- These are schema and documentation foundations only. They are not connected to the current JSON-backed order route, have not been applied to a database, and do not enable request submission or transfers.


### Latest readiness-gate hardening

- Collection evidence now has a database trigger that rejects UPDATE and DELETE. Corrections must be recorded as new evidence rather than rewriting history.
- The Super Admin AI Pay security-status endpoint now requires all six schema groups: beneficiaries, requests, transfer-status records, audit events, order allocations, and collection evidence. A partial migration therefore cannot be reported as AI Pay schema-ready.
- These are schema/readiness safeguards only. They do not verify provider events, authorize payouts, or enable live transfers.


## Legacy order readiness inspection (2026-12-30)

- Added `lib/ai-pay-order-readiness.js`, a read-only compatibility gate for future server-side integration.
- It checks for persisted per-merchant allocation identity, authoritative payable amount in minor units, calculation-policy version, assigned agent, and provider-verified collection evidence.
- It explicitly does not infer allocations from the legacy `restaurantId` and `items` fields, calculate a merchant payable from an order total, or treat receipt uploads as collection confirmation.
- The helper returns blocker codes and aggregate counts only; it does not mutate the order or create a payout request.
- Added `tests/ai-pay-order-readiness.test.js` for legacy-order blocking, receipt-only blocking, complete evidence shape, invalid amounts, blocked orders, and missing orders.
- This is not yet wired to an HTTP route or production order records. The complete CI run must be green before relying on the code.
- Added Ultimate Admin read-only endpoint `GET /api/superadmin/ai-pay/order-readiness/:orderId`. It returns blocker codes and aggregate readiness counts for an existing order; it does not expose customer details, mutate the order, create an allocation, or submit a request.

## Receipt generator foundation (2026-12-30)

- Added `lib/receipt-generator.js` with an HTML receipt generator for customer orders and a separate provider-confirmed AI Pay payout receipt template.
- Added authenticated `GET /api/orders/:id/receipt` for students. It only serves the student's own order and refuses to generate a receipt until the server's payment-status predicate confirms payment.
- The customer receipt uses server-stored line items, merchant, order number, payment method, payment date, and fee totals. User-controlled fields are HTML-escaped. It includes a print / Save as PDF action and no-store response headers.
- Added a Download payment receipt link to the student order-tracking screen and refreshed the app script cache key.
- AI Pay payout receipt generation is currently a tested template only. It requires a transfer record with `status: paid`, `providerVerified: true`, provider transaction reference, merchant name, amount, and paid timestamp. It is not exposed as an endpoint because there is no approved provider adapter or verified payout record yet.
- Added receipt tests for payment gating, ownership-relevant route integration, escaping, invalid values, and provider-confirmed payout-only generation. CI now syntax-checks the receipt module and browser app.
- This work has not yet been verified by a completed GitHub Actions run. The customer receipt endpoint is code on the feature branch and is not live until the PR is reviewed, merged, and deployed.
- Added authenticated `GET /api/student/receipts` to list up to 100 of the signed-in student's own confirmed payment receipts, plus a dashboard receipt archive so completed orders remain accessible after leaving the active-order list. FoodBack receipts use the admin approval timestamp when the order has no separate `paidAt` value.
- FoodBack approval now assigns the public order number and records `paidAt` at the point the Ultimate Admin approves the FoodBack payment, so the same confirmed-payment receipt flow has the required reference and timestamp.


## Provider evidence and reconciliation contract (2026-12-30)

- `lib/ai-pay-provider-contract.js` defines a provider-neutral webhook evidence contract. A selected provider adapter must verify the signature against the exact raw webhook bytes before parsing.
- Normalized evidence requires a unique provider event ID, provider reference, integer minor-unit amount, three-letter currency, beneficiary fingerprint, provider status, and valid event timestamp.
- Evidence is compared against the stored request and transfer intent. Amount, currency, reference, beneficiary, transfer ID, and event ordering mismatches fail closed.
- Matching evidence is explicitly evidence only: `settleRequest: false`. This module has no transfer-initiation method and cannot mark a request paid.
- `migrations/20261230_ai_pay_provider_events.sql` adds an append-only provider-event inbox with unique provider event IDs and verified-signature metadata. Apply it only after the two existing AI Pay migrations, in staging first.
- The Security Status endpoint now reports whether the provider event inbox exists and distinguishes a provider evidence contract from an actual provider connection.

Still not connected: no provider has been selected or onboarded; no official SDK adapter, account-name enquiry, collection verification, transfer-status API, signed webhook route, background reconciliation worker, or transfer initiation exists. No provider credentials are configured. The provider event migration has not been applied. The contract tests are source-level checks until GitHub Actions completes.

A real provider connection requires the authorized adult business representative to select and onboard the provider, approve the business/funds-flow model, and configure credentials through the hosting provider's protected secret settings—not chat or source control. After the provider is selected, implement its official signature format and status APIs in a provider-specific adapter and validate them in that provider's sandbox.

## Provider-neutral Ultimate Admin review policy (2026-12-30)

- Added `lib/ai-pay-approval-policy.js` with a deterministic dual-review rule: two distinct Ultimate Admin identities must approve a request before it can move beyond the review gate.
- A reviewer cannot be the requesting agent; a non-Ultimate Admin is rejected; duplicate reviewer decisions and non-reviewable request states fail closed.
- A rejection requires a reason code and blocks later approvals.
- Even after two approvals, the result is only `approved_for_next_safety_checks`. The policy explicitly returns `payoutAuthorized: false`; it does not initiate, submit, or settle a transfer.
- Added tests for independent reviewers, self-review prevention, role checks, rejection reasons, duplicate decisions, and fail-closed states.

This is a tested policy module only. It is not yet connected to database persistence or an HTTP/dashboard action. Do not expose review actions until durable decision storage, audit writes, privileged step-up authentication, and an independent security review are implemented. No payment provider is required for this work, and no provider has been added.

## Durable Ultimate Admin review decisions (2026-12-30)

- Added `coc_ai_pay_review_decisions` in `migrations/20261230_ai_pay_admin_reviews.sql`. Decisions are append-only and unique per request/reviewer.
- The repository now records review decisions transactionally under a row lock, evaluates the two-reviewer policy against durable prior decisions, and writes an audit event in the same transaction.
- A request needs two distinct Ultimate Admin approvals to pass the review gate. Rejections require a reason code. Repeated reviewers and self-review are rejected.
- The repository does not change the payout request status or authorize money movement. Its result always reports `payoutAuthorized: false`.
- Security Status now checks for the durable review-decision table as part of complete schema readiness.
- Added repository tests for independent approvals, duplicate reviewer rejection, rejection reason enforcement, transactional persistence, and the absence of payout status changes.

Apply the new review migration only after the existing AI Pay foundation, allocation/collection, and provider-event schema migrations have been reviewed and tested in staging. The migration has not been applied. The repository method is not exposed through an HTTP route; privileged step-up authentication and a protected admin UI remain prerequisites.

## Ultimate Admin AI Pay review monitor (2026-12-30)

- Added a read-only endpoint for the review-decision timeline on an individual AI Pay request. It returns reviewer IDs, decision, reason code, and timestamp only.
- Added the AI Pay request review monitor to the existing DirectPay admin control centre. It shows schema readiness, request status, amount, the count of distinct approvals, rejection state, and review history.
- The monitor has no approve/reject controls and cannot initiate transfers. This is deliberate until a verified step-up authentication flow and a secure way to establish two distinct authorized Ultimate Admin identities are available.
- Added a repository test for the read-only review-history query.


## Agent-side AI Pay tracker (2026-12-30)

- Added an AI Pay panel to the delivery-agent dashboard with a read-only request history and an order-readiness check.
- Added an authenticated agent readiness endpoint that permits inspection only when the order's `assignedAgentId` matches the signed-in agent. It returns the existing readiness evaluator's blockers only; it does not expose student details or create allocations/requests.
- The tracker displays stored request IDs, order IDs, merchant identity, amount, status, and timestamps from the agent-scoped request-list endpoint. It explicitly labels live transfers as disabled and warns that request status is not proof of merchant payment.
- The agent dashboard does not collect restaurant account numbers yet. The secure active-beneficiary comparison path is not wired to the approved versioned beneficiary record, so collecting account details now would be premature. Do not send bank details in chat.
- The order-readiness form is a check only. It cannot submit a payout request, choose an amount, or initiate a transfer. The current legacy order/payment model still lacks verified allocations and provider-confirmed collection evidence.


## Persisted AI Pay readiness verification (2026-12-30)

- The agent order-readiness endpoint now checks the persisted allocation, approved active merchant beneficiary metadata, existing request, and collection evidence rather than trusting order JSON fields for payout data.
- Collection readiness requires a matching append-only provider event with a verified signature, paid status, matching provider reference, amount, and currency. Receipt uploads and merchant acknowledgements cannot satisfy this check.
- Allocation readiness requires the database allocation status to be `ready`, a valid server-persisted payable amount/calculation version, and an active approved beneficiary for that merchant.
- Existing payout requests block duplicate readiness. The query never returns encrypted bank-account payloads or account fingerprints.
- Even when these checks pass, request submission and live transfers remain disabled pending the remaining approval and provider controls.


- Agent readiness checks are rate-limited to 20 per minute per agent/IP combination to reduce order-ID probing. The agent request-history list refreshes at most every 30 seconds during dashboard polling, with a manual refresh option.


- Readiness additionally requires the signed provider event to have been processed, and rejects an allocation whose currency differs from the verified collection currency.


## Server-priced checkout snapshot (2027-01-01)

- Added `lib/ai-pay-order-pricing-snapshot.js` to capture the checkout's server-calculated item lines and fee components in integer kobo, with a versioned policy label and exact arithmetic reconciliation.
- The existing `POST /api/orders` route now attaches this snapshot to newly created order records after it has resolved menu items and calculated checkout totals.
- The public order projection explicitly removes the internal snapshot so it is not exposed in student, merchant, or agent order responses.
- The snapshot explicitly records that no payout allocation has been created and no merchant payout amount has been determined. It does not assign delivery or service fees to a merchant, agent, or platform.
- Added unit tests for arithmetic reconciliation, invalid rows, merchant identity, and currency, plus an integration assertion that the internal snapshot is not returned by the public order API.
- Latest GitHub Actions run for commit `123669858eb72c40c12d02ff0c67f56f3cc055f4` completed successfully: **144 tests passed, 0 failed**.

This snapshot is a groundwork for later reconciliation only. It does not resolve the approved fee-ownership/settlement policy, establish platform collection of customer funds, create per-merchant allocations, or enable payout requests. The PR remains unmerged and no production deployment or database migration has been performed.


## Concurrent request target and beneficiary ownership

The target workload to validate is 100 simultaneous AI Pay request submissions. This is a capacity target, not a verified production limit. The current repository uses PostgreSQL transactions, row/advisory locks, uniqueness constraints and idempotency checks to prevent duplicate allocation requests and concurrent beneficiary-version races. The application database pool is currently configured with a maximum of 5 connections; excess work waits in the pool queue. This does not prove acceptable latency or throughput at 100 concurrent requests.

Before describing the system as capable of handling 100 simultaneous payments, run a staging load test against the actual PostgreSQL schema and application deployment. Test 100 concurrent distinct allocations and 100 concurrent retries of the same allocation/idempotency key; measure p95/p99 latency, pool wait time, transaction retries, database errors, duplicate requests and audit completeness. Repeat under normal application traffic. Add bounded retry/backoff for PostgreSQL serialization failures and monitor queue saturation before increasing pool size. Do not run a live-money load test.

### Payout account ownership

Only the authenticated Ultimate Admin may add a payout beneficiary. The repository now requires the explicit `createdByRole: "ultimate_admin"` assertion and rejects other roles before opening a database transaction. The HTTP boundary must also use the existing Ultimate Admin authorization guard; the repository check is defense in depth, not a replacement for authentication.

Merchant accounts, agents and ordinary admins must not submit or edit AI Pay beneficiary account numbers. New account details remain pending until reviewed and approved by the Ultimate Admin. Existing active approved beneficiary versions must remain active if a replacement is pending or rejected. Account data must be encrypted at rest and must never be returned in list/read APIs.

The current branch has no HTTP endpoint that accepts new AI Pay bank account details and no provider transfer path. Do not treat this repository-level role guard as a completed account-entry screen or a live payment capability. Any future real banking onboarding and account authorization must be completed by an authorized adult business representative.
