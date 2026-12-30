"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migrations = path.join(__dirname, "..", "migrations");
const foundation = fs.readFileSync(path.join(migrations, "20261230_ai_pay_foundation.sql"), "utf8");
const allocations = fs.readFileSync(path.join(migrations, "20261230_ai_pay_allocations_and_collection.sql"), "utf8");

test("AI Pay request rows cannot enable live transfers", () => {
  assert.match(foundation, /live_transfer_enabled BOOLEAN NOT NULL DEFAULT FALSE CHECK \(live_transfer_enabled = FALSE\)/);
});

test("AI Pay audit history rejects update and delete", () => {
  assert.match(foundation, /BEFORE UPDATE OR DELETE ON coc_ai_pay_audit_events/);
  assert.match(foundation, /AI Pay audit events are append-only/);
});

test("collection evidence rejects update and delete", () => {
  assert.match(allocations, /BEFORE UPDATE OR DELETE ON coc_ai_pay_collection_evidence/);
  assert.match(allocations, /AI Pay collection evidence is append-only/);
});

test("each AI Pay request must reference an existing merchant allocation", () => {
  assert.match(allocations, /FOREIGN KEY \(allocation_id\)/);
  assert.match(allocations, /REFERENCES coc_ai_pay_order_allocations\(id\)/);
  assert.match(allocations, /ON UPDATE RESTRICT ON DELETE RESTRICT/);
});

test("confirmed collection evidence requires verification metadata", () => {
  assert.match(allocations, /evidence_status = 'confirmed' AND verified_at IS NOT NULL/);
  assert.match(allocations, /verification_method IS NOT NULL AND evidence_digest IS NOT NULL/);
});

test("merchant allocations require a positive server-calculated amount and policy version", () => {
  assert.match(allocations, /merchant_payable_minor BIGINT NOT NULL CHECK \(merchant_payable_minor > 0\)/);
  assert.match(allocations, /calculation_version TEXT NOT NULL/);
});
