const crypto = require("crypto");
const store = require("../lib/store");
const pay = require("../lib/paystack");
const settle = require("../lib/settle");

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// The scheduled settling job. Vercel's scheduler (or any outside scheduler) calls this address.
// It only runs for a caller that sends  Authorization: Bearer <CRON_SECRET>.
module.exports = async (req, res) => {
  if (req.method !== "GET" && req.method !== "POST") return res.status(405).json({ error: "Use GET or POST" });
  try {
    const secret = String(process.env.CRON_SECRET || "").trim();
    if (secret.length < 16) return res.status(503).json({ error: "Not configured" });

    const ip = String(req.headers["x-forwarded-for"] || "ip").split(",")[0].trim();
    if (Number(await store.cmd(["GET", "rl:settleauth:" + ip]) || 0) >= 20) {
      return res.status(429).json({ error: "Too many wrong attempts" });
    }
    if (!same(req.headers.authorization || "", "Bearer " + secret)) {
      await store.incrWithExpiry("rl:settleauth:" + ip, 3600);
      return res.status(401).json({ error: "Not allowed" });
    }
    if (pay.configProblem()) {
      console.error("SETTLE NOT RUN, payment settings problem:", pay.configProblem());
      return res.status(503).json({ error: "Payment settings problem" });
    }
    const out = await settle.run();
    return res.status(200).json({ ok: true, result: out });
  } catch (e) {
    return res.status(500).json({ error: "Server error" });
  }
};
