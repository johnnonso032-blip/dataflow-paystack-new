const store = require("./store");
const pay = require("./paystack");
const intents = require("./intents");
const wallet = require("./wallet");
const walletorders = require("./walletorders");
const lists = require("./orderlists");
const { fulfil } = require("./fulfil");

// Limits, so one run can never overload the database or the suppliers.
const MAX_ORDERS = 30;            // orders worked on in one run
const MAX_PAYMENTS = 30;          // unprocessed payments checked with Paystack in one run
const BUDGET_MS = 8000;           // stop starting new work after this long
const PAYMENT_MIN_AGE_MS = 5 * 60 * 1000;          // give the normal webhook time to do its job first
const PAYMENT_MAX_AGE_MS = 48 * 60 * 60 * 1000;    // older payments are not touched automatically

function k(name) {
  return pay.ns() + name;
}

async function mget(keys) {
  if (!keys.length) return [];
  const r = await store.cmd(["MGET"].concat(keys));
  return r.map(function (v) { return v ? JSON.parse(v) : null; });
}

function isOpen(o) {
  if (!o) return false;
  if (o.delivery === "pending") return true;
  // a failed wallet order that has not been refunded yet (a crash may have stopped it)
  return o.source === "wallet" && o.delivery === "failed" && !o.refunded && !o.cancelled;
}

// Looks for payments that Paystack received but our server never processed (for example the webhook never arrived
// and the customer closed the app), verifies them with Paystack, and processes them.
async function recoverPayments(stats, deadline) {
  const now = Date.now();
  const refs = await store.cmd(["ZRANGEBYSCORE", k("intentlist"), String(now - PAYMENT_MAX_AGE_MS), String(now - PAYMENT_MIN_AGE_MS), "LIMIT", "0", "60"]);
  if (!refs || !refs.length) return;
  const orders = await mget(refs.map(function (r) { return k("order:" + r); }));
  const funds = await store.cmd(["MGET"].concat(refs.map(function (r) { return k("fund:" + r); })));
  let checked = 0;
  for (let i = 0; i < refs.length; i++) {
    if (orders[i] || funds[i]) continue;                       // already handled
    if (checked >= MAX_PAYMENTS || Date.now() > deadline) break;
    // at most one check per payment per hour, even if runs overlap
    if (!(await store.lock(k("ichk:" + refs[i]), 3600))) continue;
    checked++;
    const intent = await intents.get(refs[i]);
    if (!intent) continue;
    stats.paymentsChecked++;
    try {
      if (intent.kind === "wallet") {
        const r = await wallet.fundFromPaystack(refs[i]);
        if (r.credited) stats.recovered++;
      } else {
        await fulfil(refs[i]);
        if (await store.get(k("order:" + refs[i]))) stats.recovered++;
      }
    } catch (e) {
      stats.errors++;
    }
  }
}

// One settling run. Safe to repeat, safe if two runs overlap (a run lock and per-order locks), and it never
// sends an order just because a status check failed (that rule lives in lib/delivery.js).
async function run() {
  const started = Date.now();
  const deadline = started + BUDGET_MS;
  if (!(await store.lock(k("settle:lock"), 240))) return { skipped: "another run is in progress" };
  const stats = { looked: 0, delivered: 0, failed: 0, refunded: 0, cancelled: 0, stillPending: 0, busy: 0, paymentsChecked: 0, recovered: 0, errors: 0, needsPerson: 0 };
  try {
    // 1. Orders that still need work: the work list (oldest first) and the latest orders (to catch any a crash left off the list).
    const fromList = await store.cmd(["ZRANGE", k("pending"), "0", String(MAX_ORDERS * 2 - 1)]);
    const latest = await store.latest(k("orders"), 100);
    const refs = Array.from(new Set((fromList || []).concat(latest || [])));
    const orders = await mget(refs.map(function (r) { return k("order:" + r); }));
    // tidy the work list: drop entries whose order is missing or already finished
    for (let i = 0; i < refs.length; i++) {
      if ((fromList || []).indexOf(refs[i]) >= 0 && !isOpen(orders[i])) await lists.pendingRemove(refs[i]);
    }
    const open = orders.filter(isOpen).sort(function (a, b) { return (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0); }).slice(0, MAX_ORDERS);
    for (const o of open) {
      if (Date.now() > deadline) break;
      stats.looked++;
      try {
        let after;
        if (o.source === "wallet") {
          const r = await walletorders.progress(o.reference, { allowSend: true });
          if (r.busy) { stats.busy++; continue; }
          after = r.order;
        } else {
          await fulfil(o.reference);
          after = await store.get(k("order:" + o.reference));
        }
        if (!after) { stats.errors++; continue; }
        if (after.delivery === "delivered") stats.delivered++;
        else if (after.delivery === "failed") {
          stats.failed++;
          if (after.refunded && !o.refunded) stats.refunded++;
          if (after.cancelled) stats.cancelled++;
        } else stats.stillPending++;
      } catch (e) {
        stats.errors++;
      }
    }
    // 2. Payments Paystack received that were never processed.
    await recoverPayments(stats, deadline);
    // 3. How many orders are waiting for a person.
    stats.needsPerson = Number(await store.cmd(["ZCARD", k("support")])) || 0;
  } finally {
    stats.ms = Date.now() - started;
    stats.at = new Date().toISOString();
    try { await store.set(k("settle:last"), stats); } catch (e) {}
    await store.unlock(k("settle:lock"));
  }
  return stats;
}

module.exports = { run: run, MAX_ORDERS: MAX_ORDERS, MAX_PAYMENTS: MAX_PAYMENTS };
