"use strict";

// Validates incoming student-to-merchant bank credits. It does not connect to a
// bank or accept screenshots; a provider-specific adapter must authenticate and
// normalize trusted bank feed/webhook/status-enquiry evidence first.

const FINAL_CREDIT_STATUSES = new Set(["credited", "posted", "successful"]);
const ALL_STATUSES = new Set(["pending", "credited", "posted", "successful", "failed", "reversed"]);

function requiredText(value, label, max = 180) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + " is invalid.");
  }
  return value.trim();
}

function normalizeIncomingCredit(input) {
  if (!input || typeof input !== "object") throw new TypeError("Incoming credit evidence is required.");
  const amountMinor = Number(input.amountMinor);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new TypeError("Credit amount must be a positive integer in minor units.");
  const currency = requiredText(input.currency, "Currency", 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError("Currency must be a three-letter code.");
  const status = requiredText(input.status, "Credit status", 20).toLowerCase();
  if (!ALL_STATUSES.has(status)) throw new TypeError("Credit status is not supported.");
  const occurredAt = new Date(input.occurredAt);
  if (!Number.isFinite(occurredAt.getTime())) throw new TypeError("Credit timestamp is invalid.");
  return Object.freeze({
    eventId: requiredText(input.eventId, "Provider event ID"),
    transactionId: requiredText(input.transactionId, "Bank transaction ID"),
    paymentReference: requiredText(input.paymentReference, "Payment reference", 120),
    destinationFingerprint: requiredText(input.destinationFingerprint, "Destination account fingerprint", 256),
    amountMinor, currency, status, occurredAt: occurredAt.toISOString()
  });
}

function evaluateIncomingCredit({ paymentIntent, evidence }) {
  const reject = code => Object.freeze({ accepted: false, paymentConfirmed: false, code });
  if (!paymentIntent || !evidence) return reject("missing_records");
  if (!Number.isSafeInteger(paymentIntent.amountMinor) || paymentIntent.amountMinor <= 0) return reject("invalid_expected_amount");
  if (evidence.amountMinor !== paymentIntent.amountMinor) return reject("amount_mismatch");
  if (String(paymentIntent.currency || "").toUpperCase() !== evidence.currency) return reject("currency_mismatch");
  if (String(paymentIntent.paymentReference || "") !== evidence.paymentReference) return reject("payment_reference_mismatch");
  if (String(paymentIntent.destinationFingerprint || "") !== evidence.destinationFingerprint) return reject("destination_account_mismatch");
  const createdAt = Date.parse(paymentIntent.createdAt);
  const occurredAt = Date.parse(evidence.occurredAt);
  if (!Number.isFinite(createdAt) || occurredAt < createdAt) return reject("credit_before_payment_intent");
  if (paymentIntent.expiresAt) {
    const expiresAt = Date.parse(paymentIntent.expiresAt);
    if (!Number.isFinite(expiresAt) || occurredAt > expiresAt) return reject("payment_intent_expired");
  }
  if (!FINAL_CREDIT_STATUSES.has(evidence.status)) {
    return Object.freeze({ accepted: true, paymentConfirmed: false, code: evidence.status === "reversed" ? "credit_reversed" : evidence.status === "failed" ? "credit_failed" : "credit_pending" });
  }
  return Object.freeze({
    accepted: true, paymentConfirmed: true, code: "incoming_credit_confirmed",
    transactionId: evidence.transactionId, eventId: evidence.eventId,
    amountMinor: evidence.amountMinor, currency: evidence.currency,
    confirmedAt: evidence.occurredAt
  });
}

module.exports = { normalizeIncomingCredit, evaluateIncomingCredit };
