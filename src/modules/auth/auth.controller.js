import rateLimit from "express-rate-limit";
import { requestOtpSchema, verifyOtpSchema, adminLoginSchema } from "./auth.validation.js";
import {
  createOtp,
  verifyOtp,
  adminLogin,
  phoneForEmail,
} from "./auth.service.js";

export async function adminLoginHandler(req, res, next) {
  try {
    const { email, password } = adminLoginSchema.parse(req.body);
    const { user, token } = await adminLogin(email, password);
    return res.json({ success: true, token, user });
  } catch (err) {
    return next(err);
  }
}

export const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  message: { success: false, message: "Too many OTP requests. Try again later." },
});

export async function requestOtp(req, res, next) {
  try {
    const parsed = requestOtpSchema.parse(req.body);
    // Email resolves to the account's phone number, which is what the code is
    // stored against — so both routes share one OTP record and one verify.
    const phone_number =
      parsed.phone_number ?? (await phoneForEmail(parsed.email));

    const { otp, expiresAt, sms, emailed } = await createOtp(phone_number);

    // Says where the code actually went, so the app can tell the customer
    // "check your phone" or "check your email" truthfully instead of
    // claiming both every time.
    const channels = [
      sms?.delivered ? "sms" : null,
      emailed?.delivered ? "email" : null,
    ].filter(Boolean);

    const response = {
      success: true,
      message: channels.length
        ? `Code sent by ${channels.join(" and ")}`
        : "We couldn't send the code. Check the number and try again.",
      channels,
      expires_at: expiresAt,
    };

    // Dev-only
    if (process.env.NODE_ENV !== "production") {
      response.dev_otp = otp;
    }

    return res.json(response);
  } catch (err) {
    return next(err);
  }
}

export async function verifyOtpHandler(req, res, next) {
  try {
    const {
      phone_number,
      email_login,
      otp,
      account_type,
      first_name,
      last_name,
      email,
      farm_name,
      owner_name,
      location,
      is_branch,
      branch_name,
    } = verifyOtpSchema.parse(req.body);

    // Same resolution as the request step: the code lives against the
    // account's phone number whichever way it was asked for.
    const identifier = phone_number ?? (await phoneForEmail(email_login));

    const result = await verifyOtp(identifier, otp, {
      account_type,
      first_name,
      last_name,
      email,
      farm_name,
      owner_name,
      location,
      is_branch,
      branch_name,
    });

    return res.json({
      success: true,
      message: email_login ? "Email verified" : "Phone verified",
      token: result.token,
      user: result.user,
    });
  } catch (err) {
    return next(err);
  }
}
