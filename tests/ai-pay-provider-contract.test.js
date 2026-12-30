"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeProviderEvidence, evaluateProviderEvidence, verifyProviderWebhook } = require("../lib/ai-pay-provider-contract");

const evidence = () => normalizeProviderEvidence({
  eventId: "evt-001", providerReference: "coc-transfer-001", providerTransferId: "tr-001",
  amountMinor: 275000, currency: "NGN", status: "paid",
  beneficiaryFingerprint: "hmac:merchant-beneficiary-v1",
  occurredAt: "2026-12-30T10:00:00.000Z"
});
const fixture = () => ({
  request: { id: "req-1", amountMinor: 275000, currency: "NGN", liveTransferEnabled: false },
  transfer: {
    amountMinor: 275000, currency: "NGN", providerReference: "coc-transfer-001",
    providerTransferId: "tr-001", beneficiaryFingerprint: "hmac:merchant-beneficiary-v1"
  },
  evidence: evidence()
});

test("normalizes provider evidence without floating point amounts", () => {
  assert.equal(evidence().amountMinor, 275000);
  assert.equal(evidence().status, "paid");
  assert.equal(evidence().currency, "NGN");
});

test("rejects invalid amount, currency, status, and timestamp", () => {
  for (const patch of [
    { amountMinor: 1.5 }, { amountMinor: -1 }, { currency: "naira" },
    { status: "success-ish" }, { occurredAt: "not-a-date" }
  ]) {
    const value = { eventId: "evt", providerReference: "ref", amountMinor: 1, currency: "NGN", status: "paid", beneficiaryFingerprint: "fp", occurredAt: "2026-12-30T10:00:00Z", ...patch };
    assert.throws(() => normalizeProviderEvidence(value));
  }
});

test("accepts matching evidence as evidence only and never settles a request", () => {
  const result = evaluateProviderEvidence(fixture());
  assert.equal(result.accepted, true);
  assert.equal(result.nextTransferStatus, "paid");
  assert.equal(result.settleRequest, false);
});

test("rejects amount, currency, reference, beneficiary, transfer ID and stale-event mismatches", () => {
  const cases = [
    ["amount_mismatch", f => { f.evidence = normalizeProviderEvidence({ ...f.evidence, amountMinor: 100 }); }],
    ["currency_mismatch", f => { f.evidence = normalizeProviderEvidence({ ...f.evidence, currency: "USD" }); }],
    ["provider_reference_mismatch", f => { f.evidence = normalizeProviderEvidence({ ...f.evidence, providerReference: "other" }); }],
    ["beneficiary_mismatch", f => { f.evidence = normalizeProviderEvidence({ ...f.evidence, beneficiaryFingerprint: "other" }); }],
    ["provider_transfer_id_mismatch", f => { f.evidence = normalizeProviderEvidence({ ...f.evidence, providerTransferId: "other" }); }],
    ["stale_provider_event", f => { f.transfer.lastProviderEventAt = "2026-12-31T10:00:00Z"; }]
  ];
  for (const [code, change] of cases) {
    const f = fixture(); change(f);
    assert.equal(evaluateProviderEvidence(f).code, code);
  }
});

test("webhook path requires provider adapter signature verification before parsing", async () => {
  const rawBody = Buffer.from("{\"event\":\"transfer\"}");
  let parsed = false;
  const adapter = {
    async verifyWebhook({ rawBody: bytes }) { return bytes.equals(rawBody); },
    async parseWebhook() { parsed = true; return evidence(); }
  };
  const result = await verifyProviderWebhook({ adapter, rawBody, headers: {} });
  assert.equal(result.eventId, "evt-001");
  assert.equal(parsed, true);
  await assert.rejects(
    verifyProviderWebhook({ adapter: { ...adapter, verifyWebhook: async () => false }, rawBody, headers: {} }),
    error => error.code === "INVALID_PROVIDER_SIGNATURE"
  );
});

test("missing raw bytes or provider-specific adapter fails closed", async () => {
  await assert.rejects(verifyProviderWebhook({ adapter: {}, rawBody: Buffer.from("x"), headers: {} }));
  await assert.rejects(verifyProviderWebhook({ adapter: { verifyWebhook: async () => true, parseWebhook: async () => evidence() }, rawBody: "x", headers: {} }));
});
