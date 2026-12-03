import { createProductSchema, updateProductSchema } from "./products.validation.js";
import pool from "../../../configs/db.js";
import { farmDeliveryFee } from "../../checkout/delivery.js";
import {
  listProducts,
  getProduct,
  createProduct,
  updateProduct,
  deleteProduct,
  syncProductMedia,
  listProductMediaKeys,
} from "./products.servce.js";
import { storage } from "../../../lib/storage/index.js";

/** Best-effort file cleanup — never let a storage hiccup fail the request. */
async function removeFiles(keys) {
  await Promise.all(
    (keys || []).map((k) =>
      storage.remove(k).catch((e) => console.error("Media cleanup failed:", k, e.message))
    )
  );
}

/**
 * A farm may only touch its own products; the platform owner ('admin') may
 * touch any. Returns the product, or sends the appropriate error response.
 */
async function assertCanManage(req, res) {
  const product = await getProduct(req.params.id, { only_active: false });
  if (!product) {
    res.status(404).json({ success: false, message: "Product not found" });
    return null;
  }
  if (req.user.role === "farm" && product.seller_id !== req.user.id) {
    res.status(403).json({ success: false, message: "This product belongs to another farm." });
    return null;
  }
  return product;
}

export async function list(req, res, next) {
  try {
    const { category_id, q } = req.query;
    const products = await listProducts({ category_id, q, only_active: true });
    res.json({ success: true, products });
  } catch (err) { next(err); }
}

export async function detail(req, res, next) {
  try {
    const product = await getProduct(req.params.id, { only_active: true });
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });

    // Delivery tag for the product screen: whether this farm delivers to the
    // caller's address, and what it charges there. Resolved against a given
    // `address_id`, else the signed-in customer's default address.
    let delivery = null;
    if (product.seller_id) {
      const address = await resolveAddress(req);
      if (address) {
        const fee = await farmDeliveryFee(product.seller_id, address);
        delivery = {
          address_id: address.id,
          city: address.city,
          region: address.region,
          available: fee !== null,
          // No delivery means the item can't be sent there, so there is
          // nothing to charge.
          fee: fee ?? 0,
        };
      }
    }

    res.json({ success: true, product, delivery });
  } catch (err) { next(err); }
}

/** The address a delivery tag should be judged against. */
async function resolveAddress(req) {
  if (!req.user?.id) return null;
  const { rows } = req.query.address_id
    ? await pool.query(
        `SELECT id, city, region FROM addresses WHERE id = $1 AND user_id = $2 LIMIT 1`,
        [req.query.address_id, req.user.id]
      )
    : await pool.query(
        `SELECT id, city, region FROM addresses WHERE user_id = $1
          ORDER BY is_default DESC, created_at ASC LIMIT 1`,
        [req.user.id]
      );
  return rows[0] ?? null;
}

// Admin endpoints (a farm sees only its own products; the platform owner sees all)
export async function adminList(req, res, next) {
  try {
    const { category_id, q } = req.query;
    const seller_id = req.user.role === "farm" ? req.user.id : undefined;
    const products = await listProducts({ category_id, q, seller_id, only_active: false });
    res.json({ success: true, products });
  } catch (err) { next(err); }
}

export async function create(req, res, next) {
  try {
    const { media, ...payload } = createProductSchema.parse(req.body);
    // Tie the product to the creating farm (platform owner may create unowned).
    const seller_id = req.user.role === "farm" ? req.user.id : payload.seller_id ?? null;
    const created = await createProduct({ ...payload, seller_id });

    if (media?.length) await syncProductMedia(created.id, media);

    const product = await getProduct(created.id, { only_active: false });
    res.status(201).json({ success: true, product });
  } catch (err) { next(err); }
}

export async function update(req, res, next) {
  try {
    const existing = await assertCanManage(req, res);
    if (!existing) return;

    const { media, ...payload } = updateProductSchema.parse(req.body);
    const updated = await updateProduct(req.params.id, payload);
    if (!updated) return res.status(404).json({ success: false, message: "Product not found" });

    // `media` omitted = leave the gallery alone; `media: []` = clear it.
    if (media !== undefined) {
      const orphaned = await syncProductMedia(req.params.id, media);
      await removeFiles(orphaned);
    }

    const product = await getProduct(req.params.id, { only_active: false });
    res.json({ success: true, product });
  } catch (err) { next(err); }
}

export async function remove(req, res, next) {
  try {
    const existing = await assertCanManage(req, res);
    if (!existing) return;

    // Grab the keys before the cascade wipes the rows.
    const keys = await listProductMediaKeys(req.params.id);
    const result = await deleteProduct(req.params.id);
    if (!result.deleted) return res.status(404).json({ success: false, message: "Product not found" });

    await removeFiles(keys);
    res.json({ success: true, ...result });
  } catch (err) { next(err); }
}
