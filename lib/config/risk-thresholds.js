/**
 * Coinflow Risk Intelligence — centralized threshold configuration.
 * Single source of truth for scoring bands, integrity rules, and network monitoring.
 */

// ── 1. Final transaction risk score bands ─────────────────────
// MVP baseline thresholds pending historical validation.
const finalRiskScoreBands = {
  LOW:      { min: 0,  max: 34 },
  MEDIUM:   { min: 35, max: 64 },
  HIGH:     { min: 65, max: 84 },
  CRITICAL: { min: 85, max: 100 }
};

// ── 2. Amount thresholds (USD-style) ─────────────────────────
// MVP baseline thresholds pending historical validation.
const amountTiersUsd = {
  LOW:      { maxExclusive: 1000 },
  MEDIUM:   { min: 1000, max: 4999 },
  HIGH:     { min: 5000, max: 9999 },
  CRITICAL: { min: 10000 }
};

// ── 3. Merchant chargeback rate bands (percent) ───────────────
// MVP baseline thresholds pending historical validation.
const merchantChargebackRateBands = {
  LOW:    { maxExclusive: 5 },
  MEDIUM: { min: 5, maxExclusive: 20 },
  HIGH:   { min: 20 }
};

// ── 4. Velocity (24h transaction count) ───────────────────────
// MVP baseline thresholds pending historical validation.
const velocity24hTiers = {
  LOW:    { maxExclusive: 3 },
  MEDIUM: { min: 3, max: 8 },
  HIGH:   { min: 9 }
};

// ── 5. Network scheme monitoring thresholds (percent) ───────
// MVP baseline thresholds pending historical validation.
const networkSchemeMonitoring = {
  visa: {
    monitoringPercent: 0.9,
    excessivePercent: 1.8
  },
  mastercard: {
    monitoringPercent: 1.5,
    excessivePercent: 3.0
  },
  amex: {
    monitoringPercent: 1.0,
    excessivePercent: 2.0
  }
};

// ── 6. Integrity flag score weights (heuristic scoring) ───────
// MVP baseline thresholds pending historical validation.
const integrityFlagScoreWeights = {
  POTENTIAL_DUPLICATE: 20,
  VELOCITY_VIOLATION: 15,
  AMOUNT_OUTLIER: 10,
  ROUND_NUMBER_BIAS: 8,
  FUTURE_TIMESTAMP: 12,
  MISSING_COUNTRY: 10,
  CURRENCY_MISMATCH: 5,
  MERCHANT_VELOCITY_BURST: 12,
  MERCHANT_VELOCITY_HIGH_24H: 14,
  MERCHANT_VELOCITY_CLUSTER: 10,
  MERCHANT_VELOCITY_ANOMALY: 8,
  BIN_COUNTRY_MISMATCH: 15,
  IP_BILLING_COUNTRY_MISMATCH: 18,
  SHARED_IDENTIFIER_ACROSS_MERCHANTS: 20,
  REASON_UNAUTHORIZED_OR_FRAUD: 12,
  REASON_ITEM_NOT_RECEIVED: 8,
  REASON_CODE_NETWORK_MISMATCH: 10,
  REASON_CODE_MISSING: 6,
  DISPUTE_LOST_NO_REFUND: 10,
  DISPUTE_LOST_WITH_REFUND: 12,
  DISPUTE_WON_WITH_REFUND: 8,
  DISPUTE_WON_MARKED_CHARGEBACK: 8,
  DISPUTE_WINDOW_EXCEEDED: 12,
  DISPUTE_WINDOW_NEAR_LIMIT: 6,
  SETTLEMENT_LAG_EXTREME: 8,
  SETTLEMENT_LAG_NEGATIVE: 12,
  SETTLEMENT_LAG_INCONSISTENT: 6,
  MERCHANT_CHARGEBACK_RATE_HIGH: 15,
  MERCHANT_CHARGEBACK_RATE_MEDIUM: 8,
  MERCHANT_AMOUNT_SPIKE: 12,
  MERCHANT_NEW_HIGH_VALUE_TXN: 10,
  MERCHANT_CHARGEBACK_RATE_SPIKE: 15,
  COUNTRY_CHARGEBACK_RATE_SPIKE: 10,
  CHARGEBACK_HISTORY: 20
};

// ── Country risk tiers (observed chargeback corridors) ──────
// MVP baseline thresholds pending historical validation.
const countryRisk = {
  scorePoints: { HIGH: 30, MEDIUM: 15, LOW: 0, UNKNOWN: 10 },
  HIGH: [
    "Nigeria", "Ghana", "Côte d'Ivoire", "Ivory Coast", "Benin",
    "Romania", "Bulgaria", "Belarus", "Ukraine",
    "North Korea", "Iran", "Syria", "Cuba", "Myanmar",
    "Indonesia", "Malaysia", "Vietnam",
    "Venezuela", "Bolivia"
  ],
  MEDIUM: [
    "Russia", "Kazakhstan", "Moldova", "Serbia",
    "Brazil", "Mexico", "Colombia", "Peru", "Argentina",
    "India", "Pakistan", "Bangladesh", "Sri Lanka",
    "China", "Philippines", "Thailand", "Cambodia",
    "Egypt", "Morocco", "Turkey", "Lebanon"
  ],
  LOW: [
    "United States", "Canada", "Australia", "New Zealand",
    "United Kingdom", "Germany", "France", "Netherlands", "Switzerland",
    "Sweden", "Norway", "Denmark", "Finland", "Belgium", "Austria",
    "Ireland", "Luxembourg", "Portugal", "Spain", "Italy",
    "Japan", "South Korea", "Singapore", "Hong Kong", "Taiwan",
    "Israel", "United Arab Emirates", "Qatar", "Saudi Arabia",
    "Chile", "Uruguay", "Costa Rica"
  ]
};

// ── Country Intelligence layer (global, 125+ countries) ───────
// Region baselines + dynamic country/method risk learned from internal
// chargeback outcomes. Regional and fraud-type benchmarks are supported by the
// 2023–2025 Global eCommerce Payments & Fraud Reports; country-level rates
// become reliable as Coinflow accumulates internal labeled outcomes.
const countryIntelligence = {
  // Region baseline risk points (applied when dynamic data is insufficient).
  regionRiskPoints: {
    EUROPE: 6,
    NORTH_AMERICA: 8,
    APAC: 10,
    LATAM: 12,
    MIDDLE_EAST: 12,
    AFRICA: 14,
    UNKNOWN: 15
  },
  // Dynamic country chargeback-rate → risk points (rate is a percent, 0–100).
  chargebackRateBands: [
    { maxExclusive: 1, points: 5 },
    { min: 1, maxExclusive: 3, points: 10 },
    { min: 3, maxExclusive: 6, points: 18 },
    { min: 6, maxExclusive: 10, points: 25 },
    { min: 10, points: 35 }
  ],
  // Sample-size gating for dynamic country risk.
  dynamic: {
    minTransactions: 50,        // below this → use region baseline only
    fullWeightTransactions: 250, // at/above this → full dynamic weight
    partialWeight: 0.5          // 50–249 transactions → 50% weight
  },
  // Country + payment-method risk requires its own minimum sample.
  countryMethodMinTransactions: 100,
  // Confidence bands keyed on country transaction count.
  confidenceBands: {
    LOW: { maxExclusive: 50 },
    MEDIUM: { min: 50, maxExclusive: 250 },
    HIGH: { min: 250, maxExclusive: 1000 },
    VERY_HIGH: { min: 1000 }
  },
  // Final country risk points are capped here regardless of component.
  maxRiskPoints: 35,
  // Fraud-type taxonomy tracked per country where signals exist.
  fraudTypes: [
    "refund_policy_abuse",
    "real_time_payment_fraud",
    "phishing",
    "first_party_misuse",
    "card_testing",
    "account_takeover",
    "identity_theft",
    "triangulation"
  ],
  // How many fraud types to surface as "dominant".
  dominantFraudTypeLimit: 3,
  dataProvenanceNote:
    "Region and fraud-type benchmarks are informed by the 2023–2025 Global eCommerce " +
    "Payments & Fraud Reports. Complete country-by-country fraud rates are not provided by " +
    "those reports; country-level risk becomes more reliable as Coinflow collects internal " +
    "labeled outcomes across countries."
};

// ── Payment method risk multipliers ───────────────────────────
// MVP baseline thresholds pending historical validation.
const methodRisk = {
  "Credit Card": 0.35,
  "Debit Card": 0.15,
  ACH: 0.05,
  Wire: 0.10,
  Crypto: 0.30,
  Stablecoin: 0.20,
  "Bank Transfer": 0.08,
  PayPal: 0.18,
  Unknown: 0.40,
  defaultMultiplier: 0.40,
  scoreScale: 50
};

// ── Amount tier → heuristic score points ──────────────────────
// MVP baseline thresholds pending historical validation.
const amountScoring = {
  CRITICAL: { scorePoints: 35 },
  HIGH: { scorePoints: 25 },
  MEDIUM: { scorePoints: 10 },
  LOW: { scorePoints: 0 }
};

// ── Statistical / integrity detection ─────────────────────────
// MVP baseline thresholds pending historical validation.
const statisticalDetection = {
  zScoreThreshold: 2.5,
  // Robust outlier detection: modified z-score uses median + MAD (median absolute
  // deviation) so a single mega-outlier cannot inflate the spread and mask genuine
  // outliers. Standard cutoff for the modified z-score is 3.5. A minimum sample size
  // avoids spurious "statistical" outliers on tiny datasets.
  robustZScoreThreshold: 3.5,
  madScaleConstant: 1.4826,
  zScoreMinSampleSize: 5,
  zScoreAmplifierPointsPerUnit: 5,
  zScoreAmplifierMaxPoints: 15,
  roundNumberAmounts: [500, 1000, 2000, 2500, 5000, 7500, 10000, 15000, 20000],
  roundNumberMinAmount: 500,
  futureTimestampGraceMs: 86400000
};

// ── Velocity & clustering (engine + integrity rules) ────────────
// MVP baseline thresholds pending historical validation.
const velocityRules = {
  windowMs: 24 * 60 * 60 * 1000,
  burstMinTxnCount: 3,
  columnHigh24hMin: velocity24hTiers.HIGH.min,
  clusterWindowMs: 7 * 86400000,
  clusterMinTxns: 5,
  clusterMinAmountUsd: 3000,
  densityAnomalyMinDailyCount: 4,
  densityAnomalyMedianMultiplier: 2
};

// ── Dispute window & settlement ───────────────────────────────
// MVP baseline thresholds pending historical validation.
const disputeRules = {
  windowDays: 120,
  nearLimitDays: 100,
  msPerDay: 86400000
};

const settlementRules = {
  lagExtremeDays: 14,
  inconsistentStdDevMin: 5,
  inconsistentStdDevMultiplier: 2
};

// ── Merchant baseline & trend analysis ────────────────────────
// MVP baseline thresholds pending historical validation.
const merchantAnalysis = {
  minBaselineTxns: 5,
  minTrendPeriodTxns: 3,
  minCountryTrendTxns: 5,
  timeSeriesLongSpanDays: 120,
  amountSpikeStdDevMultiplier: 2,
  amountSpikeMedianMultiplier: 3,
  amountSpikeMedianFloorUsd: 1000,
  newHighValueMinUsd: 5000,
  newHighValueMedianMultiplier: 2,
  newHighValueMeanMultiplier: 1.8,
  trendWorseningDeltaPctPoints: 15,
  scoreCaps: {
    merchantBaseline: 30,
    timeTrend: 25,
    optionalIdentity: 25,
    reasonCode: 18,
    disputeConsistency: 20,
    settlementLag: 15
  }
};

// ── Optional signal clustering ────────────────────────────────
// MVP baseline thresholds pending historical validation.
const identityClustering = {
  sharedIdentifierMinTxns: 2,
  sharedIdentifierMinMerchants: 2,
  sharedIdentifierMinChargebacks: 1
};

// ── ROI / cost exposure estimates ─────────────────────────────
// MVP baseline thresholds pending historical validation.
const roiEstimates = {
  avgDisputeFeeUsd: 35,
  fraudMultiplier: 2.8
};

function resolveRiskLevel(score) {
  const s = Math.min(100, Math.max(0, Number(score) || 0));
  if (s >= finalRiskScoreBands.CRITICAL.min) return "CRITICAL";
  if (s >= finalRiskScoreBands.HIGH.min) return "HIGH";
  if (s >= finalRiskScoreBands.MEDIUM.min) return "MEDIUM";
  return "LOW";
}

function resolveAmountTier(amount) {
  const a = Number(amount) || 0;
  if (a >= amountTiersUsd.CRITICAL.min) return "CRITICAL";
  if (a >= amountTiersUsd.HIGH.min) return "HIGH";
  if (a >= amountTiersUsd.MEDIUM.min) return "MEDIUM";
  return "LOW";
}

function resolveMerchantChargebackRateTier(ratePercent) {
  const r = Number(ratePercent) || 0;
  if (r >= merchantChargebackRateBands.HIGH.min) return "HIGH";
  if (r >= merchantChargebackRateBands.MEDIUM.min) return "MEDIUM";
  return "LOW";
}

function resolveVelocity24hTier(count) {
  const c = Number(count) || 0;
  if (c >= velocity24hTiers.HIGH.min) return "HIGH";
  if (c >= velocity24hTiers.MEDIUM.min) return "MEDIUM";
  return "LOW";
}

function networkThresholdAsRate(percent) {
  return percent / 100;
}

function buildNetworkThresholdStatus(cbRate, scheme) {
  const monitoring = networkThresholdAsRate(scheme.monitoringPercent);
  const excessive = networkThresholdAsRate(scheme.excessivePercent);
  const status = cbRate >= excessive ? "EXCESSIVE"
    : cbRate >= monitoring ? "MONITORING"
    : "SAFE";
  return {
    monitoringThreshold: monitoring,
    excessiveThreshold: excessive,
    current: parseFloat((cbRate * 100).toFixed(3)),
    currentRate: cbRate,
    status,
    bpsFromMonitoring: parseFloat(((monitoring - cbRate) * 100).toFixed(3)),
    bpsFromExcessive: parseFloat(((excessive - cbRate) * 100).toFixed(3))
  };
}

const RISK_THRESHOLDS = {
  finalRiskScoreBands,
  amountTiersUsd,
  merchantChargebackRateBands,
  velocity24hTiers,
  networkSchemeMonitoring,
  integrityFlagScoreWeights,
  countryRisk,
  countryIntelligence,
  methodRisk,
  amountScoring,
  statisticalDetection,
  velocityRules,
  disputeRules,
  settlementRules,
  merchantAnalysis,
  identityClustering,
  roiEstimates,
  resolveRiskLevel,
  resolveAmountTier,
  resolveMerchantChargebackRateTier,
  resolveVelocity24hTier,
  buildNetworkThresholdStatus
};

module.exports = RISK_THRESHOLDS;
