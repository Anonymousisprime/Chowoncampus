# AI Pay allocation controls

## Current status

The legacy ChowOnCampus order model is not yet a trusted payout-allocation source. It does not persist verified per-merchant item totals or provider-confirmed customer collection. AI Pay therefore must not derive merchant payouts from an order total, uploaded receipt, or merchant acknowledgement.

## Draft builder contract

`lib/ai-pay-allocation.js` accepts two independent inputs:

1. `trustedMerchantTotals`: totals calculated server-side from a validated order pricing snapshot and merchant ownership mapping.
2. `proposedAllocations`: a proposed set to compare against those trusted totals.

The helper rejects missing/extra/duplicate merchants and any amount mismatch. Successful output is always `draft`, never `ready`. It does not calculate prices, inspect untrusted client order data, approve beneficiaries, or confirm collection.

## Required integration before use

A future integration must first build and test a server-owned pricing snapshot that:
- maps every purchased line to exactly one verified merchant account;
- applies merchant discounts, refunds, platform fees, delivery charges, and taxes using a documented versioned policy;
- reconciles line totals and the order total without unexplained remainder;
- stores integer minor-unit amounts only;
- locks the source order/pricing version while draft allocations are written;
- records an audit event and prevents edits after a payout request references an allocation.

The current one-merchant legacy order record cannot safely support multi-merchant payouts. Until that mapping exists, do not call the draft builder from an HTTP route and do not create ready allocations.

## Collection gate

A customer receipt upload or merchant confirmation is not platform collection evidence. A future collection record must be tied to a provider transaction and a verified signed provider event, and must match the order amount/currency under the approved money-flow model. Provider choice and operating model remain undecided; no provider-specific integration is implied here.

## Safety boundary

AI Pay remains non-live. Draft creation, allocation readiness, dual admin review, and AI analysis do not authorize a transfer. Any future banking/provider onboarding, credentials, mandates, and real-money operation require an authorized adult business representative and appropriate provider/legal review.
