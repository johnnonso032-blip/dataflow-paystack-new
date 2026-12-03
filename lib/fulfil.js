const store = require("./store");
const prices = require("./prices");
const pay = require("./paystack");
const intents = require("./intents");
const vt = require("./vtrules");
const delivery = require("./delivery");
const lists = require("./orderlists");

// Paystack statuses that mean "not finished yet".
const WAITING = ["pending", "ongoing", "processing", "queued"];

function k(name) {
  return pay.ns() + name;
}

function outcome(order) {
  if (order.delivery === "delivered") return { status: "success", retry: false };
  if (order.delivery === "pending" || order.delivery === "initiated" || order.delivery === "processing") {
    return { status: "pending", retry: true, message: "Paid. Delivery is processing." };
  }
  return { status: "failed", retry: false, message: "Paid but delivery failed. Refund needed. " + (order.detail || "") };
}

// What is delivered, to whom, and for how much comes ONLY from the order the server saved
// before payment. Paystack is asked only: did this exact amount arrive, in naira, successfully?
// The supplier is always asked about an order BEFORE it is sent, and an order is never sent
// while an earlier send might still be in flight (lib/delivery.js decides).
// Every answer says "retry" (temporary: try again later) or not (final).
async function fulfil(reference) {
  if (!pay.validRef(reference)) return { status: "failed", retry: false, message: "Bad reference" };

  const key = k("order:" + reference);
  let order = await store.get(key);
  if (order && order.delivery === "delivered") return { status: "success", retry: false };
  if (order && order.delivery === "failed") return outcome(order);

  // The saved order. An order we already started keeps working even if its saved copy has expired.
  let src = await intents.get(reference);
  if (!src && order) {
    src = { kind: "order", planId: order.planId, phone: order.phone, amountKobo: order.amount * 100, email: order.email, buyerPhone: order.buyerPhone || "" };
  }
  if (!src || src.kind !== "order") {
    return { status: "failed", retry: false, message: "Unknown order" };
  }

  const v = await pay.verify(reference);
  if (!v.ok) {
    // Temporary (Paystack busy or unreachable, not ready yet, our settings): NOT a failure. Final: failed.
    if (v.retry) return { status: "error", retry: true, message: v.message };
    return { status: "failed", retry: false, message: v.message };
  }
  const tx = v.tx;
  if (tx.status === "abandoned") return { status: "abandoned", retry: true };
  if (WAITING.indexOf(tx.status) >= 0) return { status: "pending", retry: true };
  if (tx.status !== "success") {
    if (tx.status === "failed" || tx.status === "reversed") {
      return { status: "failed", retry: false, message: tx.gateway_response || "Payment failed" };
    }
    return { status: "pending", retry: true };                    // an unexpected status: not finished, do not call it final
  }
  const money = pay.badMoney(tx);
  if (money) return { status: "failed", retry: false, message: money };
  if (tx.amount !== src.amountKobo) {
    return { status: "failed", retry: false, message: "Amount does not match the saved order" };
  }

  const plan = prices.findPlan(src.planId);
  if (!plan) return { status: "failed", retry: false, message: "Unknown plan on saved order" };
  if (plan.price * 100 !== src.amountKobo) {
    return { status: "failed", retry: false, message: "The price changed after the order was saved. Contact support." };
  }
  const phone = src.phone;
  if (!/^0[789][01]\d{8}$/.test(phone)) {
    return { status: "failed", retry: false, message: "Invalid phone number on saved order" };
  }

  const gotLock = await store.lock(k("lock:" + reference), 60);
  if (!gotLock) return { status: "pending", retry: true, message: "Another check is running" };

  try {
    order = await store.get(key);
    if (!order) {
      order = {
        reference: reference,
        planId: plan.id,
        plan: plan.network + " " + plan.label,
        phone: phone,
        amount: plan.price,
        listPrice: plan.price,
        email: src.email || "",
        buyer: "customer",
        buyerPhone: src.buyerPhone || "",
        source: "paystack",
        mode: pay.keyMode(),
        sends: 0,
        delivery: "pending",
        createdAt: tx.paid_at || new Date().toISOString()
      };
      await store.set(key, order);                       // saved first, so a crash leaves a record
    }
    if (order.delivery === "delivered") return { status: "success", retry: false };
    if (order.delivery === "failed") return outcome(order);

    await lists.register(order);
    await lists.pendingAdd(order);
    order = await delivery.advance(order, key, { allowSend: true });
    if (order.delivery !== "pending") await lists.pendingRemove(reference);
    return outcome(order);
  } finally {
    await store.unlock(k("lock:" + reference));
  }
}

module.exports = { fulfil: fulfil, classify: vt.classify };
