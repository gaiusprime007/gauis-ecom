import { Router } from "express";
import { authRequired, platformAdminOnly } from "../../middlewares/auth.js";
import * as c from "./admin.controller.js";

const router = Router();

// Every super-admin route requires an authenticated platform owner (role='admin').
router.use(authRequired(), platformAdminOnly());

/**
 * @swagger
 * tags:
 *   - name: Admin
 *     description: Platform owner (super-admin) console endpoints.
 */

/**
 * @swagger
 * /admin/overview:
 *   get:
 *     summary: Platform overview metrics
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Stats } }
 */
router.get("/overview", c.overview);

// Users
router.get("/users", c.users);
router.patch("/users/:id/suspend", c.suspendUser);
router.patch("/users/:id/activate", c.activateUser);

// Farms
router.get("/farms", c.farms);
router.get("/farms/:id", c.farm);
router.get("/farms/:id/products", c.farmProducts);
router.patch("/farms/:id/suspend", c.suspendFarm);

// Platform-wide orders (each row is one farm's order).
router.get("/orders", c.orders);
router.patch("/farms/:id/activate", c.activateFarm);

// Catalogue & money
router.get("/products", c.products);
router.get("/transactions", c.transactions);

export default router;
