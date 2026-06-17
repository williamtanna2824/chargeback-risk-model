/**
 * Threshold simulator — sweep risk score cutoffs against known chargeback labels.
 */

const {
  UNAVAILABLE_REASON,
  hasChargebackLabels,
  getLabeledTransactions,
  computeConfusionMatrix,
  metricsFromConfusionMatrix
} = require("./validation-metrics");

const DEFAULT_THRESHOLDS = [30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85];
const DEFAULT_PRODUCT_THRESHOLD = 65;

function buildThresholdRow(threshold, labeledTransactions) {
  const confusionMatrix = computeConfusionMatrix(labeledTransactions, threshold);
  const metrics = metricsFromConfusionMatrix(confusionMatrix);
  return {
    threshold,
    precision: metrics.precision,
    recall: metrics.recall,
    accuracy: metrics.accuracy,
    falsePositiveRate: metrics.falsePositiveRate,
    falseNegativeRate: metrics.falseNegativeRate,
    transactionsFlagged: confusionMatrix.tp + confusionMatrix.fp,
    estimatedChargebacksCaught: confusionMatrix.tp,
    estimatedCleanIncorrectlyFlagged: confusionMatrix.fp,
    f1: metrics.f1,
    confusionMatrix
  };
}

function pickMaxRecall(rows) {
  return rows.reduce((best, row) => {
    if (!best) return row;
    if (row.recall == null) return best;
    if (best.recall == null) return row;
    if (row.recall > best.recall) return row;
    if (row.recall < best.recall) return best;
    const rowPrec = row.precision ?? -1;
    const bestPrec = best.precision ?? -1;
    return rowPrec > bestPrec ? row : best;
  }, null);
}

function pickMaxPrecision(rows) {
  return rows.reduce((best, row) => {
    if (!best) return row;
    if (row.precision == null) return best;
    if (best.precision == null) return row;
    if (row.precision > best.precision) return row;
    if (row.precision < best.precision) return best;
    const rowRec = row.recall ?? -1;
    const bestRec = best.recall ?? -1;
    return rowRec > bestRec ? row : best;
  }, null);
}

function pickBalancedF1(rows) {
  return rows.reduce((best, row) => {
    if (!best) return row;
    if (row.f1 == null) return best;
    if (best.f1 == null) return row;
    return row.f1 > best.f1 ? row : best;
  }, null);
}

function recommendationFromRow(row, keys) {
  if (!row) return null;
  const out = {};
  keys.forEach(k => {
    if (row[k] !== undefined) out[k] = row[k];
  });
  return out;
}

/**
 * @param {Array} transactions Scored transactions with riskScore and chargeback labels
 * @param {{ thresholds?: number[], fieldMap?: object }} options
 */
function buildThresholdSimulation(transactions, options = {}) {
  const thresholds = (options.thresholds || DEFAULT_THRESHOLDS).slice().sort((a, b) => a - b);
  const fieldMap = options.fieldMap || {};

  if (!hasChargebackLabels(transactions, fieldMap)) {
    return {
      available: false,
      unavailableReason: UNAVAILABLE_REASON,
      defaultThreshold: DEFAULT_PRODUCT_THRESHOLD,
      rows: [],
      recommendations: {
        maxRecall: null,
        maxPrecision: null,
        balancedF1: null
      }
    };
  }

  const labeled = getLabeledTransactions(transactions, fieldMap);
  const rows = thresholds.map(threshold => buildThresholdRow(threshold, labeled));

  const maxRecallRow = pickMaxRecall(rows);
  const maxPrecisionRow = pickMaxPrecision(rows);
  const balancedF1Row = pickBalancedF1(rows);

  const recKeys = [
    "threshold", "precision", "recall", "accuracy", "falsePositiveRate",
    "falseNegativeRate", "f1", "transactionsFlagged",
    "estimatedChargebacksCaught", "estimatedCleanIncorrectlyFlagged"
  ];

  return {
    available: true,
    unavailableReason: null,
    defaultThreshold: DEFAULT_PRODUCT_THRESHOLD,
    rows,
    recommendations: {
      maxRecall: recommendationFromRow(maxRecallRow, recKeys),
      maxPrecision: recommendationFromRow(maxPrecisionRow, recKeys),
      balancedF1: recommendationFromRow(balancedF1Row, recKeys)
    }
  };
}

module.exports = {
  DEFAULT_THRESHOLDS,
  DEFAULT_PRODUCT_THRESHOLD,
  buildThresholdSimulation
};
