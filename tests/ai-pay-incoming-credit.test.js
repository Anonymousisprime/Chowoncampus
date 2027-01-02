"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeIncomingCredit, evaluateIncomingCredit } = require("../lib/ai-pay-incoming-credit");

const evidenceInput = (patch = {}) => ({
  eventId: "bank-event-001", transactionId: "bank-tx-001", paymentReference: "COC-ORDER-001",
  destinationFingerprint: "hmac:restaurant-account-v3", amountMinor: 275000, currency: "NGN",
  status: "credited", occurredAt: "2027-01-02T08:00:00.000Z", ...patch
});
const intent = (patch = {}) => ({
  orderId: "COC-ORDER-001", paymentReference: "COC-ORDER-001",
  destinationFingerprint: "hmac:restaurant-account-v3", amountMinor: 275000, currency: "NGN",
  createdAt: "2027-01-02T07:55:00.000Z", expiresAt: "2027-01-02T08:05:00.000Z", ...patch
});

test("confirms a matching incoming credit to the approved restaurant account", () => {
  const result = evaluateIncomingCredit({ paymentIntent: intent(), evidence: normalizeIncomingCredit(evidenceInput()) });
  assert.equal(result.paymentConfirmed, true);
  assert.equal(result.code, "incoming_credit_confirmed");
  assert.equal(result.transactionId, "bank-tx-001");
});

test("does not confirm a pending credit even when all other fields match", () => {
  const result = evaluateIncomingCredit({ paymentIntent: intent(), evidence: normalizeIncomingCredit(evidenceInput({ status: "pending" })) });
  assert.equal(result.accepted, true);
  assert.equal(result.paymentConfirmed, false);
  assert.equal(result.code, "credit_pending");
});

test("rejects mismatched amount, currency, reference and destination account", () => {
  const cases = [
    ["amount_mismatch", { amountMinor: 275001 }],
    ["currency_mismatch", { currency: "USD" }],
    ["payment_reference_mismatch", { paymentReference: "OTHER" }],
    ["destination_account_mismatch", { destinationFingerprint: "hmac:other-account" }]
  ];
  for (const [code, patch] of cases) {
    const evidence = normalizeIncomingCredit(evidenceInput(patch));
    assert.equal(evaluateIncomingCredit({ paymentIntent: intent(), evidence }).code, code);
  }
});

test("rejects credits outside the payment reference validity window", () => {
  const early = normalizeIncomingCredit(evidenceInput({ occurredAt: "2027-01-02T07:54:59.000Z" }));
  const late = normalizeIncomingCredit(evidenceInput({ occurredAt: "2027-01-02T08:05:01.000Z" }));
  assert.equal(evaluateIncomingCredit({ paymentIntent: intent(), evidence: early }).code, "credit_before_payment_intent");
  assert.equal(evaluateIncomingCredit({ paymentIntent: intent(), evidence: late }).code, "payment_intent_expired");
});

test("does not treat failed or reversed incoming credits as payment", () => {
  for (const status of ["failed", "reversed"]) {
    const result = evaluateIncomingCredit({ paymentIntent: intent(), evidence: normalizeIncomingCredit(evidenceInput({ status })) });
    assert.equal(result.paymentConfirmed, false);
  }
});

test("rejects malformed or unsafe evidence fields", () => {
  for (const patch of [{ amountMinor: 1.5 }, { amountMinor: Number.MAX_SAFE_INTEGER + 1 }, { currency: "naira" }, { status: "maybe" }, { occurredAt: "bad-date" }, { transactionId: "" }]) {
    assert.throws(() => normalizeIncomingCredit(evidenceInput(patch)));
  }
});

test("100 distinct incoming credits are independently matched without cross-order confirmation", async () => {
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => {
    const reference = "COC-ORDER-" + String(i).padStart(3, "0");
    const account = "hmac:restaurant-" + i;
    const paymentIntent = intent({ orderId: reference, paymentReference: reference, destinationFingerprint: account, amountMinor: 10000 + i });
    const evidence = normalizeIncomingCredit(evidenceInput({ eventId: "evt-" + i, transactionId: "tx-" + i, paymentReference: reference, destinationFingerprint: account, amountMinor: 10000 + i }));
    return Promise.resolve(evaluateIncomingCredit({ paymentIntent, evidence }));
  }));
  assert.equal(results.length, 100);
  assert.ok(results.every(result => result.paymentConfirmed === true));
});
