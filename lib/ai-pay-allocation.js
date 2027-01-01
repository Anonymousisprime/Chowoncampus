"use strict";

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Build a deterministic draft from server-derived merchant totals.
 * This helper deliberately does not inspect legacy order item shapes or
 * calculate prices. Callers must supply totals produced by a separately
 * verified server-side order pricing/allocation function.
 */
function buildAllocationDrafts({ orderId, calculationVersion, currency = "NGN", trustedMerchantTotals, proposedAllocations }) {
  if (!nonEmpty(orderId) || !nonEmpty(calculationVersion) || !/^[A-Z]{3}$/.test(String(currency))) {
    throw Object.assign(new Error("Order identity, calculation version, and currency are required."), { code: "INVALID_ALLOCATION_CONTEXT" });
  }
  if (!Array.isArray(trustedMerchantTotals) || trustedMerchantTotals.length === 0 ||
      !Array.isArray(proposedAllocations) || proposedAllocations.length === 0) {
    throw Object.assign(new Error("Trusted merchant totals and proposed allocations are required."), { code: "ALLOCATION_INPUT_REQUIRED" });
  }

  function normalize(rows, label) {
    const map = new Map();
    for (const row of rows) {
      if (!row || !["restaurant", "business"].includes(row.merchantType) ||
          !nonEmpty(String(row.merchantId || "")) ||
          !Number.isSafeInteger(row.amountMinor) || row.amountMinor <= 0) {
        throw Object.assign(new Error(label + " contains an invalid merchant or amount."), { code: "INVALID_ALLOCATION_ROW" });
      }
      const key = row.merchantType + ":" + String(row.merchantId);
      if (map.has(key)) {
        throw Object.assign(new Error(label + " contains a duplicate merchant allocation."), { code: "DUPLICATE_MERCHANT_ALLOCATION" });
      }
      map.set(key, { merchantType: row.merchantType, merchantId: String(row.merchantId), amountMinor: row.amountMinor });
    }
    return map;
  }

  const trusted = normalize(trustedMerchantTotals, "Trusted totals");
  const proposed = normalize(proposedAllocations, "Proposed allocations");
  if (trusted.size !== proposed.size) {
    throw Object.assign(new Error("Proposed allocations do not match the trusted merchant set."), { code: "ALLOCATION_SET_MISMATCH" });
  }

  const drafts = [];
  for (const [key, expected] of trusted) {
    const supplied = proposed.get(key);
    if (!supplied || supplied.amountMinor !== expected.amountMinor) {
      throw Object.assign(new Error("Proposed merchant payable differs from the trusted server calculation."), { code: "ALLOCATION_AMOUNT_MISMATCH" });
    }
    drafts.push(Object.freeze({
      orderId: String(orderId),
      merchantType: expected.merchantType,
      merchantId: expected.merchantId,
      currency: String(currency),
      merchantPayableMinor: expected.amountMinor,
      calculationVersion: String(calculationVersion),
      allocationStatus: "draft"
    }));
  }
  return Object.freeze(drafts);
}

module.exports = { buildAllocationDrafts };
