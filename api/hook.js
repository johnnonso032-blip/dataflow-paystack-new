const { fulfil } = require("../lib/fulfil");
const wallet = require("../lib/wallet");
const store = require("../lib/store");
const pay = require("../lib/paystack");
const intents = require("../lib/intents");

// Replying 200 tells Paystack "done, do not send this again".
// Replying 503 (or 500) tells Paystack "not finished, please send it again later".
// Every step below is safe to repeat, so retries can never credit or deliver twice.
async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ received: false });
  try {
    if (pay.configProblem()) {
      console.error("WEBHOOK NOT PROCESSED, payment settings problem:", pay.configProblem());
      return res.status(503).json({ received: false });
    }

    // 1. Only Paystack can sign with our secret key. Anything unsigned or altered stops here,
    //    before anything is read from or written to the database.
    const raw = await pay.rawBody(req);
    if (raw.length === 0 || raw.length > 100000) return res.status(400).json({ received: false });
    if (!pay.validSignature(raw, req.headers["x-paystack-signature"])) {
      console.error("WEBHOOK REJECTED: signature missing or wrong");
      return res.status(401).json({ received: false });
    }

    let body;
    try { body = JSON.parse(raw.toString("utf8")); } catch (e) { return res.status(400).json({ received: false }); }

    // 2. Only successful charges matter. Everything else is acknowledged and ignored.
    const ref = body && body.data && body.data.reference;
    if (!body || body.event !== "charge.success" || !pay.validRef(ref)) {
      return res.status(200).json({ received: true, ignored: true });
    }

    // 3. Only payments for orders our own server created. Anything else is ignored for good.
    const intent = await intents.get(ref);
    if (!intent) {
      console.error("WEBHOOK for a payment with no saved order:", ref);
      return res.status(200).json({ received: true, ignored: true });
    }

    // 4. Ask Paystack; never act on the webhook text itself.
    const v = await pay.verify(ref);
    if (!v.ok) {
      // Temporary (Paystack busy, unreachable, not ready, our settings): ask Paystack to send it again.
      if (v.retry) return res.status(503).json({ received: false, retry: true });
      console.error("WEBHOOK for a payment Paystack refused to confirm:", ref, v.message);
      return res.status(200).json({ received: true, ignored: true });
    }

    await store.setNx(pay.ns() + "hook:" + ref, { at: new Date().toISOString() });

    // 5. Do the work. Final outcomes get 200. Temporary ones get 503 so Paystack tries again.
    if (intent.kind === "wallet") {
      const r = await wallet.fundFromPaystack(ref);
      if (r.ok || !r.retry) return res.status(200).json({ received: true });
      return res.status(503).json({ received: false, retry: true });
    }
    const out = await fulfil(ref);
    if (out.retry) return res.status(503).json({ received: false, retry: true });
    return res.status(200).json({ received: true });
  } catch (e) {
    return res.status(500).json({ received: false });
  }
}

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
