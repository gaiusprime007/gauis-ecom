import pool from "../../configs/db.js";
import { ORDER_STATUS_LABELS } from "../orders/orders.service.js";
import { sendMail, suspensionEmail, reinstatementEmail } from "../../lib/mailer.js";

// ─── Overview ────────────────────────────────────────────────────────────────
export async function getOverview() {
  const [counts, money, series] = await Promise.all([
    pool.query(`
      SELECT
        (SELECT COUNT(*) FROM users WHERE role = 'customer')                       AS total_users,
        (SELECT COUNT(*) FROM users WHERE role = 'farm')                           AS total_farms,
        (SELECT COUNT(*) FROM products)                                            AS total_products,
        (SELECT COUNT(*) FROM orders)                                              AS total_orders,
        (SELECT COUNT(*) FROM users WHERE role = 'customer' AND status = 'active') AS active_users,
        (SELECT COUNT(*) FROM users WHERE status = 'suspended')                    AS suspended_accounts
    `),
    pool.query(`
      SELECT
        COALESCE(SUM(amount) FILTER (WHERE status = 'success'), 0) AS gmv,
        COALESCE(SUM(fee)    FILTER (WHERE status = 'success'), 0) AS platform_revenue
      FROM payments
    `),
    pool.query(`
      SELECT to_char(date_trunc('month', created_at), 'Mon') AS label,
             date_trunc('month', created_at) AS m,
             COALESCE(SUM(fee) FILTER (WHERE status = 'success'), 0) AS revenue,
             COUNT(*) AS orders
      FROM payments
      WHERE created_at >= (CURRENT_DATE - INTERVAL '6 months')
      GROUP BY 1, 2
      ORDER BY 2
    `),
  ]);

  const c = counts.rows[0];
  const m = money.rows[0];
  return {
    total_users: Number(c.total_users),
    total_farms: Number(c.total_farms),
    total_products: Number(c.total_products),
    total_orders: Number(c.total_orders),
    gmv: Number(m.gmv),
    platform_revenue: Number(m.platform_revenue),
    active_users: Number(c.active_users),
    suspended_accounts: Number(c.suspended_accounts),
    revenue_series: series.rows.map((r) => ({ label: r.label, value: Number(r.revenue) })),
    orders_series: series.rows.map((r) => ({ label: r.label, value: Number(r.orders) })),
  };
}

// ─── Users ───────────────────────────────────────────────────────────────────
export async function listUsers({ q, status }) {
  const filters = [`u.role = 'customer'`];
  const values = [];
  let i = 1;
  if (status && status !== "all") {
    filters.push(`u.status = $${i++}`);
    values.push(status);
  }
  if (q) {
    filters.push(`(u.full_name ILIKE $${i} OR u.phone_number ILIKE $${i} OR u.email ILIKE $${i})`);
    values.push(`%${q}%`);
    i++;
  }
  const { rows } = await pool.query(
    `SELECT u.id, u.first_name, u.last_name, u.full_name, u.phone_number, u.email,
            u.status, u.created_at,
            (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders_count,
            (SELECT COALESCE(SUM(total),0) FROM orders o
              WHERE o.user_id = u.id
                AND o.status IN ('processing','shipped','delivered')) AS total_spent,
            EXISTS(SELECT 1 FROM payments p WHERE p.user_id = u.id) AS has_payment_method
     FROM users u
     WHERE ${filters.join(" AND ")}
     ORDER BY u.created_at DESC`,
    values
  );
  return rows.map((r) => ({ ...r, orders_count: Number(r.orders_count), total_spent: Number(r.total_spent) }));
}

/**
 * Suspend or reinstate an account.
 *
 * Suspension records **why**, so the person can be told and the decision is
 * auditable. Enforcement is immediate everywhere it matters: the auth
 * middleware rejects a suspended account on its very next request (so an app
 * already signed in is kicked out), and the login paths refuse to issue a new
 * token.
 *
 * The notification email is sent after the status is committed and never
 * blocks it — a mail failure must not leave an account half-suspended.
 */
export async function setUserStatus(id, status, { reason, actorId } = {}) {
  const suspending = status === "suspended";

  const { rows } = await pool.query(
    `UPDATE users SET
        status = $2,
        suspension_reason = CASE WHEN $2 = 'suspended' THEN $3 ELSE NULL END,
        suspended_at      = CASE WHEN $2 = 'suspended' THEN CURRENT_TIMESTAMP ELSE NULL END,
        suspended_by      = CASE WHEN $2 = 'suspended' THEN $4::uuid ELSE NULL END,
        updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND role <> 'admin'
     RETURNING id, status, email, role, suspension_reason, suspended_at,
               COALESCE(farm_display_name, farm_name, full_name) AS name`,
    [id, status, suspending ? (reason ?? "No reason provided") : null, actorId ?? null]
  );

  const user = rows[0];
  if (!user) return null;

  const isFarm = user.role === "farm";
  const mail = suspending
    ? suspensionEmail({ name: user.name, reason: user.suspension_reason, isFarm })
    : reinstatementEmail({ name: user.name, isFarm });

  const result = await sendMail({ to: user.email, ...mail });

  return {
    id: user.id,
    status: user.status,
    suspension_reason: user.suspension_reason,
    suspended_at: user.suspended_at,
    // Reported so the console can say plainly whether the person was told.
    notified: result.delivered,
    notify_error: result.delivered ? undefined : result.reason,
  };
}

// ─── Farms ───────────────────────────────────────────────────────────────────
export async function listFarms({ q, status }) {
  const filters = [`u.role = 'farm'`];
  const values = [];
  let i = 1;
  if (status && status !== "all") {
    filters.push(`u.status = $${i++}`);
    values.push(status);
  }
  if (q) {
    filters.push(`(u.farm_name ILIKE $${i} OR u.branch_name ILIKE $${i} OR u.full_name ILIKE $${i} OR u.phone_number ILIKE $${i})`);
    values.push(`%${q}%`);
    i++;
  }
  const { rows } = await pool.query(
    `SELECT u.id,
            COALESCE(u.farm_display_name, u.farm_name, u.full_name, 'Farm') AS name,
            u.full_name AS owner_name, u.phone_number, u.email, u.status, u.created_at,
            (SELECT COUNT(*) FROM products p WHERE p.seller_id = u.id) AS products_count,
            (SELECT COUNT(DISTINCT oi.order_id) FROM order_items oi
               JOIN products p ON p.id = oi.product_id WHERE p.seller_id = u.id) AS orders_count,
            (SELECT COALESCE(SUM(oi.price * oi.quantity),0) FROM order_items oi
               JOIN products p ON p.id = oi.product_id WHERE p.seller_id = u.id) AS gross_sales,
            pm.type AS payout_type, pm.provider AS payout_provider, pm.account_number AS payout_acct
     FROM users u
     LEFT JOIN LATERAL (
        SELECT type, provider, account_number FROM payout_methods
        WHERE user_id = u.id ORDER BY is_default DESC, created_at DESC LIMIT 1
     ) pm ON TRUE
     WHERE ${filters.join(" AND ")}
     ORDER BY u.created_at DESC`,
    values
  );
  return rows.map(mapFarm);
}

export async function getFarm(id) {
  const rows = await listFarms({});
  return rows.find((f) => f.id === id) || null;
}

export async function farmProducts(id) {
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.price, p.image_url, p.is_active,
            COALESCE(inv.quantity, 0) AS stock, c.name AS category
     FROM products p
     LEFT JOIN product_inventory inv ON inv.product_id = p.id
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.seller_id = $1
     ORDER BY p.name ASC`,
    [id]
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    price: Number(r.price),
    stock: Number(r.stock),
    image_url: r.image_url,
    category: r.category,
    farm_id: id,
    status: r.is_active ? "active" : "inactive",
  }));
}

export async function setFarmStatus(id, status, opts = {}) {
  return setUserStatus(id, status, opts);
}

function mapFarm(r) {
  const mask = (n) => {
    const s = String(n || "").replace(/\s/g, "");
    return s.length <= 4 ? s : `•••• ${s.slice(-4)}`;
  };
  return {
    id: r.id,
    name: r.name,
    owner_name: r.owner_name,
    phone_number: r.phone_number,
    email: r.email,
    status: r.status,
    created_at: r.created_at,
    products_count: Number(r.products_count),
    orders_count: Number(r.orders_count),
    gross_sales: Number(r.gross_sales),
    payout: r.payout_type
      ? { type: r.payout_type, provider: r.payout_provider, masked: mask(r.payout_acct) }
      : null,
  };
}

// ─── Products (all farms) ────────────────────────────────────────────────────
export async function listAllProducts({ q, farm_id }) {
  const filters = [];
  const values = [];
  let i = 1;
  if (farm_id) {
    filters.push(`p.seller_id = $${i++}`);
    values.push(farm_id);
  }
  if (q) {
    filters.push(`(p.name ILIKE $${i} OR c.name ILIKE $${i})`);
    values.push(`%${q}%`);
    i++;
  }
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.price, p.image_url, p.is_active, p.seller_id,
            COALESCE(inv.quantity,0) AS stock, c.name AS category,
            COALESCE(u.farm_display_name, u.farm_name, u.full_name) AS farm_name
     FROM products p
     LEFT JOIN product_inventory inv ON inv.product_id = p.id
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN users u ON u.id = p.seller_id
     ${where}
     ORDER BY p.name ASC`,
    values
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    price: Number(r.price),
    stock: Number(r.stock),
    image_url: r.image_url,
    category: r.category,
    farm_id: r.seller_id,
    farm_name: r.farm_name,
    status: r.is_active ? "active" : "inactive",
  }));
}

// ─── Transactions ────────────────────────────────────────────────────────────
export async function listTransactions({ q, status }) {
  const filters = [];
  const values = [];
  let i = 1;
  if (status && status !== "all") {
    filters.push(`pay.status = $${i++}`);
    values.push(status);
  }
  if (q) {
    filters.push(`(pay.reference ILIKE $${i} OR u.full_name ILIKE $${i})`);
    values.push(`%${q}%`);
    i++;
  }
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT pay.id, pay.reference, pay.amount, pay.fee, pay.status, pay.method, pay.created_at,
            COALESCE(u.full_name, u.phone_number) AS customer_name,
            -- One charge can cover several farms (a basket spanning two farms
            -- becomes one order each, tied by group_id). Return what each farm
            -- actually earns from this payment, not just their names — the
            -- settlement row is the record of what they're paid.
            (
              SELECT COALESCE(
                JSON_AGG(
                  JSON_BUILD_OBJECT(
                    'seller_id', f.seller_id,
                    'name',      f.name,
                    'order_id',  f.order_id,
                    'subtotal',  f.subtotal,
                    'delivery',  f.delivery,
                    'commission', f.commission,
                    'net',       f.net,
                    'payout_state', f.payout_state
                  ) ORDER BY f.name
                ), '[]'::json)
                FROM (
                  SELECT o.seller_id,
                         o.id AS order_id,
                         COALESCE(fu.farm_display_name, fu.farm_name, fu.full_name) AS name,
                         o.subtotal,
                         o.delivery_fee AS delivery,
                         COALESCE(st.commission, 0) AS commission,
                         -- What lands in the farm's account: goods less
                         -- commission, plus the delivery they charged.
                         COALESCE(st.net, o.subtotal + o.delivery_fee) AS net,
                         COALESCE(st.payout_state, 'unknown') AS payout_state
                    FROM orders o
                    JOIN users fu ON fu.id = o.seller_id
                    LEFT JOIN settlements st
                           ON st.order_id = o.id AND st.seller_id = o.seller_id
                   WHERE o.group_id = pay.group_id OR o.id = pay.order_id
                ) f
            ) AS farms
     FROM payments pay
     LEFT JOIN users u ON u.id = pay.user_id
     ${where}
     ORDER BY pay.created_at DESC
     LIMIT 200`,
    values
  );
  return rows.map((r) => ({
    id: r.id,
    reference: r.reference,
    amount: Number(r.amount),
    fee: Number(r.fee),
    status: r.status,
    method: r.method,
    customer_name: r.customer_name,
    // A single farm reads as its name; a split basket lists both.
    farm_name: (r.farms ?? []).map((f) => f.name).join(", ") || null,
    farms: (r.farms ?? []).map((f) => ({
      ...f,
      subtotal: Number(f.subtotal),
      delivery: Number(f.delivery),
      commission: Number(f.commission),
      net: Number(f.net),
    })),
    created_at: r.created_at,
  }));
}

/**
 * Platform-wide order list for the super-admin console.
 *
 * Orders are per-farm — a basket spanning two farms becomes one order each,
 * tied by `group_id` — so every row carries exactly one farm, and the farm's
 * own contact details ride along: when an order stalls, the console should
 * show who to call without a second lookup.
 */
export async function listAllOrders({ q, status } = {}) {
  const filters = [];
  const values = [];
  let i = 1;

  if (status && status !== "all") {
    filters.push(`o.status = $${i++}`);
    values.push(status);
  }
  if (q) {
    filters.push(`(
      o.id::text ILIKE $${i}
      OR COALESCE(fu.farm_display_name, fu.farm_name, fu.full_name) ILIKE $${i}
      OR cu.full_name ILIKE $${i}
      OR cu.phone_number ILIKE $${i}
    )`);
    values.push(`%${q}%`);
    i++;
  }
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";

  const { rows } = await pool.query(
    `SELECT o.id, o.status, o.created_at, o.group_id,
            o.subtotal, o.delivery_fee, o.service_fee, o.transaction_fee, o.total,
            cu.full_name    AS customer_name,
            cu.phone_number AS customer_phone,
            fu.id           AS farm_id,
            COALESCE(fu.farm_display_name, fu.farm_name, fu.full_name) AS farm_name,
            fu.location     AS farm_location,
            fu.phone_number AS farm_phone,
            fu.email        AS farm_email,
            fu.status       AS farm_status,
            (SELECT COALESCE(SUM(oi.quantity), 0)
               FROM order_items oi WHERE oi.order_id = o.id) AS item_count,
            (SELECT ARRAY_AGG(pr.name || ' x' || oi.quantity ORDER BY pr.name)
               FROM order_items oi
               JOIN products pr ON pr.id = oi.product_id
              WHERE oi.order_id = o.id) AS item_names,
            -- How many farms this basket was split across, so a row can say
            -- "1 of 2" instead of looking like a duplicate order.
            (SELECT COUNT(*) FROM orders sib
              WHERE sib.group_id = o.group_id) AS group_size,
            st.payout_state,
            st.net AS farm_net,
            -- The charge that paid for this order, so the console can jump
            -- straight from an order to its transaction.
            pay.reference AS payment_reference,
            pay.status    AS payment_status
       FROM orders o
       LEFT JOIN users cu ON cu.id = o.user_id
       LEFT JOIN users fu ON fu.id = o.seller_id
       LEFT JOIN settlements st
              ON st.order_id = o.id AND st.seller_id = o.seller_id
       LEFT JOIN LATERAL (
         SELECT reference, status FROM payments p
          WHERE p.group_id = o.group_id OR p.order_id = o.id
          ORDER BY p.created_at DESC LIMIT 1
       ) pay ON true
       ${where}
      ORDER BY o.created_at DESC
      LIMIT 200`,
    values
  );

  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    status_label: ORDER_STATUS_LABELS[r.status] ?? r.status,
    created_at: r.created_at,
    group_id: r.group_id,
    group_size: Number(r.group_size),
    item_count: Number(r.item_count),
    item_names: r.item_names ?? [],
    subtotal: Number(r.subtotal),
    delivery_fee: Number(r.delivery_fee),
    service_fee: Number(r.service_fee),
    transaction_fee: Number(r.transaction_fee),
    total: Number(r.total),
    customer: { name: r.customer_name, phone: r.customer_phone },
    payment_reference: r.payment_reference ?? null,
    payment_status: r.payment_status ?? null,
    farm: r.farm_id
      ? {
          id: r.farm_id,
          name: r.farm_name,
          location: r.farm_location,
          phone: r.farm_phone,
          email: r.farm_email,
          status: r.farm_status,
          net: r.farm_net === null ? null : Number(r.farm_net),
          payout_state: r.payout_state ?? "unknown",
        }
      : null,
  }));
}
