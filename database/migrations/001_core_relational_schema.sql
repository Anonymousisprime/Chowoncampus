-- ChowOnCampus core relational schema v1
-- Tested on Neon branch: chowoncampus-development
-- This additive foundation has been applied to development and production Neon branches.
-- Amounts are stored in minor units (kobo) to avoid floating-point money math.

BEGIN;

CREATE TABLE IF NOT EXISTS coc_schema_migrations (
  version TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS coc_students (
  id TEXT PRIMARY KEY,
  email TEXT,
  full_name TEXT NOT NULL,
  phone TEXT,
  account_status TEXT NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active','suspended','deleted')),
  password_hash TEXT,
  premium_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  profile_data JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS coc_students_email_lower_uq
  ON coc_students (LOWER(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS coc_merchants (
  id TEXT PRIMARY KEY,
  merchant_type TEXT NOT NULL CHECK (merchant_type IN ('restaurant','business')),
  name TEXT NOT NULL,
  account_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (account_status IN ('pending','active','suspended','rejected','closed')),
  phone TEXT,
  email TEXT,
  location_text TEXT,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  profile_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180)
);
CREATE INDEX IF NOT EXISTS coc_merchants_type_status_idx
  ON coc_merchants (merchant_type, account_status);

CREATE TABLE IF NOT EXISTS coc_merchant_items (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES coc_merchants(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  category TEXT,
  description TEXT,
  price_minor BIGINT NOT NULL CHECK (price_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  image_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  item_data JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS coc_merchant_items_merchant_availability_idx
  ON coc_merchant_items (merchant_id, is_available);

CREATE TABLE IF NOT EXISTS coc_delivery_agents (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  phone TEXT,
  account_status TEXT NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active','suspended','inactive')),
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  can_deliver_to_room BOOLEAN NOT NULL DEFAULT FALSE,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  last_location_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  profile_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180)
);
CREATE INDEX IF NOT EXISTS coc_delivery_agents_availability_idx
  ON coc_delivery_agents (account_status, is_online);

CREATE TABLE IF NOT EXISTS coc_order_headers (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES coc_students(id) ON DELETE RESTRICT,
  order_status TEXT NOT NULL DEFAULT 'awaiting_payment',
  fulfillment_type TEXT NOT NULL DEFAULT 'gate'
    CHECK (fulfillment_type IN ('gate','room')),
  delivery_location TEXT NOT NULL,
  subtotal_minor BIGINT NOT NULL CHECK (subtotal_minor >= 0),
  service_fee_minor BIGINT NOT NULL DEFAULT 0 CHECK (service_fee_minor >= 0),
  delivery_fee_minor BIGINT NOT NULL DEFAULT 0 CHECK (delivery_fee_minor >= 0),
  total_minor BIGINT NOT NULL CHECK (total_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  payment_status TEXT NOT NULL DEFAULT 'unpaid'
    CHECK (payment_status IN ('unpaid','awaiting_review','paid','failed','refunded','partially_refunded')),
  legacy_order_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  order_data JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS coc_order_headers_student_created_idx
  ON coc_order_headers (student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS coc_order_headers_status_created_idx
  ON coc_order_headers (order_status, created_at DESC);

CREATE TABLE IF NOT EXISTS coc_merchant_orders (
  id TEXT PRIMARY KEY,
  parent_order_id TEXT NOT NULL REFERENCES coc_order_headers(id) ON DELETE RESTRICT,
  merchant_id TEXT NOT NULL REFERENCES coc_merchants(id) ON DELETE RESTRICT,
  suborder_status TEXT NOT NULL DEFAULT 'awaiting_payment',
  subtotal_minor BIGINT NOT NULL CHECK (subtotal_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  legacy_suborder_id TEXT UNIQUE,
  suborder_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (parent_order_id, merchant_id)
);
CREATE INDEX IF NOT EXISTS coc_merchant_orders_merchant_status_idx
  ON coc_merchant_orders (merchant_id, suborder_status, created_at DESC);

CREATE TABLE IF NOT EXISTS coc_order_items (
  id TEXT PRIMARY KEY,
  merchant_order_id TEXT NOT NULL REFERENCES coc_merchant_orders(id) ON DELETE RESTRICT,
  menu_item_id TEXT REFERENCES coc_merchant_items(id) ON DELETE SET NULL,
  item_name_snapshot TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor >= 0),
  line_total_minor BIGINT NOT NULL CHECK (line_total_minor >= 0),
  item_data JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS coc_order_items_suborder_idx
  ON coc_order_items (merchant_order_id);

CREATE TABLE IF NOT EXISTS coc_payments (
  id TEXT PRIMARY KEY,
  parent_order_id TEXT NOT NULL REFERENCES coc_order_headers(id) ON DELETE RESTRICT,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('bank_transfer','foodback')),
  payment_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (payment_status IN ('pending','receipt_uploaded','under_review','confirmed','rejected','expired','refunded')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'NGN',
  payment_reference TEXT,
  receipt_storage_key TEXT,
  submitted_at TIMESTAMPTZ,
  reviewed_at TIMESTAMPTZ,
  reviewed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payment_data JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS coc_payments_reference_uq
  ON coc_payments (payment_reference) WHERE payment_reference IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coc_payments_one_confirmed_per_order_uq
  ON coc_payments (parent_order_id) WHERE payment_status = 'confirmed';
CREATE INDEX IF NOT EXISTS coc_payments_order_status_idx
  ON coc_payments (parent_order_id, payment_status);

CREATE TABLE IF NOT EXISTS coc_delivery_assignments (
  id TEXT PRIMARY KEY,
  parent_order_id TEXT NOT NULL REFERENCES coc_order_headers(id) ON DELETE RESTRICT,
  agent_id TEXT NOT NULL REFERENCES coc_delivery_agents(id) ON DELETE RESTRICT,
  assignment_status TEXT NOT NULL DEFAULT 'offered'
    CHECK (assignment_status IN ('offered','accepted','declined','expired','picked_up','delivered','cancelled')),
  offered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  assignment_data JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS coc_delivery_assignments_agent_status_idx
  ON coc_delivery_assignments (agent_id, assignment_status, offered_at DESC);
CREATE INDEX IF NOT EXISTS coc_delivery_assignments_order_idx
  ON coc_delivery_assignments (parent_order_id, offered_at DESC);

CREATE TABLE IF NOT EXISTS coc_order_status_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_order_id TEXT NOT NULL REFERENCES coc_order_headers(id) ON DELETE RESTRICT,
  merchant_order_id TEXT REFERENCES coc_merchant_orders(id) ON DELETE RESTRICT,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('student','merchant','agent','admin','system')),
  actor_id TEXT,
  from_status TEXT,
  to_status TEXT NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_data JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS coc_order_status_events_order_created_idx
  ON coc_order_status_events (parent_order_id, created_at);

INSERT INTO coc_schema_migrations (version, description)
VALUES ('001', 'Core relational foundation for students, merchants, menu items, parent orders, merchant sub-orders, payments, delivery assignments, and order events')
ON CONFLICT (version) DO NOTHING;

COMMIT;
