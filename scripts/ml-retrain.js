#!/usr/bin/env node
/**
 * End-to-end ML retraining entry point:
 * 1) Export labeled transactions from SQLite (actualOutcome known)
 * 2) Run Python promotion pipeline (train, compare, gated swap)
 *
 * Env overrides (optional):
 *   ML_RETRAIN_ORG_ID, ML_RETRAIN_MIN_LABELED, ML_RETRAIN_MIN_CHARGEBACKS
 *   ML_RETRAIN_PROMOTION_METRIC, ML_RETRAIN_MAX_FPR, ML_RETRAIN_DECISION_THRESHOLD
 *   ML_RETRAIN_SKIP_EXPORT=1  — use existing ml/data/retrain_dataset.csv
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const { loadLocalEnv } = require("../lib/env");
const { getDb } = require("../lib/db");
const { buildLabeledRetrainDataset } = require("../lib/ml-retrain");

loadLocalEnv();

const ROOT = path.join(__dirname, "..");
const DATA_PATH = path.join(ROOT, "ml", "data", "retrain_dataset.csv");
const PYTHON_SCRIPT = path.join(ROOT, "ml", "retrain_pipeline.py");

const MIN_LABELED = parseInt(process.env.ML_RETRAIN_MIN_LABELED || "1000", 10);
const MIN_CHARGEBACKS = parseInt(process.env.ML_RETRAIN_MIN_CHARGEBACKS || "50", 10);

function pickOrgId() {
  if (process.env.ML_RETRAIN_ORG_ID) return process.env.ML_RETRAIN_ORG_ID;
  const row = getDb().prepare("SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1").get();
  if (!row) throw new Error("No organization in database. Run npm run migrate && npm run seed.");
  return row.id;
}

function runPython(csvPath) {
  const pyArgs = [PYTHON_SCRIPT, "--csv", csvPath];
  const env = { ...process.env };
  const result = spawnSync("python3", pyArgs, {
    cwd: path.join(ROOT, "ml"),
    env,
    stdio: "inherit"
  });
  if (result.error) {
    console.error(`Failed to start python3: ${result.error.message}`);
    console.error("Install Python deps: cd ml && pip install -r requirements.txt");
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

async function main() {
  console.log("Coinflow ML retraining\n");

  if (process.env.ML_RETRAIN_SKIP_EXPORT === "1") {
    if (!fs.existsSync(DATA_PATH)) {
      console.error(`ML_RETRAIN_SKIP_EXPORT=1 but missing ${DATA_PATH}`);
      process.exit(1);
    }
    console.log(`Skipping export; using ${DATA_PATH}`);
    runPython(DATA_PATH);
    return;
  }

  const orgId = pickOrgId();
  console.log(`Organization: ${orgId}`);
  console.log("Building labeled ML dataset from transactions with known outcomes...");

  const { csv, stats } = await buildLabeledRetrainDataset(orgId);
  console.log(
    `  source=${stats.sourceTransactions} labeled=${stats.labeledCount} ` +
    `chargebacks=${stats.chargebackCount} clean=${stats.cleanCount}`
  );

  if (stats.labeledCount < MIN_LABELED) {
    console.error(
      `Abort: need at least ${MIN_LABELED} labeled transactions (have ${stats.labeledCount}).`
    );
    process.exit(1);
  }
  if (stats.chargebackCount < MIN_CHARGEBACKS) {
    console.error(
      `Abort: need at least ${MIN_CHARGEBACKS} chargeback samples (have ${stats.chargebackCount}).`
    );
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
  fs.writeFileSync(DATA_PATH, csv, "utf8");
  console.log(`Wrote ${DATA_PATH} (${stats.labeledCount} rows)\n`);

  runPython(DATA_PATH);
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
