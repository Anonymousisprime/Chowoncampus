"use strict";

// Read-only compatibility check for legacy ChowOnCampus order records.
// This module never creates allocations, infers merchant payables, or treats
// uploaded receipts / merchant acknowledgements as provider-confirmed collection.

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function inspectOrderForAiPay(order) {
  const blockers = [];
  if (!order || typeof order !== "object" || Array.isArray(order)) {
    return Object.freeze({
      eligibleForRequest: false,
      blockers: Object.freeze(["order_not_found"]),
      allocationCount: 0,
      merchantCount: 0,
      collectionConfirmed: false
    });
  }

  if (!nonEmpty(String(order.id || ""))) blockers.push("order_id_missing");
  if (!nonEmpty(String(order.assignedAgentId || ""))) blockers.push("agent_not_assigned");

  const allocations = Array.isArray(order.aiPayAllocations) ? order.aiPayAllocations : [];
  if (allocations.length === 0) blockers.push("merchant_allocations_missing");

  const merchantKeys = new Set();
  for (const allocation of allocations) {
    if (!allocation || typeof allocation !== "object") {
      blockers.push("allocation_record_invalid");
      continue;
    }
    const merchantType = allocation.merchantType;
    const merchantId = allocation.merchantId;
    if (!["restaurant", "business"].includes(merchantType) || !nonEmpty(String(merchantId || ""))) {
      blockers.push("allocation_merchant_identity_missing");
    } else {
      merchantKeys.add(merchantType + ":" + merchantId);
    }
    if (!nonEmpty(String(allocation.id || ""))) blockers.push("allocation_id_missing");
    if (!Number.isSafeInteger(allocation.payableAmountMinor) || allocation.payableAmountMinor <= 0) {
      blockers.push("authoritative_payable_amount_missing");
    }
    if (!nonEmpty(String(allocation.calculationVersion || ""))) {
      blockers.push("allocation_calculation_version_missing");
    }
    if (allocation.allocationStatus !== "ready") blockers.push("allocation_not_ready");
    if (allocation.beneficiaryApproved !== true) blockers.push("approved_merchant_beneficiary_missing");
    if (allocation.existingRequestId) blockers.push("payout_request_already_exists");
  }

  const evidence = order.aiPayCollectionEvidence;
  const collectionConfirmed = Boolean(
    evidence &&
    evidence.status === "confirmed" &&
    evidence.providerVerified === true &&
    nonEmpty(String(evidence.provider || "")) &&
    nonEmpty(String(evidence.providerTransactionId || "")) &&
    nonEmpty(String(evidence.providerEventId || "")) &&
    nonEmpty(String(evidence.evidenceDigest || "")) &&
    nonEmpty(String(evidence.verifiedAt || ""))
  );
  if (!collectionConfirmed) blockers.push("provider_confirmed_collection_missing");
  if (collectionConfirmed && allocations.some(allocation => allocation.currency && allocation.currency !== evidence.currency)) {
    blockers.push("collection_currency_mismatch");
  }

  if (order.status === "Cancelled" || order.status === "Refunded" || order.status === "Disputed" ||
      order.cancelledAt || order.refundedAt || order.disputedAt) {
    blockers.push("order_blocked");
  }

  const uniqueBlockers = [...new Set(blockers)];
  return Object.freeze({
    eligibleForRequest: uniqueBlockers.length === 0,
    blockers: Object.freeze(uniqueBlockers),
    allocationCount: allocations.length,
    merchantCount: merchantKeys.size,
    collectionConfirmed
  });
}

module.exports = { inspectOrderForAiPay };
