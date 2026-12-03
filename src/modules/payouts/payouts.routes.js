import { Router } from "express";
import { authRequired, sellerOnly } from "../../middlewares/auth.js";
import {
  list,
  create,
  remove,
  makeDefault,
  banks,
  resolve,
} from "./payouts.controller.js";

const router = Router();

/**
 * @swagger
 * tags:
 *   - name: Payouts
 *     description: Farm payout (settlement) accounts. No customer card data.
 */

/**
 * @swagger
 * /payouts:
 *   get:
 *     summary: List my payout methods (masked)
 *     tags: [Payouts]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: List } }
 *   post:
 *     summary: Add a payout method
 *     tags: [Payouts]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [type, provider, account_number, account_name]
 *             properties:
 *               type:           { type: string, enum: [bank, mobile_money] }
 *               provider:       { type: string, example: "MTN MoMo" }
 *               account_number: { type: string }
 *               account_name:   { type: string }
 *               is_default:     { type: boolean }
 *     responses: { 201: { description: Created } }
 */
router.get("/", authRequired(), sellerOnly(), list);
// Verification lookups — both hit Paystack, both are seller-only.
router.get("/banks", authRequired(), sellerOnly(), banks);
router.post("/resolve", authRequired(), sellerOnly(), resolve);
router.post("/", authRequired(), sellerOnly(), create);

/**
 * @swagger
 * /payouts/{id}:
 *   delete:
 *     summary: Delete a payout method
 *     tags: [Payouts]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Deleted } }
 */
router.delete("/:id", authRequired(), sellerOnly(), remove);

/**
 * @swagger
 * /payouts/{id}/default:
 *   patch:
 *     summary: Set a payout method as default
 *     tags: [Payouts]
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Updated } }
 */
router.patch("/:id/default", authRequired(), sellerOnly(), makeDefault);

export default router;
