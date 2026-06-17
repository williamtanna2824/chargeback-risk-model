/**
 * Validation metrics — compare rule-based risk scores against known chargeback outcomes.
 * Only rows with definitive outcome labels are included in the confusion matrix.
 */

const UNAVAILABLE_REASON =
  "Validation metrics unavailable because this dataset does not include actual chargeback outcomes.";

const DEFAULT_SCORE_THRESHOLD = 65;

// "won" / "reversed" / "returned" are merchant-favorable outcomes = no realized
// chargeback loss, so they are treated as clean (0), not as chargebacks (1).
const CHARGEBACK_STATUS_PATTERN = /^(lost|open|pending|under[\s._-]?review|in[\s._-]?progress|disputed|chargeback)$/i;
const CLEAN_STATUS_PATTERN = /^(none|na|n\/a|closed[\s._-]?no[\s._-]?cb|not[\s._-]?disputed|won|representment[\s._-]?won|reversed(?:[\s._-]?cb)?|returned)$/i;

function normalizeStatus(value) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeKey(key) {
  return String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Parse 0/1, true/false, yes/no labels. Returns null when unparseable.
 * @returns {0 | 1 | null}
 */
function parseBinaryLabel(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value === true || value === 1 || value === "1") return 1;
  if (value === false || value === 0 || value === "0") return 0;

  const normalized = String(value).trim().toLowerCase();
  if (!normalized || ["n/a", "na", "none", "null", "unknown"].includes(normalized)) return null;
  if (["true", "yes", "y"].includes(normalized)) return 1;
  if (["false", "no", "n"].includes(normalized)) return 0;
  return null;
}

/** Numeric/boolean chargeback_flag columns — only 1 counts as chargeback. */
function isStrictChargebackFlagColumn(columnName) {
  if (!columnName) return false;
  const normalized = normalizeKey(columnName);
  if (normalized === "chargebackflag" || normalized === "ischargeback" || normalized === "haschargeback") {
    return true;
  }
  return normalized.endsWith("flag") && normalized.includes("chargeback");
}

function isGroundTruthColumn(columnName) {
  if (!columnName) return false;
  const normalized = normalizeKey(columnName);
  return normalized === "groundtruthlabel" ||
    normalized.includes("groundtruth") ||
    normalized === "actualchargeback" ||
    normalized === "actualoutcome";
}

/**
 * Resolve definitive outcome label for one transaction.
 * @returns {{ labeled: boolean, actual: 0 | 1 | null, source: string | null }}
 */
function resolveTransactionLabel(transaction) {
  const t = transaction || {};

  if (t.groundTruthActual === 0 || t.groundTruthActual === 1) {
    return { labeled: true, actual: t.groundTruthActual, source: "ground_truth_label" };
  }

  if (t.chargebackLabelSource === "chargeback_flag" ||
      (t.chargebackExplicit && isStrictChargebackFlagColumn(t.chargebackSignal))) {
    return { labeled: true, actual: t.chargeback ? 1 : 0, source: "chargeback_flag" };
  }

  const status = normalizeStatus(t.disputeOutcome);

  if (status && CHARGEBACK_STATUS_PATTERN.test(status)) {
    return { labeled: true, actual: 1, source: "dispute_outcome" };
  }
  if (status && CLEAN_STATUS_PATTERN.test(status)) {
    return { labeled: true, actual: 0, source: "dispute_outcome" };
  }

  if (t.chargebackExplicit === true) {
    return { labeled: true, actual: t.chargeback ? 1 : 0, source: "explicit_chargeback_column" };
  }

  if (t.chargeback === true) {
    return { labeled: true, actual: 1, source: "chargeback_flag" };
  }

  if (status && t.chargeback === false) {
    return { labeled: true, actual: 0, source: "dispute_outcome_clean" };
  }

  if (t.chargebackLabelSource === "explicit_column" && t.chargeback === false) {
    return { labeled: true, actual: 0, source: "explicit_chargeback_column" };
  }
  if (t.chargebackLabelSource === "dispute_status_column" && t.chargeback === false) {
    return { labeled: true, actual: 0, source: "dispute_status_column" };
  }

  return { labeled: false, actual: null, source: null };
}

function getRiskScore(transaction) {
  const score = transaction.finalRiskScore ?? transaction.riskScore;
  return Number.isFinite(Number(score)) ? Number(score) : 0;
}

function safeRatio(numerator, denominator) {
  if (!denominator) return null;
  return parseFloat((numerator / denominator).toFixed(4));
}

function getLabeledTransactions(transactions, _fieldMap) {
  return (transactions || []).filter(t => resolveTransactionLabel(t).labeled);
}

function computeConfusionMatrix(transactions, scoreThreshold) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;

  transactions.forEach(t => {
    const label = resolveTransactionLabel(t);
    if (!label.labeled) return;
    const actual = label.actual === 1 ? 1 : 0;
    const predicted = getRiskScore(t) >= scoreThreshold ? 1 : 0;
    if (predicted === 1 && actual === 1) tp++;
    else if (predicted === 1 && actual === 0) fp++;
    else if (predicted === 0 && actual === 0) tn++;
    else fn++;
  });

  return { tp, fp, tn, fn };
}

function metricsFromConfusionMatrix(cm) {
  return computeRates(cm.tp, cm.fp, cm.tn, cm.fn);
}

function computeRates(tp, fp, tn, fn) {
  const precision = safeRatio(tp, tp + fp);
  const recall = safeRatio(tp, tp + fn);
  const accuracy = safeRatio(tp + tn, tp + fp + tn + fn);
  const falsePositiveRate = safeRatio(fp, fp + tn);
  const falseNegativeRate = safeRatio(fn, fn + tp);

  let f1 = null;
  if (precision !== null && recall !== null && precision + recall > 0) {
    f1 = parseFloat((2 * precision * recall / (precision + recall)).toFixed(4));
  }

  return { precision, recall, accuracy, falsePositiveRate, falseNegativeRate, f1 };
}

/**
 * Whether the dataset includes rows that can support outcome validation.
 */
function hasChargebackLabels(transactions, fieldMap = {}) {
  if (!Array.isArray(transactions) || !transactions.length) return false;

  const labeledCount = transactions.filter(t => resolveTransactionLabel(t).labeled).length;
  if (labeledCount >= 1) return true;

  return Boolean(
    fieldMap.groundTruthLabel ||
    fieldMap.chargeback ||
    fieldMap.disputeOutcome
  ) && transactions.some(
    t => t.groundTruthActual === 0 || t.groundTruthActual === 1 ||
      t.chargeback === true || t.chargeback === false || t.disputeOutcome
  );
}

/**
 * Build validation metrics for scored transactions vs definitive outcome labels.
 */
function buildValidationMetrics(transactions, options = {}) {
  const scoreThreshold = Number.isFinite(options.scoreThreshold)
    ? options.scoreThreshold
    : DEFAULT_SCORE_THRESHOLD;

  const warnings = [];
  const base = {
    available: false,
    unavailableReason: null,
    scoreThreshold,
    confusionMatrix: { tp: 0, fp: 0, tn: 0, fn: 0 },
    metrics: {
      precision: null,
      recall: null,
      accuracy: null,
      falsePositiveRate: null,
      falseNegativeRate: null,
      f1: null
    },
    labeledRowCount: 0,
    excludedRowCount: 0,
    warnings
  };

  if (!Array.isArray(transactions) || !transactions.length) {
    return {
      ...base,
      unavailableReason: "No transactions to evaluate."
    };
  }

  const labeled = transactions
    .map(t => ({ transaction: t, label: resolveTransactionLabel(t) }))
    .filter(entry => entry.label.labeled);

  base.excludedRowCount = transactions.length - labeled.length;
  base.labeledRowCount = labeled.length;

  if (labeled.length < 1) {
    return {
      ...base,
      unavailableReason: UNAVAILABLE_REASON
    };
  }

  if (labeled.length < transactions.length) {
    warnings.push(
      `${base.excludedRowCount} row(s) without a definitive outcome label were excluded from validation metrics.`
    );
  }

  const actualPositive = labeled.filter(entry => entry.label.actual === 1).length;
  if (labeled.length > 1 && actualPositive === labeled.length) {
    warnings.push(
      `All ${labeled.length} labeled rows are chargebacks (100% positive rate). Confirm ground-truth labels are correct.`
    );
  }

  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;

  labeled.forEach(({ transaction, label }) => {
    const predictedRisky = getRiskScore(transaction) >= scoreThreshold;
    const actualChargeback = label.actual === 1;

    if (predictedRisky && actualChargeback) tp++;
    else if (predictedRisky && !actualChargeback) fp++;
    else if (!predictedRisky && !actualChargeback) tn++;
    else fn++;
  });

  const rates = computeRates(tp, fp, tn, fn);
  if (rates.precision === null) warnings.push("precision: undefined (division by zero)");
  if (rates.recall === null) warnings.push("recall: undefined (division by zero)");
  if (rates.accuracy === null) warnings.push("accuracy: undefined (division by zero)");
  if (rates.falsePositiveRate === null) warnings.push("falsePositiveRate: undefined (division by zero)");
  if (rates.falseNegativeRate === null) warnings.push("falseNegativeRate: undefined (division by zero)");
  if (rates.f1 === null) warnings.push("f1: undefined (division by zero)");

  return {
    available: true,
    unavailableReason: null,
    scoreThreshold,
    confusionMatrix: { tp, fp, tn, fn },
    metrics: {
      precision: rates.precision,
      recall: rates.recall,
      accuracy: rates.accuracy,
      falsePositiveRate: rates.falsePositiveRate,
      falseNegativeRate: rates.falseNegativeRate,
      f1: rates.f1
    },
    labeledRowCount: labeled.length,
    excludedRowCount: base.excludedRowCount,
    warnings
  };
}

module.exports = {
  UNAVAILABLE_REASON,
  DEFAULT_SCORE_THRESHOLD,
  parseBinaryLabel,
  isStrictChargebackFlagColumn,
  isGroundTruthColumn,
  hasChargebackLabels,
  buildValidationMetrics,
  resolveTransactionLabel,
  getLabeledTransactions,
  computeConfusionMatrix,
  metricsFromConfusionMatrix
};
