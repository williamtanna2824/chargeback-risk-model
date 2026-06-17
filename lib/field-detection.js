const BIN_REJECT_SUBSTRINGS = ["combination", "orbital", "cabinet", "prohibit", "robin"];

function normalizeCardBin(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!digits) return null;

  let normalized = digits;
  if (normalized.length === 5) normalized = normalized.padStart(6, "0");
  if (normalized.length < 6) return null;

  const bin = normalized.slice(0, Math.min(8, normalized.length));
  return { bin, length: bin.length >= 8 ? 8 : 6 };
}

function isValidBinColumn(rows, columnKey, sampleSize = 20) {
  if (!columnKey) return false;
  const sample = rows.slice(0, sampleSize);
  const nonEmpty = sample.filter(r => r[columnKey] !== undefined && r[columnKey] !== "");
  if (!nonEmpty.length) return false;

  const validCount = nonEmpty.filter(r => normalizeCardBin(r[columnKey])).length;
  return validCount / nonEmpty.length >= 0.6;
}

function normalizeKey(key) {
  return String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function resolveField(rows, keys, candidates, options = {}) {
  const { reject = [], validateSample = null } = options;
  const normalizedCandidates = candidates.map(c => normalizeKey(c));
  const normalizedRejects = reject.map(c => normalizeKey(c));

  const scoreKey = key => {
    const normalized = normalizeKey(key);
    let score = 0;
    const exactIdx = normalizedCandidates.indexOf(normalized);
    if (exactIdx !== -1) {
      score = 100 - exactIdx;
    } else {
      const partialIdx = normalizedCandidates.findIndex(c => {
        if (c.length < 3) return false;
        if (normalized === c) return true;
        if (normalized.startsWith(c) || normalized.endsWith(c)) return true;
        if (normalized.includes(c) && c.length >= 4) return true;
        return false;
      });
      if (partialIdx !== -1) score = 50 - partialIdx;
    }
    if (BIN_REJECT_SUBSTRINGS.some(r => normalized.includes(r))) score -= 40;
    return score;
  };

  const usableKeys = keys
    .filter(key => {
      const normalized = normalizeKey(key);
      return !normalizedRejects.some(r => normalized.includes(r));
    })
    .map(key => ({ key, score: scoreKey(key) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score);

  for (const { key } of usableKeys) {
    if (validateSample && !validateSample(rows, key)) continue;
    return key;
  }
  return null;
}

function detectFieldMap(rows) {
  const sampleRows = rows.slice(0, Math.min(25, rows.length));
  const keySet = new Set();
  sampleRows.forEach(row => Object.keys(row || {}).forEach(k => keySet.add(k)));
  const keys = [...keySet];

  const find = (candidates, reject = [], validateSample = null) =>
    resolveField(rows, keys, candidates, { reject, validateSample });

  const cardBin = find(
    ["card_bin", "cardbin", "issuer_bin", "issuerbin", "bin", "iin", "card_iin", "first6", "first_6", "first8", "first_8", "pan_bin"],
    ["combination", "orbital", "cabinet", "prohibit"],
    (r, col) => isValidBinColumn(r, col)
  );

  const settledAt = find(
    ["settled_at", "settledat", "settlement_date", "settlementdate", "capture_date", "capturedate"],
    []
  );

  const txnDate = find(
    ["date", "created_at", "createdat", "transaction_date", "txn_date", "time", "timestamp", "processed_at", "processedat"],
    ["settled", "settlement", "dispute", "chargeback"]
  );

  return {
    id: find(["id", "txn", "transaction_id", "transactionid", "payment_id", "paymentid", "ref", "reference", "uuid"]),
    merchant: find(["merchant", "merchant_name", "merchantname", "vendor", "seller", "store", "business", "company", "descriptor", "account_name"]),
    country: find(["country", "billing_country", "transaction_country", "customer_country", "merchant_country", "nation", "region", "location", "geo"], ["issuer", "card", "bin"]),
    amount: find(["amount", "transaction_amount", "payment_amount", "value", "total", "price", "sum", "gross", "usd", "payment"], ["chargeback", "dispute", "refund", "fee"]),
    currency: find(["currency", "curr", "ccy", "iso_currency"]),
    method: find(["method", "payment_method", "paymentmethod", "type", "channel", "instrument", "rail"]),
    cardNetwork: find(
      ["card_brand", "cardbrand", "card_network", "cardnetwork", "scheme", "payment_method_brand", "payment_method", "paymentmethod"],
      ["fingerprint", "device", "channel", "type"]
    ),
    date: txnDate || find(["date", "created_at", "createdat", "time", "timestamp", "processed_at", "processedat"]),
    settledAt: settledAt || null,
    chargeback: find(
      ["chargeback_flag", "chargebackflag", "is_chargeback", "ischargeback", "has_chargeback", "haschargeback", "chargeback", "disputed", "is_disputed"],
      ["reason", "code", "reasoncode", "outcome", "status", "dispute", "dispute_status", "disputestatus", "chargeback_status", "chargebackstatus", "case_status", "dispute_outcome", "disputeresult", "representment", "refunded", "amount", "ground_truth", "groundtruth"]
    ),
    groundTruthLabel: find(
      ["ground_truth_label", "groundtruthlabel", "ground_truth", "groundtruth", "actual_chargeback", "actualchargeback", "actual_outcome", "actualoutcome", "y_true", "label_truth"],
      ["reason", "code", "status", "risk", "score", "predicted", "flag", "chargeback_flag"]
    ),
    chargebackReasonCode: find(
      ["chargeback_reason_code", "chargebackreasoncode", "reason_code", "reasoncode", "chargeback_code", "chargebackcode", "dispute_code", "disputecode", "network_reason_code"],
      ["id", "amount", "merchant"]
    ),
    chargebackReason: find(
      ["chargeback_reason", "chargebackreason", "dispute_reason", "disputereason", "fraud_reason", "return_reason"],
      ["chargeback", "id", "amount", "code", "reasoncode"]
    ),
    fraudType: find(
      ["fraud_type", "fraudtype", "fraud_category", "fraudcategory", "fraud_pattern", "abuse_type", "fraud_class"],
      ["amount", "id", "score", "code"]
    ),
    disputeOutcome: find(
      ["chargeback_status", "chargebackstatus", "dispute_status", "disputestatus", "dispute_outcome", "case_status", "representment_status", "dispute_result", "status"],
      ["reason", "code", "payment", "refund", "amount"]
    ) || find(["outcome"], ["payment", "amount", "reason", "code"]),
    refundAmount: find(["refund_amount", "refundamount", "refunded_amount", "credit_amount"], ["amount", "payment", "total"]),
    isRefunded: find(["refunded", "is_refunded", "isrefunded", "refund_issued"]),
    disputeDate: find(["dispute_date", "disputedate", "chargeback_date", "chargebackdate", "cb_date", "dispute_opened_at", "disputeopenedat"]),
    daysToDispute: find(["days_to_dispute", "daystodispute", "days_to_cb", "dispute_lag_days", "chargeback_lag_days"]),
    velocity24h: find(["velocity_24h", "velocity24h", "merchant_velocity_24h", "txns_24h", "txn_velocity_24h"]),
    merchantId: find(["merchant_id", "merchantid", "mid", "seller_id", "sellerid", "vendor_id", "vendorid"], ["txn", "transaction", "payment"]),
    customerId: find(["customer_id", "customerid", "user_id", "userid", "buyer_id", "buyerid", "account_id", "accountid"], ["merchant", "txn", "transaction", "payment"]),
    email: find(["email", "customer_email", "buyer_email", "user_email"]),
    cardBin,
    issuerCountry: find(["issuer_country", "issuercountry", "card_country", "cardcountry", "bin_country", "bincountry"]),
    ipCountry: find(["ip_country", "ipcountry", "ip_geo_country", "ipgeocountry", "geo_ip_country"], ["issuer", "billing", "bin"]),
    ipAddress: find(["ip", "ip_address", "ipaddress", "client_ip", "clientip", "remote_ip", "remoteip"]),
    deviceId: find(["device", "device_id", "deviceid", "fingerprint", "device_fingerprint", "browser_fingerprint", "session_device"])
  };
}

function computeBinStats(transactions, fieldMap) {
  const withBin = transactions.filter(t => t.cardBin).length;
  const total = transactions.length;
  return {
    columnDetected: Boolean(fieldMap.cardBin),
    columnName: fieldMap.cardBin || null,
    parseRatePercent: total ? parseFloat((withBin / total * 100).toFixed(1)) : 0,
    parsedCount: withBin,
    totalCount: total
  };
}

module.exports = {
  normalizeCardBin,
  isValidBinColumn,
  detectFieldMap,
  computeBinStats,
  normalizeKey
};
