"use strict";

const ALLOWED_TRANSITIONS = Object.freeze({
  submitted: new Set(["verifying", "rejected", "cancelled"]),
  verifying: new Set(["approved", "rejected", "cancelled"]),
  approved: new Set(["processing", "cancelled"]),
  // Provider terminal states are intentionally not reachable through generic
  // state transitions. A verified provider reconciliation path must own them.
  processing: new Set(["pending_provider_confirmation"]),
  pending_provider_confirmation: new Set(),
  rejected: new Set(),
  failed: new Set(),
  reversed: new Set(),
  cancelled: new Set()
});

function safeId(value) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null;
}

function evaluateAgentRequest({ agentId, order, allocation, beneficiary, submittedAccountFingerprint, existingRequests = [] }) {
  const reject = (code) => ({ eligible: false, code });
  if (!safeId(agentId) || !order || !allocation) return reject("invalid_request");
  if (String(order.assignedAgentId || "") !== String(agentId)) return reject("agent_not_assigned");
  if (!safeId(order.id) || String(allocation.orderId || order.id) !== String(order.id)) return reject("allocation_order_mismatch");
  if (["Cancelled", "Refunded", "Disputed"].includes(String(order.status || "")) || order.cancelledAt || order.refundedAt || order.disputedAt) return reject("order_blocked");
  if (order.collectionConfirmed !== true || !order.collectionConfirmedAt) return reject("collection_not_confirmed");
  if (!safeId(allocation.id) || !Number.isSafeInteger(allocation.payableAmountMinor) || allocation.payableAmountMinor <= 0) return reject("invalid_allocation_amount");
  if (!["restaurant", "business"].includes(allocation.merchantType) || !safeId(allocation.merchantId)) return reject("invalid_merchant_allocation");
  if (!beneficiary || beneficiary.status !== "approved" || beneficiary.active !== true) return reject("beneficiary_not_active");
  if (String(beneficiary.merchantType) !== String(allocation.merchantType) || String(beneficiary.merchantId) !== String(allocation.merchantId)) return reject("beneficiary_merchant_mismatch");
  if (!safeId(beneficiary.id) || !Number.isSafeInteger(beneficiary.version) || beneficiary.version < 1) return reject("invalid_beneficiary_version");
  if (typeof submittedAccountFingerprint !== "string" || !submittedAccountFingerprint ||
      submittedAccountFingerprint !== beneficiary.accountFingerprint) return reject("beneficiary_mismatch");
  const duplicate = existingRequests.find(item =>
    item && String(item.allocationId) === String(allocation.id) &&
    !["rejected", "failed", "cancelled"].includes(item.status)
  );
  if (duplicate) return reject("request_already_exists");
  return {
    eligible: true,
    amountMinor: allocation.payableAmountMinor,
    currency: allocation.currency || "NGN",
    beneficiaryId: beneficiary.id,
    beneficiaryVersion: beneficiary.version,
    orderId: String(order.id),
    allocationId: String(allocation.id),
    calculationVersion: String(allocation.calculationVersion || ""),
    merchantType: allocation.merchantType,
    merchantId: String(allocation.merchantId)
  };
}

function createNonLiveRequest({ evaluation, agentId, idempotencyKey, now = new Date().toISOString() }) {
  if (!evaluation || evaluation.eligible !== true) throw new Error("A successful server-side evaluation is required.");
  if (!safeId(agentId) || !safeId(idempotencyKey)) throw new Error("Agent and idempotency key are required.");
  return Object.freeze({
    id: "AIP-" + require("crypto").randomBytes(8).toString("hex").toUpperCase(),
    orderId: evaluation.orderId,
    allocationId: evaluation.allocationId,
    agentId: String(agentId),
    merchantType: evaluation.merchantType,
    merchantId: evaluation.merchantId,
    beneficiaryId: evaluation.beneficiaryId,
    beneficiaryVersion: evaluation.beneficiaryVersion,
    amountMinor: evaluation.amountMinor,
    currency: evaluation.currency,
    idempotencyKey: String(idempotencyKey),
    status: "submitted",
    liveTransferEnabled: false,
    createdAt: now,
    updatedAt: now
  });
}

function transitionRequest(request, nextStatus, { actorId, reasonCode = null, now = new Date().toISOString() } = {}) {
  if (!request || !ALLOWED_TRANSITIONS[request.status]?.has(nextStatus)) {
    throw new Error("Invalid AI Pay request state transition.");
  }
  if (!safeId(actorId)) throw new Error("An authenticated actor is required.");
  return {
    ...request,
    status: nextStatus,
    updatedAt: now,
    history: [...(Array.isArray(request.history) ? request.history : []), {
      from: request.status,
      to: nextStatus,
      actorId: String(actorId),
      reasonCode: safeId(reasonCode),
      at: now
    }]
  };
}

function publicRequestView(request) {
  return {
    id: request.id,
    orderId: request.orderId,
    allocationId: request.allocationId,
    merchantType: request.merchantType,
    merchantId: request.merchantId,
    amountMinor: request.amountMinor,
    currency: request.currency,
    status: request.status,
    liveTransferEnabled: false,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt
  };
}

module.exports = {
  ALLOWED_TRANSITIONS,
  evaluateAgentRequest,
  createNonLiveRequest,
  transitionRequest,
  publicRequestView
};
