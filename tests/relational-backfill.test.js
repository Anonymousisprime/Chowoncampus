"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  minor, normalizeOrderStatus, paymentStatus, stableMerchantStatus
} = require("../scripts/backfill-relational");

test("money conversion stores whole naira as integer kobo", () => {
  assert.equal(minor(2500), 250000);
  assert.equal(minor("199.50"), 19950);
  assert.equal(minor(-1), 0);
  assert.equal(minor("not-money"), 0);
});

test("legacy order statuses map to stable relational statuses", () => {
  assert.equal(normalizeOrderStatus("Awaiting payment"), "awaiting_payment");
  assert.equal(normalizeOrderStatus("Awaiting admin approval"), "awaiting_review");
  assert.equal(normalizeOrderStatus("Preparing"), "preparing");
  assert.equal(normalizeOrderStatus("Ready for pickup"), "ready");
  assert.equal(normalizeOrderStatus("Out for delivery"), "out_for_delivery");
  assert.equal(normalizeOrderStatus("Completed"), "completed");
  assert.equal(normalizeOrderStatus("Cancelled"), "cancelled");
});

test("payment state preserves confirmation and receipt-review distinctions", () => {
  assert.equal(paymentStatus({ paymentStatus: "Paid — bank transfer verified" }), "confirmed");
  assert.equal(paymentStatus({ paymentReceiptEncrypted: "encrypted" }), "receipt_uploaded");
  assert.equal(paymentStatus({ paymentRequestExpiredAt: "2026-12-11T00:00:00Z" }), "expired");
  assert.equal(paymentStatus({ status: "Cancelled" }), "rejected");
  assert.equal(paymentStatus({}), "pending");
});

test("merchant state maps business approval and suspension without promoting pending businesses", () => {
  assert.equal(stableMerchantStatus({ status: "approved" }, "business"), "active");
  assert.equal(stableMerchantStatus({ status: "pending" }, "business"), "pending");
  assert.equal(stableMerchantStatus({ status: "rejected" }, "business"), "rejected");
  assert.equal(stableMerchantStatus({ suspended: true, status: "approved" }, "business"), "suspended");
  assert.equal(stableMerchantStatus({}, "restaurant"), "pending");
  assert.equal(stableMerchantStatus({ vendorVerification: {
    status: "approved", identityStatus: "verified", businessStatus: "verified", settlementStatus: "verified"
  } }, "restaurant"), "active");
});
