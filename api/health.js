/}; // A read-only health check.// A read-only health check. It shows WHY the app might be failing, without ever showing a secret.
// It checks: which settings exist (yes/no only), the SHAPE of the database address and token (never their values),
// whether the database address can be found, and exactly how the database answers (or why it does not).
// It reads one key that does not exist and writes nothing. It changes nothing.
const dns = require("dns");

// Removes anything that could be sensitive from a message.
function clean(s) {
  return String(s == null ? "" : s).split("\n")[0]
    .replace(/https?:\/\/\S+/g, "[url]")
    .replace(/(sk|pk)_(test|live)_[A-Za-z0-9]+/g, "[key]")
    .replace(/Bearer\s+\S+/gi, "Bearer [hidden]")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi, "[host]")
    .replace(/[A-Za-z0-9_+\/=-]{32,}/g, "[hidden]")
    .slice(0, 160);
}

// Describes a web address without showing it.
function urlShape(raw) {
  const v = String(raw == null ? "" : raw);
  const t = v.trim();
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(t);
  let host = "";
  try { host = new URL(t).hostname; } catch (e) { host = ""; }
  return {
    present: t.length > 0,
    scheme: m ? m[1].toLowerCase() : "none",
    hasSpacesLineBreaksOrQuotes: /[\s"'`]/.test(v),
    endsWithUpstashIo: /\.upstash\.io$/i.test(host),
    hasTrailingSlash: /\/$/.test(t),
    parses: !!host
  };
}

// Describes a token without showing it.
function tokenShape(raw) {
  const v = String(raw == null ? "" : raw);
  const t = v.trim();
  return { present: t.length > 0, length: t.length, hasSpacesLineBreaksOrQuotes: /[\s"'`]/.test(v), onlyNormalCharacters: /^[A-Za-z0-9_=+\/.-]+$/.test(t) };
}

function withTimeout(promise, ms) {
  let timer;
  const t = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), ms); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

async function dnsCheck(raw) {
  let host = "";
  try { host = new URL(String(raw || "").trim()).hostname; } catch (e) { return "cannot check (the address is not valid)"; }
  try { await withTimeout(dns.promises.lookup(host), 3000); return "found"; }
  catch (e) { return "NOT FOUND (" + ((e && e.code) || "error") + ")"; }
}

// Asks the database exactly the way the app does (same address, same token, same request), but with a time limit,
// and reports how it answered. Nothing is written.
async function probe(rawUrl, rawToken) {
  const out = { answered: false, httpStatus: null, networkError: false, cause: null, databaseMessage: null };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(rawUrl, {
      method: "POST",
      headers: { Authorization: "Bearer " + rawToken, "Content-Type": "application/json" },
      body: JSON.stringify(["GET", "health:probe"]),
      signal: ctrl.signal
    });
    out.httpStatus = r.status;
    let j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    if (j && j.error) out.databaseMessage = clean(j.error);
    out.answered = !!(j && Object.prototype.hasOwnProperty.call(j, "result"));
  } catch (e) {
    const c = e && e.cause;
    out.networkError = true;
    out.cause = { code: String((c && (c.code || c.name)) || (e && (e.code || e.name)) || "unknown"), message: clean((c && c.message) || (e && e.message)) };
  } finally {
    clearTimeout(timer);
  }
  return out;
}

// Turns the facts into one plain sentence. Returns null when the database is fine.
function diagnose(urlS, tokS, dnsRes, p) {
  if (!urlS.present) return "KV_REST_API_URL is empty.";
  if (urlS.scheme !== "https" && urlS.scheme !== "http") return "KV_REST_API_URL does not start with https:// (it starts with '" + urlS.scheme + "'). It must be the REST address that starts with https://.";
  if (urlS.hasSpacesLineBreaksOrQuotes) return "KV_REST_API_URL contains a space, a line break or quote marks. It must be only the address.";
  if (!urlS.parses) return "KV_REST_API_URL is not a valid address.";
  if (!tokS.present) return "KV_REST_API_TOKEN is empty.";
  if (tokS.hasSpacesLineBreaksOrQuotes || !tokS.onlyNormalCharacters) return "KV_REST_API_TOKEN contains a space, line break, quote mark or unusual character. It must be only the token.";
  if (p.networkError) {
    const code = p.cause && p.cause.code;
    if (/ENOTFOUND|EAI_AGAIN/.test(code) || /^NOT FOUND/.test(dnsRes)) return "The database address does not exist on the internet (DNS lookup failed). The database may have been deleted, paused or archived, or the address is wrong.";
    if (/ECONNREFUSED/.test(code)) return "The database refused the connection.";
    if (/ETIMEDOUT|TIMEOUT|AbortError|ABORT/i.test(code)) return "The database did not answer in time.";
    if (/CERT|TLS|SSL|SELF_SIGNED/i.test(code)) return "A secure-connection (TLS) problem with the database.";
    return "The connection to the database failed (" + code + ").";
  }
  const msg = String(p.databaseMessage || "");
  if (p.httpStatus === 401 || p.httpStatus === 403 || /WRONGPASS|unauthorized|invalid.*token|missing auth|NOAUTH|NOPERM/i.test(msg)) return "The database answered but refused the token. The token may be wrong or replaced.";
  if (p.httpStatus === 429 || /limit|quota|exceeded/i.test(msg)) return "The database answered that a usage limit has been reached.";
  if (p.httpStatus >= 500) return "The database service reported a server error (HTTP " + p.httpStatus + ").";
  if (!p.answered) return "The database gave an unexpected answer (HTTP " + p.httpStatus + ").";
  return null;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "Use GET" });
  const env = process.env;
  const has = n => !!String(env[n] || "").trim();
  const out = {
    checkedAt: new Date().toISOString(),
    runtime: { node: process.version, region: env.VERCEL_REGION || "unknown" },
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
    libraries: {},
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

  // Each file below is named in plain sight, so Vercel includes it with this check. (A check that builds the file name
  // while running would give FALSE "missing file" reports, because Vercel only packs files it can see being named.)
  // This tests that the shared code loads. Whether each api address works is tested by opening it (see the instructions).
  const loaders = {
    "lib/store": () => require("../lib/store"), "lib/auth": () => require("../lib/auth"), "lib/email": () => require("../lib/email"),
    "lib/pricing": () => require("../lib/pricing"), "lib/prices": () => require("../lib/prices"), "lib/paystack": () => require("../lib/paystack"),
    "lib/ledger": () => require("../lib/ledger"), "lib/wallet": () => require("../lib/wallet"), "lib/intents": () => require("../lib/intents"),
    "lib/vtrules": () => require("../lib/vtrules"), "lib/supplier": () => require("../lib/supplier"), "lib/orderlists": () => require("../lib/orderlists"),
    "lib/delivery": () => require("../lib/delivery"), "lib/walletorders": () => require("../lib/walletorders"), "lib/fulfil": () => require("../lib/fulfil"),
    "lib/settle": () => require("../lib/settle")
  };
  Object.keys(loaders).forEach(name => {
    try { loaders[name](); out.libraries[name] = "ok"; }
    catch (e) { out.libraries[name] = "FAILED: " + clean(e && e.message); }
  });
  out.allLibrariesLoad = Object.keys(out.libraries).every(k => out.libraries[k] === "ok");

  const rawUrl = env.KV_REST_API_URL, rawToken = env.KV_REST_API_TOKEN;
  const urlS = urlShape(rawUrl), tokS = tokenShape(rawToken);
  const [dnsRes, p] = await Promise.all([dnsCheck(rawUrl), urlS.parses && /^https?$/.test(urlS.scheme) ? probe(rawUrl, rawToken) : Promise.resolve({ answered: false, httpStatus: null, networkError: false, cause: null, databaseMessage: null, skipped: true })]);
  const problem = diagnose(urlS, tokS, dnsRes, p);
  out.database = {
    ok: !problem,
    problem: problem,
    addressShape: urlS,
    tokenShape: tokS,
    addressLookup: dnsRes,
    answer: { httpStatus: p.httpStatus, answered: p.answered, connectionFailed: p.networkError, failureCode: p.cause ? p.cause.code : null, failureNote: p.cause ? p.cause.message : null, databaseMessage: p.databaseMessage }
  };

  out.summary = problem ? "DATABASE PROBLEM: " + problem
    : !out.allLibrariesLoad ? "A SHARED FILE FAILS TO LOAD (see libraries)"
    : out.paymentSettings !== "consistent" ? "PAYMENT SETTINGS: " + out.paymentSettings
    : "everything checked is healthy";
  return res.status(200).json(out);
};/ A read-only health check. It shows WHY the app might be failing, without ever showing a secret.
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
