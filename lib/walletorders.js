const store = require("./store");
const ledger = require("./ledger");
const delivery = require("./delivery");
const lists = require("./orderlists");
const pay = require("./paystack");

// A wallet order that was created but never charged is cancelled after this long.
const UNFUNDED_MS = 5 * 60 * 1000;

function k(name) {
  return pay.ns() + name;
}

async function hasCharge(ref) {
  return Number(await store.cmd(["EXISTS", k("debit:" + ref)])) === 1;
}

// A failed order: refund the wallet once (only if it was really charged), then take it off the work list.
async function finishFailed(order, key) {
  const ref = order.reference;
  if (!order.cancelled && !order.refunded) {
    const r = await ledger.refundOnce(order.buyerPhone, ref, order.amount);
    if (r === -1) {
      order.cancelled = true;                 // it was never charged, so there is nothing to refund
    } else {
      order.refunded = true;                  // refunded now (1) or already refunded earlier (0)
    }
    order.updatedAt = new Date().toISOString();
    await store.set(key, order);
  }
  await delivery.unflag(order);
  await store.set(key, order);
  await lists.pendingRemove(ref);
  return order;
}

// ONE safe step of progress for a wallet order, run under the order's lock. Safe to call any number of times,
// from the buy request, the customer's status check, or the scheduled job.
async function progress(ref, opts) {
  const key = k("order:" + ref);
  const got = await store.lock(k("lock:" + ref), 60);
  if (!got) return { order: await store.get(key), busy: true };
  try {
    let order = await store.get(key);
    if (!order || order.source !== "wallet") return { order: order, missing: true };

    if (order.delivery === "delivered") {
      await lists.pendingRemove(ref);
      return { order: order };
    }
    if (order.delivery === "failed") return { order: await finishFailed(order, key) };

    // Never send an order that was not charged. If it stays uncharged, cancel it.
    if (!(await hasCharge(ref))) {
      const age = Date.now() - (Date.parse(order.createdAt) || Date.now());
      if (age > UNFUNDED_MS) {
        order.delivery = "failed";
        order.cancelled = true;
        order.detail = "Not charged: the purchase did not complete.";
        order.updatedAt = new Date().toISOString();
        await store.set(key, order);
        await lists.pendingRemove(ref);
        return { order: order, cancelled: true };
      }
      return { order: order, waiting: true };
    }

    await lists.register(order);               // repairs the lists if a crash left them out
    order = await delivery.advance(order, key, { allowSend: !(opts && opts.allowSend === false) });
    if (order.delivery === "failed") return { order: await finishFailed(order, key) };
    if (order.delivery === "delivered") await lists.pendingRemove(ref);
    return { order: order };
  } finally {
    await store.unlock(k("lock:" + ref));
  }
}

module.exports = { progress: progress, UNFUNDED_MS: UNFUNDED_MS };
