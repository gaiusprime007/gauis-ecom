import { Router } from "express";
import { authRequired, sellerOnly } from "../../middlewares/auth.js";
import * as c from "./zones.controller.js";

const router = Router();

// The canonical region list is public — the customer's address form uses it too.
router.get("/regions", c.regions);

// A farm manages only its own delivery areas.
router.get("/zones", authRequired(), sellerOnly(), c.list);
router.post("/zones", authRequired(), sellerOnly(), c.create);
router.delete("/zones/:id", authRequired(), sellerOnly(), c.remove);

export default router;
