import {
  getBanks,
  resolveRecipient,
  canPayout,
} from "../../lib/junipay/client.js";

/**
 * Payout-account verification, through JuniPay.
 *
 * Replaces paystack.accounts.js. The shape of the job is unchanged — list the
 * destinations money can go to, then ask who owns the one the farm typed —
 * but the codes are not interchangeable: `/getbanks` returns JuniPay's own
 * codes, and a Paystack code on an existing account will be rejected.
 *
 * Mobile money appears in the same list as the banks (currently only "MTN
 * Mobile Money"), so `kind` filters that one list rather than calling two
 * different endpoints the way Paystack did.
 */

const MOMO = /mobile money|momo|mtn|vodafone|telecel|airteltigo|tigo/i;

/**
 * The mobile-money networks JuniPay accepts.
 *
 * NOT taken from /getbanks: that list only carries "MTN Mobile Money", but
 * /resolve rejects anything outside `vodafone | airteltigo | mtn` and accepts
 * all three — so the bank list understates what can actually be paid. The
 * code here is the value the disbursement endpoints want (lowercase), which
 * is also why it is not the '/getbanks' code 'MTN'.
 */
const MOMO_NETWORKS = [
  { name: "MTN Mobile Money", code: "mtn" },
  // Vodafone Cash is Telecel Cash now; JuniPay still keys it 'vodafone'.
  { name: "Telecel Cash", code: "vodafone" },
  { name: "AirtelTigo Money", code: "airteltigo" },
];

export async function listBanks(kind = "bank") {
  if (kind === "mobile_money") {
    return MOMO_NETWORKS.map((n) => ({ ...n, type: kind }));
  }
  const all = await getBanks();
  return all
    .filter((b) => !MOMO.test(b.name))
    .map((b) => ({ name: b.name, code: b.code, type: kind }));
}

/**
 * Who owns [accountNumber] at [bankCode].
 *
 * JuniPay distinguishes a mobile-money destination from a bank one by
 * `channel`, and mobile money is keyed on a phone number rather than an
 * account number — so the same two fields are sent under different names.
 */
export async function resolveAccount(accountNumber, bankCode, type = null) {
  if (!canPayout()) {
    const e = new Error(
      "Payout verification is unavailable — JuniPay disbursement credentials " +
        "are not configured."
    );
    e.status = 503;
    throw e;
  }

  const isMomo =
    type === "mobile_money" ||
    MOMO_NETWORKS.some((n) => n.code === String(bankCode).toLowerCase());

  const data = await resolveRecipient({
    channel: isMomo ? "mobile_money" : "bank",
    phoneNumber: isMomo ? accountNumber : undefined,
    // Lowercase: JuniPay validates the network name strictly and answers
    // "provider field is not valid" for 'MTN'.
    provider: isMomo ? String(bankCode).toLowerCase() : undefined,
    accountNumber: isMomo ? undefined : accountNumber,
    bankCode: isMomo ? undefined : bankCode,
  });

  // A lookup that didn't match comes back 200 with status 'failed' — not as
  // an HTTP error — so the refusal has to be read out of the body.
  const failed =
    String(data?.status ?? data?.info?.status ?? "").toLowerCase() === "failed";

  // The name sits in a different place depending on the endpoint's mood, so
  // take the first one that is actually there rather than assuming.
  const name =
    // Momo resolve answers `{ status, name, provider }` — the bare `name` is
    // the one that actually comes back, and omitting it made a successful
    // lookup look like a failure.
    data?.name ??
    data?.info?.name ??
    data?.info?.account_name ??
    data?.info?.accountName ??
    data?.account_name ??
    data?.accountName ??
    data?.data?.account_name ??
    null;

  if (failed || !name) {
    const e = new Error(
      // JuniPay's own wording ("Name enquiry failed") tells the farm more
      // than anything generic we would write.
      data?.message ??
        data?.info?.message ??
        "We couldn't confirm the name on that account. Check the number and try again."
    );
    e.status = 422;
    e.details = data;
    throw e;
  }

  return {
    account_number: accountNumber,
    account_name: String(name).trim(),
    bank_code: bankCode,
  };
}
