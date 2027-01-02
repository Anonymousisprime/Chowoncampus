# AI Pay — Bank-side transfer confirmation

## Decision

AI Pay must confirm a merchant payout using trusted bank/payment-provider evidence. The AI model must not log in to a bank website, receive banking passwords, PINs, OTPs, session cookies, or hold a bank user's credentials.

The connection is a server-to-server integration with an approved bank or payment provider using its documented API, signed webhooks, and transaction-status enquiry. The selected institution and API are not yet configured.

## What verified paid means

A transfer is not paid because an agent says it was sent, a receipt or screenshot was uploaded, the transfer API returned HTTP success or accepted the request, a transaction is merely pending, or AI text says the payment looks successful.

A transfer may become paid only after trusted bank/provider evidence confirms the exact transaction as successful/posted and all required fields match the stored transfer intent.

## Required evidence

The provider adapter must normalize bank/provider evidence into a strict internal record containing:
- unique provider event or enquiry ID;
- provider transaction/transfer ID;
- ChowOnCampus transfer reference;
- final provider status (successful/posted, pending, failed, reversed);
- amount in integer minor units;
- currency;
- destination beneficiary identity (provider beneficiary token or stable account fingerprint, never a raw account number in logs);
- event/posted timestamp;
- source and verification method.

The backend must compare the evidence with the immutable transfer intent: exact amount and currency; exact provider reference and transfer ID; exact approved merchant beneficiary version/fingerprint; correct order and merchant allocation; event freshness and replay/duplicate status; and no prior successful settlement or conflicting terminal event.

Any missing, stale, duplicated, unsigned, ambiguous, or mismatched evidence is held for reconciliation. It must never be treated as success.

## Verification flow

1. Ultimate Admin adds or replaces a merchant beneficiary through the approved, versioned beneficiary workflow.
2. The provider account-resolution API, where supported, returns the account name. An authorized business reviewer checks the merchant identity and approves the beneficiary. Account-number entry alone is not proof of ownership.
3. AI Pay creates a server-derived transfer intent from the verified order allocation. Agents cannot choose the amount or destination.
4. A provider adapter submits the transfer using a unique idempotency key and the approved beneficiary.
5. The transfer remains processing or pending_provider_confirmation until a signed webhook arrives or a trusted server-side status enquiry confirms the result.
6. The adapter verifies the webhook signature against the raw request bytes before parsing. The backend deduplicates provider events and validates the complete evidence record.
7. A reconciliation operation records the confirmed bank/provider result and updates the transfer state exactly once.
8. A timeout is treated as unknown, not failed. Query the original provider reference before any retry. Never issue a second transfer just because the first response was lost.
9. The payout receipt is generated only after confirmed success and includes the provider transaction reference and confirmed timestamp.

## AI's role

AI may explain the current payment state, flag unusual amounts or repeated requests, and summarize provider evidence and reconciliation exceptions for authorized reviewers.

AI must not receive or use bank login credentials, independently decide that a transfer is paid, invent or edit beneficiary details, override a failed match or provider restriction, or call a transfer endpoint outside the deterministic backend payment workflow.

The deterministic backend and provider evidence are authoritative. AI is an assistant, not the bank verifier or payment approver.

## Operational statuses

- submitted: request received;
- validating: order, agent, allocation and beneficiary checks;
- approved: deterministic checks passed;
- processing: provider accepted the transfer instruction;
- pending_provider_confirmation: outcome is not yet final;
- paid: trusted provider/bank evidence confirms successful posting;
- failed: provider confirms final failure;
- reversed: provider confirms reversal;
- needs_reconciliation: provider evidence is missing or conflicting;
- rejected: internal eligibility check failed.

Never show paid to the agent, merchant, or student until the backend has committed verified final evidence.

## Capacity and reliability target

The minimum engineering target is at least 100 concurrent payment requests, with a separate 100-request PostgreSQL integration/load test before any live pilot. The current 100-way mocked repository test is only a regression test; it does not establish database throughput or provider capacity.

The staging test must cover 100 concurrent distinct allocations, duplicate submissions for the same allocation, delayed and duplicated webhooks, provider timeouts and status enquiry, out-of-order events and reversals, beneficiary mismatch and amount mismatch, partial success for multi-merchant orders, safe recovery after worker restart, and queue depth, latency, database pool saturation and retry behavior.

Provider rate limits and settlement throughput must be measured separately from application concurrency.

## Release blockers

Live bank verification and payouts remain disabled until a legally authorized business representative selects and onboards an institution/provider; the institution confirms the supported account verification, transfer and status-enquiry APIs; provider credentials are stored in server-side secret storage; signature verification, event deduplication and reconciliation are implemented and tested; a real PostgreSQL staging test passes; and KYC/KYB, funds flow, settlement, refunds, reversals and operational responsibilities are reviewed and approved.

No provider is selected by this document. Do not add a bank integration by guessing undocumented endpoints or asking the user to paste credentials into chat.
