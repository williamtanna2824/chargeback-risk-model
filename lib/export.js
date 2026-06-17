function escapeCsv(value) {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

function formatScoreBreakdown(sb) {
  if (!sb || typeof sb !== "object") return "";
  return Object.entries(sb)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}:${v}`)
    .join("|");
}

function formatTriggeredRules(rules) {
  if (!Array.isArray(rules) || !rules.length) return "";
  return rules.map(r => `${r.ruleName}(+${r.pointsAdded})`).join("|");
}

function reportToCsv(report) {
  const lines = [];
  const ps = report.portfolioSummary || {};

  lines.push("# Chargeback Risk Model Report Export");
  lines.push(`# Generated,${report.meta?.processedAt || new Date().toISOString()}`);
  lines.push(`# Total Transactions,${ps.totalTransactions ?? ""}`);
  lines.push(`# Chargeback Rate,${ps.chargebackRatePercent ?? ""}%`);
  lines.push("");

  const headers = [
    "id", "merchant", "country", "amount", "currency", "method", "date",
    "chargeback", "riskScore", "heuristicRiskScore", "finalRiskScore", "riskLevel",
    "scoreBreakdown", "triggeredRules", "integrityFlags", "aiReason"
  ];
  lines.push(headers.join(","));

  (report.transactions || []).forEach(t => {
    lines.push([
      t.transactionId || t.id,
      t.merchant,
      t.country,
      t.amount,
      t.currency,
      t.method,
      t.date,
      t.chargeback,
      t.riskScore ?? t.heuristicRiskScore,
      t.heuristicRiskScore,
      t.finalRiskScore ?? t.riskScore,
      t.riskLevel,
      formatScoreBreakdown(t.scoreBreakdown),
      formatTriggeredRules(t.triggeredRules),
      (t.integrityFlags || []).join("|"),
      t.aiReason
    ].map(escapeCsv).join(","));
  });

  return lines.join("\n");
}

module.exports = { reportToCsv, formatScoreBreakdown, formatTriggeredRules };
