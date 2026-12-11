"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  maskAccountNumber, verifyAgentPayoutAccount, confirmParentCollectionPayment,
  confirmMerchantSettlement
} = require("../lib/agent-collection-settlements");

test("checkout account masking exposes only the last four digits", () => {
  assert.equal(maskAccountNumber("4821"), "•••• •••• 4821");
});

test("agents cannot verify their own payout account", async () => {
  let queried = false;
  const client = { query: async () => { queried = true; return { rowCount: 0, rows: [] }; } };
  await assert.rejects(
    verifyAgentPayoutAccount(client, { actorType: "agent", adminId: "agent-1", accountId: "account-1" }),
    /Only Ultimate Admin/
  );
  assert.equal(queried, false);
});

test("only Ultimate Admin can confirm parent collection payment", async () => {
  let queried = false;
  const client = { query: async () => { queried = true; return { rowCount: 0, rows: [] }; } };
  await assert.rejects(
    confirmParentCollectionPayment(client, { actorType: "agent", adminId: "agent-1", parentOrderId: "order-1" }),
    /Only Ultimate Admin/
  );
  assert.equal(queried, false);
});

test("untrusted actors cannot confirm merchant settlement", async () => {
  let queried = false;
  const client = { query: async () => { queried = true; return { rowCount: 0, rows: [] }; } };
  await assert.rejects(
    confirmMerchantSettlement(client, { actorType: "agent", actorId: "agent-1", settlementId: "settlement-1" }),
    /Only the relevant merchant or Ultimate Admin/
  );
  assert.equal(queried, false);
});
