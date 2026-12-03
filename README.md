# Farm House API

Express and PostgreSQL backend for the Farm House grocery marketplace. It serves the Flutter customer/farm app and the separate super-admin dashboard. Each farm receives its own order and manages its fulfilment.

## Handover status

The current payment changes implement order creation before payment: the farm accepts the order, the buyer opens Paystack checkout, and the API verifies the payment and records the farm's split. The integration has only had focused mocked tests; database, app, webhook, Paystack sandbox and end-to-end testing are still required. Treat the payment flow as work in progress, not production-ready. Existing JuniPay callback and recovery code remains for historical transactions; the new charge routes are disabled.

A Paystack initialization request that times out before an authorization URL is stored can leave a pending payment that requires reconciliation. Review payment retry, refund and reconciliation handling before accepting real money.

## Requirements

- Node.js 22 and npm.
- PostgreSQL and an empty database for development. Schema setup uses `db/schema.sql`; inspect it and back up any existing database before running it.
- Paystack test credentials and configured farm payout details to exercise payments. Use only test accounts for development.

## Setup

```sh
npm ci
cp .env.example .env
# Edit .env with local database settings, a long random JWT_SECRET,
# and any provider credentials required for your test environment.
npm run migrate
npm run dev
```

The server defaults to port 5000 unless `PORT` is set. It starts notification, payout and checkout recovery background jobs; inspect their configuration before running it against any shared or live database. Local uploaded media is stored in `uploads/` and is excluded from Git. Environment files and credentials must be transferred securely outside the repository.

`npm run seed:admin` creates an admin account according to the seed script; read `db/seed-admin.js` before running it. Review `db/sample-data.sql` and the sample seed command before use. Do not seed a production database with development data.

## API and code layout

- Swagger UI: `/api/docs`; health: `/health`.
- Main routes: `/auth`, `/products`, `/cart`, `/checkout`, `/orders`, `/payments`, `/payouts`, `/admin`, `/media`, `/settlements`, `/notifications`, `/delivery` and `/reports`.
- `src/modules/`: feature controllers, services, routes and validation.
- `db/schema.sql`: PostgreSQL schema and incremental `ALTER` statements.
- `src/modules/payments/order-payments.service.js`: Paystack order initialization and verification.
- `test/order-payments.test.js`: focused payment tests.

Run the focused tests with Node 22:

```sh
node --experimental-test-module-mocks --test test/order-payments.test.js
```

## Before deployment

Use a protected HTTPS endpoint and configure the Paystack webhook and callback for the target environment. Verify order ownership, split destination, currency and amount, cancellation, refunds, duplicate payments and webhook retry handling in a sandbox. Confirm payout provider and legacy reconciliation behaviour, configure database backups, and review auth, logging and secrets. The committed `.env.example` contains placeholders only. Rotate any provider key previously exposed in a project file.
