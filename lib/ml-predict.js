/**
 * Optional ML chargeback probability via ml/predict.py (falls back to null when unavailable).
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { getModelVersionFromArtifacts } = require("./scoring-feedback");

const ML_DIR = path.join(__dirname, "..", "ml");
const PREDICT_SCRIPT = path.join(ML_DIR, "predict.py");

function defaultModelPath() {
  const bestFile = path.join(ML_DIR, "reports", "best_model.txt");
  if (fs.existsSync(bestFile)) {
    const name = fs.readFileSync(bestFile, "utf8").trim();
    const candidate = path.join(ML_DIR, "models", `${name}.joblib`);
    if (fs.existsSync(candidate)) return candidate;
  }
  const logistic = path.join(ML_DIR, "models", "logistic.joblib");
  if (fs.existsSync(logistic)) return logistic;
  return null;
}

/**
 * @param {object} mlRow Row shaped like ML export (transaction_id, amount, country, ...)
 * @returns {{ mlProbability: number|null, modelVersion: string }}
 */
function predictChargebackProbability(mlRow) {
  const modelVersion = getModelVersionFromArtifacts();
  const modelPath = defaultModelPath();

  if (!modelPath || !fs.existsSync(PREDICT_SCRIPT)) {
    return { mlProbability: null, modelVersion };
  }

  try {
    const result = spawnSync(
      process.env.PYTHON_BIN || "python3",
      [PREDICT_SCRIPT, "--model", modelPath, "--no-binary"],
      {
        input: JSON.stringify(mlRow),
        encoding: "utf8",
        timeout: Number(process.env.ML_PREDICT_TIMEOUT_MS || 8000)
      }
    );

    if (result.status !== 0) {
      return { mlProbability: null, modelVersion };
    }

    const line = (result.stdout || "").trim().split("\n").filter(Boolean).pop();
    if (!line) return { mlProbability: null, modelVersion };

    const parsed = JSON.parse(line);
    const prob = parsed.chargeback_probability;
    return {
      mlProbability: Number.isFinite(Number(prob)) ? Number(prob) : null,
      modelVersion
    };
  } catch {
    return { mlProbability: null, modelVersion };
  }
}

module.exports = {
  predictChargebackProbability,
  defaultModelPath
};
