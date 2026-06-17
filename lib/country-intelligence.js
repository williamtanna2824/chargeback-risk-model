/**
 * Country Intelligence layer.
 *
 * Combines, per transaction:
 *   1. Region baseline risk          (always available)
 *   2. Dynamic country risk          (from internal chargeback outcomes, sample-gated)
 *   3. Country + payment-method risk  (only when the pair has enough volume)
 *   4. Country fraud-type patterns    (where fraud-type signals exist)
 *   5. Confidence scoring             (based on country sample size)
 *   6. A plain-language explanation   (for every score)
 *
 * Scoring rule (per spec):
 *   finalCountryRiskPoints = max(regionRiskPoints,
 *                                adjustedDynamicCountryRiskPoints,
 *                                countryMethodRiskPoints)
 *   finalCountryRiskPoints = min(finalCountryRiskPoints, maxRiskPoints)
 */

const T = require("./config/risk-thresholds");
const { resolveRegion } = require("./regions");

const CI = T.countryIntelligence;

function pct(n, d) {
  return d > 0 ? parseFloat(((n / d) * 100).toFixed(2)) : 0;
}

function methodKeyOf(method) {
  return String(method || "Unknown").trim().toLowerCase() || "unknown";
}

// Chargeback-rate (percent) → risk points using configured bands.
function chargebackRateToPoints(ratePercent) {
  const r = Number(ratePercent) || 0;
  for (const band of CI.chargebackRateBands) {
    const aboveMin = band.min === undefined || r >= band.min;
    const belowMax = band.maxExclusive === undefined || r < band.maxExclusive;
    if (aboveMin && belowMax) return band.points;
  }
  return 0;
}

function resolveConfidence(count) {
  const c = Number(count) || 0;
  const b = CI.confidenceBands;
  if (c >= b.VERY_HIGH.min) return "VERY_HIGH";
  if (c >= b.HIGH.min) return "HIGH";
  if (c >= b.MEDIUM.min) return "MEDIUM";
  return "LOW";
}

// Apply sample-size gating/weighting to the raw dynamic points.
function adjustDynamicPoints(rawPoints, count) {
  const d = CI.dynamic;
  if (count < d.minTransactions) return 0;            // below floor → region baseline
  if (count < d.fullWeightTransactions) {              // partial trust
    return Math.round(rawPoints * d.partialWeight);
  }
  return rawPoints;                                    // full dynamic weight
}

// Map a transaction to one of the tracked fraud types where a signal exists.
// Prefers an explicit fraud_type field; otherwise derives from reason category.
const REASON_CATEGORY_TO_FRAUD_TYPE = {
  FRIENDLY_FRAUD: "first_party_misuse",
  REFUND_OR_CANCELLATION: "refund_policy_abuse",
  UNAUTHORIZED_OR_FRAUD: "identity_theft",
  ITEM_NOT_RECEIVED: "first_party_misuse",
  PRODUCT_OR_SERVICE_ISSUE: "first_party_misuse"
};

const FRAUD_TYPE_SET = new Set(CI.fraudTypes);

function normalizeFraudType(value) {
  const raw = String(value || "").trim().toLowerCase().replace(/[\s.\-]+/g, "_");
  if (!raw) return null;
  if (FRAUD_TYPE_SET.has(raw)) return raw;
  // a few common aliases
  const aliases = {
    chargeback_abuse: "first_party_misuse",
    friendly_fraud: "first_party_misuse",
    refund_abuse: "refund_policy_abuse",
    ato: "account_takeover",
    rtp_fraud: "real_time_payment_fraud",
    bin_attack: "card_testing",
    card_testing_attack: "card_testing"
  };
  return aliases[raw] || null;
}

function fraudTypeOf(t) {
  const explicit = normalizeFraudType(t.fraudType);
  if (explicit) return explicit;
  const cat = t.chargebackReasonCategory;
  if (cat && REASON_CATEGORY_TO_FRAUD_TYPE[cat]) return REASON_CATEGORY_TO_FRAUD_TYPE[cat];
  return null;
}

/**
 * Build the country intelligence index from the full transaction set.
 * Returns an object exposing `forTransaction(t)`.
 */
function buildCountryIntelligence(transactions) {
  const byKey = new Map();

  const keyFor = (region) => region.isoCode || region.country || "Unknown";

  transactions.forEach(t => {
    const region = resolveRegion(t.country);
    const key = keyFor(region);
    if (!byKey.has(key)) {
      byKey.set(key, {
        key,
        country: region.country || t.country || "Unknown",
        isoCode: region.isoCode || null,
        region: region.region,
        count: 0,
        chargebackCount: 0,
        methods: new Map(),
        fraudTypeCounts: {},
        fraudTypeSignalCount: 0
      });
    }
    const c = byKey.get(key);
    c.count++;
    const isCb = Boolean(t.chargeback);
    if (isCb) c.chargebackCount++;

    const mKey = methodKeyOf(t.method);
    if (!c.methods.has(mKey)) {
      c.methods.set(mKey, { method: String(t.method || "Unknown").trim() || "Unknown", count: 0, chargebackCount: 0 });
    }
    const m = c.methods.get(mKey);
    m.count++;
    if (isCb) m.chargebackCount++;

    const ft = fraudTypeOf(t);
    if (ft) {
      c.fraudTypeCounts[ft] = (c.fraudTypeCounts[ft] || 0) + 1;
      c.fraudTypeSignalCount++;
    }
  });

  // Precompute per-country derived metrics.
  for (const c of byKey.values()) {
    c.chargebackRate = pct(c.chargebackCount, c.count);
    c.regionRiskPoints = CI.regionRiskPoints[c.region] ?? CI.regionRiskPoints.UNKNOWN;
    c.dynamicRawPoints = chargebackRateToPoints(c.chargebackRate);
    c.adjustedDynamicPoints = adjustDynamicPoints(c.dynamicRawPoints, c.count);
    c.confidence = resolveConfidence(c.count);
    c.dominantFraudTypes = Object.entries(c.fraudTypeCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, CI.dominantFraudTypeLimit)
      .map(([type, count]) => ({ type, count, ratePercent: pct(count, c.count) }));
  }

  function forTransaction(t) {
    const region = resolveRegion(t.country);
    const key = keyFor(region);
    const c = byKey.get(key);
    const mKey = methodKeyOf(t.method);

    const regionRiskPoints = c ? c.regionRiskPoints : (CI.regionRiskPoints[region.region] ?? CI.regionRiskPoints.UNKNOWN);
    const countryTransactionCount = c ? c.count : 0;
    const countryChargebackCount = c ? c.chargebackCount : 0;
    const countryChargebackRate = c ? c.chargebackRate : 0;
    const dynamicRawPoints = c ? c.dynamicRawPoints : 0;
    const adjustedDynamicCountryRiskPoints = c ? c.adjustedDynamicPoints : 0;
    const confidence = c ? c.confidence : "LOW";
    const dominantFraudTypes = c ? c.dominantFraudTypes : [];

    // Country + payment-method risk (only with enough volume for the pair).
    const m = c ? c.methods.get(mKey) : null;
    const countryMethodTransactionCount = m ? m.count : 0;
    const countryMethodChargebackRate = m ? pct(m.chargebackCount, m.count) : 0;
    let countryMethodRiskPoints = 0;
    if (m && m.count >= CI.countryMethodMinTransactions) {
      countryMethodRiskPoints = chargebackRateToPoints(countryMethodChargebackRate);
    }

    const finalCountryRiskPoints = Math.min(
      CI.maxRiskPoints,
      Math.max(regionRiskPoints, adjustedDynamicCountryRiskPoints, countryMethodRiskPoints)
    );

    const explanation = buildExplanation({
      country: region.country || t.country || "Unknown",
      region: region.region,
      regionRiskPoints,
      countryTransactionCount,
      countryChargebackRate,
      adjustedDynamicCountryRiskPoints,
      countryMethodTransactionCount,
      countryMethodChargebackRate,
      countryMethodRiskPoints,
      confidence,
      dominantFraudTypes,
      finalCountryRiskPoints,
      method: m ? m.method : String(t.method || "Unknown").trim()
    });

    return {
      country: region.country || t.country || "Unknown",
      isoCode: region.isoCode || null,
      region: region.region,
      regionRiskPoints,
      countryTransactionCount,
      countryChargebackCount,
      countryChargebackRate,
      dynamicCountryRiskPoints: dynamicRawPoints,
      adjustedDynamicCountryRiskPoints,
      countryMethodTransactionCount,
      countryMethodChargebackRate,
      countryMethodRiskPoints,
      dominantFraudTypes,
      confidence,
      finalCountryRiskPoints,
      explanation
    };
  }

  return { byKey, forTransaction };
}

function buildExplanation(d) {
  const parts = [];
  const winner = pickDominantComponent(d);
  parts.push(
    `${d.country} (${d.region}) final country risk = ${d.finalCountryRiskPoints} pts, driven by ${winner}.`
  );

  if (d.countryTransactionCount < CI.dynamic.minTransactions) {
    parts.push(
      `Only ${d.countryTransactionCount} transactions observed (< ${CI.dynamic.minTransactions}), ` +
      `so the ${d.region} region baseline of ${d.regionRiskPoints} pts is used instead of a dynamic country rate.`
    );
  } else {
    const weightNote = d.countryTransactionCount < CI.dynamic.fullWeightTransactions
      ? ` (${Math.round(CI.dynamic.partialWeight * 100)}% weight applied for a ${d.countryTransactionCount}-transaction sample)`
      : ` (full weight, ${d.countryTransactionCount}-transaction sample)`;
    parts.push(
      `Internal chargeback rate ${d.countryChargebackRate}% → ${d.adjustedDynamicCountryRiskPoints} dynamic pts${weightNote}.`
    );
  }

  if (d.countryMethodRiskPoints > 0) {
    parts.push(
      `${d.method} in this country shows a ${d.countryMethodChargebackRate}% chargeback rate across ` +
      `${d.countryMethodTransactionCount} transactions → ${d.countryMethodRiskPoints} method pts.`
    );
  } else if (d.countryMethodTransactionCount > 0) {
    parts.push(
      `${d.method} pair has ${d.countryMethodTransactionCount} transactions (< ${CI.countryMethodMinTransactions}), ` +
      `so country-method risk is not applied.`
    );
  }

  if (d.dominantFraudTypes && d.dominantFraudTypes.length) {
    parts.push(
      `Dominant fraud patterns: ${d.dominantFraudTypes.map(f => `${f.type} (${f.ratePercent}%)`).join(", ")}.`
    );
  }

  parts.push(`Confidence: ${d.confidence}.`);
  return parts.join(" ");
}

function pickDominantComponent(d) {
  const region = d.regionRiskPoints;
  const dyn = d.adjustedDynamicCountryRiskPoints;
  const method = d.countryMethodRiskPoints;
  const max = Math.max(region, dyn, method);
  if (max === method && method > 0) return "country + payment-method risk";
  if (max === dyn && dyn > 0) return "dynamic country chargeback history";
  return "region baseline";
}

/**
 * Aggregate the per-transaction country risk into a dashboard-ready report.
 * Runs after scoring so it can add false-positive rate and high-risk counts.
 */
function buildCountryRiskIntelligenceReport(scoredTransactions) {
  const map = new Map();

  scoredTransactions.forEach(t => {
    const cr = t.countryRisk;
    if (!cr) return;
    const key = cr.isoCode || cr.country || "Unknown";
    if (!map.has(key)) {
      map.set(key, {
        country: cr.country,
        isoCode: cr.isoCode,
        region: cr.region,
        regionRiskPoints: cr.regionRiskPoints,
        transactionCount: cr.countryTransactionCount,
        chargebackCount: cr.countryChargebackCount,
        chargebackRate: cr.countryChargebackRate,
        dynamicCountryRiskPoints: cr.dynamicCountryRiskPoints,
        adjustedDynamicCountryRiskPoints: cr.adjustedDynamicCountryRiskPoints,
        finalCountryRiskPoints: cr.finalCountryRiskPoints,
        confidence: cr.confidence,
        dominantFraudTypes: cr.dominantFraudTypes,
        explanation: cr.explanation,
        methods: new Map(),
        highRiskCount: 0,
        cleanCount: 0,
        falsePositiveCount: 0
      });
    }
    const row = map.get(key);
    const isHighRisk = t.riskLevel === "HIGH" || t.riskLevel === "CRITICAL";
    if (isHighRisk) row.highRiskCount++;
    if (!t.chargeback) {
      row.cleanCount++;
      if (isHighRisk) row.falsePositiveCount++;
    }

    // Per-method roll-up (with FP rate where labels exist).
    const mKey = methodKeyOf(t.method);
    if (!row.methods.has(mKey)) {
      row.methods.set(mKey, { method: String(t.method || "Unknown").trim(), count: 0, chargebackCount: 0, cleanCount: 0, falsePositiveCount: 0 });
    }
    const m = row.methods.get(mKey);
    m.count++;
    if (t.chargeback) m.chargebackCount++;
    else {
      m.cleanCount++;
      if (isHighRisk) m.falsePositiveCount++;
    }
  });

  return Array.from(map.values())
    .map(row => {
      const methods = Array.from(row.methods.values())
        .map(m => ({
          method: m.method,
          transactionCount: m.count,
          chargebackRatePercent: pct(m.chargebackCount, m.count),
          falsePositiveRatePercent: m.cleanCount > 0 ? pct(m.falsePositiveCount, m.cleanCount) : null,
          riskPoints: m.count >= CI.countryMethodMinTransactions
            ? chargebackRateToPoints(pct(m.chargebackCount, m.count))
            : 0,
          applied: m.count >= CI.countryMethodMinTransactions
        }))
        .sort((a, b) => b.riskPoints - a.riskPoints || b.transactionCount - a.transactionCount);
      const dominantMethod = methods.find(m => m.applied) || methods[0] || null;
      return {
        country: row.country,
        isoCode: row.isoCode,
        region: row.region,
        regionRiskPoints: row.regionRiskPoints,
        transactionCount: row.transactionCount,
        chargebackCount: row.chargebackCount,
        chargebackRatePercent: row.chargebackRate,
        dynamicCountryRiskPoints: row.dynamicCountryRiskPoints,
        adjustedDynamicCountryRiskPoints: row.adjustedDynamicCountryRiskPoints,
        finalCountryRiskPoints: row.finalCountryRiskPoints,
        confidence: row.confidence,
        highRiskCount: row.highRiskCount,
        falsePositiveRatePercent: row.cleanCount > 0 ? pct(row.falsePositiveCount, row.cleanCount) : null,
        dominantPaymentMethodRisk: dominantMethod,
        dominantFraudTypes: row.dominantFraudTypes,
        methods,
        explanation: row.explanation
      };
    })
    .sort((a, b) => b.finalCountryRiskPoints - a.finalCountryRiskPoints || b.transactionCount - a.transactionCount);
}

module.exports = {
  buildCountryIntelligence,
  buildCountryRiskIntelligenceReport,
  chargebackRateToPoints,
  resolveConfidence,
  fraudTypeOf,
  dataProvenanceNote: CI.dataProvenanceNote
};
