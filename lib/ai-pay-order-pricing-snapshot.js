"use strict";

const VERSION = "coc-order-pricing-v1";

function toMinor(value, field) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(Math.round(amount * 100))) {
    throw Object.assign(new Error("Invalid pricing component: " + field), { code: "INVALID_PRICING_COMPONENT" });
  }
  return Math.round(amount * 100);
}

/**
 * Captures the server-calculated checkout breakdown. This is an audit snapshot,
 * not a merchant payout allocation: it deliberately does not decide who owns
 * delivery/service fees or how much a merchant should receive.
 */
function buildOrderPricingSnapshot({ merchantType, merchantId, items, foodSubtotal, takeawayFee, subtotal, deliveryFee, roomDeliveryFee, paymentFee, total, currency = "NGN" }) {
  if (!["restaurant", "business"].includes(merchantType) || typeof merchantId !== "string" || !merchantId.trim()) {
    throw Object.assign(new Error("A verified merchant identity is required."), { code: "INVALID_MERCHANT" });
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 31) {
    throw Object.assign(new Error("Valid server-priced items are required."), { code: "INVALID_ITEMS" });
  }
  const lineItems = items.map(item => {
    if (!item || typeof item.id !== "string" || typeof item.name !== "string" ||
        !Number.isSafeInteger(item.qty) || item.qty < 1 || item.qty > 20) {
      throw Object.assign(new Error("Invalid server-priced line item."), { code: "INVALID_LINE_ITEM" });
    }
    const unitPriceMinor = toMinor(item.price, "item.price");
    if (unitPriceMinor <= 0) throw Object.assign(new Error("Item price must be positive."), { code: "INVALID_LINE_ITEM" });
    return Object.freeze({
      itemId: item.id,
      name: item.name,
      quantity: item.qty,
      unitPriceMinor,
      lineTotalMinor: unitPriceMinor * item.qty
    });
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
  if (!/^[A-Z]{3}$/.test(String(currency))) throw Object.assign(new Error("Invalid currency."), { code: "INVALID_CURRENCY" });
  const lineSum = lineItems.reduce((sum, item) => sum + item.lineTotalMinor, 0);
  if (lineSum !== components.subtotalMinor ||
      components.subtotalMinor + components.deliveryFeeMinor + components.roomDeliveryFeeMinor + components.studentServiceFeeMinor !== components.orderTotalMinor ||
      components.foodSubtotalMinor + components.takeawayFeeMinor !== components.subtotalMinor) {
    throw Object.assign(new Error("Checkout pricing components do not reconcile."), { code: "PRICING_RECONCILIATION_FAILED" });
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
