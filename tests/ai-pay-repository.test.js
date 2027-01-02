"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAiPayRepository } = require("../lib/ai-pay-repository");

function fakePool({ beneficiary = null, allocation = { id: "ALLOC-1", order_id: "ORD-1", merchant_type: "restaurant", merchant_id: "REST-1", currency: "NGN", merchant_payable_minor: "230000", calculation_version: "v1", allocation_status: "ready" }, existing = [], inserted = null } = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql: String(sql), values });
      if (String(sql).trim() === "BEGIN" || String(sql).trim() === "COMMIT" || String(sql).trim() === "ROLLBACK") return { rows: [] };
      if (String(sql).includes("FROM coc_ai_pay_order_allocations")) return { rows: allocation ? [allocation] : [] };
      if (String(sql).includes("FROM coc_ai_pay_beneficiaries")) return { rows: beneficiary ? [beneficiary] : [] };
      if (String(sql).includes("FROM coc_ai_pay_requests") && String(sql).includes("idempotency_key =")) return { rows: existing };
      if (String(sql).includes("INSERT INTO coc_ai_pay_requests")) return { rows: [inserted || { id: values[0], status: "submitted", amount_minor: values[8] }] };
      if (String(sql).includes("INSERT INTO coc_ai_pay_audit_events")) return { rows: [] };
      if (String(sql).includes("UPDATE coc_ai_pay_requests")) return { rows: [{ id: values[0], status: values[1] }] };
      if (String(sql).includes("SELECT id, status, beneficiary_id")) return { rows: [{ id: values[0], status: "submitted", beneficiary_id: "BEN-1" }] };
      if (String(sql).includes("SELECT id, order_id, allocation_id")) return { rows: [] };
      return { rows: [] };
    },
    release() { calls.push({ released: true }); }
  };
  return {
    calls,
    async connect() { return client; },
    async query(sql, values) { calls.push({ sql: String(sql), values }); return { rows: [] }; }
  };
}

const evaluation = {
  eligible: true, orderId: "ORD-1", allocationId: "ALLOC-1", merchantType: "restaurant",
  merchantId: "REST-1", beneficiaryId: "BEN-1", beneficiaryVersion: 3,
  amountMinor: 230000, currency: "NGN", calculationVersion: "v1"
};
const approved = {
  id: "BEN-1", merchant_type: "restaurant", merchant_id: "REST-1",
  version: 3, verification_status: "approved", is_active: true
};

test("repository requires a PostgreSQL pool", () => {
  assert.throws(() => createAiPayRepository(null), /pool is required/);
});

test("request creation uses transaction, locks approved beneficiary, and writes an audit event", async () => {
  const pool = fakePool({ beneficiary: approved });
  const repo = createAiPayRepository(pool);
  const result = await repo.createRequest({ evaluation, agentId: "AG-1", idempotencyKey: "order-1:alloc-1" });
  assert.equal(result.created, true);
  assert.ok(pool.calls.some(call => call.sql?.trim() === "BEGIN"));
  assert.ok(pool.calls.some(call => call.sql?.includes("FOR SHARE")));
  assert.ok(pool.calls.some(call => call.sql?.includes("pg_advisory_xact_lock") && call.sql.includes("ai-pay-allocation")));
  assert.ok(pool.calls.some(call => call.sql?.includes("INSERT INTO coc_ai_pay_audit_events")));
  assert.ok(pool.calls.some(call => call.sql?.trim() === "COMMIT"));
});


test("100 distinct concurrent allocation requests each acquire an allocation lock and persist once", async () => {
  const calls = [];
  const pool = {
    async connect() {
      return {
        async query(sql, values = []) {
          const query = String(sql);
          calls.push({ query, values });
          if (query.includes("FROM coc_ai_pay_order_allocations")) {
            const allocationId = String(values[0]);
            const n = Number(allocationId.replace("ALLOC-", ""));
            return { rows: [{
              id: allocationId, order_id: "ORD-" + n, merchant_type: "restaurant",
              merchant_id: "REST-" + n, currency: "NGN", merchant_payable_minor: "230000",
              calculation_version: "v1", allocation_status: "ready"
            }] };
          }
          if (query.includes("FROM coc_ai_pay_beneficiaries")) {
            const n = Number(values[0] === "BEN-1" ? 1 : 1);
            return { rows: [{
              id: "BEN-1", merchant_type: "restaurant", merchant_id: "REST-1",
              version: 3, verification_status: "approved", is_active: true
            }] };
          }
          if (query.includes("FROM coc_ai_pay_requests") && query.includes("idempotency_key =")) return { rows: [] };
          if (query.includes("INSERT INTO coc_ai_pay_requests")) return { rows: [{
            id: values[0], order_id: values[1], allocation_id: values[2], status: "submitted"
          }] };
          return { rows: [] };
        },
        release() {}
      };
    }
  };
  const repo = createAiPayRepository(pool);
  const requests = Array.from({ length: 100 }, (_, index) => {
    const n = index + 1;
    const currentEvaluation = {
      ...evaluation,
      orderId: "ORD-" + n,
      allocationId: "ALLOC-" + n,
      merchantId: "REST-" + n
    };
    const currentBeneficiary = { ...approved, merchant_id: "REST-" + n };
    // Each fake transaction returns the beneficiary corresponding to its own merchant.
    const originalConnect = pool.connect;
    pool.connect = async () => {
      const client = await originalConnect();
      const originalQuery = client.query;
      client.query = async (sql, values = []) => {
        if (String(sql).includes("FROM coc_ai_pay_beneficiaries")) {
          calls.push({ query: String(sql), values });
          return { rows: [{ ...currentBeneficiary }] };
        }
        return originalQuery(sql, values);
      };
      return client;
    };
    return repo.createRequest({
      evaluation: currentEvaluation,
      agentId: "AG-" + n,
      idempotencyKey: "concurrent-order-" + n + ":alloc-" + n
    });
  });
  const results = await Promise.all(requests);
  assert.equal(results.length, 100);
  assert.equal(results.filter(result => result.created).length, 100);
  assert.equal(calls.filter(call => call.query.includes("INSERT INTO coc_ai_pay_requests")).length, 100);
  assert.equal(calls.filter(call => call.query.includes("pg_advisory_xact_lock") && call.query.includes("ai-pay-allocation")).length, 100);
});

test("request creation rejects caller-supplied amount that differs from persisted allocation", async () => {
  const pool = fakePool({ beneficiary: approved });
  const repo = createAiPayRepository(pool);
  await assert.rejects(
    repo.createRequest({ evaluation: { ...evaluation, amountMinor: 1 }, agentId: "AG-1", idempotencyKey: "order-1:alloc-1" }),
    error => error.code === "ALLOCATION_CHANGED"
  );
  assert.equal(pool.calls.some(call => call.sql?.includes("INSERT INTO coc_ai_pay_requests")), false);
});

test("request creation rejects a beneficiary that is no longer approved and active", async () => {
  const pool = fakePool({ beneficiary: { ...approved, is_active: false } });
  const repo = createAiPayRepository(pool);
  await assert.rejects(
    repo.createRequest({ evaluation, agentId: "AG-1", idempotencyKey: "order-1:alloc-1" }),
    error => error.code === "BENEFICIARY_CHANGED"
  );
  assert.equal(pool.calls.some(call => call.sql?.includes("INSERT INTO coc_ai_pay_requests")), false);
  assert.ok(pool.calls.some(call => call.sql?.trim() === "ROLLBACK"));
});

test("same idempotency key returns the existing matching request without inserting again", async () => {
  const existing = {
    id: "REQ-1", order_id: "ORD-1", allocation_id: "ALLOC-1", agent_id: "AG-1",
    amount_minor: 230000, beneficiary_id: "BEN-1", idempotency_key: "order-1:alloc-1"
  };
  const pool = fakePool({ beneficiary: approved, existing: [existing] });
  const repo = createAiPayRepository(pool);
  const result = await repo.createRequest({ evaluation, agentId: "AG-1", idempotencyKey: "order-1:alloc-1" });
  assert.equal(result.created, false);
  assert.equal(result.request.id, "REQ-1");
  assert.equal(pool.calls.some(call => call.sql?.includes("INSERT INTO coc_ai_pay_requests")), false);
});

test("conflicting allocation request is rejected", async () => {
  const pool = fakePool({ beneficiary: approved, existing: [{ id: "REQ-OLD", idempotency_key: "different", allocation_id: "ALLOC-1" }] });
  const repo = createAiPayRepository(pool);
  await assert.rejects(
    repo.createRequest({ evaluation, agentId: "AG-1", idempotencyKey: "order-1:alloc-1" }),
    error => error.code === "DUPLICATE_REQUEST"
  );
});

test("request transition writes state change and audit event in one transaction", async () => {
  const pool = fakePool();
  const repo = createAiPayRepository(pool);
  const updated = await repo.transitionRequest({
    requestId: "REQ-1", nextStatus: "verifying", actorType: "admin", actorId: "root"
  });
  assert.equal(updated.status, "verifying");
  assert.ok(pool.calls.some(call => call.sql?.includes("UPDATE coc_ai_pay_requests")));
  assert.ok(pool.calls.some(call => call.sql?.includes("INSERT INTO coc_ai_pay_audit_events")));
});

test("agent request listing is scoped by agent id in parameterized SQL", async () => {
  const pool = fakePool();
  const repo = createAiPayRepository(pool);
  await repo.listRequests({ agentId: "AG-1", limit: 25 });
  const query = pool.calls.find(call => call.sql?.includes("FROM coc_ai_pay_requests"));
  assert.ok(query.sql.includes("agent_id = $1"));
  assert.deepEqual(query.values, ["AG-1", 25]);
});


test("beneficiary creation rejects every actor except Ultimate Admin before opening a transaction", async () => {
  let connected = false;
  const pool = { async connect() { connected = true; throw new Error("must not connect"); } };
  const repo = createAiPayRepository(pool);
  await assert.rejects(
    repo.createPendingBeneficiary({
      merchantType: "restaurant", merchantId: "REST-1", bankCode: "000",
      bankName: "Example Bank", encryptedAccountPayload: "encrypted",
      accountFingerprint: "fingerprint", createdBy: "merchant-1", createdByRole: "restaurant"
    }),
    error => error.code === "ULTIMATE_ADMIN_REQUIRED"
  );
  assert.equal(connected, false);
});

test("pending beneficiary creation stores encrypted payload and does not activate it", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql: String(sql), values });
      if (String(sql).includes("latest_version")) return { rows: [{ latest_version: 4 }] };
      if (String(sql).includes("INSERT INTO coc_ai_pay_beneficiaries")) {
        return { rows: [{ id: "BEN-5", version: 5, verification_status: "pending", is_active: false }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; } };
  const repo = createAiPayRepository(pool);
  const result = await repo.createPendingBeneficiary({
    merchantType: "restaurant", merchantId: "REST-1", bankCode: "000",
    bankName: "Example Bank", encryptedAccountPayload: "enc:v1:ciphertext",
    accountFingerprint: "hmac:fingerprint", createdBy: "ultimate-admin", createdByRole: "ultimate_admin"
  });
  assert.equal(result.version, 5);
  assert.equal(result.is_active, false);
  assert.equal(result.verification_status, "pending");
  assert.ok(calls.some(call => call.sql.includes("pg_advisory_xact_lock")));
  const insert = calls.find(call => call.sql.includes("INSERT INTO coc_ai_pay_beneficiaries"));
  assert.equal(insert.values[5], "enc:v1:ciphertext");
});

test("beneficiary approval deactivates old version and activates pending version atomically", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql: String(sql), values });
      if (String(sql).includes("SELECT id, merchant_type, merchant_id, version")) {
        return { rows: [{ id: "BEN-2", merchant_type: "restaurant", merchant_id: "REST-1", version: 2, verification_status: "pending", is_active: false }] };
      }
      if (String(sql).includes("UPDATE coc_ai_pay_beneficiaries") && String(sql).includes("verification_status = 'approved'")) {
        return { rows: [{ id: "BEN-2", version: 2, verification_status: "approved", is_active: true }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; } };
  const repo = createAiPayRepository(pool);
  const result = await repo.approveBeneficiary({ beneficiaryId: "BEN-2", reviewerId: "ultimate-admin" });
  assert.equal(result.is_active, true);
  assert.ok(calls.some(call => call.sql.includes("is_active = FALSE") && call.sql.includes("WHERE merchant_type")));
  assert.ok(calls.some(call => call.sql.includes("pg_advisory_xact_lock")));
  assert.ok(calls.some(call => call.sql.trim() === "COMMIT"));
  assert.ok(calls.some(call => call.sql.includes("INSERT INTO coc_ai_pay_audit_events") && call.values?.[4] === "ai_pay_beneficiary_approved_and_activated"));
});

test("beneficiary rejection only updates a pending inactive version", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql: String(sql), values });
      if (String(sql).includes("UPDATE coc_ai_pay_beneficiaries") && String(sql).includes("verification_status = 'rejected'")) {
        return { rows: [{ id: "BEN-3", merchant_type: "restaurant", merchant_id: "REST-1", version: 3 }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; } };
  const repo = createAiPayRepository(pool);
  const result = await repo.rejectBeneficiary({ beneficiaryId: "BEN-3", reviewerId: "ultimate-admin", reasonCode: "details_unverified" });
  assert.equal(result.id, "BEN-3");
  const update = calls.find(call => call.sql.includes("verification_status = 'rejected'"));
  assert.ok(update.sql.includes("verification_status = 'pending'"));
  assert.ok(update.sql.includes("is_active = FALSE"));
});


test("beneficiary listing excludes encrypted account payload and fingerprint", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql: String(sql), values });
      return { rows: [{ id: "BEN-1", merchant_type: "restaurant", version: 1, bank_name: "Example Bank", verification_status: "approved", is_active: true }] };
    },
    async connect() { throw new Error("not expected"); }
  };
  const repo = createAiPayRepository(pool);
  const rows = await repo.listBeneficiaries({ merchantType: "restaurant", status: "approved", limit: 10 });
  assert.equal(rows[0].id, "BEN-1");
  const query = calls[0].sql;
  assert.ok(query.includes("bank_name"));
  assert.equal(query.includes("encrypted_account_payload"), false);
  assert.equal(query.includes("account_fingerprint"), false);
  assert.deepEqual(calls[0].values, ["restaurant", "approved", 10]);
});


test("generic repository transitions cannot mark a request paid, failed, or reversed", async () => {
  const pool = fakePool();
  const repo = createAiPayRepository(pool);
  for (const nextStatus of ["paid", "failed", "reversed"]) {
    await assert.rejects(
      repo.transitionRequest({ requestId: "REQ-1", nextStatus, actorType: "admin", actorId: "root" }),
      error => error.code === "PROVIDER_CONFIRMATION_REQUIRED"
    );
  }
  assert.equal(pool.calls.some(call => call.sql?.includes("UPDATE coc_ai_pay_requests")), false);
});


test("persisted readiness reads allocations, approved beneficiary metadata and signed provider collection evidence", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql: String(sql), values });
      if (String(sql).includes("FROM coc_ai_pay_order_allocations")) return { rows: [{
        id: "ALLOC-1", merchant_type: "restaurant", merchant_id: "REST-1",
        currency: "NGN", merchant_payable_minor: "230000", calculation_version: "v1",
        allocation_status: "ready", active_beneficiary_id: "BEN-1",
        active_beneficiary_version: 2, existing_request_id: null
      }] };
      if (String(sql).includes("FROM coc_ai_pay_collection_evidence")) return { rows: [{
        provider: "test-provider", provider_transaction_id: "TX-1", provider_event_id: "EV-1",
        amount_minor: "250000", currency: "NGN", evidence_digest: "a".repeat(64),
        verified_at: "2026-12-30T10:00:00.000Z", matched_provider_event_id: "EV-1"
      }] };
      return { rows: [] };
    },
    async connect() { throw new Error("not expected"); }
  };
  const repo = createAiPayRepository(pool);
  const result = await repo.getOrderReadinessData({ orderId: "ORD-1" });
  assert.equal(result.allocations[0].payableAmountMinor, 230000);
  assert.equal(result.allocations[0].beneficiaryApproved, true);
  assert.equal(result.collectionEvidence.providerVerified, true);
  assert.ok(calls.every(call => call.values[0] === "ORD-1"));
  assert.equal(calls.some(call => /encrypted_account_payload|account_fingerprint/.test(call.sql)), false);
});

test("persisted readiness rejects missing signed provider evidence and reports pending request", async () => {
  const pool = {
    async query(sql) {
      if (String(sql).includes("FROM coc_ai_pay_order_allocations")) return { rows: [{
        id: "ALLOC-2", merchant_type: "restaurant", merchant_id: "REST-2",
        currency: "NGN", merchant_payable_minor: "10000", calculation_version: "v1",
        allocation_status: "ready", active_beneficiary_id: null,
        active_beneficiary_version: null, existing_request_id: "REQ-2"
      }] };
      if (String(sql).includes("FROM coc_ai_pay_collection_evidence")) return { rows: [] };
      return { rows: [] };
    },
    async connect() { throw new Error("not expected"); }
  };
  const repo = createAiPayRepository(pool);
  const result = await repo.getOrderReadinessData({ orderId: "ORD-2" });
  assert.equal(result.collectionEvidence, null);
  assert.equal(result.allocations[0].beneficiaryApproved, false);
  assert.equal(result.allocations[0].existingRequestId, "REQ-2");
});


test("request creation rejects stale merchant, currency, calculation version, and allocation status", async () => {
  const variants = [
    { merchant_id: "REST-OTHER" },
    { currency: "USD" },
    { calculation_version: "v2" },
    { allocation_status: "held" }
  ];
  for (const changes of variants) {
    const pool = fakePool({ beneficiary: approved, allocation: {
      id: "ALLOC-1", order_id: "ORD-1", merchant_type: "restaurant",
      merchant_id: "REST-1", currency: "NGN", merchant_payable_minor: "230000",
      calculation_version: "v1", allocation_status: "ready", ...changes
    }});
    const repo = createAiPayRepository(pool);
    await assert.rejects(
      repo.createRequest({ evaluation, agentId: "AG-1", idempotencyKey: "order-1:alloc-1" }),
      error => error.code === "ALLOCATION_CHANGED"
    );
    assert.equal(pool.calls.some(call => call.sql?.includes("INSERT INTO coc_ai_pay_requests")), false);
  }
});
