// A read-only health check. It shows WHY the app might be failing, without ever showing a secret.
// It reports: which settings exist (yes/no only, never their values), whether every file loads,
// whether the database answers (and, if not, a short category such as "limit" or "auth"),
// and whether the payment settings are consistent. It changes nothing.

// Removes anything that could be sensitive from an error message.
function clean(s) {
  return String(s == null ? "" : s).split("\n")[0]
    .replace(/https?:\/\/\S+/g, "[url]")
    .replace(/\b[\w.-]+\.upstash\.io\b/gi, "[host]")
    .replace(/(sk|pk)_(test|live)_[A-Za-z0-9]+/g, "[key]")
    .replace(/Bearer\s+\S+/gi, "Bearer [hidden]")
    .replace(/[A-Za-z0-9_+\/=-]{32,}/g, "[hidden]")
    .slice(0, 160);
}

// A short, harmless label for a database error.
function kind(msg) {
  const m = String(msg || "");
  if (/max.*(request|command|daily|monthly).*limit|limit.*exceeded|quota|too many requests/i.test(m)) return "limit reached (the free database allowance may be used up)";
  if (/WRONGPASS|unauthorized|invalid.*token|missing auth|NOAUTH|NOPERM|forbidden|401|403/i.test(m)) return "access refused (the database token may be wrong or replaced)";
  if (/keys not set/i.test(m)) return "database settings are missing";
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|network|timeout|getaddrinfo/i.test(m)) return "cannot reach the database (network)";
  return "other database error";
}

function tryLoad(path) {
  try { require(path); return "ok"; }
  catch (e) { return "FAILED: " + clean(e && e.message); }
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "Use GET" });
  const env = process.env;
  const has = n => !!String(env[n] || "").trim();
  const out = {
    checkedAt: new Date().toISOString(),
    settingsPresent: {
      KV_REST_API_URL: has("KV_REST_API_URL"),
      KV_REST_API_TOKEN: has("KV_REST_API_TOKEN"),
      PAYSTACK_SECRET_KEY: has("PAYSTACK_SECRET_KEY"),
      VTPASS_API_KEY: has("VTPASS_API_KEY"),
      VTPASS_SECRET_KEY: has("VTPASS_SECRET_KEY"),
      ADMIN_KEY: has("ADMIN_KEY"),
      CRON_SECRET_long_enough: String(env.CRON_SECRET || "").trim().length >= 16
    },
    paymentMode: null,
    paymentSettings: null,
    filesLoad: {},
    database: null
  };

  try {
    const pay = require("../lib/paystack");
    const declared = String(env.PAYSTACK_MODE || "").trim().toLowerCase();
    out.paymentMode = { paystackKey: pay.keyMode() || "missing or invalid", vtpass: pay.supplierMode(), declared: declared === "test" || declared === "live" ? declared : (declared ? "(set to another value)" : "(not set)") };
    out.paymentSettings = clean(pay.configProblem()) || "consistent";
  } catch (e) {
    out.paymentSettings = "could not check: " + clean(e && e.message);
  }

  const files = ["../lib/store", "../lib/auth", "../lib/email", "../lib/pricing", "../lib/prices", "../lib/paystack", "../lib/ledger", "../lib/wallet", "../lib/intents", "../lib/delivery", "../lib/walletorders", "../lib/settle", "../lib/fulfil",
    "../api/account", "../api/profile", "../api/wallet", "../api/buy", "../api/checkout", "../api/hook", "../api/verify", "../api/reseller", "../api/admin", "../api/settle"];
  files.forEach(f => { out.filesLoad[f.replace("../", "")] = tryLoad(f); });
  out.allFilesLoad = Object.keys(out.filesLoad).every(k => out.filesLoad[k] === "ok");

  try {
    const store = require("../lib/store");
    const t0 = Date.now();
    await store.cmd(["GET", "health:probe"]);
    out.database = { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    out.database = { ok: false, problem: kind(e && e.message), detail: clean(e && e.message) };
  }

  out.summary = !out.database.ok ? "DATABASE PROBLEM: " + out.database.problem
    : !out.allFilesLoad ? "A FILE FAILS TO LOAD (see filesLoad)"
    : out.paymentSettings !== "consistent" ? "PAYSTACK SETTINGS: " + out.paymentSettings
    : "everything checked is healthy";
  return res.status(200).json(out);
};
