/**
 * ROI calculator for Coinflow Risk Intelligence.
 * Estimates fraud cost, preventable loss, net savings, and ROI multiple.
 */

const DEFAULT_AVG_CHARGEBACK_FEE = 35;
const DEFAULT_FRAUD_LOSS_MULTIPLIER = 2.8;

function normalizePreventionRate(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n > 1 ? Math.min(1, n / 100) : Math.min(1, n);
}

function normalizeRoiInputs(inputs = {}) {
  return {
    totalTransactionVolume: Number(inputs.totalTransactionVolume) || 0,
    totalChargebackAmount: Number(inputs.totalChargebackAmount) || 0,
    numberOfChargebacks: Number(inputs.numberOfChargebacks) || 0,
    averageChargebackFee: Number(
      inputs.averageChargebackFee ?? DEFAULT_AVG_CHARGEBACK_FEE
    ),
    fraudLossMultiplier: Number(
      inputs.fraudLossMultiplier ?? DEFAULT_FRAUD_LOSS_MULTIPLIER
    ),
    productCost: Number(inputs.productCost) || 0,
    preventionRate: normalizePreventionRate(inputs.preventionRate)
  };
}

function calculateRoi(rawInputs = {}) {
  const inputs = normalizeRoiInputs(rawInputs);

  const currentDirectChargebackLoss = inputs.totalChargebackAmount;
  const currentDisputeFees = inputs.numberOfChargebacks * inputs.averageChargebackFee;
  const estimatedTotalFraudCost =
    inputs.totalChargebackAmount * inputs.fraudLossMultiplier + currentDisputeFees;
  const estimatedPreventableLoss = estimatedTotalFraudCost * inputs.preventionRate;
  const netSavings = estimatedPreventableLoss - inputs.productCost;
  const roiMultiple =
    inputs.productCost > 0 ? estimatedPreventableLoss / inputs.productCost : null;

  return {
    currentDirectChargebackLoss,
    currentDisputeFees,
    estimatedTotalFraudCost,
    estimatedPreventableLoss,
    netSavings,
    roiMultiple,
    inputs
  };
}

/**
 * Prefill values from an analyze() report for the dashboard ROI calculator.
 */
function buildRoiCalculatorDefaults(report = {}) {
  const ps = report.portfolioSummary || {};
  const roiPanel = report.roiPanel || {};
  const chargebacks = (report.transactions || []).filter(t => t.chargeback);
  const cbAmountFromTxns = chargebacks.reduce((s, t) => s + (Number(t.amount) || 0), 0);

  return {
    totalTransactionVolume: ps.totalVolumeUSD ?? 0,
    totalChargebackAmount:
      roiPanel.totalChargebackVolume ??
      parseFloat(cbAmountFromTxns.toFixed(2)),
    numberOfChargebacks: ps.chargebackCount ?? chargebacks.length,
    averageChargebackFee: roiPanel.avgDisputeFee ?? DEFAULT_AVG_CHARGEBACK_FEE,
    fraudLossMultiplier: roiPanel.fraudMultiplier ?? DEFAULT_FRAUD_LOSS_MULTIPLIER,
    productCost: 0,
    preventionRate: 0
  };
}

module.exports = {
  calculateRoi,
  buildRoiCalculatorDefaults,
  normalizeRoiInputs,
  DEFAULT_AVG_CHARGEBACK_FEE,
  DEFAULT_FRAUD_LOSS_MULTIPLIER
};
