import nodemailer from "nodemailer";

/**
 * Transactional email.
 *
 * Configure with SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS (and optionally
 * MAIL_FROM). Without those the mailer runs in **log mode**: it prints what
 * would have been sent and reports `delivered: false`.
 *
 * Log mode is deliberate — silently swallowing mail would make it look like
 * suspended users had been notified when nobody was told anything.
 */

let transport = null;
let configured = false;

function init() {
  if (transport !== null || configured) return;
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) {
    configured = true; // checked; deliberately left unconfigured
    return;
  }
  transport = nodemailer.createTransport({
    host,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: String(process.env.SMTP_SECURE) === "true",
    auth: { user, pass },
  });
  configured = true;
}

export function mailerIsConfigured() {
  init();
  return transport !== null;
}

/**
 * Sends an email. Never throws — a failed notification must not roll back the
 * action that triggered it. Returns `{ delivered, reason }` so the caller can
 * report honestly.
 */
export async function sendMail({ to, subject, text, html }) {
  init();

  if (!to) return { delivered: false, reason: "no recipient address on file" };

  if (!transport) {
    console.log(
      `[mail:LOG-ONLY] to=${to} subject=${JSON.stringify(subject)}\n${text}`
    );
    return { delivered: false, reason: "SMTP not configured (logged only)" };
  }

  try {
    await transport.sendMail({
      from: process.env.MAIL_FROM || process.env.SMTP_USER,
      to,
      subject,
      text,
      html,
    });
    return { delivered: true };
  } catch (err) {
    console.error(`[mail] send failed to ${to}: ${err.message}`);
    return { delivered: false, reason: err.message };
  }
}

/** Account suspended — states the reason so the person knows what to fix. */
export function suspensionEmail({ name, reason, isFarm }) {
  const who = name?.trim() || (isFarm ? "there" : "there");
  const body =
    `Hi ${who},\n\n` +
    `Your GroceryStore ${isFarm ? "farm account" : "account"} has been ` +
    `suspended by the platform team.\n\n` +
    `Reason: ${reason}\n\n` +
    `While suspended you won't be able to sign in${
      isFarm ? ", and your products are hidden from shoppers" : ""
    }. Any open orders are unaffected.\n\n` +
    `If you believe this is a mistake, reply to this email and we'll review it.\n\n` +
    `— GroceryStore`;

  return {
    subject: "Your GroceryStore account has been suspended",
    text: body,
    html: `<p>Hi ${who},</p>
<p>Your GroceryStore ${isFarm ? "farm account" : "account"} has been suspended by the platform team.</p>
<p><strong>Reason:</strong> ${reason}</p>
<p>While suspended you won't be able to sign in${
      isFarm ? ", and your products are hidden from shoppers" : ""
    }. Any open orders are unaffected.</p>
<p>If you believe this is a mistake, reply to this email and we'll review it.</p>
<p>— GroceryStore</p>`,
  };
}

/** Account reinstated. */
export function reinstatementEmail({ name, isFarm }) {
  const who = name?.trim() || "there";
  const body =
    `Hi ${who},\n\n` +
    `Your GroceryStore ${isFarm ? "farm account" : "account"} has been ` +
    `reinstated. You can sign in again as normal.\n\n— GroceryStore`;
  return {
    subject: "Your GroceryStore account has been reinstated",
    text: body,
    html: `<p>Hi ${who},</p><p>Your GroceryStore ${
      isFarm ? "farm account" : "account"
    } has been reinstated. You can sign in again as normal.</p><p>— GroceryStore</p>`,
  };
}

/**
 * Transactional templates.
 *
 * All mail comes from Grocery Store, the company. A recipient is either a
 * **farm** selling on the platform or a **customer** buying on it, and the
 * two need different words for the same event — so every template takes
 * `isFarm` rather than guessing from the address.
 */

const SIGN_OFF = "— Grocery Store";

/** Shared shell, so every email looks like it came from the same place. */
function wrap(bodyHtml) {
  return `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;
  color:#1a1c1a;font-size:14px;line-height:1.5">
<p style="font-weight:700;color:#1f7a3e;font-size:16px;margin:0 0 14px">Grocery Store</p>
${bodyHtml}
<p style="color:#6b7280;font-size:12px;margin-top:22px">${SIGN_OFF}</p>
</div>`;
}

/**
 * Sign-in code.
 *
 * The code is the whole point of the email, so it leads — and it says what to
 * do if the reader didn't ask for it, because an unexpected code is the first
 * sign someone else has their number.
 */
export function loginCodeEmail({ name, code, minutes = 5, isFarm = false }) {
  const who = name?.trim() || "there";
  const text =
    `Hi ${who},\n\n` +
    `Your Grocery Store sign-in code is ${code}.\n\n` +
    `It expires in ${minutes} minutes and can be used once.\n\n` +
    `If you didn't try to sign in${
      isFarm ? " to your farm account" : ""
    }, someone has your number — ignore this email and the code stops working ` +
    `on its own.\n\n${SIGN_OFF}`;

  return {
    subject: `${code} is your Grocery Store sign-in code`,
    text,
    html: wrap(`<p>Hi ${who},</p>
<p>Your sign-in code is:</p>
<p style="font-size:30px;font-weight:700;letter-spacing:5px;color:#1f7a3e;margin:6px 0">${code}</p>
<p>It expires in ${minutes} minutes and can be used once.</p>
<p>If you didn't try to sign in${isFarm ? " to your farm account" : ""},
someone has your number — ignore this email and the code stops working on its own.</p>`),
  };
}

/** Welcome, written for whichever side of the marketplace signed up. */
export function welcomeEmail({ name, isFarm = false, farmName = null }) {
  const who = (isFarm ? farmName : name)?.trim() || "there";

  const farmBody = `<p>Hi ${who},</p>
<p>Your farm is set up on Grocery Store. Two things worth doing now:</p>
<ol>
<li><strong>Add a payout account</strong> — we can't send you money until you do, though you can start selling right away.</li>
<li><strong>Set your delivery areas</strong> — where you deliver, and what you charge for each. Shoppers outside them can still order for collection.</li>
</ol>
<p>Then add your produce and you're trading.</p>`;

  const customerBody = `<p>Hi ${who},</p>
<p>Welcome to Grocery Store — fresh produce straight from Ghanaian farms.</p>
<p>Orders are paid by mobile money and either delivered to you or collected
from the farm, whichever suits. You'll get an email when a payment goes
through.</p>`;

  const farmText =
    `Hi ${who},\n\nYour farm is set up on Grocery Store.\n\n` +
    `Two things worth doing now:\n` +
    `1. Add a payout account — we can't send you money until you do, though ` +
    `you can start selling right away.\n` +
    `2. Set your delivery areas — where you deliver and what you charge. ` +
    `Shoppers outside them can still order for collection.\n\n` +
    `Then add your produce and you're trading.\n\n${SIGN_OFF}`;

  const customerText =
    `Hi ${who},\n\nWelcome to Grocery Store — fresh produce straight from ` +
    `Ghanaian farms.\n\nOrders are paid by mobile money and either ` +
    `delivered to you or collected from the farm, whichever suits.\n\n${SIGN_OFF}`;

  return {
    subject: isFarm
      ? "Your farm is live on Grocery Store"
      : "Welcome to Grocery Store",
    text: isFarm ? farmText : customerText,
    html: wrap(isFarm ? farmBody : customerBody),
  };
}

const money = (n) => `GH₵ ${Number(n ?? 0).toFixed(2)}`;

/**
 * Payment receipt for the customer who paid, and the money note for a farm
 * whose order was paid for. Same event, two different things worth saying:
 * the customer cares what they were charged, the farm cares what it earned
 * and when it arrives.
 */
export function paymentEmail({
  name,
  isFarm = false,
  orderCode,
  amount,
  items = [],
  earnings = null,
}) {
  const who = name?.trim() || "there";
  const list = items.filter(Boolean).slice(0, 8).join(", ");

  if (isFarm) {
    const text =
      `Hi ${who},\n\nYou have a paid order: ${orderCode}.\n\n` +
      (list ? `Items: ${list}\n` : "") +
      (earnings != null ? `Your earnings: ${money(earnings)}\n` : "") +
      `\nConfirm it in your app to start putting it together. Your money is ` +
      `sent to your payout account as soon as you confirm.\n\n${SIGN_OFF}`;

    return {
      subject: `New paid order ${orderCode}`,
      text,
      html: wrap(`<p>Hi ${who},</p>
<p>You have a paid order: <strong>${orderCode}</strong>.</p>
${list ? `<p>Items: ${list}</p>` : ""}
${earnings != null ? `<p>Your earnings: <strong>${money(earnings)}</strong></p>` : ""}
<p>Confirm it in your app to start putting it together. Your money is sent to
your payout account as soon as you confirm.</p>`),
    };
  }

  const text =
    `Hi ${who},\n\nWe've received your payment of ${money(amount)} for ` +
    `order ${orderCode}.\n\n` +
    (list ? `Items: ${list}\n\n` : "") +
    `The farm will confirm it shortly. You can cancel while it is still ` +
    `awaiting confirmation; after that it's being picked and packed.\n\n` +
    `A full receipt is available in the app, under the order.\n\n${SIGN_OFF}`;

  return {
    subject: `Payment received for order ${orderCode}`,
    text,
    html: wrap(`<p>Hi ${who},</p>
<p>We've received your payment of <strong>${money(amount)}</strong> for order
<strong>${orderCode}</strong>.</p>
${list ? `<p>Items: ${list}</p>` : ""}
<p>The farm will confirm it shortly. You can cancel while it is still awaiting
confirmation; after that it's being picked and packed.</p>
<p>A full receipt is available in the app, under the order.</p>`),
  };
}
