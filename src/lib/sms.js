/**
 * SMS, through mNotify (Ghana).
 *
 * Identified by probing balance endpoints rather than guessing: Arkesel and
 * Termii rejected the key, mNotify answered with an account balance.
 *
 * Two things about this provider shape the code:
 *   - The **sender ID must be registered** with mNotify and is capped at 11
 *     characters. An unregistered or over-long ID is rejected at send time,
 *     not at configuration time, so it is worth getting right once.
 *   - Delivery costs units from a prepaid balance. A failed send is reported,
 *     never thrown: an OTP that reached the customer's email must not fail
 *     because the SMS wallet ran dry.
 */

const BASE = "https://api.mnotify.com/api";

const apiKey = () => process.env.MNOTIFY_API_KEY;

/** Registered sender ID, 11 characters maximum. */
const senderId = () => process.env.SMS_SENDER_ID || "GroceryGH";

export function smsIsConfigured() {
  return Boolean(apiKey());
}

/**
 * Ghanaian numbers, in the form mNotify expects.
 *
 * Accepts what people actually type — 0551234567, +233551234567,
 * 233551234567 — and normalises to 233XXXXXXXXX.
 */
export function normalizeGhanaNumber(raw) {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return null;
  if (digits.startsWith("233") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `233${digits.slice(1)}`;
  if (digits.length === 9) return `233${digits}`; // typed without the leading 0
  return null;
}

/**
 * Sends one SMS. Returns `{ delivered, reason }` — same contract as sendMail,
 * so a caller can report honestly on both channels.
 */
export async function sendSms({ to, message }) {
  if (!smsIsConfigured()) {
    console.log(`[sms:LOG-ONLY] to=${to} ${message}`);
    return { delivered: false, reason: "SMS not configured (logged only)" };
  }

  const recipient = normalizeGhanaNumber(to);
  if (!recipient) {
    return { delivered: false, reason: `not a Ghanaian number: ${to}` };
  }

  try {
    const res = await fetch(`${BASE}/sms/quick?key=${encodeURIComponent(apiKey())}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient: [recipient],
        sender: senderId(),
        message,
        is_schedule: false,
        schedule_date: "",
      }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));

    // mNotify answers 200 with its own status field, so success has to be
    // read out of the body rather than off the HTTP code.
    const ok =
      res.ok &&
      (body?.status === "success" ||
        body?.code === "2000" ||
        body?.summary?.status === "success");

    if (!ok) {
      // mNotify puts its real complaint in `error`, not `message` — reading
      // only `message` turned "sender id is not registered or approved" into
      // a bare "HTTP 401", which looks like a bad API key and isn't.
      const reason =
        body?.error ??
        body?.message ??
        body?.summary?.message ??
        `HTTP ${res.status}`;
      console.error(`[sms] send failed to ${recipient}: ${reason}`);
      return { delivered: false, reason };
    }
    return { delivered: true };
  } catch (err) {
    console.error(`[sms] send failed to ${recipient}: ${err.message}`);
    return { delivered: false, reason: err.message };
  }
}

/** Remaining SMS units — worth checking before relying on this channel. */
export async function smsBalance() {
  if (!smsIsConfigured()) return null;
  const res = await fetch(
    `${BASE}/balance/sms?key=${encodeURIComponent(apiKey())}`,
    { signal: AbortSignal.timeout(10000) }
  );
  const body = await res.json().catch(() => ({}));
  return { balance: body?.balance ?? null, bonus: body?.bonus ?? null };
}

/** The OTP text. Short on purpose: one SMS unit, no wasted characters. */
export function loginCodeSms(code, minutes = 5) {
  return (
    `${code} is your Grocery Store sign-in code. ` +
    `It expires in ${minutes} minutes. Don't share it with anyone.`
  );
}
