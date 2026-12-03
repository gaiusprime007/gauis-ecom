/**
 * Local JuniPay stand-in, for exercising the money path without money.
 *
 * JuniPay's own "sandbox" is a simulator inside its dashboard: it stores runs
 * in the browser's IndexedDB, resets every 24 hours, and exposes no API host
 * or credentials a backend could call. Useful for eyeballing payloads, no use
 * at all for testing this server — pointing JUNIPAY_BASE_URL at the live host
 * is the only alternative, and that spends real cedis.
 *
 * So this is a server that answers the five endpoints we use, in the shapes
 * the live API actually returns (recorded from it where possible — see
 * src/lib/junipay/client.js for the shape notes), including the awkward ones:
 *   - a failed lookup returns HTTP 200 with status:'failed'
 *   - momo resolve answers { status, name, provider }
 *   - a charge/transfer settles asynchronously and then posts a callback
 *
 * Run:  node tools/junipay-sandbox.js            (port 4100)
 * Then: JUNIPAY_BASE_URL=http://localhost:4100
 *       JUNIPAY_TOKEN_URL=http://localhost:4100/obtaintoken/sandbox
 *
 * Outcomes are controlled per request so a test can ask for failure:
 *   amount ending .99  -> the charge/transfer fails
 *   otherwise          -> pending, then success after SETTLE_MS
 */

import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.SANDBOX_PORT ?? 4100);
/** How long a charge stays pending before it settles. */
const SETTLE_MS = Number(process.env.SANDBOX_SETTLE_MS ?? 1500);

/** transID -> { status, foreignID, amount, callbackUrl, kind } */
const transactions = new Map();

const BANKS = [
  { code: "2001", bankName: "Access Bank" },
  { code: "2002", bankName: "Absa Bank" },
  { code: "2016", bankName: "Fidelity Bank" },
  { code: "2019", bankName: "GCB Bank Limited" },
  { code: "MTN", bankName: "MTN Mobile Money" },
];

/** Names the stub invents, so a resolve looks like a real name enquiry. */
const NAMES = [
  "KWAME ASANTE",
  "AKOSUA BOATENG",
  "YAW MENSAH",
  "ABENA OWUSU",
];
const nameFor = (account) =>
  NAMES[
    Number(String(account).replace(/\D/g, "").slice(-2) || 0) % NAMES.length
  ];

const json = (res, code, body) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

const readJson = (req) =>
  new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });

/** A charge or transfer settles after a delay, then nudges the callback. */
function settleLater(transId) {
  setTimeout(async () => {
    const t = transactions.get(transId);
    if (!t || t.status !== "pending") return;
    t.status = t.wantsFailure ? "failed" : "success";
    console.log(`[sandbox] ${transId} -> ${t.status}`);

    if (!t.callbackUrl) return;
    try {
      // Live-shaped, and deliberately unsigned: JuniPay signs nothing, so the
      // handler must not trust this body.
      await fetch(t.callbackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: 200,
          status: t.status,
          message: t.status === "success" ? "Transaction successful" : "Failed",
          transID: transId,
          foreignID: t.foreignID,
          info: { status: t.status, transID: transId, foreignID: t.foreignID },
        }),
      });
      console.log(`[sandbox] callback posted for ${transId}`);
    } catch (err) {
      console.log(`[sandbox] callback failed for ${transId}: ${err.message}`);
    }
  }, SETTLE_MS);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;
  console.log(`[sandbox] ${req.method} ${path}`);

  // Collection token link.
  if (path.startsWith("/obtaintoken")) {
    if (req.headers.xderd === undefined) {
      return json(res, 401, { status: false, message: "xderd header missing" });
    }
    const fake = Buffer.from(JSON.stringify({ sandbox: true })).toString(
      "base64url"
    );
    return json(res, 200, { token: `sandbox.${fake}.signature` });
  }

  if (path === "/getbanks") {
    return json(res, 200, {
      code: 200,
      status: "success",
      message: "Banks",
      banks: BANKS,
    });
  }

  if (path === "/resolve") {
    const account =
      url.searchParams.get("phoneNumber") ??
      url.searchParams.get("account_number") ??
      "";
    const channel = url.searchParams.get("channel");
    const provider = url.searchParams.get("provider");

    if (channel === "mobile_money") {
      const valid = /^0\d{9}$/.test(account);
      // Failure is an HTTP 200 with status 'failed' — the real API's quirk.
      return json(
        res,
        200,
        valid
          ? { status: "success", name: nameFor(account), provider }
          : {
              status: "failed",
              message: `${account} is not a valid Ghanaian phone number`,
            }
      );
    }
    const valid = /^\d{8,16}$/.test(account);
    return json(
      res,
      200,
      valid
        ? {
            status: "success",
            account_number: account,
            account_name: nameFor(account),
            bank_name: BANKS.find(
              (b) => b.code === url.searchParams.get("bank_code")
            )?.bankName,
          }
        : { status: "failed", message: "Name enquiry failed" }
    );
  }

  if (path === "/payment" && req.method === "POST") {
    const body = await readJson(req);
    const transId = `COL${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
    transactions.set(transId, {
      status: "pending",
      kind: "collection",
      foreignID: body.foreignID,
      amount: body.amount,
      callbackUrl: body.callbackUrl,
      wantsFailure: String(body.amount ?? "").endsWith(".99"),
    });
    settleLater(transId);
    return json(res, 200, {
      code: 200,
      info: {
        status: "pending",
        transID: transId,
        foreignID: body.foreignID,
        message: "Approve the prompt on your phone",
      },
    });
  }

  if (path === "/transfer" && req.method === "POST") {
    const body = await readJson(req);
    if (!req.headers.authorization?.startsWith("Bearer ")) {
      return json(res, 401, { status: false, message: "missing payout token" });
    }
    const transId = `DIS${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
    transactions.set(transId, {
      status: "pending",
      kind: "disbursement",
      foreignID: body.foreignID,
      amount: body.amount,
      callbackUrl: body.callbackUrl,
      wantsFailure: String(body.amount ?? "").endsWith(".99"),
    });
    settleLater(transId);
    return json(res, 200, {
      code: 200,
      info: {
        status: "pending",
        transID: transId,
        foreignID: body.foreignID,
        message: "Transfer queued",
        bankName: body.bank_code,
      },
    });
  }

  if (path === "/checktranstatus" && req.method === "POST") {
    const body = await readJson(req);
    const t = transactions.get(body.transID);
    if (!t) {
      // Matches the live answer for an unknown id: 200, with a string info.
      return json(res, 200, { code: 200, info: "Transaction not found" });
    }
    return json(res, 200, {
      code: 200,
      status: t.status,
      message: t.status,
      info: {
        status: t.status,
        transID: body.transID,
        foreignID: t.foreignID,
        amount: t.amount,
      },
    });
  }

  if (path === "/accountbalance") {
    return json(res, 200, { code: 200, info: { balance: 100000 } });
  }

  return json(res, 404, { status: false, message: `No stub for ${path}` });
});

server.listen(PORT, () => {
  console.log(`[sandbox] JuniPay stand-in listening on http://localhost:${PORT}`);
  console.log(`[sandbox] settle delay ${SETTLE_MS}ms · amounts ending .99 fail`);
});
