# GroceryStore Backend — new additions

This extends the existing Express + Postgres API to fully complement the **mobile
app** (customer + farmer) and the **super-admin web console**.

## 1. Run the migration first

New columns/tables are added idempotently. Apply them:

```bash
npm run migrate      # runs db/schema.sql against your DB
```

What it adds:
- `users`: `first_name`, `last_name`, `status` (active|suspended), `farm_name`; role check now allows `customer | farm | admin`.
- `products`: `seller_id` → the farm that owns the product.
- new tables: **`payments`** (Paystack trail + your fee) and **`payout_methods`** (farm settlement accounts).

## 2. Roles

| Role | Who | Access |
|---|---|---|
| `customer` | shopper (mobile app) | store, cart, checkout, orders, own profile/addresses |
| `farm` | seller (mobile app "Sell" account) | manage **own** products/inventory/categories/orders, payout methods |
| `admin` | **you**, the platform owner | the super-admin console (`/admin/*`) |

Middleware in `src/middlewares/auth.js`: `authRequired()`, `sellerOnly()` (farm+admin),
`platformAdminOnly()` (admin), `requireRoles(...)`. Suspended users are blocked at auth.
`adminOnly()` is kept as a back-compat alias of `sellerOnly()`.

> Make yourself an admin once: `UPDATE users SET role='admin' WHERE phone_number='+233...';`

## 3. Auth & profile

- `POST /auth/verify-otp` now accepts optional **`account_type`** (`user`|`farm`),
  `first_name`, `last_name`, `email`, `farm_name` — set on first sign-up. Role is
  derived from `account_type` (never downgrades an existing admin/farm).
- `GET /users/me` returns `role`, `status`, name fields.
- **`PATCH /users/me`** — update `first_name`, `last_name`, `email`, `farm_name`.

## 4. Payments (Paystack) — `src/modules/payments`

- `POST /payments/initialize` `{ amount, email?, order_id?, method? }`
  → creates a Paystack transaction, records a `pending` payment, returns
  `{ authorization_url, access_code, reference }`.
- `POST /payments/verify` `{ reference }` → server-side verify, marks payment
  `success/failed`, moves the linked order to `processing`. **Records your fee.**
- `POST /payments/webhook` → Paystack webhook, **HMAC-SHA512 signature verified**
  against the raw body (set this URL in your Paystack dashboard).
- Needs `PAYSTACK_SECRET_KEY` (+ optional `PAYSTACK_CALLBACK_URL`,
  `PLATFORM_CHARGE_RATE`). Without the secret key these endpoints return 501.

## 5. Payout methods (farms) — `src/modules/payouts`

- `GET /payouts` · `POST /payouts` · `DELETE /payouts/:id` · `PATCH /payouts/:id/default`
- Account numbers are **masked** in responses (last 4). Customer cards are never
  stored — Paystack owns those.

## 6. Super-admin console — `src/modules/admin` (all `platformAdminOnly`)

- `GET /admin/overview` — users/farms/products/orders counts, GMV, platform
  revenue, suspended count, 6-month revenue & orders series.
- `GET /admin/users` `?q&status` · `PATCH /admin/users/:id/suspend|activate`
- `GET /admin/farms` `?q&status` · `GET /admin/farms/:id` · `GET /admin/farms/:id/products`
  · `PATCH /admin/farms/:id/suspend|activate`
- `GET /admin/products` `?q&farm_id` · `GET /admin/transactions` `?q&status`

These match the endpoint paths the super-admin web app expects
(`grocerystore_superadmin/src/config.ts`). Flip `USE_MOCKS=false` there to go live.

## 7. Env

See `.env.example` for all variables (DB, JWT, OTP, and the new Paystack keys).

## Notes / next steps for the backend dev
- An order can contain items from multiple farms; `admin/transactions` reports the
  customer + amounts. Per-farm payout splitting (Paystack subaccounts) is a future
  enhancement — the `seller_id` link and payout accounts are already in place.
- SMS: `POST /auth/request-otp` still returns `dev_otp` in non-production. Wire a real
  SMS provider where noted in `auth.controller.js`.
