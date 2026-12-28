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
