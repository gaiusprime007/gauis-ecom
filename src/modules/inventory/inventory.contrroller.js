import { upsertInventorySchema, adjustStockSchema } from "./inventory.validation.js";
import {
  upsertInventory,
  adjustStock,
  getInventory,
  listInventory,
  productOwner,
} from "./inventory.service.js";

/**
 * A farm may only read/modify stock for its own products; the platform owner
 * ('admin') may touch any. Returns true when the caller is allowed through.
 */
async function canManageProduct(req, res, productId) {
  if (req.user.role !== "farm") return true;

  const owner = await productOwner(productId);
  if (owner === undefined) {
    res.status(404).json({ success: false, message: "Product not found" });
    return false;
  }
  if (owner !== req.user.id) {
    res.status(403).json({ success: false, message: "This product belongs to another farm." });
    return false;
  }
  return true;
}

export async function upsert(req, res, next) {
  try {
    const payload = upsertInventorySchema.parse(req.body);
    if (!(await canManageProduct(req, res, payload.product_id))) return;

    const row = await upsertInventory(payload);
    res.status(201).json({ success: true, inventory: row });
  } catch (err) {
    next(err);
  }
}

export async function adjust(req, res, next) {
  try {
    const payload = adjustStockSchema.parse(req.body);
    if (!(await canManageProduct(req, res, req.params.productId))) return;

    const row = await adjustStock(req.params.productId, payload.delta);
    res.json({ success: true, inventory: row });
  } catch (err) {
    next(err);
  }
}

export async function getOne(req, res, next) {
  try {
    if (!(await canManageProduct(req, res, req.params.productId))) return;

    const row = await getInventory(req.params.productId);
    if (!row) return res.status(404).json({ success: false, message: "Inventory not found" });
    res.json({ success: true, inventory: row });
  } catch (err) {
    next(err);
  }
}

export async function list(req, res, next) {
  try {
    const { q } = req.query;
    // Farms are scoped to their own catalogue; the platform owner sees all.
    const seller_id = req.user.role === "farm" ? req.user.id : undefined;
    const rows = await listInventory({ q, seller_id });
    res.json({ success: true, inventory: rows });
  } catch (err) {
    next(err);
  }
}
