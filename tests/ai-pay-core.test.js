"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  evaluateAgentRequest,
  createNonLiveRequest,
  transitionRequest,
  publicRequestView
} = require("../lib/ai-pay-core");

const fixture = () => ({
  agentId: "AG-1",
  order: { id: "ORD-1", assignedAgentId: "AG-1", status: "Ready for pickup", collectionConfirmed: true, collectionConfirmedAt: "2026-12-30T10:00:00.000Z" },
  allocation: { id: "ALLOC-1", orderId: "ORD-1", merchantType: "restaurant", merchantId: "REST-1", payableAmountMinor: 275000, currency: "NGN", calculationVersion: "v1" },
  beneficiary: { id: "BEN-1", merchantType: "restaurant", merchantId: "REST-1", status: "approved", active: true, version: 2, accountFingerprint: "fp-approved" },
  submittedAccountFingerprint: "fp-approved",
  existingRequests: []
});

test("eligible agent request derives amount and beneficiary from server records", () => {
  const result = evaluateAgentRequest(fixture());
  assert.equal(result.eligible, true);
  assert.equal(result.amountMinor, 275000);
  assert.equal(result.beneficiaryId, "BEN-1");
  assert.equal(result.beneficiaryVersion, 2);
});

test("unassigned agent is rejected", () => {
  const input = fixture();
  input.agentId = "AG-OTHER";
  assert.equal(evaluateAgentRequest(input).code, "agent_not_assigned");
});

test("unconfirmed collection is held", () => {
  const input = fixture();
  input.order.collectionConfirmed = false;
  assert.equal(evaluateAgentRequest(input).code, "collection_not_confirmed");
});

test("agent-supplied account mismatch is rejected", () => {
  const input = fixture();
  input.submittedAccountFingerprint = "fp-other";
  assert.equal(evaluateAgentRequest(input).code, "beneficiary_mismatch");
});

test("pending or suspended beneficiary cannot be used", () => {
  const input = fixture();
  input.beneficiary.active = false;
  assert.equal(evaluateAgentRequest(input).code, "beneficiary_not_active");
});

test("duplicate active allocation request is rejected", () => {
  const input = fixture();
  input.existingRequests = [{ allocationId: "ALLOC-1", status: "approved" }];
  assert.equal(evaluateAgentRequest(input).code, "request_already_exists");
});

test("cancelled, refunded and disputed orders are blocked", () => {
  for (const status of ["Cancelled", "Refunded", "Disputed"]) {
    const input = fixture();
    input.order.status = status;
    assert.equal(evaluateAgentRequest(input).code, "order_blocked");
  }
});

test("client cannot choose amount because evaluation only reads allocation amount", () => {
  const input = fixture();
  input.clientAmount = 1;
  assert.equal(evaluateAgentRequest(input).amountMinor, 275000);
});

test("non-live request starts submitted and never enables transfer", () => {
  const request = createNonLiveRequest({
    evaluation: evaluateAgentRequest(fixture()),
    agentId: "AG-1",
    idempotencyKey: "ORD-1:ALLOC-1",
    now: "2026-12-30T10:05:00.000Z"
  });
  assert.equal(request.status, "submitted");
  assert.equal(request.liveTransferEnabled, false);
  assert.equal(request.amountMinor, 275000);
});

test("state transitions require an allowed next state and authenticated actor", () => {
  const request = createNonLiveRequest({ evaluation: evaluateAgentRequest(fixture()), agentId: "AG-1", idempotencyKey: "once" });
  const verifying = transitionRequest(request, "verifying", { actorId: "system" });
  assert.equal(verifying.status, "verifying");
  assert.throws(() => transitionRequest(verifying, "paid", { actorId: "system" }), /Invalid/);
  assert.throws(() => transitionRequest(verifying, "approved"), /authenticated actor/);
});

test("public request view excludes idempotency key and beneficiary internals", () => {
  const request = createNonLiveRequest({ evaluation: evaluateAgentRequest(fixture()), agentId: "AG-1", idempotencyKey: "private-key" });
  const view = publicRequestView(request);
  assert.equal(view.idempotencyKey, undefined);
  assert.equal(view.beneficiaryId, undefined);
});


test("generic core transitions cannot settle provider terminal states", () => {
  const request = {
    id: "REQ-1", status: "pending_provider_confirmation", orderId: "ORD-1",
    allocationId: "ALLOC-1", agentId: "AG-1", amountMinor: 230000,
    currency: "NGN", liveTransferEnabled: false
  };
  for (const status of ["paid", "failed", "reversed"]) {
    assert.throws(() => transitionRequest(request, status, { actorId: "system" }), /Invalid/);
  }
});
