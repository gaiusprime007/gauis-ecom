import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

let currentOrder;
let savedPayment;
let providerData;
let providerRequest;
const client = {
  async query(sql, args = []) {
    if (sql.startsWith('SELECT * FROM orders')) return { rows: currentOrder ? [currentOrder] : [] };
    if (sql.startsWith('SELECT * FROM payments')) return { rows: [] };
    if (sql.includes('INSERT INTO payments')) return { rows: [{ id: 'payment', reference: args[0] }] };
    return { rows: [] };
  },
  release() {},
};
const pool = {
  async connect() { return client; },
  async query(sql) {
    if (sql.startsWith('SELECT * FROM payments')) return { rows: savedPayment ? [savedPayment] : [] };
    return { rows: [] };
  },
};
mock.module('../src/configs/db.js', { defaultExport: pool });
mock.module('../src/modules/payments/payments.service.js', { namedExports: {
  ensureFarmSubaccount: async () => 'ACCT_test',
  paystack: async (path, options) => { providerRequest = { path, options }; return providerData; },
} });
const { initializeOrderPayment, verifyOrderPayment } = await import('../src/modules/payments/order-payments.service.js');

test('only the order owner can initialize payment', async () => {
  currentOrder = null;
  await assert.rejects(initializeOrderPayment('buyer', 'order', 'buyer@example.com'), { status: 404 });
});
test('payment is refused until the farm accepts', async () => {
  currentOrder = { status: 'pending', seller_id: 'farm' };
  await assert.rejects(initializeOrderPayment('buyer', 'order', 'buyer@example.com'), { status: 409 });
});
test('accepted order sends the farm goods and delivery as a flat split', async () => {
  currentOrder = { status: 'confirmed', seller_id: 'farm', subtotal: '100.00', delivery_fee: '10.00', service_fee: '2.20', transaction_fee: '2.15', total: '114.35' };
  providerData = { authorization_url: 'https://checkout.paystack.com/test' };
  await initializeOrderPayment('buyer', 'order', 'buyer@example.com');
  assert.equal(providerRequest.options.body.amount, 11435);
  assert.deepEqual(providerRequest.options.body.split.subaccounts, [{ subaccount: 'ACCT_test', share: 11000 }]);
  assert.equal(providerRequest.options.body.split.bearer_type, 'account');
});
test('a provider success with the wrong amount is rejected', async () => {
  savedPayment = { id: 'payment', reference: 'ref', status: 'pending', currency: 'GHS', amount: 10 };
  providerData = { status: 'success', reference: 'ref', currency: 'GHS', amount: 1 };
  await assert.rejects(verifyOrderPayment('ref', 'buyer'), /do not match/);
});
