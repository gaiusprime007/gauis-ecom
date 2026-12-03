import crypto from "crypto";

/**
 * JuniPay client — the payment provider for collections, payouts and refunds.
 *
 * Ported from the working integration in GwaiPro (`junipay.service.ts`), whose
 * notes were earned against the live sandbox rather than read off the docs.
 * The differences from Paystack are not cosmetic and drive several decisions
 * elsewhere in this codebase:
 *
 *   - **Amounts are in CEDIS** (major units). Nothing is multiplied by 100.
 *   - **Two different auth schemes.** Collections use a short-lived token from
 *     the Token Link (fetched with header `xderd: <secret>`); disbursements use
 *     a JWT we sign locally with an RS256 private key. `/checktranstatus`
 *     authenticates with `xderd` + `clientid` — a Bearer token returns 401.
 *   - **No transaction splits.** A charge cannot be divided between us and the
 *     farms as it settles, so escrow is the only possible model: the whole
 *     charge lands in the platform account and each farm is paid by transfer.
 *   - **No refund endpoint.** A refund is a disbursement back to the customer.
 *   - **No webhook signature.** A callback is a nudge to go and ask
 *     `/checktranstatus`; it is never evidence on its own.
 *   - **Its own bank codes.** `/getbanks` codes ('2001', 'MTN'…) are JuniPay's
 *     and are not interchangeable with Paystack's.
 */

const BASE = () =>
  (process.env.JUNIPAY_BASE_URL || "https://api.junipayments.com").replace(
    /\/+$/,
    ""
  );

const clientId = () => process.env.JUNIPAY_CLIENT_ID;
const secret = () => process.env.JUNIPAY_SECRET;
const tokenUrl = () => process.env.JUNIPAY_TOKEN_URL;
const privateKey = () =>
  process.env.JUNIPAY_PRIVATE_KEY?.replace(/\\n/g, "\n");

/** True when collections are configured — lets callers fail with a clear 503. */
export function isConfigured() {
  return Boolean(clientId() && secret() && tokenUrl());
}

export function canPayout() {
  return Boolean(clientId() && privateKey());
}

/** JuniPay's production host — the one where cedis are real. */
const LIVE_HOST = "api.junipayments.com";

export function isLiveHost() {
  return BASE().includes(LIVE_HOST);
}

/**
 * Stops a test from spending real money.
 *
 * JuniPay has no sandbox API — its sandbox is a simulator inside the
 * dashboard, with no host to point at — so the only way to exercise this code
 * for real is against production. One mistyped amount there is a genuine
 * payment, so money-moving calls refuse to run against the live host unless
 * someone has said, in the environment, that they mean it.
 *
 * Read-only calls (token, /resolve, /checktranstatus, /getbanks) are not
 * gated: they cost nothing and are how the integration is checked.
 */
function assertMoneyMayMove(what) {
  if (!isLiveHost()) return;
  if (process.env.JUNIPAY_LIVE_CONFIRMED === "true") return;
  const e = new Error(
    `Refusing to ${what} against the live JuniPay host. This moves real ` +
      `money. Point JUNIPAY_BASE_URL at the local stand-in ` +
      `(node tools/junipay-sandbox.js) for testing, or set ` +
      `JUNIPAY_LIVE_CONFIRMED=true when you genuinely mean to go live.`
  );
  e.status = 503;
  throw e;
}

function fail(message, status = 502, details) {
  const err = new Error(message);
  err.status = status;
  if (details) err.details = details;
  return err;
}

async function readBody(res) {
  const text = await res.text().catch(() => "");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { message: text };
  }
}

/** Message out of whatever shape JuniPay answered with. */
function messageOf(body, fallback) {
  if (typeof body === "string" && body) return body;
  if (body && typeof body === "object") {
    return (
      body.message ??
      body.info?.message ??
      body.error ??
      fallback
    );
  }
  return fallback;
}

// ── Collections ────────────────────────────────────────────────────────────

/**
 * Short-lived collection token from the Token Link.
 *
 * The link's response shape has varied, so a few are accepted rather than
 * assuming one and failing opaquely at charge time.
 */
export async function obtainCollectionToken() {
  if (!isConfigured()) {
    throw fail("JuniPay collection credentials are not configured", 503);
  }
  const res = await fetch(tokenUrl(), {
    headers: { "Content-Type": "application/json", xderd: secret() },
  });
  const body = await readBody(res);
  if (!res.ok) {
    throw fail(messageOf(body, "Failed to obtain JuniPay token"), 502, body);
  }
  const token =
    (typeof body === "string" && body) ||
    body.token ||
    body.data?.token ||
    body.access_token;
  if (!token) throw fail("JuniPay did not return a collection token", 502, body);
  return token;
}

function bearer(token) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    clientid: clientId(),
  };
}

/**
 * Direct collection charge — mobile money push or card.
 *
 * `foreignID` is our own reference; it is how a callback or a later status
 * check is tied back to the payment row.
 */
export async function charge({
  channel,
  amount,
  senderEmail,
  description,
  foreignID,
  callbackUrl,
  phoneNumber,
  provider,
}) {
  assertMoneyMayMove("take a payment");
  const token = await obtainCollectionToken();
  const res = await fetch(`${BASE()}/payment`, {
    method: "POST",
    headers: bearer(token),
    body: JSON.stringify({
      channel,
      phoneNumber,
      provider,
      // Cedis, not pesewas.
      amount,
      tot_amnt: amount,
      senderEmail,
      description,
      foreignID,
      callbackUrl,
    }),
  });
  const body = await readBody(res);
  if (!res.ok) throw fail(messageOf(body, "JuniPay charge failed"), 502, body);
  return body;
}

/**
 * Everything a hosted-form (JuniPop) checkout needs, for the card flow the
 * app opens in a WebView.
 */
export async function checkoutConfig({
  email,
  amount,
  description,
  foreignID,
  callbackUrl,
  redirectUrl,
}) {
  const token = await obtainCollectionToken();
  return {
    provider: "junipay",
    key: token,
    clientid: clientId(),
    email,
    amount,
    total_amt: amount,
    desc: description,
    foreignID,
    callbackUrl,
    redirectUrl,
  };
}

/**
 * Transaction status — the only thing that counts as settled.
 *
 * Takes JuniPay's own `transID` ("COL…"/"DIS…"), not our reference, which is
 * why that id is stored on the payment as soon as a charge returns it.
 */
export async function checkTransStatus(transID) {
  if (!secret()) throw fail("JuniPay secret is not configured", 503);
  const res = await fetch(`${BASE()}/checktranstatus`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // Not a Bearer token: that returns 401 here.
      xderd: secret(),
      clientid: clientId(),
    },
    body: JSON.stringify({ transID }),
  });
  const body = await readBody(res);
  if (!res.ok) {
    throw fail(messageOf(body, "JuniPay status check failed"), 502, body);
  }
  return body;
}

// ── Reference data ─────────────────────────────────────────────────────────

/** Cached: the bank list changes about never, and /getbanks is unauthenticated. */
let bankCache = null;

/**
 * Banks and mobile-money networks for payouts.
 *
 * These codes are required by `/resolve` and `/transfer`. A Paystack code
 * stored against a payout account is not valid here.
 */
export async function getBanks() {
  if (bankCache) return bankCache;
  const res = await fetch(`${BASE()}/getbanks`, {
    headers: { "Content-Type": "application/json" },
  });
  const body = await readBody(res);
  if (!res.ok) {
    throw fail(messageOf(body, "Failed to fetch JuniPay banks"), 502, body);
  }
  const banks = body?.banks;
  if (!Array.isArray(banks)) {
    throw fail("JuniPay did not return a bank list", 502, body);
  }
  bankCache = banks
    .map((b) => ({
      code: String(b?.code ?? "").trim(),
      name: String(b?.bankName ?? b?.name ?? "").trim(),
    }))
    .filter((b) => b.code && b.name)
    .sort((a, b) => a.name.localeCompare(b.name));
  return bankCache;
}

// ── Disbursements ──────────────────────────────────────────────────────────

/** Locally-signed RS256 JWT — how disbursement endpoints authenticate. */
function payoutToken(payload) {
  const key = privateKey();
  if (!key) throw fail("JuniPay payout private key is not configured", 503);

  const header = { alg: "RS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const claims = { ...payload, iat: now, exp: now + 300 };
  const b64 = (o) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  const signingInput = `${b64(header)}.${b64(claims)}`;
  const signature = crypto
    .sign("RSA-SHA256", Buffer.from(signingInput), key)
    .toString("base64url");
  return `${signingInput}.${signature}`;
}

/** Who owns an account — asked before money is sent anywhere. */
export async function resolveRecipient({
  channel,
  phoneNumber,
  provider,
  accountNumber,
  bankCode,
}) {
  const token = payoutToken({ scope: "resolve" });
  const query = new URLSearchParams();
  query.set("channel", channel);
  if (phoneNumber) query.set("phoneNumber", phoneNumber);
  if (provider) query.set("provider", provider);
  if (accountNumber) query.set("account_number", accountNumber);
  if (bankCode) query.set("bank_code", bankCode);

  const res = await fetch(`${BASE()}/resolve?${query}`, {
    headers: bearer(token),
  });
  const body = await readBody(res);
  if (!res.ok) {
    // An account JuniPay can't match is the farm's input to fix, not our
    // outage — so it stays a 4xx all the way to the app.
    throw fail(messageOf(body, "Could not verify that account"), 422, body);
  }
  return body;
}

/**
 * Disbursement: a farm payout, or a refund back to a customer.
 *
 * The destination is sent inline — there is no recipient-creation step to do
 * first. The response's `info.status` is 'success' | 'pending' | 'failed', and
 * 'pending' is normal: the money has not moved until a status check says so.
 */
export async function transfer({
  channel,
  amount,
  sender,
  receiver,
  narration,
  foreignID,
  callbackUrl,
  phoneNumber,
  provider,
  accountNumber,
  bankCode,
  receiverPhone,
}) {
  assertMoneyMayMove("send a transfer");
  const token = payoutToken({ scope: "transfer", foreignID });
  const res = await fetch(`${BASE()}/transfer`, {
    method: "POST",
    headers: bearer(token),
    body: JSON.stringify({
      channel,
      provider,
      phoneNumber,
      account_number: accountNumber,
      bank_code: bankCode,
      receiver_phone: receiverPhone ?? phoneNumber,
      amount,
      sender,
      receiver,
      narration,
      foreignID,
      callbackUrl,
    }),
  });
  const body = await readBody(res);
  // Logged whole: GwaiPro found the live response disagreeing with the
  // documented shape, and a payout that silently fails to record its id is
  // money we can't trace.
  console.log(
    `[junipay] /transfer ${foreignID} -> ${res.status} ${JSON.stringify(body)}`
  );
  if (!res.ok) {
    throw fail(messageOf(body, "JuniPay transfer failed"), 502, body);
  }
  return body;
}

/** JuniPay's id for a transaction, wherever it put it this time. */
export function transIdOf(body) {
  return (
    body?.info?.transID ??
    body?.transID ??
    body?.data?.transID ??
    body?.info?.transid ??
    null
  );
}

/** JuniPay status → ours: success | pending | failed. */
export function statusOf(body) {
  const raw = String(
    body?.info?.status ?? body?.status ?? body?.data?.status ?? ""
  ).toLowerCase();
  if (["success", "successful", "completed", "paid"].includes(raw)) {
    return "success";
  }
  if (["failed", "declined", "reversed", "cancelled", "abandoned"].includes(raw)) {
    return "failed";
  }
  return "pending";
}
