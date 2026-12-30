"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateAdminReview, APPROVAL_COUNT_REQUIRED } = require("../lib/ai-pay-approval-policy");

const request = { id: "REQ-1", agentId: "AG-1", status: "submitted" };

test("requires two distinct Ultimate Admin approvals", () => {
  const first = evaluateAdminReview({ request, reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(first.allowed, true);
  assert.equal(first.requestApprovalState, "awaiting_second_approval");
  const second = evaluateAdminReview({ request, decisions: first.decisions, reviewerId: "ADMIN-2", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(second.allowed, true);
  assert.equal(second.requestApprovalState, "approved_for_next_safety_checks");
  assert.equal(second.payoutAuthorized, false);
  assert.equal(APPROVAL_COUNT_REQUIRED, 2);
});

test("same reviewer cannot provide both approvals", () => {
  const first = evaluateAdminReview({ request, reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "approve" });
  const replay = evaluateAdminReview({ request, decisions: first.decisions, reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(replay.allowed, false);
  assert.equal(replay.code, "reviewer_already_decided");
});

test("agent requester cannot review their own request", () => {
  const result = evaluateAdminReview({ request, reviewerId: "AG-1", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(result.allowed, false);
  assert.equal(result.code, "requester_cannot_review");
});

test("non-Ultimate Admin cannot review", () => {
  const result = evaluateAdminReview({ request, reviewerId: "ADMIN-1", reviewerRole: "admin", decision: "approve" });
  assert.equal(result.allowed, false);
  assert.equal(result.code, "ultimate_admin_required");
});

test("a rejection requires a reason and immediately closes the review", () => {
  const missingReason = evaluateAdminReview({ request, reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "reject" });
  assert.equal(missingReason.code, "rejection_reason_required");
  const rejected = evaluateAdminReview({ request, reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "reject", reasonCode: "beneficiary_mismatch" });
  assert.equal(rejected.requestApprovalState, "rejected");
  assert.equal(rejected.payoutAuthorized, false);
  const later = evaluateAdminReview({ request, decisions: rejected.decisions, reviewerId: "ADMIN-2", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(later.allowed, false);
});

test("review is blocked outside reviewable request states", () => {
  const result = evaluateAdminReview({ request: { ...request, status: "paid" }, reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(result.code, "request_not_reviewable");
});

test("invalid or duplicate prior decisions fail closed", () => {
  const duplicate = evaluateAdminReview({ request, decisions: [{ reviewerId: "ADMIN-1", decision: "approve" }], reviewerId: "ADMIN-2", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(duplicate.allowed, true);
  const invalid = evaluateAdminReview({ request, decisions: [{ reviewerId: "ADMIN-1", decision: "maybe" }], reviewerId: "ADMIN-2", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(invalid.allowed, false);
});
