import crypto from 'crypto';
import pool from '../../configs/db.js';
import { ensureFarmSubaccount, paystack } from './payments.service.js';

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

// Each accepted farm order is paid separately. The server owns both the price
// and the destination. A pending attempt stays reserved if the provider times
// out, because the provider may already have created a payable transaction.
export async function initializeOrderPayment(userId, orderId, email) {
  const client = await pool.connect();
  let payment;
  let order;
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE', [orderId, userId]);
    order = result.rows[0];
    if (!order) throw fail('Order not found.', 404);
    if (order.status !== 'confirmed') throw fail('The farm must accept this order before payment.');
    if (!order.seller_id) throw fail('This order has no farm to receive payment.');
    const existing = await client.query("SELECT * FROM payments WHERE (order_id = $1 OR (gateway IS DISTINCT FROM 'paystack_order' AND group_id = $2)) AND status IN ('pending','success') ORDER BY created_at DESC LIMIT 1", [orderId, order.group_id]);
    if (existing.rows[0]) {
      const p = existing.rows[0];
      if (p.status === 'success') throw fail('This order has already been paid.');
      if (p.gateway === 'paystack_order' && p.authorization_url) {
        await client.query('COMMIT');
        return { reference: p.reference, authorization_url: p.authorization_url };
      }
      throw fail('A payment is already being processed for this order.');
    }
    const subaccount = await ensureFarmSubaccount(order.seller_id);
    if (!subaccount) throw fail('The farm must configure a valid Paystack payout account before payment.');
    const reference = `GS-${crypto.randomUUID()}`;
    const inserted = await client.query(`INSERT INTO payments (reference, order_id, user_id, amount, fee, paystack_fee, method, status, gateway, currency)
      VALUES ($1,$2,$3,$4,$5,$6,'card','pending','paystack_order','GHS') RETURNING *`,
      [reference, orderId, userId, order.total, order.service_fee, order.transaction_fee]);
    payment = inserted.rows[0];
    await client.query('COMMIT');
    // The platform keeps the service and transaction fees; the farm receives
    // the full goods and delivery amount. Paystack fees are borne by platform.
    const farmShare = Math.round((Number(order.subtotal) + Number(order.delivery_fee)) * 100);
    const data = await paystack('/transaction/initialize', { method: 'POST', body: {
      email, amount: Math.round(Number(order.total) * 100), currency: 'GHS', reference,
      callback_url: process.env.PAYSTACK_CALLBACK_URL || undefined,
      split: { name: `order-${orderId}`, type: 'flat', currency: 'GHS', bearer_type: 'account', subaccounts: [{ subaccount, share: farmShare }] },
      metadata: { order_id: orderId, user_id: userId },
    }});
    await pool.query('UPDATE payments SET authorization_url = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [payment.id, data.authorization_url]);
    return { reference, authorization_url: data.authorization_url };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already committed */ }
    throw err;
  } finally { client.release(); }
}

export async function verifyOrderPayment(reference, userId = null) {
  const found = await pool.query("SELECT * FROM payments WHERE reference = $1 AND gateway = 'paystack_order' AND ($2::uuid IS NULL OR user_id = $2)", [reference, userId]);
  const payment = found.rows[0];
  if (!payment) throw fail('Payment not found.', 404);
  if (payment.status === 'success') return { success: true, status: 'success', reference };
  const data = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`);
  if (data.status !== 'success') {
    if (data.status === 'failed') await pool.query("UPDATE payments SET status = 'failed', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'pending'", [payment.id]);
    return { success: false, status: data.status, reference };
  }
  if (data.reference !== reference || data.currency !== payment.currency || Number(data.amount) !== Math.round(Number(payment.amount) * 100)) throw fail('Paystack payment details do not match the order.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query('SELECT p.*, o.seller_id, o.subtotal, o.delivery_fee, o.service_fee FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.id = $1 FOR UPDATE OF p', [payment.id]);
    const p = locked.rows[0];
    if (!p) throw fail('Payment order not found.');
    if (p.status !== 'success') {
      await client.query("UPDATE payments SET status = 'success', gateway_response = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [p.id, JSON.stringify(data)]);
      await client.query(`INSERT INTO settlements (order_id, seller_id, payment_id, gross, commission, delivery, net, status, payout_state)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'settled','split') ON CONFLICT (order_id, seller_id) DO NOTHING`,
        [p.order_id, p.seller_id, p.id, p.subtotal, p.service_fee, p.delivery_fee, Number(p.subtotal) + Number(p.delivery_fee)]);
    }
    await client.query('COMMIT');
  } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
  return { success: true, status: 'success', reference };
}
