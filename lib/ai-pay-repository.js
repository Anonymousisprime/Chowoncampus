"use strict";

const { randomUUID } = require("node:crypto");
const { evaluateAdminReview } = require("./ai-pay-approval-policy");

function createAiPayRepository(pool) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A PostgreSQL-compatible pool is required.");
  }

  async function withTransaction(work) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }

  async function appendAudit(client, { requestId = null, beneficiaryId = null, actorType, actorId, eventType, metadata = {} }) {
    const allowedActorTypes = new Set(["agent", "admin", "system", "provider"]);
    if (!allowedActorTypes.has(actorType) || typeof actorId !== "string" || !actorId.trim()) {
      throw new TypeError("A valid audit actor is required.");
    }
    if (typeof eventType !== "string" || !eventType.trim()) throw new TypeError("An audit event type is required.");
    await client.query(
      `INSERT INTO coc_ai_pay_audit_events
       (request_id, beneficiary_id, actor_type, actor_id, event_type, safe_metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [requestId, beneficiaryId, actorType, actorId.trim(), eventType.trim(), JSON.stringify(metadata)]
    );
  }

  async function createPendingBeneficiary({ merchantType, merchantId, bankCode, bankName, encryptedAccountPayload, accountFingerprint, createdBy, createdByRole }) {
    // Only an authenticated Ultimate Admin may register a payout beneficiary.
    // This is enforced in the repository as well as at the HTTP boundary.
    if (createdByRole !== "ultimate_admin") {
      throw Object.assign(new Error("Only the Ultimate Admin can add a payout account."), { code: "ULTIMATE_ADMIN_REQUIRED" });
    }
    if (!["restaurant", "business"].includes(merchantType) ||
        typeof merchantId !== "string" || !merchantId.trim() ||
        typeof bankCode !== "string" || !bankCode.trim() ||
        typeof bankName !== "string" || !bankName.trim() ||
        typeof encryptedAccountPayload !== "string" || !encryptedAccountPayload.trim() ||
        typeof accountFingerprint !== "string" || !accountFingerprint.trim() ||
        typeof createdBy !== "string" || !createdBy.trim()) {
      throw new TypeError("Complete encrypted beneficiary data and merchant identity are required.");
    }
    return withTransaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [merchantType, merchantId]);
      const latest = await client.query(
        "SELECT COALESCE(MAX(version), 0) AS latest_version FROM coc_ai_pay_beneficiaries WHERE merchant_type = $1 AND merchant_id = $2",
        [merchantType, merchantId]
      );
      const version = Number(latest.rows[0]?.latest_version || 0) + 1;
      const inserted = await client.query(
        `INSERT INTO coc_ai_pay_beneficiaries
         (merchant_type, merchant_id, version, bank_code, bank_name,
          encrypted_account_payload, account_fingerprint, verification_status,
          is_active, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', FALSE, $8)
         RETURNING id, merchant_type, merchant_id, version, bank_code, bank_name,
                   verification_status, is_active, created_by, created_at`,
        [merchantType, merchantId, version, bankCode.trim(), bankName.trim(),
          encryptedAccountPayload, accountFingerprint, createdBy.trim()]
      );
      const beneficiary = inserted.rows[0];
      await appendAudit(client, {
        beneficiaryId: beneficiary.id,
        actorType: "system",
        actorId: createdBy.trim(),
        eventType: "ai_pay_beneficiary_submitted",
        metadata: { merchantType, merchantId, version }
      });
      return beneficiary;
    });
  }

  async function approveBeneficiary({ beneficiaryId, reviewerId }) {
    if (typeof beneficiaryId !== "string" || !beneficiaryId ||
        typeof reviewerId !== "string" || !reviewerId.trim()) {
      throw new TypeError("Beneficiary and reviewer identities are required.");
    }
    return withTransaction(async client => {
      const found = await client.query(
        "SELECT id, merchant_type, merchant_id, version, verification_status, is_active FROM coc_ai_pay_beneficiaries WHERE id = $1 FOR UPDATE",
        [beneficiaryId]
      );
      const pending = found.rows[0];
      if (!pending) return null;
      if (pending.verification_status !== "pending" || pending.is_active) {
        throw Object.assign(new Error("Only a pending beneficiary can be approved."), { code: "BENEFICIARY_NOT_PENDING" });
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [pending.merchant_type, pending.merchant_id]);
      await client.query(
        "SELECT id FROM coc_ai_pay_beneficiaries WHERE merchant_type = $1 AND merchant_id = $2 AND is_active = TRUE FOR UPDATE",
        [pending.merchant_type, pending.merchant_id]
      );
      await client.query(
        "UPDATE coc_ai_pay_beneficiaries SET is_active = FALSE, updated_at = NOW() WHERE merchant_type = $1 AND merchant_id = $2 AND is_active = TRUE",
        [pending.merchant_type, pending.merchant_id]
      );
      const activated = await client.query(
        `UPDATE coc_ai_pay_beneficiaries
            SET verification_status = 'approved', is_active = TRUE,
                reviewed_by = $2, reviewed_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND verification_status = 'pending' AND is_active = FALSE
          RETURNING id, merchant_type, merchant_id, version, bank_code, bank_name,
                    verification_status, is_active, reviewed_by, reviewed_at`,
        [beneficiaryId, reviewerId.trim()]
      );
      if (!activated.rows[0]) throw Object.assign(new Error("Beneficiary approval could not be completed."), { code: "BENEFICIARY_APPROVAL_CONFLICT" });
      await appendAudit(client, {
        beneficiaryId,
        actorType: "admin",
        actorId: reviewerId.trim(),
        eventType: "ai_pay_beneficiary_approved_and_activated",
        metadata: { merchantType: pending.merchant_type, merchantId: pending.merchant_id, version: pending.version }
      });
      return activated.rows[0];
    });
  }

  async function rejectBeneficiary({ beneficiaryId, reviewerId, reasonCode }) {
    if (typeof beneficiaryId !== "string" || !beneficiaryId ||
        typeof reviewerId !== "string" || !reviewerId.trim() ||
        typeof reasonCode !== "string" || !reasonCode.trim()) {
      throw new TypeError("Beneficiary, reviewer, and reason code are required.");
    }
    return withTransaction(async client => {
      const updated = await client.query(
        `UPDATE coc_ai_pay_beneficiaries
            SET verification_status = 'rejected', is_active = FALSE,
                reviewed_by = $2, reviewed_at = NOW(), rejection_reason = $3, updated_at = NOW()
          WHERE id = $1 AND verification_status = 'pending' AND is_active = FALSE
          RETURNING id, merchant_type, merchant_id, version, verification_status, is_active, reviewed_by, reviewed_at`,
        [beneficiaryId, reviewerId.trim(), reasonCode.trim().slice(0, 120)]
      );
      if (!updated.rows[0]) return null;
      const beneficiary = updated.rows[0];
      await appendAudit(client, {
        beneficiaryId,
        actorType: "admin",
        actorId: reviewerId.trim(),
        eventType: "ai_pay_beneficiary_rejected",
        metadata: { merchantType: beneficiary.merchant_type, merchantId: beneficiary.merchant_id, version: beneficiary.version, reasonCode: reasonCode.trim().slice(0, 120) }
      });
      return beneficiary;
    });
  }

  async function createRequest({ evaluation, agentId, idempotencyKey }) {
    if (!evaluation || evaluation.eligible !== true) throw new Error("A successful server-side eligibility evaluation is required.");
    if (typeof agentId !== "string" || !agentId.trim()) throw new TypeError("Agent identity is required.");
    if (typeof idempotencyKey !== "string" || !/^[a-zA-Z0-9:_-]{8,160}$/.test(idempotencyKey)) {
      throw new TypeError("A valid idempotency key is required.");
    }

    return withTransaction(async client => {
      // Re-read and lock the persisted allocation; do not trust caller-supplied amounts.
      const allocationResult = await client.query(
        `SELECT id, order_id, merchant_type, merchant_id, currency,
                merchant_payable_minor, calculation_version, allocation_status
           FROM coc_ai_pay_order_allocations
          WHERE id = $1
          FOR SHARE`,
        [evaluation.allocationId]
      );
      const allocation = allocationResult.rows[0];
      if (!allocation ||
          String(allocation.order_id) !== String(evaluation.orderId) ||
          allocation.merchant_type !== evaluation.merchantType ||
          String(allocation.merchant_id) !== String(evaluation.merchantId) ||
          Number(allocation.merchant_payable_minor) !== Number(evaluation.amountMinor) ||
          String(allocation.currency).trim() !== String(evaluation.currency || "NGN") ||
          allocation.calculation_version !== evaluation.calculationVersion ||
          allocation.allocation_status !== "ready") {
        throw Object.assign(new Error("The persisted merchant allocation changed or is not ready."), { code: "ALLOCATION_CHANGED" });
      }

      // Serialize submissions for the same allocation before checking for an
      // existing request. Distinct allocations remain independent and can proceed
      // concurrently; the database unique indexes remain the final safety net.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('ai-pay-allocation'), hashtext($1))",
        [String(evaluation.allocationId)]
      );

      const beneficiaryResult = await client.query(
        `SELECT id, merchant_type, merchant_id, version, verification_status, is_active
           FROM coc_ai_pay_beneficiaries
          WHERE id = $1
          FOR SHARE`,
        [evaluation.beneficiaryId]
      );
      const beneficiary = beneficiaryResult.rows[0];
      if (!beneficiary ||
          beneficiary.verification_status !== "approved" ||
          beneficiary.is_active !== true ||
          beneficiary.merchant_type !== evaluation.merchantType ||
          String(beneficiary.merchant_id) !== String(evaluation.merchantId) ||
          Number(beneficiary.version) !== Number(evaluation.beneficiaryVersion)) {
        throw Object.assign(new Error("The approved beneficiary changed. Recheck before submitting."), { code: "BENEFICIARY_CHANGED" });
      }

      const existing = await client.query(
        `SELECT id, order_id, allocation_id, agent_id, merchant_type, merchant_id,
                beneficiary_id, beneficiary_version, amount_minor, currency, status, idempotency_key
           FROM coc_ai_pay_requests
          WHERE idempotency_key = $1 OR allocation_id = $2
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE`,
        [idempotencyKey, evaluation.allocationId]
      );
      if (existing.rows[0]) {
        const prior = existing.rows[0];
        if (prior.idempotency_key === idempotencyKey &&
            String(prior.allocation_id) === String(evaluation.allocationId) &&
            String(prior.agent_id) === String(agentId) &&
            Number(prior.amount_minor) === Number(evaluation.amountMinor) &&
            String(prior.beneficiary_id) === String(evaluation.beneficiaryId)) {
          return { created: false, request: prior };
        }
        throw Object.assign(new Error("A request already exists for this allocation or idempotency key."), { code: "DUPLICATE_REQUEST" });
      }

      const id = randomUUID();
      const inserted = await client.query(
        `INSERT INTO coc_ai_pay_requests
         (id, order_id, allocation_id, agent_id, merchant_type, merchant_id,
          beneficiary_id, beneficiary_version, amount_minor, currency, status,
          idempotency_key, live_transfer_enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'submitted', $11, FALSE)
         RETURNING id, order_id, allocation_id, agent_id, merchant_type, merchant_id,
                   beneficiary_id, beneficiary_version, amount_minor, currency,
                   status, created_at, updated_at`,
        [id, evaluation.orderId, evaluation.allocationId, agentId, evaluation.merchantType,
          evaluation.merchantId, evaluation.beneficiaryId, evaluation.beneficiaryVersion,
          evaluation.amountMinor, evaluation.currency || "NGN", idempotencyKey]
      );
      await appendAudit(client, {
        requestId: id,
        beneficiaryId: evaluation.beneficiaryId,
        actorType: "agent",
        actorId: agentId,
        eventType: "ai_pay_request_submitted",
        metadata: { orderId: evaluation.orderId, allocationId: evaluation.allocationId, amountMinor: evaluation.amountMinor, currency: evaluation.currency || "NGN" }
      });
      return { created: true, request: inserted.rows[0] };
    });
  }

  async function transitionRequest({ requestId, nextStatus, actorType, actorId, reasonCode = null }) {
    // Generic/admin transitions must never settle money movement. Only a future
    // provider adapter with verified signed status evidence may do that.
    if (["paid", "failed", "reversed"].includes(nextStatus)) {
      throw Object.assign(
        new Error("Provider-confirmed terminal states require the verified provider reconciliation path."),
        { code: "PROVIDER_CONFIRMATION_REQUIRED" }
      );
    }
    const allowed = {
      submitted: ["verifying", "rejected", "cancelled"],
      verifying: ["approved", "rejected", "cancelled"],
      approved: ["processing", "cancelled"],
      processing: ["pending_provider_confirmation"],
      pending_provider_confirmation: []
    };
    return withTransaction(async client => {
      const found = await client.query(
        "SELECT id, status, beneficiary_id FROM coc_ai_pay_requests WHERE id = $1 FOR UPDATE",
        [requestId]
      );
      const current = found.rows[0];
      if (!current) return null;
      if (!allowed[current.status]?.includes(nextStatus)) {
        throw Object.assign(new Error("Invalid AI Pay request state transition."), { code: "INVALID_TRANSITION" });
      }
      const updated = await client.query(
        `UPDATE coc_ai_pay_requests
            SET status = $2, rejection_reason_code = $3, updated_at = NOW()
          WHERE id = $1
          RETURNING id, order_id, allocation_id, agent_id, merchant_type, merchant_id,
                    beneficiary_id, beneficiary_version, amount_minor, currency,
                    status, live_transfer_enabled, created_at, updated_at`,
        [requestId, nextStatus, reasonCode]
      );
      await appendAudit(client, {
        requestId,
        beneficiaryId: current.beneficiary_id,
        actorType,
        actorId,
        eventType: "ai_pay_status_" + nextStatus,
        metadata: { from: current.status, to: nextStatus, reasonCode }
      });
      return updated.rows[0];
    });
  }

  async function recordAdminReview({ requestId, reviewerId, reviewerRole, decision, reasonCode = null }) {
    if (typeof requestId !== "string" || !requestId.trim() ||
        typeof reviewerId !== "string" || !reviewerId.trim()) {
      throw new TypeError("Request and reviewer identities are required.");
    }
    return withTransaction(async client => {
      const found = await client.query(
        "SELECT id, agent_id, status FROM coc_ai_pay_requests WHERE id = $1 FOR UPDATE",
        [requestId]
      );
      const request = found.rows[0];
      if (!request) return null;
      const priorResult = await client.query(
        "SELECT reviewer_id, decision, reason_code FROM coc_ai_pay_review_decisions WHERE request_id = $1 ORDER BY created_at ASC, id ASC",
        [requestId]
      );
      const prior = priorResult.rows.map(row => ({
        reviewerId: row.reviewer_id,
        decision: row.decision,
        reasonCode: row.reason_code
      }));
      const review = evaluateAdminReview({
        request: { id: request.id, agentId: request.agent_id, status: request.status },
        decisions: prior,
        reviewerId,
        reviewerRole,
        decision,
        reasonCode
      });
      if (!review.allowed) {
        throw Object.assign(new Error("AI Pay review was not accepted."), { code: review.code });
      }
      const inserted = await client.query(
        `INSERT INTO coc_ai_pay_review_decisions
         (request_id, reviewer_id, decision, reason_code)
         VALUES ($1, $2, $3, $4)
         RETURNING id, request_id, reviewer_id, decision, reason_code, created_at`,
        [requestId, reviewerId.trim(), decision, review.decisions[review.decisions.length - 1].reasonCode]
      );
      await appendAudit(client, {
        requestId,
        actorType: "admin",
        actorId: reviewerId.trim(),
        eventType: "ai_pay_admin_review_" + decision,
        metadata: {
          reviewCode: review.code,
          approvalState: review.requestApprovalState,
          approvalsRecorded: review.decisions.filter(item => item.decision === "approve").length,
          payoutAuthorized: false
        }
      });
      return {
        decision: inserted.rows[0],
        approvalState: review.requestApprovalState,
        payoutAuthorized: false
      };
    });
  }

  async function listBeneficiaries({ merchantType = null, merchantId = null, status = null, limit = 100 } = {}) {
    const safeLimit = Math.min(200, Math.max(1, Number.isInteger(limit) ? limit : 100));
    const values = [];
    const where = [];
    if (merchantType) {
      if (!["restaurant", "business"].includes(merchantType)) throw new TypeError("Invalid merchant type.");
      values.push(merchantType);
      where.push("merchant_type = $" + values.length);
    }
    if (merchantId) { values.push(merchantId); where.push("merchant_id = $" + values.length); }
    if (status) {
      if (!["pending", "approved", "rejected", "suspended"].includes(status)) throw new TypeError("Invalid beneficiary status.");
      values.push(status);
      where.push("verification_status = $" + values.length);
    }
    values.push(safeLimit);
    const result = await pool.query(
      `SELECT id, merchant_type, merchant_id, version, bank_code, bank_name,
              verification_status, is_active, created_by, reviewed_by,
              reviewed_at, rejection_reason, created_at, updated_at
         FROM coc_ai_pay_beneficiaries
         ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY created_at DESC
        LIMIT ${values.length}`,
      values
    );
    return result.rows;
  }

  async function listRequests({ agentId = null, status = null, limit = 50, before = null } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Number.isInteger(limit) ? limit : 50));
    const values = [];
    const where = [];
    if (agentId) { values.push(agentId); where.push("agent_id = $" + values.length); }
    if (status) { values.push(status); where.push("status = $" + values.length); }
    if (before) { values.push(before); where.push("created_at < $" + values.length); }
    values.push(safeLimit);
    const result = await pool.query(
      `SELECT id, order_id, allocation_id, agent_id, merchant_type, merchant_id,
              amount_minor, currency, status, live_transfer_enabled, created_at, updated_at
         FROM coc_ai_pay_requests
         ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY created_at DESC
        LIMIT $${values.length}`,
      values
    );
    return result.rows;
  }

  // Read-only readiness data comes from the persisted allocation, beneficiary,
  // collection-evidence, and signed provider-event records. No agent-supplied
  // bank details or payout amounts are accepted here.
  async function getOrderReadinessData({ orderId } = {}) {
    if (typeof orderId !== "string" || !orderId.trim() || orderId.length > 120) {
      throw new TypeError("A valid order ID is required.");
    }
    const allocationsResult = await pool.query(
      `SELECT a.id, a.merchant_type, a.merchant_id, a.currency,
              a.merchant_payable_minor, a.calculation_version, a.allocation_status,
              b.id AS active_beneficiary_id, b.version AS active_beneficiary_version,
              r.id AS existing_request_id
         FROM coc_ai_pay_order_allocations a
         LEFT JOIN coc_ai_pay_beneficiaries b
           ON b.merchant_type = a.merchant_type
          AND b.merchant_id = a.merchant_id
          AND b.is_active = TRUE
          AND b.verification_status = 'approved'
         LEFT JOIN LATERAL (
           SELECT id FROM coc_ai_pay_requests
            WHERE allocation_id = a.id
            ORDER BY created_at DESC, id DESC
            LIMIT 1
         ) r ON TRUE
        WHERE a.order_id = $1
        ORDER BY a.created_at ASC, a.id ASC`,
      [orderId]
    );
    const evidenceResult = await pool.query(
      `SELECT ce.provider, ce.provider_transaction_id, ce.provider_event_id,
              ce.amount_minor, ce.currency, ce.evidence_digest, ce.verified_at,
              pe.provider_event_id AS matched_provider_event_id
         FROM coc_ai_pay_collection_evidence ce
         JOIN coc_ai_pay_provider_events pe
           ON pe.provider_name = ce.provider
          AND pe.provider_event_id = ce.provider_event_id
          AND pe.provider_reference = ce.provider_transaction_id
          AND pe.event_status = 'paid'
          AND pe.signature_verified = TRUE
          AND pe.processed_at IS NOT NULL
          AND pe.amount_minor = ce.amount_minor
          AND pe.currency = ce.currency
        WHERE ce.order_id = $1
          AND ce.evidence_status = 'confirmed'
          AND ce.verified_at IS NOT NULL
          AND ce.evidence_digest IS NOT NULL
        ORDER BY ce.received_at DESC
        LIMIT 1`,
      [orderId]
    );
    return {
      allocations: allocationsResult.rows.map(row => ({
        id: row.id,
        merchantType: row.merchant_type,
        merchantId: row.merchant_id,
        payableAmountMinor: Number(row.merchant_payable_minor),
        currency: String(row.currency || "NGN").trim(),
        calculationVersion: row.calculation_version,
        allocationStatus: row.allocation_status,
        beneficiaryApproved: Boolean(row.active_beneficiary_id),
        beneficiaryVersion: row.active_beneficiary_version == null ? null : Number(row.active_beneficiary_version),
        existingRequestId: row.existing_request_id || null
      })),
      collectionEvidence: evidenceResult.rows[0] ? {
        status: "confirmed",
        providerVerified: true,
        provider: evidenceResult.rows[0].provider,
        providerTransactionId: evidenceResult.rows[0].provider_transaction_id,
        providerEventId: evidenceResult.rows[0].matched_provider_event_id,
        currency: String(evidenceResult.rows[0].currency || "NGN").trim(),
        evidenceDigest: evidenceResult.rows[0].evidence_digest,
        verifiedAt: evidenceResult.rows[0].verified_at
      } : null
    };
  }

  async function listAdminReviewDecisions({ requestId, limit = 20 } = {}) {
    if (typeof requestId !== "string" || !requestId.trim()) throw new TypeError("Request ID is required.");
    const safeLimit = Math.min(100, Math.max(1, Number.isInteger(limit) ? limit : 20));
    const result = await pool.query(
      `SELECT reviewer_id, decision, reason_code, created_at
         FROM coc_ai_pay_review_decisions
        WHERE request_id = $1
        ORDER BY created_at ASC, id ASC
        LIMIT $2`,
      [requestId, safeLimit]
    );
    return result.rows;
  }

  async function listAuditEvents({ requestId, limit = 100 }) {
    if (typeof requestId !== "string" || !requestId) throw new TypeError("Request ID is required.");
    const safeLimit = Math.min(200, Math.max(1, Number.isInteger(limit) ? limit : 100));
    const result = await pool.query(
      `SELECT id, actor_type, actor_id, event_type, safe_metadata, created_at
         FROM coc_ai_pay_audit_events
        WHERE request_id = $1
        ORDER BY created_at ASC, id ASC
        LIMIT $2`,
      [requestId, safeLimit]
    );
    return result.rows;
  }

  return Object.freeze({ createPendingBeneficiary, approveBeneficiary, rejectBeneficiary, createRequest, transitionRequest, recordAdminReview, getOrderReadinessData, listAdminReviewDecisions, listBeneficiaries, listRequests, listAuditEvents });
}

module.exports = { createAiPayRepository };
