-- ─────────────────────────────────────────────────────────────────────────────
-- GroceryStore — database schema (idempotent).
--
-- Safe to run repeatedly: everything uses IF NOT EXISTS / ADD COLUMN IF NOT
-- EXISTS. Run with `npm run migrate`.
--
-- Roles:  customer (shopper) · farm (seller) · admin (platform owner)
-- ─────────────────────────────────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS "pgcrypto"; -- for gen_random_uuid()

-- ─── Users ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number  TEXT UNIQUE NOT NULL,
  email         TEXT,
  full_name     TEXT,
  role          TEXT NOT NULL DEFAULT 'customer',
  is_verified   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- New profile + lifecycle columns (added if the table already existed).
ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name  TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS status     TEXT NOT NULL DEFAULT 'active'; -- active | suspended
ALTER TABLE users ADD COLUMN IF NOT EXISTS farm_name  TEXT; -- display name for role='farm'
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT; -- super-admin (email/password) login only
ALTER TABLE users ADD COLUMN IF NOT EXISTS region TEXT; -- farm's operating region (role='farm'); drives cash-on-delivery eligibility

-- Constrain roles/status to known values.
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_role_chk
    CHECK (role IN ('customer','farm','admin'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_status_chk
    CHECK (status IN ('active','suspended'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_users_role   ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

-- ─── OTP verifications ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS otp_verifications (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number TEXT NOT NULL,
  otp_code     TEXT NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  is_used      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_otp_phone ON otp_verifications(phone_number);

-- ─── Catalogue ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS categories (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL,
  description TEXT,
  image_url   TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS products (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category_id    UUID REFERENCES categories(id) ON DELETE SET NULL,
  name           TEXT NOT NULL,
  description    TEXT,
  price          NUMERIC(12,2) NOT NULL DEFAULT 0,
  discount_price NUMERIC(12,2),
  unit           TEXT,
  image_url      TEXT,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Link each product to the farm (seller) that owns it.
ALTER TABLE products ADD COLUMN IF NOT EXISTS seller_id UUID REFERENCES users(id) ON DELETE SET NULL;
-- Organic flag (shows an "Organic" tag in the app).
ALTER TABLE products ADD COLUMN IF NOT EXISTS is_organic BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_products_seller   ON products(seller_id);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);

-- ═════════════════════════════════════════════════════════════════════════════
-- Product media — a gallery of images + short video clips per product.
--
-- `products.image_url` is kept as the single "cover" image for backwards
-- compatibility (the customer list/cards still read it); this table holds the
-- full ordered gallery. `storage_key` is what the storage driver needs to
-- delete the underlying file, and is never exposed to clients.
-- ═════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS product_media (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id    UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  url           TEXT NOT NULL,
  storage_key   TEXT,
  kind          TEXT NOT NULL DEFAULT 'image', -- image | video
  thumbnail_url TEXT,
  position      INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$ BEGIN
  ALTER TABLE product_media ADD CONSTRAINT product_media_kind_chk
    CHECK (kind IN ('image','video'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_product_media_product ON product_media(product_id, position);

CREATE TABLE IF NOT EXISTS product_inventory (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID UNIQUE NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity   INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- The inventory service has always read/written this (upsert, adjust, list),
-- but the column was never created — every /inventory/admin call failed with
-- "column pi.low_stock_alert does not exist". Added here to match the code.
ALTER TABLE product_inventory ADD COLUMN IF NOT EXISTS low_stock_alert INTEGER NOT NULL DEFAULT 5;

-- ─── Cart ────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS carts (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL DEFAULT 'active', -- active | ordered
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS cart_items (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id    UUID NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity   INTEGER NOT NULL DEFAULT 1,
  price      NUMERIC(12,2) NOT NULL DEFAULT 0
);

-- ─── Addresses ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS addresses (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label       TEXT, -- e.g. "Home", "Work"
  street      TEXT,
  city        TEXT,
  region      TEXT,
  state       TEXT,
  postal_code TEXT,
  country     TEXT,
  is_default  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Ensure `label` exists on pre-existing addresses tables.
ALTER TABLE addresses ADD COLUMN IF NOT EXISTS label TEXT;

-- ─── Orders ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS orders (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  address_id   UUID REFERENCES addresses(id) ON DELETE SET NULL,
  cart_id      UUID REFERENCES carts(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending|processing|shipped|delivered|cancelled
  subtotal     NUMERIC(12,2) NOT NULL DEFAULT 0,
  delivery_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
  total        NUMERIC(12,2) NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'card'; -- card|bank_transfer|wallet|cash
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);

CREATE TABLE IF NOT EXISTS order_items (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  quantity   INTEGER NOT NULL DEFAULT 1,
  price      NUMERIC(12,2) NOT NULL DEFAULT 0
);

-- ═════════════════════════════════════════════════════════════════════════════
-- NEW: Payments (Paystack) — the money trail + your platform revenue.
-- ═════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS payments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference      TEXT UNIQUE NOT NULL,            -- Paystack reference
  order_id       UUID REFERENCES orders(id) ON DELETE SET NULL,
  user_id        UUID REFERENCES users(id) ON DELETE SET NULL,
  amount         NUMERIC(12,2) NOT NULL,          -- gross paid by customer
  fee            NUMERIC(12,2) NOT NULL DEFAULT 0, -- platform charge (your revenue)
  currency       TEXT NOT NULL DEFAULT 'GHS',
  method         TEXT DEFAULT 'card',             -- card | bank_transfer | wallet | cash
  status         TEXT NOT NULL DEFAULT 'pending', -- pending | success | failed | refunded
  authorization_url TEXT,
  gateway_response  JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Columns added after the table's initial release — CREATE TABLE IF NOT
-- EXISTS above is a no-op once the table exists, so these need to be ALTERed
-- in explicitly (unlike a fresh install).
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider     TEXT;                            -- mobile money network: mtn | vod | atl
ALTER TABLE payments ADD COLUMN IF NOT EXISTS paystack_fee NUMERIC(12,2) NOT NULL DEFAULT 0; -- Paystack's processing fee (estimated/actual)

CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);
CREATE INDEX IF NOT EXISTS idx_payments_user   ON payments(user_id);
CREATE INDEX IF NOT EXISTS idx_payments_order  ON payments(order_id);

-- ═════════════════════════════════════════════════════════════════════════════
-- Settlements — the record of what each farm actually earned, per order.
--
-- Written inside the checkout transaction, one row per farm in the order.
-- `gross` is that farm's own line-item total (an order may span several
-- farms), `commission` is the platform's cut, `net` is what Paystack settles
-- to the farm's subaccount. This is the source of truth for farm earnings;
-- before this existed the dashboard only estimated it client-side from
-- delivered orders, which drifts from what was really paid out.
-- ═════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS settlements (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  seller_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
  gross      NUMERIC(12,2) NOT NULL DEFAULT 0,
  commission NUMERIC(12,2) NOT NULL DEFAULT 0,
  net        NUMERIC(12,2) NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'settled', -- settled | reversed
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (order_id, seller_id)
);

DO $$ BEGIN
  ALTER TABLE settlements ADD CONSTRAINT settlements_status_chk
    CHECK (status IN ('settled','reversed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_settlements_seller ON settlements(seller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_settlements_order  ON settlements(order_id);

-- ═════════════════════════════════════════════════════════════════════════════
-- NEW: Payout methods — where a farm's proceeds settle (NO customer cards here).
-- ═════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS payout_methods (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type           TEXT NOT NULL,                   -- bank | mobile_money
  provider       TEXT NOT NULL,                   -- e.g. "MTN MoMo", "GCB Bank"
  account_number TEXT NOT NULL,
  account_name   TEXT NOT NULL,
  is_default     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Cached Paystack subaccount for this payout method — created lazily the
-- first time a charge needs to split revenue to this farm (see
-- ensureFarmSubaccount in payments.service.js). Mobile-money payout methods
-- only for now (bank subaccounts need a bank-code picker we don't have yet).
ALTER TABLE payout_methods ADD COLUMN IF NOT EXISTS paystack_subaccount_code TEXT;
CREATE INDEX IF NOT EXISTS idx_payout_user ON payout_methods(user_id);

-- ═════════════════════════════════════════════════════════════════════════════
-- NEW: Product reviews & ratings.
--
-- A review requires a *verified purchase*: the reviewing user must have an
-- order (any status other than cancelled) containing this product. One review
-- per user per product (re-reviewing updates the existing row). Product-level
-- rating/rating_count are computed live from this table (see products queries)
-- rather than denormalized, so they're always accurate.
-- ═════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS product_reviews (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id   UUID REFERENCES orders(id) ON DELETE SET NULL, -- the verifying order
  rating     SMALLINT NOT NULL,
  comment    TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (product_id, user_id)
);

DO $$ BEGIN
  ALTER TABLE product_reviews ADD CONSTRAINT product_reviews_rating_chk
    CHECK (rating BETWEEN 1 AND 5);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_reviews_product ON product_reviews(product_id);
CREATE INDEX IF NOT EXISTS idx_reviews_user    ON product_reviews(user_id);

-- ═════════════════════════════════════════════════════════════════════════════
-- Logistics: farm-set delivery pricing, the full fee breakdown on the order,
-- and the delivery status timeline.
--
-- Money rule: the ORDER is the source of truth for what the customer was
-- charged. Every component is stored, never recomputed at read time, so the
-- app renders a payment summary that always matches what Paystack took:
--
--   total = subtotal + delivery_fee + service_fee + transaction_fee
--
--   subtotal        Σ(price × quantity) of the items
--   delivery_fee    set by the farm (users.delivery_fee), summed per farm
--   service_fee     the platform's charge
--   transaction_fee Paystack's processing fee
-- ═════════════════════════════════════════════════════════════════════════════

-- Each farm prices its own delivery. NULL means "not set" and falls back to
-- DEFAULT_DELIVERY_FEE so existing farms keep working until they set one.
ALTER TABLE users ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2);

DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_delivery_fee_chk
    CHECK (delivery_fee IS NULL OR delivery_fee >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The stored breakdown. `total` already existed but only ever held
-- subtotal + delivery_fee; it now holds the full charged amount, which is what
-- the payment row records.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS service_fee     NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS transaction_fee NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Delivery lifecycle. Replaces the old pending|processing|shipped|delivered
-- vocabulary; `shipped` maps onto `picked_up`.
UPDATE orders SET status = 'picked_up' WHERE status = 'shipped';

DO $$ BEGIN
  ALTER TABLE orders ADD CONSTRAINT orders_status_chk
    CHECK (status IN (
      'pending',    -- placed & paid, waiting for the farm to accept
      'confirmed',  -- farm accepted
      'processing',
      'packaged',
      'picked_up',  -- picked up for delivery
      'en_route',   -- en route to destination
      'arrived',
      'delivered',
      'cancelled'
    ));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Every status change, so both sides can render a real tracking timeline
-- instead of just the current state.
CREATE TABLE IF NOT EXISTS order_status_events (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  actor_id   UUID REFERENCES users(id) ON DELETE SET NULL, -- who moved it
  note       TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_status_events(order_id, created_at);

-- ─── Notifications ──────────────────────────────────────────────────────────
-- There is deliberately no `notifications` table. The feed is derived from
-- the events that already exist — order_status_events and payments — so a
-- notification can never disagree with the order or charge it describes, and
-- no emission site can be forgotten. Only *read* state needs storing, and a
-- single per-user watermark covers the badge and the list.
ALTER TABLE users ADD COLUMN IF NOT EXISTS notifications_read_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_payments_user_created ON payments(user_id, created_at DESC);

-- ─── Per-farm orders ────────────────────────────────────────────────────────
-- A basket spanning two farms becomes two orders: each farm supplies, prices
-- delivery and progresses its own delivery independently, so a single row
-- could never hold two different statuses honestly.
--   group_id  ties the sibling orders from one checkout together (one payment)
--   seller_id the farm that owns this order; NULL only for unowned products
ALTER TABLE orders   ADD COLUMN IF NOT EXISTS group_id  UUID;
ALTER TABLE orders   ADD COLUMN IF NOT EXISTS seller_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS group_id  UUID;
CREATE INDEX IF NOT EXISTS idx_orders_group    ON orders(group_id);
CREATE INDEX IF NOT EXISTS idx_orders_seller   ON orders(seller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_group  ON payments(group_id);

-- Existing single-farm orders get a group of their own and their seller
-- back-filled, so old and new orders read the same way.
UPDATE orders o
   SET group_id = COALESCE(o.group_id, o.id)
 WHERE o.group_id IS NULL;

UPDATE orders o
   SET seller_id = sub.seller_id
  FROM (
    SELECT oi.order_id, MIN(p.seller_id::text)::uuid AS seller_id
      FROM order_items oi
      JOIN products p ON p.id = oi.product_id
     WHERE p.seller_id IS NOT NULL
     GROUP BY oi.order_id
     HAVING COUNT(DISTINCT p.seller_id) = 1
  ) AS sub
 WHERE o.id = sub.order_id AND o.seller_id IS NULL;

-- ─── Settlement: delivery + payout visibility ───────────────────────────────
-- The farm sets its own delivery charge and performs the delivery, so that
-- money is theirs: it is paid through in full (no commission) on top of the
-- net for their goods. `delivery` records it separately so earnings can still
-- be read as goods vs delivery.
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS delivery NUMERIC(12,2) NOT NULL DEFAULT 0;

-- Whether the money actually reached the farm. A farm with no usable payout
-- method is skipped by the Paystack split and its share stays in the platform
-- account — previously that was silent, which is money quietly not arriving.
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS payout_state TEXT NOT NULL DEFAULT 'split';
DO $$ BEGIN
  ALTER TABLE settlements ADD CONSTRAINT settlements_payout_state_chk
    CHECK (payout_state IN ('split','escrow','held','pending','transferred','failed','refunded'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS idx_settlements_payout_state
  ON settlements(payout_state) WHERE payout_state = 'held';

-- ─── Automatic payout of held earnings ──────────────────────────────────────
-- Earnings land in the farm's subaccount automatically via the Paystack split
-- at charge time. A farm with no usable payout method at that moment is
-- skipped, and its share stays in the platform account ('held'). Those are
-- swept and paid out by Paystack Transfer once a payout method exists, so no
-- earnings need a human to release them.
ALTER TABLE payout_methods ADD COLUMN IF NOT EXISTS paystack_recipient_code TEXT;
ALTER TABLE settlements   ADD COLUMN IF NOT EXISTS transfer_reference TEXT;
ALTER TABLE settlements   ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;

DO $$ BEGIN
  ALTER TABLE settlements DROP CONSTRAINT IF EXISTS settlements_payout_state_chk;
  ALTER TABLE settlements ADD CONSTRAINT settlements_payout_state_chk
    CHECK (payout_state IN ('split','escrow','held','pending','transferred','failed','refunded'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Paystack accepts a transfer but may hold it for OTP confirmation, so
-- "initiated" is not "paid". 'pending' records that in-between state; only a
-- transfer Paystack reports as successful becomes 'transferred'.
DO $$ BEGIN
  ALTER TABLE settlements DROP CONSTRAINT IF EXISTS settlements_payout_state_chk;
  ALTER TABLE settlements ADD CONSTRAINT settlements_payout_state_chk
    CHECK (payout_state IN ('split','escrow','held','pending','transferred','failed','refunded'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── Farm identity: branches ────────────────────────────────────────────────
-- A farm is identified by its farm name, its location, and — when it is a
-- branch of a larger operation — a branch name. Farms have no first/last
-- name: the business is the identity, so "Green Acres - East Legon" is what
-- customers see and what tells two accounts of the same farm apart.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_branch   BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS branch_name TEXT;   -- e.g. "East Legon"
ALTER TABLE users ADD COLUMN IF NOT EXISTS location    TEXT;   -- where the farm operates from

-- The name customers see. Kept generated so every query and both apps show the
-- same thing, instead of each one concatenating it slightly differently.
ALTER TABLE users DROP COLUMN IF EXISTS farm_display_name;
ALTER TABLE users ADD COLUMN farm_display_name TEXT
  GENERATED ALWAYS AS (
    CASE
      WHEN farm_name IS NULL THEN NULL
      WHEN branch_name IS NULL OR btrim(branch_name) = '' THEN farm_name
      ELSE farm_name || ' - ' || branch_name
    END
  ) STORED;

CREATE INDEX IF NOT EXISTS idx_users_farm_display ON users(farm_display_name);

-- ─── Farm identity must be unique ───────────────────────────────────────────
-- Phone is already unique, but two accounts could both call themselves
-- "Green Acres" and customers had no way to tell them apart. Uniqueness on
-- the generated display name covers both rules at once:
--   no branch  → the farm name itself must be unique
--   a branch   → farm name + branch must be unique ("Green Acres - East Legon")
--
-- Applied only when the data already satisfies it: pre-existing duplicates
-- must be resolved by a human (renamed or merged), not silently mangled by a
-- migration. Until then the API-level check still blocks new duplicates.
DO $$
DECLARE dupes INT;
BEGIN
  SELECT COUNT(*) INTO dupes FROM (
    SELECT farm_display_name
      FROM users
     WHERE role = 'farm' AND farm_display_name IS NOT NULL
     GROUP BY farm_display_name
    HAVING COUNT(*) > 1
  ) d;

  IF dupes = 0 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_users_farm_display
      ON users (lower(farm_display_name))
      WHERE role = 'farm' AND farm_display_name IS NOT NULL;
  ELSE
    RAISE NOTICE 'Skipping uniq_users_farm_display: % duplicate farm identity(ies) still exist', dupes;
  END IF;
END $$;

-- ─── Account suspension ─────────────────────────────────────────────────────
-- Why an account was suspended, so the person can be told the reason and the
-- decision is auditable rather than a silent status flip.
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspension_reason TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at      TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_by      UUID REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_users_suspended ON users(status) WHERE status = 'suspended';

-- ─── Farm delivery zones ────────────────────────────────────────────────────
-- A farm declares where it delivers and what it charges there. Zones are
-- *coverage*: an address that matches no zone is somewhere the farm does not
-- deliver, so those items can't be ordered to it and no delivery is charged.
--
-- `city` is optional and wins over a region-only row, because pricing varies
-- far more within Greater Accra (East Legon vs Kasoa) than between regions.
CREATE TABLE IF NOT EXISTS farm_delivery_zones (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  region     TEXT NOT NULL,
  city       TEXT,                       -- NULL = the whole region
  fee        NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (fee >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- One price per area per farm. COALESCE so region-only rows collide properly
-- (NULL != NULL would otherwise allow duplicates).
CREATE UNIQUE INDEX IF NOT EXISTS uniq_farm_zone
  ON farm_delivery_zones (seller_id, lower(btrim(region)), lower(btrim(COALESCE(city, ''))));
CREATE INDEX IF NOT EXISTS idx_farm_zone_seller ON farm_delivery_zones(seller_id);

-- Ghana's administrative regions, so the farm's zone picker and the customer's
-- address form choose from the same list. Free text on both sides already
-- produced 'Accra' as a "region", which no match would ever find.
CREATE TABLE IF NOT EXISTS regions (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
INSERT INTO regions (code, name) VALUES
  ('AH','Ahafo'), ('AS','Ashanti'), ('BO','Bono'), ('BE','Bono East'),
  ('CE','Central'), ('EA','Eastern'), ('GA','Greater Accra'), ('NE','North East'),
  ('NO','Northern'), ('OT','Oti'), ('SA','Savannah'), ('UE','Upper East'),
  ('UW','Upper West'), ('VO','Volta'), ('WE','Western'), ('WN','Western North')
ON CONFLICT (code) DO NOTHING;

-- ─── Fulfilment: delivery or pickup ─────────────────────────────────────────
-- Pickup means the customer collects from the farm, so no delivery is charged
-- and delivery zones don't apply — a customer outside a farm's delivery areas
-- can still order for pickup.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS fulfilment TEXT NOT NULL DEFAULT 'delivery';
DO $$ BEGIN
  ALTER TABLE orders ADD CONSTRAINT orders_fulfilment_chk
    CHECK (fulfilment IN ('delivery','pickup'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── Checkout context on the payment ────────────────────────────────────────
-- The order used to be created by a SECOND request from the app, after the
-- charge succeeded. If that request never arrived (crash, lost connection,
-- app killed on the success screen) the customer was charged and no order
-- existed — and because the cart stayed active they could be charged again.
--
-- Storing the checkout context with the charge lets the server finish the job
-- itself the moment the payment settles, so a successful charge always has an
-- order. The app's /checkout call becomes a confirmation, not the only path.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS address_id UUID REFERENCES addresses(id) ON DELETE SET NULL;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS fulfilment TEXT NOT NULL DEFAULT 'delivery';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cart_id    UUID REFERENCES carts(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_payments_unconsumed
  ON payments(user_id) WHERE status = 'success' AND order_id IS NULL;

-- ─── Per-notification read state ────────────────────────────────────────────
-- The feed previously tracked only a watermark (users.notifications_read_at),
-- which can express "everything before now is read" but not "this one is".
-- Dismissing a single item needs a row per notification.
--
-- The id is the derived feed's composite id ("order_status:<uuid>" /
-- "payment:<uuid>"), so nothing has to be materialised to mark it read.
CREATE TABLE IF NOT EXISTS notification_reads (
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notification_id TEXT NOT NULL,
  read_at         TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, notification_id)
);
CREATE INDEX IF NOT EXISTS idx_notification_reads_user ON notification_reads(user_id);

-- ═════════════════════════════════════════════════════════════════════════════
-- NEW: Payout accounts are verified with Paystack before they are saved.
-- ═════════════════════════════════════════════════════════════════════════════
-- Paystack identifies a destination by bank code (mobile-money networks have
-- codes too: MTN = MTN, etc.). Resolving needs it, and so does creating the
-- transfer recipient — a free-text provider name was never enough.
ALTER TABLE payout_methods ADD COLUMN IF NOT EXISTS bank_code TEXT;
-- Name Paystack returned for the account, kept next to what the farm typed so
-- a mismatch stays visible.
ALTER TABLE payout_methods ADD COLUMN IF NOT EXISTS resolved_account_name TEXT;
ALTER TABLE payout_methods ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;

-- Existing rows already broke this: one farm carried two defaults, which is
-- exactly the ambiguity the index below removes. Keep the most recent.
UPDATE payout_methods p SET is_default = FALSE
 WHERE is_default
   AND id <> (
     SELECT id FROM payout_methods q
      WHERE q.user_id = p.user_id AND q.is_default
      ORDER BY created_at DESC LIMIT 1
   );

-- Only one payout account can be the active one. Money goes to exactly one
-- place, so "default" is enforced here rather than trusted to every caller.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payout_default_per_user
  ON payout_methods(user_id) WHERE is_default;

-- ═════════════════════════════════════════════════════════════════════════════
-- NEW: Escrow. Money is held by the platform until the farm confirms.
-- ═════════════════════════════════════════════════════════════════════════════
-- Previously the charge was split at Paystack: each farm's share went straight
-- to its subaccount as the customer paid. That is fast, but it moves the money
-- before anyone has agreed to supply the order — so a cancellation had to claw
-- back funds that had already left. Now the whole charge lands in the platform
-- account and each farm is paid when it confirms its order, which is also the
-- moment cancellation stops being possible. Before that point a cancellation is
-- a plain refund out of money we still hold.
DO $$ BEGIN
  ALTER TABLE settlements DROP CONSTRAINT IF EXISTS settlements_payout_state_chk;
  ALTER TABLE settlements ADD CONSTRAINT settlements_payout_state_chk
    CHECK (payout_state IN ('split','escrow','held','pending','transferred','failed','refunded'));
EXCEPTION WHEN others THEN NULL; END $$;

-- Escrowed earnings are swept for release, so they need the same index 'held'
-- has.
CREATE INDEX IF NOT EXISTS idx_settlements_escrow
  ON settlements(payout_state) WHERE payout_state = 'escrow';

-- Refunds. A cancelled order returns the customer's money minus what was
-- already spent moving it: Paystack's fee, which they keep, and our own
-- transaction charge.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS refund_reference TEXT;

CREATE TABLE IF NOT EXISTS refunds (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      UUID REFERENCES orders(id) ON DELETE SET NULL,
  payment_id    UUID REFERENCES payments(id) ON DELETE SET NULL,
  user_id       UUID REFERENCES users(id) ON DELETE SET NULL,
  -- What the order cost, what we kept, and what went back.
  order_total   NUMERIC(12,2) NOT NULL,
  withheld      NUMERIC(12,2) NOT NULL DEFAULT 0,
  amount        NUMERIC(12,2) NOT NULL,
  reason        TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending | processed | failed
  provider_ref  TEXT,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_refunds_order ON refunds(order_id);
-- One refund per order: a retry updates the row rather than paying twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_refund_order ON refunds(order_id)
  WHERE order_id IS NOT NULL;

-- Payment status is Paystack's to state, not ours to remember: the order
-- screen re-verifies against them. This records when we last asked, so a
-- screen refresh doesn't mean a round trip every time.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider_checked_at TIMESTAMPTZ;

-- ═════════════════════════════════════════════════════════════════════════════
-- NEW: Farm reports — a customer raising a problem about a farm they bought from.
-- ═════════════════════════════════════════════════════════════════════════════
-- Deliberately scoped to farms the reporter has actually ordered from: a report
-- is about a transaction that happened, and that scoping is also what stops the
-- feature being used to file complaints about farms at random.
CREATE TABLE IF NOT EXISTS farm_reports (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seller_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The order being complained about, when there is one.
  order_id    UUID REFERENCES orders(id) ON DELETE SET NULL,
  reason      TEXT NOT NULL,
  details     TEXT,
  -- Proof of transaction: a receipt or screenshot, stored like any other
  -- upload and referenced by its relative key.
  evidence_url TEXT,
  status      TEXT NOT NULL DEFAULT 'open',  -- open | reviewing | resolved | dismissed
  admin_note  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_farm_reports_seller ON farm_reports(seller_id);
CREATE INDEX IF NOT EXISTS idx_farm_reports_reporter ON farm_reports(reporter_id);
CREATE INDEX IF NOT EXISTS idx_farm_reports_status ON farm_reports(status);

-- ═════════════════════════════════════════════════════════════════════════════
-- NEW: JuniPay replaces Paystack as the payment provider.
-- ═════════════════════════════════════════════════════════════════════════════
-- Rows written under Paystack stay exactly as they are — they record what
-- actually happened — so every payment now says which gateway handled it.
--
-- NOT called `provider`: that column already exists on payments and holds the
-- mobile-money NETWORK (mtn | vod | atl). Reusing it would have conflated the
-- network with the gateway.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS gateway TEXT;
-- Everything already in the table was taken through Paystack.
UPDATE payments SET gateway = 'paystack' WHERE gateway IS NULL;
ALTER TABLE payments ALTER COLUMN gateway SET DEFAULT 'junipay';
-- JuniPay's own transaction id ("COL…"/"DIS…"). Status is checked by THIS id,
-- not by our reference, so a payment we can't match later is a payment we
-- can't verify.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider_trans_id TEXT;
CREATE INDEX IF NOT EXISTS idx_payments_provider_trans ON payments(provider_trans_id);

-- Settlements are paid out by transfer; record which gateway moved the money.
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS payout_gateway TEXT;
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS provider_trans_id TEXT;

-- Payout accounts were verified against Paystack and carry Paystack's bank
-- codes. JuniPay publishes its own codes from /getbanks and will not accept
-- the others, so a Paystack-verified account has to be re-verified before it
-- can receive money. This column is what tells them apart; a row that isn't
-- 'junipay' reads as unverified to the app.
ALTER TABLE payout_methods ADD COLUMN IF NOT EXISTS verify_provider TEXT;
UPDATE payout_methods SET verify_provider = 'paystack'
 WHERE verify_provider IS NULL AND verified_at IS NOT NULL;

-- Refunds are disbursements under JuniPay (there is no refund endpoint), so a
-- refund needs a destination and has a provider id of its own.
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS gateway TEXT;
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS channel TEXT;
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS destination TEXT;
