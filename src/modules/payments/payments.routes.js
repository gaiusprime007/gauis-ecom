import { Router } from "express";
import { chargeLimiter } from "../../middlewares/rate-limit.js";
import { authRequired } from "../../middlewares/auth.js";
import {
  initializeHandler,
  verifyHandler,
  webhookHandler,
  estimateHandler,
  chargeCardHandler,
  chargeMomoHandler,
  chargeBankTransferHandler,
  junipayCallbackHandler,
  submitPinHandler,
  submitOtpHandler,
  submitPhoneHandler,
  submitBirthdayHandler,
  chargeStatusHandler,
} from "./payments.controller.js";

const router = Router();

/**
 * @swagger
 * /payments/initialize:
 *   post:
 *     summary: Initialize a Paystack transaction
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [order_id]
 *             properties:
 *               order_id: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: authorization_url + reference to open Paystack checkout
 */
router.post("/initialize", chargeLimiter, authRequired(), initializeHandler);

/**
 * @swagger
 * /payments/verify:
 *   post:
 *     summary: Verify a Paystack transaction (server-side)
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reference]
 *             properties:
 *               reference: { type: string }
 *     responses:
 *       200: { description: Verification result }
 */
router.post("/verify", authRequired(), verifyHandler);

/**
 * @swagger
 * /payments/webhook:
 *   post:
 *     summary: Paystack webhook (signature-verified)
 *     tags: [Payments]
 *     responses:
 *       200: { description: Acknowledged }
 */
router.post("/webhook", webhookHandler);

/**
 * @swagger
 * /payments/estimate:
 *   post:
 *     summary: Fee breakdown (subtotal + delivery + Paystack fee + platform fee)
 *     tags: [Payments]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Fee breakdown }
 */
router.post("/estimate", authRequired(), estimateHandler);

// Charge API — native in-app payment UI (replaces the hosted-checkout
// redirect above for card / mobile money / bank transfer).
// New collections go through Paystack hosted checkout for an accepted order.
// Legacy JuniPay charge routes are disabled; its callback remains available
// for payments initiated before the provider switch.
// router.post("/charge/card", chargeLimiter, authRequired(), chargeCardHandler);
// router.post("/charge/momo", chargeLimiter, authRequired(), chargeMomoHandler);
// router.post("/charge/bank-transfer", chargeLimiter, authRequired(), chargeBankTransferHandler);
/**
 * @swagger
 * /payments/junipay/callback:
 *   post:
 *     summary: JuniPay payment callback (advisory — status is re-checked)
 *     tags: [Payments]
 */
// Unauthenticated by necessity: JuniPay calls it, and it carries no signature
// we could verify. So the body is treated as a nudge and nothing in it is
// trusted — the handler re-asks /checktranstatus and acts on that answer.
router.post("/junipay/callback", junipayCallbackHandler);
router.get("/junipay/callback", junipayCallbackHandler);

router.post("/charge/submit-pin", authRequired(), submitPinHandler);
router.post("/charge/submit-otp", authRequired(), submitOtpHandler);
router.post("/charge/submit-phone", authRequired(), submitPhoneHandler);
router.post("/charge/submit-birthday", authRequired(), submitBirthdayHandler);
router.get("/charge/:reference/status", authRequired(), chargeStatusHandler);

export default router;
