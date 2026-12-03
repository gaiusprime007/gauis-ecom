import { updateOrderStatusSchema } from "./orders.validation.js";
import {
  listMyOrders,
  getMyOrderDetail,
  cancelMyOrder,
  adminListOrders,
  adminGetOrderDetail,
  adminUpdateOrderStatus,
  orderHasSeller,
  getFarmOrderDetail,
} from "./orders.service.js";

/**
 * A farm may only view/act on orders containing its own products; the
 * platform owner may act on any.
 */
async function canManageOrder(req, res, orderId) {
  if (req.user.role !== "farm") return true;
  if (await orderHasSeller(orderId, req.user.id)) return true;
  res.status(403).json({ success: false, message: "This order does not include your products." });
  return false;
}

// Customer
export async function myOrders(req, res, next) {
  try {
    const orders = await listMyOrders(req.user.id);
    res.json({ success: true, orders });
  } catch (err) { next(err); }
}

export async function myOrderDetail(req, res, next) {
  try {
    const data = await getMyOrderDetail(req.user.id, req.params.id);
    if (!data) return res.status(404).json({ success: false, message: "Order not found" });
    res.json({ success: true, ...data });
  } catch (err) { next(err); }
}

export async function myCancelOrder(req, res, next) {
  try {
    const updated = await cancelMyOrder(req.user.id, req.params.id);
    if (!updated) {
      return res.status(409).json({
        success: false,
        message:
          "This order can no longer be cancelled — the farm has already confirmed it.",
      });
    }
    res.json({ success: true, order: updated });
  } catch (err) { next(err); }
}

// Admin
export async function adminOrders(req, res, next) {
  try {
    const { status } = req.query;
    const seller_id = req.user.role === "farm" ? req.user.id : undefined;
    const orders = await adminListOrders({ status, seller_id });
    res.json({ success: true, orders });
  } catch (err) { next(err); }
}

export async function adminOrderDetail(req, res, next) {
  try {
    if (!(await canManageOrder(req, res, req.params.id))) return;

    // A farm gets the fulfilment view — its own items, who to call, and where
    // to deliver — with no payment summary. The platform owner gets the full
    // administrative record.
    const data =
      req.user.role === "farm"
        ? await getFarmOrderDetail(req.user.id, req.params.id)
        : await adminGetOrderDetail(req.params.id);

    if (!data) return res.status(404).json({ success: false, message: "Order not found" });
    res.json({ success: true, ...data });
  } catch (err) { next(err); }
}

export async function adminSetStatus(req, res, next) {
  try {
    if (!(await canManageOrder(req, res, req.params.id))) return;

    const payload = updateOrderStatusSchema.parse(req.body);
    const updated = await adminUpdateOrderStatus(
      req.params.id,
      payload.status,
      req.user.id
    );
    if (!updated) return res.status(404).json({ success: false, message: "Order not found" });
    res.json({ success: true, order: updated });
  } catch (err) { next(err); }
}
