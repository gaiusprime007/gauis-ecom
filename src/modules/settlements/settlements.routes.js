import { Router } from "express";

import { authRequired, sellerOnly } from "../../middlewares/auth.js";
import {
  sellerEarnings,
  sellerSettlements,
  sellerEarningsByPeriod,
  sellerTransactions,
} from "./settlements.service.js";

const router = Router();

/**
 * @swagger
 * /settlements/earnings:
 *   get:
 *     summary: This farm's earnings totals from the settlement ledger
 *     tags: [Settlements]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: gross / commission / net totals }
 */
router.get("/earnings", authRequired(), sellerOnly(), async (req, res, next) => {
  try {
    res.json({ success: true, data: await sellerEarnings(req.user.id) });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /settlements:
 *   get:
 *     summary: This farm's per-order settlement history
 *     tags: [Settlements]
 *     security: [{ bearerAuth: [] }]
 */
router.get("/", authRequired(), sellerOnly(), async (req, res, next) => {
  try {
    res.json({ success: true, settlements: await sellerSettlements(req.user.id) });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /settlements/earnings/periods:
 *   get:
 *     summary: Earnings for total / month / week / day, each with its change
 *     tags: [Settlements]
 *     security: [{ bearerAuth: [] }]
 */
router.get(
  "/earnings/periods",
  authRequired(),
  sellerOnly(),
  async (req, res, next) => {
    try {
      res.json({
        success: true,
        data: await sellerEarningsByPeriod(req.user.id),
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * @swagger
 * /settlements/transactions:
 *   get:
 *     summary: This farm's settlement history, filtered by period
 *     tags: [Settlements]
 *     parameters:
 *       - in: query
 *         name: period
 *         schema: { type: string, enum: [day, week, month, all] }
 *     security: [{ bearerAuth: [] }]
 */
router.get(
  "/transactions",
  authRequired(),
  sellerOnly(),
  async (req, res, next) => {
    try {
      const period = ["day", "week", "month", "all"].includes(req.query.period)
        ? req.query.period
        : "all";
      res.json({
        success: true,
        period,
        data: await sellerTransactions(req.user.id, { period }),
      });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
