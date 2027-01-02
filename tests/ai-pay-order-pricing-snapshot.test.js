"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildOrderPricingSnapshot, VERSION } = require("../lib/ai-pay-order-pricing-snapshot");

const input = {
  merchantType: "restaurant", merchantId: "REST-1",
  items: [{ id: "rice", name: "Jollof rice", price: 1500, qty: 2 }, { id: "pack", name: "Packaging", price: 200, qty: 1 }],
  foodSubtotal: 3000, takeawayFee: 200, subtotal: 3200,
  deliveryFee: 399, roomDeliveryFee: 0, paymentFee: 30, total: 3629
};

test("captures reconciled server-priced checkout components in integer kobo", () => {
  const result = buildOrderPricingSnapshot(input);
  assert.equal(result.version, VERSION);
  assert.equal(result.components.orderTotalMinor, 362900);
  assert.equal(result.lineItems[0].lineTotalMinor, 300000);
  assert.equal(result.payoutAllocationCreated, false);
  assert.equal(result.payoutAmountDetermined, false);
});

test("rejects totals that do not reconcile", () => {
  assert.throws(() => buildOrderPricingSnapshot({ ...input, total: 4000 }), error => error.code === "PRICING_RECONCILIATION_FAILED");
});

test("rejects untrusted or malformed item values", () => {
  assert.throws(() => buildOrderPricingSnapshot({ ...input, items: [{ id: "x", name: "x", price: 10, qty: 0 }] }));
  assert.throws(() => buildOrderPricingSnapshot({ ...input, merchantType: "unknown" }));
});

test("rejects unsafe integer overflow in line totals and aggregate totals", () => {
  assert.throws(() => buildOrderPricingSnapshot({ ...input, items: [{ id: "huge", name: "Huge", price: 90071992547409, qty: 2 }] }), error => error.code === "INVALID_LINE_ITEM");
  assert.throws(() => buildOrderPricingSnapshot({ ...input, total: 90071992547409, deliveryFee: 90071992547409 }), error => error.code === "PRICING_RECONCILIATION_FAILED");
});

test("rejects blank item identifiers and names", () => {
  assert.throws(() => buildOrderPricingSnapshot({ ...input, items: [{ id: " ", name: "Rice", price: 10, qty: 1 }] }), error => error.code === "INVALID_LINE_ITEM");
  assert.throws(() => buildOrderPricingSnapshot({ ...input, items: [{ id: "rice", name: " ", price: 10, qty: 1 }] }), error => error.code === "INVALID_LINE_ITEM");
});

test("does not silently round invalid currency or negative components", () => {
  assert.throws(() => buildOrderPricingSnapshot({ ...input, currency: "N" }), error => error.code === "INVALID_CURRENCY");
  assert.throws(() => buildOrderPricingSnapshot({ ...input, deliveryFee: -1 }));
});
