/**
 * Auto-train ML models after an analysis upload (background, non-blocking).
 * Uses labeled rows from the report's ML export (chargeback_label 0/1).
 */

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { reportToMlRows, mlDatasetToCsv } = require("./ml-dataset-export");

const ROOT = path.join(__dirname, "..");
const ML_DIR = path.join(ROOT, "ml");
const TRAIN_SCRIPT = path.join(ML_DIR, "train_model.py");
const UPLOAD_DATA_DIR = path.join(ML_DIR, "data", "uploads");
const METRICS_PATH = path.join(ML_DIR, "reports", "metrics.json");

const statusByReportId = new Map();

function autoTrainEnabled() {
  const raw = process.env.COINFLOW_AUTO_TRAIN_ML;
  if (raw === undefined || raw === "") return true;
  return !/^(0|false|no|off)$/i.test(String(raw));
}

function minLabeled() {
  return Math.max(10, parseInt(process.env.ML_AUTO_TRAIN_MIN_LABELED || "30", 10));
}

function minChargebacks() {
  return Math.max(2, parseInt(process.env.ML_AUTO_TRAIN_MIN_CHARGEBACKS || "5", 10));
}

function minClean() {
  return Math.max(2, parseInt(process.env.ML_AUTO_TRAIN_MIN_CLEAN || "5", 10));
}

function summarizeMlRows(rows) {
  const labeled = (rows || []).filter(r => r.chargeback_label === 0 || r.chargeback_label === 1);
  const chargebackCount = labeled.filter(r => r.chargeback_label === 1).length;
  const cleanCount = labeled.length - chargebackCount;
  return {
    totalRows: (rows || []).length,
    labeledCount: labeled.length,
    chargebackCount,
    cleanCount
  };
}

/**
 * Decide if this report has enough labeled data to train.
 */
function assessReportForTraining(report) {
  const rows = reportToMlRows(report);
  const stats = summarizeMlRows(rows);
  const requirements = {
    minLabeled: minLabeled(),
    minChargebacks: minChargebacks(),
    minClean: minClean()
  };

  if (stats.labeledCount < requirements.minLabeled) {
    return {
      eligible: false,
      reason: `Need at least ${requirements.minLabeled} labeled rows (have ${stats.labeledCount}). Add chargeback_flag or ground_truth_label.`,
      stats,
      requirements
    };
  }
  if (stats.chargebackCount < requirements.minChargebacks) {
    return {
      eligible: false,
      reason: `Need at least ${requirements.minChargebacks} chargeback examples (have ${stats.chargebackCount}).`,
      stats,
      requirements
    };
  }
  if (stats.cleanCount < requirements.minClean) {
    return {
      eligible: false,
      reason: `Need at least ${requirements.minClean} clean (non-chargeback) examples (have ${stats.cleanCount}).`,
      stats,
      requirements
    };
  }

  return { eligible: true, reason: null, stats, requirements };
}

function readTrainMetrics() {
  try {
    if (!fs.existsSync(METRICS_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(METRICS_PATH, "utf8"));
    const bestName = parsed.best_model;
    const best = (parsed.models || []).find(m => m.model === bestName) || parsed.models?.[0];
    if (!best) return null;
    return {
      bestModel: best.model || bestName,
      f1: best.f1,
      precision: best.precision,
      recall: best.recall,
      accuracy: best.accuracy,
      falsePositiveRate: best.false_positive_rate,
      trainRows: parsed.split?.train_rows,
      testRows: parsed.split?.test_rows
    };
  } catch {
    return null;
  }
}

function setStatus(reportId, patch) {
  const prev = statusByReportId.get(reportId) || {};
  const next = { ...prev, ...patch, reportId, updatedAt: new Date().toISOString() };
  statusByReportId.set(reportId, next);
  return next;
}

function getAutoTrainStatus(reportId) {
  return statusByReportId.get(reportId) || { reportId, status: "unknown" };
}

function resolvePythonBin() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const venvPython = path.join(ML_DIR, ".venv", "bin", "python3");
  if (fs.existsSync(venvPython)) return venvPython;
  return "python3";
}

function runPythonTrain(csvPath, reportId) {
  return new Promise((resolve) => {
    const python = resolvePythonBin();
    const child = spawn(python, [TRAIN_SCRIPT, "--csv", csvPath], {
      cwd: ML_DIR,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });

    child.on("error", err => {
      resolve({ ok: false, error: err.message || "Failed to start Python" });
    });

    child.on("close", code => {
      if (code !== 0) {
        const tail = stderr.trim().split("\n").slice(-3).join(" ");
        resolve({
          ok: false,
          error: tail || `Training exited with code ${code}`
        });
        return;
      }
      resolve({ ok: true, metrics: readTrainMetrics() });
    });
  });
}

/**
 * Queue background training for this report. Returns immediate status for API response.
 */
function scheduleAutoTrain(report, reportId) {
  const base = {
    reportId,
    enabled: autoTrainEnabled(),
    status: "skipped",
    reason: null,
    stats: null,
    requirements: null,
    metrics: null,
    csvPath: null,
    startedAt: null,
    completedAt: null
  };

  if (!autoTrainEnabled()) {
    base.reason = "Auto-train disabled (COINFLOW_AUTO_TRAIN_ML=0).";
    setStatus(reportId, base);
    return base;
  }

  if (!fs.existsSync(TRAIN_SCRIPT)) {
    base.reason = "Python training script not found under ml/.";
    setStatus(reportId, base);
    return base;
  }

  const assessment = assessReportForTraining(report);
  base.stats = assessment.stats;
  base.requirements = assessment.requirements;

  if (!assessment.eligible) {
    base.reason = assessment.reason;
    setStatus(reportId, base);
    return base;
  }

  fs.mkdirSync(UPLOAD_DATA_DIR, { recursive: true });
  const csvPath = path.join(UPLOAD_DATA_DIR, `${reportId}.csv`);
  const rows = reportToMlRows(report);
  fs.writeFileSync(csvPath, mlDatasetToCsv(rows), "utf8");

  const queued = {
    ...base,
    status: "training",
    reason: null,
    csvPath,
    startedAt: new Date().toISOString()
  };
  setStatus(reportId, queued);

  (async () => {
    const result = await runPythonTrain(csvPath, reportId);
    if (result.ok) {
      setStatus(reportId, {
        status: "completed",
        metrics: result.metrics,
        completedAt: new Date().toISOString(),
        reason: null
      });
    } else {
      setStatus(reportId, {
        status: "failed",
        reason: result.error,
        completedAt: new Date().toISOString()
      });
    }
  })();

  return queued;
}

module.exports = {
  autoTrainEnabled,
  assessReportForTraining,
  scheduleAutoTrain,
  getAutoTrainStatus,
  summarizeMlRows
};
