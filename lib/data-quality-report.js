/**
 * Data quality report — runs on normalized transactions + ingest stats.
 * Grade uses usableRowsPercent = ML-training-usable rows / rowsSuccessfullyParsed.
 */

const T = require("./config/risk-thresholds");
const { resolveTransactionLabel } = require("./validation-metrics");

const WARN_THRESHOLDS = {
  missingMerchant: 10,
  missingCountry: 10,
  missingAmount: 5,
  missingDate: 10,
  missingPaymentMethod: 10,
  missingChargebackLabel: 50,
  duplicateRows: 5,
  invalidDate: 5,
  invalidAmount: 5,
  skippedRows: 25
};

function normalizeKey(key) {
  return String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isExplicitChargebackColumn(columnName) {
  if (!columnName) return false;
  const normalized = normalizeKey(columnName);
  if (/(reason|code)/.test(normalized)) return false;
  const explicitPatterns = [
    "ischargeback", "haschargeback", "disputed", "isdisputed", "fraud", "fraudulent", "reversed"
  ];
  const inferredPatterns = ["status", "outcome"];
  if (inferredPatterns.some(pattern => normalized.includes(pattern))) return false;
  if (normalized === "chargeback") return true;
  return explicitPatterns.some(pattern => normalized.includes(pattern));
}

function classifyChargebackValue(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;

  const normalized = String(value).trim().toLowerCase();
  if (!normalized || ["n/a", "na", "none", "null", "unknown"].includes(normalized)) return null;

  const falseSignals = [
    "false", "no", "0", "not disputed", "not_disputed", "no dispute",
    "not fraud", "legitimate", "approved", "authorized", "settled",
    "completed", "paid", "success", "successful"
  ];
  if (falseSignals.includes(normalized)) return false;

  const trueSignals = [
    "true", "yes", "1", "chargeback", "charged back", "dispute", "disputed",
    "fraud", "fraudulent", "unauthorized", "unauthorised", "reversal",
    "reversed", "refunded", "returned", "lost", "representment lost",
    "retrieval", "pre-arbitration", "arbitration"
  ];
  if (trueSignals.some(signal => normalized.includes(signal))) return true;

  return null;
}

function classifyDisputeStatusAsLabel(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (!v) return false;
  if (/won|lost|open|pending|under.?review|in.?progress|disputed|chargeback/.test(v)) return true;
  if (/none|na|n\/a|closed.?no.?cb|not.?disputed/.test(v)) return true;
  return false;
}

/**
 * Row has an explicit supervised chargeback label (aligned with engine chargeback detection).
 */
function rowHasChargebackLabel(rawRow, fieldMap) {
  if (!rawRow || !fieldMap) return false;

  if (fieldMap.chargeback) {
    const explicitColumn = isExplicitChargebackColumn(fieldMap.chargeback);
    const val = rawRow[fieldMap.chargeback];
    if (explicitColumn && classifyChargebackValue(val) !== null) return true;
  }

  if (fieldMap.disputeOutcome) {
    const outcomeVal = rawRow[fieldMap.disputeOutcome];
    if (classifyDisputeStatusAsLabel(outcomeVal)) return true;
  }

  // chargeback_status / dispute_status columns when not mapped to disputeOutcome
  for (const [key, value] of Object.entries(rawRow)) {
    const nk = normalizeKey(key);
    if (nk === "chargebackstatus" || nk === "disputestatus" || nk === "disputeoutcome") {
      if (classifyDisputeStatusAsLabel(value)) return true;
    }
  }

  return false;
}

/**
 * Same keying as engine _runIntegrityChecks duplicate detection.
 */
function countDuplicateRows(transactions) {
  const dupMap = {};
  transactions.forEach(t => {
    const key = `${String(t.merchant || "").toLowerCase()}|${t.amount}|${t.date}`;
    if (!dupMap[key]) dupMap[key] = 0;
    dupMap[key]++;
  });
  return Object.values(dupMap).reduce((sum, n) => sum + (n > 1 ? n : 0), 0);
}

function parseRawDate(rawRow, fieldMap) {
  if (!fieldMap?.date || !rawRow) return { missing: true, invalid: true, parsed: null };
  const raw = rawRow[fieldMap.date];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { missing: true, invalid: false, parsed: null };
  }
  const parsed = new Date(raw);
  if (isNaN(parsed.getTime())) return { missing: false, invalid: true, parsed: null };
  return { missing: false, invalid: false, parsed };
}

function isMlTrainingUsable(transaction, rawRow, fieldMap) {
  const merchantOk = transaction.merchant && transaction.merchant !== "Unknown Merchant";
  const countryOk = transaction.country && transaction.country !== "Unknown";
  const amountOk = Number.isFinite(transaction.amount) && transaction.amount > 0;
  const methodOk = transaction.method && transaction.method !== "Unknown";
  const dateInfo = parseRawDate(rawRow, fieldMap);
  const dateOk = fieldMap?.date && !dateInfo.missing && !dateInfo.invalid;
  const labelOk =
    resolveTransactionLabel(transaction).labeled ||
    rowHasChargebackLabel(rawRow, fieldMap);
  return merchantOk && countryOk && amountOk && methodOk && dateOk && labelOk;
}

function pct(count, total) {
  if (!total) return 0;
  return parseFloat((count / total * 100).toFixed(2));
}

function gradeFromUsablePercent(usableRowsPercent) {
  if (usableRowsPercent >= 90) return "HIGH";
  if (usableRowsPercent >= 70) return "MEDIUM";
  return "LOW";
}

function buildWarnings(metrics, parsed) {
  const warnings = [];
  const p = parsed;

  if (p.missingChargebackLabelPercent > WARN_THRESHOLDS.missingChargebackLabel) {
    warnings.push(
      `Chargeback label missing from ${p.missingChargebackLabelPercent}% of rows. This dataset can be scored but cannot be used for supervised ML training.`
    );
  }
  if (p.missingMerchantPercent > WARN_THRESHOLDS.missingMerchant) {
    warnings.push(`Merchant missing on ${p.missingMerchantPercent}% of parsed rows.`);
  }
  if (p.missingCountryPercent > WARN_THRESHOLDS.missingCountry) {
    warnings.push(`Country missing on ${p.missingCountryPercent}% of parsed rows.`);
  }
  if (p.missingAmountPercent > WARN_THRESHOLDS.missingAmount) {
    warnings.push(`Invalid or missing amount on ${p.missingAmountPercent}% of parsed rows.`);
  }
  if (p.missingDatePercent > WARN_THRESHOLDS.missingDate) {
    warnings.push(`Date missing on ${p.missingDatePercent}% of parsed rows — trend analysis will be limited.`);
  }
  if (p.missingPaymentMethodPercent > WARN_THRESHOLDS.missingPaymentMethod) {
    warnings.push(`Payment method missing on ${p.missingPaymentMethodPercent}% of parsed rows.`);
  }
  if (p.duplicateRowsPercent > WARN_THRESHOLDS.duplicateRows) {
    warnings.push(`Duplicate rows detected on ${p.duplicateRowsPercent}% of parsed rows (same merchant, amount, and date).`);
  }
  if (p.invalidDatePercent > WARN_THRESHOLDS.invalidDate) {
    warnings.push(`Invalid or future dates on ${p.invalidDatePercent}% of parsed rows.`);
  }
  if (p.invalidAmountPercent > WARN_THRESHOLDS.invalidAmount) {
    warnings.push(`Invalid amounts (≤0 or NaN) on ${p.invalidAmountPercent}% of parsed rows.`);
  }
  if (metrics.skippedRowCount > 0 && pct(metrics.skippedRowCount, metrics.totalRowsUploaded) > WARN_THRESHOLDS.skippedRows) {
    warnings.push(
      `${metrics.skippedRowCount} of ${metrics.totalRowsUploaded} rows were skipped during parsing (${pct(metrics.skippedRowCount, metrics.totalRowsUploaded)}%).`
    );
  }
  if (p.usableRowsPercent < 70) {
    warnings.push(
      `Only ${p.usableRowsPercent}% of parsed rows meet ML training field requirements (grade: ${metrics.qualityGrade}).`
    );
  } else if (p.usableRowsPercent < 90) {
    warnings.push(
      `${p.usableRowsPercent}% of parsed rows are ML-training usable (grade: ${metrics.qualityGrade}) — review gaps before supervised modeling.`
    );
  }

  return warnings;
}

/**
 * @param {object} params
 * @param {object[]} params.transactions - normalized transactions
 * @param {object[]} [params.rawRows] - source rows (same order as ingest, incl. skipped indices)
 * @param {number} params.rowCount - total uploaded rows
 * @param {number} params.skippedRowCount
 * @param {object} params.fieldMap
 * @param {string} [params.chargebackMode]
 */
function buildDataQualityReport({
  transactions = [],
  rawRows = [],
  rowCount = 0,
  skippedRowCount = 0,
  fieldMap = {},
  chargebackMode = "inferred"
}) {
  const rowsSuccessfullyParsed = transactions.length;
  const totalRowsUploaded = rowCount;
  const now = Date.now();
  const futureGrace = T.statisticalDetection.futureTimestampGraceMs;

  let missingMerchantCount = 0;
  let missingCountryCount = 0;
  let missingAmountCount = 0;
  let missingDateCount = 0;
  let missingPaymentMethodCount = 0;
  let missingChargebackLabelCount = 0;
  let invalidDateCount = 0;
  let invalidAmountCount = 0;
  let mlTrainingUsableCount = 0;

  transactions.forEach(t => {
    const rawRow = rawRows[t._index] ?? rawRows[t._index ?? 0] ?? null;

    if (!t.merchant || t.merchant === "Unknown Merchant") missingMerchantCount++;
    if (!t.country || t.country === "Unknown") missingCountryCount++;
    if (!Number.isFinite(t.amount) || t.amount <= 0) {
      missingAmountCount++;
      invalidAmountCount++;
    }
    if (!t.method || t.method === "Unknown") missingPaymentMethodCount++;

    const dateInfo = parseRawDate(rawRow, fieldMap);
    if (dateInfo.missing) missingDateCount++;
    if (dateInfo.invalid || t.timestamp > now + futureGrace) invalidDateCount++;

    if (!resolveTransactionLabel(t).labeled && !rowHasChargebackLabel(rawRow, fieldMap)) {
      missingChargebackLabelCount++;
    }

    if (isMlTrainingUsable(t, rawRow, fieldMap)) mlTrainingUsableCount++;
  });

  const duplicateRowsCount = countDuplicateRows(transactions);
  const mlTrainingUsablePercent = pct(mlTrainingUsableCount, rowsSuccessfullyParsed);
  const usableRowsPercent = mlTrainingUsablePercent;
  const qualityGrade = gradeFromUsablePercent(usableRowsPercent);

  const percents = {
    missingMerchantPercent: pct(missingMerchantCount, rowsSuccessfullyParsed),
    missingCountryPercent: pct(missingCountryCount, rowsSuccessfullyParsed),
    missingAmountPercent: pct(missingAmountCount, rowsSuccessfullyParsed),
    missingDatePercent: pct(missingDateCount, rowsSuccessfullyParsed),
    missingPaymentMethodPercent: pct(missingPaymentMethodCount, rowsSuccessfullyParsed),
    missingChargebackLabelPercent: pct(missingChargebackLabelCount, rowsSuccessfullyParsed),
    duplicateRowsPercent: pct(duplicateRowsCount, rowsSuccessfullyParsed),
    invalidDatePercent: pct(invalidDateCount, rowsSuccessfullyParsed),
    invalidAmountPercent: pct(invalidAmountCount, rowsSuccessfullyParsed),
    usableRowsPercent
  };

  const metrics = {
    totalRowsUploaded,
    rowsSuccessfullyParsed,
    skippedRowCount,
    missingMerchantCount,
    missingCountryCount,
    missingAmountCount,
    missingDateCount,
    missingPaymentMethodCount,
    missingChargebackLabelCount,
    duplicateRowsCount,
    invalidDateCount,
    invalidAmountCount,
    mlTrainingUsableCount,
    mlTrainingUsablePercent,
    usableRowsPercent,
    qualityGrade,
    chargebackMode,
    ...percents
  };

  const warnings = buildWarnings(metrics, percents);

  return {
    ...metrics,
    warnings,
    gradingNote: "qualityGrade and usableRowsPercent use ML-training-usable rows / rowsSuccessfullyParsed (≥90% HIGH, 70–89% MEDIUM, <70% LOW)."
  };
}

module.exports = {
  buildDataQualityReport,
  countDuplicateRows,
  rowHasChargebackLabel,
  classifyChargebackValue,
  isExplicitChargebackColumn
};
