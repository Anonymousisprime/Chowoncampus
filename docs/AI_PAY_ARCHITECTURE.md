# ChowOnCampus AI Pay — Architecture and Delivery Plan

## Status

Foundation design only. This document does not enable or initiate real bank transfers. Live payouts remain disabled until ChowOnCampus has an approved payment-provider arrangement, credentials stored server-side, webhook verification, reconciliation, and operational approval.

## Product decision

The selected agent request method is **Option B: Order ID + restaurant account number**. The agent submits:
- ChowOnCampus order ID
- Restaurant bank account number
- Bank name/code where required by the provider

The agent does not enter or choose the amount. The server derives the payable amount from the order's merchant allocation and approved pricing records.

For multi-restaurant orders, each merchant allocation is paid separately. Each transfer has its own request and provider reference, while all transfers remain linked to the parent ChowOnCampus order.

## Existing-system finding

The current DirectPay setup describes students transferring directly to the merchant's approved bank account. Merchants confirm actual bank credit; the application does not independently query bank accounts or initiate merchant payouts. AI Pay therefore requires a distinct collection-and-disbursement arrangement. Do not assume customer funds are held by ChowOnCampus or available for onward payout until a provider and the applicable operating model explicitly support that arrangement.

## User flow

1. Student completes payment through a future approved ChowOnCampus collection arrangement.
2. Server verifies the collection provider's signed confirmation and records the funded order balance.
3. Assigned agent opens AI Pay from the agent dashboard.
4. Agent submits the order ID and restaurant account number (plus bank selection if needed).
5. Server authenticates the agent and confirms that the agent is assigned to the order.
6. Server resolves the exact merchant allocation for that order and compares the submitted bank details with the merchant's currently approved beneficiary record.
7. Server verifies the account name through the provider's account-resolution service where available.
8. Server checks the order's confirmed collected funds, payable amount, cancellation state, prior payouts, and available settlement balance.
9. A deterministic payment rules engine approves or rejects the request. The AI assistant may explain the checks and flag anomalies, but cannot change the beneficiary or amount.
10. Once eligible, the backend submits an idempotent transfer instruction through the configured provider adapter.
11. The system records the provider response as pending until a verified provider webhook or status query confirms success.
12. Only confirmed transfers are marked paid. The agent is then notified that collection can proceed.

## Required validation

A request must be rejected or held if any of these checks fail:
- Order does not exist or is not eligible for merchant payout.
- Requesting agent is not the assigned agent (or otherwise explicitly authorized).
- The merchant is not an allocation on that order.
- Submitted account number or bank does not match the merchant's approved beneficiary.
- Account-name resolution does not meet the configured match policy.
- Student collection is not confirmed by the collection provider.
- Requested amount differs from the server-calculated merchant payable amount.
- Order is cancelled, refunded, disputed, or otherwise blocked.
- A payout already exists or an equivalent request is in progress.
- Settlement balance or provider limits are insufficient.
- Provider status is ambiguous; in that case, do not retry blindly.

Beneficiary changes require a separate merchant update and Ultimate Admin verification workflow. A payment request must never be used to change beneficiary details.

## Suggested records

### merchant_beneficiaries
- id
- merchant_type and merchant_id
- bank_code and bank_name
- encrypted_account_number (or provider beneficiary token)
- verified_account_name
- verification_status
- approved_by and approved_at
- version, created_at, updated_at

### ai_pay_requests
- id
- order_id
- merchant_allocation_id
- agent_id
- merchant_type and merchant_id
- submitted_bank_code
- submitted_account_number_fingerprint (avoid storing raw account number in request logs)
- beneficiary_id and beneficiary_version
- amount_minor_units and currency
- status
- rejection_reason_code
- idempotency_key
- created_at and updated_at

### ai_pay_transfers
- id
- request_id
- provider
- provider_transfer_id
- provider_reference
- amount_minor_units and currency
- status
- initiated_at, confirmed_at
- provider_response_code (sanitized)
- webhook_event_id

### ai_pay_audit_events
- id
- request_id
- actor_type and actor_id
- event_type
- safe_metadata
- created_at

Use integer minor units for money. Keep the audit log append-only. Encrypt sensitive beneficiary data, restrict access by role, and never log bank credentials, API secrets, or full account numbers.

## API shape (proposed)

- `POST /api/agent/ai-pay/requests`
  - Authenticated agent submits `orderId`, `bankCode` (if required), and `accountNumber`.
  - Server derives merchant, allocation and amount; client-supplied amount is not accepted.
  - Creates a pending-verification request or returns a structured rejection.

- `GET /api/agent/ai-pay/requests`
  - Agent sees only their own requests and safe status details.

- `GET /api/superadmin/ai-pay/requests`
  - Ultimate Admin sees requests, validation outcomes, transfer states and audit details with sensitive data masked.

- `POST /api/superadmin/ai-pay/requests/:id/review`
  - Optional approval for configured high-risk or high-value cases. Approval does not bypass deterministic checks.

- `POST /api/webhooks/ai-pay/:provider`
  - Verifies provider signature, event identity and amount; handles duplicate webhook delivery safely.

Provider-specific transfer execution must be behind a server-side adapter. No provider is selected by this design document.

## State machine

`submitted -> verifying -> approved -> processing -> paid`

Other terminal or waiting states:
- `rejected`
- `failed` (only after provider confirms failure or safe reconciliation establishes failure)
- `pending_provider_confirmation`
- `reversed`
- `cancelled`

Do not mark a transfer paid from a client response, agent screenshot, AI text, or an unverified webhook.

## Multi-restaurant orders

Split the parent order into merchant allocations using the existing authoritative order records. Create one AI Pay request per merchant allocation. The total of allocations must reconcile to the approved merchant-payable total. Platform fees, delivery fees, service fees, agent earnings, refunds and other adjustments must not accidentally be included in restaurant payouts.

A parent order is fully settled only when every required merchant allocation has a confirmed final outcome. Partial settlement must remain visible and must not be represented as fully paid.

## Provider readiness checklist

Before enabling live transfers, confirm:
- Provider supports the required collection and payout flows for the business's legal/account setup.
- Provider terms support the proposed funds flow and settlement timing.
- Merchant beneficiary/account-name verification is available.
- Payout API supports idempotency or an equivalent duplicate-protection mechanism.
- Signed webhooks and transaction-status lookup are available.
- Reversals, failed transfers, timeouts, reconciliation and dispute handling are documented.
- Transaction limits, approval thresholds, KYC/business verification and operational contacts are configured.
- Secrets are stored only in backend environment variables or a secret manager.
- A test/sandbox environment and automated integration tests pass.

## Delivery phases

1. **Repository foundation:** document the flow, request schema, states, role boundaries, audit requirements and tests.
2. **Non-live request workflow:** add authenticated agent submission, server-side validation, masked request history, and Ultimate Admin review. Provider execution remains disabled.
3. **Provider integration:** select a provider after commercial and compliance checks; implement beneficiary resolution, idempotent transfer submission, signed webhooks and status reconciliation.
4. **Controlled pilot:** sandbox tests, then tightly limited live pilot with manual oversight and daily reconciliation.
5. **General release:** only after failure, duplicate, reversal, partial-settlement and security tests pass.

## Explicit non-goals

- No direct bank login or raw bank credentials for the AI model.
- No agent-controlled amount or beneficiary override.
- No transfer based only on a receipt image or agent assertion.
- No automatic retry when provider outcome is unknown.
- No live payout until the provider and funds-flow arrangement are approved and configured.


## Agent dashboard experience

Add an **AI Pay** card to the assigned agent's active-order view. It should show:
- Order ID and restaurant name
- Amount the system calculated (read-only)
- Masked approved account ending, for confirmation only
- Request status and last update
- A clear next action, such as "Submit payment request" or "Wait for confirmation"

The agent form asks for the order ID and restaurant account number, with bank selection only when required. It must not expose other restaurants' beneficiary details. After submission, show a masked summary and a tracking reference. Do not display provider secrets or full account numbers.

Suggested agent-facing statuses:
- **Needs verification** — request received and checks are running.
- **Waiting for payment confirmation** — the provider has not yet confirmed the transfer.
- **Payment processing** — provider accepted the instruction.
- **Paid** — provider-confirmed success.
- **Needs attention** — a mismatch or exception requires support.
- **Not approved** — request failed a validation rule; show a safe reason and support route.

## Ultimate Admin dashboard experience

Add an **AI Pay Monitor** section with:
- Today's requested, processing, confirmed, failed and reversed totals
- Filters for date, restaurant, agent, order and status
- Parent order with expandable merchant allocations
- Masked beneficiary details and verified account-name result
- Provider reference and event history
- Rule-by-rule validation results
- Audit timeline showing who or what initiated each action

Admin actions should be limited to safe operations: review a flagged request, pause new payouts, request reconciliation, or open a support case. Admin approval must never override a failed beneficiary match, missing confirmed funds, duplicate lock, or provider restriction. Beneficiary changes stay in the separate merchant-account approval workflow.

## Payment execution safeguards

- Use a database transaction to reserve one payout attempt per merchant allocation before contacting the provider.
- Enforce a unique idempotency key for each allocation and payout intent.
- If the provider times out after submission, mark the transfer as **pending_provider_confirmation** and query/reconcile its status. Never send a second transfer merely because the first response was lost.
- Verify webhook signatures, provider event IDs, amount, currency, destination token/account and reference before changing status.
- Process webhook events idempotently and retain a safe audit record of duplicates.
- Keep the order, merchant allocation, payout request and provider transfer IDs linked end-to-end.
- Apply per-order, per-merchant and daily limits; route unusual patterns to manual review.
- Provide a kill switch that stops new payout submissions without deleting or altering existing records.
- Reconcile provider statements/statuses against internal transfer records daily during pilot operation.

## Pilot acceptance tests

The non-live workflow must pass tests for:
1. Assigned agent submits a valid request for a restaurant on the order.
2. Unassigned agent is denied.
3. Agent submits another restaurant's account number and is denied.
4. Wrong account number, bank or resolved account name is denied.
5. Client attempts to change the amount; server ignores/rejects it and uses the stored allocation.
6. Student payment is not provider-confirmed; payout is held.
7. Duplicate clicks and replayed requests create only one payout intent.
8. Multi-restaurant order creates separate allocation requests and reports partial settlement accurately.
9. Cancelled, refunded or disputed order is blocked.
10. Provider timeout leaves the request pending and does not trigger a blind retry.
11. Duplicate, invalid-signature and mismatched-amount webhooks do not mark a payout paid.
12. A confirmed provider success updates the matching allocation and audit trail exactly once.
13. Ultimate Admin pause blocks new submissions but preserves the existing audit trail.
14. Agent and merchant users cannot view another agent's requests or unmasked beneficiary details.

## Product decisions still open

- Whether the student collection and merchant payout legs will use one provider or separate providers.
- Whether every ordinary payout is automatic or some amounts/exception types require Ultimate Admin review.
- The exact merchant settlement timing and cancellation/refund cut-off.
- Provider-specific limits, fees, account verification and legal operating model.

These decisions must be confirmed before provider integration. No live money movement is enabled by this design update.


## Ultimate Admin: approved merchant bank accounts

Ultimate Admin should have a dedicated **AI Pay Settings → Approved Merchant Accounts** page. This is separate from the agent payment-request form.

### Admin page layout

Provide a searchable table of merchant payout profiles with:
- Merchant name and merchant type
- Bank name
- Masked account number (show only the last four digits in the table)
- Verified account name
- Verification/approval status
- Last updated date
- Admin who approved the record

Provide an **Add merchant account** form with one clearly labelled section per merchant:
- Select merchant/business account
- Select bank
- Enter account number
- Run provider account-name enquiry
- Display the returned account name for confirmation
- Submit for approval / save as pending verification

The account number is sensitive. Show it only to authorized Ultimate Admin users when strictly necessary, encrypt it at rest, mask it in lists and logs, and never return it to agent-facing APIs. Do not accept account details from an agent as a new beneficiary.

### Approval workflow

1. Ultimate Admin selects the merchant record and enters its bank details.
2. Backend validates the bank/account format and calls the provider's account-resolution endpoint when available.
3. Admin compares the provider-returned account name with the merchant's registered business/owner details and supporting verification.
4. Admin approves or rejects the beneficiary. Store approver, timestamp, verification evidence reference and beneficiary version.
5. Only an active, approved beneficiary can be used by AI Pay.
6. If bank details change, create a new pending version; do not overwrite the currently approved beneficiary until the new version is verified and approved.
7. Notify the merchant of the approved account or change request through the app.

### Suggested admin actions

- Add new merchant bank account
- Verify account name
- Approve / reject pending account
- Suspend an approved account
- Replace account through a new version
- View change history and audit log

Every action requires an authenticated Ultimate Admin session and must be recorded. High-risk changes should require a second authorized admin approval where the business can support dual control.

### Critical boundaries

- Agents cannot create, edit, or approve merchant beneficiary accounts.
- Restaurant users cannot self-approve a beneficiary.
- Admin approval does not replace provider account-name verification or required merchant identity checks.
- AI cannot invent or modify bank details.
- No full account numbers, API keys, PINs, OTPs, passwords or bank login credentials in AI prompts, client logs or ordinary audit metadata.
- The backend uses the approved beneficiary ID and stored encrypted/tokenized details for the payout; it does not trust the agent's submitted account number as the transfer destination.

## Repository implementation audit (2026-12-30)

The existing application already has a useful merchant bank-account approval foundation:

- Ultimate Admin access is enforced server-side through the existing `requireSuperAdmin` middleware.
- The existing DirectPay control centre is `public/directpay-admin.html`.
- `GET /api/superadmin/merchant-payment-accounts` lists restaurant and other-business bank-account profiles for Ultimate Admin.
- `POST /api/superadmin/merchant-payment-accounts/:type/:id/review` approves or rejects a submitted account and records review history.
- Merchant bank details are encrypted before storage, and the admin listing uses masked account details.
- Merchant users currently submit bank details through `PUT /api/merchant/payment-settings`; those details are marked pending for Ultimate Admin review.

### Important implementation gap before adding admin-managed beneficiary entry

The current legacy merchant payment settings use one encrypted account field and one status field per merchant. A new submission replaces the previous encrypted value and changes the status to pending. That is not sufficient for the versioned beneficiary workflow specified above: a merchant's currently approved account must remain active while a replacement account is pending review.

Therefore, do not simply add an Ultimate Admin form that writes to the legacy fields. First introduce a versioned beneficiary store (or a safe migration of the existing settings) with:
- one active approved beneficiary version per merchant;
- separately stored pending replacement versions;
- immutable approval/rejection history;
- encrypted account details and masked read models;
- a transaction-safe activation step that changes the active version only after verification and approval.

The student checkout account lookup must continue to resolve only the active approved version. The existing DirectPay admin page can then become the entry point for the distinct AI Pay Settings spaces: Approved Merchant Accounts, Pending Verification, Suspended Accounts, Account Change History, and AI Pay Provider Status.

### Safe implementation order

1. Add versioned beneficiary storage and migration tests while preserving current checkout behavior.
2. Add Ultimate Admin create/verify/approve/reject/suspend/replace endpoints with audit events.
3. Update DirectPay admin UI to show the five separate spaces and allow authorized admin entry of a new pending beneficiary version.
4. Add agent AI Pay request records and a non-live request workflow, enforcing assigned-agent and order ownership checks.
5. Add automated tests for account replacement, pending/approved isolation, masked responses, role access, and duplicate requests.
6. Only after provider and legal operating arrangements are confirmed, implement provider execution behind a disabled-by-default adapter.

No production bank transfer functionality is enabled by this audit.
