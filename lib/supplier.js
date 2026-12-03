function baseUrl() {
  return process.env.VTPASS_BASE_URL || "https://sandbox.vtpass.com/api";
}

// Sends one request to VTpass and ALWAYS returns an object, whatever comes back.
// A reply that is not JSON, or not an object, becomes { code: "HTTP <status>" } so callers treat it as unclear.
async function vtPost(path, body) {
  const r = await fetch(baseUrl() + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-key": process.env.VTPASS_API_KEY,
      "secret-key": process.env.VTPASS_SECRET_KEY
    },
    body: JSON.stringify(body)
  });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); }
  catch (e) { return { code: "HTTP " + r.status, response_description: text.slice(0, 120) }; }
  if (!j || typeof j !== "object" || Array.isArray(j)) {
    return { code: "HTTP " + r.status, response_description: "unreadable reply" };
  }
  return j;
}

function makeRequestId(createdAt, reference) {
  const lagos = new Date(new Date(createdAt).getTime() + 60 * 60 * 1000);
  const stamp = lagos.toISOString().replace(/\D/g, "").slice(0, 12);
  return stamp + reference.replace(/[^A-Za-z0-9]/g, "");
}

function describe(step, r) {
  return step + ": " + (r.code || "") + " " + (r.response_description || "");
}

// VTpass codes are three-digit text such as "015". A number such as 15 is read as "015".
function norm(code) {
  const c = String(code == null ? "" : code).trim();
  return /^\d{1,3}$/.test(c) ? c.padStart(3, "0") : c;
}

function num(x) {
  const n = Number(x);
  return x !== null && x !== undefined && x !== "" && isFinite(n) ? n : null;
}

function pick(t) {
  return { commission: num(t && t.commission), cost: num(t && t.total_amount) };
}

function txOf(r) {
  return r && r.content && r.content.transactions;
}

// Every result says: status, detail (text for people), and for programs:
//   step ("pay" or "requery"), code (the VTpass response code),
//   fromTransaction (true only when VTpass itself reported a transaction and its status).
//
// opts.skipRequery: the caller has ALREADY checked the status with check() and decided it is safe to send,
// so do not ask again inside this call. (Without it the old behaviour is kept: ask first, then send.)
async function deliver(plan, phone, requestId, opts) {
  opts = opts || {};
  let note = "";
  if (!opts.skipRequery) {
    try {
      const q = await vtPost("/requery", { request_id: requestId });
      const t = txOf(q);
      note = describe("requery", q);
      if (t && t.status) {
        return Object.assign({ status: t.status, detail: note, step: "requery", code: norm(q.code), fromTransaction: true }, pick(t));
      }
    } catch (e) { note = "requery error"; }
  }

  const body = plan.vt.airtime
    ? { request_id: requestId, serviceID: plan.vt.serviceID, amount: plan.price, phone: phone }
    : { request_id: requestId, serviceID: plan.vt.serviceID, billersCode: phone,
        variation_code: plan.vt.code, phone: phone };

  const p = await vtPost("/pay", body);
  const t = txOf(p);
  const detail = describe("pay", p) + " | " + note;
  const code = norm(p.code);
  if (t && t.status) {
    return Object.assign({ status: t.status, detail: detail, step: "pay", code: code, fromTransaction: true }, pick(t));
  }
  if (code === "099") return { status: "pending", detail: detail, step: "pay", code: code, fromTransaction: false };
  return { status: "failed", detail: detail, step: "pay", code: code, fromTransaction: false };
}

// Asks VTpass what happened to an order. Never sends anything. Never guesses.
async function check(requestId) {
  const q = await vtPost("/requery", { request_id: requestId });
  const t = txOf(q);
  const detail = describe("requery", q);
  if (t && t.status) {
    return Object.assign({ status: t.status, detail: detail, step: "requery", code: norm(q.code), fromTransaction: true }, pick(t));
  }
  return { status: "unknown", detail: detail, step: "requery", code: norm(q.code), fromTransaction: false };
}

module.exports = { deliver: deliver, check: check, makeRequestId: makeRequestId };
