# AI Pay — Incoming student payment verification

## Intended payment flow

The primary AI Pay bank-verification job is to verify money sent by a student into the restaurant's approved bank account. This is not a restaurant payout initiated by ChowOnCampus.

1. Student places an order and receives the restaurant's approved bank details and a unique, time-limited payment reference.
2. Student transfers the exact checkout amount to that restaurant account.
3. An authorized bank/payment-provider integration supplies trusted incoming-credit events or transaction-status results to the ChowOnCampus backend.
4. The backend matches the credit to the payment intent using the destination account identity, exact amount, currency, unique reference, transaction ID and timestamp.
5. Only a final credited/posted status from authenticated bank/provider evidence changes the order to Payment Verified.
6. The restaurant dashboard receives the verified payment state and can move the order into preparation.

## What the AI Pay verifier must not trust

- Student or agent screenshots and uploaded receipts.
- A student saying the transfer was made.
- A bank app screen that has not been independently verified.
- An API response that only says a transfer was submitted or pending.
- AI interpretation or confidence scores without authenticated bank/provider evidence.

## Bank connection

The backend needs an approved bank or payment-provider integration that can provide incoming credits for each restaurant account, or a reliable transaction enquiry/feed for those accounts. The exact bank/provider is not selected or configured yet. Some banks may not expose the required incoming transaction API; this must be confirmed before choosing the integration design.

AI must not log into a bank website or receive bank passwords, PINs, OTPs, session cookies or personal banking credentials. Use server-to-server APIs, documented authentication, signed webhooks where available, and transaction-status enquiry. Credentials belong in server-side secret storage managed by an authorized business representative.

## Matching rules

Each payment intent must be created server-side and contain an immutable order ID, unique payment reference, exact expected amount in integer minor units, currency, approved restaurant beneficiary version/fingerprint, creation time and expiry time.

Incoming evidence must contain a unique bank/provider event ID, bank transaction ID, payment reference, destination account fingerprint/token, amount, currency, final status and bank/provider timestamp.

The backend confirms payment only when all fields match and the provider status is final `credited`, `posted` or documented equivalent. Pending, failed, reversed, stale, duplicate, unsigned or mismatched events never confirm payment. If the bank feed does not include a reliable reference, the system must use a provider-supported reconciliation method; it must not guess based on amount and time alone.

Every provider event must be deduplicated durably in the database. Replayed events must not confirm a second order. The payment intent must be single-use. Refunds, reversals and later debit notifications must be tracked as separate events and must not silently erase history.

## AI's role

AI may explain payment states, flag anomalies and summarize reconciliation exceptions. It cannot decide that money arrived, override a mismatch, invent a reference or change the approved restaurant account. The deterministic backend is authoritative.

## Statuses

- `awaiting_student_payment`: payment intent created; no matching credit yet.
- `bank_credit_pending`: bank/provider reports a pending credit.
- `payment_verified`: authenticated evidence confirms the exact credit.
- `payment_failed`: bank/provider reports final failure.
- `payment_reversed`: bank/provider reports reversal or debit reversal.
- `needs_reconciliation`: evidence is missing, ambiguous, duplicated or mismatched.

Do not let a restaurant prepare an order based only on a pending status or receipt upload.

## Capacity and test requirements

The minimum engineering target is at least 100 concurrent incoming payment checks/events. The current 100-way pure-function test exercises matching logic only. It is not a PostgreSQL concurrency/load test and does not measure bank/provider throughput.

Before any live use, run a real PostgreSQL staging test covering 100 simultaneous distinct credits, duplicate/replayed event IDs, two orders with the same amount, wrong restaurant account, wrong amount, wrong currency, expired references, delayed and out-of-order events, reversals, worker restarts and provider timeouts. Verify durable exactly-once state transitions and monitor database pool saturation, queue depth and latency.

## Release blockers

Live bank verification remains disabled until an authorized business representative selects and onboards a bank/provider; confirms that it can expose incoming credits for the restaurant accounts; obtains approved API access; implements signature/authentication checks, durable event deduplication and reconciliation; and passes staging tests plus required legal, security and operational reviews.

Do not confuse this incoming-credit feature with the separate, optional idea of ChowOnCampus initiating payouts to restaurants. That outbound payout flow is not required to verify a student's direct transfer into a restaurant account.
