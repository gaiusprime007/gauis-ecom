import crypto from "crypto";
import { sendMail, loginCodeEmail, welcomeEmail } from "../../lib/mailer.js";
import { sendSms, loginCodeSms } from "../../lib/sms.js";
import jwt from "jsonwebtoken";
import pool from "../../configs/db.js";
import { verifyPassword } from "../../configs/password.js";

/**
 * Super-admin (platform owner) email + password login. Separate from the phone
 * OTP flow used by customers/farms. Only role='admin' accounts can sign in here.
 */
export async function adminLogin(email, password) {
  const { rows } = await pool.query(
    `SELECT id, phone_number, email, full_name, role, status, password_hash
     FROM users WHERE lower(email) = lower($1) AND role = 'admin' LIMIT 1`,
    [email]
  );
  const user = rows[0];
  const unauthorized = () => {
    const err = new Error("Invalid email or password");
    err.status = 401;
    return err;
  };
  if (!user || !verifyPassword(password, user.password_hash)) throw unauthorized();
  if (user.status === "suspended") {
    const err = new Error("This account has been suspended.");
    err.status = 403;
    throw err;
  }

  const token = jwt.sign(
    { userId: user.id, role: user.role, phone_number: user.phone_number },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "8h" }
  );
  delete user.password_hash;
  return { user, token };
}

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function hashOtp(otp) {
  return crypto.createHash("sha256").update(otp).digest("hex");
}

/**
 * The phone number behind an email address.
 *
 * Email is an alternate way in, not a second identity: the account is keyed
 * on its phone number, so everything downstream — the OTP record, the token,
 * the suspension check — works on that. Email addresses are not unique in
 * this table, so an address matching two accounts is refused rather than
 * silently signing someone into whichever row came back first.
 */
export async function phoneForEmail(email) {
  const { rows } = await pool.query(
    `SELECT phone_number FROM users WHERE lower(email) = lower($1)`,
    [String(email).trim()]
  );

  if (rows.length === 0) {
    const err = new Error(
      "No account found for that email. Check it, or sign in with your phone number."
    );
    err.status = 404;
    throw err;
  }
  if (rows.length > 1) {
    const err = new Error(
      "That email is on more than one account. Sign in with your phone number instead."
    );
    err.status = 409;
    throw err;
  }
  return rows[0].phone_number;
}

export async function createOtp(phone_number) {
  const otp = generateOtp();
  const otpHash = hashOtp(otp);

  const expiryMinutes = Number(process.env.OTP_EXPIRY_MINUTES || 5);
  const expiresAt = new Date(Date.now() + expiryMinutes * 60 * 1000);

  await pool.query(
    `INSERT INTO otp_verifications (id, phone_number, otp_code, expires_at, is_used)
     VALUES (gen_random_uuid(), $1, $2, $3, FALSE)`,
    [phone_number, otpHash, expiresAt]
  );

  // The code goes out over both channels, in parallel.
  //
  // SMS reaches the number being verified, which is the point — and it works
  // for a brand-new sign-up, where there is no account and so no email
  // address on file yet. Email is the backstop for a phone with no signal or
  // an empty SMS wallet. Neither failing is fatal: the response still carries
  // what the caller needs, and the other channel may well have landed.
  const { rows } = await pool.query(
    `SELECT email, full_name, farm_display_name, role
       FROM users WHERE phone_number = $1 LIMIT 1`,
    [phone_number]
  );
  const user = rows[0];
  const isFarm = user?.role === "farm";

  const [sms, emailed] = await Promise.all([
    sendSms({ to: phone_number, message: loginCodeSms(otp, expiryMinutes) }),
    user?.email
      ? sendMail({
          to: user.email,
          ...loginCodeEmail({
            name: isFarm ? user.farm_display_name : user.full_name,
            code: otp,
            minutes: expiryMinutes,
            isFarm,
          }),
        })
      : Promise.resolve({
          delivered: false,
          reason: "no email address on file for that number",
        }),
  ]);

  if (!sms.delivered && !emailed.delivered) {
    // Both channels silent means the person cannot possibly have the code.
    // Said loudly here because the request itself still succeeds.
    console.error(
      `[auth] OTP for ${phone_number} reached nobody — sms: ${sms.reason}; ` +
        `email: ${emailed.reason}`
    );
  }

  return { otp, expiresAt, sms, emailed };
}

export async function verifyOtp(phone_number, otp, profile = {}) {
  const otpHash = hashOtp(otp);

  const { rows } = await pool.query(
    `SELECT id, otp_code, expires_at, is_used
     FROM otp_verifications
     WHERE phone_number = $1 AND is_used = FALSE
     ORDER BY created_at DESC
     LIMIT 1`,
    [phone_number]
  );

  if (rows.length === 0) {
    const err = new Error("OTP not found or already used");
    err.status = 400;
    throw err;
  }

  const record = rows[0];

  if (new Date(record.expires_at) < new Date()) {
    const err = new Error("OTP expired. Please request a new one.");
    err.status = 400;
    throw err;
  }

  if (record.otp_code !== otpHash) {
    const err = new Error("Invalid OTP");
    err.status = 400;
    throw err;
  }

  await pool.query(`UPDATE otp_verifications SET is_used = TRUE WHERE id = $1`, [record.id]);

  // A suspended account must not be able to sign in — the middleware would
  // reject its requests anyway, but issuing a token at all is the security
  // hole: only the *admin* login checked status, so a suspended farm or
  // customer could still authenticate through OTP.
  const existingUser = await pool.query(
    `SELECT status, suspension_reason FROM users WHERE phone_number = $1 LIMIT 1`,
    [phone_number]
  );
  if (existingUser.rows[0]?.status === "suspended") {
    const why = existingUser.rows[0].suspension_reason;
    const err = new Error(
      why
        ? `This account has been suspended. Reason: ${why}`
        : "This account has been suspended."
    );
    err.status = 403;
    throw err;
  }

  // Signing in must never create an account. A mistyped number used to fall
  // through to the upsert below and silently register a brand-new *customer*
  // — so a farm owner who fat-fingered a digit landed in the shopper app with
  // an empty account, and the real farm account was never touched.
  // The registration screen sends `account_type`, which is what marks a call
  // as a sign-up; anything else is a sign-in and requires an existing user.
  if (!profile.account_type) {
    const existing = await pool.query(
      `SELECT id FROM users WHERE phone_number = $1 LIMIT 1`,
      [phone_number]
    );
    if (!existing.rows.length) {
      const err = new Error(
        "No account found for that number. Check it, or create an account."
      );
      err.status = 404;
      throw err;
    }
  }

  // account_type → role (only ever elevates a brand-new account to 'farm';
  // never downgrades an existing admin/farm). Defaults to 'customer'.
  const requestedRole = profile.account_type === "farm" ? "farm" : "customer";
  const firstName = profile.first_name ?? null;
  const lastName = profile.last_name ?? null;
  const fullName =
    // A farm supplies its owner's name as one field; a shopper supplies a
    // first and last name.
    (requestedRole === "farm" ? profile.owner_name?.trim() : null) ||
    [profile.first_name, profile.last_name].filter(Boolean).join(" ") ||
    null;
  const email = profile.email ?? null;
  const farmName = profile.farm_name ?? null;

  // A farm has no first/last name of its own — it has an owner, collected as
  // one field and stored as the account's full_name (what the admin console's
  // "Owner" column reads). See `fullName` above.

  // Farm identity must be unique so customers can tell two farms apart:
  // without a branch the farm name itself must be free; with one, the
  // "Green Acres - East Legon" combination must be. Phone uniqueness alone
  // allowed four separate accounts all calling themselves "Green Acres".
  if (requestedRole === "farm" && farmName) {
    const branch = profile.branch_name?.trim() || null;
    const display = branch ? `${farmName.trim()} - ${branch}` : farmName.trim();
    const clash = await pool.query(
      `SELECT id FROM users
        WHERE role = 'farm'
          AND lower(farm_display_name) = lower($1)
          AND phone_number <> $2
        LIMIT 1`,
      [display, phone_number]
    );
    if (clash.rows.length) {
      const err = new Error(
        branch
          ? `"${display}" is already registered. Use a different branch name.`
          : `"${display}" is already registered. If this is another branch, ` +
            `tick "branch" and give it a branch name.`
      );
      err.status = 409;
      throw err;
    }
  }

  // On first sign-up we set the requested role; on subsequent logins we keep the
  // existing role and only fill in any profile fields still missing.
  // Was this number known before this call? Decides whether what follows is
  // a sign-up (welcome) or a sign-in (nothing to say).
  const knownBefore = await pool.query(
    `SELECT 1 FROM users WHERE phone_number = $1 LIMIT 1`,
    [phone_number]
  );
  const isNewAccount = knownBefore.rows.length === 0;

  const userResult = await pool.query(
    `INSERT INTO users
       (id, phone_number, is_verified, role, first_name, last_name, full_name, email,
        farm_name, location, is_branch, branch_name)
     VALUES
       (gen_random_uuid(), $1, TRUE, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (phone_number) DO UPDATE SET
       is_verified = TRUE,
       first_name  = COALESCE(users.first_name, EXCLUDED.first_name),
       last_name   = COALESCE(users.last_name,  EXCLUDED.last_name),
       full_name   = COALESCE(users.full_name,  EXCLUDED.full_name),
       email       = COALESCE(users.email,      EXCLUDED.email),
       farm_name   = COALESCE(users.farm_name,  EXCLUDED.farm_name),
       location    = COALESCE(users.location,   EXCLUDED.location),
       is_branch   = users.is_branch OR EXCLUDED.is_branch,
       branch_name = COALESCE(users.branch_name, EXCLUDED.branch_name),
       updated_at  = CURRENT_TIMESTAMP
     RETURNING id, phone_number, email, full_name, first_name, last_name,
               farm_name, branch_name, is_branch, location, farm_display_name,
               role, status, is_verified, created_at`,
    [
      phone_number,
      requestedRole,
      firstName,
      lastName,
      fullName,
      email,
      farmName,
      profile.location ?? null,
      profile.is_branch === true,
      profile.branch_name ?? null,
    ]
  );

  const user = userResult.rows[0];

  if (user.status === "suspended") {
    const err = new Error("Your account has been suspended.");
    err.status = 403;
    throw err;
  }

  const token = jwt.sign(
    { userId: user.id, role: user.role, phone_number: user.phone_number },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "45m" }
  );

  // Welcome, once, on the sign-up that created the account. Fire-and-forget:
  // a mail server having a bad day must not fail someone's registration.
  if (isNewAccount && user.email) {
    const isFarm = user.role === "farm";
    sendMail({
      to: user.email,
      ...welcomeEmail({
        name: user.full_name,
        isFarm,
        farmName: user.farm_display_name ?? user.farm_name,
      }),
    }).catch((err) => console.error(`[mail] welcome failed: ${err.message}`));
  }

  return { user, token };
}
