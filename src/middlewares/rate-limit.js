import rateLimit from "express-rate-limit";

/**
 * Shared rate limiters.
 *
 * Only `/auth/request-otp` was limited, which left the endpoints that cost
 * real money — the charge routes — and the credential endpoints open to being
 * hammered.
 *
 * Limits are per IP. Behind a proxy (Render, nginx) set `app.set("trust
 * proxy", 1)` or every request appears to come from one address.
 */

const json = (message) => ({ success: false, message });

/** Charges: each one moves money, so a burst is never legitimate. */
export const chargeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: json("Too many payment attempts. Please wait a few minutes."),
});

/** Password login — the brute-forceable one. */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true, // only failures count toward the limit
  message: json("Too many sign-in attempts. Please try again later."),
});

/** Placing orders — cheap to call, but should not be spammable. */
export const checkoutLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: json("Too many checkout attempts. Please wait a few minutes."),
});

/**
 * Everything else an authenticated app does. Generous — this is a backstop
 * against a runaway client or scraping, not a usage cap.
 */
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: json("Too many requests. Please slow down."),
});
