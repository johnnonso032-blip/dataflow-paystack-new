// The rules for reading what VTpass says. Used by card orders, wallet orders and the scheduled settling job,
// so every path treats every answer the same way.

// VTpass response codes that its documentation lists as failed / not processed.
// Every other code without a transaction (processing, duplicate, unclear, unknown, errors) is treated as PENDING,
// because VTpass says to treat any unclear response as pending and to check the status.
const VT_FINAL_FAIL = ["010", "011", "012", "013", "016", "017", "018", "021", "022", "023", "024", "027", "028", "030", "031", "032", "034", "035", "040", "085", "087", "091"];
// What VTpass answers to a status check for a request id it has never seen ("INVALID REQUEST ID").
const VT_NO_RECORD = "015";

// VTpass codes are three-digit text such as "015". A number such as 15 is read as "015".
function normCode(c) {
  const x = String(c == null ? "" : c).trim();
  return /^\d{1,3}$/.test(x) ? x.padStart(3, "0") : x;
}

// The VTpass response code of a supplier result. Uses the structured field; falls back to reading the
// detail text ("pay: 014 ..." or "requery: 015 ...") if the field is missing.
function codeFrom(res, step) {
  if (res.code !== undefined && res.code !== null && res.code !== "") return normCode(res.code);
  const m = new RegExp("(?:^|\\| )" + step + ": (\\S+)").exec(String(res.detail || ""));
  return m ? normCode(m[1]) : "";
}

// delivered | pending | failed. Only two things are final failures:
//   1. VTpass itself reports a transaction and its status is failed or reversed, or
//   2. a purchase answer with no transaction whose code VTpass documents as failed / not processed.
// Everything else (unknown statuses, unknown codes, processing, duplicates, server errors, unreadable
// replies, anything we did not expect) stays PENDING. A pending order is never refunded or resent early.
function classify(result) {
  const st = String(result.status == null ? "" : result.status).trim().toLowerCase();
  if (result.fromTransaction === true) {
    if (st === "delivered") return "delivered";
    if (st === "failed" || st === "reversed") return "failed";
    return "pending";                               // pending, initiated, processing, or a status we do not know
  }
  if (result.fromTransaction === undefined) {
    return st === "delivered" ? "delivered" : "pending";   // an internal or older-style result: only a clear "delivered" counts
  }
  return VT_FINAL_FAIL.indexOf(codeFrom(result, result.step || "pay")) >= 0 ? "failed" : "pending";
}

// True only when VTpass clearly answered a status check with "this request id was never used".
function isNoRecord(chk) {
  return chk.status === "unknown" && codeFrom(chk, "requery") === VT_NO_RECORD;
}

// VTpass requires the request id to start with today's date (Lagos time).
function lagosDay(ms) {
  return new Date(ms + 60 * 60 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
}
function idDay(requestId) {
  return String(requestId || "").slice(0, 8);
}

module.exports = {
  VT_FINAL_FAIL: VT_FINAL_FAIL, VT_NO_RECORD: VT_NO_RECORD,
  normCode: normCode, codeFrom: codeFrom, classify: classify, isNoRecord: isNoRecord,
  lagosDay: lagosDay, idDay: idDay
};
