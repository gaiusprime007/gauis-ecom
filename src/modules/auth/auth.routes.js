import { Router } from "express";
import { loginLimiter } from "../../middlewares/rate-limit.js";
import { otpLimiter, requestOtp, verifyOtpHandler, adminLoginHandler } from "./auth.controller.js";
import { authRequired, platformAdminOnly } from "../../middlewares/auth.js";

const router = Router();

/**
 * @swagger
 * /auth/admin/login:
 *   post:
 *     summary: Super-admin (platform owner) email/password login
 *     tags: [Authentication]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:    { type: string }
 *               password: { type: string }
 *     responses:
 *       200: { description: token + user }
 *       401: { description: Invalid credentials }
 */
router.post("/admin/login", loginLimiter, adminLoginHandler);

/**
 * @swagger
 * /auth/admin/me:
 *   get:
 *     summary: Current super-admin profile
 *     tags: [Authentication]
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: user } }
 */
router.get("/admin/me", authRequired(), platformAdminOnly(), (req, res) =>
  res.json({ success: true, user: req.user })
);

/**
 * @swagger
 * /auth/request-otp:
 *   post:
 *     summary: Request OTP for phone number
 *     description: Sends an OTP to the provided phone number. Limited to 5 requests per 10 minutes.
 *     tags:
 *       - Authentication
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RequestOtpRequest'
 *           examples:
 *             valid:
 *               value:
 *                 phone_number: "+2348012345678"
 *     responses:
 *       200:
 *         description: OTP sent successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RequestOtpResponse'
 *             examples:
 *               success:
 *                 value:
 *                   success: true
 *                   message: "OTP sent"
 *                   expires_at: "2024-01-15T10:30:00Z"
 *                   dev_otp: "123456"
 *       429:
 *         description: Too many requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               tooMany:
 *                 value:
 *                   success: false
 *                   message: "Too many OTP requests. Try again later."
 *       400:
 *         description: Invalid phone number format
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post("/request-otp", otpLimiter, requestOtp);

/**
 * @swagger
 * /auth/verify-otp:
 *   post:
 *     summary: Verify OTP and get authentication token
 *     description: Verifies the OTP sent to the phone number and returns JWT token
 *     tags:
 *       - Authentication
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/VerifyOtpRequest'
 *           examples:
 *             valid:
 *               value:
 *                 phone_number: "+2348012345678"
 *                 otp: "123456"
 *     responses:
 *       200:
 *         description: OTP verified successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/VerifyOtpResponse'
 *             examples:
 *               success:
 *                 value:
 *                   success: true
 *                   message: "Phone verified"
 *                   token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJwaG9uZSI6IisyMzQ4MDEyMzQ1Njc4In0.signature"
 *                   user:
 *                     id: "user_123"
 *                     phone_number: "+2348012345678"
 *                     email: "user@example.com"
 *                     first_name: "John"
 *                     last_name: "Doe"
 *       400:
 *         description: Invalid OTP or phone number
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               invalid:
 *                 value:
 *                   success: false
 *                   message: "Invalid OTP"
 *       401:
 *         description: OTP expired
 */
router.post("/verify-otp", loginLimiter, verifyOtpHandler);

export default router;
