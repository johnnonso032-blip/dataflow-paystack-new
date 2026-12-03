const store = require("./store");
const pay = require("./paystack");

// Every wallet change below is ONE step inside the database (a script), so the balance, the history entry
// and the "already done" marker either all happen or none do. A crash can never leave them out of step.

// Takes money off a wallet, writes the history entry, and marks the order as charged. Once per order.
// KEYS: 1 wallet, 2 charged marker, 3 history entry, 4 history list
// ARGV: 1 amount, 2 marker value, 3 history entry, 4 score, 5 member
// Returns 1 = charged now, 0 = not enough money, 2 = this order was already charged
const DEBIT_SCRIPT =
  "if redis.call('EXISTS', KEYS[2]) == 1 then return 2 end " +
  "local b = tonumber(redis.call('GET', KEYS[1]) or '0') " +
  "local a = tonumber(ARGV[1]) " +
  "if b >= a then " +
  "redis.call('DECRBY', KEYS[1], a) " +
  "redis.call('SET', KEYS[2], ARGV[2]) " +
  "redis.call('SET', KEYS[3], ARGV[3]) " +
  "redis.call('ZADD', KEYS[4], ARGV[4], ARGV[5]) " +
  "return 1 " +
  "else return 0 end";

// Puts money on a wallet, once per marker, with its history entry. Optionally requires another key to exist first
// (a refund needs the "charged" marker).
// KEYS: 1 once-only marker, 2 wallet, 3 history entry, 4 history list, 5 required key
// ARGV: 1 marker value, 2 amount, 3 history entry, 4 score, 5 member, 6 "1" if the required key must exist
// Returns 1 = credited now, 0 = already credited, -1 = the required key does not exist
const CREDIT_SCRIPT =
  "if ARGV[6] == '1' and redis.call('EXISTS', KEYS[5]) == 0 then return -1 end " +
  "if redis.call('SET', KEYS[1], ARGV[1], 'NX') then " +
  "redis.call('INCRBY', KEYS[2], ARGV[2]) " +
  "redis.call('SET', KEYS[3], ARGV[3]) " +
  "redis.call('ZADD', KEYS[4], ARGV[4], ARGV[5]) " +
  "return 1 " +
  "else return 0 end";

function k(name) {
  return pay.ns() + name;
}

// Charges a wallet for an order. Returns 1 (charged), 0 (not enough money) or 2 (was already charged).
async function debit(phone, amount, ref, plan) {
  const at = new Date().toISOString();
  const r = await store.cmd([
    "EVAL", DEBIT_SCRIPT, "4",
    k("wallet:" + phone), k("debit:" + ref), k("wtx:" + ref), k("wlist:" + phone),
    String(amount), JSON.stringify({ phone: phone, amount: amount, at: at }),
    JSON.stringify({ type: "buy", amount: amount, at: at, reference: ref, plan: plan || "" }),
    String(Date.now()), ref
  ]);
  return Number(r);
}

// Puts money back for an order that failed, at most once. Returns 1 (refunded now), 0 (already refunded),
// or -1 (this order was never charged, so there is nothing to refund).
async function refundOnce(phone, ref, amount) {
  const at = new Date().toISOString();
  const r = await store.cmd([
    "EVAL", CREDIT_SCRIPT, "5",
    k("refund:" + ref), k("wallet:" + phone), k("wtx:RF-" + ref), k("wlist:" + phone), k("debit:" + ref),
    JSON.stringify({ phone: phone, amount: amount, at: at }), String(amount),
    JSON.stringify({ type: "refund", amount: amount, at: at, reference: ref }),
    String(Date.now()), "RF-" + ref, "1"
  ]);
  return Number(r);
}

// Credits a wallet for a confirmed payment, at most once per payment. Returns 1 (credited now) or 0 (already done).
async function fundOnce(phone, amount, ref, mode) {
  const at = new Date().toISOString();
  const r = await store.cmd([
    "EVAL", CREDIT_SCRIPT, "5",
    k("fund:" + ref), k("wallet:" + phone), k("wtx:" + ref), k("wlist:" + phone), k("fund:" + ref),
    JSON.stringify({ phone: phone, amount: amount, at: at }), String(amount),
    JSON.stringify({ type: "fund", amount: amount, at: at, reference: ref, mode: mode }),
    String(Date.now()), ref, "0"
  ]);
  return Number(r);
}

module.exports = {
  DEBIT_SCRIPT: DEBIT_SCRIPT, CREDIT_SCRIPT: CREDIT_SCRIPT,
  debit: debit, refundOnce: refundOnce, fundOnce: fundOnce
};
