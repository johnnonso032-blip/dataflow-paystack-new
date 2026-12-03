const store = require("./store");
const prices = require("./prices");
const supplier = require("./supplier");
const pay = require("./paystack");
const vt = require("./vtrules");

// If an earlier send may still be in flight at the supplier, wait this long before sending again.
const HOLD_MS = 120 * 1000;
// An order is never sent to the supplier more than this many times. After that, only status checks run.
const MAX_SENDS = 5;
// A pending order older than this is flagged for a person to look at.
const SUPPORT_AFTER_MS = 2 * 60 * 60 * 1000;

function k(name) {
  return pay.ns() + name;
}

// Every request id ever used for this order. The first is made from the order time. A new one is made only after
// midnight (VTpass wants today's date in the id), and only when every earlier one is proven never to have been used.
function idsOf(order) {
  if (!Array.isArray(order.ids) || order.ids.length === 0) {
    order.ids = [supplier.makeRequestId(order.createdAt, order.reference)];
  }
  return order.ids;
}

async function safeCheck(requestId) {
  try { return await supplier.check(requestId); }
  catch (e) { return { status: "unreachable", detail: "requery unreachable" }; }
}

function known(chk) {
  return chk.status !== "unknown" && chk.status !== "unreachable";
}

// Marks the order for a person to look at. Returns true if anything changed.
async function flag(order, reason) {
  if (order.support && order.support.reason === reason) return false;
  order.support = { reason: reason, at: new Date().toISOString() };
  await store.cmd(["ZADD", k("support"), String(Date.now()), order.reference]);
  return true;
}

async function unflag(order) {
  if (!order.support) return false;
  delete order.support;
  await store.cmd(["ZREM", k("support"), order.reference]);
  return true;
}

// Saves what the supplier said. Delivered and failed are final. Anything unclear stays pending.
async function settle(order, result, key) {
  order.detail = result.detail || order.detail || "";
  if (typeof result.commission === "number") order.commission = result.commission;
  if (typeof result.cost === "number") order.cost = result.cost;
  order.updatedAt = new Date().toISOString();
  order.delivery = vt.classify(result);
  await store.set(key, order);
}

// After every step: set or clear the "needs a person" flag, and save if it changed.
async function finish(order, key) {
  let changed = false;
  const age = Date.now() - (Date.parse(order.createdAt) || Date.now());
  if (order.delivery === "delivered") {
    changed = await unflag(order);
  } else if (order.delivery === "failed") {
    // A failed WALLET order is refunded automatically. A failed CARD order needs a person to refund by hand.
    if (order.source !== "wallet") changed = await flag(order, "Payment received but delivery failed. Refund by hand.");
  } else if ((order.sends || 0) >= MAX_SENDS) {
    changed = await flag(order, "Sent " + MAX_SENDS + " times and still unconfirmed. Check with VTpass.");
  } else if (age > SUPPORT_AFTER_MS) {
    changed = await flag(order, "Pending for over 2 hours. Check with VTpass.");
  }
  if (changed) await store.set(key, order);
  return order;
}

// ONE safe step of delivery for a paid order. The caller must hold the order's lock.
// It always asks the supplier first, and only sends when ALL of these hold:
//   - the supplier clearly said it has never seen this request id (code 015),
//   - no earlier send could still be in flight (waiting period),
//   - the order was not already sent too many times,
//   - the caller allows sending.
// Safe to call as often as you like, from anywhere.
async function advance(order, key, opts) {
  const allowSend = !(opts && opts.allowSend === false);
  const ids = idsOf(order);
  let latest = ids[ids.length - 1];

  order.checks = (order.checks || 0) + 1;
  order.lastCheckAt = new Date().toISOString();

  // 1. Ask the supplier. If it already knows this order, believe it and never send again.
  const chk = await safeCheck(latest);
  if (known(chk)) {
    await settle(order, chk, key);
    return finish(order, key);
  }
  // 2. Unsure (server error, error page, timeout, unknown code): do nothing but wait.
  if (!vt.isNoRecord(chk)) {
    await store.set(key, order);
    return finish(order, key);
  }

  // 3. The supplier says it never saw this id. Is it SAFE to send?
  const plan = prices.findPlan(order.planId);
  const sends = order.sends || 0;
  const recent = order.lastSendAt && (Date.now() - Date.parse(order.lastSendAt) < HOLD_MS);
  if (!allowSend || !plan || recent || sends >= MAX_SENDS) {
    if (!plan) await flag(order, "Unknown product on this order.");
    await store.set(key, order);
    return finish(order, key);
  }

  // 4. VTpass wants today's date in the request id. If the id is from an earlier day, a new id is needed,
  //    but only if EVERY earlier id is proven never to have been used (otherwise the order might be delivered twice).
  if (vt.idDay(latest) !== vt.lagosDay(Date.now())) {
    for (const old of ids.slice(0, -1)) {
      const c2 = await safeCheck(old);
      if (known(c2)) {
        await settle(order, c2, key);
        return finish(order, key);
      }
      if (!vt.isNoRecord(c2)) {
        await store.set(key, order);
        return finish(order, key);
      }
    }
    latest = supplier.makeRequestId(new Date().toISOString(), order.reference + "R" + ids.length);
    ids.push(latest);
  }

  // 5. Safe to send. Save first, so a crash or timeout leaves a record of the attempt.
  order.sends = sends + 1;
  order.lastSendAt = new Date().toISOString();
  order.delivery = "pending";
  await store.set(key, order);

  let result;
  try {
    // We have just checked the status ourselves. Do not ask again inside this call.
    result = await supplier.deliver(plan, order.phone, latest, { skipRequery: true });
  } catch (e) {
    result = { status: "pending", detail: "supplier unreachable" };
  }
  await settle(order, result, key);
  return finish(order, key);
}

module.exports = { advance: advance, flag: flag, unflag: unflag, HOLD_MS: HOLD_MS, MAX_SENDS: MAX_SENDS, SUPPORT_AFTER_MS: SUPPORT_AFTER_MS };
