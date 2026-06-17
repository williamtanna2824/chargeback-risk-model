const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpDb = path.join(os.tmpdir(), `coinflow-feedback-test-${Date.now()}.db`);
process.env.DATABASE_PATH = tmpDb;

const { migrate } = require("../lib/db");
const { registerOrgAndUser } = require("../lib/auth");
const {
  recordScoringFeedback,
  updateTransactionOutcome,
  buildFeedbackReport,
  isPredictedFraud,
  resolveFinalDecision
} = require("../lib/scoring-feedback");

let passed = 0;
let failed = 0;

function assert(name, cond) {
  if (cond) { passed++; console.log(`  OK ${name}`); }
  else { failed++; console.log(`  FAIL ${name}`); }
}

function cleanup() {
  try { fs.unlinkSync(tmpDb); } catch { /* ignore */ }
}

async function run() {
  console.log("Scoring feedback tests\n");
  migrate();
  const { org } = registerOrgAndUser({
    orgName: "Feedback Test Org",
    email: `feedback-${Date.now()}@test.local`,
    password: "testpass123"
  });
  const orgId = org.id;

  assert("resolve block for CRITICAL", resolveFinalDecision("CRITICAL", 90, null) === "block");
  assert("resolve approve for LOW", resolveFinalDecision("LOW", 10, null) === "approve");
  assert("predicted fraud for review", isPredictedFraud({ final_decision: "review" }));

  recordScoringFeedback(orgId, {
    transaction_id: "TX-FP",
    rule_based_score: 80,
    risk_level: "HIGH",
    final_decision: "block",
    ml_probability: 0.7
  });
  recordScoringFeedback(orgId, {
    transaction_id: "TX-FN",
    rule_based_score: 20,
    risk_level: "LOW",
    final_decision: "approve",
    ml_probability: 0.1
  });
  recordScoringFeedback(orgId, {
    transaction_id: "TX-TP",
    rule_based_score: 75,
    risk_level: "HIGH",
    final_decision: "review"
  });

  const fpUpdate = updateTransactionOutcome(orgId, "TX-FP", 0);
  assert("update FP outcome", fpUpdate && fpUpdate.actual_outcome === 0 && fpUpdate.feedback_status === "resolved");

  const fnUpdate = updateTransactionOutcome(orgId, "TX-FN", 1);
  assert("update FN outcome", fnUpdate && fnUpdate.actual_outcome === 1);

  const tpUpdate = updateTransactionOutcome(orgId, "TX-TP", 1);
  assert("update TP outcome", tpUpdate && tpUpdate.actual_outcome === 1);

  const report = buildFeedbackReport(orgId);
  assert("scored count", report.scoredTransactions === 3);
  assert("known outcomes", report.withKnownOutcomes === 3);
  assert("false positives", report.falsePositives === 1);
  assert("false negatives", report.falseNegatives === 1);
  assert("precision 0.5", report.modelPrecision === 0.5);
  assert("recall 0.5", report.modelRecall === 0.5);
  assert("recommended retraining date", Boolean(report.recommendedRetrainingDate));

  const missing = updateTransactionOutcome(orgId, "MISSING-TXN", 1);
  assert("missing outcome returns null", missing === null);

  cleanup();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  cleanup();
  console.error(err);
  process.exit(1);
});
