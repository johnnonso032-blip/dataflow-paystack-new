const store = require("./store");
const pay = require("./paystack");
const intents = require("./intents");
const ledger = require("./ledger");

// Paystack statuses that mean "not finished yet".
const WAITING = ["pending", "ongoing", "processing", "queued"];

function k(name) {
  return pay.ns() + name;
}

async function balance(phone) {
  const v = await store.cmd(["GET", k("wallet:" + phone)]);
  return Number(v || 0);
}

async function history(phone) {
  const refs = await store.latest(k("wlist:" + phone), 10);
  const items = await Promise.all(refs.map(function (ref) {
    return store.get(k("wtx:" + ref));
  }));
  return items.filter(Boolean);
}

async function summary(phone) {
  return { balance: await balance(phone), history: await history(phone) };
}

// Credits the wallet named in the order the SERVER saved before payment, with the
// amount the server saved, and only if Paystack confirms exactly that amount. Once per payment.
// "retry: true" means a temporary problem (try again later). "retry: false" means a final refusal.
async function fundFromPaystack(reference, onlyPhone) {
  const intent = await intents.get(reference);
  if (!intent || intent.kind !== "wallet") {
    return { ok: false, retry: false, message: "Unknown wallet payment" };
  }
  const v = await pay.verify(reference);
  if (!v.ok) return { ok: false, retry: !!v.retry, message: v.message || "Payment not found" };
  const tx = v.tx;
  if (tx.status !== "success") {
    // Still being processed: ask again later. Clearly failed or reversed: final.
    // Abandoned or anything unexpected: not finished, so do not treat it as final.
    const waiting = WAITING.indexOf(tx.status) >= 0;
    const final = tx.status === "failed" || tx.status === "reversed";
    return { ok: false, pending: waiting, retry: !final, message: "Payment is " + tx.status };
  }
  const money = pay.badMoney(tx);
  if (money) return { ok: false, retry: false, message: money };
  if (tx.amount !== intent.amountKobo) {
    return { ok: false, retry: false, message: "Amount does not match the saved order" };
  }
  if (onlyPhone && onlyPhone !== intent.phone) {
    return { ok: false, retry: false, message: "This payment belongs to another account" };
  }
  const user = await store.get("user:" + intent.phone);
  if (!user) return { ok: false, retry: false, message: "No account found for this payment" };

  const amount = intent.amountKobo / 100;
  if (!Number.isInteger(amount) || amount < 100 || amount > 500000) {
    return { ok: false, retry: false, message: "Amount is out of range" };
  }

  // One step: balance + history entry + "already credited" marker.
  const done = await ledger.fundOnce(intent.phone, amount, reference, pay.keyMode());
  if (done === 1) return { ok: true, credited: true, amount: amount };
  return { ok: true, credited: false, amount: amount, message: "Already added" };
}

module.exports = { balance: balance, summary: summary, fundFromPaystack: fundFromPaystack };
