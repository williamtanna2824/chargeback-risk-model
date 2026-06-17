/**
 * Transaction scoring feedback loop — persist scores, resolve outcomes, report metrics.
 */

const fs = require("fs");
const path = require("path");
const { getDb } = require("./db");
const { DEFAULT_SCORE_THRESHOLD } = require("./validation-metrics");

const FEEDBACK_STATUS_PENDING = "pending";
const FEEDBACK_STATUS_RESOLVED = "resolved";

const ML_DIR = path.join(__dirname, "..", "ml");
const FEATURE_SCHEMA_PATH = path.join(ML_DIR, "feature_schema.json");

function loadTrainingFeatureNames() {
  try {
    const schema = JSON.parse(fs.readFileSync(FEATURE_SCHEMA_PATH, "utf8"));
    const notes = schema.training_notes || {};
    const numeric = notes.numeric_features || [];
    const categorical = notes.categorical_encoded || [];
    return [...numeric, ...categorical];
  } catch {
    return [
      "amount",
      "country_risk_score",
      "payment_method_risk_score",
      "merchant_chargeback_rate_30d",
      "merchant_transaction_count_24h",
      "merchant_transaction_count_7d",
      "rule_based_risk_score",
      "rule_based_risk_level"
    ];
  }
}

const DEFAULT_FEATURES_USED = loadTrainingFeatureNames();

function resolveFinalDecision(riskLevel, ruleBasedScore, mlProbability = null) {
  const score = Number(ruleBasedScore) || 0;
  const highByRules = riskLevel === "HIGH" || riskLevel === "CRITICAL" || score >= DEFAULT_SCORE_THRESHOLD;
  const highByMl = mlProbability != null && Number(mlProbability) >= 0.5;

  if (highByRules || highByMl) {
    if (riskLevel === "CRITICAL" || (mlProbability != null && Number(mlProbability) >= 0.75)) {
      return "block";
    }
    return "review";
  }
  return "approve";
}

function isPredictedFraud(record) {
  const decision = String(record.final_decision || record.finalDecision || "").toLowerCase();
  if (decision === "block" || decision === "review") return true;
  if (decision === "approve") return false;
  const score = Number(record.rule_based_score ?? record.ruleBasedScore) || 0;
  return score >= DEFAULT_SCORE_THRESHOLD;
}

function normalizeActualOutcome(value) {
  const n = Number(value);
  if (n === 1) return 1;
  if (n === 0) return 0;
  throw new Error("actual_outcome must be 0 (clean) or 1 (chargeback)");
}

function getModelVersionFromArtifacts() {
  const schemaVersion = (() => {
    try {
      const schema = JSON.parse(fs.readFileSync(FEATURE_SCHEMA_PATH, "utf8"));
      return schema.version || "1.0";
    } catch {
      return "1.0";
    }
  })();

  const bestFile = path.join(ML_DIR, "reports", "best_model.txt");
  if (fs.existsSync(bestFile)) {
    const name = fs.readFileSync(bestFile, "utf8").trim();
    const modelPath = path.join(ML_DIR, "models", `${name}.joblib`);
    if (fs.existsSync(modelPath)) {
      return `ml/${name}@${schemaVersion}`;
    }
    return `ml/${name}@${schemaVersion}`;
  }
  return `rules-heuristic@${schemaVersion}`;
}

function readLastRetrainingDateFromArtifacts() {
  const metricsPath = path.join(ML_DIR, "reports", "metrics.json");
  if (fs.existsSync(metricsPath)) {
    try {
      const stats = fs.statSync(metricsPath);
      return stats.mtime.toISOString();
    } catch {
      /* fall through */
    }
  }

  const modelsDir = path.join(ML_DIR, "models");
  if (!fs.existsSync(modelsDir)) return null;

  let latest = null;
  try {
    for (const file of fs.readdirSync(modelsDir)) {
      if (!file.endsWith(".joblib")) continue;
      const mtime = fs.statSync(path.join(modelsDir, file)).mtime;
      if (!latest || mtime > latest) latest = mtime;
    }
  } catch {
    return null;
  }
  return latest ? latest.toISOString() : null;
}

function getOrInitRetrainingMeta(orgId) {
  const db = getDb();
  let row = db.prepare(
    "SELECT last_retraining_date FROM ml_retraining_meta WHERE org_id = ?"
  ).get(orgId);

  if (!row) {
    const artifactDate = readLastRetrainingDateFromArtifacts();
    db.prepare(
      "INSERT INTO ml_retraining_meta (org_id, last_retraining_date, updated_at) VALUES (?, ?, datetime('now'))"
    ).run(orgId, artifactDate);
    row = { last_retraining_date: artifactDate };
  } else if (!row.last_retraining_date) {
    const artifactDate = readLastRetrainingDateFromArtifacts();
    if (artifactDate) {
      db.prepare(
        "UPDATE ml_retraining_meta SET last_retraining_date = ?, updated_at = datetime('now') WHERE org_id = ?"
      ).run(artifactDate, orgId);
      row.last_retraining_date = artifactDate;
    }
  }

  return row.last_retraining_date || null;
}

function computeRecommendedRetrainingDate(lastRetrainingDate, stats) {
  const base = lastRetrainingDate ? new Date(lastRetrainingDate) : new Date();
  const resolved = stats.withKnownOutcomes || 0;
  const scored = stats.scoredTransactions || 0;
  const fpRate = scored > 0 ? (stats.falsePositives || 0) / scored : 0;

  let days = 90;
  if (resolved >= 100) days = 30;
  else if (resolved >= 25) days = 45;
  if (fpRate >= 0.1 && resolved >= 10) days = Math.min(days, 14);

  const recommended = new Date(base.getTime() + days * 86400000);
  return recommended.toISOString();
}

function safeRatio(numerator, denominator) {
  if (!denominator) return null;
  return parseFloat((numerator / denominator).toFixed(4));
}

/**
 * Persist feedback for one scored transaction (upsert by org + transaction_id).
 */
function recordScoringFeedback(orgId, record) {
  if (!orgId) throw new Error("orgId is required");
  const transactionId = String(record.transaction_id || record.transactionId || "").trim();
  if (!transactionId) throw new Error("transaction_id is required");

  const ruleBasedScore = Number(record.rule_based_score ?? record.ruleBasedScore);
  if (!Number.isFinite(ruleBasedScore)) {
    throw new Error("rule_based_score is required");
  }

  const riskLevel = String(record.risk_level || record.riskLevel || "LOW");
  const mlProbability = record.ml_probability ?? record.mlProbability ?? null;
  const mlNum = mlProbability == null ? null : Number(mlProbability);
  const finalDecision = record.final_decision || record.finalDecision ||
    resolveFinalDecision(riskLevel, ruleBasedScore, mlNum);
  const modelVersion = record.model_version || record.modelVersion || getModelVersionFromArtifacts();
  const featuresUsed = record.features_used || record.featuresUsed || DEFAULT_FEATURES_USED;
  const timestampScored = record.timestamp_scored || record.timestampScored || new Date().toISOString();

  const db = getDb();
  db.prepare(
    `INSERT INTO scoring_feedback (
      org_id, transaction_id, timestamp_scored, rule_based_score, ml_probability,
      final_decision, risk_level, model_version, features_used_json,
      actual_outcome, actual_outcome_date, feedback_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
    ON CONFLICT(org_id, transaction_id) DO UPDATE SET
      timestamp_scored = excluded.timestamp_scored,
      rule_based_score = excluded.rule_based_score,
      ml_probability = excluded.ml_probability,
      final_decision = excluded.final_decision,
      risk_level = excluded.risk_level,
      model_version = excluded.model_version,
      features_used_json = excluded.features_used_json,
      feedback_status = CASE
        WHEN scoring_feedback.feedback_status = 'resolved' THEN scoring_feedback.feedback_status
        ELSE excluded.feedback_status
      END`
  ).run(
    orgId,
    transactionId,
    timestampScored,
    ruleBasedScore,
    mlNum,
    finalDecision,
    riskLevel,
    modelVersion,
    JSON.stringify(featuresUsed),
    FEEDBACK_STATUS_PENDING
  );

  return {
    transaction_id: transactionId,
    timestamp_scored: timestampScored,
    rule_based_score: ruleBasedScore,
    ml_probability: mlNum,
    final_decision: finalDecision,
    risk_level: riskLevel,
    model_version: modelVersion,
    features_used: featuresUsed,
    feedback_status: FEEDBACK_STATUS_PENDING
  };
}

/**
 * Update actual chargeback outcome for a previously scored transaction.
 */
function updateTransactionOutcome(orgId, transactionId, actualOutcome) {
  if (!orgId) throw new Error("orgId is required");
  const txnId = String(transactionId || "").trim();
  if (!txnId) throw new Error("transaction_id is required");

  const outcome = normalizeActualOutcome(actualOutcome);
  const now = new Date().toISOString();
  const db = getDb();

  const result = db.prepare(
    `UPDATE scoring_feedback
     SET actual_outcome = ?, actual_outcome_date = ?, feedback_status = ?
     WHERE org_id = ? AND transaction_id = ?`
  ).run(outcome, now, FEEDBACK_STATUS_RESOLVED, orgId, txnId);

  if (result.changes < 1) {
    return null;
  }

  return db.prepare(
    `SELECT transaction_id, timestamp_scored, rule_based_score, ml_probability,
            final_decision, risk_level, model_version, features_used_json,
            actual_outcome, actual_outcome_date, feedback_status
     FROM scoring_feedback WHERE org_id = ? AND transaction_id = ?`
  ).get(orgId, txnId);
}

function mapFeedbackRow(row) {
  if (!row) return null;
  return {
    transaction_id: row.transaction_id,
    timestamp_scored: row.timestamp_scored,
    rule_based_score: row.rule_based_score,
    ml_probability: row.ml_probability,
    final_decision: row.final_decision,
    risk_level: row.risk_level,
    model_version: row.model_version,
    features_used: JSON.parse(row.features_used_json || "[]"),
    actual_outcome: row.actual_outcome,
    actual_outcome_date: row.actual_outcome_date,
    feedback_status: row.feedback_status
  };
}

/**
 * Build org-level feedback report with precision/recall on resolved outcomes.
 */
function buildFeedbackReport(orgId) {
  const db = getDb();
  const rows = db.prepare(
    `SELECT transaction_id, rule_based_score, ml_probability, final_decision,
            actual_outcome, feedback_status
     FROM scoring_feedback WHERE org_id = ?`
  ).all(orgId);

  const scoredTransactions = rows.length;
  const resolved = rows.filter(r => r.feedback_status === FEEDBACK_STATUS_RESOLVED &&
    (r.actual_outcome === 0 || r.actual_outcome === 1));

  let tp = 0;
  let fp = 0;
  let fn = 0;

  resolved.forEach(row => {
    const predicted = isPredictedFraud(row) ? 1 : 0;
    const actual = row.actual_outcome === 1 ? 1 : 0;
    if (predicted === 1 && actual === 1) tp++;
    else if (predicted === 1 && actual === 0) fp++;
    else if (predicted === 0 && actual === 1) fn++;
  });

  const withKnownOutcomes = resolved.length;
  const stats = {
    scoredTransactions,
    withKnownOutcomes,
    falsePositives: fp,
    falseNegatives: fn
  };

  const lastRetrainingDate = getOrInitRetrainingMeta(orgId);

  return {
    scoredTransactions,
    withKnownOutcomes,
    falsePositives: fp,
    falseNegatives: fn,
    modelPrecision: safeRatio(tp, tp + fp),
    modelRecall: safeRatio(tp, tp + fn),
    confusionMatrix: { tp, fp, fn, tn: resolved.length - tp - fp - fn },
    scoreThreshold: DEFAULT_SCORE_THRESHOLD,
    positiveClassDefinition: "actual_outcome=1 (chargeback); predicted positive = final_decision block or review",
    lastRetrainingDate,
    recommendedRetrainingDate: computeRecommendedRetrainingDate(lastRetrainingDate, stats)
  };
}

function recordFeedbackBatch(orgId, scoredTransactions, options = {}) {
  const featuresUsed = options.featuresUsed || DEFAULT_FEATURES_USED;
  const modelVersion = options.modelVersion || getModelVersionFromArtifacts();
  const timestampScored = options.timestampScored || new Date().toISOString();
  const results = [];

  for (const t of scoredTransactions || []) {
    const transactionId = t.transactionId || t.id;
    if (!transactionId) continue;

    const ruleBasedScore = t.finalRiskScore ?? t.riskScore ?? t.heuristicRiskScore ?? 0;
    const mlProbability = t.mlProbability ?? t.ml_probability ?? null;
    const record = recordScoringFeedback(orgId, {
      transaction_id: transactionId,
      timestamp_scored: timestampScored,
      rule_based_score: ruleBasedScore,
      ml_probability: mlProbability,
      final_decision: t.finalDecision || t.final_decision,
      risk_level: t.riskLevel || t.risk_level || "LOW",
      model_version: t.modelVersion || t.model_version || modelVersion,
      features_used: featuresUsed
    });
    results.push(record);
  }

  return results;
}

module.exports = {
  FEEDBACK_STATUS_PENDING,
  FEEDBACK_STATUS_RESOLVED,
  DEFAULT_FEATURES_USED,
  resolveFinalDecision,
  isPredictedFraud,
  getModelVersionFromArtifacts,
  recordScoringFeedback,
  recordFeedbackBatch,
  updateTransactionOutcome,
  buildFeedbackReport,
  mapFeedbackRow
};
