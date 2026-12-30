# AI Pay allocation and collection foundation

Updated: 2026-12-30

## Migration order

Apply `20261230_ai_pay_foundation.sql` first, then `20261230_ai_pay_allocations_and_collection.sql`. The second migration adds a foreign-key constraint so every AI Pay request must reference a real allocation row. Back up and validate both migrations in staging before any authorized database owner applies them.

## Why this is separate

The current Express order flow persists one merchant per order in the JSON-backed order record. It does not support a verified multi-merchant allocation list. It also has a customer bank-transfer receipt flow and merchant-side verification, which is not equivalent to platform-confirmed collection of customer funds for a merchant payout.

The proposed schema is therefore additive and intentionally disconnected from order creation. It must not be treated as live or as a replacement for the current order records.

## Allocation record

`coc_ai_pay_order_allocations` stores one payable allocation per order and merchant. The server must supply the amount in minor units (kobo), the calculation-policy version, and a calculation snapshot. The amount is not inferred from the student's order total and is not supplied by the agent.

Before implementation, ChowOnCampus must approve a clear allocation policy that states which parts of the order are payable to the merchant and which are delivery, packaging, platform, or other fees. The exact formula must be versioned and tested. No formula is invented in this migration.

The unique order/merchant constraint prevents duplicate allocations for the same merchant in one order. A future multi-merchant order may contain several merchant allocation rows, each with its own request and beneficiary.

## Collection evidence

`coc_ai_pay_collection_evidence` records provider transaction evidence separately from merchant allocations. A row may only become `confirmed` after a trusted server-side provider verification path checks the provider's authenticated event or trusted status response. Confirmed rows require verification method, evidence digest, and verified timestamp.

A receipt image, payment reference typed by a student, agent statement, or merchant-side acknowledgement must not be treated as confirmed platform collection. The schema does not implement provider verification, webhook signature checks, reconciliation, refunds, or reversals.

## Required implementation order

1. Approve the merchant allocation formula and define its versioned inputs.
2. Decide the authorized customer collection/payment provider and business operating arrangement with an authorized adult business representative.
3. Build a transactional migration path from existing JSON order records only after backups and staging validation. Do not automatically mark legacy orders as collected.
4. Implement trusted provider verification and immutable evidence handling.
5. Connect allocation eligibility to the AI Pay core only when collection evidence and agent assignment are both verified.
6. Add integration tests against PostgreSQL, including duplicate event, replay, partial collection, over/under collection, reversal, and multi-merchant order cases.

## Safety boundary

This migration is schema-only. It does not change production data, migrate legacy orders, expose new endpoints, or enable live money movement. Allocation readiness and collection confirmation are not payout authorization. Generic request transitions remain unable to set provider terminal outcomes.
