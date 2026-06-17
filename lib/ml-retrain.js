/**
 * Build an ML training CSV from stored transactions with known outcomes (actualOutcome).
 */
const { ChargebackRiskEngine } = require("./engine");
const { buildMlDatasetRows, mlDatasetToCsv } = require("./ml-dataset-export");
const { resolveTransactionLabel } = require("./validation-metrics");
const { loadOrgTransactionsAsRaw } = require("./transactions");

function attachKnownOutcomes(transactions) {
  return (transactions || [])
    .map(t => {
      const label = resolveTransactionLabel(t);
      if (!label.labeled) return null;
      return {
        ...t,
        actualOutcome: label.actual,
        chargeback: label.actual === 1
      };
    })
    .filter(Boolean);
}

function summarizeRows(rows) {
  const labeled = rows.filter(r => r.chargeback_label === 0 || r.chargeback_label === 1);
  const chargebacks = labeled.filter(r => r.chargeback_label === 1).length;
  return {
    labeledCount: labeled.length,
    chargebackCount: chargebacks,
    cleanCount: labeled.length - chargebacks
  };
}

async function buildLabeledRetrainDataset(orgId, options = {}) {
  const raw = loadOrgTransactionsAsRaw(orgId);
  const labeledRaw = attachKnownOutcomes(raw);

  if (labeledRaw.length < 1) {
    return {
      rows: [],
      csv: mlDatasetToCsv([]),
      stats: { labeledCount: 0, chargebackCount: 0, cleanCount: 0, sourceTransactions: raw.length }
    };
  }

  const engine = new ChargebackRiskEngine();
  const report = await engine.analyze(labeledRaw, {
    chargebackMode: options.chargebackMode || "strict"
  });

  const analytics = {
    merchantBaselineReport: report.merchantBaselineReport,
    merchantVelocityReport: report.merchantVelocityReport,
    timeSeriesReport: report.timeSeriesReport,
    optionalSignalsReport: report.optionalSignalsReport,
    fieldMap: report.meta?.fieldMap
  };

  const rows = buildMlDatasetRows(report.transactions, analytics, {
    fieldMap: report.meta?.fieldMap
  }).filter(r => r.chargeback_label === 0 || r.chargeback_label === 1);

  const stats = {
    ...summarizeRows(rows),
    sourceTransactions: raw.length,
    analyzedTransactions: report.transactions.length
  };

  return {
    rows,
    csv: mlDatasetToCsv(rows),
    stats
  };
}

module.exports = {
  attachKnownOutcomes,
  buildLabeledRetrainDataset,
  summarizeRows
};
