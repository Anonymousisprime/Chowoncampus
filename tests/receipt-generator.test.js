"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildCustomerOrderReceiptHtml, escapeHtml } = require("../lib/receipt-generator");

const paidOrder = {
  orderNumber: "COC-123-ABC",
  paidAt: "2026-12-30T10:00:00.000Z",
  customerName: "Ada Student",
  restaurantName: "Campus Kitchen",
  paymentMethod: "bank_transfer",
  items: [{ name: "Jollof rice", qty: 2, price: 2500 }],
  subtotal: 5200,
  deliveryFee: 300,
  roomDeliveryFee: 100,
  paymentFee: 50,
  total: 5650
};

test("generates a printable receipt only with confirmed payment", () => {
  const html = buildCustomerOrderReceiptHtml(paidOrder, { paymentConfirmed: true });
  assert.match(html, /COC-R-COC-123-ABC/);
  assert.match(html, /PAID/);
  assert.match(html, /Jollof rice/);
  assert.match(html, /Total paid/);
  assert.match(html, /Print \/ Save as PDF/);
});

test("refuses to issue a paid receipt when payment is unconfirmed", () => {
  assert.throws(() => buildCustomerOrderReceiptHtml(paidOrder), /only be generated after payment is confirmed/);
  assert.throws(() => buildCustomerOrderReceiptHtml(paidOrder, { paymentConfirmed: false }), /only be generated after payment is confirmed/);
});

test("escapes user-controlled receipt fields", () => {
  const html = buildCustomerOrderReceiptHtml({
    ...paidOrder,
    customerName: '<img src=x onerror=alert(1)>',
    restaurantName: 'Kitchen & "Sons"',
    items: [{ name: '<script>alert(1)</script>', qty: 1, price: 100 }],
    subtotal: 100, deliveryFee: 0, roomDeliveryFee: 0, paymentFee: 0, total: 100
  }, { paymentConfirmed: true });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.equal(escapeHtml('"&'), '&quot;&amp;');
});

test("rejects invalid line items and missing payment metadata", () => {
  assert.throws(() => buildCustomerOrderReceiptHtml({ ...paidOrder, paidAt: null }, { paymentConfirmed: true }), /paid date/);
  assert.throws(() => buildCustomerOrderReceiptHtml({ ...paidOrder, items: [{ name: "Rice", qty: 0, price: 200 } ] }, { paymentConfirmed: true }), /line item values are invalid/);
});

test("rejects malformed payment timestamps instead of printing Invalid Date", () => {
  assert.throws(
    () => buildCustomerOrderReceiptHtml({ ...paidOrder, paidAt: "not-a-date" }, { paymentConfirmed: true }),
    /payment date is invalid/
  );
  const { buildAiPayPayoutReceiptHtml } = require("../lib/receipt-generator");
  assert.throws(() => buildAiPayPayoutReceiptHtml({
    id: "TR-101", status: "paid", providerVerified: true,
    providerTransactionId: "PROVIDER-REF-101", paidAt: "not-a-date",
    merchantName: "Campus Kitchen", amountMinor: 5000
  }), /payment date is invalid/);
});

test("AI Pay payout receipt requires provider-confirmed paid transfer evidence", () => {
  const { buildAiPayPayoutReceiptHtml } = require("../lib/receipt-generator");
  const transfer = {
    id: "TR-100", status: "paid", providerVerified: true,
    providerTransactionId: "PROVIDER-REF-100", paidAt: "2026-12-30T10:00:00.000Z",
    merchantName: "Campus Kitchen", amountMinor: 875000
  };
  const html = buildAiPayPayoutReceiptHtml(transfer);
  assert.match(html, /PROVIDER-CONFIRMED PAYOUT/);
  assert.match(html, /₦8,750\.00/);
  assert.match(html, /PROVIDER-REF-100/);
  assert.throws(() => buildAiPayPayoutReceiptHtml({ ...transfer, status: "pending" }), /only be generated after provider-confirmed payment/);
  assert.throws(() => buildAiPayPayoutReceiptHtml({ ...transfer, providerVerified: false }), /only be generated after provider-confirmed payment/);
});

test("FoodBack order receipt uses its admin approval timestamp", () => {
  const html = buildCustomerOrderReceiptHtml({
    ...paidOrder, paidAt: null, approvedAt: "2026-12-30T10:00:00.000Z", paymentMethod: "foodback"
  }, { paymentConfirmed: true });
  assert.match(html, /FoodBack/);
  assert.match(html, /PAYMENT DATE/);
});
