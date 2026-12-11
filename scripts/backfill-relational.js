#!/usr/bin/env node
"use strict";

// Idempotent, additive backfill from ChowOnCampus legacy JSONB storage.
// Safe by default: pass --apply to write. Never drops or edits legacy rows.
const { Pool } = require("pg");

const PROJECT_TABLES = [
  "coc_students", "coc_merchants", "coc_merchant_items",
  "coc_delivery_agents", "coc_account_credentials", "coc_order_headers", "coc_merchant_orders",
  "coc_order_items", "coc_payments", "coc_delivery_assignments",
  "coc_order_status_events"
];

function asArray(value) { return Array.isArray(value) ? value : []; }
function asObject(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function isoOrNull(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
function minor(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) : 0;
}
function stableMerchantStatus(record, type) {
  if (record?.suspended) return "suspended";
  if (type === "business") {
    if (record?.status === "approved") return "active";
    if (record?.status === "rejected") return "rejected";
    if (record?.status === "closed") return "closed";
    return "pending";
  }
  if (record?.deletedRestaurantId) return "closed";
  const verification = asObject(record?.vendorVerification);
  const fullyVerified = verification.status === "approved" &&
    verification.identityStatus === "verified" &&
    verification.businessStatus === "verified" &&
    verification.settlementStatus === "verified";
  return fullyVerified ? "active" : "pending";
}
function safeProfile(record) {
  const copy = { ...asObject(record) };
  delete copy.password;
  delete copy.passwordHash;
  delete copy.passwordSalt;
  delete copy.password_hash;
  delete copy.username;
  delete copy.items;
  delete copy.products;
  delete copy.documents;
  delete copy.paymentAccountEncrypted;
  delete copy.paymentAccountHistory;
  delete copy.vendorVerification;
  return copy;
}
function safeOrderData(order) {
  const copy = { ...asObject(order) };
  delete copy.paymentReceiptEncrypted;
  delete copy.paymentReceiptHistory;
  delete copy.paymentBankAccountEncrypted;
  delete copy.paymentBankAccount;
  copy.items = asArray(order?.items).map(item => {
    const safe = { ...asObject(item) };
    const image = String(safe.imageUrl || safe.image_url || "");
    if (image.startsWith("data:image/")) {
      delete safe.imageUrl;
      delete safe.image_url;
      safe.legacyImageRemainsInAppStore = true;
    }
    return safe;
  });
  return copy;
}
function normalizeOrderStatus(status) {
  const value = String(status || "Awaiting payment");
  if (value === "Completed") return "completed";
  if (value === "Cancelled") return "cancelled";
  if (value === "Preparing") return "preparing";
  if (value === "Ready for pickup") return "ready";
  if (value === "Out for delivery") return "out_for_delivery";
  if (value === "Confirmed") return "confirmed";
  if (value === "Awaiting admin approval") return "awaiting_review";
  return "awaiting_payment";
}
function paymentStatus(order) {
  const status = String(order?.paymentStatus || "");
  if (status.startsWith("Paid —") || status.toLowerCase() === "paid" || order?.paymentVerifiedAt) return "confirmed";
  if (order?.status === "Cancelled") return "rejected";
  if (order?.paymentMethod === "foodback" && order?.status === "Awaiting admin approval") return "under_review";
  if (order?.paymentReceiptEncrypted || order?.transactionReference) return "receipt_uploaded";
  if (order?.paymentRequestExpiredAt) return "expired";
  return "pending";
}
function merchantStatusEventStatus(value) {
  return normalizeOrderStatus(value);
}

async function loadLegacySnapshot(client) {
  const storeRows = await client.query("SELECT store_key, data FROM coc_app_store");
  const stores = Object.fromEntries(storeRows.rows.map(row => [row.store_key, row.data]));
  const orderRows = await client.query("SELECT id, data, created_at FROM coc_orders ORDER BY created_at, id");
  const legacyOrders = orderRows.rows.map(row => row.data);
  if (!legacyOrders.length && Array.isArray(stores.orders)) legacyOrders.push(...stores.orders);
  return { stores, legacyOrders, counts: {
    storeKeys: storeRows.rowCount,
    students: asArray(stores.students).length,
    addedRestaurants: asArray(stores.addedRestaurants).length,
    otherBusinesses: asArray(stores.otherBusinesses).length,
    agents: asArray(stores.deliveryAgents).length,
    orders: legacyOrders.length
  }};
}

async function backfill(client) {
  const snapshot = await loadLegacySnapshot(client);
  const { stores, legacyOrders, counts } = snapshot;
  const students = asArray(stores.students);
  const addedRestaurants = asArray(stores.addedRestaurants);
  const businesses = asArray(stores.otherBusinesses);
  const agents = asArray(stores.deliveryAgents);
  const menus = asObject(stores.restaurantMenus);\n  const locations = asObject(stores.restaurantLocations);\n  const operations = asObject(stores.restaurantOperations);\n  const suspensions = asObject(stores.restaurantSuspensions);\n  const verifications = asArray(stores.vendorVerifications);\n  const verificationByRestaurant = new Map(verifications.map(item => [String(item.restaurantId || ""), item]));
  const studentByPhone = new Map();
  const merchantById = new Map();
  const itemByMerchantAndId = new Map();
  let written = Object.fromEntries(PROJECT_TABLES.map(name => [name, 0]));
  const write = (table, result) => { written[table] += result.rowCount || 0; };

  for (const student of students) {
    if (!student?.id || !student?.phone) continue;
    studentByPhone.set(String(student.phone), student);
    const duplicateEmail = student.email ? await client.query("SELECT 1 FROM coc_students WHERE LOWER(email)=LOWER($1) AND id<>$2 LIMIT 1", [String(student.email), String(student.id)]) : { rowCount: 0 };
    const safeEmail = duplicateEmail.rowCount ? null : (student.email || null);
    const profile = safeProfile(student);
    const result = await client.query(
      `INSERT INTO coc_students
       (id, email, full_name, phone, account_status, password_hash, password_salt, premium_expires_at, created_at, updated_at, profile_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9::timestamptz,NOW()),NOW(),$10::jsonb)
       ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, full_name=EXCLUDED.full_name,
       phone=EXCLUDED.phone, account_status=EXCLUDED.account_status,
       password_hash=EXCLUDED.password_hash, password_salt=EXCLUDED.password_salt, premium_expires_at=EXCLUDED.premium_expires_at,
       profile_data=EXCLUDED.profile_data, updated_at=NOW()`,
      [String(student.id), safeEmail, String(student.name || "Student"),
       String(student.phone), student.banned ? "suspended" : "active",
       student.passwordHash || null, student.passwordSalt || null, isoOrNull(student.premiumExpiresAt),
       isoOrNull(student.createdAt), JSON.stringify(profile)]
    );
    write("coc_students", result);
    if (student.passwordSalt && student.passwordHash) {
      const credential = await client.query(
        `INSERT INTO coc_account_credentials
         (id,principal_type,principal_id,username,password_salt,password_hash,credential_data)
         VALUES ($1,'student',$2,$3,$4,$5,'{}'::jsonb)
         ON CONFLICT (principal_type,principal_id) DO UPDATE SET username=EXCLUDED.username,
         password_salt=EXCLUDED.password_salt,password_hash=EXCLUDED.password_hash,updated_at=NOW()`,
        ["legacy-credential:student:" + String(student.id), String(student.id), String(student.phone),
         String(student.passwordSalt), String(student.passwordHash)]
      );
      write("coc_account_credentials", credential);
    }
  }

  const merchantRecords = [
    { id: "CB", name: "Campus Bites", merchant_type: "restaurant", record: { id: "CB", name: "Campus Bites", items: [
      { id:"cb1",name:"Jollof Rice",price:2500,category:"Meals",emoji:"🍛" },
      { id:"cb2",name:"Fried Rice",price:3000,category:"Meals",emoji:"🍚" },
      { id:"cb3",name:"Chicken",price:1500,category:"Sides",emoji:"🍗" },
      { id:"cb4",name:"Chicken and Chips",price:3500,category:"Meals",emoji:"🍟" },
      { id:"cb5",name:"Bottle Water",price:500,category:"Drinks",emoji:"💧" }
    ] } },
    { id: "MK", name: "Mama's Kitchen", merchant_type: "restaurant", record: { id: "MK", name: "Mama's Kitchen", items: [
      { id:"mk1",name:"Beans and Plantain",price:2000,category:"Meals",emoji:"🍲" },
      { id:"mk2",name:"Spaghetti",price:1800,category:"Meals",emoji:"🍝" },
      { id:"mk3",name:"Rice and Stew",price:2200,category:"Meals",emoji:"🍚" },
      { id:"mk4",name:"Chicken",price:1500,category:"Sides",emoji:"🍗" },
      { id:"mk5",name:"Bottle Water",price:500,category:"Drinks",emoji:"💧" }
    ] } }
  ];
  for (const entry of addedRestaurants) {
    if (entry?.restaurant?.id) merchantRecords.push({
      id: String(entry.restaurant.id), name: String(entry.restaurant.name || "Restaurant"),
      merchant_type: "restaurant", record: { ...entry.restaurant, username: entry.username || null, passwordSalt: entry.passwordSalt || null, passwordHash: entry.passwordHash || null }
    });
  }
  for (const business of businesses) {
    if (business?.id) merchantRecords.push({
      id: String(business.id), name: String(business.name || "Business"),
      merchant_type: "business", record: business
    });
  }

  for (const merchant of merchantRecords) {
    const record = merchant.record;
    merchantById.set(merchant.id, merchant);
    const status = stableMerchantStatus(record, merchant.merchant_type);
    const result = await client.query(
      `INSERT INTO coc_merchants
       (id, merchant_type, name, account_status, phone, email, location_text, latitude, longitude, created_at, updated_at, profile_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz,NOW()),NOW(),$11::jsonb)
       ON CONFLICT (id) DO UPDATE SET merchant_type=EXCLUDED.merchant_type, name=EXCLUDED.name,
       account_status=EXCLUDED.account_status, phone=EXCLUDED.phone, email=EXCLUDED.email,
       location_text=EXCLUDED.location_text, latitude=EXCLUDED.latitude, longitude=EXCLUDED.longitude,
       profile_data=EXCLUDED.profile_data, updated_at=NOW()`,
      [merchant.id, merchant.merchant_type, merchant.name, status, record.phone || null,
       record.email || null, record.location || null,
       Number.isFinite(Number(record.latitude)) ? Number(record.latitude) : null,
       Number.isFinite(Number(record.longitude)) ? Number(record.longitude) : null,
       isoOrNull(record.createdAt), JSON.stringify(safeProfile(record))]
    );
    write("coc_merchants", result);
    if (record.username && record.passwordSalt && record.passwordHash) {
      const credential = await client.query(
        `INSERT INTO coc_account_credentials
         (id,principal_type,principal_id,username,password_salt,password_hash,credential_data)
         VALUES ($1,'merchant',$2,$3,$4,$5,$6::jsonb)
         ON CONFLICT (principal_type,principal_id) DO UPDATE SET username=EXCLUDED.username,
         password_salt=EXCLUDED.password_salt,password_hash=EXCLUDED.password_hash,
         credential_data=EXCLUDED.credential_data,updated_at=NOW()`,
        ["legacy-credential:merchant:" + merchant.id, merchant.id, String(record.username),
         String(record.passwordSalt), String(record.passwordHash), JSON.stringify({ merchantType: merchant.merchant_type })]
      );
      write("coc_account_credentials", credential);
    }

    const items = asArray(record.items).length ? asArray(record.items) :
      asArray(record.products).length ? asArray(record.products) : asArray(menus[merchant.id]);
    for (const item of items) {
      if (!item?.id || !item?.name) continue;
      const itemId = String(item.id);
      const relationalItemId = merchant.id + ":" + itemId;
      itemByMerchantAndId.set(merchant.id + "|" + itemId, relationalItemId);
      const itemData = { ...item };
      const rawImage = String(item.imageUrl || item.image_url || "");
      const hasInlineImage = rawImage.startsWith("data:image/");
      if (hasInlineImage) {
        delete itemData.imageUrl;
        delete itemData.image_url;
        itemData.legacyImageRemainsInAppStore = true;
      }
      const safeImageUrl = /^https:\/\//i.test(rawImage) ? rawImage : null;
      const itemResult = await client.query(
        `INSERT INTO coc_merchant_items
         (id, merchant_id, name, category, description, price_minor, currency, is_available, image_url, item_data)
         VALUES ($1,$2,$3,$4,$5,$6,'NGN',$7,$8,$9::jsonb)
         ON CONFLICT (id) DO UPDATE SET merchant_id=EXCLUDED.merchant_id, name=EXCLUDED.name,
         category=EXCLUDED.category, description=EXCLUDED.description, price_minor=EXCLUDED.price_minor,
         is_available=EXCLUDED.is_available, image_url=EXCLUDED.image_url, item_data=EXCLUDED.item_data,
         updated_at=NOW()`,
        [relationalItemId, merchant.id, String(item.name), item.category || null, item.description || null,
         minor(item.price), item.available !== false, safeImageUrl, JSON.stringify(itemData)]
      );
      write("coc_merchant_items", itemResult);
    }
  }

  for (const agent of agents) {
    if (!agent?.id) continue;
    const result = await client.query(
      `INSERT INTO coc_delivery_agents
       (id, full_name, phone, account_status, is_online, can_deliver_to_room, latitude, longitude, last_location_at, created_at, updated_at, profile_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz,NOW()),NOW(),$11::jsonb)
       ON CONFLICT (id) DO UPDATE SET full_name=EXCLUDED.full_name, phone=EXCLUDED.phone,
       account_status=EXCLUDED.account_status, is_online=EXCLUDED.is_online,
       can_deliver_to_room=EXCLUDED.can_deliver_to_room, latitude=EXCLUDED.latitude,
       longitude=EXCLUDED.longitude, last_location_at=EXCLUDED.last_location_at,
       profile_data=EXCLUDED.profile_data, updated_at=NOW()`,
      [String(agent.id), String(agent.name || "Delivery Agent"), agent.phone || null,
       agent.suspended ? "suspended" : (agent.active === false ? "inactive" : "active"),
       agent.online === true, agent.canDeliverToRoom === true || agent.roomDelivery === true,
       Number.isFinite(Number(agent.latitude)) ? Number(agent.latitude) : null,
       Number.isFinite(Number(agent.longitude)) ? Number(agent.longitude) : null,
       isoOrNull(agent.locationUpdatedAt), isoOrNull(agent.createdAt), JSON.stringify(safeProfile(agent))]
    );
    write("coc_delivery_agents", result);
    if (agent.username && agent.passwordSalt && agent.passwordHash) {
      const credential = await client.query(
        `INSERT INTO coc_account_credentials
         (id,principal_type,principal_id,username,password_salt,password_hash,credential_data)
         VALUES ($1,'agent',$2,$3,$4,$5,'{}'::jsonb)
         ON CONFLICT (principal_type,principal_id) DO UPDATE SET username=EXCLUDED.username,
         password_salt=EXCLUDED.password_salt,password_hash=EXCLUDED.password_hash,updated_at=NOW()`,
        ["legacy-credential:agent:" + String(agent.id), String(agent.id), String(agent.username),
         String(agent.passwordSalt), String(agent.passwordHash)]
      );
      write("coc_account_credentials", credential);
    }
  }

  for (const order of legacyOrders) {
    if (!order?.id) continue;
    const student = studentByPhone.get(String(order.customerPhone || ""));
    if (!student) continue; // FK safety: never fabricate a student identity.
    const merchantId = String(order.businessId || order.restaurantId || "");
    if (!merchantId) continue;
    let merchant = merchantById.get(merchantId);
    if (!merchant) {
      const name = String(order.businessName || order.restaurantName || "Legacy Merchant");
      const type = order.merchantType === "business" ? "business" : "restaurant";
      merchant = { id: merchantId, name, merchant_type: type, record: { id: merchantId, name } };
      merchantById.set(merchantId, merchant);
      await client.query(
        `INSERT INTO coc_merchants (id,merchant_type,name,account_status,profile_data)
         VALUES ($1,$2,$3,'active',$4::jsonb) ON CONFLICT (id) DO NOTHING`,
        [merchantId, type, name, JSON.stringify({ migratedFromOrder: String(order.id) })]
      );
      written.coc_merchants++;
    }

    const orderId = String(order.id);
    const merchantOrderId = "legacy-suborder:" + orderId;
    const items = asArray(order.items);
    const subtotalNaira = Number(order.subtotal ?? items.reduce((sum, item) => sum + (Number(item.price)||0) * (Number(item.quantity || item.qty)||0), 0));
    const deliveryFeeNaira = Number(order.deliveryFee ?? order.deliveryCharge ?? 300);
    const serviceFeeNaira = Number(order.serviceFee ?? order.studentServiceFee ?? 0);
    const totalNaira = Number(order.total ?? (subtotalNaira + deliveryFeeNaira + serviceFeeNaira));
    const location = order.deliveryLocation || {};
    const deliveryText = [location.hostel || order.hostel, location.block || order.block,
      location.type === "room" ? location.room || order.room : null, location.landmark || order.landmark]
      .filter(Boolean).join(", ") || "Legacy delivery location";
    const createdAt = isoOrNull(order.createdAt);
    const header = await client.query(
      `INSERT INTO coc_order_headers
       (id,student_id,order_status,fulfillment_type,delivery_location,subtotal_minor,service_fee_minor,delivery_fee_minor,total_minor,currency,payment_status,legacy_order_id,created_at,updated_at,order_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'NGN',$10,$11,COALESCE($12::timestamptz,NOW()),NOW(),$13::jsonb)
       ON CONFLICT (id) DO UPDATE SET order_status=EXCLUDED.order_status,
       fulfillment_type=EXCLUDED.fulfillment_type, delivery_location=EXCLUDED.delivery_location,
       subtotal_minor=EXCLUDED.subtotal_minor, service_fee_minor=EXCLUDED.service_fee_minor,
       delivery_fee_minor=EXCLUDED.delivery_fee_minor,total_minor=EXCLUDED.total_minor,
       payment_status=EXCLUDED.payment_status,order_data=EXCLUDED.order_data,updated_at=NOW()`,
      [orderId, String(student.id), normalizeOrderStatus(order.status),
       location.type === "room" || order.deliveryType === "room" ? "room" : "gate",
       deliveryText, minor(subtotalNaira), minor(serviceFeeNaira), minor(deliveryFeeNaira),
       minor(totalNaira), paymentStatus(order) === "confirmed" ? "paid" :
       (paymentStatus(order) === "receipt_uploaded" || paymentStatus(order) === "under_review") ? "awaiting_review" :
       paymentStatus(order) === "rejected" ? "failed" : "unpaid",
       orderId, createdAt, JSON.stringify(order)]
    );
    write("coc_order_headers", header);

    const sub = await client.query(
      `INSERT INTO coc_merchant_orders (id,parent_order_id,merchant_id,suborder_status,subtotal_minor,created_at,updated_at,legacy_suborder_id,suborder_data)
       VALUES ($1,$2,$3,$4,$5,COALESCE($6::timestamptz,NOW()),NOW(),$7,$8::jsonb)
       ON CONFLICT (id) DO UPDATE SET suborder_status=EXCLUDED.suborder_status,
       subtotal_minor=EXCLUDED.subtotal_minor,suborder_data=EXCLUDED.suborder_data,updated_at=NOW()`,
      [merchantOrderId, orderId, merchantId, normalizeOrderStatus(order.status),
       minor(subtotalNaira), createdAt, merchantOrderId, JSON.stringify({ legacyOrderId: orderId, merchantId, merchantType: merchant.merchant_type })]
    );
    write("coc_merchant_orders", sub);

    for (let index = 0; index < items.length; index++) {
      const item = items[index] || {};
      const itemId = item.id && itemByMerchantAndId.get(merchantId + "|" + String(item.id));
      const qty = Math.max(1, Math.floor(Number(item.quantity || item.qty) || 1));
      const unit = minor(item.price);
      const row = await client.query(
        `INSERT INTO coc_order_items (id,merchant_order_id,menu_item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor,item_data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
         ON CONFLICT (id) DO UPDATE SET menu_item_id=EXCLUDED.menu_item_id,
         item_name_snapshot=EXCLUDED.item_name_snapshot,quantity=EXCLUDED.quantity,
         unit_price_minor=EXCLUDED.unit_price_minor,line_total_minor=EXCLUDED.line_total_minor,item_data=EXCLUDED.item_data`,
        ["legacy-item:" + orderId + ":" + index, merchantOrderId, itemId || null,
         String(item.name || "Legacy item"), qty, unit, unit * qty, JSON.stringify(safeOrderData({ items: [item] }).items[0])]
      );
      write("coc_order_items", row);
    }

    const method = order.paymentMethod === "foodback" ? "foodback" : "bank_transfer";
    const pStatus = paymentStatus(order);
    const candidateReference = order.transactionReference ? String(order.transactionReference) : null;
    const referenceConflict = candidateReference ? await client.query("SELECT 1 FROM coc_payments WHERE payment_reference=$1 AND id<>$2 LIMIT 1", [candidateReference, "legacy-payment:" + orderId]) : { rowCount: 0 };
    const uniqueReference = referenceConflict.rowCount ? null : candidateReference;
    const payment = await client.query(
      `INSERT INTO coc_payments (id,parent_order_id,payment_method,payment_status,amount_minor,currency,payment_reference,submitted_at,reviewed_at,reviewed_by,payment_data)
       VALUES ($1,$2,$3,$4,$5,'NGN',$6,$7,$8,$9,$10::jsonb)
       ON CONFLICT (id) DO UPDATE SET payment_status=EXCLUDED.payment_status,
       amount_minor=EXCLUDED.amount_minor,payment_reference=EXCLUDED.payment_reference,
       submitted_at=EXCLUDED.submitted_at,reviewed_at=EXCLUDED.reviewed_at,
       reviewed_by=EXCLUDED.reviewed_by,payment_data=EXCLUDED.payment_data`,
      ["legacy-payment:" + orderId, orderId, method, pStatus, minor(totalNaira),
       uniqueReference, isoOrNull(order.paymentReceiptUploadedAt || order.paymentSubmittedAt),
       isoOrNull(order.paymentVerifiedAt || order.paymentReviewedAt), order.paymentVerifiedBy || null,
       JSON.stringify({ legacyOrderId: orderId, receiptPresent: Boolean(order.paymentReceiptEncrypted), receiptMimeType: order.paymentReceiptMimeType || null, legacyTransactionReference: candidateReference })]
    );
    write("coc_payments", payment);

    if (order.assignedAgentId) {
      const assignment = await client.query(
        `INSERT INTO coc_delivery_assignments (id,parent_order_id,agent_id,assignment_status,offered_at,responded_at,completed_at,assignment_data)
         SELECT $1,$2,$3,$4,COALESCE($5::timestamptz,NOW()),$6,$7,$8::jsonb
         WHERE EXISTS (SELECT 1 FROM coc_delivery_agents WHERE id=$3)
         ON CONFLICT (id) DO UPDATE SET assignment_status=EXCLUDED.assignment_status,
         responded_at=EXCLUDED.responded_at,completed_at=EXCLUDED.completed_at,assignment_data=EXCLUDED.assignment_data`,
        ["legacy-assignment:" + orderId, orderId, String(order.assignedAgentId),
         order.status === "Completed" ? "delivered" : order.status === "Out for delivery" ? "picked_up" : "accepted",
         isoOrNull(order.assignmentOfferedAt), isoOrNull(order.assignmentAcceptedAt),
         isoOrNull(order.deliveredAt || order.completedAt), JSON.stringify({ legacyOrderId: orderId })]
      );
      write("coc_delivery_assignments", assignment);
    }

    const events = asArray(order.statusHistory);
    for (let index = 0; index < events.length; index++) {
      const event = events[index] || {};
      const eventKey = orderId + ":" + index;
      await client.query(
        `INSERT INTO coc_order_status_events
         (parent_order_id,merchant_order_id,actor_type,actor_id,from_status,to_status,note,created_at,event_data)
         SELECT $1,$2,'system',NULL,NULL,$3,$4,COALESCE($5::timestamptz,NOW()),$6::jsonb
         WHERE NOT EXISTS (SELECT 1 FROM coc_order_status_events WHERE parent_order_id=$1 AND event_data->>'legacyEventKey'=$7)`,
        [orderId, merchantOrderId, merchantStatusEventStatus(event.status),
         String(event.note || event.reason || ""), isoOrNull(event.at || event.createdAt),
         JSON.stringify({ legacyEventKey: eventKey, legacyStatus: event.status }), eventKey]
      );
    }
  }

  return { counts, written };
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const url = new URL(process.env.DATABASE_URL);
  if (url.hostname.includes("-pooler")) throw new Error("Use a direct Neon connection string (hostname without -pooler) for this migration.");
  const apply = process.argv.includes("--apply");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10000 });
  const client = await pool.connect();
  try {
    if (!apply) {
      const snapshot = await loadLegacySnapshot(client);
      console.log(JSON.stringify({ mode: "dry-run", source: snapshot.counts, targetTables: PROJECT_TABLES }, null, 2));
      console.log("No rows were changed. Re-run with --apply to perform the idempotent backfill.");
      return;
    }
    await client.query("BEGIN");
    const result = await backfill(client);
    await client.query("COMMIT");
    console.log(JSON.stringify({ mode: "applied", ...result }, null, 2));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => { console.error("Relational backfill failed:", error.message); process.exitCode = 1; });
}
module.exports = { backfill, loadLegacySnapshot, normalizeOrderStatus, paymentStatus, minor, stableMerchantStatus, safeProfile, safeOrderData };
