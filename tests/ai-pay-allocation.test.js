"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAllocationDrafts } = require("../lib/ai-pay-allocation");

const trusted = [
  { merchantType: "restaurant", merchantId: "R-1", amountMinor: 120000 },
  { merchantType: "business", merchantId: "B-2", amountMinor: 45000 }
];

test("builds draft allocations only when proposals exactly match trusted server totals", () => {
  const result = buildAllocationDrafts({
    orderId: "ORD-1", calculationVersion: "pricing-v1",
    trustedMerchantTotals: trusted, proposedAllocations: trusted
  });
  assert.equal(result.length, 2);
  assert.equal(result[0].allocationStatus, "draft");
  assert.equal(result[0].merchantPayableMinor, 120000);
  assert.equal(result[1].merchantId, "B-2");
});

test("rejects a caller-proposed amount that differs from trusted server totals", () => {
  assert.throws(() => buildAllocationDrafts({
    orderId: "ORD-1", calculationVersion: "pricing-v1",
    trustedMerchantTotals: trusted,
    proposedAllocations: [{ ...trusted[0], amountMinor: 1 }, trusted[1]]
  }), error => error.code === "ALLOCATION_AMOUNT_MISMATCH");
});

test("rejects missing, duplicate, or additional merchants", () => {
  for (const proposedAllocations of [
    [trusted[0]],
    [trusted[0], trusted[0]],
    [...trusted, { merchantType: "restaurant", merchantId: "R-3", amountMinor: 5 }]
  ]) {
    assert.throws(() => buildAllocationDrafts({
      orderId: "ORD-1", calculationVersion: "pricing-v1",
      trustedMerchantTotals: trusted, proposedAllocations
    }));
  }
});

test("rejects invalid amounts and never marks a draft ready", () => {
  assert.throws(() => buildAllocationDrafts({
    orderId: "ORD-1", calculationVersion: "pricing-v1",
    trustedMerchantTotals: [{ ...trusted[0], amountMinor: 0 }],
    proposedAllocations: [{ ...trusted[0], amountMinor: 0 }]
  }));
  const result = buildAllocationDrafts({
    orderId: "ORD-1", calculationVersion: "pricing-v1",
    trustedMerchantTotals: trusted, proposedAllocations: trusted
  });
  assert.ok(result.every(row => row.allocationStatus === "draft"));
});
