import { checkoutSchema } from "./checkout.validation.js";
import { checkout } from "./checkout.service.js";

export async function checkoutHandler(req, res, next) {
  try {
    const payload = checkoutSchema.parse(req.body);
    const result = await checkout(req.user.id, payload.address_id, {
      paymentMethod: payload.payment_method,
      // Legacy paid checkouts are recovered internally, never from new clients.
      fulfilment: payload.fulfilment,
    });

    // A basket spanning two farms produces two orders. `order` stays as the
    // first one so existing clients keep working; `orders` is the full set.
    return res.status(201).json({
      success: true,
      message: result.alreadyPlaced
        ? "Order already placed for this payment"
        : result.orders.length > 1
          ? `${result.orders.length} orders created — one per farm`
          : "Order created",
      order: result.order,
      orders: result.orders,
    });
  } catch (err) {
    next(err);
  }
}
