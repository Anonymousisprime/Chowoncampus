
require("dotenv").config();

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createSessionRecord, readLiveSession, createRateLimiter, applySecurityHeaders, sameOriginGuard, tokenFromCookieHeader } = require("./lib/ai-pay-security");
const { createAiPayRepository } = require("./lib/ai-pay-repository");
const { inspectOrderForAiPay } = require("./lib/ai-pay-order-readiness");
const { buildOrderPricingSnapshot } = require("./lib/ai-pay-order-pricing-snapshot");
const { buildCustomerOrderReceiptHtml } = require("./lib/receipt-generator");

const { Pool } = require("pg");
const webPush = require("web-push");
const storagePool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000, statement_timeout: 15000, query_timeout: 15000, lock_timeout: 10000 })
  : null;
const storageCache = new Map();
const persistedOrderSnapshot = new Map();
let storageWriteQueue = Promise.resolve();
const storageFiles = {
  "orders.json": "orders",
  "students.json": "students",
  "restaurant-menus.json": "restaurantMenus",
  "restaurant-locations.json": "restaurantLocations",
  "added-restaurants.json": "addedRestaurants",
  "delivery-agents.json": "deliveryAgents",
  "agent-payments.json": "agentPayments",
  "notifications.json": "notifications",
  "push-subscriptions.json": "pushSubscriptions",
  "account-passwords.json": "accountPasswords",
  "admin-accounts.json": "adminAccounts",
  "disabled-admins.json": "disabledAdmins",
  "foodback-config.json": "foodbackConfig",
  "feedback-conversations.json": "feedbackConversations",
  "delivery-area-config.json": "deliveryAreaConfig",
  "vendor-verifications.json": "vendorVerifications",
  "restaurant-operations.json": "restaurantOperations",
  "global-operations.json": "globalOperations",
  "operations-events.json": "operationsEvents",
  "operations-cases.json": "operationsCases",
  "restaurant-suspensions.json": "restaurantSuspensions",
  "restaurant-settlements.json": "restaurantSettlements",
  "restaurant-payment-settings.json": "restaurantPaymentSettings",
  "merchant-fee-payments.json": "merchantFeePayments",
  "merchant-fee-ledger-meta.json": "merchantFeeLedgerMeta",
  "campus-ads.json": "campusAds",
  "academy-data.json": "academyData",
  "other-businesses.json": "otherBusinesses",
  "foodback-markets.json": "foodbackMarkets",
  "foodback-inventory.json": "foodbackInventory",
  "foodback-price-history.json": "foodbackPriceHistory",
  "foodback-tickets.json": "foodbackTickets"
};

function readLocalJson(filename, fallback) {
  try {
    const file = path.join(__dirname, filename);
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.error("Could not read legacy data file:", filename, error.message);
    return fallback;
  }
}

async function initializePersistentStorage() {
  const definitions = [
    ["orders.json", []],
    ["students.json", []],
    ["restaurant-menus.json", {}],
    ["restaurant-locations.json", {}],
    ["added-restaurants.json", []],
    ["delivery-agents.json", []],
    ["agent-payments.json", []],
    ["notifications.json", []],
    ["push-subscriptions.json", []],
    ["account-passwords.json", {}],
    ["admin-accounts.json", []],
    ["disabled-admins.json", []],
    ["foodback-config.json", { launchStartAt: null }],
    ["feedback-conversations.json", []],
    ["delivery-area-config.json", { enabled: false, centerLatitude: null, centerLongitude: null, radiusMeters: 1200 }],
    ["vendor-verifications.json", []],
    ["restaurant-operations.json", {}],
    ["global-operations.json", { offline: false, updatedAt: null, updatedBy: null }],
    ["operations-events.json", []],
    ["operations-cases.json", []],
    ["restaurant-suspensions.json", {}],
    ["restaurant-settlements.json", []],
    ["restaurant-payment-settings.json", {}],
    ["merchant-fee-payments.json", []],
    ["merchant-fee-ledger-meta.json", { headHash: "0000000000000000000000000000000000000000000000000000000000000000", recordCount: 0 }],
    ["campus-ads.json", []],
    ["academy-data.json", { version: 1, lessons: [], faqs: [], quizzes: {}, progress: [], quizResults: [] }],
    ["other-businesses.json", []],
    ["foodback-markets.json", []],
    ["foodback-inventory.json", {}],
    ["foodback-price-history.json", {}],
    ["foodback-tickets.json", []]
  ];
  if (!storagePool) {
    for (const [filename, fallback] of definitions) {
      storageCache.set(storageFiles[filename], readLocalJson(filename, fallback));
    }
    console.warn("DATABASE_URL is not set; using local JSON storage.");
    return;
  }
  await storagePool.query(`
    CREATE TABLE IF NOT EXISTS coc_app_store (
      store_key TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Orders are stored as individual rows so concurrent order creation does not rewrite
  // one giant JSON document and overwrite unrelated orders.
  await storagePool.query(`
    CREATE TABLE IF NOT EXISTS coc_orders (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const orderCount = await storagePool.query("SELECT COUNT(*)::int AS count FROM coc_orders");
  if (orderCount.rows[0].count === 0) {
    const legacyOrders = await storagePool.query(
      "SELECT data FROM coc_app_store WHERE store_key = $1", ["orders"]
    );
    const legacy = Array.isArray(legacyOrders.rows[0]?.data) ? legacyOrders.rows[0].data : [];
    for (const order of legacy) {
      if (!order || !order.id) continue;
      await storagePool.query(
        `INSERT INTO coc_orders (id, data, created_at)
         VALUES ($1, $2::jsonb, COALESCE($3::timestamptz, NOW()))
         ON CONFLICT (id) DO NOTHING`,
        [String(order.id), JSON.stringify(order), order.createdAt || null]
      );
    }
  }
  const orderRows = await storagePool.query(
    "SELECT data FROM coc_orders ORDER BY created_at DESC, id DESC"
  );
  const orders = orderRows.rows.map(row => row.data);
  storageCache.set("orders", orders);
  persistedOrderSnapshot.clear();
  for (const order of orders) {
    if (order?.id) persistedOrderSnapshot.set(String(order.id), JSON.stringify(order));
  }
  for (const [filename, fallback] of definitions) {
    if (filename === "orders.json") continue;
    const key = storageFiles[filename];
    const existing = await storagePool.query(
      "SELECT data FROM coc_app_store WHERE store_key = $1", [key]
    );
    if (existing.rows.length) {
      storageCache.set(key, existing.rows[0].data);
      continue;
    }
    const legacyData = readLocalJson(filename, fallback);
    await storagePool.query(
      "INSERT INTO coc_app_store (store_key, data) VALUES ($1, $2::jsonb) ON CONFLICT (store_key) DO NOTHING",
      [key, JSON.stringify(legacyData)]
    );
    const seeded = await storagePool.query(
      "SELECT data FROM coc_app_store WHERE store_key = $1", [key]
    );
    storageCache.set(key, seeded.rows[0]?.data ?? legacyData);
  }
  console.log("Persistent PostgreSQL storage initialized.");
}

function readStoredJson(filePath, fallback) {
  const filename = path.basename(filePath);
  const key = storageFiles[filename];
  if (!key) throw new Error("Unknown persistent storage file: " + filename);
  if (storageCache.has(key)) return storageCache.get(key);
  const data = readLocalJson(filename, fallback);
  storageCache.set(key, data);
  return data;
}

function saveStoredJson(filePath, data) {
  const filename = path.basename(filePath);
  const key = storageFiles[filename];
  if (!key) throw new Error("Unknown persistent storage file: " + filename);
  storageCache.set(key, data);
  if (storagePool) {
    if (key === "orders") {
      const current = new Map();
      for (const order of Array.isArray(data) ? data : []) {
        if (!order?.id) continue;
        const id = String(order.id);
        current.set(id, {
          serialized: JSON.stringify(order),
          createdAt: order.createdAt || null
        });
      }
      // Persist changed rows only. A full in-memory snapshot is never treated as
      // an instruction to delete database rows: stale snapshots or a dashboard
      // refresh must never erase orders that are not present in that snapshot.
      // Advance the persisted snapshot only after each database write succeeds,
      // so a failed write is retried on the next save instead of being skipped.
      storageWriteQueue = storageWriteQueue.catch(() => {}).then(async () => {
        for (const [id, order] of current) {
          if (persistedOrderSnapshot.get(id) === order.serialized) continue;
          await storagePool.query(
            `INSERT INTO coc_orders (id, data, created_at, updated_at)
             VALUES ($1, $2::jsonb, COALESCE($3::timestamptz, NOW()), NOW())
             ON CONFLICT (id) DO UPDATE
             SET data = EXCLUDED.data, created_at = EXCLUDED.created_at, updated_at = NOW()`,
            [id, order.serialized, order.createdAt]
          );
          persistedOrderSnapshot.set(id, order.serialized);
        }
      });
      storageWriteQueue.catch(error => {
        console.error("PostgreSQL order persistence failed:", error.message);
      });
      return;
    }
    const serialized = JSON.stringify(data);
    storageWriteQueue = storageWriteQueue.catch(() => {}).then(() =>
      storagePool.query(
        `INSERT INTO coc_app_store (store_key, data, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (store_key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
        [key, serialized]
      )
    );
    storageWriteQueue.catch(error => {
      console.error("PostgreSQL persistence write failed for " + key + ":", error.message);
    });
  } else {
    const temp = filePath + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(temp, filePath);
  }
}


async function start() {
  await initializePersistentStorage();

const app = express();
const PORT = process.env.PORT || (process.env.RENDER_SERVICE_ID ? 10000 : 3000);
const IS_PRODUCTION = process.env.NODE_ENV === "production";
app.disable("x-powered-by");
// Render terminates TLS at one trusted proxy hop. Keep this explicit so IP-based
// throttling uses the client address supplied by the platform proxy.
if (process.env.RENDER_SERVICE_ID) app.set("trust proxy", 1);
app.use(applySecurityHeaders);
app.use(sameOriginGuard(String(process.env.COC_ALLOWED_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean)));
const staffLoginRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000, max: 8,
  keyGenerator: req => (req.ip || "unknown") + ":" + String(req.body.username || "").trim().toLowerCase().slice(0, 120),
  message: "Too many sign-in attempts for this account from this connection. Please wait 15 minutes and try again."
});
const staffLoginNetworkLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 60, message: "Too many sign-in attempts from this connection. Please wait and try again." });
const studentLoginRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000, max: 8,
  keyGenerator: req => (req.ip || "unknown") + ":" + String(req.body.phone || "").trim().slice(0, 40),
  message: "Too many sign-in attempts for this account from this connection. Please wait 15 minutes and try again."
});
const studentLoginNetworkLimit = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 120, message: "Too many sign-in attempts from this connection. Please wait and try again." });
const registrationRateLimit = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 30, message: "Too many account creation attempts. Please try again later." });
const aiPayReadinessRateLimit = createRateLimiter({ windowMs: 60 * 1000, max: 20, keyGenerator: req => String(req.account?.agentId || "unknown") + ":" + String(req.ip || req.socket?.remoteAddress || "unknown"), message: "Too many AI Pay readiness checks. Please wait a minute and try again." });
// Fixed delivery fee for every order.
const FIXED_DELIVERY_FEE = 300;
const STUDENT_PAYMENT_FEE_RATE = 0.01;

app.use(express.json({ limit: "24mb", verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
// Revalidate static assets on ordinary refreshes so browsers do not keep stale
// dashboard JavaScript/CSS after a deployment. Hashed/versioned assets can be
// cached by the browser only after it has revalidated the current response.
app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  lastModified: true,
  setHeaders(res, filePath) {
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
  }
}));
app.use((req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = function (body) {
    // Read-only requests must not wait behind the database write queue.
    // A slow or stuck background write must never leave dashboards spinning
    // while they are only trying to read records.
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      sendJson(body);
      return res;
    }
    storageWriteQueue.then(() => sendJson(body)).catch(error => {
      console.error("Unable to persist request data:", error.message);
      if (!res.headersSent) {
        res.statusCode = 500;
        sendJson({ error: "Could not save data. Please try again." });
      }
    });
    return res;
  };
  next();
});

// Demo storage only. Use a persistent database before public launch.
const DATA_FILE = path.join(__dirname, "orders.json");
const sessions = new Map();
const ACCOUNT_PASSWORDS_FILE = path.join(__dirname, "account-passwords.json");
function readAccountPasswords() { return readStoredJson(ACCOUNT_PASSWORDS_FILE, {}); }
function saveAccountPasswords(records) { saveStoredJson(ACCOUNT_PASSWORDS_FILE, records); }

let restaurants = [
  {
    id: "CB",
    name: "Campus Bites",
    description: "Campus favourites, freshly prepared.",
    items: [
      { id: "cb1", name: "Jollof Rice", price: 2500, category: "Meals", emoji: "🍛" },
      { id: "cb2", name: "Fried Rice", price: 3000, category: "Meals", emoji: "🍚" },
      { id: "cb3", name: "Chicken", price: 1500, category: "Sides", emoji: "🍗" },
      { id: "cb4", name: "Chicken and Chips", price: 3500, category: "Meals", emoji: "🍟" },
      { id: "cb5", name: "Bottle Water", price: 500, category: "Drinks", emoji: "💧" }
    ]
  },
  {
    id: "MK",
    name: "Mama's Kitchen",
    description: "Homemade goodness for hungry students.",
    items: [
      { id: "mk1", name: "Beans and Plantain", price: 2000, category: "Meals", emoji: "🍲" },
      { id: "mk2", name: "Spaghetti", price: 1800, category: "Meals", emoji: "🍝" },
      { id: "mk3", name: "Rice and Stew", price: 2200, category: "Meals", emoji: "🍚" },
      { id: "mk4", name: "Chicken", price: 1500, category: "Sides", emoji: "🍗" },
      { id: "mk5", name: "Bottle Water", price: 500, category: "Drinks", emoji: "💧" }
    ]
  }
];

const restaurantSuspensions = readStoredJson(path.join(__dirname, "restaurant-suspensions.json"), {});
for (const restaurant of restaurants) {
  const saved = restaurantSuspensions[restaurant.id];
  if (saved) Object.assign(restaurant, saved);
}

let agents = [];

// Never put actual passwords in this file or commit them to GitHub.
let accounts = [
  {
    username: (process.env.ADMIN_USERNAME || "coc_owner_2026").trim().toLowerCase(),
    password: process.env.ADMIN_PASSWORD || "",
    role: "admin",
    name: "Chowoncampus Admin"
  },
  {
    username: (process.env.SUPERADMIN_USERNAME || "Anonymousisprime").trim().toLowerCase(),
    password: process.env.SUPERADMIN_PASSWORD || "",
    role: "admin",
    isSuperAdmin: true,
    name: "Anonymous Is Prime — Ultimate Admin"
  },
  {
    username: "campusbites",
    password: process.env.CAMPUSBITES_PASSWORD || "",
    role: "restaurant",
    restaurantId: "CB",
    name: "Campus Bites"
  },
  {
    username: "mamaskitchen",
    password: process.env.MAMASKITCHEN_PASSWORD || "",
    role: "restaurant",
    restaurantId: "MK",
    name: "Mama's Kitchen"
  }
];

if (accounts.some(account => !account.password)) {
  throw new Error(
    "Missing login passwords. Set ADMIN_PASSWORD, CAMPUSBITES_PASSWORD, " +
    "and MAMASKITCHEN_PASSWORD in .env."
  );
}

// Dynamically created restaurant partners and their hashed login credentials.
const RESTAURANTS_FILE = path.join(__dirname, "added-restaurants.json");
function readAddedRestaurants() {
  return readStoredJson(RESTAURANTS_FILE, []);
}
function saveAddedRestaurants(records) {
  saveStoredJson(RESTAURANTS_FILE, records);
}
const addedRestaurantRecords = readAddedRestaurants();
for (const record of addedRestaurantRecords) {
  if (record.restaurant && record.username && record.passwordSalt && record.passwordHash) {
    restaurants.push(record.restaurant);
    accounts.push({
      username: record.username,
      role: "restaurant",
      restaurantId: record.restaurant.id,
      name: record.restaurant.name,
      passwordSalt: record.passwordSalt,
      passwordHash: record.passwordHash
    });
  }
}
// Tombstones keep deleted seeded and partner restaurants deleted across restarts.
const deletedRestaurantIds = new Set(addedRestaurantRecords
  .map(record => record.deletedRestaurantId)
  .filter(Boolean));
restaurants = restaurants.filter(restaurant => !deletedRestaurantIds.has(restaurant.id));
accounts = accounts.filter(account => account.role !== "restaurant" || !deletedRestaurantIds.has(account.restaurantId));

// Restaurant GPS coordinates are persisted separately so seeded and admin-created partners
// keep their pickup pins across server restarts.
const RESTAURANT_LOCATIONS_FILE = path.join(__dirname, "restaurant-locations.json");
function readRestaurantLocations() {
  return readStoredJson(RESTAURANT_LOCATIONS_FILE, {});
}
function saveRestaurantLocations(data) {
  saveStoredJson(RESTAURANT_LOCATIONS_FILE, data);
}
const restaurantLocationCoordinates = readRestaurantLocations();
for (const restaurant of restaurants) {
  const saved = restaurantLocationCoordinates[restaurant.id];
  if (saved && Number.isFinite(Number(saved.latitude)) && Number.isFinite(Number(saved.longitude))) {
    restaurant.latitude = Number(saved.latitude);
    restaurant.longitude = Number(saved.longitude);
  }
}
const RESTAURANT_PAYMENT_SETTINGS_FILE = path.join(__dirname, "restaurant-payment-settings.json");
function readRestaurantPaymentSettings() { return readStoredJson(RESTAURANT_PAYMENT_SETTINGS_FILE, {}); }
function saveRestaurantPaymentSettings(records) { saveStoredJson(RESTAURANT_PAYMENT_SETTINGS_FILE, records); }
const restaurantPaymentSettings = readRestaurantPaymentSettings();
for (const restaurant of restaurants) Object.assign(restaurant, restaurantPaymentSettings[restaurant.id] || {});

// Restaurant menu overrides are kept separately so menu edits survive app restarts
// when the deployment has persistent storage configured.
const MENUS_FILE = path.join(__dirname, "restaurant-menus.json");
function readMenuOverrides() {
  return readStoredJson(MENUS_FILE, {});
}
function saveMenuOverrides(data) {
  saveStoredJson(MENUS_FILE, data);
}
const RESTAURANT_OPERATIONS_FILE = path.join(__dirname, "restaurant-operations.json");
function readRestaurantOperations() {
  return readStoredJson(RESTAURANT_OPERATIONS_FILE, {});
}
function saveRestaurantOperations(records) {
  saveStoredJson(RESTAURANT_OPERATIONS_FILE, records);
}
const GLOBAL_OPERATIONS_FILE = path.join(__dirname, "global-operations.json");
function readGlobalOperations() {
  const record = readStoredJson(GLOBAL_OPERATIONS_FILE, { offline: false, updatedAt: null, updatedBy: null }) || {};
  return { offline: record.offline === true, updatedAt: record.updatedAt || null, updatedBy: record.updatedBy || null };
}
function saveGlobalOperations(record) {
  saveStoredJson(GLOBAL_OPERATIONS_FILE, {
    offline: record.offline === true,
    updatedAt: record.updatedAt || null,
    updatedBy: record.updatedBy || null
  });
}
function globalOperationsAreOffline() {
  return readGlobalOperations().offline;
}
const OPERATIONS_EVENTS_FILE = path.join(__dirname, "operations-events.json");
const OPERATIONS_CASES_FILE = path.join(__dirname, "operations-cases.json");
function readOperationsEvents() { return readStoredJson(OPERATIONS_EVENTS_FILE, []); }
function saveOperationsEvents(events) { saveStoredJson(OPERATIONS_EVENTS_FILE, events.slice(0, 20000)); }
function readOperationsCases() { return readStoredJson(OPERATIONS_CASES_FILE, []); }
function saveOperationsCases(cases) { saveStoredJson(OPERATIONS_CASES_FILE, cases.slice(0, 10000)); }
function recordOperationsEvent(event) {
  const events = readOperationsEvents();
  events.unshift({ id: crypto.randomUUID(), occurredAt: new Date().toISOString(), ...event });
  saveOperationsEvents(events);
}
function getRestaurantOperations(restaurantId) {
  const record = readRestaurantOperations()[String(restaurantId)] || {};
  return {
    online: record.online === true,
    ordersPaused: record.ordersPaused === true,
    pauseReason: String(record.pauseReason || ""),
    operationsUpdatedAt: record.updatedAt || null
  };
}
function restaurantAcceptsOrders(restaurant) {
  if (globalOperationsAreOffline()) return false;
  if (!restaurant || !vendorIsApproved(restaurant.id)) return false;
  const operations = getRestaurantOperations(restaurant.id);
  return operations.online && !operations.ordersPaused;
}
const menuOverrides = readMenuOverrides();
for (const restaurant of restaurants) {
  if (Array.isArray(menuOverrides[restaurant.id])) restaurant.items = menuOverrides[restaurant.id];
  restaurant.items = restaurant.items.map(item => ({ ...item, available: item.available !== false }));
}

/* Delivery agents are created by an administrator. JSON storage is demo storage;
   use a persistent database before relying on this for live operations. */
const AGENTS_FILE = path.join(__dirname, "delivery-agents.json");
function readAgentRecords() {
  return readStoredJson(AGENTS_FILE, []);
}
function saveAgentRecords(records) {
  saveStoredJson(AGENTS_FILE, records);
}
const AGENT_PAYMENTS_FILE = path.join(__dirname, "agent-payments.json");
function readAgentPayments() { return readStoredJson(AGENT_PAYMENTS_FILE, []); }
function saveAgentPayments(records) { saveStoredJson(AGENT_PAYMENTS_FILE, records); }
const AGENT_EARNING_PER_DELIVERY = Math.max(0, Math.round(Number(process.env.AGENT_EARNING_PER_DELIVERY || 100)));
const agentRecords = readAgentRecords();
agents = agentRecords.map(record => ({
  id: record.id,
  name: record.name,
  username: record.username,
  agentType: record.agentType || "leg",
  gender: record.gender || "",
  online: Boolean(record.online),
  activeOrderId: record.activeOrderId || null,
  createdAt: record.createdAt || null
}));
for (const record of agentRecords) {
  if (record.id && record.username && record.passwordSalt && record.passwordHash) {
    accounts.push({
      username: record.username,
      role: "agent",
      agentId: record.id,
      name: record.name,
      passwordSalt: record.passwordSalt,
      passwordHash: record.passwordHash
    });
  }
}

function readOrders() {
  return readStoredJson(DATA_FILE, []);
}

function saveOrders(orders) {
  saveStoredJson(DATA_FILE, orders);
}

const NOTIFICATIONS_FILE = path.join(__dirname, "notifications.json");
function readNotifications() { return readStoredJson(NOTIFICATIONS_FILE, []); }
function saveNotifications(items) { saveStoredJson(NOTIFICATIONS_FILE, items.slice(0, 2000)); }

const PUSH_SUBSCRIPTIONS_FILE = path.join(__dirname, "push-subscriptions.json");
function readPushSubscriptions() { return readStoredJson(PUSH_SUBSCRIPTIONS_FILE, []); }
function savePushSubscriptions(items) { saveStoredJson(PUSH_SUBSCRIPTIONS_FILE, items.slice(-5000)); }
const PUSH_VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const PUSH_VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const PUSH_VAPID_CONFIGURED = Boolean(PUSH_VAPID_PUBLIC_KEY && PUSH_VAPID_PRIVATE_KEY);
if (PUSH_VAPID_CONFIGURED) webPush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:support@chowoncampus.com", PUSH_VAPID_PUBLIC_KEY, PUSH_VAPID_PRIVATE_KEY);
function pushSubscriptionBelongsToTarget(subscription, target) {
  if (!subscription || !target || subscription.role !== target.role) return false;
  if (target.role === "admin") return true;
  if (target.role === "student") return Boolean(target.username && subscription.username === target.username);
  if (target.role === "restaurant") return Boolean(target.restaurantId && subscription.restaurantId === target.restaurantId);
  if (target.role === "business") return Boolean(target.businessId && subscription.businessId === target.businessId);
  if (target.role === "agent") return Boolean(target.agentId && subscription.agentId === target.agentId);
  return false;
}
function sendPushToTarget(target, payload) {
  if (!PUSH_VAPID_CONFIGURED) return;
  for (const record of readPushSubscriptions().filter(item => pushSubscriptionBelongsToTarget(item, target))) {
    webPush.sendNotification(record.subscription, JSON.stringify(payload)).catch(error => {
      if (error.statusCode === 404 || error.statusCode === 410) {
        savePushSubscriptions(readPushSubscriptions().filter(item => item.endpoint !== record.endpoint));
      } else console.error("Push notification delivery failed:", error.statusCode || "", error.message || error);
    });
  }
}

function createNotification(target, title, message, orderId = null) {
  const items = readNotifications();
  items.unshift({ id: crypto.randomUUID(), ...target, title, message, orderId, createdAt: new Date().toISOString(), read: false });
  saveNotifications(items);
  sendPushToTarget(target, { title, body: message, orderId, url: "/" });
}
function notifyOrderParties(order, title, message) {
  createNotification({ role: "student", username: order.customerPhone }, title, message, order.id);
  if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, title, `${order.id}: ${message}`, order.id);
  else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, title, `${order.id}: ${message}`, order.id);
  createNotification({ role: "admin" }, title, `${order.id}: ${message}`, order.id);

  // Let every delivery agent know a paid order has arrived, even if they are not
  // currently on the website. The actual pickup offer is still sent separately
  // when the restaurant marks the order ready.
  const agentMessage = `${order.id}: A paid order has arrived at ${order.restaurantName}. No pickup action is needed yet; you will receive a separate offer when it is ready.`;
  const agentTargets = readAgentRecords().filter(agent => agent && agent.id);
  for (const agent of agentTargets) {
    createNotification({ role: "agent", agentId: agent.id }, "New paid order — awaiting preparation", agentMessage, order.id);
  }
}

function notifyOrderStatusChanged(order, previousStatus, newStatus) {
  const title = "Order update";
  let studentMessage = `Your order status is now: ${newStatus}.`;
  if (newStatus === "Ready for pickup") {
    studentMessage = "Your order is ready and is being prepared for dispatch.";
  } else if (newStatus === "Out for delivery") {
    studentMessage = "Your order is on its way. Please be ready to collect it at the gate.";
  } else if (newStatus === "Completed") {
    studentMessage = "Your order has been delivered. Thank you for using ChowOnCampus!";
  } else if (newStatus === "Cancelled") {
    studentMessage = "Your order has been cancelled. Open ChowOnCampus for details.";
  }

  createNotification({ role: "student", username: order.customerPhone }, title, studentMessage, order.id);
  if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, title, `Order ${order.id}: status changed from ${previousStatus} to ${newStatus}.`, order.id);
  else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, title, `Order ${order.id}: status changed from ${previousStatus} to ${newStatus}.`, order.id);
  createNotification({ role: "admin" }, title,
    `Order ${order.id}: status changed from ${previousStatus} to ${newStatus}.`, order.id);
  if (order.assignedAgentId) createNotification({ role: "agent", agentId: order.assignedAgentId }, title,
    `Order ${order.id}: status changed from ${previousStatus} to ${newStatus}.`, order.id);
}


const smartNotificationKeys = new Set();
const restaurantOnlineSnapshot = new Map();
let smartNotificationSweepRunning = false;

function createSmartNotificationOnce(target, key, title, message) {
  if (!target || !key || smartNotificationKeys.has(key)) return false;
  const items = readNotifications();
  if (items.some(item => item.smartKey === key)) {
    smartNotificationKeys.add(key);
    return false;
  }
  items.unshift({ id: crypto.randomUUID(), ...target, title, message, orderId: null,
    createdAt: new Date().toISOString(), read: false, category: "campus-activity", smartKey: key });
  saveNotifications(items);
  smartNotificationKeys.add(key);
  sendPushToTarget(target, { title, body: message, url: "/" });
  return true;
}

function smartNotificationEligibleOrders(orders) {
  const accepted = new Set(["Confirmed", "Preparing", "Ready for pickup", "Out for delivery", "Completed"]);
  return orders.filter(order => accepted.has(order.status) &&
    isVerifiedOrderPayment(order));
}

function smartDistanceMeters(lat1, lon1, lat2, lon2) {
  const radians = value => value * Math.PI / 180;
  const dLat = radians(lat2 - lat1), dLon = radians(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function runSmartNotificationSweep() {
  if (smartNotificationSweepRunning) return;
  smartNotificationSweepRunning = true;
  try {
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const orders = readOrders();
    const students = readStudents();
    const paidOrders = smartNotificationEligibleOrders(orders);

    const todaysOrders = paidOrders.filter(order => {
      const created = new Date(order.createdAt || order.updatedAt || 0);
      return !Number.isNaN(created.getTime()) && created.toISOString().slice(0, 10) === today;
    });
    const studentsOrderedToday = new Set(todaysOrders.map(order => String(order.customerPhone || "")).filter(Boolean)).size;
    if (studentsOrderedToday > 0) {
      const dailyMessage = studentsOrderedToday + " student" + (studentsOrderedToday === 1 ? "" : "s") + " ordered today.";
      const existingNotifications = readNotifications();
      let dailyUpdates = false;
      for (const student of students) {
        const key = "daily-orders:" + today + ":" + student.phone;
        const existing = existingNotifications.find(item => item.smartKey === key);
        if (existing) {
          if (existing.message !== dailyMessage) {
            existing.message = dailyMessage;
            dailyUpdates = true;
          }
          smartNotificationKeys.add(key);
        } else {
          createSmartNotificationOnce(
            { role: "student", username: student.phone },
            key,
            "Campus activity today",
            dailyMessage
          );
        }
      }
      if (dailyUpdates) saveNotifications(existingNotifications);
    }

    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
    const trendCounts = new Map();
    for (const order of paidOrders) {
      const timestamp = new Date(order.createdAt || 0).getTime();
      if (!Number.isFinite(timestamp) || timestamp < weekAgo || timestamp > now) continue;
      trendCounts.set(order.restaurantId, (trendCounts.get(order.restaurantId) || 0) + 1);
    }
    const trending = [...trendCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (trending && trending[1] >= 3) {
      const restaurant = restaurants.find(item => item.id === trending[0]);
      if (restaurant) for (const student of students) createSmartNotificationOnce(
        { role: "student", username: student.phone },
        "trending:" + today + ":" + restaurant.id + ":" + student.phone,
        restaurant.name + " is trending",
        restaurant.name + " is trending on campus this week. See what's popular."
      );
    }

    for (const restaurant of restaurants) {
      const isOpen = restaurantAcceptsOrders(restaurant);
      const previous = restaurantOnlineSnapshot.get(restaurant.id);
      restaurantOnlineSnapshot.set(restaurant.id, isOpen);
      if (previous !== false || !isOpen) continue;
      const favourites = new Map();
      for (const order of paidOrders) {
        const phone = String(order.customerPhone || "");
        if (!phone) continue;
        const counts = favourites.get(phone) || new Map();
        counts.set(order.restaurantId, (counts.get(order.restaurantId) || 0) + 1);
        favourites.set(phone, counts);
      }
      for (const student of students) {
        const counts = favourites.get(student.phone);
        if (!counts?.size) continue;
        const favouriteId = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
        if (favouriteId === restaurant.id) createSmartNotificationOnce(
          { role: "student", username: student.phone },
          "favourite-open:" + restaurant.id + ":" + (getRestaurantOperations(restaurant.id).operationsUpdatedAt || today) + ":" + student.phone,
          "Your favourite restaurant just opened",
          restaurant.name + " is now accepting orders again."
        );
      }
    }

    const agentRecords = readAgentRecords();
    for (const order of orders) {
      if (order.status !== "Out for delivery" || order.approachingHostelNotifiedAt || !order.assignedAgentId) continue;
      const destination = order.deliveryLocation || {};
      if (!validCoordinatePair(destination.latitude, destination.longitude)) continue;
      const agent = agentRecords.find(item => item.id === order.assignedAgentId);
      if (!agent || !validCoordinatePair(agent.latitude, agent.longitude) || !agent.locationUpdatedAt) continue;
      const age = now - new Date(agent.locationUpdatedAt).getTime();
      if (!Number.isFinite(age) || age < 0 || age > 90000) continue;
      const distance = smartDistanceMeters(Number(agent.latitude), Number(agent.longitude), Number(destination.latitude), Number(destination.longitude));
      if (distance > 250) continue;
      createNotification(
        { role: "student", username: order.customerPhone },
        "Your delivery agent is approaching your hostel",
        "Your delivery agent is about " + Math.max(1, Math.round(distance)) + " metres from your delivery pin. Please get ready to collect your order.",
        order.id
      );
      order.approachingHostelNotifiedAt = new Date(now).toISOString();
      saveOrders(orders);
    }
  } catch (error) {
    console.error("Smart campus notification sweep failed:", error.message);
  } finally {
    smartNotificationSweepRunning = false;
  }
}

function safeAccount(account) {
  return {
    username: account.username,
    role: account.role,
    name: account.name,
    restaurantId: account.restaurantId || null,
    agentId: account.agentId || null,
    isSuperAdmin: Boolean(account.isSuperAdmin),
    businessId: account.businessId || null
  };
}

function getSession(req) {
  const token = tokenFromCookieHeader(req.headers.cookie);
  return readLiveSession(sessions, token);
}

function requireLogin(req, res, next) {
  const session = getSession(req);

  if (!session) {
    return res.status(401).json({ error: "Please log in first." });
  }

  req.account = session;
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    const session = getSession(req);

    if (!session) {
      return res.status(401).json({ error: "Please log in first." });
    }

    if (!roles.includes(session.role)) {
      return res.status(403).json({
        error: "You don't have permission to do that."
      });
    }

    req.account = session;
    if (session.role === "restaurant") {
      const partner = restaurants.find(item => item.id === session.restaurantId);
      if (partner?.suspended) {
        const reason = String(partner.suspensionReason || "").trim();
        return res.status(403).json({
          error: "This restaurant account is suspended. Reason: " + (reason || "No reason was recorded.") + " Contact support on 09169398221 to request an appeal review.",
          reason: reason || "No reason was recorded. Please contact ChowOnCampus support.",
          support: "09169398221",
          appeal: "Contact ChowOnCampus support to request a review by the Ultimate Admin."
        });
      }
    }
    if (session.role === "business") {
      const business = readOtherBusinesses().find(item => item.id === session.businessId);
      if (!business || business.status !== "approved" || business.suspended) return res.status(403).json({ error: "This business account is not approved or is suspended. Contact ChowOnCampus support on 09169398221." });
    }
    if (session.role === "agent") {
      const agent = readAgentRecords().find(item => item.id === session.agentId);
      if (agent?.suspended) {
        const reason = String(agent.suspensionReason || "").trim();
        return res.status(403).json({
          error: "Your delivery-agent account is suspended. Reason: " + (reason || "No reason was recorded.") + " Contact support on 09169398221 to request an appeal review.",
          reason: reason || "No reason was recorded. Please contact ChowOnCampus support.",
          support: "09169398221",
          appeal: "Contact ChowOnCampus support to request a review by the Ultimate Admin."
        });
      }
    }
    next();
  };
}

function isVerifiedOrderPayment(order) { return String(order?.paymentStatus || "").startsWith("Paid —") || order?.paymentStatus === "Paid — demo verified"; }

function publicOrder(order, includeReceipt = false) {
  const { chatMessages, paymentEmail, deliveryCode, deliveryCodeAttempts, deliveryCodeLocked, pickupVerificationCode, pickupCodeAttempts, pickupCodeLocked, pickupCodeVerifiedAt, pickupCodeVerifiedBy, paymentReceiptEncrypted, paymentReceiptHistory, paymentReferenceHistory, paymentReceiptMimeType, paymentReceiptFileName, paymentReceiptUploadedAt, transactionReference, paymentVerification, paymentBankAccountEncrypted, aiPayPricingSnapshot, merchantWhatsAppNumber, ...safeOrder } = order;
  if (includeReceipt && paymentReceiptEncrypted) {
    try {
      safeOrder.paymentReceiptDataUrl = "data:" + String(order.paymentReceiptMimeType || "image/jpeg") + ";base64," + decryptVendorDocument(paymentReceiptEncrypted).toString("base64");
      safeOrder.paymentReceiptFileName = order.paymentReceiptFileName || "payment-receipt";
      safeOrder.paymentReceiptMimeType = order.paymentReceiptMimeType || "image/jpeg";
      safeOrder.paymentReceiptUploadedAt = order.paymentReceiptUploadedAt || null;
      safeOrder.transactionReference = order.transactionReference || "";
      safeOrder.paymentVerification = order.paymentVerification || null;
    } catch { safeOrder.paymentReceiptUnavailable = true; }
  }
  return safeOrder;
}

function createDeliveryCode() {
  // Four characters, excluding ambiguous I/O/0/1 characters for reliable handover.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let index = 0; index < 4; index++) code += alphabet[crypto.randomInt(0, alphabet.length)];
  return code;
}
function createPickupVerificationCode() {
  // Separate six-character code for restaurant-to-agent collection.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let index = 0; index < 6; index++) code += alphabet[crypto.randomInt(0, alphabet.length)];
  return code;
}

function studentPublicOrder(order, username) {
  const safeOrder = publicOrder(order);
  // A bank-transfer payment request has an internal database key, but no student-facing
  // COC order number or handover code until the merchant confirms actual bank credit.
  if (order.customerPhone === username && order.deliveryCode && !["Completed", "Cancelled"].includes(order.status) && (order.paymentMethod !== "bank_transfer" || isVerifiedOrderPayment(order))) safeOrder.deliveryCode = order.deliveryCode;
  if (order.customerPhone === username && order.paymentMethod === "bank_transfer") {
    safeOrder.paymentReceiptSubmitted = Boolean(order.paymentReceiptEncrypted && order.paymentVerification?.status !== "rejected");
    safeOrder.paymentReceiptSubmittedAt = safeOrder.paymentReceiptSubmitted ? (order.paymentReceiptUploadedAt || null) : null;
    let currentMerchant = null;
    if (order.merchantType === "business" && order.businessId) {
      currentMerchant = readOtherBusinesses().find(item => String(item.id) === String(order.businessId)) || null;
      if (!currentMerchant || currentMerchant.status !== "approved" || currentMerchant.suspended || currentMerchant.paymentAccountStatus !== "approved") currentMerchant = null;
    } else {
      const paymentSettings = readRestaurantPaymentSettings();
      currentMerchant = restaurants.find(item => String(item.id) === String(order.restaurantId)) || null;
      if (currentMerchant) currentMerchant = { ...currentMerchant, ...(paymentSettings[currentMerchant.id] || {}) };
      if (!currentMerchant || !vendorIsApproved(currentMerchant.id) || currentMerchant.paymentAccountStatus !== "approved") currentMerchant = null;
    }
    // Prefer the account snapshot attached at checkout. If that snapshot cannot be
    // decrypted, try the merchant's currently approved account instead of silently
    // returning an empty bank-account section.
    const candidates = [
      order.paymentBankAccountEncrypted,
      currentMerchant?.paymentAccountEncrypted
    ].filter(Boolean);
    for (const encryptedAccount of [...new Set(candidates)]) {
      try {
        const account = JSON.parse(decryptVendorDocument(encryptedAccount).toString("utf8"));
        if (account?.bankName && account?.accountName && /^\d{10}$/.test(String(account.accountNumber || ""))) {
          safeOrder.paymentBankAccount = account;
          break;
        }
      } catch (error) {
        console.error("Student bank account decrypt attempt failed:", order.restaurantId || order.businessId, error.message);
      }
    }
    if (!safeOrder.paymentBankAccount) safeOrder.paymentBankAccountUnavailable = true;
  }
  return safeOrder;
}


// Student accounts. Students are stored separately from staff accounts.
// Configure Twilio Verify in Render to enable real phone verification.
const STUDENTS_FILE = path.join(__dirname, "students.json");

function readStudents() {
  return readStoredJson(STUDENTS_FILE, []);
}

function saveStudents(students) {
  saveStoredJson(STUDENTS_FILE, students);
}


const PREMIUM_PRICE_NAIRA=3000, PREMIUM_DURATION_DAYS=30;
function getStudentPremium(s){const active=isStudentPremiumAt(s);return{active,endsAt:s?.premiumExpiresAt||null,source:s?.premiumSource||null};}
function findStudentByPhone(phone){return readStudents().find(s=>String(s.phone)===String(phone))||null;}
function isStudentPremiumAt(s,at=Date.now()){const time=Number(at),expires=Date.parse(s?.premiumExpiresAt||"");if(!Number.isFinite(time)||!Number.isFinite(expires)||expires<=time)return false;const revoked=s?.premiumRevokedAt?Date.parse(s.premiumRevokedAt):NaN;if(Number.isFinite(revoked)&&revoked<=time)return false;let started=s?.premiumStartedAt||s?.premiumGrantedAt||s?.premiumLastPaymentAt||null;if(!started&&Array.isArray(s?.premiumPayments)&&s.premiumPayments.length){const dates=s.premiumPayments.map(x=>Date.parse(x.paidAt||"")).filter(Number.isFinite);if(dates.length)started=new Date(Math.min(...dates)).toISOString();}if(!started)return false;const start=Date.parse(started);return Number.isFinite(start)&&start<=time;}
function extendStudentPremium(s,ref,source,actor){const p=getStudentPremium(s),base=p.active?new Date(p.endsAt).getTime():Date.now(),endsAt=new Date(base+PREMIUM_DURATION_DAYS*86400000).toISOString();if(!p.active)s.premiumStartedAt=new Date().toISOString();s.premiumExpiresAt=endsAt;s.premiumSource=source;s.premiumGrantedBy=actor||null;s.premiumRevokedAt=null;s.premiumRevokedBy=null;s.premiumPayments=Array.isArray(s.premiumPayments)?s.premiumPayments:[];if(ref&&!s.premiumPayments.some(x=>x.reference===ref)){s.premiumPayments.unshift({reference:ref,amount:PREMIUM_PRICE_NAIRA,currency:"NGN",paidAt:new Date().toISOString(),endsAt});s.premiumPayments=s.premiumPayments.slice(0,100);}return endsAt;}

const FOODBACK_CONFIG_FILE = path.join(__dirname, "foodback-config.json");
function readFoodBackConfig() {
  const config = readStoredJson(FOODBACK_CONFIG_FILE, { launchStartAt: null });
  if (!config.launchStartAt && process.env.FOODBACK_LAUNCH_START) return { ...config, launchStartAt: process.env.FOODBACK_LAUNCH_START };
  return config;
}
function saveFoodBackConfig(config) {
  saveStoredJson(FOODBACK_CONFIG_FILE, config);
}
const DELIVERY_AREA_CONFIG_FILE = path.join(__dirname, "delivery-area-config.json");
// Approximate RUN campus delivery zone based on the supplied campus centre
// and 812-hectare campus area. A 1,600 m radius circle covers about 804 hectares;
// this is an approximation, not an official surveyed campus-perimeter polygon.
const FIXED_RUN_DELIVERY_AREA = Object.freeze({
  enabled: true,
  centerLatitude: 7.681111,
  centerLongitude: 4.458056,
  radiusMeters: 1600,
  fixed: true,
  label: "Redeemer's University approximate campus delivery zone (1.6 km radius)"
});
function readDeliveryAreaConfig() { return { ...FIXED_RUN_DELIVERY_AREA }; }
function saveDeliveryAreaConfig() {
  // Deliberately locked to the Redeemer's University campus zone for now.
}
function validCoordinatePair(latitude, longitude) {
  if (latitude === null || latitude === undefined || latitude === "" ||
      longitude === null || longitude === undefined || longitude === "") return false;
  return Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude)) &&
    Math.abs(Number(latitude)) <= 90 && Math.abs(Number(longitude)) <= 180;
}
function getDeliveryAreaCheck(latitude, longitude) {
  const config = readDeliveryAreaConfig();
  if (!config.enabled || !validCoordinatePair(config.centerLatitude, config.centerLongitude) ||
      !Number.isFinite(Number(config.radiusMeters)) || Number(config.radiusMeters) < 100) {
    return { ok: false, error: "ChowOnCampus delivery is currently limited to Redeemer's University campus." };
  }
  if (!validCoordinatePair(latitude, longitude)) {
    return { ok: false, error: "Choose your exact delivery point using GPS or the map before continuing to payment." };
  }
  const lat = Number(latitude), lon = Number(longitude);
  if (lat < 4 || lat > 14 || lon < 2 || lon > 15) {
    return { ok: false, error: "That delivery pin is outside Nigeria. Please choose your location on the map or use GPS." };
  }
  const toRadians = value => value * Math.PI / 180;
  const dLat = toRadians(lat - Number(config.centerLatitude));
  const dLon = toRadians(lon - Number(config.centerLongitude));
  const lat1 = toRadians(Number(config.centerLatitude));
  const lat2 = toRadians(lat);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  const distanceMeters = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  const radiusMeters = Number(config.radiusMeters);
  if (distanceMeters > radiusMeters) return { ok: false, error: "Sorry! ChowOnCampus currently delivers only within the approved Redeemer's University delivery area. Your selected location is outside our delivery area.", distanceMeters: Math.round(distanceMeters), radiusMeters };
  return { ok: true, distanceMeters: Math.round(distanceMeters), radiusMeters };
}
function createReferralCode(students) {
  let code = "";
  do { code = "COC-" + crypto.randomBytes(3).toString("hex").toUpperCase(); }
  while (students.some(student => student.referralCode === code));
  return code;
}
function expireFoodBackCredits(student, now = Date.now()) {
  if (!Array.isArray(student.foodbackLedger)) student.foodbackLedger = [];
  let expiredAmount = 0;
  for (const entry of student.foodbackLedger) {
    if (entry.type === "credit" && entry.expiresAt && !entry.expiredAt && new Date(entry.expiresAt).getTime() <= now) {
      entry.expiredAt = new Date(now).toISOString();
      expiredAmount += Number(entry.amount) || 0;
    }
  }
  if (expiredAmount > 0) {
    student.foodbackBalance = Math.max(0, (Number(student.foodbackBalance) || 0) - expiredAmount);
    student.foodbackLedger.unshift({ id: crypto.randomUUID(), type: "expired", amount: -expiredAmount, description: "FoodBack credits expired", createdAt: new Date(now).toISOString() });
  }
  student.foodbackBalance = Math.max(0, Number(student.foodbackBalance) || 0);
  return expiredAmount;
}
function addFoodBackCredit(student, amount, description, orderId, kind) {
  const value = Math.max(0, Math.floor(Number(amount) || 0));
  if (!value) return;
  if (!Array.isArray(student.foodbackLedger)) student.foodbackLedger = [];
  student.foodbackBalance = Math.max(0, Number(student.foodbackBalance) || 0) + value;
  student.foodbackLedger.unshift({
    id: crypto.randomUUID(), type: "credit", kind, amount: value, description,
    orderId: orderId || null, createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString()
  });
  student.foodbackLedger = student.foodbackLedger.slice(0, 500);
}
function awardFoodBackForCompletedOrder(order) {
  if (!order || order.status !== "Completed" || order.foodbackRewardsProcessedAt) return;
  const students = readStudents();
  const customer = students.find(student => student.phone === order.customerPhone);
  if (!customer) return;
  const now = new Date(order.deliveredAt || order.completedAt || order.updatedAt || Date.now());
  const eligibleFoodSubtotal = Math.max(0, Number(order.foodSubtotal ?? (Number(order.subtotal || 0) - Number(order.takeawayFee || 200))) || 0);
  expireFoodBackCredits(customer, now.getTime());

  const premiumAtOrder = isStudentPremiumAt(customer, now.getTime());
  const ownRewardRate = premiumAtOrder ? 0.015 : 0.01;
  const ownReward = order.paymentMethod === "foodback" ? 0 : Math.floor(eligibleFoodSubtotal * ownRewardRate);
  if (ownReward > 0) addFoodBackCredit(customer, ownReward, premiumAtOrder ? "1.5% FoodBack on your order (includes 0.5% Premium bonus)" : "1% FoodBack on your order", order.id, "own-order");

  let referralReward = 0;
  if (order.paymentMethod !== "foodback" && customer.referredByPhone && !(customer.referralRewardOrderIds || []).includes(order.id)) {
    const referrer = students.find(student => student.phone === customer.referredByPhone);
    const qualifying = Array.isArray(customer.referralQualifyingOrderIds) ? customer.referralQualifyingOrderIds : [];
    if (referrer && qualifying.length < 2) {
      const config = readFoodBackConfig();
      const launchStart = config.launchStartAt ? new Date(config.launchStartAt).getTime() : NaN;
      const launchConfigured = Number.isFinite(launchStart);
      const launchEnd = launchStart + 7 * 24 * 60 * 60 * 1000;
      const orderTime = now.getTime();
      const registeredAt = new Date(customer.createdAt || 0).getTime();
      const registeredDuringLaunch = launchConfigured && registeredAt >= launchStart && registeredAt < launchEnd;
      const orderDuringLaunch = launchConfigured && orderTime >= launchStart && orderTime < launchEnd;
      const details = Array.isArray(customer.referralOrderRewardDetails) ? customer.referralOrderRewardDetails : [];
      const baseReward = Math.floor(eligibleFoodSubtotal * 0.02);
      if (baseReward > 0) {
        expireFoodBackCredits(referrer, now.getTime());
        addFoodBackCredit(referrer, baseReward, "2% referral reward from a friend's order", order.id, "referral");
        referralReward += baseReward;
        qualifying.push(order.id);
        customer.referralQualifyingOrderIds = qualifying;
        customer.referralRewardOrderIds = [...(customer.referralRewardOrderIds || []), order.id];
        details.push({ orderId: order.id, foodSubtotal: eligibleFoodSubtotal, completedAt: now.toISOString(), launchEligible: registeredDuringLaunch && orderDuringLaunch, launchBonusPaid: false });
        customer.referralOrderRewardDetails = details;

        // Pay the extra 2% on both orders only when both complete within the launch week.
        if (qualifying.length === 2 && registeredDuringLaunch && orderDuringLaunch) {
          const first = details.find(item => item.orderId === qualifying[0]);
          const second = details.find(item => item.orderId === qualifying[1]);
          if (first && second && first.launchEligible && second.launchEligible &&
              new Date(first.completedAt).getTime() >= launchStart &&
              new Date(first.completedAt).getTime() < launchEnd) {
            for (const detail of [first, second]) {
              if (detail.launchBonusPaid) continue;
              const bonus = Math.floor(Number(detail.foodSubtotal || 0) * 0.02);
              if (bonus > 0) {
                addFoodBackCredit(referrer, bonus, "Launch-week referral bonus (extra 2%)", detail.orderId, "referral-launch-bonus");
                referralReward += bonus;
              }
              detail.launchBonusPaid = true;
            }
          }
        }
      }
    }
  }
  if (referralReward > 0 && customer.referredByPhone) {
    const referralRecipient = students.find(item => item.phone === customer.referredByPhone);
    if (referralRecipient) createNotification(
      { role: "student", username: referralRecipient.phone },
      "You received a referral reward",
      "Your friend completed a qualifying order. ₦" + referralReward.toLocaleString("en-NG") + " has been added to your FoodBack wallet.",
      order.id
    );
  }
  order.foodbackRewardsProcessedAt = now.toISOString();
  order.foodbackOwnReward = ownReward;
  order.foodbackOwnRewardRate = premiumAtOrder ? 1.5 : 1;
  order.foodbackPremiumBonus = premiumAtOrder ? Math.max(0, ownReward - Math.floor(eligibleFoodSubtotal * 0.01)) : 0;
  order.foodbackReferralReward = referralReward;
  saveStudents(students);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

function passwordMatches(password, student) {
  const actual = crypto.scryptSync(password, student.passwordSalt, 64);
  const expected = Buffer.from(student.passwordHash, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function normalizeNigerianPhone(value) {
  const compact = String(value || "").trim().replace(/[\s()\-]/g, "");
  if (/^0[789][01]\d{8}$/.test(compact)) return "+234" + compact.slice(1);
  if (/^[789][01]\d{8}$/.test(compact)) return "+234" + compact;
  if (/^234[789][01]\d{8}$/.test(compact)) return "+" + compact;
  if (/^\+[1-9]\d{7,14}$/.test(compact)) return compact;
  return null;
}

function setSessionCookie(res, token) {
  res.setHeader(
    "Set-Cookie",
    "coc_session=" + token + "; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800" +
      (IS_PRODUCTION ? "; Secure" : "")
  );
}

// Student sign-up: no SMS verification yet. Phone numbers are collected but NOT marked verified.
app.post("/api/student/register", registrationRateLimit, (req, res) => {
  const name = String(req.body.name || "").trim();
  const phone = normalizeNigerianPhone(req.body.phone);
  const password = String(req.body.password || "");
  const referralCodeInput = String(req.body.referralCode || "").trim().toUpperCase();
  if (name.length < 2 || name.length > 100) return res.status(400).json({ error: "Enter your name (2–100 characters)." });
  if (!phone) return res.status(400).json({ error: "Enter a valid phone number, e.g. 08012345678." });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: "Use a password between 10 and 128 characters." });
  const consents = req.body.consents || {};
  if (consents.terms !== true || consents.privacy !== true || consents.delivery !== true) {
    return res.status(400).json({ error: "Read and agree to the Terms of Service, Privacy Policy, and Delivery & Cancellation Policy before creating an account." });
  }
  try {
    const students = readStudents();
    if (students.some(student => student.phone === phone)) return res.status(409).json({ error: "An account already exists for this phone number. Please log in." });
    let referrer = null;
    if (referralCodeInput) {
      referrer = students.find(student => String(student.referralCode || "").toUpperCase() === referralCodeInput);
      if (!referrer) return res.status(400).json({ error: "That referral ID is not valid. Check the code and try again." });
      const successfulReferrals = students.filter(student => student.referredByPhone === referrer.phone).length;
      if (successfulReferrals >= 5) return res.status(400).json({ error: "This referral ID has reached its limit of 5 referred accounts." });
    }
    const passwordData = hashPassword(password);
    const consentedAt = new Date().toISOString();
    const student = { id: crypto.randomUUID(), name, phone, passwordSalt: passwordData.salt, passwordHash: passwordData.hash, role: "student", verifiedPhone: false, referralCode: createReferralCode(students), referredByPhone: referrer ? referrer.phone : null, referralQualifyingOrderIds: [], referralRewardOrderIds: [], foodbackBalance: 0, foodbackLedger: [], policyConsent: { termsAcceptedAt: consentedAt, privacyAcceptedAt: consentedAt, deliveryPolicyAcceptedAt: consentedAt }, createdAt: consentedAt, lastActiveAt: consentedAt };
    students.push(student);
    saveStudents(students);
    student.lastActiveAt = new Date().toISOString();
    saveStudents(students);
    const account = { username: student.phone, role: "student", name: student.name };
    const token = crypto.randomBytes(32).toString("hex");
    sessions.set(token, createSessionRecord(account));
    setSessionCookie(res, token);
    res.status(201).json({ account, message: "Account created. Your phone number has not been verified." });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not create your account." });
  }
});

// Student-facing community metrics. Return aggregate counts only; never expose student identities.
app.get("/api/student/community-stats", requireRole("student"), (req, res) => {
  try {
    const students = readStudents();
    const eligibleStudents = students.filter(student => !student.banned);
    const activeSince = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const activeStudents = eligibleStudents.filter(student => {
      const lastActive = Date.parse(student.lastActiveAt || student.createdAt || "");
      return Number.isFinite(lastActive) && lastActive >= activeSince;
    }).length;
    res.set("Cache-Control", "private, no-store");
    res.json({ totalStudents: eligibleStudents.length, activeStudents });
  } catch (error) {
    res.status(500).json({ error: "Could not load student community statistics." });
  }
});

// Student FoodBack wallet and referral summary.
app.get("/api/foodback", requireRole("student"), (req, res) => {
  try {
    const students = readStudents();
    const student = students.find(item => item.phone === req.account.username);
    if (!student) return res.status(404).json({ error: "Student account not found." });
    const needsReferralCode = !student.referralCode;
    if (needsReferralCode) student.referralCode = createReferralCode(students);
    const expired = expireFoodBackCredits(student);
    if (expired || needsReferralCode) saveStudents(students);
    const referredStudents = students.filter(item => item.referredByPhone === student.phone);
    const earned = (student.foodbackLedger || []).filter(item => item.type === "credit").reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    const used = (student.foodbackLedger || []).filter(item => item.type === "debit").reduce((sum, item) => sum + Math.abs(Number(item.amount) || 0), 0);
    const config = readFoodBackConfig();
    const launchStart = config.launchStartAt ? new Date(config.launchStartAt).getTime() : null;
    const launchActive = launchStart !== null && Number.isFinite(launchStart) && Date.now() >= launchStart && Date.now() < launchStart + 7 * 24 * 60 * 60 * 1000;
    res.json({
      referralCode: student.referralCode || null,
      referralLink: "https://chowoncampus.onrender.com/student-signup.html?ref=" + encodeURIComponent(student.referralCode || ""),
      referredCount: referredStudents.length,
      referralLimit: 5,
      availableBalance: Math.max(0, Number(student.foodbackBalance) || 0),
      totalEarned: earned,
      totalUsed: used,
      referralQualifyingOrderCount: (student.referralQualifyingOrderIds || []).length,
      launchRate: launchActive ? 4 : 2,
      ownOrderRate: isStudentPremiumAt(student) ? 1.5 : 1,
      premiumActive: getStudentPremium(student).active,
      premiumEndsAt: getStudentPremium(student).endsAt,
      launchActive,
      launchStartAt: config.launchStartAt || null,
      ledger: (student.foodbackLedger || []).slice(0, 100)
    });
  } catch (error) {
    res.status(500).json({ error: "Could not load your FoodBack wallet." });
  }
});

// Student self-service password recovery uses Twilio Verify SMS so only the phone holder can reset the account.
// Configure TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_VERIFY_SERVICE_SID in Render.
const passwordResetAttempts = new Map();
function resetRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const previous = passwordResetAttempts.get(key) || [];
  const recent = previous.filter(time => now - time < windowMs);
  if (recent.length >= limit) {
    passwordResetAttempts.set(key, recent);
    return false;
  }
  recent.push(now);
  passwordResetAttempts.set(key, recent);
  return true;
}
function hasTwilioVerifyConfig() {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_VERIFY_SERVICE_SID);
}
async function twilioVerifyRequest(pathname, values) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const serviceSid = process.env.TWILIO_VERIFY_SERVICE_SID;
  const response = await fetch("https://verify.twilio.com/v2/Services/" + encodeURIComponent(serviceSid) + pathname, {
    method: "POST",
    headers: {
      "Authorization": "Basic " + Buffer.from(sid + ":" + token).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams(values)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Twilio Verify request failed:", response.status, result.code || "unknown");
    throw new Error("SMS verification is temporarily unavailable. Please try again later.");
  }
  return result;
}

app.post("/api/student/forgot-password/start", async (req, res) => {
  const phone = normalizeNigerianPhone(req.body.phone);
  if (!phone) return res.status(400).json({ error: "Enter a valid phone number." });
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
  if (!resetRateLimit("reset-start:ip:" + ip, 8, 15 * 60 * 1000) ||
      !resetRateLimit("reset-start:phone:" + phone, 3, 15 * 60 * 1000)) {
    return res.status(429).json({ error: "Too many attempts. Please wait 15 minutes before trying again." });
  }
  if (!hasTwilioVerifyConfig()) {
    return res.status(503).json({ error: "Password recovery SMS is not configured yet. Please contact ChowOnCampus support for help." });
  }
  try {
    const studentExists = readStudents().some(student => student.phone === phone && !student.banned);
    // Keep the response the same whether or not the phone belongs to an account.
    if (studentExists) {
      await twilioVerifyRequest("/Verifications", { To: phone, Channel: "sms" });
    }
    res.json({ ok: true, message: "If an eligible student account exists for that number, a verification code has been sent. Check your SMS." });
  } catch (error) {
    res.status(503).json({ error: error.message || "Could not send a verification code. Please try again later." });
  }
});

app.post("/api/student/forgot-password/reset", async (req, res) => {
  const phone = normalizeNigerianPhone(req.body.phone);
  const code = String(req.body.code || "").trim();
  const password = String(req.body.password || "");
  const confirmPassword = String(req.body.confirmPassword || "");
  if (!phone) return res.status(400).json({ error: "Enter a valid phone number." });
  if (!/^\d{4,10}$/.test(code)) return res.status(400).json({ error: "Enter the verification code from your SMS." });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: "Use a password between 10 and 128 characters." });
  if (password !== confirmPassword) return res.status(400).json({ error: "The new passwords do not match." });
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
  if (!resetRateLimit("reset-check:ip:" + ip, 10, 15 * 60 * 1000) ||
      !resetRateLimit("reset-check:phone:" + phone, 6, 15 * 60 * 1000)) {
    return res.status(429).json({ error: "Too many attempts. Please wait 15 minutes before trying again." });
  }
  if (!hasTwilioVerifyConfig()) {
    return res.status(503).json({ error: "Password recovery SMS is not configured yet. Please contact ChowOnCampus support for help." });
  }
  try {
    const students = readStudents();
    const student = students.find(item => item.phone === phone && !item.banned);
    if (!student) return res.status(400).json({ error: "We could not verify this reset request. Check the phone number and code, then try again." });
    const verification = await twilioVerifyRequest("/VerificationCheck", { To: phone, Code: code });
    if (verification.status !== "approved") {
      return res.status(400).json({ error: "That code is invalid or expired. Request a new code and try again." });
    }
    const hashed = hashPassword(password);
    student.passwordSalt = hashed.salt;
    student.passwordHash = hashed.hash;
    saveStudents(students);
    for (const [token, session] of sessions.entries()) {
      if (session.role === "student" && session.username === phone) sessions.delete(token);
    }
    res.json({ ok: true, message: "Password reset successfully. You can now log in with your new password." });
  } catch (error) {
    res.status(503).json({ error: error.message || "Could not reset your password. Please try again later." });
  }
});

// Student login is separate from staff/admin login.
app.post("/api/student/login", studentLoginRateLimit, studentLoginNetworkLimit, (req, res) => {
  const phone = normalizeNigerianPhone(req.body.phone);
  const password = String(req.body.password || "");
  if (!phone || !password) return res.status(400).json({ error: "Enter a valid phone number and your password." });

  try {
    const students = readStudents();
    const student = students.find(item => item.phone === phone);
    if (!student || !passwordMatches(password, student)) {
      return res.status(401).json({ error: "Incorrect phone number or password." });
    }
    if (student.banned) {
      return res.status(403).json({ error: "This student account has been banned. Contact ChowOnCampus support if you think this is a mistake." });
    }
    const account = { username: student.phone, role: "student", name: student.name };
    const token = crypto.randomBytes(32).toString("hex");
    sessions.set(token, createSessionRecord(account));
    setSessionCookie(res, token);
    res.json({ account });
  } catch (error) {
    res.status(500).json({ error: "Could not sign in. Please try again." });
  }
});


app.get("/api/push/public-key", (req, res) => {
  res.json({ configured: PUSH_VAPID_CONFIGURED, publicKey: PUSH_VAPID_CONFIGURED ? PUSH_VAPID_PUBLIC_KEY : null });
});
app.post("/api/push/subscribe", requireLogin, (req, res) => {
  if (!PUSH_VAPID_CONFIGURED) return res.status(503).json({ error: "Push notifications need VAPID keys configured on the hosting service." });
  const subscription = req.body && req.body.subscription;
  if (!subscription || typeof subscription.endpoint !== "string" || !subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) {
    return res.status(400).json({ error: "The browser did not provide a valid push subscription." });
  }
  const account = req.account;
  const record = { endpoint: subscription.endpoint, subscription, role: account.role, username: account.username || null, restaurantId: account.restaurantId || null, businessId: account.businessId || null, agentId: account.agentId || null, updatedAt: new Date().toISOString() };
  const subscriptions = readPushSubscriptions().filter(item => item.endpoint !== record.endpoint);
  subscriptions.push(record);
  savePushSubscriptions(subscriptions);
  res.json({ ok: true, message: "Push notifications enabled on this device." });
});
app.delete("/api/push/subscribe", requireLogin, (req, res) => {
  const endpoint = String(req.body && req.body.endpoint || "");
  if (!endpoint) return res.status(400).json({ error: "Push subscription endpoint is required." });
  savePushSubscriptions(readPushSubscriptions().filter(item => item.endpoint !== endpoint || !pushSubscriptionBelongsToTarget(item, req.account)));
  res.json({ ok: true });
});

// Device-level diagnostics so staff can confirm whether background push is actually set up.
app.get("/api/push/status", requireLogin, (req, res) => {
  const matching = readPushSubscriptions().filter(item => pushSubscriptionBelongsToTarget(item, req.account));
  res.json({
    configured: PUSH_VAPID_CONFIGURED,
    subscribedDevices: matching.length,
    role: req.account.role
  });
});
app.post("/api/push/test", requireLogin, async (req, res) => {
  if (!PUSH_VAPID_CONFIGURED) {
    return res.status(503).json({ error: "Background push is not configured on the server. VAPID keys are missing." });
  }
  const matching = readPushSubscriptions().filter(item => pushSubscriptionBelongsToTarget(item, req.account));
  if (!matching.length) {
    return res.status(409).json({ error: "This account has no registered devices yet. Allow notifications and enable them on this device first." });
  }
  const payload = JSON.stringify({
    title: "ChowOnCampus test alert",
    body: "Background notifications are working on this device.",
    url: "/",
    test: true
  });
  const results = await Promise.allSettled(matching.map(async record => {
    try {
      await webPush.sendNotification(record.subscription, payload);
      return { endpoint: record.endpoint, ok: true };
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        savePushSubscriptions(readPushSubscriptions().filter(item => item.endpoint !== record.endpoint));
      }
      console.error("Push test failed:", error.statusCode || "", error.message || error);
      throw error;
    }
  }));
  const succeeded = results.filter(result => result.status === "fulfilled").length;
  const failed = results.length - succeeded;
  if (!succeeded) {
    const reason = results.find(result => result.status === "rejected")?.reason;
    return res.status(502).json({
      error: "The server could not deliver a push to any registered device. " + (reason?.statusCode ? "Push provider returned HTTP " + reason.statusCode + "." : "Check the service logs and VAPID key configuration."),
      subscribedDevices: matching.length,
      failedDevices: failed
    });
  }
  res.json({
    ok: true,
    message: "Test push sent to " + succeeded + " device" + (succeeded === 1 ? "" : "s") + ".",
    subscribedDevices: matching.length,
    deliveredToPushService: succeeded,
    failedDevices: failed
  });
});

// Authenticated in-app notifications. Enforce both the role and the account-specific recipient.
function notificationBelongsToAccount(item, account) {
  if (!item || !account || typeof item.role !== "string" || item.role !== account.role) return false;
  if (account.role === "admin") return true;
  if (account.role === "student") {
    return Boolean(account.username && item.username && item.username === account.username);
  }
  if (account.role === "restaurant") {
    return Boolean(account.restaurantId && item.restaurantId && item.restaurantId === account.restaurantId);
  }
  if (account.role === "business") return Boolean(account.businessId && item.businessId && item.businessId === account.businessId);
  if (account?.role === "agent") {
    return Boolean(account.agentId && item.agentId && item.agentId === account.agentId);
  }
  return false;
}
app.get("/api/notifications", requireLogin, (req, res) => {
  const account = req.account;
  const notifications = readNotifications()
    .filter(item => notificationBelongsToAccount(item, account))
    .slice(0, 100);
  res.json({ notifications, unreadCount: notifications.filter(item => !item.read).length });
});
app.delete("/api/notifications", requireLogin, (req, res) => {
  const account = req.account;
  if (!["student", "restaurant", "business", "agent"].includes(account.role)) {
    return res.status(403).json({ error: "Clearing notifications is not available for this account." });
  }
  const items = readNotifications();
  const before = items.length;
  // Remove only notifications belonging to the signed-in account; preserve every other user's notifications.
  const remaining = items.filter(item => !notificationBelongsToAccount(item, account));
  saveNotifications(remaining);
  res.json({ ok: true, cleared: before - remaining.length, message: "Your notifications have been cleared." });
});

app.patch("/api/notifications/:id/read", requireLogin, (req, res) => {
  const account = req.account;
  const items = readNotifications();
  const item = items.find(n => n.id === req.params.id && notificationBelongsToAccount(n, account));
  if (!item) return res.status(404).json({ error: "Notification not found." });
  item.read = true;
  saveNotifications(items);
  res.json({ ok: true });
});

// Health check
app.get("/api/health", (req, res) => {
  res.json({ ok: true, service: "Chowoncampus" });
});

// Public delivery-area settings are safe to expose; only the Ultimate Admin can change them.
app.get("/api/delivery-area", (req, res) => {
  const config = readDeliveryAreaConfig();
  const configured = validCoordinatePair(config.centerLatitude, config.centerLongitude) &&
    Number.isFinite(Number(config.radiusMeters)) && Number(config.radiusMeters) >= 100;
  res.json({
    enabled: Boolean(config.enabled), configured,
    available: Boolean(config.enabled) && configured,
    centerLatitude: configured ? Number(config.centerLatitude) : null,
    centerLongitude: configured ? Number(config.centerLongitude) : null,
    radiusMeters: configured ? Number(config.radiusMeters) : null,
    fixed: true,
    label: "Redeemer’s University campus",
    message: "Delivery is currently limited to the fixed Redeemer’s University campus zone."
  });
});

// Public menu includes crowd-sourced average ratings for restaurants and food items.
app.get("/api/menu", (req, res) => {
  const ratedOrders = readOrders().filter(order => order.rating);
  const average = values => values.length ? Math.round(values.reduce((sum, value) => sum + Number(value), 0) / values.length * 10) / 10 : null;
  res.json({ restaurants: restaurants.filter(restaurant => vendorIsApproved(restaurant.id)).map(restaurant => {
    const restaurantReviews = ratedOrders.filter(order => order.restaurantId === restaurant.id && order.rating.restaurantRating);
    const { paymentAccountEncrypted, ...publicRestaurant } = restaurant;
    return {
      ...publicRestaurant,
      ...getRestaurantOperations(restaurant.id),
      location: restaurant.location || "",
      ratingAverage: average(restaurantReviews.map(order => order.rating.restaurantRating)),
      ratingCount: restaurantReviews.length,
      items: restaurant.items.map(item => {
        const scores = ratedOrders.filter(order => order.restaurantId === restaurant.id)
          .flatMap(order => (order.rating.foodRatings || []).filter(rating => rating.itemId === item.id).map(rating => rating.rating));
        return { ...item, available: item.available !== false, ratingAverage: average(scores), ratingCount: scores.length };
      })
    };
  }) });
});

// Public quote endpoint: server-calculated fee based on restaurant and customer GPS/map pins.
app.post("/api/delivery/quote", (req, res) => {
  const restaurant = restaurants.find(item => item.id === req.body.restaurantId);
  if (!restaurant) return res.status(400).json({ error: "Choose a valid restaurant." });
  if (!restaurantAcceptsOrders(restaurant)) return res.status(409).json({ error: "This restaurant is currently offline or temporarily not accepting orders. Please choose another restaurant or try again later." });
  const latitude = Number(req.body.latitude);
  const longitude = Number(req.body.longitude);
  const hasDeliveryPin = req.body.latitude !== undefined && req.body.longitude !== undefined &&
    Number.isFinite(latitude) && Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
  res.json(calculateDeliveryQuote(restaurant, hasDeliveryPin ? latitude : null, hasDeliveryPin ? longitude : null));
});

// Restaurant partners control whether they are accepting orders and can pause incoming orders temporarily.
app.get("/api/restaurant/operations", requireRole("restaurant"), (req, res) => {
  const restaurant = restaurants.find(item => item.id === req.account.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant account not found." });
  if (!vendorIsApproved(restaurant.id)) return res.status(403).json({ error: "Complete restaurant verification before changing order availability." });
  res.setHeader("Cache-Control", "no-store, private");
  return res.json({ operations: getRestaurantOperations(restaurant.id), acceptingOrders: restaurantAcceptsOrders(restaurant), globalOffline: globalOperationsAreOffline() });
});
app.patch("/api/restaurant/operations", requireRole("restaurant"), (req, res) => {
  const restaurant = restaurants.find(item => item.id === req.account.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant account not found." });
  if (!vendorIsApproved(restaurant.id)) return res.status(403).json({ error: "Complete restaurant verification before changing order availability." });
  const hasOnline = typeof req.body.online === "boolean";
  if (hasOnline && req.body.online === true && globalOperationsAreOffline()) return res.status(423).json({ error: "ChowOnCampus is globally offline. Only the Ultimate Admin can restore operations." });
  const hasPaused = typeof req.body.ordersPaused === "boolean";
  if (!hasOnline && !hasPaused) return res.status(400).json({ error: "Choose whether to go online/offline or pause/resume incoming orders." });
  const records = readRestaurantOperations();
  const current = { ...(records[restaurant.id] || {}) };
  const previousOnline = current.online === true;
  const previousPaused = current.ordersPaused === true;
  if (hasOnline) current.online = req.body.online;
  if (hasPaused) {
    if (req.body.ordersPaused && current.online !== true) return res.status(409).json({ error: "Go online before pausing incoming orders." });
    current.ordersPaused = req.body.ordersPaused;
    if (req.body.ordersPaused) {
      const allowedReasons = new Set(["high-demand", "temporary-closure", "stock-check", "staff-shortage", "other"]);
      const reason = String(req.body.pauseReason || "other").trim();
      if (!allowedReasons.has(reason)) return res.status(400).json({ error: "Choose a valid reason for pausing incoming orders." });
      current.pauseReason = reason;
    } else {
      current.pauseReason = "";
    }
  }
  if (current.online !== true) {
    current.online = false;
    current.ordersPaused = false;
    current.pauseReason = "";
  }
  current.updatedAt = new Date().toISOString();
  records[restaurant.id] = current;
  try {
    saveRestaurantOperations(records);
    if (previousOnline !== (current.online === true)) recordOperationsEvent({ type: current.online ? "restaurant_online" : "restaurant_offline", entityType: "restaurant", entityId: restaurant.id, entityName: restaurant.name, actorRole: "restaurant", actorId: req.account.username, details: current.online ? "Restaurant went online." : "Restaurant went offline." });
    if (previousPaused !== (current.ordersPaused === true)) recordOperationsEvent({ type: current.ordersPaused ? "restaurant_paused" : "restaurant_resumed", entityType: "restaurant", entityId: restaurant.id, entityName: restaurant.name, actorRole: "restaurant", actorId: req.account.username, details: current.ordersPaused ? "Incoming orders paused: " + current.pauseReason : "Incoming orders resumed." });
    const operations = getRestaurantOperations(restaurant.id);
    return res.json({
      ok: true, operations, acceptingOrders: restaurantAcceptsOrders(restaurant),
      message: !operations.online ? "Your restaurant is offline and will not receive new orders."
        : operations.ordersPaused ? "Incoming orders are paused. Existing orders remain available for fulfilment."
        : "Your restaurant is online and accepting new orders."
    });
  } catch (error) {
    console.error("Could not update restaurant availability:", error.message);
    return res.status(500).json({ error: "Could not update restaurant availability. Please try again." });
  }
});

// Restaurant partners can save their pickup pin using GPS or the map picker.
app.patch("/api/restaurant/location-coordinates", requireRole("restaurant"), (req, res) => {
  const latitude = Number(req.body.latitude);
  const longitude = Number(req.body.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return res.status(400).json({ error: "Choose a valid pickup point on the map or use GPS." });
  }
  const restaurant = restaurants.find(item => item.id === req.account.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant account not found." });
  try {
    restaurant.latitude = latitude;
    restaurant.longitude = longitude;
    restaurantLocationCoordinates[restaurant.id] = { latitude, longitude, updatedAt: new Date().toISOString() };
    saveRestaurantLocations(restaurantLocationCoordinates);
    const records = readAddedRestaurants();
    const record = records.find(item => item.restaurant && item.restaurant.id === restaurant.id);
    if (record) {
      record.restaurant.latitude = latitude;
      record.restaurant.longitude = longitude;
      saveAddedRestaurants(records);
    }
    res.json({ ok: true, latitude, longitude, message: "Restaurant pickup pin saved." });
  } catch (error) {
    console.error("Could not save restaurant pickup coordinates:", error.message);
    res.status(500).json({ error: "Could not save pickup coordinates. Please try again." });
  }
});

// Restaurant partners can edit their own pickup location.
app.put("/api/restaurant/location", requireRole("restaurant"), (req, res) => {
  const location = String(req.body.location || "").trim();
  if (location.length > 180) return res.status(400).json({ error: "Location must be 180 characters or fewer." });
  const restaurant = restaurants.find(item => item.id === req.account.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant account not found." });
  restaurant.location = location;
  const record = addedRestaurantRecords.find(item => item.restaurant && item.restaurant.id === restaurant.id);
  if (record) record.restaurant.location = location;
  try {
    if (record) saveAddedRestaurants(addedRestaurantRecords);
    res.json({ ok: true, location, message: "Restaurant location saved." });
  } catch (error) {
    console.error("Could not save restaurant location:", error);
    res.status(500).json({ error: "Could not save location. Please try again." });
  }
});

// Restaurant partners can manage up to 70 menu items and mark each item available/sold out.
app.put("/api/restaurant/menu", requireRole("restaurant"), (req, res) => {
  const submitted = req.body.items;
  if (!Array.isArray(submitted) || submitted.length < 1 || submitted.length > 70) {
    return res.status(400).json({ error: "A menu must contain between 1 and 70 items." });
  }
  const items = [];
  const ids = new Set();
  for (let index = 0; index < submitted.length; index++) {
    const source = submitted[index] || {};
    const name = String(source.name || "").trim();
    const category = String(source.category || "Meals").trim() || "Meals";
    const price = Number(source.price);
    if (name.length < 2 || name.length > 80) return res.status(400).json({ error: "Each item name must be 2–80 characters." });
    if (!Number.isFinite(price) || price < 1 || price > 1000000) return res.status(400).json({ error: "Each item price must be between ₦1 and ₦1,000,000." });
    let id = String(source.id || "").trim();
    if (!id || ids.has(id)) id = "m" + crypto.randomBytes(8).toString("hex");
    ids.add(id);
    const image = typeof source.image === "string" ? source.image : "";
    if (image && (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image) || image.length > 420000)) return res.status(400).json({ error: "Each food picture must be a valid compressed image under 315 KB. Please upload it again." });
    items.push({ id, name, price: Math.round(price), category: category.slice(0, 40), emoji: String(source.emoji || "🍽️").slice(0, 8), image, available: source.available !== false });
  }
  try {
    const restaurant = restaurants.find(item => item.id === req.account.restaurantId);
    if (!restaurant) return res.status(404).json({ error: "Restaurant account not found." });
    const previousItems = Array.isArray(restaurant.items) ? restaurant.items : [];
    // Preserve an auditable price timeline for FoodBack Exchange markets.
    const priceHistoryFile = path.join(__dirname, "foodback-price-history.json");
    const priceHistory = readStoredJson(priceHistoryFile, {});
    const priceRecordedAt = new Date().toISOString();
    for (const item of items) {
      const previous = previousItems.find(old => old.id === item.id);
      if (!previous || Number(previous.price) !== Number(item.price)) {
        const key = restaurant.id + ":" + item.id;
        priceHistory[key] = Array.isArray(priceHistory[key]) ? priceHistory[key] : [];
        priceHistory[key].push({ id: crypto.randomUUID(), restaurantId: restaurant.id, itemId: item.id, itemName: item.name, price: item.price, recordedAt: priceRecordedAt, source: "restaurant_menu_update", actor: req.account.username });
        priceHistory[key] = priceHistory[key].slice(-1000);
      }
    }
    saveStoredJson(priceHistoryFile, priceHistory);
    for (const item of items) {
      const previous = previousItems.find(old => old.id === item.id);
      if (previous && (previous.available !== false) !== (item.available !== false)) recordOperationsEvent({ type: item.available === false ? "food_unavailable" : "food_available", entityType: "restaurant", entityId: restaurant.id, entityName: restaurant.name, itemId: item.id, itemName: item.name, actorRole: "restaurant", actorId: req.account.username, details: item.name + (item.available === false ? " marked unavailable." : " marked available.") });
    }
    const overrides = readMenuOverrides();
    overrides[restaurant.id] = items;
    saveMenuOverrides(overrides);
    restaurant.items = items;
    res.json({ items: restaurant.items, message: "Menu saved successfully." });
  } catch (error) {
    console.error("Could not save restaurant menu:", error);
    res.status(500).json({ error: "Could not save your menu. Please try again." });
  }
});

// Current login

app.get("/api/me", (req,res)=>{
 res.set({ "Cache-Control": "no-store, no-cache, must-revalidate, private", "Pragma": "no-cache", "Expires": "0", "Vary": "Cookie" });
 const session=getSession(req);if(!session)return res.json({account:null});
 if(session.role!=="student")return res.json({account:session});
 const premium=getStudentPremium(findStudentByPhone(session.username));
 res.json({account:{...session,isPremium:premium.active,premium}});
});

// ChowOnCampus Academy: role-scoped lessons, FAQs, quizzes and learner progress.
function getAcademyData() {
  return readStoredJson(path.join(__dirname, "academy-data.json"), {
    version: 1, lessons: [], faqs: [], quizzes: {}, progress: [], quizResults: []
  });
}
function academyUserKey(account) {
  return String(account.role) + ":" + String(account.username || account.phone || account.name || "unknown");
}
function academyRoleAllowed(role) {
  return ["student", "restaurant", "agent"].includes(role);
}
app.get("/api/academy", requireLogin, (req, res) => {
  const data = getAcademyData();
  const role = req.account.role;
  const admin = role === "admin" && Boolean(req.account.isSuperAdmin);
  const lessons = (data.lessons || []).filter(item => (admin || item.role === role) && (admin || item.published));
  const faqs = (data.faqs || []).filter(item => (admin || item.role === role) && (admin || item.published));
  const quizzes = admin ? {} : (data.quizzes?.[role] || []).map(({ id, question, choices }) => ({ id, question, choices }));
  const progress = (data.progress || []).filter(item => item.userKey === academyUserKey(req.account));
  const quizResults = (data.quizResults || []).filter(item => item.userKey === academyUserKey(req.account));
  res.set("Cache-Control", "no-store");
  res.json({ role, lessons, faqs, quizzes, progress, quizResults, canManage: admin });
});
app.post("/api/academy/progress", requireLogin, (req, res) => {
  if (!academyRoleAllowed(req.account.role)) return res.status(403).json({ error: "Academy learning progress is available to student, restaurant and agent accounts." });
  const lessonId = String(req.body.lessonId || "").trim();
  const data = getAcademyData();
  const lesson = (data.lessons || []).find(item => item.id === lessonId && item.role === req.account.role && item.published);
  if (!lesson) return res.status(404).json({ error: "That lesson is not available for your account." });
  data.progress = Array.isArray(data.progress) ? data.progress : [];
  const userKey = academyUserKey(req.account);
  const existing = data.progress.find(item => item.userKey === userKey && item.lessonId === lessonId);
  if (existing) {
    existing.completed = true;
    existing.completedAt = new Date().toISOString();
  } else {
    data.progress.push({ userKey, role: req.account.role, lessonId, completed: true, completedAt: new Date().toISOString() });
  }
  saveStoredJson(path.join(__dirname, "academy-data.json"), data);
  res.json({ ok: true, message: "Lesson marked complete.", progress: data.progress.filter(item => item.userKey === userKey) });
});
app.post("/api/academy/quiz", requireLogin, (req, res) => {
  if (!academyRoleAllowed(req.account.role)) return res.status(403).json({ error: "Quizzes are available to student, restaurant and agent accounts." });
  const data = getAcademyData();
  const quiz = data.quizzes?.[req.account.role] || [];
  const answers = req.body.answers && typeof req.body.answers === "object" ? req.body.answers : {};
  if (!quiz.length) return res.status(404).json({ error: "No quiz is published for this role yet." });
  let score = 0;
  for (const question of quiz) if (Number(answers[question.id]) === question.answer) score++;
  const userKey = academyUserKey(req.account);
  data.quizResults = Array.isArray(data.quizResults) ? data.quizResults : [];
  const result = { userKey, role: req.account.role, score, total: quiz.length, passed: score >= Math.ceil(quiz.length * 0.7), completedAt: new Date().toISOString() };
  data.quizResults.push(result);
  saveStoredJson(path.join(__dirname, "academy-data.json"), data);
  res.json({ ok: true, score, total: quiz.length, passed: result.passed, message: result.passed ? "Good work — you passed the knowledge check." : "Keep learning and try the knowledge check again." });
});
app.post("/api/superadmin/academy/content", requireSuperAdmin, (req, res) => {
  const kind = String(req.body.kind || "");
  const role = String(req.body.role || "");
  if (!["lesson", "faq"].includes(kind) || !["student", "restaurant", "agent"].includes(role)) return res.status(400).json({ error: "Choose a valid content type and user role." });
  const data = getAcademyData();
  const id = String(req.body.id || "").trim() || ("academy-" + crypto.randomBytes(6).toString("hex"));
  const published = req.body.published === true || req.body.published === "true";
  if (kind === "lesson") {
    const title = String(req.body.title || "").trim().slice(0, 120);
    const summary = String(req.body.summary || "").trim().slice(0, 300);
    const steps = Array.isArray(req.body.steps) ? req.body.steps.map(value => String(value).trim().slice(0, 500)).filter(Boolean).slice(0, 12) : [];
    if (!title || !summary || !steps.length) return res.status(400).json({ error: "A lesson needs a title, summary and at least one step." });
    data.lessons = Array.isArray(data.lessons) ? data.lessons : [];
    const item = { id, role, title, summary, steps, published, updatedAt: new Date().toISOString() };
    const index = data.lessons.findIndex(existing => existing.id === id);
    if (index >= 0) data.lessons[index] = item; else data.lessons.push(item);
  } else {
    const question = String(req.body.question || "").trim().slice(0, 240);
    const answer = String(req.body.answer || "").trim().slice(0, 1200);
    if (!question || !answer) return res.status(400).json({ error: "An FAQ needs both a question and an approved answer." });
    data.faqs = Array.isArray(data.faqs) ? data.faqs : [];
    const item = { id, role, question, answer, published, updatedAt: new Date().toISOString() };
    const index = data.faqs.findIndex(existing => existing.id === id);
    if (index >= 0) data.faqs[index] = item; else data.faqs.push(item);
  }
  saveStoredJson(path.join(__dirname, "academy-data.json"), data);
  res.json({ ok: true, id, message: "Academy content saved." });
});
app.delete("/api/superadmin/academy/content/:kind/:id", requireSuperAdmin, (req, res) => {
  const kind = String(req.params.kind || "");
  const field = kind === "lesson" ? "lessons" : kind === "faq" ? "faqs" : null;
  if (!field) return res.status(400).json({ error: "Unknown Academy content type." });
  const data = getAcademyData();
  const before = (data[field] || []).length;
  data[field] = (data[field] || []).filter(item => item.id !== req.params.id);
  if (data[field].length === before) return res.status(404).json({ error: "Academy content not found." });
  saveStoredJson(path.join(__dirname, "academy-data.json"), data);
  res.json({ ok: true, message: "Academy content removed." });
});

// Other Businesses marketplace: independent non-food merchant records and accounts.
const OTHER_BUSINESSES_FILE = path.join(__dirname, "other-businesses.json");
function readOtherBusinesses() { return readStoredJson(OTHER_BUSINESSES_FILE, []); }
function saveOtherBusinesses(items) { saveStoredJson(OTHER_BUSINESSES_FILE, items.slice(0, 2000)); }
function publicOtherBusiness(item) {
  return {
    id: item.id, name: item.name, category: item.category, description: item.description || "",
    location: item.location || "", latitude: item.latitude ?? null, longitude: item.longitude ?? null,
    online: item.online === true, status: item.status, products: (item.products || []).filter(p => p.available !== false)
      .map(p => ({ id: p.id, name: p.name, description: p.description || "", category: p.category || "", price: p.price, imageUrl: p.imageUrl || "", available: p.available !== false }))
  };
}
app.get("/api/other-businesses", (req, res) => {
  const businesses = readOtherBusinesses().filter(item => item.status === "approved" && !item.suspended && item.online === true);
  res.set("Cache-Control", "no-store");
  res.json({ businesses: businesses.map(publicOtherBusiness) });
});
app.post("/api/business/apply", (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 100);
  const category = String(req.body.category || "").trim().toLowerCase();
  const description = String(req.body.description || "").trim().slice(0, 500);
  const location = String(req.body.location || "").trim().slice(0, 180);
  const ownerName = String(req.body.ownerName || "").trim().slice(0, 100);
  const phone = normalizeNigerianPhone(req.body.phone);
  const email = String(req.body.email || "").trim().toLowerCase();
  const emailUpdatesConsent = req.body.emailUpdatesConsent === true;
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const allowedCategories = ["supermarket", "boutique", "bookshop", "electronics", "general"];
  if (name.length < 2 || !allowedCategories.includes(category) || location.length < 3 || ownerName.length < 2 || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^[a-z0-9._-]{4,30}$/.test(username) || password.length < 10 || password.length > 128) {
    return res.status(400).json({ error: "Complete all fields. Enter a valid email address and phone number, username (4–30 characters), and password (10–128 characters)." });
  }
  const businesses = readOtherBusinesses();
  if (businesses.some(item => item.username === username || item.phone === phone)) return res.status(409).json({ error: "That username or phone number is already registered." });
  if (accounts.some(item => item.username === username)) return res.status(409).json({ error: "That username is already in use." });
  const credentials = hashPassword(password);
  const business = {
    id: "BIZ-" + crypto.randomBytes(5).toString("hex").toUpperCase(),
    name, category, description, location, ownerName, phone, email, emailUpdatesConsent, emailConsentAt: emailUpdatesConsent ? new Date().toISOString() : null, username,
    passwordSalt: credentials.salt, passwordHash: credentials.hash,
    status: "pending", suspended: false, online: false, products: [],
    settlementConfigured: false, createdAt: new Date().toISOString()
  };
  businesses.unshift(business);
  saveOtherBusinesses(businesses);
  createNotification({ role: "admin" }, "New business application", name + " submitted an Other Businesses application for review.");
  res.status(201).json({ ok: true, message: "Application submitted. You can log in after Ultimate Admin approval.", applicationId: business.id });
});
app.get("/api/business/verification", requireLogin, (req, res) => {
  if (req.account.role !== "business") return res.status(403).json({ error: "Business account required." });
  const business = readOtherBusinesses().find(item => item.id === req.account.businessId);
  if (!business) return res.status(404).json({ error: "Business account not found." });
  res.set("Cache-Control", "no-store, private");
  res.json({ status: business.status, documents: (business.documents || []).map(doc => ({ id: doc.id, type: doc.type, filename: doc.filename, mimeType: doc.mimeType, uploadedAt: doc.uploadedAt, reviewStatus: doc.reviewStatus || "pending", rejectionReason: doc.rejectionReason || "" })) });
});
app.post("/api/business/documents", requireLogin, (req, res) => {
  if (req.account.role !== "business") return res.status(403).json({ error: "Business account required." });
  const type = String(req.body.type || "");
  const filename = String(req.body.filename || "").trim().slice(0, 160);
  const mimeType = String(req.body.mimeType || "").toLowerCase();
  const data = String(req.body.dataBase64 || "");
  if (!["identity", "business-proof", "settlement-proof"].includes(type) || !filename || !["application/pdf", "image/jpeg", "image/png"].includes(mimeType) || !/^[A-Za-z0-9+/]+=*$/.test(data)) return res.status(400).json({ error: "Upload a PDF, JPEG or PNG and choose a valid document category." });
  const buffer = Buffer.from(data, "base64");
  if (!buffer.length || buffer.length > 4 * 1024 * 1024) return res.status(413).json({ error: "Each document must be 4 MB or smaller." });
  try {
    const businesses = readOtherBusinesses();
    const business = businesses.find(item => item.id === req.account.businessId);
    if (!business || !["pending", "rejected"].includes(business.status)) return res.status(409).json({ error: "Documents can only be uploaded while an application is pending or requires resubmission." });
    const encrypted = encryptVendorDocument(buffer);
    business.documents = Array.isArray(business.documents) ? business.documents : [];
    const now = new Date().toISOString();
    business.documents.filter(doc => doc.type === type && !doc.supersededAt).forEach(doc => { doc.supersededAt = now; });
    business.documents.push({ id: crypto.randomUUID(), type, filename: filename.replace(/[\\/]/g, "_"), mimeType, size: buffer.length, ...encrypted, uploadedAt: now, reviewStatus: "pending" });
    business.status = "pending";
    business.identityVerified = false; business.businessVerified = false; business.settlementVerified = false;
    business.online = false; business.updatedAt = now;
    saveOtherBusinesses(businesses);
    res.status(201).json({ ok: true, message: "Document uploaded securely and is awaiting Ultimate Admin review." });
  } catch (error) {
    res.status(503).json({ error: "Secure document storage is unavailable. Contact support before sending documents again." });
  }
});
app.get("/api/admin/other-businesses/:id/documents/:docId", requireSuperAdmin, (req, res) => {
  const business = readOtherBusinesses().find(item => item.id === req.params.id);
  const doc = business?.documents?.find(item => item.id === req.params.docId && !item.supersededAt);
  if (!doc) return res.status(404).json({ error: "Current verification document not found." });
  try {
    const buffer = decryptVendorDocument(doc);
    res.set("Cache-Control", "no-store, private");
    res.set("Content-Disposition", 'inline; filename="' + String(doc.filename).replace(/["\\\\]/g, "_") + '"');
    res.type(doc.mimeType).send(buffer);
  } catch (error) { res.status(503).json({ error: "Could not decrypt the verification document. Check the document encryption key." }); }
});
app.patch("/api/admin/other-businesses/:id/documents/:docId", requireSuperAdmin, (req, res) => {
  const action = String(req.body.action || "");
  if (!["approve", "reject"].includes(action)) return res.status(400).json({ error: "Choose approve or reject." });
  const businesses = readOtherBusinesses();
  const business = businesses.find(item => item.id === req.params.id);
  const doc = business?.documents?.find(item => item.id === req.params.docId && !item.supersededAt);
  if (!doc) return res.status(404).json({ error: "Current verification document not found." });
  doc.reviewStatus = action === "approve" ? "approved" : "rejected";
  doc.rejectionReason = action === "reject" ? String(req.body.reason || "").trim().slice(0, 300) : "";
  doc.reviewedAt = new Date().toISOString(); doc.reviewedBy = req.account.username;
  const current = (business.documents || []).filter(item => !item.supersededAt);
  const allApproved = type => current.some(item => item.type === type && item.reviewStatus === "approved");
  business.identityVerified = allApproved("identity");
  business.businessVerified = allApproved("business-proof");
  business.settlementVerified = allApproved("settlement-proof");
  business.updatedAt = doc.reviewedAt;
  if (action === "reject") business.status = "rejected";
  saveOtherBusinesses(businesses);
  res.json({ ok: true, message: "Document review saved.", verification: { identity: business.identityVerified, business: business.businessVerified, settlement: business.settlementVerified } });
});
app.get("/api/business/orders", requireRole("business"), (req, res) => {
  const orders = readOrders().filter(order => order.merchantType === "business" && order.businessId === req.account.businessId)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).map(order => publicOrder(order, true));
  res.set("Cache-Control", "no-store, private");
  res.json({ orders });
});
app.get("/api/business/me", requireLogin, (req, res) => {
  if (req.account.role !== "business") return res.status(403).json({ error: "Business account required." });
  const business = readOtherBusinesses().find(item => item.id === req.account.businessId);
  if (!business) return res.status(404).json({ error: "Business account not found." });
  res.set("Cache-Control", "no-store, private");
  res.json({ business: { ...publicOtherBusiness(business), email: business.email || "", status: business.status, paused: business.paused === true, paymentAccountConfigured: Boolean(business.paymentAccountEncrypted && business.paymentAccountStatus === "approved") } });
});

function merchantForSession(account) {
  if (account.role === "restaurant") return { type: "restaurant", merchant: restaurants.find(item => String(item.id) === String(account.restaurantId)) };
  if (account.role === "business") return { type: "business", merchant: readOtherBusinesses().find(item => String(item.id) === String(account.businessId)) };
  return { type: "", merchant: null };
}
function maskedMerchantPaymentSettings(merchant) {
  let account = null;
  try { if (merchant?.paymentAccountEncrypted) account = JSON.parse(decryptVendorDocument(merchant.paymentAccountEncrypted).toString("utf8")); } catch {}
  return {
    bankAccountStatus: merchant?.paymentAccountStatus || "not_submitted",
    bankName: account?.bankName || "",
    accountName: account?.accountName || "",
    accountNumber: account?.accountNumber || "",
    reviewedAt: merchant?.paymentAccountReviewedAt || null,
    rejectionReason: merchant?.paymentAccountRejectionReason || "",
    reviewHistory: Array.isArray(merchant?.paymentAccountHistory) ? merchant.paymentAccountHistory : []
  };
}
function saveMerchantPaymentSettings(type, merchant, settings) {
  if (type === "restaurant") {
    const all = readRestaurantPaymentSettings();
    all[merchant.id] = { ...(all[merchant.id] || {}), ...settings };
    delete all[merchant.id].whatsappNumber;
    saveRestaurantPaymentSettings(all);
    Object.assign(merchant, all[merchant.id]);
  } else {
    const businesses = readOtherBusinesses();
    const target = businesses.find(item => item.id === merchant.id);
    Object.assign(target, settings);
    delete target.whatsappNumber;
    saveOtherBusinesses(businesses);
    Object.assign(merchant, settings);
  }
}
app.get("/api/merchant/payment-settings", requireLogin, (req, res) => {
  const { merchant } = merchantForSession(req.account);
  if (!merchant) return res.status(403).json({ error: "Restaurant or business account required." });
  res.set("Cache-Control", "no-store, private");
  res.json(maskedMerchantPaymentSettings(merchant));
});
app.put("/api/merchant/payment-settings", requireLogin, (req, res) => {
  const { type, merchant } = merchantForSession(req.account);
  if (!merchant) return res.status(403).json({ error: "Restaurant or business account required." });
  const hasBankFields = ["bankName", "accountName", "accountNumber"].some(key => req.body[key] !== undefined);
  const updates = { updatedAt: new Date().toISOString() };
  if (!hasBankFields) return res.status(400).json({ error: "Enter bank details." });
  if (hasBankFields) {
    const bankName = String(req.body.bankName || "").trim().slice(0, 100);
    const accountName = String(req.body.accountName || "").trim().slice(0, 120);
    const accountNumber = String(req.body.accountNumber || "").replace(/\s/g, "");
    if (bankName.length < 2 || accountName.length < 2 || !/^\d{10}$/.test(accountNumber)) return res.status(400).json({ error: "Enter a bank name, account name and valid 10-digit Nigerian account number." });
    try {
      updates.paymentAccountEncrypted = encryptVendorDocument(Buffer.from(JSON.stringify({ bankName, accountName, accountNumber }), "utf8"));
    } catch {
      return res.status(503).json({ error: "Secure bank-account storage is not configured. Contact ChowOnCampus support." });
    }
    updates.paymentAccountStatus = "pending";
    const submittedAt = new Date().toISOString();
    updates.paymentAccountSubmittedAt = submittedAt;
    updates.paymentAccountSubmittedBy = req.account.username;
    const priorAccountHistory = Array.isArray(merchant.paymentAccountHistory) ? merchant.paymentAccountHistory : [];
    updates.paymentAccountHistory = [...priorAccountHistory, {
      action: "submitted", at: submittedAt, by: req.account.username,
      bankName, accountName, accountLast4: accountNumber.slice(-4), status: "pending"
    }];
    updates.paymentAccountReviewedAt = null;
    updates.paymentAccountReviewedBy = null;
    updates.paymentAccountRejectionReason = "";
  }
  saveMerchantPaymentSettings(type, merchant, updates);
  recordOperationsEvent({ type: "merchant_payment_settings_updated", entityType: type, entityId: merchant.id, entityName: merchant.name, actorRole: type, actorId: req.account.username, details: "Bank account submitted for Ultimate Admin approval." });
  res.set("Cache-Control", "no-store, private");
  res.json({ ok: true, settings: maskedMerchantPaymentSettings(merchant), message: "Bank details submitted for Ultimate Admin approval. They cannot receive transfers through checkout until approved." });
});
app.get("/api/student/restaurant-bank-accounts", requireRole("student"), (req, res) => {
  // Never disclose every merchant's bank account to every student.
  // A student may only receive payment details for their own active,
  // unpaid bank-transfer orders.
  const accounts = [];
  const accountIssues = [];
  const ownOrders = readOrders().filter(order =>
    order.customerPhone === req.account.username &&
    order.paymentMethod === "bank_transfer" &&
    order.status !== "Cancelled" &&
    !isVerifiedOrderPayment(order)
  );
  const restaurantSettings = readRestaurantPaymentSettings();
  const seen = new Set();
  for (const order of ownOrders) {
    let merchant = null;
    if (order.merchantType === "business" && order.businessId) {
      merchant = readOtherBusinesses().find(item =>
        String(item.id) === String(order.businessId) &&
        item.status === "approved" && !item.suspended &&
        item.paymentAccountStatus === "approved"
      ) || null;
      if (merchant) merchant = { ...merchant, merchantType: "business" };
    } else {
      merchant = restaurants.find(item => String(item.id) === String(order.restaurantId)) || null;
      if (merchant) merchant = {
        ...merchant,
        ...(restaurantSettings[merchant.id] || {}),
        merchantType: "restaurant"
      };
      if (!merchant || !vendorIsApproved(merchant.id) || merchant.paymentAccountStatus !== "approved") merchant = null;
    }
    if (!merchant) {
      accountIssues.push({ merchantName: order.restaurantName || order.businessName || "Your merchant", orderId: order.id, reason: "This merchant no longer has an approved payment account. Do not transfer." });
      continue;
    }
    // Prefer the encrypted account snapshot attached to this exact order.
    // Fall back only to that same merchant's currently approved account.
    const encryptedCandidates = [
      order.paymentBankAccountEncrypted,
      merchant?.paymentAccountEncrypted
    ].filter(Boolean);
    let account = null;
    for (const encrypted of [...new Set(encryptedCandidates)]) {
      try {
        const parsed = JSON.parse(decryptVendorDocument(encrypted).toString("utf8"));
        if (parsed?.bankName && parsed?.accountName && /^\d{10}$/.test(String(parsed.accountNumber || ""))) {
          account = parsed;
          break;
        }
      } catch (error) {
        console.error("Student bank account decrypt attempt failed:", order.restaurantId || order.businessId, error.message);
      }
    }
    if (!account) {
      accountIssues.push({
        merchantName: order.restaurantName || order.businessName || "Your merchant",
        orderId: order.id,
        reason: "The approved bank account for this order could not be loaded. Do not transfer; contact ChowOnCampus support."
      });
      continue;
    }
    const merchantId = String(order.businessId || order.restaurantId || "");
    const key = [order.merchantType || "restaurant", merchantId, account.accountNumber].join(":");
    if (seen.has(key)) continue;
    seen.add(key);
    accounts.push({
      merchantType: order.merchantType || "restaurant",
      merchantId,
      merchantName: order.restaurantName || order.businessName || merchant?.name || "Merchant",
      restaurantId: order.restaurantId || undefined,
      restaurantName: order.restaurantName || undefined,
      bankName: account.bankName,
      accountName: account.accountName,
      accountNumber: account.accountNumber,
      orderIds: [order.id],
      orderTotal: Number(order.total) || 0
    });
  }
  res.set("Cache-Control", "no-store, private");
  res.json({ accounts, accountIssues });
});
app.get("/api/superadmin/merchant-payment-accounts", requireSuperAdmin, (req, res) => {
  const rows = [];
  for (const merchant of restaurants) rows.push({ type: "restaurant", id: merchant.id, name: merchant.name, ...maskedMerchantPaymentSettings(merchant) });
  for (const merchant of readOtherBusinesses()) rows.push({ type: "business", id: merchant.id, name: merchant.name, ...maskedMerchantPaymentSettings(merchant) });
  res.set("Cache-Control", "no-store, private");
  res.json({ accounts: rows });
});
app.post("/api/superadmin/merchant-payment-accounts/:type/:id/review", requireSuperAdmin, (req, res) => {
  const type = String(req.params.type || "");
  const decision = String(req.body.decision || "").trim().toLowerCase();
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!["restaurant", "business"].includes(type) || !["approved", "rejected"].includes(decision)) return res.status(400).json({ error: "Choose a valid merchant type and approval decision." });
  if (decision === "rejected" && reason.length < 5) return res.status(400).json({ error: "Provide a rejection reason." });
  const merchant = type === "restaurant" ? restaurants.find(item => item.id === req.params.id) : readOtherBusinesses().find(item => item.id === req.params.id);
  if (!merchant || !merchant.paymentAccountEncrypted) return res.status(404).json({ error: "Submitted bank account not found." });
  const now = new Date().toISOString();
  const priorHistory = Array.isArray(merchant.paymentAccountHistory) ? merchant.paymentAccountHistory : [];
  const settings = {
    paymentAccountStatus: decision, paymentAccountReviewedAt: now,
    paymentAccountReviewedBy: req.account.username,
    paymentAccountRejectionReason: decision === "rejected" ? reason : "",
    paymentAccountHistory: [...priorHistory, {
      action: decision, at: now, by: req.account.username,
      reason: decision === "rejected" ? reason : "",
      accountLast4: (() => { try { return JSON.parse(decryptVendorDocument(merchant.paymentAccountEncrypted).toString("utf8")).accountNumber.slice(-4); } catch { return ""; } })()
    }]
  };
  saveMerchantPaymentSettings(type, merchant, settings);
  recordOperationsEvent({ type: "merchant_bank_account_" + decision, entityType: type, entityId: merchant.id, entityName: merchant.name, actorRole: "ultimate_admin", actorId: req.account.username, details: "Bank account " + decision + (reason ? ": " + reason : ".") });
  res.json({ ok: true, message: "Merchant bank account " + decision + "." });
});
app.put("/api/business/products", requireRole("business"), (req, res) => {
  const items = Array.isArray(req.body.products) ? req.body.products : null;
  if (!items || items.length > 300) return res.status(400).json({ error: "Submit a product list of up to 300 items." });
  const clean = [];
  let totalUploadedImageBytes = 0;
  for (const item of items) {
    const name = String(item.name || "").trim().slice(0, 100);
    const price = Number(item.price);
    if (name.length < 2 || !Number.isSafeInteger(price) || price < 1 || price > 100000000) return res.status(400).json({ error: "Each product needs a name and a valid whole-number price." });
    const submittedImage = String(item.imageUrl || "").trim();
    let imageUrl = safeHttpsUrl(submittedImage) || "";
    if (submittedImage.startsWith("data:image/")) {
      const match = submittedImage.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+=*)$/);
      if (!match) return res.status(400).json({ error: "Product image must be a valid JPG, PNG or WEBP upload." });
      const imageBytes = Math.floor(match[2].length * 3 / 4) - (match[2].endsWith("==") ? 2 : match[2].endsWith("=") ? 1 : 0);
      if (imageBytes < 1 || imageBytes > 1024 * 1024) return res.status(413).json({ error: "Each product image must be 1 MB or smaller." });
      totalUploadedImageBytes += imageBytes;
      if (totalUploadedImageBytes > 12 * 1024 * 1024) return res.status(413).json({ error: "Uploaded product images must total 12 MB or less per save. Save products in smaller batches." });
      imageUrl = submittedImage;
    } else if (submittedImage && !imageUrl) {
      return res.status(400).json({ error: "Product image links must use HTTPS." });
    }
    clean.push({ id: String(item.id || crypto.randomUUID()).slice(0, 80), name, description: String(item.description || "").trim().slice(0, 300), category: String(item.category || "").trim().slice(0, 60), price, imageUrl, available: item.available !== false });
  }
  const businesses = readOtherBusinesses();
  const business = businesses.find(item => item.id === req.account.businessId);
  if (!business || business.status !== "approved") return res.status(403).json({ error: "Your business is not approved." });
  business.products = clean;
  business.updatedAt = new Date().toISOString();
  saveOtherBusinesses(businesses);
  res.json({ products: clean, message: "Products saved." });
});
app.patch("/api/business/operations", requireRole("business"), (req, res) => {
  if (typeof req.body.online !== "boolean" || typeof req.body.paused !== "boolean") return res.status(400).json({ error: "Choose online/offline and paused/unpaused states." });
  const businesses = readOtherBusinesses();
  const business = businesses.find(item => item.id === req.account.businessId);
  if (!business || business.status !== "approved" || business.suspended) return res.status(403).json({ error: "Your business is not approved to receive orders." });
  business.online = req.body.online;
  business.paused = req.body.paused;
  business.updatedAt = new Date().toISOString();
  saveOtherBusinesses(businesses);
  res.json({ online: business.online, paused: business.paused });
});
app.post("/api/admin/other-businesses", requireSuperAdmin, (req, res) => {
  const name = String(req.body.name || "").trim().slice(0, 100);
  const category = String(req.body.category || "").trim().toLowerCase();
  const description = String(req.body.description || "").trim().slice(0, 500);
  const location = String(req.body.location || "").trim().slice(0, 180);
  const ownerName = String(req.body.ownerName || "").trim().slice(0, 100);
  const phone = normalizeNigerianPhone(req.body.phone);
  const email = String(req.body.email || "").trim().toLowerCase();
  const emailUpdatesConsent = req.body.emailUpdatesConsent === true;
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const allowedCategories = ["supermarket", "boutique", "bookshop", "electronics", "general"];
  if (name.length < 2 || !allowedCategories.includes(category) || location.length < 3 || ownerName.length < 2 || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^[a-z0-9._-]{4,30}$/.test(username) || password.length < 10 || password.length > 128) {
    return res.status(400).json({ error: "Complete all fields. Use a valid phone number, username (4–30 characters), and temporary password (10–128 characters)." });
  }
  const businesses = readOtherBusinesses();
  if (businesses.some(item => item.username === username || item.phone === phone) || accounts.some(item => item.username === username)) {
    return res.status(409).json({ error: "That username or phone number is already registered." });
  }
  const credentials = hashPassword(password);
  const business = {
    id: "BIZ-" + crypto.randomBytes(5).toString("hex").toUpperCase(),
    name, category, description, location, ownerName, phone, email, emailUpdatesConsent, emailConsentAt: emailUpdatesConsent ? new Date().toISOString() : null, username,
    passwordSalt: credentials.salt, passwordHash: credentials.hash,
    status: "pending", suspended: false, online: false, products: [],
    documents: [], identityVerified: false, businessVerified: false, settlementVerified: false,
    settlementConfigured: false, createdAt: new Date().toISOString(), createdBy: req.account.username
  };
  businesses.unshift(business);
  saveOtherBusinesses(businesses);
  createNotification({ role: "admin" }, "Other business account created", name + " was created by Ultimate Admin and is awaiting verification.");
  res.status(201).json({ ok: true, message: "Business account created. It remains pending until all required documents and the merchant bank account are verified.", business: { id: business.id, name: business.name, username: business.username, status: business.status } });
});
app.get("/api/admin/other-businesses", requireSuperAdmin, (req, res) => {
  const businesses = readOtherBusinesses().map(item => ({
    id: item.id, name: item.name, category: item.category, description: item.description, location: item.location, email: item.email || "", emailUpdatesConsent: item.emailUpdatesConsent === true,
    ownerName: item.ownerName, phone: item.phone, username: item.username, status: item.status,
    suspended: item.suspended === true, online: item.online === true, productCount: (item.products || []).length,
    paymentAccountConfigured: Boolean(item.paymentAccountEncrypted && item.paymentAccountStatus === "approved"), documents: (item.documents || []).filter(doc => !doc.supersededAt).map(doc => ({ id: doc.id, type: doc.type, filename: doc.filename, reviewStatus: doc.reviewStatus || "pending", rejectionReason: doc.rejectionReason || "" })), identityVerified: item.identityVerified === true, businessVerified: item.businessVerified === true, settlementVerified: item.settlementVerified === true, createdAt: item.createdAt
  }));
  res.set("Cache-Control", "no-store, private");
  res.json({ businesses });
});
app.post("/api/admin/other-businesses/email-updates", requireSuperAdmin, async (req, res) => {
  const subject = String(req.body.subject || "").trim().slice(0, 160);
  const message = String(req.body.message || "").trim().slice(0, 8000);
  const scope = String(req.body.scope || "all_opted_in");
  if (subject.length < 3 || message.length < 10) return res.status(400).json({ error: "Enter a subject and a message of at least 10 characters." });
  if (!["all_opted_in", "approved", "pending"].includes(scope)) return res.status(400).json({ error: "Choose a valid recipient group." });
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  const from = String(process.env.RESEND_FROM_EMAIL || "").trim();
  if (!apiKey || !from) return res.status(503).json({ error: "Email sending is not configured yet. Add RESEND_API_KEY and RESEND_FROM_EMAIL to the Render service environment." });
  const eligible = readOtherBusinesses().filter(item => item.email && item.emailUpdatesConsent === true &&
    (scope === "all_opted_in" || (scope === "approved" ? item.status === "approved" && !item.suspended : item.status === "pending")));
  const recipients = [...new Map(eligible.map(item => [String(item.email).toLowerCase(), item])).values()];
  if (!recipients.length) return res.status(409).json({ error: "No businesses in that group have a saved email address and have opted in to updates." });
  const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  const html = "<div style=\"font-family:Arial,sans-serif;line-height:1.6;white-space:pre-wrap\">" + escapeHtml(message) + "</div><p style=\"color:#667\">ChowOnCampus Business Updates</p>";
  let sent = 0, failed = 0;
  const errors = [];
  for (let index = 0; index < recipients.length; index += 50) {
    const batch = recipients.slice(index, index + 50);
    try {
      const response = await fetch("https://api.resend.com/emails/batch", {
        method: "POST",
        headers: { "Authorization": "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(batch.map(item => ({ from, to: [item.email], subject, text: message, html })))
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) { failed += batch.length; errors.push(String(result.message || result.name || "Email provider rejected a batch").slice(0, 180)); }
      else sent += batch.length;
    } catch (error) { failed += batch.length; errors.push(String(error.message || "Email provider request failed").slice(0, 180)); }
  }
  recordOperationsEvent({ type: "business_email_broadcast", entityType: "business", entityId: "bulk", entityName: "Other Businesses", actorRole: "ultimate_admin", actorId: req.account.username, details: "Subject: " + subject + "; sent: " + sent + "; failed: " + failed });
  res.json({ ok: failed === 0, sent, failed, total: recipients.length, message: "Email broadcast processed. " + sent + " sent; " + failed + " failed.", errors: errors.slice(0, 3) });
});
app.patch("/api/admin/other-businesses/:id", requireSuperAdmin, (req, res) => {
  const action = String(req.body.action || "");
  if (!["approve", "reject", "suspend", "restore"].includes(action)) return res.status(400).json({ error: "Choose approve, reject, suspend or restore." });
  const businesses = readOtherBusinesses();
  const business = businesses.find(item => item.id === req.params.id);
  if (!business) return res.status(404).json({ error: "Business application not found." });
  if (action === "approve") {
    if (!business.identityVerified || !business.businessVerified || !business.settlementVerified) return res.status(409).json({ error: "Verify the owner identity, business proof and settlement document before approval." });
    if (!business.paymentAccountEncrypted || business.paymentAccountStatus !== "approved") return res.status(409).json({ error: "Approve this business bank account in the merchant payment settings before approving the business." });
    business.status = "approved"; business.reviewedAt = new Date().toISOString(); business.reviewedBy = req.account.username;
  }
  if (action === "reject") { business.status = "rejected"; business.rejectionReason = String(req.body.reason || "").trim().slice(0, 300); business.online = false; }
  if (action === "suspend") { business.suspended = true; business.suspensionReason = String(req.body.reason || "").trim().slice(0, 300); business.online = false; }
  if (action === "restore") { business.suspended = false; business.suspensionReason = ""; }
  saveOtherBusinesses(businesses);
  createNotification({ role: "admin" }, "Business application updated", business.name + " was " + action + "d.");
  res.json({ ok: true, message: "Business " + action + "d." });
});

// Staff login endpoint is used by the separate admin login page and staff accounts.
// Login
app.post("/api/login", staffLoginRateLimit, staffLoginNetworkLimit, (req, res) => {
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");

  if (!username || !password) {
    return res.status(400).json({
      error: "Enter your username and password."
    });
  }

  const passwordOverrides = readAccountPasswords();
  const disabledAdmins = readStoredJson(path.join(__dirname, "disabled-admins.json"), []);
  const managedAdmins = readStoredJson(path.join(__dirname, "admin-accounts.json"), []);
  for (const record of managedAdmins) {
    if (!accounts.some(a => a.role === "admin" && a.username === record.username)) {
      accounts.push({ ...record, role: "admin", isSuperAdmin: false });
    }
  }
  const businessAccount = readOtherBusinesses().find(item =>
    item.username === username && ["approved", "pending", "rejected"].includes(item.status) &&
    item.passwordSalt && item.passwordHash && passwordMatches(password, item)
  );
  const account = accounts.find(a => {
    if (a.role === "admin" && disabledAdmins.includes(a.username) && !a.isSuperAdmin) return false;
    if (a.username !== username) return false;
    const override = passwordOverrides[`${a.role}:${a.username}`];
    if (override?.passwordSalt && override?.passwordHash) return passwordMatches(password, override);
    return a.passwordHash ? passwordMatches(password, a) : a.password === password;
  });

  if (!account && !businessAccount) {
    return res.status(401).json({
      error: "Incorrect username or password."
    });
  }
  if (businessAccount && businessAccount.suspended) return res.status(403).json({ error: "This business account is suspended. Contact ChowOnCampus support." });
  if (account?.role === "restaurant") {
    const partner = restaurants.find(item => item.id === account.restaurantId);
    if (partner?.suspended) {
      const reason = String(partner.suspensionReason || "").trim();
      return res.status(403).json({
        error: "This restaurant account is suspended. Reason: " + (reason || "No reason was recorded.") + " Contact support on 09169398221 to request an appeal review.",
        reason: reason || "No reason was recorded. Please contact ChowOnCampus support.",
        support: "09169398221",
        appeal: "Contact ChowOnCampus support to request a review by the Ultimate Admin."
      });
    }
  }
  if (account?.role === "agent") {
    const agent = readAgentRecords().find(item => item.id === account.agentId);
    if (agent?.suspended) {
      const reason = String(agent.suspensionReason || "").trim();
      return res.status(403).json({
        error: "Your delivery-agent account is suspended. Reason: " + (reason || "No reason was recorded.") + " Contact support on 09169398221 to request an appeal review.",
        reason: reason || "No reason was recorded. Please contact ChowOnCampus support.",
        support: "09169398221",
        appeal: "Contact ChowOnCampus support to request a review by the Ultimate Admin."
      });
    }
  }

  const authenticatedAccount = businessAccount ? { username: businessAccount.username, role: "business", businessId: businessAccount.id, name: businessAccount.name } : account;
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, createSessionRecord(safeAccount(authenticatedAccount)));

  res.setHeader(
    "Set-Cookie",
    `coc_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${IS_PRODUCTION ? "; Secure" : ""}`
  );

  res.json({ account: safeAccount(authenticatedAccount) });
});

// All signed-in account types can change their own password after verifying the current one.
app.post("/api/account/change-password", requireLogin, (req, res) => {
  const currentPassword = String(req.body.currentPassword || "");
  const newPassword = String(req.body.newPassword || "");
  const confirmPassword = String(req.body.confirmPassword || "");
  if (!currentPassword || !newPassword || !confirmPassword) return res.status(400).json({ error: "Complete all password fields." });
  if (newPassword.length < 10 || newPassword.length > 128) return res.status(400).json({ error: "New password must be 10–128 characters." });
  if (newPassword !== confirmPassword) return res.status(400).json({ error: "New password and confirmation do not match." });
  if (currentPassword === newPassword) return res.status(400).json({ error: "Choose a new password different from your current password." });
  try {
    const account = req.account;
    if (account.role === "student") {
      const students = readStudents();
      const student = students.find(item => item.phone === account.username);
      if (!student || !passwordMatches(currentPassword, student)) return res.status(401).json({ error: "Your current password is incorrect." });
      const hashed = hashPassword(newPassword);
      student.passwordSalt = hashed.salt;
      student.passwordHash = hashed.hash;
      saveStudents(students);
    } else {
      const staffAccount = accounts.find(item => item.username === account.username && item.role === account.role);
      if (!staffAccount) return res.status(404).json({ error: "Account not found." });
      const overrides = readAccountPasswords();
      const key = `${staffAccount.role}:${staffAccount.username}`;
      const existing = overrides[key] || staffAccount;
      const matches = existing.passwordSalt && existing.passwordHash
        ? passwordMatches(currentPassword, existing)
        : existing.password === currentPassword;
      if (!matches) return res.status(401).json({ error: "Your current password is incorrect." });
      const hashed = hashPassword(newPassword);
      overrides[key] = { passwordSalt: hashed.salt, passwordHash: hashed.hash, changedAt: new Date().toISOString() };
      saveAccountPasswords(overrides);
      staffAccount.password = "";
      staffAccount.passwordSalt = hashed.salt;
      staffAccount.passwordHash = hashed.hash;
    }
    for (const [token, session] of sessions.entries()) {
      if (session.role === account.role && session.username === account.username) sessions.delete(token);
    }
    res.setHeader("Set-Cookie", `coc_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${IS_PRODUCTION ? "; Secure" : ""}`);
    return res.json({ ok: true, message: "Password changed. Please log in again with your new password." });
  } catch (error) {
    console.error("Password change failed:", error.message);
    return res.status(500).json({ error: "Could not change password. Please try again." });
  }
});

// Logout
app.post("/api/logout", (req, res) => {
  const cookies = (req.headers.cookie || "").split(";").map(v => v.trim());
  const cookie = cookies.find(v => v.startsWith("coc_session="));

  if (cookie) {
    try {
      sessions.delete(decodeURIComponent(cookie.slice("coc_session=".length)));
    } catch {}
  }

  res.setHeader(
    "Set-Cookie",
    `coc_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${IS_PRODUCTION ? "; Secure" : ""}`
  );

  res.json({ ok: true });
});

// Create an order. All prices are calculated on the server.
app.post("/api/orders", requireRole("student"), (req, res) => {
  const { hostel, block, room, landmark, latitude, longitude, restaurantId, businessId, items, requestId } = req.body;
  const deliveryType = req.body.deliveryType === "room" ? "room" : "gate";
  const studentGender = ["male", "female"].includes(String(req.body.studentGender || "").toLowerCase())
    ? String(req.body.studentGender).toLowerCase() : "";
  if (deliveryType === "room" && !studentGender) {
    return res.status(400).json({ error: "Select your gender to arrange a same-gender Leg Agent for room delivery." });
  }
  const requestedMerchantId = String(businessId || restaurantId || "").trim();
  const paymentMethod = String(req.body.paymentMethod || "bank_transfer").trim().toLowerCase();
  if (!["foodback", "bank_transfer"].includes(paymentMethod)) return res.status(400).json({ error: "Choose direct bank transfer or FoodBack as your payment method." });
  if (businessId && paymentMethod === "foodback") return res.status(400).json({ error: "FoodBack is not enabled for Other Businesses yet. Choose direct bank transfer." });
  let student;
  try {
    student = readStudents().find(item => item.phone === req.account.username);
  } catch (error) {
    return res.status(500).json({ error: "Could not verify your student account." });
  }
  if (!student) return res.status(403).json({ error: "A valid student account is required to order." });
  const customerName = student.name;
  const customerPhone = student.phone;
  const deliveryAreaCheck = getDeliveryAreaCheck(latitude, longitude);
  if (!deliveryAreaCheck.ok) return res.status(400).json({ error: deliveryAreaCheck.error });
  const cleanRequestId = typeof requestId === "string" ? requestId.trim() : "";
  if (requestId !== undefined && (!cleanRequestId || cleanRequestId.length > 100)) {
    return res.status(400).json({ error: "Invalid order request identifier. Please try again." });
  }
  // Expire old unpaid bank-transfer requests before applying idempotency.
  expireUnpaidBankTransferRequests();
  // Idempotency: a retry after a timeout returns the original still-valid request.
  if (cleanRequestId) {
    const existingOrder = readOrders().find(order => order.idempotencyKey === cleanRequestId);
    if (existingOrder) {
      if (existingOrder.customerPhone !== customerPhone) {
        return res.status(409).json({ error: "This order request identifier has already been used." });
      }
      if (existingOrder.paymentMethod === "bank_transfer" && existingOrder.paymentRequestExpiredAt) {
        return res.status(409).json({ code: "PAYMENT_REQUEST_EXPIRED", error: "Your five-minute payment request expired. Please place a new order to generate a new payment ID." });
      }
      return res.status(200).json({
        order: studentPublicOrder(existingOrder, req.account.username),
        message: "This order was already received; returning the existing order."
      });
    }
  }

  if (globalOperationsAreOffline()) return res.status(503).json({ code: "PLATFORM_GLOBALLY_OFFLINE", error: "ChowOnCampus is temporarily offline. New orders are paused by the Ultimate Admin. Please try again later." });

  if (
    typeof customerName !== "string" ||
    customerName.trim().length < 2 ||
    customerName.trim().length > 100
  ) {
    return res.status(400).json({ error: "Enter your name." });
  }

  if (
    typeof customerPhone !== "string" ||
    !/^[0-9+()\-\s]{7,20}$/.test(customerPhone.trim())
  ) {
    return res.status(400).json({ error: "Enter a valid phone number." });
  }

  if (
    typeof hostel !== "string" ||
    hostel.trim().length < 2 ||
    hostel.trim().length > 150
  ) {
    return res.status(400).json({
      error: "Enter your campus delivery location."
    });
  }

  if (deliveryType === "room" && (typeof room !== "string" || room.trim().length < 1)) {
    return res.status(400).json({ error: "Enter your room number for direct room delivery." });
  }
  const hasCoordinates = latitude !== undefined && longitude !== undefined && Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude)) && Math.abs(Number(latitude)) <= 90 && Math.abs(Number(longitude)) <= 180;
  const deliveryLocation = {
    type: deliveryType,
    hostel: hostel.trim(),
    block: typeof block === "string" ? block.trim().slice(0, 100) : "",
    room: deliveryType === "room" && typeof room === "string" ? room.trim().slice(0, 40) : "",
    landmark: typeof landmark === "string" ? landmark.trim().slice(0, 150) : "",
    latitude: hasCoordinates ? Number(latitude) : null,
    longitude: hasCoordinates ? Number(longitude) : null
  };
  const restaurant = businessId ? null : restaurants.find(r => r.id === requestedMerchantId);
  const business = businessId ? readOtherBusinesses().find(item => item.id === requestedMerchantId) : null;
  const merchant = restaurant || (business && business.status === "approved" && !business.suspended ? business : null);
  if (restaurant && !vendorIsApproved(restaurant.id)) return res.status(403).json({ error: "This restaurant is not yet approved to accept orders. Please choose an approved restaurant." });
  if (restaurant && !restaurantAcceptsOrders(restaurant)) return res.status(409).json({ error: "This restaurant is currently offline or has paused incoming orders. Please choose another restaurant or try again later." });
  if (business && (!business.online || business.paused)) return res.status(409).json({ error: "This business is currently offline or has paused incoming orders. Please choose another shop or try again later." });
  if (paymentMethod === "bank_transfer" && (!merchant.paymentAccountEncrypted || merchant.paymentAccountStatus !== "approved")) {
    return res.status(409).json({ error: "This business has not yet had its bank account approved by ChowOnCampus. Choose another payment method or try again later." });
  }

  if (
    !merchant ||
    !Array.isArray(items) ||
    items.length === 0 ||
    items.length > 30
  ) {
    return res.status(400).json({
      error: "Choose a restaurant and at least one item."
    });
  }

  const cleanItems = [];
  let subtotal = 0;

  for (const item of items) {
    const merchantItems = business ? (business.products || []) : (merchant.items || []);
    const menuItem = merchantItems.find(i => i.id === item.id);
    const qty = Number(item.qty);

    if (!menuItem || menuItem.available === false || !Number.isInteger(qty) || qty < 1 || qty > 20) {
      return res.status(400).json({
        error: "One of your cart items is invalid."
      });
    }

    subtotal += menuItem.price * qty;

    cleanItems.push({
      id: menuItem.id,
      name: menuItem.name,
      price: menuItem.price,
      qty
    });
  }

  // Food orders include the mandatory takeaway fee; non-food shop orders do not.
  const foodSubtotal = subtotal;
  const takeawayFee = restaurant ? 200 : 0;
  if (takeawayFee) {
    subtotal += takeawayFee;
    cleanItems.push({ id: "takeaway-packaging", name: "Takeaway packaging (required)", price: takeawayFee, qty: 1 });
  }

  const deliveryQuote = calculateDeliveryQuote(
    merchant,
    hasCoordinates ? Number(latitude) : null,
    hasCoordinates ? Number(longitude) : null
  );
  const deliveryFee = deliveryQuote.deliveryFee;
  const roomDeliveryFee = deliveryType === "room" ? 100 : 0;
  const baseTotal = subtotal + deliveryFee + roomDeliveryFee;
  // The 1% student service fee applies to the items subtotal only, not delivery or packaging.
  const paymentFee = Math.round(foodSubtotal * STUDENT_PAYMENT_FEE_RATE);
  const orderTotal = baseTotal + paymentFee;
  // Preserve the server-priced checkout breakdown for future reconciliation.
  // This is deliberately not an AI Pay merchant payout allocation.
  const aiPayPricingSnapshot = buildOrderPricingSnapshot({
    merchantType: business ? "business" : "restaurant",
    merchantId: merchant.id,
    items: cleanItems,
    foodSubtotal,
    takeawayFee,
    subtotal,
    deliveryFee,
    roomDeliveryFee,
    paymentFee,
    total: orderTotal,
    currency: "NGN"
  });
  if (paymentMethod === "foodback") {
    expireFoodBackCredits(student);
    if ((Number(student.foodbackBalance) || 0) < orderTotal) {
      return res.status(400).json({ error: "Your FoodBack balance is not enough to cover the full order. Choose direct bank transfer or earn more FoodBack first." });
    }
  }

  const order = {
    id: paymentMethod === "bank_transfer" ? "PAYREQ-" + crypto.randomUUID() : `COC-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
    orderNumber: null,
    customerName: customerName.trim(),
    customerPhone: customerPhone.trim(),
    hostel: [deliveryLocation.hostel, deliveryLocation.block && `Block ${deliveryLocation.block}`, deliveryLocation.room && `Room ${deliveryLocation.room}`, deliveryLocation.landmark && `Near ${deliveryLocation.landmark}`].filter(Boolean).join(", "),
    deliveryLocation,
    deliveryType,
    studentGender: deliveryType === "room" ? studentGender : null,
    roomDeliveryFee,
    deliveryDistanceKm: deliveryQuote.distanceKm,
    estimatedRoadDistanceKm: deliveryQuote.estimatedRoadDistanceKm,
    deliveryPricingDistanceBased: deliveryQuote.distanceBased,
    deliveryPricingMessage: deliveryQuote.message,
    restaurantLocation: merchant.location || "",
    restaurantLatitude: Number.isFinite(Number(merchant.latitude)) && merchant.latitude !== null ? Number(merchant.latitude) : null,
    restaurantLongitude: Number.isFinite(Number(merchant.longitude)) && merchant.longitude !== null ? Number(merchant.longitude) : null,
    restaurantId: merchant.id,
    restaurantName: merchant.name,
    merchantType: business ? "business" : "restaurant",
    businessId: business ? business.id : null,
    businessName: business ? business.name : null,
    items: cleanItems,
    aiPayPricingSnapshot,
    takeawayFee,
    foodSubtotal,
    subtotal,
    deliveryFee,
    baseTotal,
    paymentFeeRate: STUDENT_PAYMENT_FEE_RATE,
    paymentFee,
    total: orderTotal,
    paymentMethod,
    paymentExpiresAt: paymentMethod === "bank_transfer" ? new Date(Date.now() + 5 * 60 * 1000).toISOString() : null,
    paymentBankAccountEncrypted: paymentMethod === "bank_transfer" ? merchant.paymentAccountEncrypted : null,
    status: paymentMethod === "foodback" ? "Awaiting admin approval" : "Awaiting payment",
    statusHistory: [{ status: paymentMethod === "foodback" ? "Awaiting admin approval" : "Awaiting payment", at: new Date().toISOString(), by: "system" }],
    updatedAt: new Date().toISOString(),
    paymentStatus: paymentMethod === "foodback" ? "FoodBack — awaiting admin approval" : paymentMethod === "bank_transfer" ? "Bank transfer — awaiting receipt" : (IS_PRODUCTION ? "Unpaid" : "Unpaid — demo only"),
    idempotencyKey: cleanRequestId || null,
    deliveryCode: null,
    deliveryCodeAttempts: 0,
    deliveryCodeLocked: false,
    assignedAgentId: null,
    chatMessages: [],
    agentEarningsRecorded: false,
    createdAt: new Date().toISOString()
  };

  try {
    const orders = readOrders();
    orders.unshift(order);
    saveOrders(orders);
    if (paymentMethod === "foodback") {
      const students = readStudents();
      const walletStudent = students.find(item => item.phone === customerPhone);
      if (!walletStudent) {
        orders.splice(orders.findIndex(item => item.id === order.id), 1);
        saveOrders(orders);
        return res.status(400).json({ error: "Student wallet could not be found. Please sign in again." });
      }
      expireFoodBackCredits(walletStudent);
      if ((Number(walletStudent.foodbackBalance) || 0) < order.total) {
        orders.splice(orders.findIndex(item => item.id === order.id), 1);
        saveOrders(orders);
        return res.status(400).json({ error: "Your FoodBack balance changed before checkout. Refresh your wallet and try again." });
      }
      walletStudent.foodbackBalance = Math.max(0, Number(walletStudent.foodbackBalance) || 0) - order.total;
      walletStudent.foodbackLedger = Array.isArray(walletStudent.foodbackLedger) ? walletStudent.foodbackLedger : [];
      walletStudent.foodbackLedger.unshift({ id: crypto.randomUUID(), type: "debit", kind: "order-redemption", amount: -order.total, description: "FoodBack used for order awaiting admin approval", orderId: order.id, createdAt: new Date().toISOString() });
      walletStudent.foodbackLedger = walletStudent.foodbackLedger.slice(0, 500);
      saveStudents(students);
      createNotification({ role: "admin" }, "FoodBack order needs approval", order.id + ": " + order.customerName + " used " + "₦" + order.total.toLocaleString("en-NG") + " FoodBack credits. Review this order in the admin dashboard.", order.id);
    } else {
      // Bank-transfer orders stay out of fulfilment until the receipt is submitted and actual bank credit is verified.
      if (!IS_PRODUCTION && paymentMethod !== "bank_transfer") notifyOrderParties(order, "New order placed", order.customerName + " placed an order at " + order.restaurantName + ".");
    }

    res.status(201).json({
      order: studentPublicOrder(order, req.account.username),
      message: paymentMethod === "foodback" ? "FoodBack checkout submitted. Your order is waiting for ultimate admin approval." : (IS_PRODUCTION ? "Order created. Complete payment to confirm it." : "Demo order created. No payment has been made.")
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not save your order." });
  }
});

app.get("/api/superadmin/premium/students",requireSuperAdmin,(req,res)=>{const students=readStudents().map(s=>({id:s.id,name:s.name,phone:s.phone,premium:getStudentPremium(s),source:s.premiumSource||null,paymentCount:(s.premiumPayments||[]).length}));res.setHeader("Cache-Control","no-store, private");res.json({students,price:3000,durationDays:30});});
app.post("/api/superadmin/premium/:id/grant",requireSuperAdmin,(req,res)=>{const raw=String(req.body.endsAt||"");if(!/^\d{4}-\d{2}-\d{2}$/.test(raw))return res.status(400).json({error:"Choose a valid expiry date."});const expiry=new Date(raw+"T23:59:59.999+01:00");if(!Number.isFinite(expiry.getTime())||expiry.getTime()<=Date.now())return res.status(400).json({error:"Expiry must be in the future."});const students=readStudents(),s=students.find(x=>x.id===req.params.id);if(!s)return res.status(404).json({error:"Student account not found."});const wasPremiumActive=getStudentPremium(s).active;if(!wasPremiumActive)s.premiumStartedAt=new Date().toISOString();s.premiumExpiresAt=expiry.toISOString();s.premiumSource="admin";s.premiumGrantedBy=req.account.username;s.premiumGrantedAt=new Date().toISOString();s.premiumRevokedAt=null;s.premiumRevokedBy=null;saveStudents(students);res.json({ok:true,premium:getStudentPremium(s),message:"Premium granted or extended."});});
app.post("/api/superadmin/premium/:id/revoke",requireSuperAdmin,(req,res)=>{const students=readStudents(),s=students.find(x=>x.id===req.params.id);if(!s)return res.status(404).json({error:"Student account not found."});s.premiumExpiresAt=new Date().toISOString();s.premiumRevokedAt=s.premiumExpiresAt;s.premiumRevokedBy=req.account.username;saveStudents(students);res.json({ok:true,message:"Premium revoked. Badge and ad-free access stop immediately."});});

// Local testing only: simulates payment without charging money.
// View orders: restaurants see their orders, agents see assigned orders.
app.post("/api/orders/:id/bank-transfer/submit", requireRole("student"), (req, res) => {
  expireUnpaidBankTransferRequests();
  const orders = readOrders();
  const order = orders.find(item => item.id === req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.customerPhone !== req.account.username) return res.status(403).json({ error: "You can only submit payment for your own order." });
  if (order.paymentMethod !== "bank_transfer") return res.status(400).json({ error: "This order does not use bank transfer." });
  if (isVerifiedOrderPayment(order)) return res.status(409).json({ error: "This order is already marked as paid." });
  if (order.status === "Cancelled") return res.status(409).json({ error: "This order has been cancelled." });
  const transactionReference = String(req.body.transactionReference || "").trim().slice(0, 120);
  const mimeType = String(req.body.mimeType || "").toLowerCase();
  const data = String(req.body.receiptDataBase64 || "");
  if (transactionReference.length < 4) return res.status(400).json({ error: "Enter the bank transaction reference shown on your receipt." });
  if (!["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(mimeType) || !/^[A-Za-z0-9+/]+=*$/.test(data)) return res.status(400).json({ error: "Upload a JPG, PNG, WEBP or PDF transfer receipt." });
  const buffer = Buffer.from(data, "base64");
  if (!buffer.length || buffer.length > 5 * 1024 * 1024) return res.status(413).json({ error: "The transfer receipt must be 5 MB or smaller." });
  const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  const isPdf = buffer.length >= 5 && buffer.toString("ascii", 0, 5) === "%PDF-";
  if ((mimeType === "image/jpeg" && !isJpeg) || (mimeType === "image/png" && !isPng) || (mimeType === "image/webp" && !isWebp) || (mimeType === "application/pdf" && !isPdf)) {
    return res.status(400).json({ error: "The uploaded file content does not match its selected file type." });
  }
  const duplicateReference = orders.some(item => {
    const used = [item.transactionReference, ...(Array.isArray(item.paymentReferenceHistory) ? item.paymentReferenceHistory.map(entry => entry.reference) : [])];
    return used.some(value => String(value || "").toLowerCase() === transactionReference.toLowerCase());
  });
  if (duplicateReference) return res.status(409).json({ error: "That transaction reference has already been used. Each bank transaction can only be submitted once." });
  try {
    const encrypted = encryptVendorDocument(buffer);
    const now = new Date().toISOString();
    order.paymentReferenceHistory = Array.isArray(order.paymentReferenceHistory) ? order.paymentReferenceHistory : [];
    order.paymentReferenceHistory.push({ reference: transactionReference, submittedAt: now, submittedBy: req.account.username });
    order.paymentReceiptHistory = Array.isArray(order.paymentReceiptHistory) ? order.paymentReceiptHistory : [];
    if (order.paymentReceiptEncrypted) order.paymentReceiptHistory.push({ transactionReference: order.transactionReference || "", mimeType: order.paymentReceiptMimeType || "", fileName: order.paymentReceiptFileName || "", uploadedAt: order.paymentReceiptUploadedAt || null, encrypted: order.paymentReceiptEncrypted });
    order.paymentReceiptHistory = order.paymentReceiptHistory.slice(-10);
    order.paymentReceiptEncrypted = encrypted;
    order.paymentReceiptMimeType = mimeType;
    order.paymentReceiptFileName = String(req.body.fileName || "transfer-receipt").replace(/[\\/]/g, "_").slice(0, 120);
    order.paymentReceiptUploadedAt = now;
    order.transactionReference = transactionReference;
    const history = Array.isArray(order.paymentVerification?.history) ? order.paymentVerification.history : [];
    order.paymentVerification = { status: "pending", submittedAt: now, submittedBy: req.account.username, history: [...history, { action: "receipt_submitted", at: now, by: req.account.username, role: "student" }] };
    order.paymentStatus = "Bank transfer — awaiting restaurant verification";
    order.updatedAt = now;
    saveOrders(orders);
    recordOperationsEvent({ type: "bank_transfer_receipt_submitted", entityType: "order", entityId: order.id, entityName: order.restaurantName, actorRole: "student", actorId: req.account.username, details: "Student submitted a bank-transfer receipt for merchant verification." });
    createNotification({ role: "student", username: order.customerPhone }, "Receipt submitted", "Your receipt for " + order.id + " was submitted for merchant verification.", order.id);
    if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, "Bank transfer receipt submitted", order.id + ": " + order.customerName + " submitted a receipt. Check your bank account before confirming.", order.id);
    else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, "Bank transfer receipt submitted", order.id + ": " + order.customerName + " submitted a receipt. Check your bank account before confirming.", order.id);
    createNotification({ role: "admin" }, "Bank transfer needs review", order.id + " has a receipt awaiting merchant verification.", order.id);
    res.setHeader("Cache-Control", "no-store, private");
    return res.json({ ok: true, order: studentPublicOrder(order, req.account.username), message: "Receipt submitted. The business must confirm that the money actually arrived in its bank account." });
  } catch (error) {
    console.error("Bank-transfer receipt upload failed:", error.message);
    return res.status(503).json({ error: "Secure receipt storage is unavailable. Please contact support." });
  }
});

app.post("/api/orders/:id/bank-transfer/verify", requireLogin, (req, res) => {
  const role = req.account.role;
  if (!["restaurant", "business"].includes(role)) return res.status(403).json({ error: "Only the business that owns this order can verify its bank transfer." });
  const orders = readOrders();
  const order = orders.find(item => item.id === req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  const ownsOrder = role === "restaurant"
    ? order.merchantType === "restaurant" && String(order.restaurantId) === String(req.account.restaurantId)
    : order.merchantType === "business" && String(order.businessId) === String(req.account.businessId);
  if (!ownsOrder) return res.status(403).json({ error: "You can only verify payments for your own business." });
  if (order.paymentMethod !== "bank_transfer" || !order.paymentReceiptEncrypted || !order.transactionReference) return res.status(409).json({ error: "No transfer receipt is available to verify." });
  if (order.paymentStatus === "Paid — bank transfer verified") return res.status(409).json({ error: "This order is already verified as paid." });
  const decision = String(req.body.decision || "").trim().toLowerCase();
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!["received", "not_received", "investigate"].includes(decision)) return res.status(400).json({ error: "Choose received, not received or investigate." });
  if (decision === "not_received" && reason.length < 5) return res.status(400).json({ error: "Add a short reason explaining why the payment was not received." });
  const now = new Date().toISOString();
  const history = Array.isArray(order.paymentVerification?.history) ? order.paymentVerification.history : [];
  const status = decision === "received" ? "verified" : decision === "not_received" ? "rejected" : "investigating";
  order.paymentVerification = { status, decision, reason, verifiedAt: now, verifiedBy: req.account.username, verifiedRole: role, history: [...history, { action: decision, at: now, by: req.account.username, role, reason }] };
  if (decision === "received") {
    if (!order.orderNumber) order.orderNumber = `COC-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    if (!order.deliveryCode) order.deliveryCode = createDeliveryCode();
    order.paymentStatus = "Paid — bank transfer verified";
    order.paidAt = now;
    // Keep the uploaded receipt on the order for the merchant's Payment receipts archive,
    // while moving the paid order straight into the kitchen queue.
    order.status = "Preparing";
    order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
    order.statusHistory.push({ status: "Preparing", at: now, by: req.account.username + " (merchant payment verification)" });
    notifyOrderParties(order, "Payment confirmed — order is in the kitchen", order.customerName + "'s payment for " + (order.orderNumber || order.id) + " has been confirmed. The order is now in the kitchen and preparation can begin.");
  } else if (decision === "not_received") {
    order.paymentStatus = "Bank transfer rejected — no bank credit";
    createNotification({ role: "student", username: order.customerPhone }, "Payment not confirmed", "The merchant could not confirm bank credit for order " + order.id + ". Check the transfer details or contact ChowOnCampus support.", order.id);
    createNotification({ role: "admin" }, "Bank transfer rejected", order.id + " was rejected by its merchant because no bank credit was found.", order.id);
  } else {
    order.paymentStatus = "Bank transfer — under investigation";
    createNotification({ role: "student", username: order.customerPhone }, "Payment under review", "The merchant has flagged the transfer for order " + order.id + " for investigation. Do not submit another transfer until you receive an update.", order.id);
    createNotification({ role: "admin" }, "Bank transfer requires investigation", order.id + " was flagged for payment investigation.", order.id);
  }
  order.updatedAt = now;
  saveOrders(orders);
  if (decision === "received") applyFoodBackExchangeOrderInventory(order);
  recordOperationsEvent({ type: "bank_transfer_" + decision, entityType: "order", entityId: order.id, entityName: order.restaurantName, actorRole: role, actorId: req.account.username, details: "Merchant payment decision: " + decision + (reason ? ". " + reason : ".") });
  res.setHeader("Cache-Control", "no-store, private");
  return res.json({ ok: true, order: publicOrder(order, true), message: decision === "received" ? "Payment confirmed. The order is now available for fulfilment." : decision === "not_received" ? "Payment rejected. The student has been notified and may submit a new transfer receipt." : "Payment flagged for admin investigation. The order remains blocked from fulfilment." });
});

app.post("/api/superadmin/orders/:id/bank-transfer/override", requireSuperAdmin, (req, res) => {
  const orders = readOrders();
  const order = orders.find(item => item.id === req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.paymentMethod !== "bank_transfer" || !order.paymentReceiptEncrypted) return res.status(409).json({ error: "A bank-transfer receipt is required before an admin override." });
  const decision = String(req.body.decision || "").trim().toLowerCase();
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!["received", "not_received"].includes(decision) || reason.length < 10) {
    return res.status(400).json({ error: "Choose a valid decision and provide an override reason of at least 10 characters." });
  }
  if (decision === "not_received" && ["Preparing", "Ready for pickup", "Out for delivery", "Completed", "Cancelled"].includes(order.status)) {
    return res.status(409).json({ error: "This order has already entered fulfilment or is closed. Open a dispute case instead of reversing its payment status." });
  }
  const now = new Date().toISOString();
  const history = Array.isArray(order.paymentVerification?.history) ? order.paymentVerification.history : [];
  order.paymentVerification = { status: decision === "received" ? "verified" : "rejected", decision, reason, overridden: true, verifiedAt: now, verifiedBy: req.account.username, verifiedRole: "ultimate_admin", history: [...history, { action: "admin_override_" + decision, at: now, by: req.account.username, role: "ultimate_admin", reason }] };
  if (decision === "received") {
    if (!order.orderNumber) order.orderNumber = `COC-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    if (!order.deliveryCode) order.deliveryCode = createDeliveryCode();
    order.paymentStatus = "Paid — bank transfer verified";
    order.paidAt = now;
    order.status = "Confirmed";
    order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
    order.statusHistory.push({ status: "Confirmed", at: now, by: req.account.username + " (ultimate admin override)" });
    notifyOrderParties(order, "Payment verified by ChowOnCampus", "Ultimate Admin confirmed payment for " + order.id + ".");
  } else {
    order.paymentStatus = "Bank transfer rejected — admin override";
    if (order.status === "Confirmed") {
      order.status = "Awaiting payment";
      order.deliveryCode = null;
      order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
      order.statusHistory.push({ status: "Awaiting payment", at: now, by: req.account.username + " (ultimate admin payment override)" });
    }
    createNotification({ role: "student", username: order.customerPhone }, "Payment decision updated", "Ultimate Admin rejected the bank-transfer verification for order " + order.id + ". Review the reason with ChowOnCampus support before taking further action.", order.id);
  }
  order.updatedAt = now;
  saveOrders(orders);
  if (decision === "received") applyFoodBackExchangeOrderInventory(order);
  recordOperationsEvent({ type: "bank_transfer_admin_override", entityType: "order", entityId: order.id, entityName: order.restaurantName, actorRole: "ultimate_admin", actorId: req.account.username, details: "Admin override: " + decision + ". Reason: " + reason });
  return res.json({ ok: true, message: "Admin override recorded with an audit reason." });
});

app.get("/api/orders", requireLogin, (req, res) => {
  try {
    let orders = readOrders();

    if (req.account.role === "business") {
      orders = orders.filter(order => order.merchantType === "business" && order.businessId === req.account.businessId &&
        (isVerifiedOrderPayment(order) ||
         (order.paymentMethod === "bank_transfer" && Boolean(order.paymentReceiptEncrypted))));
    } else if (req.account.role === "restaurant") {
      orders = vendorIsApproved(req.account.restaurantId) ? orders.filter(
        order => order.restaurantId === req.account.restaurantId &&
          (isVerifiedOrderPayment(order) ||
           (order.paymentMethod === "bank_transfer" && Boolean(order.paymentReceiptEncrypted)))
      ) : [];
    } else if (req.account.role === "agent") {
      orders = orders.filter(
        order => order.assignedAgentId === req.account.agentId &&
          isVerifiedOrderPayment(order)
      );
    } else if (req.account.role === "admin" && !req.account.isSuperAdmin) {
      orders = orders.filter(order => !(order.paymentMethod === "foodback" && order.status === "Awaiting admin approval"));
    } else if (req.account.role === "student") {
      // Students see active orders and a short post-delivery feedback window only.
      // Older completed/cancelled orders remain available for admin review.
      const activeStatuses = new Set(["Awaiting payment", "Awaiting admin approval", "Confirmed", "Preparing", "Ready for pickup", "Out for delivery"]);
      const feedbackWindowMs = 30 * 1000;
      orders = orders.filter(order => {
        if (order.customerPhone !== req.account.username) return false;
        if (activeStatuses.has(order.status)) return true;
        if (order.status !== "Completed") return false;
        const history = Array.isArray(order.statusHistory) ? order.statusHistory : [];
        const completedEvent = [...history].reverse().find(event => event.status === "Completed");
        const completedAt = order.deliveredAt || order.completedAt || completedEvent?.at;
        const completedTime = completedAt ? new Date(completedAt).getTime() : NaN;
        return Number.isFinite(completedTime) && Date.now() - completedTime < feedbackWindowMs;
      });
    } else if (req.account.role !== "admin") {
      return res.status(403).json({ error: "You don't have permission to view orders." });
    }

    const agentRecords = readAgentRecords();
    res.setHeader("Cache-Control", "no-store, private");
    res.json({ orders: orders.map(order => {
      if (req.account.role === "student") return studentPublicOrder(order, req.account.username);
      const ownsMerchantOrder =
        (req.account.role === "restaurant" && order.merchantType !== "business" && order.restaurantId === req.account.restaurantId) ||
        (req.account.role === "business" && order.merchantType === "business" && order.businessId === req.account.businessId);
      const safe = ((req.account.role === "admin" && req.account.isSuperAdmin) || ownsMerchantOrder)
        ? publicOrder(order, true) : publicOrder(order);
      if (ownsMerchantOrder && order.assignedAgentId && ["Ready for pickup", "Out for delivery"].includes(order.status)) {
        const assignedAgent = agentRecords.find(agent => String(agent.id) === String(order.assignedAgentId));
        safe.assignedAgentName = assignedAgent?.name || "Assigned delivery agent";
        safe.assignmentAcceptedAt = order.assignmentAcceptedAt || null;
        safe.pickupCodeVerifiedAt = order.pickupCodeVerifiedAt || null;
        safe.pickupVerificationCode = order.pickupCodeVerifiedAt ? null : (order.pickupVerificationCode || null);
      }
      if (req.account.role === "admin" && req.account.isSuperAdmin) {
        safe.pickupCodeLocked = Boolean(order.pickupCodeLocked);
        safe.pickupCodeAttempts = Number(order.pickupCodeAttempts) || 0;
        safe.pickupCodeVerifiedAt = order.pickupCodeVerifiedAt || null;
      }
      return safe;
    }) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Generate a customer-facing receipt from server-stored order data after payment confirmation.
app.get("/api/orders/:id/receipt", requireRole("student"), (req, res) => {
  const order = readOrders().find(item => String(item.id) === String(req.params.id));
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (String(order.customerPhone) !== String(req.account.username)) {
    return res.status(403).json({ error: "You can only access receipts for your own orders." });
  }
  if (!isVerifiedOrderPayment(order)) {
    return res.status(409).json({ error: "A receipt is available after payment has been confirmed.", receiptAvailable: false });
  }
  try {
    const html = buildCustomerOrderReceiptHtml(order, { paymentConfirmed: true });
    res.set({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Disposition": 'inline; filename="' + String(order.orderNumber).replace(/[^A-Za-z0-9_-]/g, "") + '-receipt.html"',
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    });
    return res.send(html);
  } catch (error) {
    console.error("Customer order receipt generation failed:", error.message || error);
    return res.status(503).json({ error: "The receipt could not be generated right now." });
  }
});

// Students can revisit their own paid receipts after an order leaves the active dashboard.
app.get("/api/student/receipts", requireRole("student"), (req, res) => {
  try {
    const receipts = readOrders()
      .filter(order => String(order.customerPhone) === String(req.account.username) && isVerifiedOrderPayment(order))
      .sort((a, b) => Date.parse(b.paidAt || b.approvedAt || b.createdAt || 0) - Date.parse(a.paidAt || a.approvedAt || a.createdAt || 0))
      .slice(0, 100)
      .map(order => ({
        orderId: order.id,
        orderNumber: order.orderNumber || null,
        merchantName: order.restaurantName || "Campus merchant",
        paidAt: order.paidAt || order.approvedAt || null,
        total: Number(order.total) || 0,
        paymentMethod: order.paymentMethod === "foodback" ? "FoodBack" : "Bank transfer"
      }));
    res.set("Cache-Control", "no-store, private");
    return res.json({ receipts });
  } catch (error) {
    console.error("Student receipt archive lookup failed:", error.message || error);
    return res.status(503).json({ error: "Your receipt archive is temporarily unavailable." });
  }
});

// Ratings are stored on completed orders, so each order can only be reviewed once.
app.post("/api/orders/:id/rating", requireRole("student"), (req, res) => {
  const orders = readOrders();
  const order = orders.find(item => item.id === req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.customerPhone !== req.account.username) return res.status(403).json({ error: "You can only rate your own orders." });
  if (order.status !== "Completed") return res.status(400).json({ error: "You can rate an order after it is completed." });
  if (order.rating) return res.status(409).json({ error: "This order has already been rated." });
  const validScore = value => Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 5;
  const restaurantRating = Number(req.body.restaurantRating);
  const agentRating = Number(req.body.agentRating);
  const foodRatings = req.body.foodRatings;
  if (!validScore(restaurantRating)) return res.status(400).json({ error: "Choose a restaurant rating from 1 to 5 stars." });
  if (order.assignedAgentId && !validScore(agentRating)) return res.status(400).json({ error: "Choose a delivery-agent rating from 1 to 5 stars." });
  if (!Array.isArray(foodRatings) || foodRatings.length !== order.items.length) return res.status(400).json({ error: "Rate each food item in this order." });
  const cleanedFoodRatings = [];
  for (const item of order.items) {
    const submitted = foodRatings.find(rating => rating.itemId === item.id);
    if (!submitted || !validScore(submitted.rating)) return res.status(400).json({ error: "Choose a 1–5 star rating for " + item.name + "." });
    cleanedFoodRatings.push({ itemId: item.id, itemName: item.name, rating: Number(submitted.rating) });
  }
  const restaurantComment = String(req.body.restaurantComment || "").trim().slice(0, 500);
  const agentComment = order.assignedAgentId ? String(req.body.agentComment || "").trim().slice(0, 500) : "";
  order.rating = {
    studentName: order.customerName,
    restaurantId: order.restaurantId,
    restaurantName: order.restaurantName,
    restaurantRating,
    agentId: order.assignedAgentId || null,
    agentRating: order.assignedAgentId ? agentRating : null,
    foodRatings: cleanedFoodRatings,
    restaurantComment,
    agentComment,
    ratedAt: new Date().toISOString()
  };
  saveOrders(orders);
  res.status(201).json({ ok: true, message: "Thanks for rating your food, restaurant and delivery experience." });
});

app.get("/api/ratings/summary", requireLogin, (req, res) => {
  const orders = readOrders();
  const ratedOrders = orders.filter(order => order.rating);
  const scoped = req.account.role === "restaurant"
    ? ratedOrders.filter(order => order.restaurantId === req.account.restaurantId)
    : req.account.role === "agent"
      ? ratedOrders.filter(order => order.assignedAgentId === req.account.agentId)
      : req.account.role === "student"
        ? ratedOrders.filter(order => order.customerPhone === req.account.username)
        : ratedOrders;
  const average = values => values.length ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10 : null;
  const restaurantMap = new Map();
  const foodMap = new Map();
  const agentMap = new Map();
  for (const order of scoped) {
    const rating = order.rating;
    if (rating.restaurantRating) {
      if (!restaurantMap.has(order.restaurantId)) restaurantMap.set(order.restaurantId, { id: order.restaurantId, name: order.restaurantName, scores: [] });
      restaurantMap.get(order.restaurantId).scores.push(Number(rating.restaurantRating));
    }
    for (const food of rating.foodRatings || []) {
      const key = order.restaurantId + ":" + food.itemId;
      if (!foodMap.has(key)) foodMap.set(key, { id: food.itemId, restaurantId: order.restaurantId, restaurantName: order.restaurantName, name: food.itemName, scores: [] });
      foodMap.get(key).scores.push(Number(food.rating));
    }
    if (order.assignedAgentId && rating.agentRating) {
      if (!agentMap.has(order.assignedAgentId)) {
        const agent = readAgentRecords().find(item => item.id === order.assignedAgentId);
        agentMap.set(order.assignedAgentId, { id: order.assignedAgentId, name: agent?.name || order.assignedAgentId, scores: [] });
      }
      agentMap.get(order.assignedAgentId).scores.push(Number(rating.agentRating));
    }
  }
  const shape = map => [...map.values()].map(item => ({ ...item, average: average(item.scores), count: item.scores.length })).sort((a, b) => (b.average || 0) - (a.average || 0));
  res.json({
    totalReviews: scoped.length,
    restaurants: shape(restaurantMap),
    food: shape(foodMap),
    agents: shape(agentMap),
    reviews: [...scoped].sort((a, b) => new Date(b.rating.ratedAt || 0) - new Date(a.rating.ratedAt || 0)).map(order => ({
      orderId: order.id, studentName: order.rating.studentName,
      restaurantName: order.restaurantName, restaurantRating: order.rating.restaurantRating,
      agentId: order.assignedAgentId || null, agentRating: order.rating.agentRating,
      foodRatings: order.rating.foodRatings || [],
      ...(req.account.role === "admin" ? {
        restaurantComment: order.rating.restaurantComment || "",
        agentComment: order.rating.agentComment || "",
        legacyComment: order.rating.comment || ""
      } : req.account.role === "restaurant" ? {
        restaurantComment: order.rating.restaurantComment || ""
      } : req.account.role === "agent" ? {
        agentComment: order.rating.agentComment || ""
      } : {}),
      ratedAt: order.rating.ratedAt, deliveredAt: order.deliveredAt || order.completedAt || null
    }))
  });
});

// Temporary order chat: only the student who placed the order and its assigned agent can use it.
// Chat is enabled only while the order is out for delivery and is erased on completion/cancellation.
function canUseDeliveryChat(account, order) {
  return Boolean(account && order && (
    (account.role === "student" && account.username === order.customerPhone) ||
    (account.role === "agent" && account.agentId && account.agentId === order.assignedAgentId) ||
    (account.role === "restaurant" && account.restaurantId === order.restaurantId && order.assignedAgentId)
  ));
}

const DELIVERY_CHAT_GRACE_MS = 30 * 1000;

function deliveryChatIsOpen(order) {
  if (["Ready for pickup", "Out for delivery"].includes(order.status)) return true;
  if (order.status !== "Completed") return false;
  const deliveredAt = new Date(order.deliveredAt || order.completedAt || 0).getTime();
  return Number.isFinite(deliveredAt) && deliveredAt > 0 && Date.now() <= deliveredAt + DELIVERY_CHAT_GRACE_MS;
}

function removeExpiredDeliveryChat(order) {
  if (order.status !== "Completed") return false;
  const deliveredAt = new Date(order.deliveredAt || order.completedAt || 0).getTime();
  if (!Number.isFinite(deliveredAt) || !deliveredAt || Date.now() <= deliveredAt + DELIVERY_CHAT_GRACE_MS) return false;
  if (!Object.prototype.hasOwnProperty.call(order, "chatMessages")) return false;
  delete order.chatMessages;
  return true;
}

app.get("/api/orders/:id/chat", requireRole("student", "agent"), (req, res) => {
  try {
    const orders = readOrders();
    const requestedOrderId = String(req.params.id || "").trim();
    const order = orders.find(item => String(item.id || "").trim() === requestedOrderId) || orders.find(item => String(item.id || "").trim().toLowerCase() === requestedOrderId.toLowerCase());
    if (!order) {
      console.warn("Delivery chat order lookup failed", { storedOrderCount: orders.length });
      return res.status(404).json({ error: "This order could not be found by the chat service. Refresh your deliveries and open the chat again." });
    }
    if (!canUseDeliveryChat(req.account, order)) return res.status(403).json({ error: "Only the ordering student and assigned delivery agent can access this chat." });
    if (removeExpiredDeliveryChat(order)) saveOrders(orders);
    if (!deliveryChatIsOpen(order)) return res.status(410).json({ active: false, messages: [], error: "This temporary chat closed 30 seconds after delivery." });
    const deliveredAt = new Date(order.deliveredAt || order.completedAt || 0).getTime();
    res.json({ active: true, expiresAt: order.status === "Completed" ? new Date(deliveredAt + DELIVERY_CHAT_GRACE_MS).toISOString() : null, messages: Array.isArray(order.chatMessages) ? order.chatMessages : [] });
  } catch (error) {
    res.status(500).json({ error: "Could not load delivery chat." });
  }
});

app.post("/api/orders/:id/chat", requireRole("student", "agent"), (req, res) => {
  const message = String(req.body.message || "").trim();
  if (!message || message.length > 500) return res.status(400).json({ error: "Message must be between 1 and 500 characters." });
  try {
    const orders = readOrders();
    const requestedOrderId = String(req.params.id || "").trim();
    const order = orders.find(item => String(item.id || "").trim() === requestedOrderId) || orders.find(item => String(item.id || "").trim().toLowerCase() === requestedOrderId.toLowerCase());
    if (!order) {
      console.warn("Delivery chat send lookup failed", { storedOrderCount: orders.length });
      return res.status(404).json({ error: "This order could not be found by the chat service. Refresh your deliveries and open the chat again." });
    }
    if (!canUseDeliveryChat(req.account, order)) return res.status(403).json({ error: "Only the ordering student and assigned delivery agent can send messages here." });
    if (removeExpiredDeliveryChat(order)) {
      saveOrders(orders);
      return res.status(410).json({ error: "This temporary chat closed 30 seconds after delivery." });
    }
    if (!deliveryChatIsOpen(order)) return res.status(410).json({ error: "This temporary chat has closed." });
    order.chatMessages = Array.isArray(order.chatMessages) ? order.chatMessages : [];
    if (order.chatMessages.length >= 100) order.chatMessages.shift();
    order.chatMessages.push({
      id: crypto.randomUUID(),
      senderRole: req.account.role,
      senderName: req.account.name || (req.account.role === "student" ? "Student" : "Delivery agent"),
      message,
      sentAt: new Date().toISOString()
    });
    saveOrders(orders);
    const savedMessage = order.chatMessages[order.chatMessages.length - 1];
    // Alert only the student when their assigned delivery agent sends a chat message.
    // createNotification also sends the student's registered push notification.
    if (req.account.role === "agent") {
      createNotification(
        { role: "student", username: order.customerPhone },
        "New message from your delivery agent",
        (savedMessage.senderName || "Your delivery agent") + ": " + savedMessage.message,
        order.id
      );
    }
    res.status(201).json({ message: savedMessage });
  } catch (error) {
    res.status(500).json({ error: "Could not send message." });
  }
});

// Live tracking is visible only to the student who owns the order and its assigned agent.
app.get("/api/orders/:id/tracking", requireLogin, (req, res) => {
  try {
    const order = readOrders().find(item => item.id === req.params.id || item.orderNumber === req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found." });
    const isOwner = req.account.role === "student" && order.customerPhone === req.account.username;
    const isAssignedAgent = req.account.role === "agent" && String(order.assignedAgentId || "") === String(req.account.agentId || "");
    if (!isOwner && !isAssignedAgent) return res.status(403).json({ error: "Live tracking is available only to the student who placed this order and its assigned agent." });
    if (order.status !== "Out for delivery") return res.json({ trackingAvailable: false, status: order.status, message: "Live tracking is available once the agent starts delivery." });
    const destination = order.deliveryLocation || {};
    const agent = readAgentRecords().find(item => String(item.id) === String(order.assignedAgentId || ""));
    const updatedAt = agent?.locationUpdatedAt || null;
    const age = updatedAt ? Date.now() - new Date(updatedAt).getTime() : Infinity;
    const fresh = Number.isFinite(age) && age >= 0 && age <= 90000 &&
      validCoordinatePair(agent?.latitude, agent?.longitude);
    res.setHeader("Cache-Control", "no-store, private");
    res.json({
      trackingAvailable: fresh,
      status: order.status,
      agentName: agent?.name || order.assignedAgentName || "Delivery agent",
      agentLocation: fresh ? { latitude: Number(agent.latitude), longitude: Number(agent.longitude), updatedAt } : null,
      destination: validCoordinatePair(destination.latitude, destination.longitude)
        ? { latitude: Number(destination.latitude), longitude: Number(destination.longitude), label: [destination.hostel, destination.block, destination.room, destination.landmark].filter(Boolean).join(", ") }
        : null,
      message: fresh ? "Live agent location updated." : "Waiting for the agent's next GPS update."
    });
  } catch (error) {
    console.error("Could not load live delivery tracking:", error.message);
    res.status(500).json({ error: "Could not load live tracking right now." });
  }
});

// Public order tracking by reference. Do not expose private customer details.
app.get("/api/orders/:id", (req, res) => {
  try {
    const order = readOrders().find(o => o.id === req.params.id || o.orderNumber === req.params.id);

    if (!order) {
      return res.status(404).json({ error: "Order not found." });
    }

    const session = getSession(req);

    if (session && session.role === "student" && order.customerPhone === session.username) return res.json({ order: studentPublicOrder(order, session.username) });

    if (
      session &&
      (
        session.role === "admin" ||
        (session.role === "restaurant" && session.restaurantId === order.restaurantId) ||
        (session.role === "business" && order.merchantType === "business" && session.businessId === order.businessId) ||
        (session.role === "agent" && session.agentId === order.assignedAgentId)
      )
    ) return res.json({ order: publicOrder(order, session.role === "restaurant" || session.role === "business" || (session.role === "admin" && session.isSuperAdmin)) });

    res.json({
      order: {
        id: order.id,
        restaurantName: order.restaurantName,
        items: order.items,
        subtotal: order.subtotal,
        deliveryFee: order.deliveryFee,
        total: order.total,
        status: order.status,
        statusHistory: Array.isArray(order.statusHistory) ? order.statusHistory : [{ status: order.status, at: order.updatedAt || order.createdAt, by: "system" }],
        updatedAt: order.updatedAt || order.createdAt,
        paymentStatus: order.paymentStatus,
        createdAt: order.createdAt
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/superadmin/delivery-area", requireSuperAdmin, (req, res) => {
  const config = readDeliveryAreaConfig();
  res.json({ ...config, enabled: Boolean(config.enabled) });
});
app.post("/api/superadmin/delivery-area", requireSuperAdmin, (req, res) => {
  return res.status(403).json({ error: "Delivery is fixed to the Redeemer's University campus zone for now and cannot be changed in the admin dashboard." });
});
app.post("/api/admin/foodback-config", requireSuperAdmin, (req, res) => {
  const raw = String(req.body.launchStartAt || "").trim();
  const start = new Date(raw);
  if (!raw || !Number.isFinite(start.getTime())) return res.status(400).json({ error: "Choose a valid official launch date and time." });
  const config = { ...readFoodBackConfig(), launchStartAt: start.toISOString(), updatedAt: new Date().toISOString(), updatedBy: req.account.username };
  saveFoodBackConfig(config);
  res.json({ ok: true, launchStartAt: config.launchStartAt, message: "FoodBack launch window saved. The 7-day launch bonus starts at the selected time." });
});

app.get("/api/superadmin/foodback-summary", requireSuperAdmin, (req, res) => {
  try {
    const students = readStudents();
    let changed = false;
    for (const student of students) if (expireFoodBackCredits(student)) changed = true;
    if (changed) saveStudents(students);
    const ledger = students.flatMap(student => (student.foodbackLedger || []).map(entry => ({ ...entry, studentName: student.name, studentPhone: student.phone })));
    const totalOutstanding = students.reduce((sum, student) => sum + Math.max(0, Number(student.foodbackBalance) || 0), 0);
    const totalCreditsIssued = ledger.filter(entry => entry.type === "credit").reduce((sum, entry) => sum + Math.max(0, Number(entry.amount) || 0), 0);
    const totalUsed = ledger.filter(entry => entry.type === "debit").reduce((sum, entry) => sum + Math.abs(Number(entry.amount) || 0), 0);
    const totalExpired = ledger.filter(entry => entry.type === "expired").reduce((sum, entry) => sum + Math.abs(Number(entry.amount) || 0), 0);
    const ownOrderCredits = ledger.filter(entry => entry.type === "credit" && entry.kind === "own-order").reduce((sum, entry) => sum + Number(entry.amount || 0), 0);
    const referralCredits = ledger.filter(entry => entry.type === "credit" && String(entry.kind || "").startsWith("referral")).reduce((sum, entry) => sum + Number(entry.amount || 0), 0);
    const foodbackOrders = readOrders().filter(order => order.paymentMethod === "foodback");
    const pendingFoodbackOrders = foodbackOrders.filter(order => order.status === "Awaiting admin approval").length;
    const referrals = students.filter(student => student.referredByPhone);
    const referrers = students.map(student => ({
      name: student.name, referralCode: student.referralCode || "",
      referredCount: referrals.filter(item => item.referredByPhone === student.phone).length,
      balance: Math.max(0, Number(student.foodbackBalance) || 0)
    })).filter(item => item.referredCount > 0).sort((a, b) => b.referredCount - a.referredCount);
    res.json({ studentCount: students.length, referredAccountCount: referrals.length, totalOutstanding, totalCreditsIssued, totalUsed, totalExpired, ownOrderCredits, referralCredits, foodbackOrderCount: foodbackOrders.length, pendingFoodbackOrders, ledgerCount: ledger.length, referrers, ledger: ledger.slice(0, 300), launchStartAt: readFoodBackConfig().launchStartAt || null });
  } catch (error) {
    res.status(500).json({ error: "Could not load FoodBack administration summary." });
  }
});


app.post("/api/superadmin/foodback-orders/:id/review", requireSuperAdmin, (req, res) => {
  const decision = String(req.body.decision || "").trim().toLowerCase();
  if (!["approve", "reject"].includes(decision)) return res.status(400).json({ error: "Choose approve or reject." });
  const orders = readOrders();
  const order = orders.find(item => item.id === req.params.id);
  if (!order || order.paymentMethod !== "foodback") return res.status(404).json({ error: "FoodBack order not found." });
  if (order.status !== "Awaiting admin approval") return res.status(409).json({ error: "This FoodBack order has already been reviewed." });
  const now = new Date().toISOString();
  if (decision === "approve") {
    if (!order.orderNumber) order.orderNumber = `COC-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    order.status = "Confirmed";
    order.paymentStatus = "Paid — FoodBack approved";
    order.paidAt = now;
    order.approvedBy = req.account.username;
    order.approvedAt = now;
    order.updatedAt = now;
    order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
    order.statusHistory.push({ status: "Confirmed", at: now, by: req.account.username + " (FoodBack approval)" });
    saveOrders(orders);
    applyFoodBackExchangeOrderInventory(order);
    notifyOrderParties(order, "FoodBack order approved", "Your FoodBack payment was approved. The restaurant can now prepare your order.");
    return res.json({ ok: true, message: "FoodBack order approved and sent to the restaurant." });
  }
  const students = readStudents();
  const student = students.find(item => item.phone === order.customerPhone);
  if (!student) return res.status(500).json({ error: "Could not refund FoodBack credits because the student account was not found." });
  student.foodbackBalance = Math.max(0, Number(student.foodbackBalance) || 0) + Number(order.total || 0);
  student.foodbackLedger = Array.isArray(student.foodbackLedger) ? student.foodbackLedger : [];
  student.foodbackLedger.unshift({ id: crypto.randomUUID(), type: "refund", kind: "foodback-refund", amount: Number(order.total || 0), description: "FoodBack refund for rejected order", orderId: order.id, createdAt: now });
  student.foodbackLedger = student.foodbackLedger.slice(0, 500);
  order.status = "Cancelled";
  order.paymentStatus = "FoodBack — refunded";
  order.refundedAt = now;
  order.reviewedBy = req.account.username;
  order.updatedAt = now;
  order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
  order.statusHistory.push({ status: "Cancelled", at: now, by: req.account.username + " (FoodBack rejection)" });
  saveStudents(students);
  saveOrders(orders);
  createNotification({ role: "student", username: order.customerPhone }, "FoodBack order rejected", "Your order was rejected by the admin and your FoodBack credits have been returned.", order.id);
  createNotification({ role: "admin" }, "FoodBack order rejected", order.id + " was rejected and credits were refunded.", order.id);
  return res.json({ ok: true, message: "FoodBack order rejected and credits refunded." });
});


// Ultimate-admin-only vendor KYC records. Document bytes are encrypted before persistence.
const VENDOR_VERIFICATIONS_FILE = path.join(__dirname, "vendor-verifications.json");
function readVendorVerifications() { return readStoredJson(VENDOR_VERIFICATIONS_FILE, []); }
function saveVendorVerifications(records) { saveStoredJson(VENDOR_VERIFICATIONS_FILE, records); }
function vendorDocumentKey() {
  const secret = String(process.env.VENDOR_DOCS_ENCRYPTION_KEY || "").trim();
  if (!secret) throw new Error("VENDOR_DOCS_ENCRYPTION_KEY is not configured.");
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}
function encryptVendorDocument(buffer) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", vendorDocumentKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
}
function decryptVendorDocument(document) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", vendorDocumentKey(), Buffer.from(document.iv, "base64"));
  decipher.setAuthTag(Buffer.from(document.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(document.ciphertext, "base64")), decipher.final()]);
}
function getVendorVerification(restaurantId) {
  return readVendorVerifications().find(item => item.restaurantId === String(restaurantId)) || null;
}
function vendorIsApproved(restaurantId) {
  const record = getVendorVerification(restaurantId);
  return Boolean(record && record.status === "approved" &&
    record.identityStatus === "verified" && record.businessStatus === "verified" &&
    record.settlementStatus === "verified");
}
function publicVendorVerification(record) {
  return {
    restaurantId: record.restaurantId, restaurantName: record.restaurantName,
    status: record.status || "pending", identityStatus: record.identityStatus || "pending",
    businessStatus: record.businessStatus || "pending", settlementStatus: record.settlementStatus || "pending",
    documents: (record.documents || []).map(doc => ({ id: doc.id, type: doc.type, filename: doc.filename, mimeType: doc.mimeType, uploadedAt: doc.uploadedAt, reviewStatus: doc.reviewStatus || "pending", rejectionReason: doc.rejectionReason || "", reviewedAt: doc.reviewedAt || null, reviewedBy: doc.reviewedBy || null, supersededAt: doc.supersededAt || null })),
    reviewer: record.reviewer || null, approvalDate: record.approvalDate || null,
    updatedAt: record.updatedAt || null, notes: record.notes || ""
  };
}

const VENDOR_REQUIRED_DOCUMENTS = [
  { type: "identity", label: "Owner identity document" },
  { type: "business-proof", label: "Business / restaurant ownership proof (CAC certificate may be used)" },
  { type: "settlement-proof", label: "Settlement bank account proof" }
];
function vendorCurrentDocuments(record) {
  return (record?.documents || []).filter(doc => !doc.supersededAt);
}
function vendorMissingDocumentTypes(record) {
  const uploaded = new Set(vendorCurrentDocuments(record).map(doc => doc.type));
  return VENDOR_REQUIRED_DOCUMENTS.filter(item =>
    !uploaded.has(item.type) && !(item.type === "business-proof" && uploaded.has("cac"))
  ).map(item => item.type);
}
app.get("/api/restaurant/vendor-verification", requireRole("restaurant"), (req, res) => {
  const restaurant = restaurants.find(item => item.id === req.account.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant account not found." });
  const record = getVendorVerification(restaurant.id) || {
    restaurantId: restaurant.id, restaurantName: restaurant.name, status: "pending",
    identityStatus: "pending", businessStatus: "pending", settlementStatus: "pending",
    documents: [], notes: ""
  };
  res.setHeader("Cache-Control", "no-store, private");
  return res.json({ vendor: publicVendorVerification(record), requiredDocuments: VENDOR_REQUIRED_DOCUMENTS, missingDocuments: vendorMissingDocumentTypes(record) });
});
app.post("/api/restaurant/vendor-verification/documents", requireRole("restaurant"), (req, res) => {
  const restaurant = restaurants.find(item => item.id === req.account.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant account not found." });
  const existing = getVendorVerification(restaurant.id);
  if (existing?.status === "approved") return res.status(409).json({ error: "Your restaurant is already approved. Contact ChowOnCampus support if your verification documents need to be changed." });
  const type = String(req.body.type || "").trim();
  const filename = String(req.body.filename || "").trim().slice(0, 160);
  const mimeType = String(req.body.mimeType || "").toLowerCase();
  const data = String(req.body.dataBase64 || "");
  const allowed = new Set(["identity", "cac", "business-proof", "settlement-proof", "other"]);
  const mimeAllowed = new Set(["application/pdf", "image/jpeg", "image/png"]);
  if (!allowed.has(type) || !filename || !mimeAllowed.has(mimeType) || !/^[A-Za-z0-9+/]+=*$/.test(data)) return res.status(400).json({ error: "Upload a PDF, JPEG or PNG and choose a valid document category." });
  const buffer = Buffer.from(data, "base64");
  if (!buffer.length || buffer.length > 4 * 1024 * 1024) return res.status(413).json({ error: "Each document must be 4 MB or smaller." });
  try {
    const encrypted = encryptVendorDocument(buffer);
    const records = readVendorVerifications();
    let record = records.find(item => item.restaurantId === restaurant.id);
    if (!record) {
      record = { restaurantId: restaurant.id, restaurantName: restaurant.name, status: "pending", identityStatus: "pending", businessStatus: "pending", settlementStatus: "pending", documents: [], createdAt: new Date().toISOString() };
      records.push(record);
    }
    record.documents = Array.isArray(record.documents) ? record.documents : [];
    const uploadedAt = new Date().toISOString();
    record.documents.filter(doc => doc.type === type && !doc.supersededAt).forEach(doc => { doc.supersededAt = uploadedAt; });
    record.documents.push({ id: crypto.randomUUID(), type, filename: filename.replace(/[\\/]/g, "_"), mimeType, size: buffer.length, encrypted, uploadedAt, uploadedBy: req.account.username, reviewStatus: "pending", rejectionReason: "" });
    if (record.status !== "rejected") record.status = "pending";
    record.approvalDate = null;
    record.updatedAt = new Date().toISOString();
    saveVendorVerifications(records);
    res.setHeader("Cache-Control", "no-store, private");
    return res.status(201).json({ ok: true, vendor: publicVendorVerification(record), missingDocuments: vendorMissingDocumentTypes(record), message: "Your document was encrypted and submitted securely." });
  } catch (error) {
    console.error("Restaurant vendor document upload failed:", error.message);
    return res.status(503).json({ error: error.message.includes("not configured") ? error.message : "Could not securely save the document. Please try again." });
  }
});
app.post("/api/restaurant/vendor-verification/resubmit", requireRole("restaurant"), (req, res) => {
  const restaurant = restaurants.find(item => item.id === req.account.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant account not found." });
  const records = readVendorVerifications();
  const record = records.find(item => item.restaurantId === restaurant.id);
  if (!record) return res.status(400).json({ error: "Upload your required verification documents before submitting for review." });
  const missing = vendorMissingDocumentTypes(record);
  if (missing.length) {
    const labels = VENDOR_REQUIRED_DOCUMENTS.filter(item => missing.includes(item.type)).map(item => item.label);
    return res.status(400).json({ error: "Please upload the missing documents: " + labels.join(", ") + "." });
  }
  if (record.status === "approved") return res.status(409).json({ error: "Your restaurant is already approved." });
  const rejectedDocuments = vendorCurrentDocuments(record).filter(doc => doc.reviewStatus === "rejected");
  if (rejectedDocuments.length) return res.status(400).json({ error: "Replace every rejected document before resubmitting. Rejected documents: " + rejectedDocuments.map(doc => doc.filename).join(", ") + "." });
  record.status = "pending";
  record.identityStatus = "pending";
  record.businessStatus = "pending";
  record.settlementStatus = "pending";
  record.reviewer = null;
  record.approvalDate = null;
  record.submittedAt = new Date().toISOString();
  record.updatedAt = record.submittedAt;
  saveVendorVerifications(records);
  res.setHeader("Cache-Control", "no-store, private");
  return res.json({ ok: true, vendor: publicVendorVerification(record), message: "Your corrected documents have been resubmitted. Your application is now awaiting Ultimate Admin review." });
});

app.get("/api/superadmin/vendor-verifications", requireSuperAdmin, (req, res) => {
  const records = readVendorVerifications();
  const rows = restaurants.map(restaurant => {
    const record = records.find(item => item.restaurantId === restaurant.id) || {
      restaurantId: restaurant.id, restaurantName: restaurant.name, status: "pending",
      identityStatus: "pending", businessStatus: "pending", settlementStatus: "pending", documents: []
    };
    return publicVendorVerification(record);
  });
  res.setHeader("Cache-Control", "no-store");
  res.json({ vendors: rows });
});
app.post("/api/superadmin/vendor-verifications/:restaurantId/documents", requireSuperAdmin, (req, res) => {
  const restaurant = restaurants.find(item => item.id === req.params.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant not found." });
  const type = String(req.body.type || "").trim();
  const filename = String(req.body.filename || "").trim().slice(0, 160);
  const mimeType = String(req.body.mimeType || "").toLowerCase();
  const data = String(req.body.dataBase64 || "");
  const allowed = new Set(["identity", "cac", "business-proof", "settlement-proof", "other"]);
  const mimeAllowed = new Set(["application/pdf", "image/jpeg", "image/png"]);
  if (!allowed.has(type) || !filename || !mimeAllowed.has(mimeType) || !/^[A-Za-z0-9+/]+=*$/.test(data)) {
    return res.status(400).json({ error: "Upload a PDF, JPEG or PNG and choose a valid document category." });
  }
  const buffer = Buffer.from(data, "base64");
  if (!buffer.length || buffer.length > 4 * 1024 * 1024) return res.status(413).json({ error: "Each document must be 4 MB or smaller." });
  try {
    const encrypted = encryptVendorDocument(buffer);
    const records = readVendorVerifications();
    let record = records.find(item => item.restaurantId === restaurant.id);
    if (!record) {
      record = { restaurantId: restaurant.id, restaurantName: restaurant.name, status: "pending", identityStatus: "pending", businessStatus: "pending", settlementStatus: "pending", documents: [], createdAt: new Date().toISOString() };
      records.push(record);
    }
    record.documents = Array.isArray(record.documents) ? record.documents : [];
    const uploadedAt = new Date().toISOString();
    record.documents.filter(doc => doc.type === type && !doc.supersededAt).forEach(doc => { doc.supersededAt = uploadedAt; });
    record.documents.push({ id: crypto.randomUUID(), type, filename: filename.replace(/[\\/]/g, "_"), mimeType, size: buffer.length, encrypted, uploadedAt, reviewStatus: "pending", rejectionReason: "" });
    record.status = "pending"; record.approvalDate = null; record.reviewer = null; record.updatedAt = new Date().toISOString();
    saveVendorVerifications(records);
    res.setHeader("Cache-Control", "no-store");
    return res.status(201).json({ ok: true, vendor: publicVendorVerification(record), message: "Document encrypted and saved." });
  } catch (error) {
    console.error("Vendor document upload failed:", error.message);
    return res.status(503).json({ error: error.message.includes("not configured") ? error.message : "Could not securely save the document." });
  }
});
app.get("/api/superadmin/vendor-verifications/:restaurantId/documents/:documentId", requireSuperAdmin, (req, res) => {
  try {
    const record = getVendorVerification(req.params.restaurantId);
    const doc = record && (record.documents || []).find(item => item.id === req.params.documentId);
    if (!doc) return res.status(404).json({ error: "Document not found." });
    const buffer = decryptVendorDocument(doc.encrypted);
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", doc.mimeType);
    res.setHeader("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(doc.filename));
    return res.send(buffer);
  } catch (error) {
    console.error("Vendor document retrieval failed:", error.message);
    return res.status(503).json({ error: "Could not securely retrieve this document. Check the encryption-key configuration." });
  }
});

app.delete("/api/superadmin/vendor-verifications/:restaurantId/documents/:documentId", requireSuperAdmin, (req, res) => {
  const records = readVendorVerifications();
  const record = records.find(item => item.restaurantId === req.params.restaurantId);
  if (!record) return res.status(404).json({ error: "Vendor verification record not found." });
  const index = (record.documents || []).findIndex(item => item.id === req.params.documentId);
  if (index < 0) return res.status(404).json({ error: "Document not found." });
  const [removed] = record.documents.splice(index, 1);
  record.documentDeletionAudit = Array.isArray(record.documentDeletionAudit) ? record.documentDeletionAudit : [];
  record.documentDeletionAudit.push({ filename: removed.filename, type: removed.type, deletedAt: new Date().toISOString(), deletedBy: req.account.username });
  record.updatedAt = new Date().toISOString();
  if (record.status === "approved") { record.status = "pending"; record.approvalDate = null; record.reviewer = null; }
  saveVendorVerifications(records);
  return res.json({ ok: true, message: "Document deleted. The vendor has returned to pending review." });
});

app.patch("/api/superadmin/vendor-verifications/:restaurantId/documents/:documentId/review", requireSuperAdmin, async (req, res) => {
  const records = readVendorVerifications();
  const record = records.find(item => item.restaurantId === req.params.restaurantId);
  if (!record) return res.status(404).json({ error: "Vendor verification record not found." });
  const document = (record.documents || []).find(item => item.id === req.params.documentId);
  if (!document) return res.status(404).json({ error: "Vendor document not found." });
  if (document.supersededAt) return res.status(409).json({ error: "This document has been replaced. Review the latest uploaded version instead." });
  const reviewStatus = String(req.body.reviewStatus || "").trim();
  if (!["pending", "verified", "rejected"].includes(reviewStatus)) return res.status(400).json({ error: "Choose Pending, Verified or Rejected." });
  const rejectionReason = String(req.body.rejectionReason || "").trim().slice(0, 1000);
  if (reviewStatus === "rejected" && !rejectionReason) return res.status(400).json({ error: "Enter a reason before rejecting a document." });
  document.reviewStatus = reviewStatus;
  document.rejectionReason = reviewStatus === "rejected" ? rejectionReason : "";
  document.reviewedBy = req.account.username;
  document.reviewedAt = new Date().toISOString();
  record.updatedAt = document.reviewedAt;
  if (reviewStatus === "rejected" && record.status === "approved") {
    record.status = "pending";
    record.approvalDate = null;
  }
  saveVendorVerifications(records);
  try {
    await storageWriteQueue;
    let savedRecord = readVendorVerifications().find(item => item.restaurantId === req.params.restaurantId);
    if (storagePool) {
      const persisted = await storagePool.query(
        "SELECT data FROM coc_app_store WHERE store_key = $1",
        ["vendorVerifications"]
      );
      const persistedRecords = persisted.rows[0]?.data;
      if (Array.isArray(persistedRecords)) {
        storageCache.set("vendorVerifications", persistedRecords);
        savedRecord = persistedRecords.find(item => item.restaurantId === req.params.restaurantId);
      }
    }
    const savedDocument = savedRecord && (savedRecord.documents || []).find(item => item.id === req.params.documentId);
    if (!savedDocument || savedDocument.reviewStatus !== reviewStatus) {
      throw new Error("The document review could not be confirmed in persistent storage.");
    }
    res.setHeader("Cache-Control", "no-store, private");
    return res.json({
      ok: true,
      vendor: publicVendorVerification(savedRecord),
      message: reviewStatus === "rejected"
        ? "Document rejected and saved. The restaurant can see the reason and upload a replacement."
        : reviewStatus === "verified"
          ? "Document marked Verified and confirmed as saved."
          : "Document review returned to Pending and was saved."
    });
  } catch (error) {
    console.error("Vendor document review persistence failed:", error.message);
    return res.status(500).json({ error: "The document status could not be confirmed as saved. Please refresh the records and try again." });
  }
});

app.patch("/api/superadmin/vendor-verifications/:restaurantId", requireSuperAdmin, async (req, res) => {
  const restaurant = restaurants.find(item => item.id === req.params.restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant not found." });
  const valid = value => ["pending", "verified", "rejected"].includes(value);
  const identityStatus = String(req.body.identityStatus || "pending");
  const businessStatus = String(req.body.businessStatus || "pending");
  const settlementStatus = String(req.body.settlementStatus || "pending");
  const decision = String(req.body.decision || "pending");
  if (![identityStatus, businessStatus, settlementStatus].every(valid) || !["pending", "approved", "rejected"].includes(decision)) {
    return res.status(400).json({ error: "Choose valid verification statuses." });
  }
  const records = readVendorVerifications();
  let record = records.find(item => item.restaurantId === restaurant.id);
  if (!record) {
    record = { restaurantId: restaurant.id, restaurantName: restaurant.name, documents: [], createdAt: new Date().toISOString() };
    records.push(record);
  }
  if (decision === "approved" && (identityStatus !== "verified" || businessStatus !== "verified" || settlementStatus !== "verified")) {
    return res.status(400).json({ error: "All three verification checks must be verified before approval." });
  }
  if (decision === "approved") {
    const currentDocuments = vendorCurrentDocuments(record);
    const latestByType = new Map(currentDocuments.map(doc => [doc.type, doc]));
    const identityDocument = latestByType.get("identity");
    const businessDocument = latestByType.get("business-proof") || latestByType.get("cac");
    const settlementDocument = latestByType.get("settlement-proof");
    if (!identityDocument) return res.status(400).json({ error: "Upload an owner identity document before approving this vendor." });
    if (!businessDocument) return res.status(400).json({ error: "Upload business ownership proof or a CAC certificate before approving this vendor." });
    if (!settlementDocument) return res.status(400).json({ error: "Upload settlement bank account proof before approving this vendor." });
    const unverified = [identityDocument, businessDocument, settlementDocument].filter(doc => (doc.reviewStatus || "pending") !== "verified");
    if (unverified.length) return res.status(400).json({ error: "Verify each current required document individually before approving the restaurant: " + unverified.map(doc => doc.filename).join(", ") + "." });
  }
  record.identityStatus = identityStatus; record.businessStatus = businessStatus; record.settlementStatus = settlementStatus;
  record.status = decision; record.notes = String(req.body.notes || "").trim().slice(0, 1000);
  record.reviewer = req.account.username; record.updatedAt = new Date().toISOString();
  record.approvalDate = decision === "approved" ? record.updatedAt : null;
  saveVendorVerifications(records);
  try {
    // Confirm the queued database write before telling the reviewer it succeeded.
    await storageWriteQueue;
    if (storagePool) {
      const persisted = await storagePool.query(
        "SELECT data FROM coc_app_store WHERE store_key = $1",
        ["vendorVerifications"]
      );
      const savedRecords = Array.isArray(persisted.rows[0]?.data) ? persisted.rows[0].data : [];
      const savedRecord = savedRecords.find(item => item.restaurantId === restaurant.id);
      if (!savedRecord || savedRecord.status !== decision ||
          savedRecord.identityStatus !== identityStatus ||
          savedRecord.businessStatus !== businessStatus ||
          savedRecord.settlementStatus !== settlementStatus) {
        throw new Error("Persisted vendor decision did not match the submitted values.");
      }
    } else {
      const savedRecord = readVendorVerifications().find(item => item.restaurantId === restaurant.id);
      if (!savedRecord || savedRecord.status !== decision ||
          savedRecord.identityStatus !== identityStatus ||
          savedRecord.businessStatus !== businessStatus ||
          savedRecord.settlementStatus !== settlementStatus) {
        throw new Error("Saved vendor decision could not be confirmed.");
      }
    }
  } catch (error) {
    console.error("Vendor verification persistence confirmation failed:", error.message);
    return res.status(500).json({ error: "The decision could not be confirmed as saved. Refresh the records and try again." });
  }
  res.setHeader("Cache-Control", "no-store");
  return res.json({ ok: true, vendor: publicVendorVerification(record), message: decision === "approved" ? "Vendor approval saved and confirmed. Restaurant ordering is now enabled." : decision === "rejected" ? "Vendor rejection saved and confirmed." : "Verification decision saved and confirmed." });
});

// Admin-only restaurant creation. New partner passwords are hashed before storage.
app.get("/api/admin/restaurants", requireRole("admin"), (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.json({
    restaurants: restaurants.map(restaurant => ({
      id: restaurant.id,
      name: restaurant.name,
      description: restaurant.description,
      username: accounts.find(a => a.role === "restaurant" && a.restaurantId === restaurant.id)?.username || "",
      itemCount: restaurant.items.length,
      suspended: Boolean(restaurant.suspended),
      suspensionReason: restaurant.suspensionReason || "",
      location: restaurant.location || ""
    }))
  });
});

// Admin-only restaurant deletion. Completed order history is preserved.
// Admin-only location overview. Student pins are their latest saved delivery points;
 // agent GPS is shown only while the agent is online; restaurant pins are pickup locations.
app.get("/api/admin/locations", requireRole("admin"), (req, res) => {
  try {
    const inNigeria = (latitude, longitude) =>
      Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude)) &&
      Number(latitude) >= 4 && Number(latitude) <= 14 &&
      Number(longitude) >= 2 && Number(longitude) <= 15;
    const orders = readOrders().slice().sort((a, b) =>
      new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
    const students = readStudents().map(student => {
      const latestOrder = orders.find(order => order.customerPhone === student.phone &&
        Number.isFinite(Number(order.deliveryLocation?.latitude)) &&
        Number.isFinite(Number(order.deliveryLocation?.longitude)) &&
        order.deliveryLocation?.latitude !== null && order.deliveryLocation?.longitude !== null);
      const pin = latestOrder ? latestOrder.deliveryLocation : null;
      return {
        id: student.id,
        name: student.name,
        username: student.username || student.phone,
        latitude: pin && inNigeria(pin.latitude, pin.longitude) ? Number(pin.latitude) : null,
        longitude: pin && inNigeria(pin.latitude, pin.longitude) ? Number(pin.longitude) : null,
        locationLabel: pin ? (latestOrder.hostel || pin.hostel || "Saved delivery point") : "",
        updatedAt: pin ? (latestOrder.updatedAt || latestOrder.createdAt || null) : null,
        locationType: "latest-delivery-pin"
      };
    });
    const agentRows = readAgentRecords().map(agent => ({
      id: agent.id,
      name: agent.name,
      username: agent.username,
      online: Boolean(agent.online),
      latitude: agent.online && inNigeria(agent.latitude, agent.longitude) ? Number(agent.latitude) : null,
      longitude: agent.online && inNigeria(agent.latitude, agent.longitude) ? Number(agent.longitude) : null,
      updatedAt: agent.online ? (agent.locationUpdatedAt || null) : null,
      locationType: "agent-gps"
    }));
    const restaurantRows = restaurants.map(restaurant => ({
      id: restaurant.id,
      name: restaurant.name,
      locationLabel: restaurant.location || "",
      latitude: inNigeria(restaurant.latitude, restaurant.longitude) ? Number(restaurant.latitude) : null,
      longitude: inNigeria(restaurant.latitude, restaurant.longitude) ? Number(restaurant.longitude) : null,
      updatedAt: restaurantLocationCoordinates[restaurant.id]?.updatedAt || null,
      locationType: "restaurant-pickup"
    }));
    res.json({ students, agents: agentRows, restaurants: restaurantRows });
  } catch (error) {
    console.error("Could not load admin location overview:", error.message);
    res.status(500).json({ error: "Could not load location data. Please refresh and try again." });
  }
});


// Ultimate Admin can suspend or reinstate a restaurant or delivery-agent account.
// A reason is mandatory; active deliveries must be resolved before suspension.
app.patch("/api/superadmin/operations-suspensions/:role/:id", requireRole("admin"), (req, res) => {
  if (!req.account.isSuperAdmin) return res.status(403).json({ error: "Ultimate Admin access is required." });
  const role = String(req.params.role || "");
  const suspended = req.body.suspended;
  const reason = String(req.body.reason || "").trim().slice(0, 1000);
  if (!["restaurant", "agent"].includes(role)) return res.status(400).json({ error: "Choose a restaurant or delivery agent." });
  if (typeof suspended !== "boolean") return res.status(400).json({ error: "Choose suspend or reinstate." });
  if (suspended && reason.length < 5) return res.status(400).json({ error: "Enter a clear reason of at least 5 characters." });
  try {
    let entity, entityId, entityName;
    if (role === "restaurant") {
      entity = restaurants.find(item => item.id === req.params.id);
      if (!entity) return res.status(404).json({ error: "Restaurant not found." });
      const activeOrders = readOrders().filter(order => order.restaurantId === entity.id && !["Completed", "Cancelled"].includes(order.status));
      if (suspended && activeOrders.length) return res.status(409).json({ error: "Resolve, cancel or reassign the restaurant's active orders before suspension.", activeOrders: activeOrders.length });
    } else {
      const records = readAgentRecords();
      entity = records.find(item => item.id === req.params.id);
      if (!entity) return res.status(404).json({ error: "Delivery agent not found." });
      const activeOrders = readOrders().filter(order => order.assignedAgentId === entity.id && !["Completed", "Cancelled"].includes(order.status));
      if (suspended && activeOrders.length) return res.status(409).json({ error: "Reassign or complete the agent's active delivery before suspension.", activeOrders: activeOrders.length });
    }
    entity.suspended = suspended;
    entity.suspensionReason = suspended ? reason : "";
    entity.suspendedAt = suspended ? new Date().toISOString() : null;
    entity.suspendedBy = suspended ? req.account.username : null;
    if (role === "agent" && suspended) {
      entity.online = false;
      entity.latitude = null;
      entity.longitude = null;
      entity.locationUpdatedAt = null;
      saveAgentRecords(readAgentRecords().map(item => item.id === entity.id ? entity : item));
      agents = readAgentRecords().map(item => ({ id: item.id, name: item.name, username: item.username, online: Boolean(item.online), suspended: Boolean(item.suspended), activeOrderId: item.activeOrderId || null, createdAt: item.createdAt || null }));
    } else if (role === "restaurant") {
      const saved = readStoredJson(path.join(__dirname, "restaurant-suspensions.json"), {});
      if (suspended) saved[entity.id] = { suspended: true, suspensionReason: reason, suspendedAt: entity.suspendedAt, suspendedBy: entity.suspendedBy };
      else delete saved[entity.id];
      saveStoredJson(path.join(__dirname, "restaurant-suspensions.json"), saved);
    } else {
      saveAgentRecords(readAgentRecords().map(item => item.id === entity.id ? entity : item));
    }
    for (const [token, session] of sessions.entries()) {
      if ((role === "restaurant" && session.role === "restaurant" && session.restaurantId === entity.id) ||
          (role === "agent" && session.role === "agent" && session.agentId === entity.id)) sessions.delete(token);
    }
    entityId = entity.id; entityName = entity.name;
    recordOperationsEvent({ type: suspended ? role + "_suspended" : role + "_reinstated", entityType: role, entityId, entityName, actorRole: req.account.role, actorId: req.account.username, details: suspended ? entityName + " suspended. Reason: " + reason : entityName + " reinstated." });
    res.json({ ok: true, role, id: entityId, suspended, reason: entity.suspensionReason, message: suspended ? entityName + " has been suspended and signed out." : entityName + " has been reinstated." });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not update suspension." });
  }
});

app.delete("/api/admin/restaurants/:id", requireRole("admin"), (req, res) => {
  const restaurantId = String(req.params.id || "");
  const restaurant = restaurants.find(item => item.id === restaurantId);
  if (!restaurant) return res.status(404).json({ error: "Restaurant not found." });

  const activeOrders = readOrders().filter(order =>
    order.restaurantId === restaurantId && !["Completed", "Cancelled"].includes(order.status)
  );
  if (activeOrders.length) {
    return res.status(409).json({
      error: "This restaurant has active orders. Complete or cancel them before deleting the restaurant.",
      activeOrders: activeOrders.length
    });
  }

  try {
    const records = readAddedRestaurants().filter(record =>
      !record.restaurant || record.restaurant.id !== restaurantId
    );
    records.push({ deletedRestaurantId: restaurantId, deletedAt: new Date().toISOString() });
    saveAddedRestaurants(records);

    restaurants = restaurants.filter(item => item.id !== restaurantId);
    accounts = accounts.filter(account => !(account.role === "restaurant" && account.restaurantId === restaurantId));
    delete menuOverrides[restaurantId];
    saveMenuOverrides(menuOverrides);

    res.json({ ok: true, message: restaurant.name + " was deleted. Previous order records have been preserved." });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not delete restaurant." });
  }
});

app.post("/api/admin/restaurants", requireRole("admin"), (req, res) => {
  const name = String(req.body.name || "").trim();
  const description = String(req.body.description || "").trim();
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const location = String(req.body.location || "").trim();
  const firstItemName = String(req.body.firstItemName || "").trim();
  const firstItemPrice = Number(req.body.firstItemPrice);

  if (name.length < 2 || name.length > 100) return res.status(400).json({ error: "Restaurant name must be 2–100 characters." });
  if (description.length > 240) return res.status(400).json({ error: "Description must be 240 characters or fewer." });
  if (location.length > 180) return res.status(400).json({ error: "Restaurant location must be 180 characters or fewer." });
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({ error: "Username must be 3–30 characters: letters, numbers, dots, underscores or hyphens." });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: "Restaurant password must be 10–128 characters." });
  if (accounts.some(account => account.username === username)) return res.status(409).json({ error: "That username is already in use." });
  if (firstItemName.length < 2 || firstItemName.length > 80) return res.status(400).json({ error: "Add the first menu item's name (2–80 characters)." });
  if (!Number.isFinite(firstItemPrice) || firstItemPrice < 1 || firstItemPrice > 1000000) return res.status(400).json({ error: "Enter a valid first menu item price." });

  try {
    const id = "R" + crypto.randomBytes(4).toString("hex").toUpperCase();
    const itemId = id.toLowerCase() + "1";
    const restaurant = {
      id,
      name,
      description: description || "Fresh meals for campus students.",
      location,
      items: [{ id: itemId, name: firstItemName, price: Math.round(firstItemPrice), category: "Meals", emoji: "🍽️" }]
    };
    const passwordData = hashPassword(password);
    const record = { restaurant, username, passwordSalt: passwordData.salt, passwordHash: passwordData.hash };
    const records = readAddedRestaurants();
    records.push(record);
    saveAddedRestaurants(records);
    restaurants.push(restaurant);
    accounts.push({ username, role: "restaurant", restaurantId: id, name, passwordSalt: passwordData.salt, passwordHash: passwordData.hash });
    res.status(201).json({
      restaurant: { id, name, description: restaurant.description, location: restaurant.location, username, itemCount: restaurant.items.length },
      message: "Restaurant created. Save the login details securely and share the password with the partner."
    });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not create restaurant." });
  }
});

// Ultimate admin can manage additional admin accounts and revoke existing non-superadmin admins.
function requireSuperAdmin(req, res, next) {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: "Please log in first." });
  if (session.role !== "admin" || !session.isSuperAdmin) return res.status(403).json({ error: "Only the ultimate admin can manage admin accounts." });
  req.account = session;
  next();
}

app.get("/api/superadmin/global-operations", requireSuperAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  const state = readGlobalOperations();
  const activeDeliveries = readOrders().filter(order =>
    order.status === "Out for delivery" ||
    (order.status === "Ready for pickup" && order.assignmentAcceptedAt && order.assignedAgentId)
  ).length;
  const acceptedRestaurantOrders = readOrders().filter(order =>
    ["Confirmed", "Preparing", "Ready for pickup"].includes(order.status)
  ).length;
  res.json({ ...state, activeDeliveries, acceptedRestaurantOrders });
});

app.post("/api/superadmin/global-operations/warn", requireSuperAdmin, (req, res) => {
  const current = readGlobalOperations();
  if (current.offline) return res.status(409).json({ error: "Global offline mode is already active. Restore the platform before sending a shutdown warning." });
  const now = new Date().toISOString();
  const title = "Global shutdown warning — 3 minutes";
  const message = "ChowOnCampus will go offline in approximately 3 minutes. Please stop accepting new work, update customers where necessary, and safely wrap up current operations. This is a warning only; the Ultimate Admin will activate global offline mode separately.";
  let notified = { restaurants: 0, agents: 0, businesses: 0 };
  for (const restaurant of restaurants) {
    if (!restaurant?.id) continue;
    createNotification({ role: "restaurant", restaurantId: restaurant.id }, title, message);
    notified.restaurants++;
  }
  for (const agent of readAgentRecords()) {
    if (!agent?.id) continue;
    createNotification({ role: "agent", agentId: agent.id }, title, message);
    notified.agents++;
  }
  for (const business of readOtherBusinesses()) {
    if (!business?.id) continue;
    createNotification({ role: "business", businessId: business.id }, title, message);
    notified.businesses++;
  }
  recordOperationsEvent({
    type: "platform_global_shutdown_warning",
    entityType: "platform",
    entityId: "global",
    entityName: "ChowOnCampus",
    actorRole: "ultimate-admin",
    actorId: req.account.username,
    details: "Sent a 3-minute global shutdown warning to " + notified.restaurants + " restaurants, " + notified.agents + " delivery agents and " + notified.businesses + " other businesses."
  });
  res.json({ ok: true, notified, message: "3-minute shutdown warning sent to all restaurants, delivery agents and other businesses. The platform has not been shut down." });
});

app.patch("/api/superadmin/global-operations", requireSuperAdmin, (req, res) => {
  if (typeof req.body.offline !== "boolean") return res.status(400).json({ error: "Choose Go Offline or Go Online." });
  const current = readGlobalOperations();
  const offline = req.body.offline;
  if (current.offline === offline) return res.json({ ok: true, ...current, message: offline ? "Global offline mode is already active." : "Platform operations are already enabled." });
  const now = new Date().toISOString();
  try {
    if (offline) {
      // Force every restaurant and agent offline. Preserve accepted orders and an agent's
      // activeOrderId so existing fulfilment can continue, but withdraw unaccepted offers.
      const restaurantRecords = readRestaurantOperations();
      for (const restaurant of restaurants) {
        const record = { ...(restaurantRecords[restaurant.id] || {}) };
        record.online = false;
        record.ordersPaused = false;
        record.pauseReason = "";
        record.updatedAt = now;
        restaurantRecords[restaurant.id] = record;
      }
      saveRestaurantOperations(restaurantRecords);

      const agentRecords = readAgentRecords();
      const orders = readOrders();
      for (const order of orders) {
        if (order.status !== "Ready for pickup" || !order.assignedAgentId || order.assignmentAcceptedAt) continue;
        const agentId = String(order.assignedAgentId);
        const agent = agentRecords.find(item => String(item.id) === agentId);
        if (agent && agent.activeOrderId === order.id) {
          agent.activeOrderId = null;
        }
        order.assignedAgentId = null;
        order.assignmentExpiresAt = null;
        order.updatedAt = now;
        order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
        order.statusHistory.push({ status: "Pickup offer withdrawn — global offline", at: now, by: "ultimate-admin" });
        if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, "Delivery paused", "The platform has temporarily paused new delivery assignments. Your accepted order remains recorded.", order.id);
        else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, "Delivery paused", "The platform has temporarily paused new delivery assignments. Your accepted order remains recorded.", order.id);
        createNotification({ role: "student", username: order.customerPhone }, "Delivery temporarily paused", "ChowOnCampus has temporarily paused new delivery assignments. Orders already being delivered may still be completed.", order.id);
      }
      for (const agent of agentRecords) {
        agent.online = false;
        agent.availabilityUpdatedAt = now;
        // Keep the active assignment reference for agents already fulfilling an order.
        if (!agent.activeOrderId) {
          agent.latitude = null;
          agent.longitude = null;
          agent.locationUpdatedAt = null;
        }
      }
      saveAgentRecords(agentRecords);
      agents = agentRecords.map(record => ({
        id: record.id, name: record.name, username: record.username,
        online: false, activeOrderId: record.activeOrderId || null, createdAt: record.createdAt || null
      }));
      saveOrders(orders);
    }

    const next = { offline, updatedAt: now, updatedBy: req.account.username };
    saveGlobalOperations(next);
    recordOperationsEvent({
      type: offline ? "platform_global_offline" : "platform_global_online",
      entityType: "platform",
      entityId: "global",
      entityName: "ChowOnCampus",
      actorRole: "ultimate-admin",
      actorId: req.account.username,
      details: offline
        ? "Ultimate Admin activated global offline mode. New orders and delivery assignments are paused; accepted restaurant orders and active deliveries may finish."
        : "Ultimate Admin restored platform operations. Restaurants and agents must individually choose to go online."
    });
    const activeDeliveries = readOrders().filter(order =>
      order.status === "Out for delivery" ||
      (order.status === "Ready for pickup" && order.assignmentAcceptedAt && order.assignedAgentId)
    ).length;
    const acceptedRestaurantOrders = readOrders().filter(order =>
      ["Confirmed", "Preparing", "Ready for pickup"].includes(order.status)
    ).length;
    return res.json({
      ok: true, ...next, activeDeliveries, acceptedRestaurantOrders,
      message: offline
        ? "Global offline mode is active. Restaurants and agents are offline; accepted restaurant orders and deliveries already underway can finish. New orders and new delivery assignments are blocked."
        : "Platform operations are restored. Restaurants and agents remain offline until each chooses to go online."
    });
  } catch (error) {
    console.error("Could not change global operations mode:", error.message);
    return res.status(500).json({ error: "Could not update global operations mode. Please retry." });
  }
});

function maskBankAccount(value) {
  const digits = String(value || "").replace(/\D/g, "");
  return digits ? "••••" + digits.slice(-4) : "Not available";
}
function constantTimeTextMatch(actual, expected) {
  const a = Buffer.from(String(actual || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}
function verifyUltimateAdminPassword(username, password) {
  const account = accounts.find(item => item.role === "admin" && item.isSuperAdmin && item.username === username);
  if (!account) return false;
  const overrides = readAccountPasswords();
  const override = overrides["admin:" + username];
  if (override?.passwordSalt && override?.passwordHash) return passwordMatches(password, override);
  return account.passwordHash ? passwordMatches(password, account) : constantTimeTextMatch(password, account.password);
}

// Ultimate Admin daily reporting. All date filters use Nigeria time (UTC+01:00).
const RESTAURANT_SETTLEMENTS_FILE = path.join(__dirname, "restaurant-settlements.json");
function readRestaurantSettlements() {
  return readStoredJson(RESTAURANT_SETTLEMENTS_FILE, []);
}
function saveRestaurantSettlements(records) {
  saveStoredJson(RESTAURANT_SETTLEMENTS_FILE, records);
}
const MERCHANT_FEE_PAYMENTS_FILE = path.join(__dirname, "merchant-fee-payments.json");
const MERCHANT_FEE_LEDGER_GENESIS = "0".repeat(64);
function readMerchantFeePayments() { return readStoredJson(MERCHANT_FEE_PAYMENTS_FILE, []); }
function saveMerchantFeePayments(records) { saveStoredJson(MERCHANT_FEE_PAYMENTS_FILE, records); }
const MERCHANT_FEE_LEDGER_META_FILE = path.join(__dirname, "merchant-fee-ledger-meta.json");
function readMerchantFeeLedgerMeta() { return readStoredJson(MERCHANT_FEE_LEDGER_META_FILE, { headHash: MERCHANT_FEE_LEDGER_GENESIS, recordCount: 0 }); }
function saveMerchantFeeLedgerMeta(meta) { saveStoredJson(MERCHANT_FEE_LEDGER_META_FILE, meta); }
function merchantFeeRecordHash(record) {
  const payload = {
    id: record.id, merchantType: record.merchantType, merchantId: record.merchantId,
    merchantName: record.merchantName, paymentDate: record.paymentDate, amount: record.amount,
    reference: record.reference, note: record.note, createdAt: record.createdAt,
    recordedBy: record.recordedBy, status: record.status, previousHash: record.previousHash
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}
function verifyMerchantFeeLedger(records, meta = readMerchantFeeLedgerMeta()) {
  const currentHead = records[0]?.recordHash || MERCHANT_FEE_LEDGER_GENESIS;
  if (Number(meta?.recordCount) !== records.length || meta?.headHash !== currentHead) {
    return { valid: false, checkedRecords: records.length, failedRecordId: records[0]?.id || null };
  }
  let previousHash = MERCHANT_FEE_LEDGER_GENESIS;
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    if (!record || record.previousHash !== previousHash || record.recordHash !== merchantFeeRecordHash(record)) {
      return { valid: false, checkedRecords: records.length, failedRecordId: record?.id || null };
    }
    previousHash = record.recordHash;
  }
  return { valid: true, checkedRecords: records.length, failedRecordId: null };
}
function nigeriaDayRange(value) {
  const day = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const start = new Date(day + "T00:00:00+01:00");
  if (Number.isNaN(start.getTime()) || new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit" }).format(start) !== day) return null;
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { day, start, end };
}
function inReportDay(value, range) {
  if (!value) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date >= range.start && date < range.end;
}
function reportMoney(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : 0;
}
app.get("/api/superadmin/orders/:id/bank-transfer/receipt", requireSuperAdmin, (req, res) => {
  const order = readOrders().find(item => String(item.id) === String(req.params.id));
  if (!order || order.paymentMethod !== "bank_transfer" || !order.paymentReceiptEncrypted) return res.status(404).json({ error: "Bank transfer receipt not found." });
  try {
    const buffer = decryptVendorDocument(order.paymentReceiptEncrypted);
    const mimeType = ["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(order.paymentReceiptMimeType) ? order.paymentReceiptMimeType : "application/octet-stream";
    const filename = String(order.paymentReceiptFileName || "transfer-receipt").replace(/[\\r\\n"]/g, "_").slice(0, 120);
    res.set("Cache-Control", "no-store, private");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Content-Type", mimeType);
    res.set("Content-Disposition", (req.query.download === "1" ? "attachment" : "inline") + "; filename=\"" + filename + "\"");
    return res.send(buffer);
  } catch (error) {
    console.error("Ultimate Admin receipt retrieval failed:", error.message);
    return res.status(503).json({ error: "The receipt could not be decrypted. Check the vendor document encryption setting." });
  }
});

app.get("/api/superadmin/daily-report", requireSuperAdmin, (req, res) => {
  try {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const range = nigeriaDayRange(req.query.date || today);
    if (!range) return res.status(400).json({ error: "Choose a valid report date in YYYY-MM-DD format." });
    const orders = readOrders();
    const students = readStudents();
    const agentRecords = readAgentRecords();
    const restaurantsList = restaurants;
    const businessesList = readOtherBusinesses().filter(item => item.status === "approved");
    const settlements = readRestaurantSettlements().filter(item => item.status === "confirmed" && item.settlementDate === range.day);
    const merchantFeePayments = readMerchantFeePayments();
    const isPaid = order => isVerifiedOrderPayment(order);
    const feesForOrder = order => reportMoney(order.deliveryFee) + reportMoney(order.paymentFee);
    const dayOrders = orders.filter(order => inReportDay(order.createdAt, range));
    const reportDeliveryType = order => {
      const value = String(order.deliveryType || order.deliveryLocation?.type || "").toLowerCase();
      return value === "room" ? "Room" : value === "gate" ? "Gate" : "Not recorded";
    };
    const deliveryOrders = dayOrders.map(order => {
      const assignedAgent = agentRecords.find(agent => String(agent.id) === String(order.assignedAgentId || ""));
      return {
        orderId: order.orderNumber || order.id,
        student: order.customerName || "Student",
        merchant: order.businessName || order.restaurantName || "Merchant",
        deliveryType: reportDeliveryType(order),
        status: order.status || "Unknown",
        agent: assignedAgent?.name || "Not assigned",
        amount: reportMoney(order.total),
        createdAt: order.createdAt || null
      };
    }).sort((a,b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    const deliverySummary = {
      gate: deliveryOrders.filter(order => order.deliveryType === "Gate").length,
      room: deliveryOrders.filter(order => order.deliveryType === "Room").length,
      notRecorded: deliveryOrders.filter(order => order.deliveryType === "Not recorded").length
    };
    const statusEventAt = (order, status) => {
      const history = Array.isArray(order.statusHistory) ? order.statusHistory : [];
      const event = [...history].reverse().find(item => item.status === status);
      return event?.at || (status === "Completed" ? order.completedAt || order.deliveredAt : order.cancelledAt) || order.updatedAt || order.createdAt;
    };
    const completedOrders = orders.filter(order => order.status === "Completed" && isVerifiedOrderPayment(order) && inReportDay(statusEventAt(order, "Completed"), range));
    const cancelledOrders = orders.filter(order => order.status === "Cancelled" && inReportDay(statusEventAt(order, "Cancelled"), range));
    const failedOrders = dayOrders.filter(order => /failed|declined|rejected/i.test(String(order.paymentStatus || "")) || order.status === "Failed");
    const pendingOrders = dayOrders.filter(order => !["Completed", "Cancelled", "Failed"].includes(order.status));
    const paidOrders = orders.filter(order => isPaid(order) && inReportDay(order.paidAt || order.createdAt, range));
        const foodbackOrders = paidOrders.filter(order => order.paymentStatus === "Paid — FoodBack approved");
    const sum = (items, selector) => items.reduce((total, item) => total + reportMoney(selector(item)), 0);
    const restaurantRows = restaurantsList.map(restaurant => {
      const own = dayOrders.filter(order => String(order.restaurantId) === String(restaurant.id));
      const successful = completedOrders.filter(order => String(order.restaurantId) === String(restaurant.id));
      const reviews = orders.filter(order => String(order.restaurantId) === String(restaurant.id) && order.rating && inReportDay(order.rating.ratedAt, range));
      const scores = reviews.map(order => Number(order.rating.restaurantRating)).filter(score => Number.isFinite(score) && score >= 1 && score <= 5);
      const bankCredits = settlements.filter(item => String(item.restaurantId) === String(restaurant.id));
      const paidToday = paidOrders.filter(order => order.merchantType !== "business" && String(order.restaurantId) === String(restaurant.id));
      const paidThroughDate = orders.filter(order => order.merchantType !== "business" && String(order.restaurantId) === String(restaurant.id) && isPaid(order) && Date.parse(order.paidAt || order.createdAt || "") < range.end.getTime());
      const feePaymentsToday = merchantFeePayments.filter(item => item.merchantType === "restaurant" && String(item.merchantId) === String(restaurant.id) && item.paymentDate === range.day);
      const feePaymentsThroughDate = merchantFeePayments.filter(item => item.merchantType === "restaurant" && String(item.merchantId) === String(restaurant.id) && String(item.paymentDate || "") <= range.day);
      return {
        id: restaurant.id, name: restaurant.name, orders: own.length, completedOrders: successful.length,
        cancelledOrders: cancelledOrders.filter(order => String(order.restaurantId) === String(restaurant.id)).length,
        foodSales: sum(successful, order => order.subtotal),
        platformFeesDueToday: sum(paidToday, feesForOrder),
        platformFeesCollectedToday: sum(feePaymentsToday, item => item.amount),
        platformFeesOutstanding: Math.max(0, sum(paidThroughDate, feesForOrder) - sum(feePaymentsThroughDate, item => item.amount)),
        averageRating: scores.length ? Math.round(scores.reduce((a,b) => a+b, 0) / scores.length * 10) / 10 : null,
        ratingCount: scores.length,
        unavailableFood: (restaurant.items || []).filter(item => item.available === false || item.isAvailable === false || item.soldOut === true).map(item => item.name),
        bankSettlements: bankCredits.map(item => ({ amount: item.amount, reference: item.bankReference, creditedAt: item.creditedAt, enteredAt: item.createdAt })),
        actualBankAmountCredited: sum(bankCredits, item => item.amount)
      };
    }).sort((a,b) => b.orders - a.orders);
    const businessRows = businessesList.map(business => {
      const own = dayOrders.filter(order => order.merchantType === "business" && String(order.businessId) === String(business.id));
      const paidToday = paidOrders.filter(order => order.merchantType === "business" && String(order.businessId) === String(business.id));
      const paidThroughDate = orders.filter(order => order.merchantType === "business" && String(order.businessId) === String(business.id) && isPaid(order) && Date.parse(order.paidAt || order.createdAt || "") < range.end.getTime());
      const feePaymentsToday = merchantFeePayments.filter(item => item.merchantType === "business" && String(item.merchantId) === String(business.id) && item.paymentDate === range.day);
      const feePaymentsThroughDate = merchantFeePayments.filter(item => item.merchantType === "business" && String(item.merchantId) === String(business.id) && String(item.paymentDate || "") <= range.day);
      return { id: business.id, name: business.name, orders: own.length,
        cancelledOrders: cancelledOrders.filter(order => order.merchantType === "business" && String(order.businessId) === String(business.id)).length,
        platformFeesDueToday: sum(paidToday, feesForOrder),
        platformFeesCollectedToday: sum(feePaymentsToday, item => item.amount),
        platformFeesOutstanding: Math.max(0, sum(paidThroughDate, feesForOrder) - sum(feePaymentsThroughDate, item => item.amount)) };
    }).sort((a,b) => b.orders - a.orders);
    const agentPayouts = readAgentPayments().filter(payment => inReportDay(payment.paidAt, range));
    const agentRows = agentRecords.map(agent => {
      const deliveries = completedOrders.filter(order => String(order.assignedAgentId || "") === String(agent.id));
      const earned = sum(deliveries.filter(order => order.agentEarningsRecorded), order => order.agentEarnings ?? AGENT_EARNING_PER_DELIVERY);
      const paid = sum(agentPayouts.filter(payment => String(payment.agentId) === String(agent.id)), payment => payment.amount);
      const ratings = deliveries.map(order => Number(order.rating?.agentRating)).filter(score => Number.isFinite(score) && score >= 1 && score <= 5);
      return { id: agent.id, name: agent.name, completedDeliveries: deliveries.length, earningsRecorded: earned,
        paidToday: paid, outstanding: Math.max(0, earned - paid),
        averageRating: ratings.length ? Math.round(ratings.reduce((a,b) => a+b, 0) / ratings.length * 10) / 10 : null,
        ratingCount: ratings.length };
    }).sort((a,b) => b.completedDeliveries - a.completedDeliveries);
    const newStudents = students.filter(student => inReportDay(student.createdAt, range));
    const activeStudentIds = new Set(dayOrders.filter(order => order.customerPhone).map(order => String(order.customerPhone)));
    const feedback = readFeedbackConversations();
    const orderRatings = orders.filter(order => order.rating && inReportDay(order.rating.ratedAt, range)).map(order => ({
      orderId: order.id, student: order.customerName || order.rating.studentName || "Student",
      restaurant: order.restaurantName, restaurantRating: Number(order.rating.restaurantRating) || null,
      agentRating: Number(order.rating.agentRating) || null,
      foodRatings: (order.rating.foodRatings || []).map(item => ({ item: item.itemName, rating: Number(item.rating) })),
      ratedAt: order.rating.ratedAt
    }));
    const studentRemarks = [];
    for (const order of orders) {
      if (!order.rating || !inReportDay(order.rating.ratedAt, range)) continue;
      if (order.rating.restaurantComment) studentRemarks.push({ source: "Restaurant review", student: order.customerName || order.rating.studentName || "Student", restaurant: order.restaurantName, orderId: order.id, remark: order.rating.restaurantComment, at: order.rating.ratedAt });
      if (order.rating.agentComment) studentRemarks.push({ source: "Delivery review", student: order.customerName || order.rating.studentName || "Student", restaurant: order.restaurantName, orderId: order.id, remark: order.rating.agentComment, at: order.rating.ratedAt });
    }
    for (const thread of feedback) for (const message of thread.messages || []) {
      if (message.senderRole === "student" && inReportDay(message.createdAt, range)) studentRemarks.push({
        source: thread.category || "Student feedback", student: thread.studentName || "Student",
        orderId: thread.orderId || null, remark: message.body, at: message.createdAt
      });
    }
    const events = readOperationsEvents().filter(event => inReportDay(event.createdAt || event.at, range));
    const cases = readOperationsCases().filter(item => inReportDay(item.createdAt || item.updatedAt, range));
    const foodbackLedger = students.flatMap(student => (student.foodbackLedger || [])
      .filter(entry => inReportDay(entry.createdAt, range))
      .map(entry => ({ student: student.name, type: entry.type, kind: entry.kind, amount: entry.amount, orderId: entry.orderId || null, description: entry.description || "" })));
    const outstandingFoodback = sum(students, student => student.foodbackBalance);
    const complaints = cases.filter(item => /complaint|dispute|refund/i.test(String(item.type || item.category || item.title || "")));
    const refundedOrders = orders.filter(order => order.refundedAt && inReportDay(order.refundedAt, range));
    const refundAdjustmentCases = cases.filter(item => /refund|adjustment/i.test(String(item.type || item.category || item.title || "")));
    const refundedOrderIds = new Set(refundedOrders.map(order => String(order.id)));
    const unlinkedRefundAdjustmentCases = refundAdjustmentCases.filter(item => !item.orderId || !refundedOrderIds.has(String(item.orderId)));
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.json({
      date: range.day, timezone: "Africa/Lagos",
      generatedAt: new Date().toISOString(),
      orders: {
        total: dayOrders.length,
        successful: completedOrders.length,
        paidAndDelivered: completedOrders.length,
        cancelled: cancelledOrders.length,
        paidButCancelled: cancelledOrders.filter(isPaid).length,
        failed: failedOrders.length,
        pending: pendingOrders.length,
        pendingPayment: dayOrders.filter(order => !isPaid(order) && !["Cancelled", "Failed"].includes(order.status)).length,
        rejectedPayment: dayOrders.filter(order => /rejected|declined/i.test(String(order.paymentStatus || ""))).length,
        bankTransferRejectedNoCredit: dayOrders.filter(order => order.paymentMethod === "bank_transfer" && /rejected.*no bank credit/i.test(String(order.paymentStatus || ""))).length,
        successfulFoodSales: sum(completedOrders, order => order.subtotal)
      },
      deliverySummary,
      deliveryOrders,
      payments: {
        foodbackCount: foodbackOrders.length, foodbackValue: sum(foodbackOrders, order => order.total),
        bankTransferCount: paidOrders.filter(order => order.paymentStatus === "Paid — bank transfer verified").length,
        bankTransferValue: sum(paidOrders.filter(order => order.paymentStatus === "Paid — bank transfer verified"), order => order.total),
        bankTransferPendingCount: dayOrders.filter(order => order.paymentMethod === "bank_transfer" && /awaiting|investigation/i.test(String(order.paymentStatus || ""))).length,
        bankTransferRejectedCount: dayOrders.filter(order => order.paymentMethod === "bank_transfer" && /rejected/i.test(String(order.paymentStatus || ""))).length,
        studentServiceFeeCollected: sum(paidOrders, order => order.paymentFee || 0),
        outstandingPaymentOrders: dayOrders.filter(order => !isVerifiedOrderPayment(order) && !["Cancelled", "Failed"].includes(order.status)).length,
        outstandingAmount: sum(dayOrders.filter(order => !isVerifiedOrderPayment(order) && !["Cancelled", "Failed"].includes(order.status)), order => order.total)
      },
      restaurants: restaurantRows,
      businesses: businessRows,
      merchantFeeCollection: {
        dueToday: sum([...restaurantRows, ...businessRows], item => item.platformFeesDueToday),
        collectedToday: sum([...restaurantRows, ...businessRows], item => item.platformFeesCollectedToday),
        outstanding: sum([...restaurantRows, ...businessRows], item => item.platformFeesOutstanding)
      },
      restaurantRanking: restaurantRows.map((item,index) => ({ rank: index + 1, restaurant: item.name, orders: item.orders, averageRating: item.averageRating, ratingCount: item.ratingCount })),
      agents: agentRows,
      agentTotals: { completedDeliveries: sum(agentRows, item => item.completedDeliveries), earned: sum(agentRows, item => item.earningsRecorded),
        paid: sum(agentPayouts, item => item.amount), payoutsRecorded: agentPayouts.length },
      students: { newRegistrations: newStudents.length, activeCustomers: activeStudentIds.size },
      customerIssues: { casesOpened: cases.length, complaintsAndDisputes: complaints.length,
        refundsMentionedInCases: cases.filter(item => /refund/i.test(String(item.type || item.category || item.title || ""))).length,
        refundsAndAdjustments: {
          count: refundedOrders.length + unlinkedRefundAdjustmentCases.length,
          actualRefundOrders: refundedOrders.length,
          adjustmentCases: unlinkedRefundAdjustmentCases.length,
          recordedAmount: sum(refundedOrders, item => item.refundAmount || item.total || 0) +
            sum(unlinkedRefundAdjustmentCases, item => item.amount || item.refundAmount || item.adjustmentAmount || 0)
        } },
      foodback: { issued: sum(foodbackLedger.filter(item => Number(item.amount) > 0 && !/deduct/i.test(String(item.kind || item.type || ""))), item => item.amount),
        used: Math.abs(sum(foodbackLedger.filter(item => /redeem|order/i.test(String(item.kind || "")) && Number(item.amount) < 0), item => item.amount)),
        deducted: sum(foodbackLedger.filter(item => /deduct/i.test(String(item.kind || item.type || ""))), item => Math.abs(Number(item.amount) || 0)),
        outstandingWalletBalance: outstandingFoodback, transactions: foodbackLedger },
      system: { events: events.length, errors: events.filter(item => /error|fail/i.test(String(item.type || item.event || item.action || ""))),
        suspiciousActivity: events.filter(item => /suspicious|security|unauthori[sz]ed|blocked/i.test(String(item.type || item.event || item.action || ""))) },
      bankTransferReceipts: orders.filter(order => order.paymentMethod === "bank_transfer" && order.paymentReceiptEncrypted && inReportDay(order.paymentReceiptUploadedAt, range)).map(order => ({
        orderId: order.id, student: order.customerName, restaurant: order.businessName || order.restaurantName,
        amount: reportMoney(order.total), transactionReference: order.transactionReference || "",
        fileName: order.paymentReceiptFileName || "transfer-receipt", uploadedAt: order.paymentReceiptUploadedAt,
        verificationStatus: order.paymentVerification?.status || "pending",
        confirmedBy: order.paymentVerification?.verifiedBy || null, confirmedAt: order.paymentVerification?.verifiedAt || null
      })),
      orderRatings: orderRatings.sort((a,b) => new Date(b.ratedAt) - new Date(a.ratedAt)),
      studentRemarks: studentRemarks.sort((a,b) => new Date(b.at) - new Date(a.at)),
      notes: {
        restaurantBankCredits: "Only settlement records manually confirmed by the Ultimate Admin are included. These are admin-entered bank credits, not independently fetched bank statements.",
        restaurantFoodSales: "Completed-order subtotal before payout fees; not the same as actual bank credits.",
        agentPayments: "Agent payouts are admin bookkeeping records and are not proof of a bank transfer."
      }
    });
  } catch (error) {
    console.error("Daily report failed:", error);
    res.status(500).json({ error: "Could not generate the daily report." });
  }
});
app.get("/api/superadmin/merchant-fee-payments", requireSuperAdmin, (req, res) => {
  const payments = readMerchantFeePayments().map(item => ({ ...item }));
  const integrity = verifyMerchantFeeLedger(payments, readMerchantFeeLedgerMeta());
  res.set("Cache-Control", "no-store, private");
  res.json({ payments, integrity });
});
app.post("/api/superadmin/merchant-fee-payments", requireSuperAdmin, (req, res) => {
  const merchantType = String(req.body.merchantType || "").trim();
  const merchantId = String(req.body.merchantId || "").trim();
  const paymentDate = String(req.body.paymentDate || "").trim();
  const amount = Number(req.body.amount);
  const reference = String(req.body.reference || "").trim().slice(0, 120);
  const note = String(req.body.note || "").trim().slice(0, 300);
  if (!["restaurant", "business"].includes(merchantType)) return res.status(400).json({ error: "Choose a restaurant or other business." });
  if (!nigeriaDayRange(paymentDate)) return res.status(400).json({ error: "Choose a valid payment date." });
  if (!Number.isSafeInteger(amount) || amount <= 0) return res.status(400).json({ error: "Enter a whole-number amount greater than ₦0." });
  if (reference.length < 4) return res.status(400).json({ error: "Enter the bank transfer reference." });
  const merchant = merchantType === "restaurant" ? restaurants.find(item => String(item.id) === merchantId) : readOtherBusinesses().find(item => String(item.id) === merchantId);
  if (!merchant) return res.status(404).json({ error: "Merchant not found." });
  const records = readMerchantFeePayments();
  const integrity = verifyMerchantFeeLedger(records, readMerchantFeeLedgerMeta());
  if (!integrity.valid) return res.status(409).json({ error: "The merchant fee ledger failed its integrity check. New entries are blocked until Ultimate Admin reviews the record history." });
  if (records.some(item => String(item.reference || "").toLowerCase() === reference.toLowerCase())) return res.status(409).json({ error: "That payment reference has already been recorded." });
  const cutoff = nigeriaDayRange(paymentDate).end.getTime();
  const orders = readOrders();
  const merchantOrders = orders.filter(order => (merchantType === "restaurant"
    ? order.merchantType !== "business" && String(order.restaurantId) === merchantId
    : order.merchantType === "business" && String(order.businessId) === merchantId) &&
    isVerifiedOrderPayment(order) &&
    Date.parse(order.paidAt || order.createdAt || "") < cutoff);
  const feesDue = merchantOrders.reduce((total, order) => total + reportMoney(order.deliveryFee) + reportMoney(order.paymentFee), 0);
  const feesAlreadyRecorded = records.filter(item => item.merchantType === merchantType && String(item.merchantId) === merchantId && String(item.paymentDate || "") <= paymentDate)
    .reduce((total, item) => total + reportMoney(item.amount), 0);
  const outstandingBeforePayment = Math.max(0, feesDue - feesAlreadyRecorded);
  if (amount > outstandingBeforePayment) return res.status(409).json({ error: "This amount exceeds the merchant's recorded outstanding platform fees of ₦" + outstandingBeforePayment.toLocaleString("en-NG") + "." });
  const record = {
    id: "MFP-" + crypto.randomBytes(6).toString("hex").toUpperCase(),
    merchantType, merchantId, merchantName: merchant.name, paymentDate, amount, reference, note,
    createdAt: new Date().toISOString(), recordedBy: req.account.username, status: "recorded",
    previousHash: records[0]?.recordHash || MERCHANT_FEE_LEDGER_GENESIS
  };
  record.recordHash = merchantFeeRecordHash(record);
  records.unshift(record);
  saveMerchantFeePayments(records);
  saveMerchantFeeLedgerMeta({ headHash: record.recordHash, recordCount: records.length, updatedAt: record.createdAt, updatedBy: req.account.username });
  recordOperationsEvent({ type: "merchant_platform_fee_payment_recorded", entityType: merchantType, entityId: merchantId, entityName: merchant.name, actorRole: "ultimate_admin", actorId: req.account.username, details: "Recorded ₦" + amount.toLocaleString("en-NG") + " platform-fee remittance. Reference: " + reference });
  res.status(201).json({ ok: true, payment: record, message: "Merchant fee remittance recorded. This is a bookkeeping record, not an automatic bank transfer." });
});

app.post("/api/superadmin/restaurant-settlements", requireSuperAdmin, (req, res) => {
  try {
    const restaurantId = String(req.body.restaurantId || "").trim();
    const settlementDate = String(req.body.settlementDate || "").trim();
    const amount = Number(req.body.amount);
    const bankReference = String(req.body.bankReference || "").trim().slice(0, 120);
    const note = String(req.body.note || "").trim().slice(0, 300);
    const restaurant = restaurants.find(item => String(item.id) === restaurantId);
    if (!restaurant) return res.status(404).json({ error: "Restaurant not found." });
    if (!nigeriaDayRange(settlementDate)) return res.status(400).json({ error: "Enter a valid settlement date." });
    if (!Number.isSafeInteger(amount) || amount <= 0) return res.status(400).json({ error: "Enter a whole-number amount greater than ₦0." });
    if (!bankReference || bankReference.length < 4) return res.status(400).json({ error: "Enter the bank transfer reference or statement reference." });
    const records = readRestaurantSettlements();
    if (records.some(item => String(item.bankReference || "").toLowerCase() === bankReference.toLowerCase())) return res.status(409).json({ error: "That bank reference has already been recorded." });
    const record = {
      id: "RST-" + crypto.randomBytes(6).toString("hex").toUpperCase(),
      restaurantId: restaurant.id, restaurantName: restaurant.name, settlementDate, amount,
      bankReference, note, status: "confirmed", confirmationMethod: "ultimate-admin-entered",
      createdAt: new Date().toISOString(), creditedAt: req.body.creditedAt ? new Date(req.body.creditedAt).toISOString() : new Date(settlementDate + "T12:00:00+01:00").toISOString(),
      enteredBy: req.account.username
    };
    records.unshift(record);
    saveRestaurantSettlements(records);
    res.status(201).json({ settlement: { id: record.id, restaurantId: record.restaurantId, restaurantName: record.restaurantName,
      settlementDate: record.settlementDate, amount: record.amount, bankReference: record.bankReference,
      note: record.note, creditedAt: record.creditedAt, createdAt: record.createdAt },
      message: "Settlement record saved as an Ultimate Admin-confirmed bank credit. It was not independently verified against the bank." });
  } catch (error) {
    console.error("Could not record restaurant settlement:", error);
    res.status(500).json({ error: "Could not save the restaurant settlement." });
  }
});

// Ultimate-admin operations archive. Refund decisions are logged here; approval does
// not itself move money or issue FoodBack credit.
app.get("/api/superadmin/operations-records", requireSuperAdmin, (req, res) => {
  try {
    const allOrders = readOrders().slice().sort((a,b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    const agentRows = readAgentRecords().map(agent => ({
      id: agent.id, name: agent.name, username: agent.username, online: Boolean(agent.online),
      availabilityUpdatedAt: agent.availabilityUpdatedAt || null, activeOrderId: agent.activeOrderId || null,
      completedDeliveries: allOrders.filter(order => order.assignedAgentId === agent.id && order.status === "Completed").length,
      failedDeliveries: allOrders.filter(order => order.assignedAgentId === agent.id && (order.status === "Cancelled" || order.deliveryFailed === true)).length
    }));
    const restaurantRows = restaurants.map(restaurant => ({
      id: restaurant.id, name: restaurant.name, operations: getRestaurantOperations(restaurant.id),
      items: (restaurant.items || []).map(item => ({ id: item.id, name: item.name, available: item.available !== false })),
      verificationStatus: getVendorVerification(restaurant.id)?.status || "pending",
      orders: allOrders.filter(order => order.restaurantId === restaurant.id).length,
      cancelledOrders: allOrders.filter(order => order.restaurantId === restaurant.id && order.status === "Cancelled").length
    }));
    res.setHeader("Cache-Control", "no-store, private");
    res.json({
      orders: allOrders.map(publicOrder), cases: readOperationsCases(), events: readOperationsEvents(),
      agents: agentRows, restaurants: restaurantRows,
      students: readStudents().map(student => ({
        id: student.id, name: student.name, phone: student.phone, banned: Boolean(student.banned),
        createdAt: student.createdAt || null,
        orderCount: allOrders.filter(order => order.customerPhone === student.phone).length
      }))
    });
  } catch (error) {
    console.error("Could not load ultimate-admin operations archive:", error.message);
    res.status(500).json({ error: "Could not load operations records." });
  }
});

app.post("/api/superadmin/operations-cases", requireSuperAdmin, (req, res) => {
  const allowedTypes = new Set(["refund", "complaint", "dispute", "warning", "fine", "suspension", "appeal", "investigation"]);
  const allowedRoles = new Set(["student", "restaurant", "agent", "platform"]);
  const allowedDecisions = new Set(["pending", "approved", "rejected", "warning-issued", "fine-issued", "suspended", "upheld", "overturned", "closed"]);
  const type = String(req.body.type || "").trim();
  const subjectRole = String(req.body.subjectRole || "").trim();
  const reason = String(req.body.reason || "").trim().slice(0, 2000);
  const decision = String(req.body.decision || "pending").trim();
  const orderId = String(req.body.orderId || "").trim().slice(0, 100);
  const subjectId = String(req.body.subjectId || "").trim().slice(0, 100);
  const amount = req.body.amount === undefined || req.body.amount === "" ? null : Number(req.body.amount);
  if (!allowedTypes.has(type)) return res.status(400).json({ error: "Choose a valid case type." });
  if (!allowedRoles.has(subjectRole)) return res.status(400).json({ error: "Choose the party involved." });
  if (reason.length < 5) return res.status(400).json({ error: "Enter a clear reason of at least 5 characters." });
  if (!allowedDecisions.has(decision)) return res.status(400).json({ error: "Choose a valid decision." });
  if (amount !== null && (!Number.isSafeInteger(amount) || amount < 0 || amount > 100000000)) return res.status(400).json({ error: "Enter a valid amount in naira." });
  const orders = readOrders();
  const order = orderId ? orders.find(item => item.id === orderId) : null;
  if (orderId && !order) return res.status(404).json({ error: "The linked order was not found." });
  if (["refund", "complaint", "dispute"].includes(type) && !order) return res.status(400).json({ error: "Link this case to an order record." });
  if (type === "refund" && !["pending", "approved", "rejected"].includes(decision)) return res.status(400).json({ error: "Refund decisions must be pending, approved or rejected." });
  const cases = readOperationsCases();
  const now = new Date().toISOString();
  const record = {
    id: "CASE-" + crypto.randomBytes(5).toString("hex").toUpperCase(), type,
    orderId: orderId || null, subjectRole, subjectId: subjectId || null,
    subjectName: String(req.body.subjectName || "").trim().slice(0, 120),
    reason, amount, decision, resolution: String(req.body.resolution || "").trim().slice(0, 2000),
    evidenceNotes: String(req.body.evidenceNotes || "").trim().slice(0, 3000),
    appealOf: String(req.body.appealOf || "").trim().slice(0, 100) || null,
    hearingRequested: Boolean(req.body.hearingRequested),
    hearingRequestedAt: req.body.hearingRequested ? now : null,
    createdAt: now, updatedAt: now, createdBy: req.account.username,
    history: [{ at: now, by: req.account.username, action: "created", decision, note: String(req.body.resolution || "").trim().slice(0, 1000) }]
  };
  cases.unshift(record);
  saveOperationsCases(cases);
  if (order) {
    order.operationsCaseIds = Array.isArray(order.operationsCaseIds) ? order.operationsCaseIds : [];
    order.operationsCaseIds.push(record.id);
    saveOrders(orders);
  }
  recordOperationsEvent({ type: "case_" + type, entityType: subjectRole, entityId: subjectId || "", entityName: record.subjectName, orderId: orderId || null, actorRole: "ultimate_admin", actorId: req.account.username, details: type + " case " + record.id + " created with decision " + decision + "." });
  res.status(201).json({ case: record, message: "Operations case saved to the audit record." });
});

app.patch("/api/superadmin/operations-cases/:id", requireSuperAdmin, (req, res) => {
  const cases = readOperationsCases();
  const record = cases.find(item => item.id === req.params.id);
  if (!record) return res.status(404).json({ error: "Operations case not found." });
  const allowedDecisions = new Set(["pending", "approved", "rejected", "warning-issued", "fine-issued", "suspended", "upheld", "overturned", "closed"]);
  if (req.body.decision !== undefined && !allowedDecisions.has(String(req.body.decision))) return res.status(400).json({ error: "Choose a valid case decision." });
  const previousDecision = record.decision;
  if (req.body.decision !== undefined) record.decision = String(req.body.decision);
  if (req.body.resolution !== undefined) record.resolution = String(req.body.resolution).trim().slice(0, 2000);
  if (req.body.evidenceNotes !== undefined) record.evidenceNotes = String(req.body.evidenceNotes).trim().slice(0, 3000);
  if (req.body.amount !== undefined) {
    const amount = req.body.amount === "" || req.body.amount === null ? null : Number(req.body.amount);
    if (amount !== null && (!Number.isSafeInteger(amount) || amount < 0 || amount > 100000000)) return res.status(400).json({ error: "Enter a valid amount in naira." });
    record.amount = amount;
  }
  record.updatedAt = new Date().toISOString();
  record.history = Array.isArray(record.history) ? record.history : [];
  record.history.push({ at: record.updatedAt, by: req.account.username, action: "updated", previousDecision, decision: record.decision, note: record.resolution });
  saveOperationsCases(cases);
  recordOperationsEvent({ type: "case_decision_updated", entityType: record.subjectRole, entityId: record.subjectId || "", entityName: record.subjectName, orderId: record.orderId, actorRole: "ultimate_admin", actorId: req.account.username, details: record.id + " decision changed from " + previousDecision + " to " + record.decision + "." });
  res.json({ case: record, message: "Decision and audit history updated." });
});

// Ultimate admin can reset a student, restaurant, or agent password when they lose access.
app.post("/api/superadmin/reset-password", requireSuperAdmin, (req, res) => {
  const role = String(req.body.role || "");
  const id = String(req.body.id || "").trim();
  const password = String(req.body.password || "");
  if (!["student", "restaurant", "agent"].includes(role)) {
    return res.status(400).json({ error: "Choose a student, restaurant, or agent account." });
  }
  if (!id) return res.status(400).json({ error: "Choose an account to reset." });
  if (password.length < 10 || password.length > 128) {
    return res.status(400).json({ error: "Temporary password must be 10–128 characters." });
  }

  try {
    let username = "";
    let targetName = "";
    const hashed = hashPassword(password);

    if (role === "student") {
      const records = readStudents();
      const student = records.find(item => item.id === id);
      if (!student) return res.status(404).json({ error: "Student account not found." });
      student.passwordSalt = hashed.salt;
      student.passwordHash = hashed.hash;
      saveStudents(records);
      username = student.phone;
      targetName = student.name;
    } else if (role === "agent") {
      const records = readAgentRecords();
      const agent = records.find(item => item.id === id);
      if (!agent) return res.status(404).json({ error: "Delivery agent not found." });
      agent.passwordSalt = hashed.salt;
      agent.passwordHash = hashed.hash;
      saveAgentRecords(records);
      username = agent.username;
      targetName = agent.name;
      const staffAccount = accounts.find(item => item.role === "agent" && item.agentId === id);
      if (staffAccount) {
        staffAccount.passwordSalt = hashed.salt;
        staffAccount.passwordHash = hashed.hash;
        staffAccount.password = "";
      }
    } else {
      const restaurant = restaurants.find(item => item.id === id);
      if (!restaurant) return res.status(404).json({ error: "Restaurant not found." });
      const staffAccount = accounts.find(item => item.role === "restaurant" && item.restaurantId === id);
      if (!staffAccount) return res.status(404).json({ error: "Restaurant login account not found." });
      username = staffAccount.username;
      targetName = restaurant.name;
      staffAccount.passwordSalt = hashed.salt;
      staffAccount.passwordHash = hashed.hash;
      staffAccount.password = "";
    }

    if (role !== "student") {
      const overrides = readAccountPasswords();
      overrides[role + ":" + username] = {
        passwordSalt: hashed.salt,
        passwordHash: hashed.hash,
        changedAt: new Date().toISOString(),
        resetBy: req.account.username
      };
      saveAccountPasswords(overrides);
    }

    for (const [token, session] of sessions.entries()) {
      if (session.role === role && (session.username === username ||
          (role === "agent" && session.agentId === id) ||
          (role === "restaurant" && session.restaurantId === id))) {
        sessions.delete(token);
      }
    }

    res.json({
      ok: true,
      message: "Password reset for " + targetName + ". Share the temporary password securely and ask them to change it after logging in."
    });
  } catch (error) {
    console.error("Ultimate admin password reset failed:", error.message);
    res.status(500).json({ error: "Could not reset that password. Please try again." });
  }
});

app.get("/api/superadmin/admins", requireSuperAdmin, (req, res) => {
  const disabled = readStoredJson(path.join(__dirname, "disabled-admins.json"), []);
  const managed = readStoredJson(path.join(__dirname, "admin-accounts.json"), []);
  const admins = accounts.filter(a => a.role === "admin" && !a.isSuperAdmin && !disabled.includes(a.username));
  for (const record of managed) {
    if (!admins.some(a => a.username === record.username)) admins.push(record);
  }
  res.json({ admins: admins.map(a => ({ username: a.username, name: a.name || a.username, source: managed.some(m => m.username === a.username) ? "managed" : "configured" })) });
});

app.post("/api/superadmin/admins", requireSuperAdmin, (req, res) => {
  const name = String(req.body.name || "").trim();
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  if (name.length < 2 || name.length > 100) return res.status(400).json({ error: "Admin name must be 2–100 characters." });
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({ error: "Username must be 3–30 characters: letters, numbers, dots, underscores or hyphens." });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: "Password must be 10–128 characters." });
  const disabled = readStoredJson(path.join(__dirname, "disabled-admins.json"), []);
  const managed = readStoredJson(path.join(__dirname, "admin-accounts.json"), []);
  if (accounts.some(a => a.username === username) || managed.some(a => a.username === username)) return res.status(409).json({ error: "That username is already in use." });
  const hashed = hashPassword(password);
  managed.push({ username, name, passwordSalt: hashed.salt, passwordHash: hashed.hash, createdAt: new Date().toISOString() });
  saveStoredJson(path.join(__dirname, "admin-accounts.json"), managed);
  saveStoredJson(path.join(__dirname, "disabled-admins.json"), disabled.filter(value => value !== username));
  accounts.push({ username, name, role: "admin", passwordSalt: hashed.salt, passwordHash: hashed.hash, isSuperAdmin: false });
  res.status(201).json({ ok: true, message: "Admin account created." });
});

app.delete("/api/superadmin/admins/:username", requireSuperAdmin, (req, res) => {
  const username = String(req.params.username || "").trim().toLowerCase();
  if (!username || username === req.account.username) return res.status(400).json({ error: "You cannot delete the ultimate admin account." });
  const target = accounts.find(a => a.role === "admin" && a.username === username && !a.isSuperAdmin);
  if (!target) return res.status(404).json({ error: "Admin account not found." });
  const disabled = readStoredJson(path.join(__dirname, "disabled-admins.json"), []);
  if (!disabled.includes(username)) disabled.push(username);
  saveStoredJson(path.join(__dirname, "disabled-admins.json"), disabled);
  const managed = readStoredJson(path.join(__dirname, "admin-accounts.json"), []);
  saveStoredJson(path.join(__dirname, "admin-accounts.json"), managed.filter(a => a.username !== username));
  for (let i = accounts.length - 1; i >= 0; i--) {
    if (accounts[i].role === "admin" && accounts[i].username === username && !accounts[i].isSuperAdmin) accounts.splice(i, 1);
  }
  for (const [token, account] of sessions.entries()) {
    if (account.role === "admin" && account.username === username && !account.isSuperAdmin) sessions.delete(token);
  }
  const overrides = readAccountPasswords();
  delete overrides[`admin:${username}`];
  saveAccountPasswords(overrides);
  res.json({ ok: true, message: "Admin account deleted and active sessions revoked." });
});


// Private student feedback conversations and Ultimate Admin FoodBack awards.
const FEEDBACK_FILE = path.join(__dirname, "feedback-conversations.json");
function readFeedbackConversations() {
  const value = readStoredJson(FEEDBACK_FILE, []);
  return Array.isArray(value) ? value : [];
}
function saveFeedbackConversations(items) {
  saveStoredJson(FEEDBACK_FILE, items);
}
function publicFeedbackThread(thread) {
  return {
    id: thread.id,
    studentId: thread.studentId,
    studentName: thread.studentName,
    studentPhone: thread.studentPhone,
    mode: thread.mode,
    category: thread.category,
    subject: thread.subject,
    status: thread.status,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    endedAt: thread.endedAt || null,
    messages: (thread.messages || []).map(message => ({
      id: message.id,
      senderRole: message.senderRole,
      senderName: message.senderName,
      body: message.body,
      createdAt: message.createdAt
    }))
  };
}

app.get("/api/superadmin/student-feedback", requireSuperAdmin, (req, res) => {
  try {
    const threads = readFeedbackConversations()
      .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt))
      .map(publicFeedbackThread);
    res.json({ threads, students: readStudents().map(s => ({ id: s.id, name: s.name, phone: s.phone, banned: Boolean(s.banned), foodbackBalance: Math.max(0, Number(s.foodbackBalance) || 0) })) });
  } catch (error) {
    console.error("Could not load student feedback:", error);
    res.status(500).json({ error: "Could not load student feedback." });
  }
});

app.post("/api/superadmin/student-feedback", requireSuperAdmin, (req, res) => {
  const studentId = String(req.body.studentId || "").trim();
  const category = String(req.body.category || "General Feedback").trim().slice(0, 60);
  const subject = String(req.body.subject || "").trim().slice(0, 120);
  const body = String(req.body.message || "").trim();
  const mode = req.body.mode === "conversation" ? "conversation" : "message";
  if (!studentId) return res.status(400).json({ error: "Choose a student." });
  if (!body || body.length > 2000) return res.status(400).json({ error: "Feedback must be between 1 and 2,000 characters." });
  const students = readStudents();
  const student = students.find(item => item.id === studentId);
  if (!student) return res.status(404).json({ error: "Student account not found." });
  const now = new Date().toISOString();
  const thread = {
    id: crypto.randomUUID(),
    studentId: student.id,
    studentName: student.name,
    studentPhone: student.phone,
    mode,
    category,
    subject: subject || category,
    status: mode === "conversation" ? "open" : "ended",
    endedAt: mode === "message" ? now : null,
    createdAt: now,
    updatedAt: now,
    lastReadAtStudent: null,
    lastReadAtAdmin: now,
    messages: [{
      id: crypto.randomUUID(),
      senderRole: "admin",
      senderUsername: req.account.username,
      senderName: "ChowOnCampus Ultimate Admin",
      body,
      createdAt: now
    }]
  };
  const threads = readFeedbackConversations();
  threads.push(thread);
  saveFeedbackConversations(threads);
  res.status(201).json({ ok: true, thread: publicFeedbackThread(thread), message: mode === "conversation" ? "Private conversation started." : "Feedback sent to the student." });
});

app.post("/api/superadmin/student-feedback/:id/reply", requireSuperAdmin, (req, res) => {
  const body = String(req.body.message || "").trim();
  if (!body || body.length > 2000) return res.status(400).json({ error: "Reply must be between 1 and 2,000 characters." });
  const threads = readFeedbackConversations();
  const thread = threads.find(item => item.id === req.params.id);
  if (!thread) return res.status(404).json({ error: "Feedback conversation not found." });
  if (thread.status !== "open" || thread.mode !== "conversation") return res.status(409).json({ error: "This conversation has ended. Start a new conversation to continue." });
  const now = new Date().toISOString();
  thread.messages.push({ id: crypto.randomUUID(), senderRole: "admin", senderUsername: req.account.username, senderName: "ChowOnCampus Ultimate Admin", body, createdAt: now });
  thread.updatedAt = now;
  thread.lastReadAtAdmin = now;
  saveFeedbackConversations(threads);
  res.json({ ok: true, thread: publicFeedbackThread(thread) });
});

app.post("/api/superadmin/student-feedback/:id/end", requireSuperAdmin, (req, res) => {
  const threads = readFeedbackConversations();
  const thread = threads.find(item => item.id === req.params.id);
  if (!thread) return res.status(404).json({ error: "Feedback conversation not found." });
  if (thread.status !== "open") return res.status(409).json({ error: "This conversation has already ended." });
  const now = new Date().toISOString();
  thread.status = "ended";
  thread.endedAt = now;
  thread.updatedAt = now;
  saveFeedbackConversations(threads);
  res.json({ ok: true, thread: publicFeedbackThread(thread), message: "Conversation ended. The student can no longer reply to this thread." });
});

app.post("/api/student/feedback", requireRole("student"), (req, res) => {
  const category = String(req.body.category || "General Feedback").trim().slice(0, 60);
  const subject = String(req.body.subject || "").trim().slice(0, 120);
  const body = String(req.body.message || "").trim();
  if (!body || body.length > 2000) return res.status(400).json({ error: "Feedback must be between 1 and 2,000 characters." });
  const student = readStudents().find(item => item.phone === req.account.username);
  if (!student) return res.status(404).json({ error: "Student account not found." });
  const now = new Date().toISOString();
  const thread = {
    id: crypto.randomUUID(),
    studentId: student.id,
    studentName: student.name,
    studentPhone: student.phone,
    mode: "conversation",
    category,
    subject: subject || category,
    status: "open",
    endedAt: null,
    createdAt: now,
    updatedAt: now,
    lastReadAtStudent: now,
    lastReadAtAdmin: null,
    messages: [{
      id: crypto.randomUUID(),
      senderRole: "student",
      senderUsername: req.account.username,
      senderName: student.name || "Student",
      body,
      createdAt: now
    }]
  };
  const threads = readFeedbackConversations();
  threads.push(thread);
  saveFeedbackConversations(threads);
  createNotification({ role: "admin" }, "New student feedback", student.name + " sent feedback: " + (subject || category));
  res.status(201).json({ ok: true, thread: publicFeedbackThread(thread), message: "Your feedback has been sent to the Ultimate Admin." });
});

app.get("/api/student/feedback", requireRole("student"), (req, res) => {
  const students = readStudents();
  const student = students.find(item => item.phone === req.account.username);
  if (!student) return res.status(404).json({ error: "Student account not found." });
  const threads = readFeedbackConversations();
  const now = new Date().toISOString();
  let changed = false;
  for (const thread of threads) {
    if (thread.studentId === student.id && thread.lastReadAtStudent !== now) {
      thread.lastReadAtStudent = now;
      changed = true;
    }
  }
  if (changed) saveFeedbackConversations(threads);
  res.json({ threads: threads.filter(item => item.studentId === student.id)
    .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt))
    .map(publicFeedbackThread) });
});

app.post("/api/student/feedback/:id/reply", requireRole("student"), (req, res) => {
  const body = String(req.body.message || "").trim();
  if (!body || body.length > 2000) return res.status(400).json({ error: "Reply must be between 1 and 2,000 characters." });
  const student = readStudents().find(item => item.phone === req.account.username);
  if (!student) return res.status(404).json({ error: "Student account not found." });
  const threads = readFeedbackConversations();
  const thread = threads.find(item => item.id === req.params.id && item.studentId === student.id);
  if (!thread) return res.status(404).json({ error: "Feedback conversation not found." });
  if (thread.status !== "open" || thread.mode !== "conversation") return res.status(409).json({ error: "This is one-way feedback or the Ultimate Admin has ended the conversation." });
  const now = new Date().toISOString();
  thread.messages.push({ id: crypto.randomUUID(), senderRole: "student", senderUsername: student.phone, senderName: student.name, body, createdAt: now });
  thread.updatedAt = now;
  thread.lastReadAtStudent = now;
  saveFeedbackConversations(threads);
  res.json({ ok: true, thread: publicFeedbackThread(thread) });
});

// Manual awards do not draw from a capped pool. The Ultimate Admin can award any
// positive safe-integer amount; every credit is auditable in the student's wallet ledger.
app.post("/api/superadmin/foodback-awards", requireSuperAdmin, (req, res) => {
  const studentId = String(req.body.studentId || "").trim();
  const amount = Number(req.body.amount);
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!studentId) return res.status(400).json({ error: "Choose a student." });
  if (!Number.isSafeInteger(amount) || amount <= 0) return res.status(400).json({ error: "Enter a positive whole-number FoodBack amount." });
  if (!reason) return res.status(400).json({ error: "Enter a reason for this award." });
  const students = readStudents();
  const student = students.find(item => item.id === studentId);
  if (!student) return res.status(404).json({ error: "Student account not found." });
  const balance = Math.max(0, Number(student.foodbackBalance) || 0);
  if (!Number.isSafeInteger(balance + amount)) return res.status(400).json({ error: "This award would exceed the supported precise balance range. Use a smaller amount." });
  if (!Array.isArray(student.foodbackLedger)) student.foodbackLedger = [];
  const now = new Date().toISOString();
  student.foodbackBalance = balance + amount;
  student.foodbackLedger.push({
    id: crypto.randomUUID(),
    type: "credit",
    kind: "admin-award",
    amount,
    reason,
    description: "FoodBack award from ChowOnCampus Ultimate Admin: " + reason,
    awardedBy: req.account.username,
    createdAt: now,
    expiresAt: null
  });
  saveStudents(students);
  res.status(201).json({ ok: true, student: { id: student.id, name: student.name, phone: student.phone, foodbackBalance: student.foodbackBalance }, amount, message: amount.toLocaleString("en-NG") + " FoodBack awarded successfully." });
});


// The Ultimate Admin may deduct FoodBack with a mandatory reason and an audit ledger entry.
app.post("/api/superadmin/foodback-deductions", requireSuperAdmin, (req, res) => {
  const studentId = String(req.body.studentId || "").trim();
  const amount = Number(req.body.amount);
  const reason = String(req.body.reason || "").trim().slice(0, 300);
  if (!studentId) return res.status(400).json({ error: "Choose a student." });
  if (!Number.isSafeInteger(amount) || amount <= 0) return res.status(400).json({ error: "Enter a positive whole-number FoodBack amount." });
  if (!reason) return res.status(400).json({ error: "Enter a reason for this deduction." });

  const students = readStudents();
  const student = students.find(item => item.id === studentId);
  if (!student) return res.status(404).json({ error: "Student account not found." });
  const balance = Math.max(0, Number(student.foodbackBalance) || 0);
  if (amount > balance) {
    return res.status(400).json({ error: "Deduction exceeds the student's available balance of " + balance.toLocaleString("en-NG") + " FoodBack." });
  }
  if (!Array.isArray(student.foodbackLedger)) student.foodbackLedger = [];
  const now = new Date().toISOString();
  student.foodbackBalance = balance - amount;
  student.foodbackLedger.unshift({
    id: crypto.randomUUID(),
    type: "debit",
    kind: "admin-deduction",
    amount: -amount,
    reason,
    description: "FoodBack deducted by ChowOnCampus Ultimate Admin: " + reason,
    deductedBy: req.account.username,
    createdAt: now
  });
  student.foodbackLedger = student.foodbackLedger.slice(0, 500);
  saveStudents(students);
  createNotification(
    { role: "student", username: student.phone },
    "FoodBack balance updated",
    amount.toLocaleString("en-NG") + " FoodBack was deducted from your wallet by the Ultimate Admin. Reason: " + reason + ". New balance: " + student.foodbackBalance.toLocaleString("en-NG") + " FoodBack."
  );
  return res.status(201).json({
    ok: true,
    student: { id: student.id, name: student.name, phone: student.phone, foodbackBalance: student.foodbackBalance },
    amount,
    message: amount.toLocaleString("en-NG") + " FoodBack deducted successfully."
  });
});


// Admin-only student directory. Never return password hashes or salts.
app.get("/api/admin/students", requireRole("admin"), (req, res) => {
  try {
    const students = readStudents().map(student => ({
      id: student.id,
      name: student.name,
      username: student.phone,
      phone: student.phone,
      verifiedPhone: Boolean(student.verifiedPhone),
      banned: Boolean(student.banned),
      createdAt: student.createdAt || null
    }));
    res.json({ students });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not load students." });
  }
});

// Admin can ban or unban a student. Banning also invalidates any active session.
app.patch("/api/admin/students/:id/ban", requireRole("admin"), (req, res) => {
  const banned = req.body.banned;
  if (typeof banned !== "boolean") return res.status(400).json({ error: "Choose whether to ban or unban this student." });
  const students = readStudents();
  const student = students.find(item => item.id === req.params.id);
  if (!student) return res.status(404).json({ error: "Student account not found." });
  student.banned = banned;
  saveStudents(students);
  if (banned) {
    for (const [token, account] of sessions.entries()) {
      if (account.role === "student" && account.username === student.phone) sessions.delete(token);
    }
  }
  res.json({ ok: true, banned, message: banned ? "Student banned. Any active student session has been signed out." : "Student unbanned. They can log in again." });
});

// Permanently delete a student account while preserving historical orders.
app.delete("/api/admin/students/:id", requireRole("admin"), (req, res) => {
  const students = readStudents();
  const index = students.findIndex(item => item.id === req.params.id);
  if (index < 0) return res.status(404).json({ error: "Student account not found." });
  const [student] = students.splice(index, 1);
  saveStudents(students);
  for (const [token, account] of sessions.entries()) {
    if (account.role === "student" && account.username === student.phone) sessions.delete(token);
  }
  res.json({ ok: true, message: "Student account deleted. Historical orders have been preserved." });
});

// Admin-only agent list and agent-account creation.
app.get("/api/agents", requireRole("admin"), (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.json({ agents: agents.map(agent => ({
    id: agent.id, name: agent.name, username: agent.username,
    online: Boolean(agent.online), suspended: Boolean(agent.suspended),
    agentType: agent.agentType || "leg", gender: agent.gender || "",
    suspensionReason: agent.suspensionReason || "", activeOrderId: agent.activeOrderId || null,
    createdAt: agent.createdAt || null
  })) });
});

// Restaurants can see which delivery agents are currently available for pickup.
app.get("/api/agents/available", requireRole("restaurant", "admin"), (req, res) => {
  const records = readAgentRecords();
  const busyIds = new Set(readOrders()
    .filter(order => order.assignedAgentId && !["Completed", "Cancelled"].includes(order.status))
    .map(order => order.assignedAgentId));
  const available = records
    .filter(agent => agent.online && !agent.suspended && !busyIds.has(agent.id) && !agent.activeOrderId)
    .map(agent => ({ id: agent.id, name: agent.name, online: true }));
  res.json({ agents: available });
});

app.post("/api/admin/agents", requireRole("admin"), (req, res) => {
  const name = String(req.body.name || "").trim();
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const agentType = String(req.body.agentType || "").toLowerCase();
  const gender = String(req.body.gender || "").toLowerCase();
  if (!["leg", "shuttle"].includes(agentType)) return res.status(400).json({ error: "Choose Leg Agent or Shuttle Agent." });
  if (!["male", "female"].includes(gender)) return res.status(400).json({ error: "Select the agent's gender." });
  if (name.length < 2 || name.length > 100) return res.status(400).json({ error: "Agent name must be 2–100 characters." });
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({ error: "Username must be 3–30 characters: letters, numbers, dots, underscores or hyphens." });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: "Password must be 10–128 characters." });
  if (accounts.some(account => account.username === username)) return res.status(409).json({ error: "That username is already in use." });
  try {
    const records = readAgentRecords();
    const passwordData = hashPassword(password);
    const agent = {
      id: "AG-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
      name, username, agentType, gender, online: false, activeOrderId: null,
      createdAt: new Date().toISOString(),
      passwordSalt: passwordData.salt, passwordHash: passwordData.hash
    };
    records.push(agent);
    saveAgentRecords(records);
    agents.push({ id: agent.id, name, username, agentType, gender, online: false, activeOrderId: null, createdAt: agent.createdAt });
    accounts.push({ username, role: "agent", agentId: agent.id, name, passwordSalt: passwordData.salt, passwordHash: passwordData.hash });
    res.status(201).json({ agent: { id: agent.id, name, username, agentType, gender, online: false, activeOrderId: null, createdAt: agent.createdAt }, message: "Delivery-agent account created. Share the login details securely." });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not create delivery-agent account." });
  }
});

// Admin can update an existing agent's operational category and gender.
app.patch("/api/admin/agents/:id/profile", requireRole("admin"), (req, res) => {
  const agentType = String(req.body.agentType || "").toLowerCase();
  const gender = String(req.body.gender || "").toLowerCase();
  if (!["leg", "shuttle"].includes(agentType)) return res.status(400).json({ error: "Choose Leg Agent or Shuttle Agent." });
  if (!["male", "female"].includes(gender)) return res.status(400).json({ error: "Select the agent's gender." });
  try {
    const records = readAgentRecords();
    const agent = records.find(item => item.id === req.params.id);
    if (!agent) return res.status(404).json({ error: "Delivery agent not found." });
    const activeOrder = readOrders().find(order =>
      order.assignedAgentId === agent.id && !["Completed", "Cancelled"].includes(order.status)
    );
    if (activeOrder) return res.status(409).json({ error: "Complete or reassign the agent's active order before changing their category or gender." });
    agent.agentType = agentType;
    agent.gender = gender;
    saveAgentRecords(records);
    agents = records.map(record => ({
      id: record.id, name: record.name, username: record.username,
      agentType: record.agentType || "leg", gender: record.gender || "",
      online: Boolean(record.online), activeOrderId: record.activeOrderId || null,
      createdAt: record.createdAt || null
    }));
    assignReadyOrders();
    res.json({ ok: true, agent: { id: agent.id, name: agent.name, agentType, gender }, message: "Agent profile updated." });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not update agent profile." });
  }
});

// Admin can delete a delivery-agent account. Refuse deletion while an active order is assigned.
app.delete("/api/admin/agents/:id", requireRole("admin"), (req, res) => {
  try {
    const records = readAgentRecords();
    const agent = records.find(item => item.id === req.params.id);
    if (!agent) return res.status(404).json({ error: "Delivery agent not found." });

    const activeOrder = readOrders().find(order =>
      order.assignedAgentId === agent.id && !["Completed", "Cancelled"].includes(order.status)
    );
    if (activeOrder) {
      return res.status(409).json({
        error: "This agent has an active order (" + activeOrder.id + "). Complete or cancel/reassign that order before deleting the agent."
      });
    }

    const remaining = records.filter(item => item.id !== agent.id);
    saveAgentRecords(remaining);
    agents.splice(0, agents.length, ...remaining.map(record => ({
      id: record.id, name: record.name, username: record.username,
      online: Boolean(record.online), activeOrderId: record.activeOrderId || null,
      createdAt: record.createdAt || null
    })));
    for (let i = accounts.length - 1; i >= 0; i--) {
      if (accounts[i].role === "agent" && accounts[i].agentId === agent.id) accounts.splice(i, 1);
    }
    for (const [token, account] of sessions.entries()) {
      if (account.role === "agent" && account.agentId === agent.id) sessions.delete(token);
    }
    res.json({ ok: true, message: agent.name + " was deleted. Completed order history has been preserved." });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not delete delivery agent." });
  }
});

function distanceKm(aLat, aLon, bLat, bLon) {
  const toRad = value => value * Math.PI / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function calculateDeliveryQuote(restaurant, deliveryLatitude, deliveryLongitude) {
  const hasRestaurantPin = restaurant &&
    restaurant.latitude !== null && restaurant.latitude !== undefined &&
    restaurant.longitude !== null && restaurant.longitude !== undefined &&
    Number.isFinite(Number(restaurant.latitude)) && Number.isFinite(Number(restaurant.longitude));
  const hasDeliveryPin = deliveryLatitude !== null && deliveryLatitude !== undefined &&
    deliveryLongitude !== null && deliveryLongitude !== undefined &&
    Number.isFinite(Number(deliveryLatitude)) && Number.isFinite(Number(deliveryLongitude));
  let distanceKmValue = null;
  let estimatedRoadDistanceKm = null;
  if (hasRestaurantPin && hasDeliveryPin) {
    distanceKmValue = Math.round(distanceKm(
      Number(restaurant.latitude), Number(restaurant.longitude),
      Number(deliveryLatitude), Number(deliveryLongitude)
    ) * 10) / 10;
    // Distance is informational only; it never changes the delivery fee.
    estimatedRoadDistanceKm = Math.round(distanceKmValue * 1.3 * 10) / 10;
  }
  return {
    deliveryFee: FIXED_DELIVERY_FEE,
    distanceKm: distanceKmValue,
    estimatedRoadDistanceKm,
    distanceBased: false,
    baseFee: FIXED_DELIVERY_FEE,
    perKm: 0,
    message: "Fixed delivery fee: ₦300 for every order."
  };
}

function assignReadyOrders() {
  if (globalOperationsAreOffline()) return false;
  const records = readAgentRecords();
  const orders = readOrders();
  const busyAgentIds = new Set(orders.filter(order =>
    order.assignedAgentId && !["Completed", "Cancelled"].includes(order.status)
  ).map(order => order.assignedAgentId));
  const waiting = orders.filter(order =>
    order.status === "Ready for pickup" && !order.assignedAgentId
  );
  let changed = false;

  for (const order of waiting) {
    let tried = new Set(Array.isArray(order.offeredAgentIds) ? order.offeredAgentIds : []);
    // GPS improves nearest-agent ranking, but must never prevent a delivery from
    // being assigned. Browser background throttling and missing merchant pins
    // previously caused both Gate and Room orders to remain stuck indefinitely.
    const locationFreshMs = 2 * 60 * 1000;
    const nowMs = Date.now();
    const pinnedMerchant = order.merchantType === "business"
      ? readOtherBusinesses().find(item => String(item.id) === String(order.businessId))
      : restaurants.find(item => String(item.id) === String(order.restaurantId));
    const targetLatitude = order.restaurantLatitude ?? pinnedMerchant?.latitude;
    const targetLongitude = order.restaurantLongitude ?? pinnedMerchant?.longitude;
    const hasTargetCoords = validCoordinatePair(targetLatitude, targetLongitude);

    const eligible = records.filter(agent => {
      if (!agent.online || busyAgentIds.has(agent.id) || agent.activeOrderId) return false;
      // Room orders are restricted to Leg Agents whose recorded gender
      // matches the student's own gender selected at checkout.
      if (order.deliveryType === "room" && String(agent.agentType || "leg").toLowerCase() !== "leg") return false;
      const requiredRoomAgentGender = String(order.studentGender || order.agentGenderPreference || "").toLowerCase();
      if (order.deliveryType === "room" &&
          (!["male", "female"].includes(requiredRoomAgentGender) ||
           String(agent.gender || "").toLowerCase() !== requiredRoomAgentGender)) return false;
      return true;
    });

    if (!eligible.length) {
      if (order.deliveryType === "room" && !order.agentMatchUnavailableNotifiedAt) {
        const requiredGender = String(order.studentGender || order.agentGenderPreference || "").toLowerCase();
        const genderText = ["male", "female"].includes(requiredGender) ? " " + requiredGender : "";
        const notice = "Your room-delivery order is waiting for an available same-gender" + genderText + " Leg Agent. It will be assigned automatically when an eligible agent is online.";
        createNotification({ role: "student", username: order.customerPhone }, "Waiting for a room-delivery agent", notice, order.id);
        createNotification({ role: "admin" }, "Room delivery awaiting eligible agent", "Order " + order.id + " has no available matching Leg Agent yet.", order.id);
        order.agentMatchUnavailableNotifiedAt = new Date().toISOString();
        changed = true;
      } else if (order.deliveryType !== "room" && !order.noAvailableAgentNotifiedAt) {
        const notice = "Order " + order.id + " is ready but no delivery agent is currently available. It will be assigned automatically when an agent comes online.";
        if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, "Waiting for a delivery agent", notice, order.id);
        else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, "Waiting for a delivery agent", notice, order.id);
        createNotification({ role: "admin" }, "Order awaiting delivery agent", notice, order.id);
        order.noAvailableAgentNotifiedAt = new Date().toISOString();
        changed = true;
      }
      continue;
    }

    // Prefer agents not yet offered this order. If every eligible agent has
    // already had an expired offer, start a fresh round instead of deadlocking.
    let assignmentPool = eligible.filter(agent => !tried.has(agent.id));
    if (!assignmentPool.length) {
      tried = new Set();
      assignmentPool = eligible;
    }

    const hasFreshGps = agent => {
      const hasCoords = agent.latitude !== null && agent.latitude !== undefined &&
        agent.longitude !== null && agent.longitude !== undefined &&
        Number.isFinite(Number(agent.latitude)) && Number.isFinite(Number(agent.longitude));
      const age = agent.locationUpdatedAt ? nowMs - new Date(agent.locationUpdatedAt).getTime() : Infinity;
      return hasCoords && age >= 0 && age <= locationFreshMs;
    };

    // Use nearest-agent dispatch when both the merchant pin and a fresh agent
    // GPS fix exist. Otherwise use fair rotation; GPS is never a hard blocker.
    assignmentPool.sort((a, b) => {
      const aFresh = hasFreshGps(a);
      const bFresh = hasFreshGps(b);
      if (hasTargetCoords && aFresh && bFresh) {
        const distanceDifference = distanceKm(targetLatitude, targetLongitude, a.latitude, a.longitude) -
          distanceKm(targetLatitude, targetLongitude, b.latitude, b.longitude);
        if (Math.abs(distanceDifference) > 0.000001) return distanceDifference;
      }
      if (aFresh !== bFresh) return aFresh ? -1 : 1;
      return new Date(a.lastAssignedAt || 0).getTime() - new Date(b.lastAssignedAt || 0).getTime();
    });

    const agent = assignmentPool[0];
    const agentHasFreshGps = hasFreshGps(agent);
    const now = new Date();
    order.assignedAgentId = agent.id;
    order.assignmentOfferedAt = now.toISOString();
    order.assignmentExpiresAt = new Date(now.getTime() + 75 * 1000).toISOString();
    order.pickupVerificationCode = createPickupVerificationCode();
    order.pickupCodeAttempts = 0;
    order.pickupCodeLocked = false;
    order.pickupCodeVerifiedAt = null;
    order.offeredAgentIds = [...tried, agent.id];
    order.updatedAt = now.toISOString();
    order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
    order.statusHistory.push({ status: "Delivery assignment offered", at: now.toISOString(), by: "system" });
    agent.activeOrderId = order.id;
    agent.lastAssignedAt = now.toISOString();
    busyAgentIds.add(agent.id);
    recordOperationsEvent({ type: "delivery_assignment_offered", entityType: "order", entityId: order.id, entityName: order.restaurantName || "Order", orderId: order.id, actorRole: "system", actorId: "auto-dispatch", details: "Pickup offer sent to " + agent.name + (hasTargetCoords && agentHasFreshGps ? " as the nearest eligible agent." : " using fair-rotation fallback because pickup or live GPS data was unavailable.") });

    const deliveryDestination = String(order.hostel || order.deliveryLocation?.hostel || "Address not provided");
    const destinationLatitude = Number(order.deliveryLocation?.latitude);
    const destinationLongitude = Number(order.deliveryLocation?.longitude);
    const hasDestinationPin = order.deliveryLocation?.latitude !== null && order.deliveryLocation?.latitude !== undefined &&
      order.deliveryLocation?.longitude !== null && order.deliveryLocation?.longitude !== undefined &&
      Number.isFinite(destinationLatitude) && Number.isFinite(destinationLongitude) &&
      Math.abs(destinationLatitude) <= 90 && Math.abs(destinationLongitude) <= 180;
    const destinationMap = hasDestinationPin
      ? ` Map: https://maps.google.com/?q=${destinationLatitude},${destinationLongitude}.`
      : "";
    createNotification({ role: "agent", agentId: agent.id }, "Pickup request — 75 seconds to accept",
      `Order ${order.id} is ready for pickup at ${order.restaurantName}. DELIVERY DESTINATION: ${deliveryDestination}.${destinationMap} Review the destination before accepting. Accept within 75 seconds or it will be offered to another agent.`, order.id);
    createNotification({ role: "student", username: order.customerPhone }, "Finding a delivery agent",
      `A pickup request for order ${order.id} has been sent to ${agent.name}.`, order.id);
    createNotification({ role: "admin" }, "Pickup request sent",
      `${agent.name} has 75 seconds to accept order ${order.id}.`, order.id);
    if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, "Delivery agent notified", `${agent.name} has 75 seconds to accept pickup for ${order.id}.`, order.id);
    else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, "Delivery agent notified", `${agent.name} has 75 seconds to accept pickup for ${order.id}.`, order.id);
    changed = true;
  }

  if (changed) {
    saveAgentRecords(records);
    saveOrders(orders);
    agents = records.map(record => ({
      id: record.id, name: record.name, username: record.username,
      online: Boolean(record.online), activeOrderId: record.activeOrderId || null,
      createdAt: record.createdAt || null
    }));
  }
  return changed;
}

// If an agent does not accept within 75 seconds, release the order and offer it
// to the next available agent. Starting delivery counts as accepting the offer.
function expireUnacceptedOffers() {
  const orders = readOrders();
  const records = readAgentRecords();
  const now = Date.now();
  let ordersChanged = false;
  let agentsChanged = false;

  for (const order of orders) {
    if (order.status !== "Ready for pickup" || !order.assignedAgentId ||
        !order.assignmentExpiresAt || order.assignmentAcceptedAt) continue;
    if (new Date(order.assignmentExpiresAt).getTime() > now) continue;

    const previousAgentId = order.assignedAgentId;
    const previousAgent = records.find(agent => agent.id === previousAgentId);
    if (previousAgent && previousAgent.activeOrderId === order.id) {
      previousAgent.activeOrderId = null;
      agentsChanged = true;
    }
    createNotification({ role: "agent", agentId: previousAgentId }, "Pickup request expired",
      `The 75-second window for order ${order.id} expired. The order will be offered to another agent.`, order.id);
    recordOperationsEvent({ type: "delivery_assignment_expired", entityType: "order", entityId: order.id, entityName: order.restaurantName || "Order", orderId: order.id, actorRole: "system", actorId: "auto-dispatch", details: "The 75-second pickup offer expired for agent " + previousAgentId + ". The order was released for reassignment." });
    order.assignedAgentId = null;
    order.assignmentExpiresAt = null;
    order.pickupVerificationCode = null;
    order.pickupCodeAttempts = 0;
    order.pickupCodeLocked = false;
    order.pickupCodeVerifiedAt = null;
    order.updatedAt = new Date().toISOString();
    order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
    order.statusHistory.push({ status: "Pickup offer expired", at: order.updatedAt, by: "system" });
    ordersChanged = true;
  }

  if (agentsChanged) {
    saveAgentRecords(records);
    agents = records.map(record => ({
      id: record.id, name: record.name, username: record.username,
      online: Boolean(record.online), activeOrderId: record.activeOrderId || null,
      createdAt: record.createdAt || null
    }));
  }
  if (ordersChanged) saveOrders(orders);
  if (ordersChanged) assignReadyOrders();
}

// Bank-transfer payment IDs are valid for five minutes. Unpaid requests without a
// submitted receipt are cancelled automatically and require a fresh checkout.
function expireUnpaidBankTransferRequests(now = Date.now()) {
  const orders = readOrders();
  let changed = false;
  for (const order of orders) {
    if (order.paymentMethod !== "bank_transfer" || order.status !== "Awaiting payment" ||
        order.paymentReceiptEncrypted || order.transactionReference || isVerifiedOrderPayment(order)) continue;
    const createdAt = Date.parse(order.createdAt || "");
    const expiresAt = Date.parse(order.paymentExpiresAt || "") ||
      (Number.isFinite(createdAt) ? createdAt + 5 * 60 * 1000 : NaN);
    if (!Number.isFinite(expiresAt)) continue;
    if (!order.paymentExpiresAt) order.paymentExpiresAt = new Date(expiresAt).toISOString();
    if (expiresAt > now) continue;
    const expiredAt = new Date(now).toISOString();
    order.status = "Cancelled";
    order.paymentStatus = "Payment request expired — unpaid";
    order.paymentRequestExpiredAt = expiredAt;
    order.cancelledAt = expiredAt;
    order.updatedAt = expiredAt;
    order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
    order.statusHistory.push({ status: "Cancelled", at: expiredAt, by: "system", reason: "The five-minute bank-transfer payment window expired before a receipt was submitted." });
    createNotification({ role: "student", username: order.customerPhone }, "Payment request expired",
      "Your payment ID " + order.id + " expired after five minutes because no transfer receipt was submitted. Please place a new order to receive a new payment ID.", order.id);
    if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, "Unpaid order expired",
      "Payment request " + order.id + " expired without a transfer receipt. The order was cancelled.", order.id);
    else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, "Unpaid order expired",
      "Payment request " + order.id + " expired without a transfer receipt. The order was cancelled.", order.id);
    changed = true;
  }
  if (changed) saveOrders(orders);
  return changed;
}

setInterval(() => {
  try {
    expireUnpaidBankTransferRequests();
    expireUnacceptedOffers();
  } catch (error) { console.error("Order expiry check failed:", error.message); }
}, 5000);

// Admin can override an agent's availability and trigger assignment when enabling them.
app.patch("/api/admin/agents/:id/availability", requireRole("admin"), (req, res) => {
  if (typeof req.body.online !== "boolean") return res.status(400).json({ error: "Choose online or offline." });
  if (req.body.online === true && globalOperationsAreOffline()) return res.status(423).json({ error: "Global offline mode is active. Only the Ultimate Admin can restore operations." });
  try {
    const records = readAgentRecords();
    const agent = records.find(item => item.id === req.params.id);
    if (!agent) return res.status(404).json({ error: "Delivery agent not found." });
    const wasOnline = Boolean(agent.online);
    agent.online = req.body.online;
    agent.availabilityUpdatedAt = new Date().toISOString();
    if (wasOnline !== agent.online) recordOperationsEvent({ type: agent.online ? "agent_online" : "agent_offline", entityType: "agent", entityId: agent.id, entityName: agent.name, actorRole: req.account.role, actorId: req.account.username, details: agent.name + (agent.online ? " went online." : " went offline.") });
    // Do not retain a live location after an agent goes offline.
    if (!agent.online) {
      agent.latitude = null;
      agent.longitude = null;
      agent.locationUpdatedAt = null;
    }
    saveAgentRecords(records);
    agents = records.map(record => ({ id: record.id, name: record.name, username: record.username, agentType: record.agentType || "leg", gender: record.gender || "", online: Boolean(record.online), activeOrderId: record.activeOrderId || null, createdAt: record.createdAt || null }));
    if (agent.online) assignReadyOrders();
    res.json({ id: agent.id, online: agent.online, activeOrderId: agent.activeOrderId || null });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not update agent availability." });
  }
});

// An agent can view only their own availability and active assignment metadata.
app.get("/api/agents/me", requireRole("agent"), (req, res) => {
  try {
    const agent = readAgentRecords().find(item => item.id === req.account.agentId);
    if (!agent) return res.status(404).json({ error: "Agent account not found." });
    const successfulDeliveries = readOrders().filter(order =>
      String(order.assignedAgentId || "") === String(agent.id) && order.status === "Completed"
    ).length;
    res.json({
      id: agent.id,
      name: agent.name,
      username: agent.username,
      online: Boolean(agent.online),
      activeOrderId: agent.activeOrderId || null,
      globalOffline: globalOperationsAreOffline(),
      successfulDeliveries
    });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not load agent profile." });
  }
});

// Agent explicitly accepts a pickup offer within its 75-second window.
app.post("/api/agent/assignments/:id/accept", requireRole("agent"), (req, res) => {
  try {
    const orders = readOrders();
    const order = orders.find(item => item.id === req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found." });
    if (globalOperationsAreOffline() && !order.assignmentAcceptedAt) return res.status(423).json({ error: "ChowOnCampus is globally offline. Unaccepted pickup offers are paused; only deliveries already accepted before the shutdown may continue." });
    if (order.assignedAgentId !== req.account.agentId || order.status !== "Ready for pickup") {
      return res.status(409).json({ error: "This pickup offer is no longer assigned to you." });
    }
    if (!order.assignmentExpiresAt || new Date(order.assignmentExpiresAt).getTime() <= Date.now()) {
      expireUnacceptedOffers();
      return res.status(409).json({ error: "The 75-second window expired. The order may have been offered to another agent." });
    }
    order.assignmentAcceptedAt = new Date().toISOString();
    order.assignmentExpiresAt = null;
    if (!order.pickupVerificationCode) order.pickupVerificationCode = createPickupVerificationCode();
    order.pickupCodeAttempts = 0;
    order.pickupCodeLocked = false;
    order.updatedAt = order.assignmentAcceptedAt;
    order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
    order.statusHistory.push({ status: "Delivery assignment accepted", at: order.assignmentAcceptedAt, by: "agent" });
    recordOperationsEvent({ type: "delivery_assignment_accepted", entityType: "order", entityId: order.id, entityName: order.restaurantName || "Order", orderId: order.id, actorRole: "agent", actorId: req.account.username, details: "Assigned agent accepted the pickup offer." });
    saveOrders(orders);
    if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, "Delivery agent accepted", `The delivery agent accepted pickup for ${order.id} and is heading to collect it.`, order.id);
    else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, "Delivery agent accepted", `The delivery agent accepted pickup for ${order.id} and is heading to collect it.`, order.id);
    createNotification({ role: "student", username: order.customerPhone }, "Delivery agent accepted",
      `Your delivery agent accepted order ${order.id} and is heading to the restaurant.`, order.id);
    res.json({ ok: true, message: "Pickup accepted. Head to the restaurant." });
  } catch (error) {
    res.status(500).json({ error: "Could not accept this pickup offer." });
  }
});

// Agents can update their current GPS position so pickup offers can be sorted by distance.
app.patch("/api/agent/location", requireRole("agent"), (req, res) => {
  const latitude = Number(req.body.latitude);
  const longitude = Number(req.body.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return res.status(400).json({ error: "Provide valid GPS coordinates." });
  }
  try {
    const records = readAgentRecords();
    const agent = records.find(item => item.id === req.account.agentId);
    if (!agent) return res.status(404).json({ error: "Agent account not found." });
    agent.latitude = latitude;
    agent.longitude = longitude;
    agent.locationUpdatedAt = new Date().toISOString();
    saveAgentRecords(records);
    // A newly received GPS fix may make this agent eligible for a waiting order.
    assignReadyOrders();
    res.json({ ok: true, message: "Agent location updated." });
  } catch (error) {
    res.status(500).json({ error: "Could not update agent location." });
  }
});

// An agent can change only their own availability. Going online triggers assignment.
app.patch("/api/agent/availability", requireRole("agent"), (req, res) => {
  if (typeof req.body.online !== "boolean") return res.status(400).json({ error: "Choose online or offline." });
  if (req.body.online === true && globalOperationsAreOffline()) return res.status(423).json({ error: "ChowOnCampus is globally offline. Only the Ultimate Admin can restore operations." });
  try {
    const records = readAgentRecords();
    const agent = records.find(item => item.id === req.account.agentId);
    if (!agent) return res.status(404).json({ error: "Agent account not found." });
    const wasOnline = Boolean(agent.online);
    agent.online = req.body.online;
    agent.availabilityUpdatedAt = new Date().toISOString();
    if (wasOnline !== agent.online) recordOperationsEvent({ type: agent.online ? "agent_online" : "agent_offline", entityType: "agent", entityId: agent.id, entityName: agent.name, actorRole: "agent", actorId: req.account.username, details: agent.name + (agent.online ? " went online." : " went offline.") });
    // Do not keep or expose a live GPS fix after the agent goes offline.
    if (!agent.online) {
      agent.latitude = null;
      agent.longitude = null;
      agent.locationUpdatedAt = null;
    }
    saveAgentRecords(records);
    agents = records.map(record => ({ id: record.id, name: record.name, username: record.username, agentType: record.agentType || "leg", gender: record.gender || "", online: Boolean(record.online), activeOrderId: record.activeOrderId || null, createdAt: record.createdAt || null }));
    if (agent.online) assignReadyOrders();
    res.json({ online: agent.online, activeOrderId: agent.activeOrderId || null });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not update availability." });
  }
});

// Ultimate Admin can reset a locked pickup verification after confirming the restaurant/agent situation.
app.post("/api/superadmin/orders/:id/pickup-verification/reset", requireSuperAdmin, (req, res) => {
  const orders = readOrders();
  const order = orders.find(item => item.id === req.params.id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.status !== "Ready for pickup" || !order.assignedAgentId) return res.status(409).json({ error: "Pickup verification can only be reset for an order currently assigned and waiting at the restaurant." });
  order.pickupVerificationCode = createPickupVerificationCode();
  order.pickupCodeAttempts = 0;
  order.pickupCodeLocked = false;
  order.pickupCodeVerifiedAt = null;
  order.updatedAt = new Date().toISOString();
  saveOrders(orders);
  if (order.merchantType === "business") createNotification({ role: "business", businessId: order.businessId }, "Pickup code reset", "Ultimate Admin reset the pickup code for order " + order.id + ". Refresh your dashboard to see the new code.", order.id);
  else createNotification({ role: "restaurant", restaurantId: order.restaurantId }, "Pickup code reset", "Ultimate Admin reset the pickup code for order " + order.id + ". Refresh your dashboard to see the new code.", order.id);
  createNotification({ role: "agent", agentId: order.assignedAgentId }, "Pickup verification reset", "The pickup verification for order " + order.id + " was reset by Ultimate Admin. Ask the restaurant for the new code.", order.id);
  recordOperationsEvent({ type: "pickup_verification_reset", entityType: "order", entityId: order.id, entityName: order.restaurantName || "Order", orderId: order.id, actorRole: "ultimate_admin", actorId: req.account.username, details: "Pickup verification code was reset after an admin review." });
  return res.json({ ok: true, message: "Pickup verification reset. The restaurant can now share the new one-time code with the assigned agent." });
});

// Admin assigns delivery agent
app.patch("/api/orders/:id/assign", requireRole("admin"), (req, res) => {
  try {
    if (globalOperationsAreOffline()) return res.status(423).json({ error: "Global offline mode is active. New delivery assignments are paused." });
    const agentId = req.body.agentId;

    if (!agents.some(agent => agent.id === agentId)) {
      return res.status(400).json({
        error: "Choose a valid delivery agent."
      });
    }

    const orders = readOrders();
    const order = orders.find(o => o.id === req.params.id);

    if (!order) {
      return res.status(404).json({ error: "Order not found." });
    }

    if (order.status === "Completed") {
      return res.status(400).json({
        error: "Completed orders cannot be reassigned."
      });
    }

    order.assignedAgentId = agentId;
    saveOrders(orders);
    const assignedAgent = agents.find(agent => agent.id === agentId);
    createNotification({ role: "agent", agentId }, "Delivery assigned", `You have been assigned order ${order.id}.`, order.id);
    createNotification({ role: "student", username: order.customerPhone }, "Delivery agent assigned", `${assignedAgent?.name || "A delivery agent"} has been assigned to your order.`, order.id);
    createNotification({ role: "admin" }, "Delivery agent assigned", `${assignedAgent?.name || agentId} was assigned to ${order.id}.`, order.id);

    res.json({ order: publicOrder(order) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Role-based order status updates
app.patch("/api/orders/:id/status", requireLogin, (req, res) => {
  try {
    const allowedStatuses = [
      "Awaiting payment",
      "Confirmed",
      "Preparing",
      "Ready for pickup",
      "Out for delivery",
      "Completed",
      "Cancelled"
    ];

    const newStatus = req.body.status;

    if (!allowedStatuses.includes(newStatus)) {
      return res.status(400).json({ error: "Invalid order status." });
    }

    const orders = readOrders();
    const order = orders.find(o => o.id === req.params.id);

    if (!order) {
      return res.status(404).json({ error: "Order not found." });
    }
    if (order.paymentMethod === "foodback" && order.status === "Awaiting admin approval") {
      return res.status(403).json({ error: "FoodBack orders must be approved or rejected by the ultimate admin before fulfilment." });
    }

    const role = req.account.role;

    if (role === "business") {
      const business = readOtherBusinesses().find(item => item.id === req.account.businessId);
      if (!business || business.status !== "approved" || business.suspended || (false)) return res.status(403).json({ error: "Your business is not approved or is not configured for the selected payment method." });
      if (order.merchantType !== "business" || order.businessId !== req.account.businessId) return res.status(403).json({ error: "This order belongs to another business." });
      if (!["Confirmed", "Preparing", "Ready for pickup", "Cancelled"].includes(newStatus)) return res.status(403).json({ error: "Businesses cannot set that status." });
    } else if (role === "restaurant") {
      if (!vendorIsApproved(req.account.restaurantId)) return res.status(403).json({ error: "Your restaurant must pass vendor verification before it can accept or manage orders." });
      if (order.restaurantId !== req.account.restaurantId) {
        return res.status(403).json({
          error: "This order belongs to another restaurant."
        });
      }

      if (!["Confirmed", "Preparing", "Ready for pickup", "Cancelled"].includes(newStatus)) {
        return res.status(403).json({
          error: "Restaurants cannot set that status."
        });
      }
    } else if (role === "agent") {
      if (order.assignedAgentId !== req.account.agentId) {
        return res.status(403).json({
          error: "This order is not assigned to you."
        });
      }

      if (newStatus === "Out for delivery") {
        if (order.status !== "Ready for pickup" || !order.assignmentAcceptedAt) {
          return res.status(409).json({ error: "Accept this pickup assignment before confirming collection." });
        }
        if (order.pickupCodeLocked) return res.status(423).json({ error: "Pickup verification is locked after repeated incorrect codes. Contact the Ultimate Admin." });
        if (!order.pickupVerificationCode) {
          order.pickupVerificationCode = createPickupVerificationCode();
          order.pickupCodeAttempts = 0;
          saveOrders(orders);
          return res.status(409).json({ error: "A new pickup verification code has been generated. Ask the restaurant to refresh its dashboard and provide the code." });
        }
        const submittedPickupCode = String(req.body.pickupVerificationCode || "").trim().toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(submittedPickupCode)) return res.status(400).json({ error: "Enter the six-character pickup verification code shown by the restaurant." });
        const expectedPickupCode = Buffer.from(String(order.pickupVerificationCode), "utf8");
        const suppliedPickupCode = Buffer.from(submittedPickupCode, "utf8");
        const pickupMatches = expectedPickupCode.length === suppliedPickupCode.length && crypto.timingSafeEqual(expectedPickupCode, suppliedPickupCode);
        if (!pickupMatches) {
          order.pickupCodeAttempts = (Number(order.pickupCodeAttempts) || 0) + 1;
          if (order.pickupCodeAttempts >= 5) {
            order.pickupCodeLocked = true;
            recordOperationsEvent({ type: "pickup_verification_code_locked", entityType: "order", entityId: order.id, entityName: order.restaurantName || "Order", orderId: order.id, actorRole: "agent", actorId: req.account.username, details: "Pickup verification locked after five incorrect codes. No code value was recorded." });
          }
          saveOrders(orders);
          return res.status(order.pickupCodeLocked ? 423 : 403).json({ error: order.pickupCodeLocked ? "Too many incorrect pickup codes. Contact the Ultimate Admin." : "That pickup code is incorrect. Ask the restaurant to confirm the code.", attemptsRemaining: Math.max(0, 5 - order.pickupCodeAttempts) });
        }
        order.pickupCodeVerifiedAt = new Date().toISOString();
        order.pickupCodeVerifiedBy = req.account.agentId;
        order.pickupVerificationCode = null;
        recordOperationsEvent({ type: "restaurant_pickup_verified", entityType: "order", entityId: order.id, entityName: order.restaurantName || "Order", orderId: order.id, actorRole: "agent", actorId: req.account.username, details: "Assigned agent verified the restaurant pickup code before leaving with the order." });
      }
      if (newStatus === "Completed" && order.status !== "Out for delivery") {
        return res.status(400).json({ error: "Confirm delivery only after the order is marked Out for delivery." });
      }
      if (newStatus === "Completed") {
        if (!order.deliveryCode) {
          order.deliveryCode = createDeliveryCode(); order.deliveryCodeAttempts = 0; order.deliveryCodeLocked = false; saveOrders(orders);
          return res.status(409).json({ error: "A handover code has been created. Ask the student to check their order dashboard, then enter it." });
        }
        if (order.deliveryCodeLocked) return res.status(423).json({ error: "This handover code is locked after too many incorrect attempts. Contact the administrator." });
        const submittedCode = String(req.body.deliveryCode || "").trim().toUpperCase();
        if (!/^[A-Z0-9]{4}$/.test(submittedCode)) return res.status(400).json({ error: "Enter the four-character handover code before confirming delivery." });
        const expected = Buffer.from(String(order.deliveryCode), "utf8");
        const supplied = Buffer.from(submittedCode, "utf8");
        const matches = expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
        if (!matches) {
          order.deliveryCodeAttempts = (Number(order.deliveryCodeAttempts) || 0) + 1;
          if (order.deliveryCodeAttempts >= 5) {
            order.deliveryCodeLocked = true;
            recordOperationsEvent({
              type: "delivery_handover_code_locked", entityType: "order", entityId: order.id,
              entityName: order.restaurantName || "Order", orderId: order.id,
              actorRole: "agent", actorId: req.account.username,
              details: "Handover code locked after five incorrect attempts. No code value was recorded."
            });
          }
          saveOrders(orders);
          return res.status(order.deliveryCodeLocked ? 423 : 403).json({ error: order.deliveryCodeLocked ? "Too many incorrect codes. Handover is locked; contact the administrator." : "That handover code is incorrect. Ask the student to confirm it and try again.", attemptsRemaining: Math.max(0, 5 - order.deliveryCodeAttempts) });
        }
        order.deliveryCodeVerifiedAt = new Date().toISOString();
        recordOperationsEvent({
          type: "delivery_handover_code_verified", entityType: "order", entityId: order.id,
          entityName: order.restaurantName || "Order", orderId: order.id,
          actorRole: "agent", actorId: req.account.username,
          details: "Assigned agent successfully verified the student's handover code."
        });
        order.deliveryCode = null;
      }

      if (!["Out for delivery", "Completed"].includes(newStatus)) {
        return res.status(403).json({
          error: "Delivery agents cannot set that status."
        });
      }
    } else if (role !== "admin") {
      return res.status(403).json({
        error: "You don't have permission to update orders."
      });
    }

    if (order.status === "Completed" && newStatus !== "Completed") {
      return res.status(400).json({
        error: "Completed orders cannot be reopened in this demo."
      });
    }

    // Fulfilment requires a verified payment state.
    if (
      newStatus !== "Cancelled" &&
      !isVerifiedOrderPayment(order)
    ) {
      return res.status(400).json({
        error: "This order is unpaid. Complete and verify payment before fulfilment."
      });
    }

    const previousStatus = order.status;
    if (order.status !== newStatus) {
      const changedAt = new Date().toISOString();
      order.status = newStatus;
      order.updatedAt = changedAt;
      order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [{ status: previousStatus, at: order.createdAt, by: "system" }];
      order.statusHistory.push({ status: newStatus, at: changedAt, by: req.account.role });
      const statusReason = String(req.body.cancellationReason || req.body.reason || "").trim().slice(0, 1000);
      if (newStatus === "Cancelled" && statusReason) order.cancellationReason = statusReason;
      recordOperationsEvent({ type: "order_status_changed", entityType: "order", entityId: order.id, entityName: order.restaurantName || "Order", orderId: order.id, actorRole: req.account.role, actorId: req.account.username, details: "Order status changed from " + previousStatus + " to " + newStatus + (statusReason ? ". Reason: " + statusReason : ".") });
    }

    if (newStatus === "Completed" && !order.foodbackRewardsProcessedAt) {
      order.deliveredAt = order.deliveredAt || new Date().toISOString();
      order.completedAt = order.completedAt || order.deliveredAt;
      awardFoodBackForCompletedOrder(order);
    }

    // Delivery chat stays available for 30 seconds after successful delivery,
    // then its messages are removed on the next chat request.
    if (newStatus === "Cancelled") {
      delete order.chatMessages;
      order.deliveryCode = null;
      order.deliveryCodeInvalidatedAt = new Date().toISOString();
    }

    // Starting delivery accepts the 75-second pickup offer.
    if (newStatus === "Out for delivery" && order.assignedAgentId === req.account.agentId) {
      order.assignmentExpiresAt = null;
    }

    // Stamp completion once, for restaurant history, ratings and agent earnings.
    if (newStatus === "Completed" && previousStatus !== "Completed") {
      const deliveredAt = new Date().toISOString();
      order.completedAt = deliveredAt;
      order.deliveredAt = deliveredAt;
      if (!order.agentEarningsRecorded) {
        order.agentEarningsRecorded = true;
        order.agentEarnings = AGENT_EARNING_PER_DELIVERY;
      }
    }

    saveOrders(orders);
    if (previousStatus !== newStatus) notifyOrderStatusChanged(order, previousStatus, newStatus);
    if (newStatus === "Ready for pickup") assignReadyOrders();
    if (newStatus === "Completed" || newStatus === "Cancelled") {
      const records = readAgentRecords();
      const assigned = records.find(agent => agent.id === order.assignedAgentId);
      if (assigned) {
        assigned.activeOrderId = null;
        saveAgentRecords(records);
        agents = records.map(record => ({ id: record.id, name: record.name, username: record.username, agentType: record.agentType || "leg", gender: record.gender || "", online: Boolean(record.online), activeOrderId: record.activeOrderId || null, createdAt: record.createdAt || null }));
      }
      assignReadyOrders();
    }
    res.json({ order: publicOrder(order) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Monthly delivery earnings and payment history. Amounts are calculated from completed deliveries,
// while payout records are written only by an administrator and persist in PostgreSQL-backed app storage.
function normalizeEarningsMonth(value) {
  const input = typeof value === "string" ? value : "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input)) return null;
  const [year, month] = input.split("-").map(Number);
  if (year < 2020 || year > 2100) return null;
  return { key: input, year, monthIndex: month - 1 };
}

function monthlyAgentEarnings(orders, agentId, monthInfo) {
  const completed = orders.filter(order => {
    if (String(order.assignedAgentId || "") !== String(agentId) || !order.agentEarningsRecorded || !order.completedAt) return false;
    const date = new Date(order.completedAt);
    return !Number.isNaN(date.getTime()) && date.getUTCMonth() === monthInfo.monthIndex && date.getUTCFullYear() === monthInfo.year;
  });
  return {
    completedDeliveries: completed.length,
    earned: completed.reduce((sum, order) => sum + Math.max(0, Number(order.agentEarnings ?? AGENT_EARNING_PER_DELIVERY) || 0), 0)
  };
}

function agentPaymentSummary(agentId, monthKey, payments) {
  return payments.filter(payment => String(payment.agentId) === String(agentId) && payment.month === monthKey)
    .reduce((sum, payment) => sum + Math.max(0, Number(payment.amount) || 0), 0);
}

app.get("/api/earnings", requireRole("admin", "agent"), (req, res) => {
  try {
    const now = new Date();
    const defaultMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const monthInfo = normalizeEarningsMonth(req.query.month || defaultMonth);
    if (!monthInfo) return res.status(400).json({ error: "Choose a valid month in YYYY-MM format." });
    const orders = readOrders();
    const payments = readAgentPayments();
    const monthPayments = payments.filter(payment => payment.month === monthInfo.key)
      .sort((a, b) => String(b.paidAt).localeCompare(String(a.paidAt)));

    if (req.account.role === "agent") {
      const agent = readAgentRecords().find(item => item.id === req.account.agentId);
      if (!agent) return res.status(404).json({ error: "Agent account not found." });
      const totals = monthlyAgentEarnings(orders, agent.id, monthInfo);
      const paid = agentPaymentSummary(agent.id, monthInfo.key, payments);
      return res.json({
        month: monthInfo.key,
        agent: { id: agent.id, name: agent.name, ...totals, paid, outstanding: Math.max(0, totals.earned - paid) },
        payments: monthPayments.filter(payment => payment.agentId === agent.id).map(payment => ({
          id: payment.id, month: payment.month, amount: payment.amount, reference: payment.reference || "",
          note: payment.note || "", paidAt: payment.paidAt, paidBy: payment.paidBy
        })),
        note: "Earnings are bookkeeping records. Payments shown here are marked as paid by an administrator."
      });
    }

    const agentsForSummary = readAgentRecords().map(agent => {
      const totals = monthlyAgentEarnings(orders, agent.id, monthInfo);
      const paid = agentPaymentSummary(agent.id, monthInfo.key, payments);
      return { id: agent.id, name: agent.name, username: agent.username, ...totals, paid, outstanding: Math.max(0, totals.earned - paid) };
    }).sort((a, b) => a.name.localeCompare(b.name));

    const paymentRows = monthPayments.map(payment => ({
      id: payment.id, agentId: payment.agentId, agentName: payment.agentName || "Delivery agent",
      month: payment.month, amount: payment.amount, reference: payment.reference || "",
      note: payment.note || "", paidAt: payment.paidAt, paidBy: payment.paidBy
    }));
    res.json({
      month: monthInfo.key,
      agents: agentsForSummary,
      payments: paymentRows,
      totals: {
        completedDeliveries: agentsForSummary.reduce((sum, agent) => sum + agent.completedDeliveries, 0),
        earned: agentsForSummary.reduce((sum, agent) => sum + agent.earned, 0),
        paid: agentsForSummary.reduce((sum, agent) => sum + agent.paid, 0),
        outstanding: agentsForSummary.reduce((sum, agent) => sum + agent.outstanding, 0)
      },
      note: "Record a payout only after the transfer has actually been made. This feature does not send money automatically."
    });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not load monthly agent earnings." });
  }
});

app.post("/api/admin/agent-payments", requireRole("admin"), (req, res) => {
  try {
    const agentId = String(req.body.agentId || "").trim();
    const monthInfo = normalizeEarningsMonth(req.body.month);
    if (!agentId) return res.status(400).json({ error: "Choose a delivery agent." });
    if (!monthInfo) return res.status(400).json({ error: "Choose a valid month in YYYY-MM format." });

    const agent = readAgentRecords().find(item => item.id === agentId);
    if (!agent) return res.status(404).json({ error: "Delivery agent not found." });

    const orders = readOrders();
    const payments = readAgentPayments();
    const totals = monthlyAgentEarnings(orders, agentId, monthInfo);
    const paid = agentPaymentSummary(agentId, monthInfo.key, payments);
    const outstanding = Math.max(0, totals.earned - paid);
    const amount = req.body.amount === undefined || req.body.amount === "" ? outstanding : Number(req.body.amount);
    const reference = String(req.body.reference || "").trim().slice(0, 120);
    const note = String(req.body.note || "").trim().slice(0, 300);

    if (!Number.isSafeInteger(amount) || amount <= 0) return res.status(400).json({ error: "Enter a whole-number payout amount greater than ₦0." });
    if (amount > outstanding) return res.status(400).json({ error: `Payout exceeds the outstanding balance of ₦${outstanding.toLocaleString("en-NG")}.` });
    if (outstanding <= 0) return res.status(409).json({ error: "There is no unpaid balance for this agent in that month." });

    const payment = {
      id: "PAY-" + crypto.randomBytes(6).toString("hex").toUpperCase(),
      agentId: agent.id,
      agentName: agent.name,
      month: monthInfo.key,
      amount,
      reference,
      note,
      paidAt: new Date().toISOString(),
      paidBy: req.account.username
    };
    payments.unshift(payment);
    saveAgentPayments(payments);
    createNotification(
      { role: "agent", agentId: agent.id },
      "Monthly earnings payment recorded",
      `An administrator recorded a ₦${amount.toLocaleString("en-NG")} payment for ${monthInfo.key}.${reference ? " Reference: " + reference + "." : ""}`
    );
    res.status(201).json({
      payment: { id: payment.id, agentId: payment.agentId, agentName: payment.agentName, month: payment.month, amount: payment.amount, reference: payment.reference, note: payment.note, paidAt: payment.paidAt, paidBy: payment.paidBy },
      message: "Payment record saved. This records a payment; it does not transfer money."
    });
  } catch (error) {
    res.status(500).json({ error: error.message || "Could not record the agent payment." });
  }
});


// -----------------------------------------------------------------------------
// ChowOnCampus Ads — Ultimate Admin-managed campus advertising MVP.
// Payments are recorded manually; this feature does not charge customers.
// -----------------------------------------------------------------------------
const CAMPUS_ADS_FILE = path.join(__dirname, "campus-ads.json");
function readCampusAds() { return readStoredJson(CAMPUS_ADS_FILE, []); }
function saveCampusAds(items) { saveStoredJson(CAMPUS_ADS_FILE, items.slice(0, 2000)); }
const CAMPUS_AD_PACKAGES = Object.freeze({
  starter: { days: 3, price: 2000 },
  basic: { days: 7, price: 4000 },
  growth: { days: 14, price: 7000 },
  premium: { days: 30, price: 12000 }
});
const CAMPUS_POPUP_AD_PACKAGES = Object.freeze({
  starter: { days: 3, price: 7000 },
  basic: { days: 7, price: 15000 },
  growth: { days: 14, price: 25000 },
  premium: { days: 30, price: 40000 }
});
function campusAdIsPremiumAccount(account) {
 if(!account||account.role!=="student")return false;
 const s=findStudentByPhone(account.username);return Boolean(s&&getStudentPremium(s).active);
}
function campusAdPublic(item) {
  return {
    id: item.id, title: item.title, advertiser: item.advertiser,
    type: item.type, description: item.description, imageUrl: item.imageUrl,
    targetUrl: item.targetUrl, destinationType: item.destinationType || "external", packageKey: item.packageKey,
    placement: item.placement === "popup" ? "popup" : "dashboard",
    startsAt: item.startsAt, endsAt: item.endsAt
  };
}
function campusAdIsLive(item, now = Date.now()) {
  return item.status === "active" && item.paymentReceived === true &&
    Number.isFinite(new Date(item.startsAt).getTime()) &&
    Number.isFinite(new Date(item.endsAt).getTime()) &&
    now >= new Date(item.startsAt).getTime() && now < new Date(item.endsAt).getTime();
}
function safeHttpsUrl(value, required = false) {
  const raw = String(value || "").trim();
  if (!raw && !required) return "";
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch { return null; }
}
function safeCampusAdImage(value) {
  const raw = String(value || "").trim();
  if (/^https:\/\//i.test(raw)) return safeHttpsUrl(raw, true);
  const match = raw.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i);
  if (!match) return null;
  const bytes = Buffer.from(match[2], "base64");
  if (!bytes.length || bytes.length > 1024 * 1024 || bytes.toString("base64").replace(/=+$/, "") !== match[2].replace(/=+$/, "")) return null;
  return raw;
}

app.get("/api/restaurant/ads", requireRole("restaurant"), (req, res) => {
 const restaurant=restaurants.find(item=>item.id===req.account.restaurantId);
 if(!restaurant)return res.status(404).json({error:"Restaurant account not found."});
 const ads=readCampusAds().filter(item=>item.submittedByRestaurantId===restaurant.id).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).map(item=>({id:item.id,title:item.title,description:item.description,imageUrl:item.imageUrl,targetUrl:item.targetUrl,destinationType:item.destinationType,packageKey:item.packageKey,days:item.days,price:item.price,startsAt:item.startsAt,endsAt:item.endsAt,status:item.status,paymentReceived:item.paymentReceived===true,createdAt:item.createdAt,updatedAt:item.updatedAt}));
 res.setHeader("Cache-Control","no-store, private");res.json({ads,packages:CAMPUS_AD_PACKAGES});
});
app.post("/api/restaurant/ads", requireRole("restaurant"), (req,res)=>{
 const restaurant=restaurants.find(item=>item.id===req.account.restaurantId);
 if(!restaurant)return res.status(404).json({error:"Restaurant account not found."});
 if(!vendorIsApproved(restaurant.id))return res.status(403).json({error:"Complete restaurant verification and receive approval before advertising."});
 const existing=readCampusAds().filter(item=>item.submittedByRestaurantId===restaurant.id);
 if(existing.filter(item=>["pending","approved","active","paused"].includes(item.status)).length>=5)return res.status(409).json({error:"You already have five applications or campaigns awaiting completion."});
 const title=String(req.body.title||"").trim(),description=String(req.body.description||"").trim(),packageKey=String(req.body.packageKey||""),destinationType=String(req.body.destinationType||"internal");
 const imageUrl=safeCampusAdImage(req.body.imageUrl),rawTarget=String(req.body.targetUrl||"").trim();
 const targetUrl=destinationType==="internal"?(/^\/(?!\/)[A-Za-z0-9/_?&=.%#-]*$/.test(rawTarget)?rawTarget:null):safeHttpsUrl(rawTarget,true);
 const pkg=CAMPUS_AD_PACKAGES[packageKey],price=pkg?pkg.price*(destinationType==="external"?2:1):0;
 if(title.length<3||title.length>90)return res.status(400).json({error:"Promotion title must be 3–90 characters."});
 if(description.length>240)return res.status(400).json({error:"Description must be 240 characters or fewer."});
 if(!pkg)return res.status(400).json({error:"Choose an available advertising package."});
 if(!["internal","external"].includes(destinationType))return res.status(400).json({error:"Choose an internal or external destination."});
 if(!imageUrl||!targetUrl)return res.status(400).json({error:destinationType==="internal"?"Provide an HTTPS image link or upload a JPG, PNG or WEBP image (maximum 1 MB), and use a valid ChowOnCampus page path beginning with /.":"Provide an HTTPS image link or upload a JPG, PNG or WEBP image (maximum 1 MB), and use a valid HTTPS external website."});
 const now=new Date(),startsAtInput=req.body.startsAt?new Date(req.body.startsAt):now;
 if(!Number.isFinite(startsAtInput.getTime())||startsAtInput.getTime()<now.getTime()-5*60*1000)return res.status(400).json({error:"Choose a valid campaign start time."});
 const ad={id:"AD-"+crypto.randomBytes(5).toString("hex").toUpperCase(),title,advertiser:restaurant.name,type:"restaurant",description,imageUrl,targetUrl,destinationType,packageKey,days:pkg.days,price,startsAt:startsAtInput.toISOString(),endsAt:new Date(startsAtInput.getTime()+pkg.days*86400000).toISOString(),status:"pending",paymentReceived:false,impressions:0,clicks:0,submittedByRestaurantId:restaurant.id,submittedByRestaurantName:restaurant.name,createdAt:now.toISOString(),createdBy:req.account.username,updatedAt:now.toISOString()};
 const ads=readCampusAds();ads.unshift(ad);saveCampusAds(ads);
 res.status(201).json({ad:{id:ad.id,title:ad.title,price:ad.price,status:ad.status},message:"Advertisement application submitted. The Ultimate Admin will review it before payment and activation."});
});

app.get("/api/ads/public", (req, res) => {
  try {
    const now = Date.now();
    const live = readCampusAds().filter(item => campusAdIsLive(item, now));
    const account = getSession(req);
    const premiumStudent = campusAdIsPremiumAccount(account);
    const ads = premiumStudent ? [] : live.filter(item => item.placement !== "popup").map(campusAdPublic);
    const popupAds = account?.role === "student" && !premiumStudent
      ? live.filter(item => item.placement === "popup").map(campusAdPublic)
      : [];
    res.setHeader("Cache-Control", "no-store, private");
    res.json({ ads, popupAds, hideAds: premiumStudent });
  } catch (error) {
    res.status(500).json({ error: "Could not load campus promotions." });
  }
});
const campusAdEventLimits = new Map();
function allowCampusAdEvent(req, key) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
  const bucket = key + ":" + ip;
  const now = Date.now();
  const previous = campusAdEventLimits.get(bucket) || 0;
  if (now - previous < 1000) return false;
  campusAdEventLimits.set(bucket, now);
  if (campusAdEventLimits.size > 5000) {
    for (const [entry, timestamp] of campusAdEventLimits) if (now - timestamp > 10 * 60 * 1000) campusAdEventLimits.delete(entry);
  }
  return true;
}
app.post("/api/ads/:id/impression", (req, res) => {
  if (!allowCampusAdEvent(req, "impression:" + req.params.id)) return res.status(429).json({ error: "Please wait before recording another view." });
  const ads = readCampusAds();
  const ad = ads.find(item => item.id === req.params.id);
  if (!ad || !campusAdIsLive(ad)) return res.status(404).json({ error: "Promotion is not active." });
  ad.impressions = Math.min(1000000000, (Number(ad.impressions) || 0) + 1);
  saveCampusAds(ads);
  res.status(202).json({ ok: true });
});
app.post("/api/ads/:id/click", (req, res) => {
  if (!allowCampusAdEvent(req, "click:" + req.params.id)) return res.status(429).json({ error: "Please wait before recording another click." });
  const ads = readCampusAds();
  const ad = ads.find(item => item.id === req.params.id);
  if (!ad || !campusAdIsLive(ad)) return res.status(404).json({ error: "Promotion is not active." });
  ad.clicks = Math.min(1000000000, (Number(ad.clicks) || 0) + 1);
  saveCampusAds(ads);
  res.status(202).json({ ok: true, targetUrl: ad.targetUrl });
});
app.get("/api/superadmin/ads", requireSuperAdmin, (req, res) => {
  const ads = readCampusAds().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const totals = ads.reduce((sum, ad) => ({
    campaigns: sum.campaigns + 1,
    active: sum.active + (campusAdIsLive(ad) ? 1 : 0),
    impressions: sum.impressions + (Number(ad.impressions) || 0),
    clicks: sum.clicks + (Number(ad.clicks) || 0),
    revenue: sum.revenue + (ad.paymentReceived ? Number(ad.price) || 0 : 0)
  }), { campaigns: 0, active: 0, impressions: 0, clicks: 0, revenue: 0 });
  res.setHeader("Cache-Control", "no-store, private");
  res.json({ ads, totals, packages: CAMPUS_AD_PACKAGES, popupPackages: CAMPUS_POPUP_AD_PACKAGES });
});
app.delete("/api/superadmin/ads/:id", requireSuperAdmin, (req, res) => {
  const ads = readCampusAds();
  const index = ads.findIndex(item => item.id === req.params.id);
  if (index < 0) return res.status(404).json({ error: "Promotion not found." });
  const [ad] = ads.splice(index, 1);
  saveCampusAds(ads);
  recordOperationsEvent({
    type: "campus_ad_deleted",
    entityType: "promotion",
    entityId: ad.id,
    entityName: ad.title,
    actorRole: "ultimate_admin",
    actorId: req.account.username,
    details: "Deleted promotion for " + ad.advertiser + "; status: " + ad.status + "; payment received: " + (ad.paymentReceived ? "yes" : "no") + "; recorded price: " + (Number(ad.price) || 0)
  });
  res.json({ ok: true, message: "Promotion deleted.", deletedId: ad.id });
});
app.post("/api/superadmin/ads", requireSuperAdmin, (req, res) => {
  const title = String(req.body.title || "").trim();
  const advertiser = String(req.body.advertiser || "").trim();
  const type = String(req.body.type || "business").trim();
  const description = String(req.body.description || "").trim();
  const packageKey = String(req.body.packageKey || "");
  const placement = String(req.body.placement || "dashboard");
  const destinationType = String(req.body.destinationType || "external");
  const imageUrl = safeCampusAdImage(req.body.imageUrl);
  const rawTarget = String(req.body.targetUrl || "").trim();
  const targetUrl = destinationType === "internal"
    ? (/^\/(?!\/)[A-Za-z0-9/_?&=.%#-]*$/.test(rawTarget) ? rawTarget : null)
    : safeHttpsUrl(rawTarget, true);
  if (!["dashboard", "popup"].includes(placement)) return res.status(400).json({ error: "Choose dashboard or pop-up placement." });
  const packageSet = placement === "popup" ? CAMPUS_POPUP_AD_PACKAGES : CAMPUS_AD_PACKAGES;
  const pkg = packageSet[packageKey];
  const price = pkg ? pkg.price * (destinationType === "external" ? 2 : 1) : 0;
  if (title.length < 3 || title.length > 90) return res.status(400).json({ error: "Promotion title must be 3–90 characters." });
  if (advertiser.length < 2 || advertiser.length > 100) return res.status(400).json({ error: "Enter an advertiser name (2–100 characters)." });
  if (!["business", "restaurant", "product", "event"].includes(type)) return res.status(400).json({ error: "Choose a valid promotion type." });
  if (description.length > 240) return res.status(400).json({ error: "Description must be 240 characters or fewer." });
  if (!pkg) return res.status(400).json({ error: "Choose one of the available advertising packages." });
  if (!["internal", "external"].includes(destinationType)) return res.status(400).json({ error: "Choose an internal ChowOnCampus page or an external website." });
  if (!imageUrl || !targetUrl) return res.status(400).json({ error: "Provide an HTTPS image link or upload a JPG, PNG or WEBP image (maximum 1 MB), and enter a valid campaign destination." });
  const now = new Date();
  const startsAtInput = req.body.startsAt ? new Date(req.body.startsAt) : now;
  if (!Number.isFinite(startsAtInput.getTime()) || startsAtInput.getTime() < now.getTime() - 5 * 60 * 1000) return res.status(400).json({ error: "Choose a valid start time that is not in the past." });
  const ad = {
    id: "AD-" + crypto.randomBytes(5).toString("hex").toUpperCase(),
    title, advertiser, type, description, imageUrl, targetUrl, destinationType, packageKey, placement,
    days: pkg.days, price, startsAt: startsAtInput.toISOString(),
    endsAt: new Date(startsAtInput.getTime() + pkg.days * 86400000).toISOString(),
    status: "pending", paymentReceived: false, impressions: 0, clicks: 0,
    createdAt: now.toISOString(), createdBy: req.account.username,
    updatedAt: now.toISOString()
  };
  const ads = readCampusAds();
  ads.unshift(ad);
  saveCampusAds(ads);
  res.status(201).json({ ad, message: "Promotion created as pending. Confirm payment before activating it." });
});
app.post("/api/superadmin/ads/:id/payment", requireSuperAdmin, (req, res) => {
  const ads = readCampusAds();
  const ad = ads.find(item => item.id === req.params.id);
  if (!ad) return res.status(404).json({ error: "Promotion not found." });
  if (req.body.received !== true && req.body.received !== false) return res.status(400).json({ error: "Choose whether payment has been received." });
  if (req.body.received === true && ad.submittedByRestaurantId && ad.status !== "approved") return res.status(409).json({ error: "Approve this restaurant application before confirming its payment." });
  ad.paymentReceived = req.body.received;
  ad.paymentConfirmedAt = req.body.received ? new Date().toISOString() : null;
  ad.paymentConfirmedBy = req.body.received ? req.account.username : null;
  if (!ad.paymentReceived && ad.status === "active") ad.status = "paused";
  ad.updatedAt = new Date().toISOString();
  saveCampusAds(ads);
  res.json({ ad, message: ad.paymentReceived ? "Payment marked as received." : "Payment status cleared; any live campaign has been paused." });
});
app.post("/api/superadmin/ads/:id/action", requireSuperAdmin, (req, res) => {
  const action = String(req.body.action || "");
  if (!["approve", "activate", "pause", "reject"].includes(action)) return res.status(400).json({ error: "Choose approve, activate, pause or reject." });
  const ads = readCampusAds();
  const ad = ads.find(item => item.id === req.params.id);
  if (!ad) return res.status(404).json({ error: "Promotion not found." });
  if (action === "approve") {
    if (!ad.submittedByRestaurantId) return res.status(400).json({ error: "Only restaurant-submitted applications need approval." });
    if (ad.status !== "pending") return res.status(409).json({ error: "Only pending restaurant applications can be approved." });
    ad.status = "approved";
    ad.applicationReviewedAt = new Date().toISOString();
    ad.applicationReviewedBy = req.account.username;
  } else if (action === "activate") {
    if (ad.submittedByRestaurantId && ad.status !== "approved") return res.status(409).json({ error: "Approve this restaurant application before activating it." });

    if (!ad.paymentReceived) return res.status(409).json({ error: "Confirm payment before activating this promotion." });
    if (new Date(ad.endsAt).getTime() <= Date.now()) return res.status(409).json({ error: "This campaign's scheduled period has ended. Create a new campaign." });
    ad.status = "active";
  } else ad.status = action === "pause" ? "paused" : "rejected";
  ad.updatedAt = new Date().toISOString();
  ad.updatedBy = req.account.username;
  saveCampusAds(ads);
  res.json({ ad, message: action === "approve" ? "Restaurant advertisement application approved. Confirm payment before activation." : action === "activate" ? "Promotion activated." : action === "pause" ? "Promotion paused." : "Promotion rejected." });
});

// Private, unlisted student walkthrough. The bearer token is stored only in Render's environment.
app.get("/private-student-demo/:token", (req, res) => {
  const expected = Buffer.from(String(process.env.COC_PRIVATE_STUDENT_DEMO_TOKEN || ""));
  const supplied = Buffer.from(String(req.params.token || ""));
  if (!expected.length || supplied.length !== expected.length || !crypto.timingSafeEqual(expected, supplied)) {
    return res.status(404).type("text/plain").send("Not found");
  }
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Referrer-Policy", "no-referrer");
  return res.sendFile(path.join(__dirname, "private-student-demo.html"));
});

// Serve the website for browser routes, while leaving unknown API paths as 404.
app.use((req, res, next) => {
  if (req.method === "GET" && !req.path.startsWith("/api/")) {
    return res.sendFile(path.join(__dirname, "public", "index.html"));
  }

  next();
});


  // FoodBack Exchange foundation. This is a practice-only feature: credits have
  // no cash value, cannot be purchased, transferred, or redeemed for money.
  const FBX_MARKETS_FILE = path.join(__dirname, "foodback-markets.json");
  const FBX_INVENTORY_FILE = path.join(__dirname, "foodback-inventory.json");
  const FBX_TICKETS_FILE = path.join(__dirname, "foodback-tickets.json");
  const readFbxMarkets = () => readStoredJson(FBX_MARKETS_FILE, []);
  const saveFbxMarkets = value => saveStoredJson(FBX_MARKETS_FILE, value);
  const readFbxInventory = () => readStoredJson(FBX_INVENTORY_FILE, {});
  const saveFbxInventory = value => saveStoredJson(FBX_INVENTORY_FILE, value);
  function applyFoodBackExchangeOrderInventory(order) {
    if (!order || order.merchantType === "business" || !order.restaurantId || !Array.isArray(order.items)) return;
    const paid = isVerifiedOrderPayment(order);
    const cancelled = order.status === "Cancelled";
    if (!paid && !cancelled) return;
    const inventory = readFbxInventory();
    let changed = false;
    const eventTime = order.paidAt || order.updatedAt || order.createdAt || new Date().toISOString();
    for (const line of order.items) {
      const itemId = String(line.id || line.itemId || "").trim();
      const quantity = Number(line.qty !== undefined ? line.qty : line.quantity);
      if (!itemId || itemId === "takeaway-packaging" || !Number.isSafeInteger(quantity) || quantity < 1) continue;
      const key = String(order.restaurantId) + ":" + itemId;
      const record = inventory[key] || { quantity: null, events: [], processedOrderIds: [] };
      record.events = Array.isArray(record.events) ? record.events : [];
      record.processedOrderIds = Array.isArray(record.processedOrderIds) ? record.processedOrderIds : [];
      const alreadyApplied = record.processedOrderIds.includes(String(order.id));
      const reversal = record.events.some(event => event.orderId === order.id && event.type === "order_cancellation_reversal");
      if (paid && !cancelled && !alreadyApplied) {
        const knownBefore = Number.isSafeInteger(record.quantity) ? record.quantity : null;
        const after = knownBefore === null ? null : Math.max(0, knownBefore - quantity);
        record.events.unshift({ id: crypto.randomUUID(), type: "confirmed_order_deduction", orderId: order.id, restaurantId: order.restaurantId, itemId, itemName: String(line.name || line.itemName || "Menu item"), quantity: -quantity, quantityBefore: knownBefore, quantityAfter: after, occurredAt: eventTime, recordedAt: new Date().toISOString(), source: "verified_paid_order" });
        record.processedOrderIds.push(String(order.id));
        record.processedOrderIds = record.processedOrderIds.slice(-5000);
        if (knownBefore !== null) record.quantity = after;
        if (knownBefore !== null && after === 0) record.events.unshift({ id: crypto.randomUUID(), type: "stock_sold_out", orderId: order.id, restaurantId: order.restaurantId, itemId, itemName: String(line.name || line.itemName || "Menu item"), quantityBefore: knownBefore, quantityAfter: 0, occurredAt: eventTime, recordedAt: new Date().toISOString(), source: "verified_paid_order" });
        changed = true;
      } else if (cancelled && alreadyApplied && !reversal) {
        const original = record.events.find(event => event.orderId === order.id && event.type === "confirmed_order_deduction");
        if (original && Number.isSafeInteger(record.quantity)) record.quantity += quantity;
        record.events.unshift({ id: crypto.randomUUID(), type: "order_cancellation_reversal", orderId: order.id, restaurantId: order.restaurantId, itemId, itemName: String(line.name || line.itemName || "Menu item"), quantity, quantityAfter: Number.isSafeInteger(record.quantity) ? record.quantity : null, occurredAt: new Date().toISOString(), recordedAt: new Date().toISOString(), source: "cancelled_order" });
        changed = true;
      }
      if (changed) inventory[key] = record;
    }
    if (changed) saveFbxInventory(inventory);
  }
  function reconcileFoodBackExchangeInventory() {
    for (const order of readOrders()) applyFoodBackExchangeOrderInventory(order);
  }
  const fbxInventoryTimer = setInterval(reconcileFoodBackExchangeInventory, 30000);
  if (typeof fbxInventoryTimer.unref === "function") fbxInventoryTimer.unref();
  const readFbxTickets = () => readStoredJson(FBX_TICKETS_FILE, []);
  const saveFbxTickets = value => saveStoredJson(FBX_TICKETS_FILE, value);
  function settleExpiredPriceMarkets() {
    const markets = readFbxMarkets();
    const priceHistory = readStoredJson(path.join(__dirname, "foodback-price-history.json"), {});
    const inventory = readFbxInventory();
    let changed = false;
    for (const market of markets) {
      if (market.status !== "open" || Date.parse(market.deadline) > Date.now()) continue;
      market.status = "awaiting_result";
      market.closedAt = new Date().toISOString();
      market.resultReviewRequired = true;
      if (market.marketType === "inventory_sellout") {
        const record = inventory[market.restaurantId + ":" + market.itemId];
        if (!record || !Number.isSafeInteger(market.baselineQuantity)) {
          market.settlementNote = "Opening stock data is incomplete. The Ultimate Admin must verify the answer.";
        } else {
          const soldOut = (record.events || []).filter(event => event.type === "stock_sold_out" && Date.parse(event.occurredAt) >= Date.parse(market.baselineCapturedAt) && Date.parse(event.occurredAt) <= Date.parse(market.deadline)).sort((a,b)=>Date.parse(a.occurredAt)-Date.parse(b.occurredAt))[0];
          market.suggestedOutcome = soldOut ? "yes" : "no";
          market.suggestedStockSoldOutAt = soldOut?.occurredAt || null;
          market.suggestionSource = "verified_order_inventory_ledger";
        }
      } else if (["price_direction","price_above","price_below"].includes(market.marketType)) {
        const key = market.restaurantId + ":" + market.itemId;
        const observations = (priceHistory[key] || []).filter(entry => Date.parse(entry.recordedAt) <= Date.parse(market.deadline)).sort((a,b)=>Date.parse(a.recordedAt)-Date.parse(b.recordedAt));
        if (!observations.length) {
          market.settlementNote = "No verified price observation exists at or before the deadline. The Ultimate Admin must verify the answer.";
        } else {
          const finalObservation = observations[observations.length - 1];
          const finalPrice = Number(finalObservation.price), baselinePrice = Number(market.baselinePrice);
          if (!Number.isFinite(finalPrice) || !Number.isFinite(baselinePrice)) {
            market.settlementNote = "Price history contains an invalid value. The Ultimate Admin must verify the answer.";
          } else {
            market.suggestedOutcome = market.marketType === "price_direction"
              ? (finalPrice > baselinePrice ? "rise" : finalPrice < baselinePrice ? "fall" : "unchanged")
              : market.marketType === "price_above"
                ? (finalPrice > Number(market.targetPrice) ? "yes" : "no")
                : (finalPrice < Number(market.targetPrice) ? "yes" : "no");
            market.suggestedFinalPrice = finalPrice;
            market.suggestedFinalPriceRecordedAt = finalObservation.recordedAt;
            market.suggestionSource = "verified_restaurant_menu_price_history";
          }
        }
      }
      changed = true;
    }
    if (changed) saveFbxMarkets(markets);
  }
  const fbxSettlementTimer = setInterval(settleExpiredPriceMarkets, 30000);
  if (typeof fbxSettlementTimer.unref === "function") fbxSettlementTimer.unref();
  const requireUltimateAdmin = (req, res, next) => {
    if (!req.account || req.account.role !== "admin" || !req.account.isSuperAdmin) {
      return res.status(403).json({ error: "Only the Ultimate Admin can manage FoodBack Exchange." });
    }
    next();
  };
  const fbxTicketId = () => "FBX-" + new Date().toISOString().slice(0,10).replace(/-/g,"") + "-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  app.get("/api/foodback-exchange", requireLogin, (req, res) => {
    settleExpiredPriceMarkets();
    const markets = readFbxMarkets();

    const visibleMarkets = markets.filter(m => m.status !== "draft" || req.account.isSuperAdmin).map(m => {
      const picks = Array.isArray(m.predictions) ? m.predictions : [];
      const mine = picks.find(p => p.username === req.account.username);
      const publicMarket = { ...m, predictions: undefined, myPrediction: mine?.selection || null, predictionCount: picks.length };
      if (m.status === "settled") publicMarket.correctPredictionCount = picks.filter(p => p.isCorrect === true).length;
      return publicMarket;
    });
    const tickets = readFbxTickets().filter(t => req.account.isSuperAdmin || t.createdBy === req.account.username);
    res.set("Cache-Control", "no-store, private");
    res.json({ markets: visibleMarkets, tickets: tickets.slice(0,50), isUltimateAdmin: Boolean(req.account.isSuperAdmin), accountRole: req.account.role, practiceOnly: true, note: "Practice-only predictions have no cash value and cannot be purchased, transferred, or redeemed." });
  });
  app.post("/api/superadmin/foodback-exchange/markets", requireRole("admin"), requireUltimateAdmin, (req, res) => {
    const question = String(req.body.question || "").trim();
    const restaurantId = String(req.body.restaurantId || "").trim();
    const itemId = String(req.body.itemId || "").trim();
    const deadline = Date.parse(req.body.deadline || "");
    const marketType = String(req.body.marketType || "binary");
    const allowedTypes = ["binary", "inventory_sellout", "price_direction", "price_above", "price_below"];
    const targetPrice = req.body.targetPrice === undefined || req.body.targetPrice === "" ? null : Number(req.body.targetPrice);
    const restaurant = restaurants.find(r => r.id === restaurantId);
    const item = restaurant?.items?.find(i => i.id === itemId);
    if (question.length < 12 || question.length > 240) return res.status(400).json({ error: "Enter a market question between 12 and 240 characters." });
    if (!restaurant || !item) return res.status(400).json({ error: "Choose a valid restaurant and menu item." });
    if (!allowedTypes.includes(marketType)) return res.status(400).json({ error: "Choose a supported market type." });
    if (marketType === "price_direction" && (!Number.isFinite(Number(item.price)) || Number(item.price) <= 0)) return res.status(400).json({ error: "This menu item has no valid current price to use as a baseline." });
    const openingInventory = readFbxInventory()[restaurantId + ":" + itemId];
    if (marketType === "inventory_sellout" && (!openingInventory || !Number.isSafeInteger(openingInventory.quantity) || openingInventory.quantity <= 0)) return res.status(400).json({ error: "Record a positive opening stock quantity before creating a sell-out market." });
    if (["price_above","price_below"].includes(marketType) && (!Number.isFinite(targetPrice) || targetPrice <= 0)) return res.status(400).json({ error: "Enter a valid target price for this market." });
    if (!Number.isFinite(deadline) || deadline <= Date.now()) return res.status(400).json({ error: "The market deadline must be in the future." });
    const baselineCapturedAt = new Date().toISOString();
    const priceHistoryFile = path.join(__dirname, "foodback-price-history.json");
    const priceHistory = readStoredJson(priceHistoryFile, {});
    const priceKey = restaurantId + ":" + itemId;
    priceHistory[priceKey] = Array.isArray(priceHistory[priceKey]) ? priceHistory[priceKey] : [];
    if (!priceHistory[priceKey].length || Number(priceHistory[priceKey][priceHistory[priceKey].length - 1].price) !== Number(item.price)) {
      priceHistory[priceKey].push({ id: crypto.randomUUID(), restaurantId, itemId, itemName: item.name, price: Number(item.price), recordedAt: baselineCapturedAt, source: "market_baseline", actor: req.account.username });
      priceHistory[priceKey] = priceHistory[priceKey].slice(-1000);
      saveStoredJson(priceHistoryFile, priceHistory);
    }
    const market = { id: "FBXM-" + crypto.randomUUID(), question, marketType, targetPrice, baselinePrice: ["price_direction","price_above","price_below"].includes(marketType) ? Number(item.price) : null, baselineQuantity: marketType === "inventory_sellout" ? openingInventory.quantity : null, baselineCapturedAt, restaurantId, restaurantName: restaurant.name, itemId: item.id, itemName: item.name, deadline: new Date(deadline).toISOString(), status: "open", createdAt: baselineCapturedAt, createdBy: req.account.username, outcome: null, settledAt: null, predictions: [], practiceOnly: true };
    const markets = readFbxMarkets(); markets.unshift(market); saveFbxMarkets(markets.slice(0,2000));
    res.status(201).json({ market });
  });
  app.post("/api/foodback-exchange/markets/:id/predictions", requireLogin, (req, res) => {
    if (req.account.role !== "student") return res.status(403).json({ error: "Only student accounts can submit a practice prediction." });
    const markets = readFbxMarkets();
    const market = markets.find(m => m.id === req.params.id);
    if (!market) return res.status(404).json({ error: "Market not found." });
    if (market.status !== "open" || Date.parse(market.deadline) <= Date.now()) return res.status(409).json({ error: "This market is closed and no longer accepts predictions." });
    const selection = String(req.body.selection || "").trim().toLowerCase();
    const options = market.marketType === "price_direction" ? ["rise","fall","unchanged"] : ["yes","no"];
    if (!options.includes(selection)) return res.status(400).json({ error: "Choose one of the available prediction options." });
    market.predictions = Array.isArray(market.predictions) ? market.predictions : [];
    const existing = market.predictions.find(p => p.username === req.account.username);
    if (existing) {
      existing.selection = selection;
      existing.updatedAt = new Date().toISOString();
    } else {
      market.predictions.push({ username: req.account.username, selection, submittedAt: new Date().toISOString(), isCorrect: null });
    }
    saveFbxMarkets(markets);
    res.set("Cache-Control", "no-store, private");
    res.json({ ok: true, marketId: market.id, selection, message: "Your practice prediction has been saved. You can change it until the market closes." });
  });
  app.post("/api/superadmin/foodback-exchange/markets/:id/result", requireRole("admin"), requireUltimateAdmin, (req, res) => {
    settleExpiredPriceMarkets();
    const markets = readFbxMarkets();
    const market = markets.find(m => m.id === req.params.id);
    if (!market) return res.status(404).json({ error: "Market not found." });
    if (market.status === "settled") return res.status(409).json({ error: "A result has already been published for this market." });
    if (Date.parse(market.deadline) > Date.now()) return res.status(409).json({ error: "The market timer has not finished. Results can only be published after the deadline." });
    const outcome = String(req.body.outcome || "").trim().toLowerCase();
    const allowed = market.marketType === "price_direction" ? ["rise","fall","unchanged"] : ["yes","no"];
    if (!allowed.includes(outcome)) return res.status(400).json({ error: "Choose a valid verified answer for this question type." });
    const submittedFinalPrice = req.body.finalPrice === undefined || req.body.finalPrice === "" ? (market.suggestedFinalPrice ?? null) : Number(req.body.finalPrice);
    if (submittedFinalPrice !== null && (!Number.isFinite(submittedFinalPrice) || submittedFinalPrice < 0)) return res.status(400).json({ error: "Enter a valid final price." });
    const now = new Date().toISOString();
    market.predictions = Array.isArray(market.predictions) ? market.predictions : [];
    for (const prediction of market.predictions) {
      prediction.isCorrect = prediction.selection === outcome;
      prediction.gradedAt = now;
    }
    market.outcome = outcome;
    market.status = "settled";
    market.settledAt = now;
    market.resultPublishedAt = now;
    market.resultPublishedBy = req.account.username;
    market.resultSource = "ultimate_admin_verified_answer";
    market.finalPrice = submittedFinalPrice;
    market.stockSoldOutAt = market.suggestedStockSoldOutAt || null;
    saveFbxMarkets(markets);
    res.json({ market: { id: market.id, status: market.status, outcome: market.outcome, predictionCount: market.predictions.length, correctCount: market.predictions.filter(p => p.isCorrect).length, incorrectCount: market.predictions.filter(p => p.isCorrect === false).length }, message: "Verified answer published and all submitted predictions graded." });
  });
  app.patch("/api/superadmin/foodback-exchange/markets/:id", requireRole("admin"), requireUltimateAdmin, (req, res) => {
    const markets = readFbxMarkets(); const market = markets.find(m => m.id === req.params.id);
    if (!market) return res.status(404).json({ error: "Market not found." });
    if (market.status === "settled") return res.status(409).json({ error: "Settled markets cannot be edited." });
    if (req.body.status === "cancelled") { market.status = "cancelled"; market.cancelledAt = new Date().toISOString(); market.cancelledBy = req.account.username; }
    else if (req.body.status === "paused" && market.status === "open") { market.status = "paused"; market.pausedAt = new Date().toISOString(); }
    else if (req.body.status === "open" && ["paused","draft"].includes(market.status) && Date.parse(market.deadline) > Date.now()) market.status = "open";
    else return res.status(400).json({ error: "Unsupported market status change." });
    saveFbxMarkets(markets); res.json({ market });
  });
  app.get("/api/superadmin/foodback-exchange/inventory", requireRole("admin"), requireUltimateAdmin, (req, res) => {
    res.json({ inventory: readFbxInventory(), restaurants: restaurants.map(r => ({ id:r.id, name:r.name, items:(r.items||[]).map(i=>({id:i.id,name:i.name,available:i.available!==false})) })) });
  });
  app.post("/api/superadmin/foodback-exchange/inventory", requireRole("admin"), requireUltimateAdmin, (req, res) => {
    const restaurantId = String(req.body.restaurantId || "").trim(), itemId = String(req.body.itemId || "").trim();
    const quantity = Number(req.body.quantity), restaurant = restaurants.find(r=>r.id===restaurantId), item = restaurant?.items?.find(i=>i.id===itemId);
    if (!item || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > 10000) return res.status(400).json({ error: "Choose a valid menu item and enter a stock quantity from 0 to 10,000." });
    const inventory = readFbxInventory(), key = restaurantId + ":" + itemId, previous = inventory[key] || { events: [] };
    const priorQuantity = Number.isSafeInteger(previous.quantity) ? previous.quantity : null;
    const event = { id: crypto.randomUUID(), type: "stock_adjustment", quantity, quantityBefore: priorQuantity, occurredAt: new Date().toISOString(), actor: req.account.username, source: "ultimate_admin_adjustment" };
    previous.quantity = quantity; previous.updatedAt = event.occurredAt; previous.events = [event, ...(previous.events||[])].slice(0,500);
    if (quantity === 0 && priorQuantity !== null && priorQuantity > 0) previous.events.unshift({ id: crypto.randomUUID(), type: "stock_sold_out", quantityBefore: priorQuantity, quantityAfter: 0, occurredAt: event.occurredAt, recordedAt: event.occurredAt, actor: req.account.username, source: "ultimate_admin_adjustment" });
    inventory[key] = previous; saveFbxInventory(inventory);
    res.json({ inventory: previous, warning: "This is an admin-recorded stock adjustment. Verified paid restaurant orders now deduct tracked stock automatically. Stock counts not yet recorded remain unknown and are not guessed." });
  });
  app.post("/api/foodback-exchange/tickets", requireLogin, (req, res) => {
    const subject = String(req.body.subject || "").trim(), message = String(req.body.message || "").trim();
    const marketId = String(req.body.marketId || "").trim();
    if (subject.length < 5 || subject.length > 120 || message.length < 15 || message.length > 3000) return res.status(400).json({ error: "Enter a subject (5–120 characters) and details (15–3,000 characters)." });
    const ticket = { id: fbxTicketId(), createdBy: req.account.username, role: req.account.role, subject, message, marketId: marketId || null, status: "open", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [] };
    const tickets = readFbxTickets(); tickets.unshift(ticket); saveFbxTickets(tickets.slice(0,5000));
    createNotification({ role: "admin" }, "FoodBack Exchange support ticket", ticket.id + ": " + subject);
    res.status(201).json({ ticket });
  });
  app.post("/api/foodback-exchange/tickets/:id/reply", requireLogin, (req, res) => {
    const message = String(req.body.message || "").trim(); if (message.length < 2 || message.length > 3000) return res.status(400).json({ error: "Enter a reply between 2 and 3,000 characters." });
    const tickets = readFbxTickets(), ticket = tickets.find(t=>t.id===req.params.id);
    if (!ticket) return res.status(404).json({ error: "Ticket not found." });
    if (!req.account.isSuperAdmin && ticket.createdBy !== req.account.username) return res.status(403).json({ error: "You cannot access this ticket." });
    ticket.messages = Array.isArray(ticket.messages) ? ticket.messages : [];
    ticket.messages.push({ id: crypto.randomUUID(), sender: req.account.username, role: req.account.role, message, sentAt: new Date().toISOString() });
    ticket.updatedAt = new Date().toISOString();
    if (req.account.isSuperAdmin && ["resolved","closed"].includes(req.body.status)) ticket.status = req.body.status;
    saveFbxTickets(tickets); res.json({ ticket });
  });
  app.get("/api/superadmin/foodback-exchange/tickets", requireRole("admin"), requireUltimateAdmin, (req, res) => {
    res.json({ tickets: readFbxTickets() });
  });

  // AI Pay read-only surfaces. These remain unavailable until the reviewed schema migration exists.
  const aiPayRepository = storagePool ? createAiPayRepository(storagePool) : null;

  app.get("/api/superadmin/ai-pay/security-status", requireSuperAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store, private");
    if (!storagePool) {
      return res.status(503).json({
        available: false,
        liveTransferEnabled: false,
        reason: "Database storage is not configured.",
        components: { schema: false, requestRepository: false, provider: false }
      });
    }
    try {
      const result = await storagePool.query(
        `SELECT
          to_regclass('public.coc_ai_pay_beneficiaries') IS NOT NULL AS beneficiaries,
          to_regclass('public.coc_ai_pay_requests') IS NOT NULL AS requests,
          to_regclass('public.coc_ai_pay_transfers') IS NOT NULL AS transfers,
          to_regclass('public.coc_ai_pay_audit_events') IS NOT NULL AS audit_events,
          to_regclass('public.coc_ai_pay_order_allocations') IS NOT NULL AS allocations,
          to_regclass('public.coc_ai_pay_collection_evidence') IS NOT NULL AS collection_evidence,
          to_regclass('public.coc_ai_pay_provider_events') IS NOT NULL AS provider_events,
          to_regclass('public.coc_ai_pay_review_decisions') IS NOT NULL AS review_decisions`
      );
      const schema = result.rows[0] || {};
      const schemaReady = Boolean(schema.beneficiaries && schema.requests && schema.transfers && schema.audit_events && schema.allocations && schema.collection_evidence && schema.provider_events && schema.review_decisions);
      return res.json({
        available: schemaReady,
        liveTransferEnabled: false,
        components: {
          schema: schemaReady,
          beneficiaries: Boolean(schema.beneficiaries),
          requests: Boolean(schema.requests),
          transferStatusRecords: Boolean(schema.transfers),
          appendOnlyAudit: Boolean(schema.audit_events),
          allocations: Boolean(schema.allocations),
          collectionEvidence: Boolean(schema.collection_evidence),
          providerEventInbox: Boolean(schema.provider_events),
          adminReviewDecisions: Boolean(schema.review_decisions),
          providerEvidenceContract: true,
          requestRepository: schemaReady,
          provider: false,
          signedWebhooks: false,
          reconciliation: false,
          persistentSessions: false,
          distributedRateLimiting: false
        },
        message: schemaReady
          ? "AI Pay schema is present. Request and beneficiary operations are not yet exposed for live use."
          : "AI Pay schema migration has not been fully applied. No payment operations are available."
      });
    } catch (error) {
      console.error("AI Pay security status check failed:", error.message || error);
      return res.status(503).json({ available: false, liveTransferEnabled: false, error: "AI Pay status is temporarily unavailable." });
    }
  });

  // Read-only inspection of the existing order record; never creates an allocation or payout request.
  app.get("/api/superadmin/ai-pay/order-readiness/:orderId", requireSuperAdmin, (req, res) => {
    res.set("Cache-Control", "no-store, private");
    const orderId = String(req.params.orderId || "").trim();
    if (!orderId || orderId.length > 120) {
      return res.status(400).json({ error: "A valid order ID is required.", liveTransferEnabled: false });
    }
    try {
      const order = readOrders().find(item => String(item?.id || "") === orderId) || null;
      const readiness = inspectOrderForAiPay(order);
      return res.status(order ? 200 : 404).json({
        orderFound: Boolean(order),
        readiness,
        liveTransferEnabled: false,
        requestSubmissionEnabled: false
      });
    } catch (error) {
      console.error("AI Pay order readiness inspection failed:", error.message || error);
      return res.status(503).json({
        error: "Order readiness is temporarily unavailable.",
        liveTransferEnabled: false,
        requestSubmissionEnabled: false
      });
    }
  });

  app.get("/api/superadmin/ai-pay/beneficiaries", requireSuperAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store, private");
    if (!aiPayRepository) return res.status(503).json({ error: "AI Pay database storage is not configured." });
    try {
      const status = req.query.status ? String(req.query.status) : null;
      const merchantType = req.query.merchantType ? String(req.query.merchantType) : null;
      const merchantId = req.query.merchantId ? String(req.query.merchantId) : null;
      const beneficiaries = await aiPayRepository.listBeneficiaries({
        status, merchantType, merchantId,
        limit: Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 100))
      });
      return res.json({
        beneficiaries,
        sensitiveAccountDataIncluded: false,
        message: "Only beneficiary review metadata is returned. Encrypted account payloads and fingerprints are never exposed by this endpoint."
      });
    } catch (error) {
      console.error("AI Pay beneficiary metadata list failed:", error.message || error);
      return res.status(503).json({ error: "AI Pay beneficiary metadata is not available." });
    }
  });

  app.get("/api/superadmin/ai-pay/requests", requireSuperAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store, private");
    if (!aiPayRepository) return res.status(503).json({ error: "AI Pay database storage is not configured.", liveTransferEnabled: false });
    try {
      const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
      const requests = await aiPayRepository.listRequests({ status: req.query.status || null, limit, before: req.query.before || null });
      return res.json({ requests, liveTransferEnabled: false });
    } catch (error) {
      console.error("AI Pay admin request list failed:", error.message || error);
      return res.status(503).json({ error: "AI Pay request records are not available. Confirm the reviewed schema migration has been applied.", liveTransferEnabled: false });
    }
  });

  app.get("/api/superadmin/ai-pay/requests/:id/reviews", requireSuperAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store, private");
    if (!aiPayRepository) return res.status(503).json({ error: "AI Pay database storage is not configured." });
    try {
      const reviews = await aiPayRepository.listAdminReviewDecisions({ requestId: String(req.params.id || ""), limit: 20 });
      return res.json({
        reviews,
        approvalCount: reviews.filter(item => item.decision === "approve").length,
        rejected: reviews.some(item => item.decision === "reject"),
        payoutAuthorized: false
      });
    } catch (error) {
      console.error("AI Pay review history lookup failed:", error.message || error);
      return res.status(503).json({ error: "AI Pay review history is not available. Confirm the review migration has been applied.", payoutAuthorized: false });
    }
  });

  app.get("/api/superadmin/ai-pay/requests/:id/audit", requireSuperAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store, private");
    if (!aiPayRepository) return res.status(503).json({ error: "AI Pay database storage is not configured." });
    try {
      const events = await aiPayRepository.listAuditEvents({ requestId: req.params.id, limit: 100 });
      return res.json({ events });
    } catch (error) {
      console.error("AI Pay audit lookup failed:", error.message || error);
      return res.status(503).json({ error: "AI Pay audit history is not available." });
    }
  });

  app.get("/api/agent/ai-pay/requests", requireRole("agent"), async (req, res) => {
    res.set("Cache-Control", "no-store, private");
    if (!aiPayRepository) return res.status(503).json({ error: "AI Pay database storage is not configured.", liveTransferEnabled: false });
    try {
      const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
      const requests = await aiPayRepository.listRequests({ agentId: req.account.agentId, limit, before: req.query.before || null });
      return res.json({ requests, liveTransferEnabled: false });
    } catch (error) {
      console.error("AI Pay agent request list failed:", error.message || error);
      return res.status(503).json({ error: "AI Pay request records are not available. No payment action was performed.", liveTransferEnabled: false });
    }
  });

  // Agents may inspect readiness only for orders assigned to their own account.
  // This endpoint never accepts bank details, creates allocations, or submits requests.
  app.get("/api/agent/ai-pay/order-readiness/:orderId", requireRole("agent"), aiPayReadinessRateLimit, (req, res) => {
    res.set("Cache-Control", "no-store, private");
    const orderId = String(req.params.orderId || "").trim();
    if (!orderId || orderId.length > 120) {
      return res.status(400).json({ error: "A valid order ID is required.", requestSubmissionEnabled: false, liveTransferEnabled: false });
    }
    const order = readOrders().find(item => String(item?.id || "") === orderId) || null;
    if (!order) return res.status(404).json({ error: "Order not found.", requestSubmissionEnabled: false, liveTransferEnabled: false });
    if (String(order.assignedAgentId || "") !== String(req.account.agentId || "")) {
      return res.status(403).json({ error: "You can inspect only orders assigned to your agent account.", requestSubmissionEnabled: false, liveTransferEnabled: false });
    }
    if (!aiPayRepository) {
      return res.status(503).json({
        orderFound: true,
        orderId,
        error: "AI Pay database storage is not configured. Persisted allocations and payment evidence cannot be checked.",
        readiness: { eligibleForRequest: false, blockers: ["ai_pay_database_unavailable"], allocationCount: 0, merchantCount: 0, collectionConfirmed: false },
        requestSubmissionEnabled: false,
        liveTransferEnabled: false
      });
    }
    (async () => {
      const persisted = await aiPayRepository.getOrderReadinessData({ orderId });
      const readiness = inspectOrderForAiPay({
        ...order,
        aiPayAllocations: persisted.allocations,
        aiPayCollectionEvidence: persisted.collectionEvidence
      });
      return res.json({
        orderFound: true,
        orderId,
        readiness,
        requestSubmissionEnabled: false,
        liveTransferEnabled: false,
        message: readiness.eligibleForRequest
          ? "Readiness checks passed. Request submission remains disabled pending the remaining approval and provider controls."
          : "Readiness check only. Resolve the listed blockers. No payout request was submitted."
      });
    })().catch(error => {
      console.error("AI Pay persisted order readiness failed:", error.message || error);
      return res.status(503).json({
        error: "Persisted AI Pay readiness records are not available. No payment action was performed.",
        requestSubmissionEnabled: false,
        liveTransferEnabled: false
      });
    });
  });

  // Unknown API routes
app.use("/api", (req, res) => {
  res.status(404).json({ error: "API endpoint not found." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Chowoncampus running at http://localhost:${PORT}`);
  for (const restaurant of restaurants) restaurantOnlineSnapshot.set(restaurant.id, restaurantAcceptsOrders(restaurant));
  runSmartNotificationSweep();
  setInterval(runSmartNotificationSweep, 30000);
});
}

start().catch(error => {
  console.error("Chowoncampus failed to start:", error);
  process.exit(1);
});
