import jwt from "jsonwebtoken";
import db from "../configs/db.js";

export function authRequired() {
  return async (req, res, next) => {
    try {
      const header = req.headers.authorization || "";
      const [type, token] = header.split(" ");

      if (type !== "Bearer" || !token) {
        return res.status(401).json({ success: false, message: "Missing or invalid Authorization header" });
      }

      let payload;
      try {
        payload = jwt.verify(token, process.env.JWT_SECRET);
      } catch {
        return res.status(401).json({ success: false, message: "Invalid or expired token" });
      }

      const { rows } = await db.query(
        `SELECT id, phone_number, email, full_name, first_name, last_name,
                farm_name, branch_name, is_branch, location, farm_display_name,
                region, delivery_fee, role, status, is_verified, created_at
         FROM users WHERE id = $1 LIMIT 1`,
        [payload.userId]
      );

      if (rows.length === 0) {
        return res.status(401).json({ success: false, message: "User not found" });
      }

      const user = rows[0];
      if (user.status === "suspended") {
        return res.status(403).json({ success: false, message: "Your account has been suspended." });
      }

      req.user = user;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Allow only the listed roles. Example: requireRoles("farm", "admin").
 */
export function requireRoles(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res
        .status(403)
        .json({ success: false, message: "You do not have access to this resource" });
    }
    next();
  };
}

/** Seller management (a farm managing its own store, or the platform owner). */
export function sellerOnly() {
  return requireRoles("farm", "admin");
}

/** Platform owner / super-admin only. */
export function platformAdminOnly() {
  return requireRoles("admin");
}

/**
 * @deprecated Back-compat alias. Historically gated on role === 'admin'.
 * Seller (farm) management now uses sellerOnly(); the super-admin console uses
 * platformAdminOnly().
 */
export function adminOnly() {
  return sellerOnly();
}

/**
 * Attaches `req.user` when a valid token is present, and does nothing when
 * it isn't.
 *
 * For endpoints that are public but richer when signed in — the product page
 * is browsable by anyone, yet a signed-in customer also gets a delivery tag
 * for their own address.
 */
export function authOptional() {
  const required = authRequired();
  return (req, res, next) => {
    const header = req.headers.authorization ?? "";
    if (!header.startsWith("Bearer ")) return next();
    // Reuse authRequired's verification, but never let it reject the request.
    const fakeRes = {
      status: () => ({ json: () => next() }),
      json: () => next(),
    };
    required(req, fakeRes, next);
  };
}
