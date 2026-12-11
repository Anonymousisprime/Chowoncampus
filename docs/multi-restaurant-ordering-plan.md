# ChowOnCampus Multi-Restaurant Ordering — Implementation Plan

## Decision

Implement Option C: students may place a single-restaurant order or combine items from multiple restaurants in one checkout.

## Existing application findings

- The current student cart in `public/app.js` rejects items from a second restaurant and asks the student to clear the cart.
- The current `POST /api/orders` handler in `server.js` accepts one `restaurantId` (or one `businessId`) and validates every item against that one merchant's menu.
- Current bank-transfer verification, receipt handling, order status, restaurant dashboard and dispatch flows are built around one merchant per order.
- The current application uses its existing storage helpers in `server.js`; it is not currently using the selected Neon branch as its order database. The selected Neon branch's `public` schema was inspected and has no application tables.

## Target order model

A student submits one parent order. The system creates one child restaurant order for each participating restaurant.

### Parent order

Owns:
- student and delivery details
- one checkout/payment request
- combined item subtotal and fees
- overall order status and customer-facing order number
- parent-level idempotency key
- parent-level delivery tracking

### Restaurant sub-orders

Each child owns:
- one restaurant ID and restaurant name snapshot
- only that restaurant's validated items
- its own preparation/ready/collection status
- its own collection verification details
- the amount payable to that restaurant
- audit history

A single-restaurant checkout is represented by a parent with exactly one child. This avoids maintaining two separate checkout implementations.

## Checkout and pricing rules

- Validate every cart item against the current menu of the restaurant attached to that item. Never trust client-supplied prices or restaurant names.
- Reject unavailable, offline, paused, unapproved or payment-unready merchants before creating any order.
- Calculate food subtotal from server-side prices.
- Retain the existing 1% student service fee on the eligible food subtotal.
- Retain the existing gate/room delivery rules and current campus delivery quote logic.
- Retain the existing required takeaway packaging rule for food orders, but calculate it per restaurant sub-order where applicable and show the combined total clearly.
- Multi-restaurant surcharge: do not introduce a charge until the owner confirms its amount and calculation rule.
- FoodBack remains full-order only and requires Ultimate Admin review. Do not allow partial FoodBack redemption.
- Bank transfer should use one parent checkout/payment request. Do not ask students to make separate transfers to each restaurant.

## Payment and settlement safety

The current bank-transfer flow verifies money against one merchant's bank account. A combined order cannot safely be released by simply selecting one restaurant's bank account.

Before multi-restaurant bank transfer is enabled, implement an explicit settlement design:
1. Student transfers the combined amount to the approved ChowOnCampus collection account or other owner-approved central collection arrangement.
2. An authorized verifier confirms actual bank credit for the full parent order.
3. The system marks the parent payment as verified and records the allocation ledger for every restaurant child.
4. The Ultimate Admin/authorized operations process settles each restaurant's amount and records proof/reference.
5. Agents must not be instructed to pay restaurants out of pocket or carry untracked cash. If agent-mediated settlement is retained, it must have an auditable float, receipt, amount, and confirmation workflow approved by the owner.
6. If the payment is short, duplicated, disputed or reversed, keep all child orders blocked and flag the parent for review.

No restaurant child may begin preparation until the parent payment is verified and the release policy is satisfied.

## Dispatch and delivery

- Create one collection task per restaurant child.
- Dispatch may group restaurant pickups for one agent only when route, capacity, timing and room-delivery eligibility allow it.
- Otherwise assign separate agents while retaining one parent order for the student.
- Each restaurant confirms its handover to the collecting agent.
- The student-facing parent order is delivered only when all required child collections and delivery handovers are complete.
- The student receives one final handover confirmation flow, while each child keeps its own operational audit trail.

## Failure handling

- If a restaurant becomes unavailable before payment, block checkout and ask the student to replace that item or remove that restaurant's items.
- If a restaurant cannot fulfil after payment, mark only that child as blocked/cancelled, alert the student and Ultimate Admin, and create a tracked refund/credit decision. Never silently remove items or mark the parent delivered.
- Do not automatically refund or change wallet balances without an authorized, auditable decision.
- Parent status is derived from child statuses; it must not overwrite more detailed child status.

## Proposed relational schema for Neon (not yet applied)

- `orders`: parent checkout, student, delivery, totals, payment status, idempotency key.
- `restaurant_orders`: one row per merchant child, parent FK, restaurant FK, subtotal, packaging, settlement status, preparation status.
- `order_items`: child FK, menu item FK, immutable item name/price snapshot, quantity.
- `payments`: parent payment attempt, method, reference, receipt metadata, verification decision and audit.
- `restaurant_settlements`: child FK, amount due, amount paid, settlement reference, status and verifier.
- `deliveries`: parent/child linkage, agent, pickup/dropoff status, verification and timestamps.
- `order_events`: append-only parent/child operational history.

Use foreign keys, indexes on parent/merchant/status/created_at, unique idempotency keys, and database transactions for parent + children + items. Store money as integer minor units (NGN kobo) or integer naira consistently; do not mix formats.

## Implementation phases

1. **Storage and contract:** choose the authoritative database. Migrate existing single-merchant records safely before switching from current file-backed storage to Neon.
2. **Backend parent/child order creation:** transactionally validate all merchants and create parent, children and item snapshots.
3. **Student cart and checkout:** allow multiple restaurants; group items by restaurant; show combined costs and per-restaurant subtotals.
4. **Payment:** parent-level receipt, verification and idempotency; no premature order number or handover code.
5. **Restaurant dashboard:** show only each restaurant's child orders and own items.
6. **Agent dispatch:** multiple pickups, grouped or separate agents, and one parent delivery view.
7. **Ultimate Admin:** parent/child payment, settlement, exception and refund audit.
8. **Tests:** one-merchant compatibility, multiple merchants, duplicate retries, stale prices, offline merchants, payment expiry, partial fulfilment, concurrent orders and agent assignment.

## Safety and rollout constraints

- Work on `feature/multi-restaurant-ordering` only.
- Do not merge to `main`, deploy, change Render environment variables, or apply Neon migrations without explicit approval.
- Keep existing production checkout behavior unchanged until the full parent/child flow and settlement controls are tested.
- Never expose database credentials or payment secrets in logs or client responses.
