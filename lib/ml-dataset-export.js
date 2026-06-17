const { getCountryRisk } = require("./country-risk");
const { methodRisk } = require("./config/risk-thresholds");

const MS_PER_DAY = 86400000;
const MS_24H = 86400000;
const MS_7D = 7 * MS_PER_DAY;
const MS_30D = 30 * MS_PER_DAY;

const ML_COLUMNS = [
  "transaction_id",
  "amount",
  "country",
  "country_risk_score",
  "payment_method",
  "payment_method_risk_score",
  "merchant_id_or_name",
  "merchant_chargeback_rate_30d",
  "merchant_transaction_count_24h",
  "merchant_transaction_count_7d",
  "is_duplicate",
  "is_round_number",
  "amount_z_score",
  "is_amount_outlier",
  "has_future_timestamp",
  "is_missing_country",
  "bin_country_mismatch",
  "ip_country_mismatch",
  "shared_device_count",
  "prior_chargebacks_same_device",
  "rule_based_risk_score",
  "rule_based_risk_level",
  "chargeback_label"
];

function escapeCsv(value) {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function flagOn(t, name) {
  return (t.integrityFlags || []).includes(name) ? 1 : 0;
}

function flagPrefixOn(t, prefix) {
  return (t.integrityFlags || []).some(f => f.startsWith(prefix)) ? 1 : 0;
}

function sharedFlagOn(t) {
  return (t.integrityFlags || []).some(f => /^SHARED_/.test(f)) ? 1 : 0;
}

function paymentMethodRiskScore(t) {
  if (t.scoreBreakdown?.paymentMethodRisk != null) {
    return t.scoreBreakdown.paymentMethodRisk;
  }
  if (t.riskBreakdown?.paymentMethod != null) {
    return t.riskBreakdown.paymentMethod;
  }
  const mr = methodRisk;
  const method = String(t.method || "Unknown");
  const methodKey = Object.keys(mr).find(m =>
    typeof m === "string" && m !== "defaultMultiplier" && m !== "scoreScale" &&
    method.toLowerCase().includes(m.toLowerCase())
  ) || "Unknown";
  return Math.round((mr[methodKey] || mr.defaultMultiplier) * mr.scoreScale);
}

function countryRiskScore(t) {
  if (t.scoreBreakdown?.countryRisk != null) {
    return t.scoreBreakdown.countryRisk;
  }
  if (t.riskBreakdown?.baseCountry != null) {
    return t.riskBreakdown.baseCountry;
  }
  if (t.riskBreakdown?.countryRisk?.riskPoints != null) {
    return t.riskBreakdown.countryRisk.riskPoints;
  }
  return getCountryRisk(t.country).riskPoints;
}

function resolveChargebackLabel(t, fieldMap = {}) {
  if (t.groundTruthActual === 0 || t.groundTruthActual === 1) {
    return t.groundTruthActual;
  }
  if (t.actualOutcome === 0 || t.actualOutcome === 1) {
    return t.actualOutcome;
  }
  if (t.chargebackLabelSource === "chargeback_flag") {
    return t.chargeback ? 1 : 0;
  }
  if (t.chargeback === true) return 1;
  if (t.chargeback === false) return 0;
  if (fieldMap.chargeback || fieldMap.disputeOutcome) {
    if (t.chargeback == null) return null;
    return t.chargeback ? 1 : 0;
  }
  return null;
}

function merchantKey(t) {
  return t.merchantId || t.merchant || "Unknown";
}

function buildMerchantBaselineIndex(analytics) {
  const map = new Map();
  (analytics?.merchantBaselineReport?.merchants || []).forEach(m => {
    map.set(m.merchant, m);
    if (m.merchantId) map.set(m.merchantId, m);
  });
  return map;
}

function buildMerchantTimeIndexes(transactions) {
  const byMerchant = new Map();
  transactions.forEach(t => {
    const key = merchantKey(t);
    if (!byMerchant.has(key)) byMerchant.set(key, []);
    byMerchant.get(key).push(t);
  });
  byMerchant.forEach(list => list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)));
  return byMerchant;
}

function countInWindow(txns, anchorTs, windowMs) {
  if (!Number.isFinite(anchorTs)) return null;
  const start = anchorTs - windowMs;
  return txns.filter(x => {
    const ts = x.timestamp;
    return Number.isFinite(ts) && ts >= start && ts <= anchorTs;
  }).length;
}

function merchantChargebackRate30d(t, txns, baselineEntry) {
  const anchor = t.timestamp;
  if (Number.isFinite(anchor)) {
    const windowTxns = txns.filter(x => {
      const ts = x.timestamp;
      return Number.isFinite(ts) && ts >= anchor - MS_30D && ts <= anchor;
    });
    if (windowTxns.length >= 3) {
      const cbs = windowTxns.filter(x => x.chargeback === true).length;
      return parseFloat((cbs / windowTxns.length * 100).toFixed(4));
    }
  }
  if (baselineEntry && !baselineEntry.insufficientSample && baselineEntry.chargebackRate != null) {
    return baselineEntry.chargebackRate;
  }
  return null;
}

function buildIdentityClusterMaps(transactions) {
  const fields = ["deviceId", "ipAddress", "customerId", "email"];
  const sharedCountById = new Map();
  const priorChargebacksById = new Map();

  fields.forEach(field => {
    const groups = new Map();
    transactions.forEach(t => {
      const value = t[field];
      if (!value) return;
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(t);
    });

    groups.forEach(members => {
      const chargebackMembers = members.filter(m => m.chargeback === true);
      members.forEach(t => {
        const id = t.id || t.transactionId;
        if (!id) return;
        const prev = sharedCountById.get(id) || 0;
        sharedCountById.set(id, Math.max(prev, members.length));
        const prior = chargebackMembers.filter(c => c.id !== id).length;
        const prevCb = priorChargebacksById.get(id) || 0;
        priorChargebacksById.set(id, Math.max(prevCb, prior));
      });
    });
  });

  return { sharedCountById, priorChargebacksById };
}

function buildMlDatasetRows(transactions, analytics = {}, options = {}) {
  const fieldMap = options.fieldMap || analytics?.fieldMap || {};
  const baselineIndex = buildMerchantBaselineIndex(analytics);
  const merchantTxns = buildMerchantTimeIndexes(transactions);
  const { sharedCountById, priorChargebacksById } = buildIdentityClusterMaps(transactions);

  return (transactions || []).map(t => {
    const txnId = t.transactionId || t.id;
    const mKey = merchantKey(t);
    const merchantTxnsList = merchantTxns.get(mKey) || [];
    const baseline = baselineIndex.get(t.merchant) || baselineIndex.get(t.merchantId) || null;

    let count24h = t.velocity24h;
    if (count24h == null || !Number.isFinite(count24h)) {
      const computed = countInWindow(merchantTxnsList, t.timestamp, MS_24H);
      count24h = computed != null ? computed : 0;
    }

    let count7d = countInWindow(merchantTxnsList, t.timestamp, MS_7D);
    if (count7d == null) count7d = 0;

    const sharedFromReport = (analytics?.optionalSignalsReport?.sharedIdentifiers || [])
      .filter(s => (s.transactionIds || []).includes(txnId))
      .reduce((max, s) => Math.max(max, s.transactionCount || 0), 0);

    const sharedDeviceCount = Math.max(
      sharedCountById.get(txnId) || 0,
      sharedFromReport,
      sharedFlagOn(t) ? 1 : 0
    );

    const priorChargebacks = priorChargebacksById.get(txnId) ?? 0;

    return {
      transaction_id: txnId,
      amount: t.amount,
      country: t.country,
      country_risk_score: countryRiskScore(t),
      payment_method: t.method,
      payment_method_risk_score: paymentMethodRiskScore(t),
      merchant_id_or_name: t.merchantId || t.merchant || "",
      merchant_chargeback_rate_30d: merchantChargebackRate30d(t, merchantTxnsList, baseline),
      merchant_transaction_count_24h: count24h,
      merchant_transaction_count_7d: count7d,
      is_duplicate: flagOn(t, "POTENTIAL_DUPLICATE"),
      is_round_number: flagOn(t, "ROUND_NUMBER_BIAS"),
      amount_z_score: t._zScore ?? t.zScore ?? null,
      is_amount_outlier: flagPrefixOn(t, "AMOUNT_OUTLIER"),
      has_future_timestamp: flagOn(t, "FUTURE_TIMESTAMP"),
      is_missing_country: flagOn(t, "MISSING_COUNTRY"),
      bin_country_mismatch: flagOn(t, "BIN_COUNTRY_MISMATCH"),
      ip_country_mismatch: flagOn(t, "IP_BILLING_COUNTRY_MISMATCH"),
      shared_device_count: sharedDeviceCount,
      prior_chargebacks_same_device: priorChargebacks,
      rule_based_risk_score: t.finalRiskScore ?? t.riskScore ?? t.heuristicRiskScore ?? null,
      rule_based_risk_level: t.riskLevel ?? "",
      chargeback_label: resolveChargebackLabel(t, fieldMap)
    };
  });
}

function mlDatasetToCsv(rows) {
  const lines = [ML_COLUMNS.join(",")];
  (rows || []).forEach(row => {
    lines.push(ML_COLUMNS.map(col => escapeCsv(row[col])).join(","));
  });
  return lines.join("\n");
}

function getMlDataDictionary() {
  return [
    {
      name: "transaction_id",
      type: "string",
      description: "Unique transaction identifier from source data or generated ID.",
      null_policy: "required",
      example: "TXN-0001"
    },
    {
      name: "amount",
      type: "float",
      description: "Transaction amount in source currency units.",
      null_policy: "required",
      example: 1250.5
    },
    {
      name: "country",
      type: "string",
      description: "Normalized billing or transaction country name.",
      null_policy: "empty_string_if_unknown",
      example: "United States"
    },
    {
      name: "country_risk_score",
      type: "integer",
      description: "Registry-based country risk points used in rule scoring.",
      null_policy: "0_if_unknown_country",
      example: 30
    },
    {
      name: "payment_method",
      type: "string",
      description: "Payment method label (card, ACH, wire, etc.).",
      null_policy: "required",
      example: "Visa"
    },
    {
      name: "payment_method_risk_score",
      type: "integer",
      description: "Scaled payment-method risk points from METHOD_RISK configuration.",
      null_policy: "computed_default",
      example: 18
    },
    {
      name: "merchant_id_or_name",
      type: "string",
      description: "Merchant identifier when present, otherwise merchant display name.",
      null_policy: "required",
      example: "MERCH-6643"
    },
    {
      name: "merchant_chargeback_rate_30d",
      type: "float",
      description: "Merchant chargeback rate (percent) over trailing 30 days when timestamps allow; else baseline report rate.",
      null_policy: "empty_if_unavailable",
      example: 4.25
    },
    {
      name: "merchant_transaction_count_24h",
      type: "integer",
      description: "Transactions for merchant in 24h window ending at txn time, or velocity_24h column value.",
      null_policy: "0_when_unknown",
      example: 12
    },
    {
      name: "merchant_transaction_count_7d",
      type: "integer",
      description: "Transactions for merchant in 7-day window ending at txn time.",
      null_policy: "0_when_unknown",
      example: 45
    },
    {
      name: "is_duplicate",
      type: "binary",
      description: "1 if POTENTIAL_DUPLICATE integrity flag fired.",
      null_policy: "0_or_1",
      example: 0
    },
    {
      name: "is_round_number",
      type: "binary",
      description: "1 if ROUND_NUMBER_BIAS integrity flag fired.",
      null_policy: "0_or_1",
      example: 1
    },
    {
      name: "amount_z_score",
      type: "float",
      description: "Merchant-level amount z-score when statistical detection ran.",
      null_policy: "empty_if_unavailable",
      example: 2.41
    },
    {
      name: "is_amount_outlier",
      type: "binary",
      description: "1 if AMOUNT_OUTLIER integrity flag fired.",
      null_policy: "0_or_1",
      example: 0
    },
    {
      name: "has_future_timestamp",
      type: "binary",
      description: "1 if transaction date is in the future relative to processing time.",
      null_policy: "0_or_1",
      example: 0
    },
    {
      name: "is_missing_country",
      type: "binary",
      description: "1 if billing country was missing or unknown.",
      null_policy: "0_or_1",
      example: 0
    },
    {
      name: "bin_country_mismatch",
      type: "binary",
      description: "1 if card issuer country differs from billing country.",
      null_policy: "0_or_1",
      example: 0
    },
    {
      name: "ip_country_mismatch",
      type: "binary",
      description: "1 if IP geolocation country differs from billing country.",
      null_policy: "0_or_1",
      example: 1
    },
    {
      name: "shared_device_count",
      type: "integer",
      description: "Count of transactions sharing device/IP/customer/email cluster with this txn.",
      null_policy: "0_when_unknown",
      example: 3
    },
    {
      name: "prior_chargebacks_same_device",
      type: "integer",
      description: "Count of other chargebacks in the same identity cluster (device/IP/customer/email).",
      null_policy: "0_when_unknown",
      example: 1
    },
    {
      name: "rule_based_risk_score",
      type: "integer",
      description: "Final heuristic risk score from rule engine (sum of score breakdown).",
      null_policy: "empty_if_unscored",
      example: 72
    },
    {
      name: "rule_based_risk_level",
      type: "string",
      description: "Risk band label: LOW, MEDIUM, HIGH, CRITICAL.",
      null_policy: "empty_if_unscored",
      example: "HIGH"
    },
    {
      name: "chargeback_label",
      type: "binary",
      description: "Supervised label: 1 chargeback, 0 clean, empty when outcome unknown.",
      null_policy: "empty_if_unknown",
      example: 0
    }
  ];
}

function reportToMlRows(report) {
  const transactions = report?.transactions || [];
  const analytics = {
    merchantBaselineReport: report?.merchantBaselineReport,
    merchantVelocityReport: report?.merchantVelocityReport,
    timeSeriesReport: report?.timeSeriesReport,
    optionalSignalsReport: report?.optionalSignalsReport,
    fieldMap: report?.meta?.fieldMap
  };
  return buildMlDatasetRows(transactions, analytics, { fieldMap: report?.meta?.fieldMap });
}

module.exports = {
  ML_COLUMNS,
  buildMlDatasetRows,
  mlDatasetToCsv,
  getMlDataDictionary,
  reportToMlRows
};
