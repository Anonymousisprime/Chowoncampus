"use strict";
const crypto = require("node:crypto");

function maskAccountNumber(last4) { return "•••• •••• " + String(last4); }

function required(value, label) {
  const out = String(value ?? "").trim();
  if (!out) throw new Error(label + " is required.");
  return out;
}

/**
 * Account numbers must be encrypted by the caller using the application's
 * approved server-side encryption key. Never pass plaintext into this module.
 * All account verification/activation is Ultimate Admin-only.
 */
async function submitAgentPayoutAccount(client, input) {
  const agentId = required(input.agentId, "Agent");
  const bankName = required(input.bankName, "Bank name");
  const accountName = required(input.accountName, "Account name");
  const ciphertext = required(input.accountNumberCiphertext, "Encrypted account number");
  const last4 = String(input.accountNumberLast4 || "");
  if (!/^\d{4}$/.test(last4)) throw new Error("Account number last four digits are invalid.");
  const agent = await client.query(
    "SELECT id FROM coc_delivery_agents WHERE id=$1 AND account_status='active' FOR SHARE",
    [agentId]
  );
  if (!agent.rowCount) throw new Error("Active delivery agent not found.");
  const activeOrders = await client.query(
    `SELECT 1 FROM coc_delivery_assignments da
     JOIN coc_order_headers h ON h.id=da.parent_order_id
     WHERE da.agent_id=$1 AND da.assignment_status IN ('accepted','picked_up')
       AND h.payment_status IN ('unpaid','awaiting_review','paid')
     LIMIT 1`,
    [agentId]
  );
  if (activeOrders.rowCount) throw new Error("Payout account cannot be changed while the agent has an active order.");
  const id = "agent-account:" + crypto.randomUUID();
  await client.query(
    `INSERT INTO coc_agent_payout_accounts
      (id,agent_id,bank_name,account_name,account_number_ciphertext,account_number_last4,verification_status,is_active)
     VALUES ($1,$2,$3,$4,$5,$6,'pending',FALSE)`,
    [id,agentId,bankName,accountName,ciphertext,last4]
  );
  await client.query(
    `INSERT INTO coc_agent_payout_account_events
      (payout_account_id,agent_id,actor_type,actor_id,event_type,note)
     VALUES ($1,$2,'agent',$2,'submitted','Account submitted for Ultimate Admin verification')`,
    [id,agentId]
  );
  return { id, verificationStatus: "pending", accountNumberMasked: "•••• " + last4 };
}

async function verifyAgentPayoutAccount(client, input) {
  if (input.actorType !== "admin" || !input.adminId) throw new Error("Only Ultimate Admin can verify agent payout accounts.");
  const accountId = required(input.accountId, "Payout account");
  const row = await client.query(
    "SELECT id,agent_id FROM coc_agent_payout_accounts WHERE id=$1 FOR UPDATE",
    [accountId]
  );
  if (!row.rowCount) throw new Error("Payout account not found.");
  const agentId = row.rows[0].agent_id;
  const activeOrders = await client.query(
    `SELECT 1 FROM coc_delivery_assignments da
     JOIN coc_order_headers h ON h.id=da.parent_order_id
     WHERE da.agent_id=$1 AND da.assignment_status IN ('accepted','picked_up')
       AND h.payment_status IN ('unpaid','awaiting_review','paid') LIMIT 1`,
    [agentId]
  );
  if (activeOrders.rowCount) throw new Error("Cannot change the verified payout account while an order is active.");
  await client.query("UPDATE coc_agent_payout_accounts SET is_active=FALSE,updated_at=NOW() WHERE agent_id=$1", [agentId]);
  await client.query(
    `UPDATE coc_agent_payout_accounts SET verification_status='verified',verified_by=$2,
       verified_at=NOW(),is_active=TRUE,updated_at=NOW() WHERE id=$1`,
    [accountId,String(input.adminId)]
  );
  await client.query(
    `INSERT INTO coc_agent_payout_account_events
      (payout_account_id,agent_id,actor_type,actor_id,event_type,note)
     VALUES ($1,$2,'admin',$3,'verified',$4)`,
    [accountId,agentId,String(input.adminId),String(input.note || "Verified by Ultimate Admin")]
  );
  return { accountId, agentId, verificationStatus: "verified", isActive: true };
}

/** Called only after an agent has accepted assignment. Returns masked account details for checkout. */
async function bindAssignedAgentCollectionAccount(client, input) {
  const parentOrderId = required(input.parentOrderId, "Parent order");
  const agentId = required(input.agentId, "Assigned agent");
  const assignment = await client.query(
    `SELECT id FROM coc_delivery_assignments
     WHERE parent_order_id=$1 AND agent_id=$2 AND assignment_status='accepted'
     ORDER BY offered_at DESC LIMIT 1 FOR UPDATE`,
    [parentOrderId,agentId]
  );
  if (!assignment.rowCount) throw new Error("The agent must accept this order before their account can be displayed.");
  const account = await client.query(
    `SELECT id,bank_name,account_name,account_number_ciphertext,account_number_last4
     FROM coc_agent_payout_accounts
     WHERE agent_id=$1 AND is_active=TRUE AND verification_status='verified'
     FOR SHARE`,
    [agentId]
  );
  if (!account.rowCount) throw new Error("The assigned agent has no verified active payout account.");
  const a = account.rows[0];
  if (typeof input.decryptAccountNumber !== "function") throw new Error("A server-side account-number decryptor is required.");
  const accountNumber = await input.decryptAccountNumber(a.account_number_ciphertext);
  if (!/^\\d{10}$/.test(String(accountNumber))) throw new Error("The assigned agent account number could not be safely decrypted.");
  const snapshot = {
    bankName:a.bank_name, accountName:a.account_name,
    accountNumberLast4:a.account_number_last4
  };
  await client.query(
    `UPDATE coc_payments SET collecting_agent_id=$2,collection_account_id=$3,
       collection_account_snapshot=$4::jsonb
     WHERE parent_order_id=$1 AND payment_status IN ('pending','receipt_uploaded','under_review')`,
    [parentOrderId,agentId,a.id,JSON.stringify(snapshot)]
  );
  return { agentId, bankName:a.bank_name, accountName:a.account_name,
    accountNumber: String(accountNumber), accountNumberLast4:a.account_number_last4,
    displayAccountNumber: maskAccountNumber(a.account_number_last4) };
}

/** Ultimate Admin records receipt verification; it does not automatically release restaurant preparation. */
async function confirmParentCollectionPayment(client, input) {
  if (input.actorType !== "admin" || !input.adminId) throw new Error("Only Ultimate Admin can confirm collected payment.");
  const parentOrderId = required(input.parentOrderId, "Parent order");
  const payment = await client.query(
    `SELECT id,amount_minor,collecting_agent_id,collection_account_id
     FROM coc_payments WHERE parent_order_id=$1 AND payment_status IN ('receipt_uploaded','under_review')
     FOR UPDATE`,
    [parentOrderId]
  );
  if (!payment.rowCount || !payment.rows[0].collecting_agent_id || !payment.rows[0].collection_account_id)
    throw new Error("No assigned-agent collection account is bound to this payment.");
  await client.query(
    `UPDATE coc_payments SET payment_status='confirmed',reviewed_at=NOW(),reviewed_by=$2
     WHERE id=$1`,
    [payment.rows[0].id,String(input.adminId)]
  );
  await client.query(
    "UPDATE coc_order_headers SET payment_status='paid',updated_at=NOW() WHERE id=$1",
    [parentOrderId]
  );
  const children = await client.query(
    `SELECT mo.id,mo.parent_order_id,mo.merchant_id,
       (mo.subtotal_minor+mo.packaging_fee_minor+mo.delivery_fee_minor) AS due_minor
     FROM coc_merchant_orders mo WHERE mo.parent_order_id=$1 ORDER BY mo.id FOR UPDATE`,
    [parentOrderId]
  );
  for (const child of children.rows) {
    await client.query(
      `INSERT INTO coc_merchant_settlements
       (id,parent_order_id,merchant_order_id,merchant_id,agent_id,amount_minor,settlement_status)
       VALUES ($1,$2,$3,$4,$5,$6,'awaiting_agent_payment')
       ON CONFLICT (merchant_order_id) DO NOTHING`,
      ["settlement:"+child.id,parentOrderId,child.id,child.merchant_id,
        payment.rows[0].collecting_agent_id,child.due_minor]
    );
  }
  return { parentOrderId, paymentStatus:"confirmed", settlementsCreated:children.rowCount };
}

/** Assigned agent submits proof; only the merchant or Ultimate Admin can confirm it. */
async function submitMerchantSettlementEvidence(client, input) {
  const settlementId = required(input.settlementId, "Settlement");
  const agentId = required(input.agentId, "Agent");
  const reference = required(input.transferReference, "Transfer reference");
  const evidenceKey = required(input.evidenceStorageKey, "Private evidence storage key");
  const result = await client.query(
    `UPDATE coc_merchant_settlements SET settlement_status='evidence_submitted',
       transfer_reference=$3,evidence_storage_key=$4,submitted_at=NOW(),updated_at=NOW()
     WHERE id=$1 AND agent_id=$2 AND settlement_status='awaiting_agent_payment'
     RETURNING id,parent_order_id,merchant_order_id,merchant_id,amount_minor`,
    [settlementId,agentId,reference,evidenceKey]
  );
  if (!result.rowCount) throw new Error("Settlement not found, not assigned to this agent, or already processed.");
  return result.rows[0];
}

async function confirmMerchantSettlement(client, input) {
  if (!["merchant","admin"].includes(input.actorType) || !input.actorId)
    throw new Error("Only the relevant merchant or Ultimate Admin can confirm settlement.");
  const settlementId = required(input.settlementId, "Settlement");
  const result = await client.query(
    `UPDATE coc_merchant_settlements SET settlement_status='confirmed',
       confirmed_at=NOW(),confirmed_by=$2,updated_at=NOW()
     WHERE id=$1 AND settlement_status='evidence_submitted'
       AND ($3='admin' OR merchant_id=$4)
     RETURNING id,parent_order_id,merchant_order_id,merchant_id`,
    [settlementId,String(input.actorId),input.actorType,String(input.merchantId || "")]
  );
  if (!result.rowCount) throw new Error("Settlement cannot be confirmed by this account or has no submitted evidence.");
  await client.query(
    "UPDATE coc_merchant_orders SET merchant_payment_status='paid',updated_at=NOW() WHERE id=$1",
    [result.rows[0].merchant_order_id]
  );
  return result.rows[0];
}

module.exports = {
  maskAccountNumber, submitAgentPayoutAccount, verifyAgentPayoutAccount, bindAssignedAgentCollectionAccount,
  confirmParentCollectionPayment, submitMerchantSettlementEvidence, confirmMerchantSettlement
};
