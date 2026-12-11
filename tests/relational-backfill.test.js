"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  minor, normalizeOrderStatus, paymentStatus, stableMerchantStatus, safeProfile, safeOrderData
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

test("relational profile snapshots do not duplicate credentials or private document payloads", () => {
  const profile = safeProfile({
    id: "merchant-1", name: "Test Merchant", username: "merchant-login",
    passwordSalt: "salt", passwordHash: "hash", documents: [{ encrypted: "secret" }],
    paymentAccountEncrypted: "ciphertext", products: [{ id: "item-1" }]
  });
  assert.equal(profile.name, "Test Merchant");
  assert.equal("username" in profile, false);
  assert.equal("passwordSalt" in profile, false);
  assert.equal("passwordHash" in profile, false);
  assert.equal("documents" in profile, false);
  assert.equal("paymentAccountEncrypted" in profile, false);
  assert.equal("products" in profile, false);
});

test("order snapshots omit encrypted receipts and inline image payloads", () => {
  const snapshot = safeOrderData({
    id: "order-1", paymentReceiptEncrypted: "encrypted-receipt",
    paymentReceiptHistory: [{ encrypted: "old-receipt" }],
    paymentBankAccountEncrypted: "encrypted-account",
    items: [{ id: "meal-1", name: "Jollof", imageUrl: "data:image/png;base64,AAAA" }]
  });
  assert.equal("paymentReceiptEncrypted" in snapshot, false);
  assert.equal("paymentReceiptHistory" in snapshot, false);
  assert.equal("paymentBankAccountEncrypted" in snapshot, false);
  assert.equal(snapshot.items[0].name, "Jollof");
  assert.equal("imageUrl" in snapshot.items[0], false);
  assert.equal(snapshot.items[0].legacyImageRemainsInAppStore, true);
});
