/**
 * Paystack account verification for payout destinations.
 *
 * A payout account used to be whatever the farm typed. A transposed digit in
 * a MoMo number is invisible at that point and only surfaces later as a
 * transfer to a stranger — or, with `account_name` free-text, as money leaving
 * under a name nobody checked. Paystack can tell us who owns a number before
 * we store it, so we ask.
 */

const PAYSTACK_BASE = "https://api.paystack.co";

function secretKey() {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) throw new Error("PAYSTACK_SECRET_KEY is not set");
  return key;
}

async function paystack(path) {
  const res = await fetch(`${PAYSTACK_BASE}${path}`, {
    headers: { Authorization: `Bearer ${secretKey()}` },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.status === false) {
    const err = new Error(json.message || "Paystack request failed");
    // Paystack answers 422 for "account could not be resolved" — that's the
    // farm's input to fix, not our outage, so it stays a 4xx.
    err.status = res.status === 404 || res.status === 422 ? 422 : 502;
    throw err;
  }
  return json.data;
}

/** Cheap in-process cache — the bank list changes about never. */
const bankCache = new Map();

/**
 * Banks (or mobile-money networks) a Ghanaian account can live with.
 * [kind] is our own `type`: "bank" | "mobile_money".
 */
export async function listBanks(kind = "bank") {
  const psType = kind === "mobile_money" ? "mobile_money" : "ghipss";
  const cached = bankCache.get(psType);
  if (cached) return cached;

  const data = await paystack(`/bank?currency=GHS&type=${psType}`);
  const banks = data
    .map((b) => ({ name: b.name, code: b.code, type: kind }))
    .sort((a, b) => a.name.localeCompare(b.name));

  bankCache.set(psType, banks);
  return banks;
}

/**
 * Who owns [accountNumber] at [bankCode]. Throws 422 when Paystack can't
 * match it, which is the answer the farm needs to see.
 */
export async function resolveAccount(accountNumber, bankCode) {
  const data = await paystack(
    `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}` +
      `&bank_code=${encodeURIComponent(bankCode)}`
  );
  return {
    account_number: data.account_number,
    account_name: data.account_name,
    bank_code: bankCode,
  };
}
