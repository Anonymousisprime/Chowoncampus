"use strict";

// Provider-neutral evidence validation. This module deliberately has no method
// for initiating a transfer and cannot mark an internal request as paid.

const PROVIDER_STATUSES = new Set(["pending", "paid", "failed", "reversed"]);

function nonEmpty(value, label, max = 180) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new TypeError(label + " is invalid.");
  }
  return value.trim();
}

function normalizeProviderEvidence(input) {
  if (!input || typeof input !== "object") throw new TypeError("Provider evidence is required.");
  const amountMinor = Number(input.amountMinor);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new TypeError("Provider amount must be a positive integer in minor units.");
  const currency = nonEmpty(input.currency, "Currency", 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError("Currency must be a three-letter code.");
  const status = nonEmpty(input.status, "Provider status", 20).toLowerCase();
  if (!PROVIDER_STATUSES.has(status)) throw new TypeError("Provider status is not supported.");
  const eventId = nonEmpty(input.eventId, "Provider event ID");
  const providerReference = nonEmpty(input.providerReference, "Provider reference");
  const providerTransferId = input.providerTransferId == null ? null : nonEmpty(input.providerTransferId, "Provider transfer ID");
  const beneficiaryFingerprint = nonEmpty(input.beneficiaryFingerprint, "Beneficiary fingerprint", 256);
  const occurredAt = new Date(input.occurredAt);
  if (!Number.isFinite(occurredAt.getTime())) throw new TypeError("Provider event timestamp is invalid.");
  return Object.freeze({
    eventId,
    providerReference,
    providerTransferId,
    amountMinor,
    currency,
    status,
    beneficiaryFingerprint,
    occurredAt: occurredAt.toISOString()
  });
}

function evaluateProviderEvidence({ request, transfer, evidence }) {
  const reject = code => ({ accepted: false, code, settleRequest: false });
  if (!request || !transfer || !evidence) return reject("missing_records");
  if (request.liveTransferEnabled !== false) return reject("unexpected_live_flag");
  if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) return reject("invalid_request_amount");
  if (Number(transfer.amountMinor) !== request.amountMinor || evidence.amountMinor !== request.amountMinor) return reject("amount_mismatch");
  const currency = String(request.currency || "NGN").toUpperCase();
  if (String(transfer.currency || "").toUpperCase() !== currency || evidence.currency !== currency) return reject("currency_mismatch");
  if (String(transfer.providerReference || "") !== evidence.providerReference) return reject("provider_reference_mismatch");
  if (String(transfer.beneficiaryFingerprint || "") !== evidence.beneficiaryFingerprint) return reject("beneficiary_mismatch");
  if (transfer.providerTransferId && evidence.providerTransferId &&
      String(transfer.providerTransferId) !== evidence.providerTransferId) return reject("provider_transfer_id_mismatch");
  const previous = transfer.lastProviderEventAt ? Date.parse(transfer.lastProviderEventAt) : 0;
  if (previous && Date.parse(evidence.occurredAt) < previous) return reject("stale_provider_event");
  return Object.freeze({
    accepted: true,
    code: "evidence_matches",
    providerStatus: evidence.status,
    nextTransferStatus: evidence.status === "pending" ? "pending_provider_confirmation" : evidence.status,
    settleRequest: false,
    note: "Evidence is consistent with the stored transfer intent. A separate reviewed reconciliation operation is required; this function never settles a request."
  });
}

// The selected provider's official SDK/adapter must verify its documented
// signature against the exact raw request bytes before returning normalized data.
async function verifyProviderWebhook({ adapter, rawBody, headers }) {
  if (!adapter || typeof adapter.verifyWebhook !== "function" ||
      typeof adapter.parseWebhook !== "function") {
    throw new TypeError("A provider-specific signature-verifying adapter is required.");
  }
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) throw new TypeError("Raw webhook bytes are required.");
  const verified = await adapter.verifyWebhook({ rawBody, headers });
  if (verified !== true) {
    throw Object.assign(new Error("Provider webhook signature verification failed."), { code: "INVALID_PROVIDER_SIGNATURE" });
  }
  const parsed = await adapter.parseWebhook({ rawBody, headers });
  return normalizeProviderEvidence(parsed);
}

module.exports = { normalizeProviderEvidence, evaluateProviderEvidence, verifyProviderWebhook };
