const store = require("../lib/store");
const pricing = require("../lib/pricing");
const auth = require("../lib/auth");
const pay = require("../lib/paystack");

function pct(x, fallback) {
  const n = Number(x);
  return isFinite(n) && n >= 0 && n <= 10 ? Math.round(n * 100) / 100 : fallback;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  const saved = String(process.env.ADMIN_KEY || "").trim();
  const sent = String(req.headers["x-admin-key"] || "").trim();
  if (!saved || sent !== saved) return res.status(401).json({ error: "Not allowed" });
  const b = req.body || {};
  const NS = pay.ns();
  try {
    if (b.action === "setReseller") {
      const phone = String(b.phone || "");
      const status = String(b.status || "");
      if (["active", "suspended", "none"].indexOf(status) < 0) return res.status(400).json({ error: "Bad status" });
      const u = await store.get("user:" + phone);
      if (!u) return res.status(404).json({ error: "User not found" });
      const r = u.reseller || { businessName: "", requestedAt: new Date().toISOString() };
      r.status = status;
      if (status === "active") r.approvedAt = new Date().toISOString();
      u.reseller = r;
      await store.set("user:" + phone, u);
      await store.addToList("resellers", Date.now(), phone);
      return res.status(200).json({ ok: true });
    }

    if (b.action === "resetPassword") {
      const phone = String(b.phone || "");
      const pw = String(b.newPassword || "");
      if (pw.length < 6 || pw.length > 100) return res.status(400).json({ error: "Password must be 6 to 100 characters." });
      const u = await store.get("user:" + phone);
      if (!u) return res.status(404).json({ error: "User not found" });
      u.salt = auth.newSalt();
      u.hash = auth.hash(pw, u.salt);
      u.revokedAt = Date.now();
      await store.set("user:" + phone, u);
      await store.del("rl:login:" + phone);
      return res.status(200).json({ ok: true });
    }

    if (b.action === "setPricing") {
      const cur = await pricing.settings();
      const next = {
        airtimePct: pct(b.airtimePct, cur.airtimePct),
        dataPct: pct(b.dataPct, cur.dataPct),
        commissionPct: pct(b.commissionPct, cur.commissionPct),
        autoApprove: b.autoApprove === undefined ? cur.autoApprove === true : (b.autoApprove === true || b.autoApprove === "true")
      };
      await store.set("settings:pricing", next);
      return res.status(200).json({ ok: true, settings: next });
    }

    if (b.action === "overview") {
      const set = await pricing.settings();
      const phones = await store.latest("users", 300);
      const orderRefs = await store.latest(NS + "orders", 500);
      const mget = async function (keys) {
        if (!keys.length) return [];
        const r = await store.cmd(["MGET"].concat(keys));
        return r.map(function (v) { return v ? JSON.parse(v) : null; });
      };
      const users = (await mget(phones.map(function (p) { return "user:" + p; }))).filter(Boolean);
      const bal = phones.length ? await store.cmd(["MGET"].concat(phones.map(function (p) { return NS + "wallet:" + p; }))) : [];
      const balOf = {};
      phones.forEach(function (p, i) { balOf[p] = Number(bal[i] || 0); });
      const orders = (await mget(orderRefs.map(function (r) { return NS + "order:" + r; }))).filter(Boolean);
      const hooks = orderRefs.length ? await store.cmd(["MGET"].concat(orderRefs.map(function (r) { return NS + "hook:" + r; }))) : [];
      const hooked = hooks.filter(Boolean).length;

      const supportRefs = await store.latest(NS + "support", 50);
      const supportOrders = (await mget(supportRefs.map(function (r) { return NS + "order:" + r; }))).filter(Boolean);
      const settleLast = await store.get(NS + "settle:last");

      const per = {};
      orders.forEach(function (o) {
        if (!o.buyerPhone) return;
        const x = per[o.buyerPhone] || (per[o.buyerPhone] = { orders: 0, sales: 0 });
        x.orders++;
        if (o.delivery === "delivered") x.sales += Number(o.amount || 0);
      });

      return res.status(200).json({
        settings: set,
        mode: pay.keyMode() || "unknown",
        hooked: hooked,
        settleLast: settleLast,
        support: supportOrders.map(function (o) {
          return {
            reference: o.reference, plan: o.plan, phone: o.phone, amount: o.amount, status: o.delivery,
            source: o.source || "paystack", buyerPhone: o.buyerPhone || "", createdAt: o.createdAt,
            reason: (o.support && o.support.reason) || "", refunded: !!o.refunded
          };
        }),
        users: users.map(function (u) {
          return {
            name: u.name, phone: u.phone, email: u.email || "", createdAt: u.createdAt,
            reseller: u.reseller ? { status: u.reseller.status, businessName: u.reseller.businessName, requestedAt: u.reseller.requestedAt } : null,
            balance: balOf[u.phone] || 0,
            orders: (per[u.phone] || {}).orders || 0,
            sales: (per[u.phone] || {}).sales || 0
          };
        }),
        orders: orders.map(function (o) {
          return {
            reference: o.reference, plan: o.plan, phone: o.phone, amount: o.amount,
            listPrice: o.listPrice || o.amount, status: o.delivery,
            buyer: o.buyer || "customer", buyerPhone: o.buyerPhone || "",
            source: o.source || "paystack", createdAt: o.createdAt, detail: o.detail || "",
            refunded: !!o.refunded,
            cost: typeof o.cost === "number" ? o.cost : null,
            commission: typeof o.commission === "number" ? o.commission : null
          };
        })
      });
    }

    return res.status(400).json({ error: "Unknown action" });
  } catch (e) {
    return res.status(500).json({ error: "Server error" });
  }
};
