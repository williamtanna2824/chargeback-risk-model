/**
 * Score transactions (rules + optional ML) and persist scoring feedback records.
 */

const { ChargebackRiskEngine } = require("./engine");
const { buildCountryIntelligence } = require("./country-intelligence");
const { buildMlDatasetRows } = require("./ml-dataset-export");
const { predictChargebackProbability } = require("./ml-predict");
const {
  DEFAULT_FEATURES_USED,
  recordScoringFeedback,
  recordFeedbackBatch,
  resolveFinalDecision,
  getModelVersionFromArtifacts
} = require("./scoring-feedback");

function buildAnalyticsStub(transactions, fieldMap) {
  return {
    fieldMap: fieldMap || {},
    merchantBaselineReport: { merchants: [] },
    optionalSignalsReport: { sharedIdentifiers: [] },
    countryIntelligence: buildCountryIntelligence(transactions || [])
  };
}

/**
 * Score one or more transactions and write feedback records for the org.
 */
function scoreAndRecordFeedback(orgId, rawData, options = {}) {
  const engine = new ChargebackRiskEngine();
  const ingestOptions = {
    chargebackMode: options.chargebackMode || "inferred",
    fieldMapOverrides: options.fieldMapOverrides || null
  };

  engine.chargebackMode = ingestOptions.chargebackMode;
  const ingestion = engine._ingest(rawData, ingestOptions);
  if (!ingestion.success) {
    return { error: ingestion.error };
  }

  const { transactions, fieldMap } = ingestion;
  if (!transactions.length) {
    return { error: "No transactions to score" };
  }

  const integrityReport = engine._runIntegrityChecks(transactions);
  const analytics = buildAnalyticsStub(transactions, fieldMap);
  const scored = engine._scoreAll(transactions, integrityReport, analytics);
  const mlRows = buildMlDatasetRows(scored, analytics, { fieldMap });
  const mlRowById = new Map(mlRows.map(r => [r.transaction_id, r]));

  const timestampScored = new Date().toISOString();
  const modelVersion = getModelVersionFromArtifacts();
  const enriched = [];
  const feedbackRecords = [];

  for (const t of scored) {
    const txnId = t.id || t.transactionId;
    const mlRow = mlRowById.get(txnId);
    let mlProbability = null;
    if (mlRow) {
      const pred = predictChargebackProbability(mlRow);
      mlProbability = pred.mlProbability;
    }

    const ruleBasedScore = t.finalRiskScore ?? t.riskScore ?? 0;
    const riskLevel = t.riskLevel || "LOW";
    const finalDecision = resolveFinalDecision(riskLevel, ruleBasedScore, mlProbability);

    const feedback = recordScoringFeedback(orgId, {
      transaction_id: txnId,
      timestamp_scored: timestampScored,
      rule_based_score: ruleBasedScore,
      ml_probability: mlProbability,
      final_decision: finalDecision,
      risk_level: riskLevel,
      model_version: modelVersion,
      features_used: DEFAULT_FEATURES_USED
    });

    feedbackRecords.push(feedback);
    enriched.push({
      ...t,
      transactionId: txnId,
      mlProbability,
      finalDecision,
      feedback
    });
  }

  return {
    scoredCount: enriched.length,
    timestampScored,
    modelVersion,
    transactions: enriched,
    feedbackRecords
  };
}

/**
 * Record feedback from an analyze() report payload (already scored transactions).
 */
function recordFeedbackFromReport(orgId, report, options = {}) {
  const txs = report?.transactions || [];
  if (!txs.length) return [];

  const engine = new ChargebackRiskEngine();
  const fieldMap = report?.meta?.fieldMap || {};
  const analytics = buildAnalyticsStub(txs, fieldMap);
  const mlRows = buildMlDatasetRows(txs, analytics, { fieldMap });
  const mlRowById = new Map(mlRows.map(r => [r.transaction_id, r]));
  const modelVersion = options.modelVersion || getModelVersionFromArtifacts();
  const timestampScored = options.timestampScored || report?.meta?.processedAt || new Date().toISOString();

  const toRecord = txs.map(t => {
    const txnId = t.transactionId || t.id;
    const mlRow = mlRowById.get(txnId);
    let mlProbability = null;
    if (mlRow) {
      mlProbability = predictChargebackProbability(mlRow).mlProbability;
    }
    const ruleBasedScore = t.finalRiskScore ?? t.riskScore ?? t.heuristicRiskScore ?? 0;
    const riskLevel = t.riskLevel || "LOW";
    return {
      transactionId: txnId,
      riskLevel,
      finalRiskScore: ruleBasedScore,
      riskScore: ruleBasedScore,
      mlProbability,
      finalDecision: resolveFinalDecision(riskLevel, ruleBasedScore, mlProbability),
      modelVersion,
      timestampScored
    };
  });

  return recordFeedbackBatch(orgId, toRecord, {
    featuresUsed: DEFAULT_FEATURES_USED,
    modelVersion,
    timestampScored
  });
}

module.exports = {
  scoreAndRecordFeedback,
  recordFeedbackFromReport
};
