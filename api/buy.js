const store = require("../lib/store");
const auth = require("../lib/auth");
const prices = require("../lib/prices");
const ledger = require("../lib/ledger");
const pricing = require("../lib/pricing");
const wallet = require("../lib/wallet");
const pay = require("../lib/paystack");
const lists = require("../lib/orderlists");
const walletorders = require("../lib/walletorders");

function k(name) {
  return pay.ns() + name;
}

const PHONE = /^0[789][01]\d{8}$/;

// What the customer is told. Pending is never described as failed, and a refund is only mentioned once it happened.
function view(o) {
  let message = "";
  if (o.delivery === "pending") message = "Your order is being processed. We will update it shortly.";
  else if (o.delivery === "failed" && o.cancelled) message = "This purchase did not complete. You were not charged.";
  else if (o.delivery === "failed" && o.refunded) message = "Delivery failed. Your wallet was refunded.";
  else if (o.delivery === "failed") message = "Delivery failed. Your refund is being processed.";
  return {
    reference: o.reference, status: o.delivery, plan: o.plan, phone: o.phone,
    amount: o.amount, createdAt: o.createdAt, refunded: !!o.refunded, message: message
  };
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  try {
    const s = await auth.session(req);
    if (!s) return res.status(401).json({ error: "Not logged in" });
    const user = s.user;
    const b = req.body || {};

    if (b.action === "buy") {
      const plan = prices.findPlan(String(b.planId || ""));
      const phone = String(b.phone || "").trim();
      const cref = String(b.clientRef || "");
      if (!plan) return res.status(400).json({ error: "Choose a valid amount." });
      if (!PHONE.test(phone)) return res.status(400).json({ error: "Enter a valid phone number." });
      if (!/^[A-Za-z0-9]{8,40}$/.test(cref)) return res.status(400).json({ error: "Bad request id." });

      // Never let test money meet live delivery, or live money meet fake delivery.
      const cfg = pay.configProblem();
      if (cfg) {
        console.error("PURCHASE BLOCKED, payment settings problem:", cfg);
        return res.status(503).json({ error: "Payments are temporarily unavailable. Please try again later." });
      }

      const rstatus = user.reseller && user.reseller.status;
      if (rstatus === "suspended") {
        return res.status(403).json({ error: "Your reseller access is suspended. Contact support." });
      }
      if ((await store.incrWithExpiry("rl:buy:" + user.phone, 60)) > 20) {
        return res.status(429).json({ error: "Too many orders. Wait a minute." });
      }
      const isReseller = rstatus === "active";
      const charge = pricing.priceFor(plan, isReseller, await pricing.settings());
      const ref = "WP-" + cref;
      const order = {
        reference: ref, planId: plan.id, plan: plan.network + " " + plan.label,
        phone: phone, amount: charge, listPrice: plan.price,
        buyer: isReseller ? "reseller" : "customer", buyerPhone: user.phone,
        source: "wallet", mode: pay.keyMode(), sends: 0, delivery: "pending", createdAt: new Date().toISOString()
      };

      // 1. Claim the order. A repeated request with the same id gets the same order back and cannot charge twice.
      const claimed = await store.setNx(k("order:" + ref), order);
      if (!claimed) {
        const old = await store.get(k("order:" + ref));
        if (!old || old.buyerPhone !== user.phone) return res.status(409).json({ error: "Request id already used." });
        const r = await walletorders.progress(ref, { allowSend: true });
        return res.status(200).json({ order: view(r.order || old), balance: await wallet.balance(user.phone) });
      }
      // 2. Put it on the work list BEFORE taking money, so a crash can always be found and finished.
      await lists.pendingAdd(order);
      // 3. Charge the wallet. One database step: balance, history entry and "charged" marker together.
      const charged = await ledger.debit(user.phone, charge, ref, order.plan);
      if (charged === 0) {
        await store.del(k("order:" + ref));
        await lists.pendingRemove(ref);
        return res.status(402).json({ error: "Insufficient balance. Fund your wallet first." });
      }
      // 4. Send it, carefully (lib/delivery.js decides).
      const r = await walletorders.progress(ref, { allowSend: true });
      return res.status(200).json({ order: view(r.order || order), balance: await wallet.balance(user.phone) });
    }

    if (b.action === "status") {
      const ref = String(b.reference || "");
      if (!/^WP-[A-Za-z0-9]+$/.test(ref)) return res.status(400).json({ error: "Bad reference" });
      if ((await store.incrWithExpiry("rl:status:" + user.phone, 60)) > 60) {
        return res.status(429).json({ error: "Too many checks. Wait a minute." });
      }
      const order = await store.get(k("order:" + ref));
      if (!order || order.buyerPhone !== user.phone) return res.status(404).json({ error: "Order not found" });
      const r = await walletorders.progress(ref, { allowSend: true });
      return res.status(200).json({ order: view(r.order || order), balance: await wallet.balance(user.phone) });
    }

    return res.status(400).json({ error: "Unknown action" });
  } catch (e) {
    return res.status(500).json({ error: "Server error" });
  }
};
