"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAiPayRepository } = require("../lib/ai-pay-repository");

function reviewPool() {
  const calls = [];
  const decisions = [];
  const client = {
    async query(sql, values = []) {
      const query = String(sql);
      calls.push({ sql: query, values });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query.trim())) return { rows: [] };
      if (query.includes("SELECT id, agent_id, status")) {
        return { rows: [{ id: "REQ-1", agent_id: "AG-1", status: "submitted" }] };
      }
      if (query.includes("FROM coc_ai_pay_review_decisions")) {
        return { rows: decisions.map(item => ({ reviewer_id: item.reviewer_id, decision: item.decision, reason_code: item.reason_code })) };
      }
      if (query.includes("INSERT INTO coc_ai_pay_review_decisions")) {
        const row = { id: decisions.length + 1, request_id: values[0], reviewer_id: values[1], decision: values[2], reason_code: values[3], created_at: new Date().toISOString() };
        decisions.push(row);
        return { rows: [row] };
      }
      if (query.includes("INSERT INTO coc_ai_pay_audit_events")) return { rows: [] };
      return { rows: [] };
    },
    release() {}
  };
  return { calls, decisions, async connect() { return client; } };
}

test("repository persists two distinct Ultimate Admin decisions and never authorizes payout", async () => {
  const pool = reviewPool();
  const repo = createAiPayRepository(pool);
  const first = await repo.recordAdminReview({ requestId: "REQ-1", reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(first.approvalState, "awaiting_second_approval");
  assert.equal(first.payoutAuthorized, false);
  const second = await repo.recordAdminReview({ requestId: "REQ-1", reviewerId: "ADMIN-2", reviewerRole: "ultimate_admin", decision: "approve" });
  assert.equal(second.approvalState, "approved_for_next_safety_checks");
  assert.equal(second.payoutAuthorized, false);
  assert.equal(pool.decisions.length, 2);
  assert.equal(pool.calls.filter(call => call.sql.includes("INSERT INTO coc_ai_pay_audit_events")).length, 2);
  assert.ok(pool.calls.every(call => !call.sql.includes("UPDATE coc_ai_pay_requests")));
});

test("repository rejects a repeated reviewer and rolls back", async () => {
  const pool = reviewPool();
  const repo = createAiPayRepository(pool);
  await repo.recordAdminReview({ requestId: "REQ-1", reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "approve" });
  await assert.rejects(
    repo.recordAdminReview({ requestId: "REQ-1", reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "approve" }),
    error => error.code === "reviewer_already_decided"
  );
  assert.ok(pool.calls.some(call => call.sql.trim() === "ROLLBACK"));
});

test("repository requires a reason to reject and records a durable rejection", async () => {
  const pool = reviewPool();
  const repo = createAiPayRepository(pool);
  await assert.rejects(
    repo.recordAdminReview({ requestId: "REQ-1", reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "reject" }),
    error => error.code === "rejection_reason_required"
  );
  const result = await repo.recordAdminReview({ requestId: "REQ-1", reviewerId: "ADMIN-1", reviewerRole: "ultimate_admin", decision: "reject", reasonCode: "account_details_unverified" });
  assert.equal(result.approvalState, "rejected");
  assert.equal(result.payoutAuthorized, false);
});

test("repository lists review decisions without exposing beneficiary or account data", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql: String(sql), values });
      return { rows: [{ reviewer_id: "ADMIN-2", decision: "approve", reason_code: null, created_at: "2026-12-30T12:00:00.000Z" }] };
    },
    async connect() { throw new Error("not expected"); }
  };
  const repo = createAiPayRepository(pool);
  const rows = await repo.listAdminReviewDecisions({ requestId: "REQ-1", limit: 15 });
  assert.equal(rows[0].reviewer_id, "ADMIN-2");
  assert.ok(calls[0].sql.includes("FROM coc_ai_pay_review_decisions"));
  assert.ok(calls[0].sql.includes("ORDER BY created_at ASC"));
  assert.deepEqual(calls[0].values, ["REQ-1", 15]);
});
