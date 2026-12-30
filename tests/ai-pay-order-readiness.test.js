"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { inspectOrderForAiPay } = require("../lib/ai-pay-order-readiness");

test("legacy order without persisted allocations is blocked without inferring a payout", () => {
  const result = inspectOrderForAiPay({
    id: "ORD-1",
    restaurantId: "REST-1",
    assignedAgentId: "AG-1",
    items: [{ name: "Rice", price: 2500, quantity: 1 }],
    paymentReceipt: { uploaded: true },
    status: "Paid"
  });
  assert.equal(result.eligibleForRequest, false);
  assert.ok(result.blockers.includes("merchant_allocations_missing"));
  assert.ok(result.blockers.includes("provider_confirmed_collection_missing"));
  assert.ok(result.blockers.includes("authoritative_payable_amount_missing") === false);
  assert.equal(result.allocationCount, 0);
});

test("merchant allocation and receipt upload alone do not confirm platform collection", () => {
  const result = inspectOrderForAiPay({
    id: "ORD-2",
    assignedAgentId: "AG-1",
    status: "Paid",
    aiPayAllocations: [{
      id: "ALLOC-1", merchantType: "restaurant", merchantId: "REST-1",
      payableAmountMinor: 250000, calculationVersion: "v1"
    }],
    paymentReceipt: { uploaded: true }
  });
  assert.equal(result.eligibleForRequest, false);
  assert.ok(result.blockers.includes("provider_confirmed_collection_missing"));
  assert.equal(result.merchantCount, 1);
});

test("complete server-persisted allocation and provider evidence pass the read-only gate", () => {
  const result = inspectOrderForAiPay({
    id: "ORD-3",
    assignedAgentId: "AG-1",
    status: "Paid",
    aiPayAllocations: [{
      id: "ALLOC-3", merchantType: "restaurant", merchantId: "REST-3",
      payableAmountMinor: 250000, calculationVersion: "v2",
      allocationStatus: "ready", beneficiaryApproved: true
    }],
    aiPayCollectionEvidence: {
      status: "confirmed", providerVerified: true, provider: "approved-provider",
      providerTransactionId: "TX-3", providerEventId: "EV-3",
      evidenceDigest: "sha256:example", verifiedAt: "2026-12-30T10:00:00.000Z"
    }
  });
  assert.equal(result.eligibleForRequest, true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.collectionConfirmed, true);
});

test("invalid allocation amount and blocked order are reported without mutation", () => {
  const order = {
    id: "ORD-4", assignedAgentId: "AG-1", status: "Disputed",
    aiPayAllocations: [{
      id: "ALLOC-4", merchantType: "restaurant", merchantId: "REST-4",
      payableAmountMinor: 0, calculationVersion: "v1"
    }]
  };
  const before = JSON.stringify(order);
  const result = inspectOrderForAiPay(order);
  assert.equal(result.eligibleForRequest, false);
  assert.ok(result.blockers.includes("authoritative_payable_amount_missing"));
  assert.ok(result.blockers.includes("order_blocked"));
  assert.equal(JSON.stringify(order), before);
});

test("missing order returns a safe blocked result", () => {
  const result = inspectOrderForAiPay(null);
  assert.equal(result.eligibleForRequest, false);
  assert.deepEqual(result.blockers, ["order_not_found"]);
});


test("persisted allocation must be ready and have an active approved beneficiary", () => {
  const result = inspectOrderForAiPay({
    id: "ORD-5", assignedAgentId: "AG-1", status: "Paid",
    aiPayAllocations: [{
      id: "ALLOC-5", merchantType: "restaurant", merchantId: "REST-5",
      payableAmountMinor: 20000, calculationVersion: "v1",
      allocationStatus: "draft", beneficiaryApproved: false
    }],
    aiPayCollectionEvidence: null
  });
  assert.ok(result.blockers.includes("allocation_not_ready"));
  assert.ok(result.blockers.includes("approved_merchant_beneficiary_missing"));
  assert.ok(result.blockers.includes("provider_confirmed_collection_missing"));
});

test("an allocation with an existing payout request cannot pass readiness", () => {
  const result = inspectOrderForAiPay({
    id: "ORD-6", assignedAgentId: "AG-1", status: "Paid",
    aiPayAllocations: [{
      id: "ALLOC-6", merchantType: "restaurant", merchantId: "REST-6",
      payableAmountMinor: 20000, calculationVersion: "v1",
      allocationStatus: "ready", beneficiaryApproved: true, existingRequestId: "REQ-6"
    }],
    aiPayCollectionEvidence: {
      status: "confirmed", providerVerified: true, provider: "test",
      providerTransactionId: "TX-6", providerEventId: "EV-6",
      evidenceDigest: "sha256:test", verifiedAt: "2026-12-30T10:00:00.000Z"
    }
  });
  assert.equal(result.eligibleForRequest, false);
  assert.ok(result.blockers.includes("payout_request_already_exists"));
});


test("collection currency must match every merchant allocation", () => {
  const result = inspectOrderForAiPay({
    id: "ORD-7", assignedAgentId: "AG-1", status: "Paid",
    aiPayAllocations: [{
      id: "ALLOC-7", merchantType: "restaurant", merchantId: "REST-7",
      payableAmountMinor: 10000, currency: "USD", calculationVersion: "v1",
      allocationStatus: "ready", beneficiaryApproved: true
    }],
    aiPayCollectionEvidence: {
      status: "confirmed", providerVerified: true, provider: "test",
      providerTransactionId: "TX-7", providerEventId: "EV-7",
      evidenceDigest: "sha256:test", verifiedAt: "2026-12-30T10:00:00.000Z",
      currency: "NGN"
    }
  });
  assert.ok(result.blockers.includes("collection_currency_mismatch"));
});
