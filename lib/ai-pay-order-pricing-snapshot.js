"use strict";

const VERSION = "coc-order-pricing-v1";

function fail(message, code) {
  throw Object.assign(new Error(message), { code });
}

function toMinor(value, field) {
  const amount = Number(value);
  const minor = Math.round(amount * 100);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(minor)) {
    fail("Invalid pricing component: " + field, "INVALID_PRICING_COMPONENT");
  }
  return minor;
}

function safeAdd(values, code = "PRICING_RECONCILIATION_FAILED") {
  let sum = 0;
  for (const value of values) {
    sum += value;
    if (!Number.isSafeInteger(sum)) fail("Pricing amount exceeds the safe integer range.", code);
  }
  return sum;
}

/**
 * Captures the server-calculated checkout breakdown. This is an audit snapshot,
 * not a merchant payout allocation: it deliberately does not decide who owns
 * delivery/service fees or how much a merchant should receive.
 */
function buildOrderPricingSnapshot({ merchantType, merchantId, items, foodSubtotal, takeawayFee, subtotal, deliveryFee, roomDeliveryFee, paymentFee, total, currency = "NGN" }) {
  if (!["restaurant", "business"].includes(merchantType) || typeof merchantId !== "string" || !merchantId.trim()) {
    fail("A verified merchant identity is required.", "INVALID_MERCHANT");
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 31) {
    fail("Valid server-priced items are required.", "INVALID_ITEMS");
  }
  const lineItems = items.map(item => {
    if (!item || typeof item.id !== "string" || !item.id.trim() ||
        typeof item.name !== "string" || !item.name.trim() ||
        !Number.isSafeInteger(item.qty) || item.qty < 1 || item.qty > 20) {
      fail("Invalid server-priced line item.", "INVALID_LINE_ITEM");
    }
    const unitPriceMinor = toMinor(item.price, "item.price");
    if (unitPriceMinor <= 0) fail("Item price must be positive.", "INVALID_LINE_ITEM");
    const lineTotalMinor = unitPriceMinor * item.qty;
    if (!Number.isSafeInteger(lineTotalMinor)) fail("Line total exceeds the safe integer range.", "INVALID_LINE_ITEM");
    return Object.freeze({ itemId: item.id, name: item.name, quantity: item.qty, unitPriceMinor, lineTotalMinor });
  });
  const components = {
    foodSubtotalMinor: toMinor(foodSubtotal, "foodSubtotal"),
    takeawayFeeMinor: toMinor(takeawayFee, "takeawayFee"),
    subtotalMinor: toMinor(subtotal, "subtotal"),
    deliveryFeeMinor: toMinor(deliveryFee, "deliveryFee"),
    roomDeliveryFeeMinor: toMinor(roomDeliveryFee, "roomDeliveryFee"),
    studentServiceFeeMinor: toMinor(paymentFee, "paymentFee"),
    orderTotalMinor: toMinor(total, "total")
  };
  if (!/^[A-Z]{3}$/.test(String(currency))) fail("Invalid currency.", "INVALID_CURRENCY");
  const lineSum = safeAdd(lineItems.map(item => item.lineTotalMinor));
  const expectedTotal = safeAdd([
    components.subtotalMinor,
    components.deliveryFeeMinor,
    components.roomDeliveryFeeMinor,
    components.studentServiceFeeMinor
  ]);
  const expectedSubtotal = safeAdd([components.foodSubtotalMinor, components.takeawayFeeMinor]);
  if (lineSum !== components.subtotalMinor ||
      expectedTotal !== components.orderTotalMinor ||
      expectedSubtotal !== components.subtotalMinor) {
    fail("Checkout pricing components do not reconcile.", "PRICING_RECONCILIATION_FAILED");
  }
  return Object.freeze({
    version: VERSION,
    currency: String(currency),
    merchant: Object.freeze({ type: merchantType, id: merchantId.trim() }),
    lineItems: Object.freeze(lineItems),
    components: Object.freeze(components),
    payoutAllocationCreated: false,
    payoutAmountDetermined: false
  });
}

module.exports = { VERSION, buildOrderPricingSnapshot };
