"use strict";

const APPROVAL_COUNT_REQUIRED = 2;

function evaluateAdminReview({ request, decisions = [], reviewerId, reviewerRole, decision, reasonCode = null }) {
  const reject = code => ({ allowed: false, code, requestApprovalState: "pending_review" });
  if (!request || !request.id || !request.agentId) return reject("invalid_request");
  if (!["submitted", "verifying"].includes(request.status)) return reject("request_not_reviewable");
  if (typeof reviewerId !== "string" || !reviewerId.trim()) return reject("reviewer_identity_required");
  if (reviewerRole !== "ultimate_admin") return reject("ultimate_admin_required");
  if (String(reviewerId) === String(request.agentId)) return reject("requester_cannot_review");
  if (!["approve", "reject"].includes(decision)) return reject("invalid_decision");
  if (decision === "reject" && (typeof reasonCode !== "string" || !reasonCode.trim())) return reject("rejection_reason_required");

  const prior = Array.isArray(decisions) ? decisions : [];
  if (prior.some(item => String(item.reviewerId) === String(reviewerId))) return reject("reviewer_already_decided");
  if (prior.some(item => item.decision === "reject")) return reject("request_already_rejected");
  if (prior.some(item => item.decision !== "approve")) return reject("invalid_prior_decision");

  const next = {
    reviewerId: reviewerId.trim(),
    decision,
    reasonCode: decision === "reject" ? reasonCode.trim().slice(0, 120) : null
  };
  if (decision === "reject") {
    return {
      allowed: true,
      code: "review_rejected",
      requestApprovalState: "rejected",
      decisions: [...prior, next],
      payoutAuthorized: false
    };
  }

  const approvals = [...prior, next].filter(item => item.decision === "approve");
  const complete = new Set(approvals.map(item => String(item.reviewerId))).size >= APPROVAL_COUNT_REQUIRED;
  return {
    allowed: true,
    code: complete ? "dual_review_complete" : "second_reviewer_required",
    requestApprovalState: complete ? "approved_for_next_safety_checks" : "awaiting_second_approval",
    decisions: [...prior, next],
    payoutAuthorized: false
  };
}

module.exports = { APPROVAL_COUNT_REQUIRED, evaluateAdminReview };
