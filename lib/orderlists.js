const store = require("./store");
const pay = require("./paystack");

function k(name) {
  return pay.ns() + name;
}

function when(order) {
  return Date.parse(order.createdAt) || Date.now();
}

// Puts an order in the lists the admin page and the customer lists read. Safe to repeat.
async function register(order) {
  const ts = when(order);
  await store.addToList(k("orders"), ts, order.reference);
  if (order.source === "wallet") {
    if (order.buyerPhone) await store.addToList(k("uorders:" + order.buyerPhone), ts, order.reference);
  } else if (order.buyerPhone) {
    // Logged-in card customers get the order in their own card-order list. Guests do not.
    await store.addToList(k("corders:" + order.buyerPhone), ts, order.reference);
  }
}

// The "still needs attention" list that the settling job works through. Safe to repeat.
async function pendingAdd(order) {
  await store.addToList(k("pending"), when(order), order.reference);
}

async function pendingRemove(ref) {
  await store.cmd(["ZREM", k("pending"), ref]);
}

module.exports = { register: register, pendingAdd: pendingAdd, pendingRemove: pendingRemove };
