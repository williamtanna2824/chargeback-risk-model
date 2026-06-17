const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./db");
const { reportToMlRows, mlDatasetToCsv } = require("./ml-dataset-export");

function saveAnalysisRun(orgId, userId, report, chargebackMode) {
  const id = uuidv4();
  getDb().prepare(
    `INSERT INTO analysis_runs (id, org_id, created_by, report_json, meta_json, chargeback_mode)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    orgId,
    userId || null,
    JSON.stringify(report),
    JSON.stringify(report.meta || {}),
    chargebackMode || "inferred"
  );
  return id;
}

function getReport(orgId, reportId) {
  const row = getDb().prepare(
    "SELECT id, org_id, created_by, report_json, chargeback_mode, created_at FROM analysis_runs WHERE id = ? AND org_id = ?"
  ).get(reportId, orgId);
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    createdBy: row.created_by,
    chargebackMode: row.chargeback_mode,
    createdAt: row.created_at,
    report: JSON.parse(row.report_json)
  };
}

function listReports(orgId, limit = 20) {
  return getDb().prepare(
    `SELECT id, created_by, chargeback_mode, created_at,
            json_extract(meta_json, '$.datasetSize') as dataset_size,
            json_extract(meta_json, '$.confidenceLevel') as confidence_level
     FROM analysis_runs WHERE org_id = ? ORDER BY created_at DESC LIMIT ?`
  ).all(orgId, limit);
}

function buildMlExportFromReport(report) {
  const rows = reportToMlRows(report);
  return { rows, csv: mlDatasetToCsv(rows) };
}

module.exports = { saveAnalysisRun, getReport, listReports, buildMlExportFromReport };
