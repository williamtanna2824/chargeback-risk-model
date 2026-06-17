/**
 * ============================================================
 * COINFLOW CHARGEBACK RISK INTELLIGENCE ENGINE
 * Backend v1.0 — Built for Coinflow by William Tanna
 * ============================================================
 *
 * ARCHITECTURE:
 *   Layer 1 — Data Ingestion & Normalization
 *   Layer 2 — Math Integrity Checks
 *   Layer 3 — Rule-Based Risk Scoring
 *   Layer 4 — Claude AI Intelligence
 *   Layer 5 — Final Report Assembly
 *
 * USAGE (Node.js):
 *   const engine = new ChargebackRiskEngine({ apiKey: "your-anthropic-key" });
 *   const report = await engine.analyze(rawData);
 *
 * USAGE (Browser with Claude.ai API passthrough):
 *   const engine = new ChargebackRiskEngine();
 *   const report = await engine.analyze(rawData);
 * ============================================================
 */

const { loadLocalEnv } = require("./env");
const { normalizeCountry: normalizeCountryIso, formatCountryDisplay } = require("./countries");
const { inferCardNetwork } = require("./reason-codes");
const {
  normalizeCardBin: normalizeCardBinValue,
  detectFieldMap,
  computeBinStats
} = require("./field-detection");
const {
  runReasonNetworkValidation,
  runDisputeConsistencyChecks,
  runMerchantVelocityClustering,
  runSettlementLagChecks
} = require("./integrity-rules");
const T = require("./config/risk-thresholds");
const { calculateRoi } = require("./roi-calculator");
const { buildDataQualityReport, countDuplicateRows } = require("./data-quality-report");
const { buildThresholdSimulation } = require("./threshold-simulator");
const { getCountryRisk } = require("./country-risk");
const { buildCountryIntelligence, buildCountryRiskIntelligenceReport, dataProvenanceNote } = require("./country-intelligence");
const {
  buildValidationMetrics,
  resolveTransactionLabel,
  parseBinaryLabel,
  isStrictChargebackFlagColumn
} = require("./validation-metrics");

class ChargebackRiskEngine {
  constructor(options = {}) {
    loadLocalEnv();

    // Allow disabling the AI narrative entirely (e.g. local/offline use) so
    // analysis returns instantly with heuristic + country intelligence results.
    const aiDisabled = /^(1|true|yes)$/i.test(String(process.env.COINFLOW_DISABLE_AI || ""));
    this.apiKey = aiDisabled ? null : (
      options.apiKey ||
      (typeof process !== "undefined" ? process.env.ANTHROPIC_API_KEY : null) ||
      null
    );
    this.apiEndpoint = "https://api.anthropic.com/v1/messages";
    this.model =
      options.model ||
      process.env.ANTHROPIC_MODEL ||
      "claude-haiku-4-5-20251001";
    this.aiTimeoutMs = Number(process.env.COINFLOW_AI_TIMEOUT_MS || options.aiTimeoutMs || 45000);

    this.thresholds = T;
    this.METHOD_RISK = T.methodRisk;
    this.AMOUNT_THRESHOLDS = T.amountTiersUsd;
    this.VELOCITY_WINDOW_MS = T.velocityRules.windowMs;
    this.VELOCITY_THRESHOLD = T.velocityRules.burstMinTxnCount;
    this.ZSCORE_THRESHOLD = T.statisticalDetection.zScoreThreshold;
    this.ROUND_NUMBER_AMOUNTS = T.statisticalDetection.roundNumberAmounts;
    this.MIN_MERCHANT_BASELINE_TXNS = T.merchantAnalysis.minBaselineTxns;
    this.MIN_TREND_PERIOD_TXNS = T.merchantAnalysis.minTrendPeriodTxns;
    this.MIN_COUNTRY_TREND_TXNS = T.merchantAnalysis.minCountryTrendTxns;
    this.DISPUTE_WINDOW_DAYS = T.disputeRules.windowDays;
    this.chargebackMode = "inferred";
  }

  // ============================================================
  // PUBLIC: Preflight validation (no scoring / AI)
  // ============================================================
  preflight(rawData, options = {}) {
    this.chargebackMode = options.chargebackMode || "inferred";

    const ingestionResult = this._ingest(rawData, options);
    if (!ingestionResult.success) return { error: ingestionResult.error };

    const { transactions, fieldMap, ingestionWarnings, rowCount, skippedRowCount, rawRows } = ingestionResult;
    const dataQualityReport = buildDataQualityReport({
      transactions,
      rawRows,
      rowCount,
      skippedRowCount,
      fieldMap,
      chargebackMode: this.chargebackMode
    });
    const dataCoverage = this._buildDataCoverage(fieldMap);
    const datasetQuality = this._assessDatasetQuality(transactions, fieldMap, ingestionWarnings, rowCount, skippedRowCount);
    const chargebackPreview = this._buildChargebackPreview(transactions, fieldMap);
    const confidence = this._calculateConfidence({
      transactions,
      fieldMap,
      dataCoverage,
      datasetQuality,
      chargebackPreview,
      aiStatus: "skipped"
    });

    const hasErrors = datasetQuality.some(item => item.severity === "error");
    const binStats = computeBinStats(transactions, fieldMap);

    return {
      fieldMap,
      binStats,
      rowCount,
      parsedRowCount: transactions.length,
      skippedRowCount,
      dataQualityReport,
      sampleRows: transactions.slice(0, 3).map(t => ({
        id: t.id,
        merchant: t.merchant,
        country: t.country,
        countryDisplay: t.countryDisplay,
        amount: t.amount,
        date: t.date,
        cardBin: t.cardBin,
        cardNetwork: t.cardNetwork,
        chargeback: t.chargeback,
        chargebackSignal: t.chargebackSignal
      })),
      chargebackPreview,
      datasetQuality,
      dataCoverage,
      ingestionWarnings,
      canAnalyze: !hasErrors && transactions.length > 0,
      requiresConfirmation: datasetQuality.some(item => item.severity === "warning"),
      confidence: confidence.level,
      confidenceReasons: confidence.reasons,
      chargebackMode: this.chargebackMode
    };
  }

  // ============================================================
  // PUBLIC: Main entry point
  // ============================================================
  async analyze(rawData, options = {}) {
    const startTime = Date.now();
    this.chargebackMode = options.chargebackMode || "inferred";

    // Layer 1: Ingest + Normalize
    const ingestionResult = this._ingest(rawData, options);
    if (!ingestionResult.success) return { error: ingestionResult.error };

    const { transactions, fieldMap, ingestionWarnings, rowCount, skippedRowCount, rawRows } = ingestionResult;
    const dataQualityReport = buildDataQualityReport({
      transactions,
      rawRows,
      rowCount,
      skippedRowCount,
      fieldMap,
      chargebackMode: this.chargebackMode
    });

    // Layer 2: Math Integrity Checks
    const dataCoverage = this._buildDataCoverage(fieldMap);
    const integrityReport = this._runIntegrityChecks(transactions);
    const merchantVelocityReport = runMerchantVelocityClustering(transactions, {
      minMerchantTxns: this.MIN_MERCHANT_BASELINE_TXNS
    });
    integrityReport.velocityViolations = merchantVelocityReport.velocityViolations;
    integrityReport.summary.velocityViolations = merchantVelocityReport.velocityViolations.length;

    const disputeConsistency = runDisputeConsistencyChecks(transactions);
    const reasonNetworkReport = runReasonNetworkValidation(transactions);
    const settlementLagReport = runSettlementLagChecks(transactions);

    const merchantBaselineReport = this._runMerchantBaselineAnalysis(transactions);
    const timeSeriesReport = this._runTimeSeriesAnalysis(transactions);
    const optionalSignalsReport = this._runOptionalSignalAnalysis(transactions, dataCoverage);
    const reasonCodeReport = this._runReasonCodeAnalysis(transactions);
    reasonCodeReport.networkValidation = reasonNetworkReport;

    // Country intelligence index (region baseline + dynamic country/method risk).
    // Built from the full transaction set so each transaction can be scored against it.
    const countryIntelligence = buildCountryIntelligence(transactions);

    const analytics = {
      dataCoverage,
      merchantBaselineReport,
      timeSeriesReport,
      optionalSignalsReport,
      reasonCodeReport,
      merchantVelocityReport,
      disputeConsistency,
      disputeWindowReport: disputeConsistency.disputeWindow,
      settlementLagReport,
      reasonNetworkReport,
      countryIntelligence
    };

    // Layer 3: Rule-Based Risk Scoring
    const scoredTransactions = this._scoreAll(transactions, integrityReport, analytics);

    // Layer 4: Claude AI Intelligence
    const aiInsights = await this._runClaudeAnalysis(scoredTransactions, analytics, integrityReport);

    // Layer 5: Merge AI insights + assemble final report
    const finalTransactions = this._mergeAIInsights(scoredTransactions, aiInsights);
    const datasetQuality = this._assessDatasetQuality(transactions, fieldMap, ingestionWarnings, rowCount, skippedRowCount);
    const chargebackPreview = this._buildChargebackPreview(transactions, fieldMap);
    const confidence = this._calculateConfidence({
      transactions,
      fieldMap,
      dataCoverage,
      datasetQuality,
      chargebackPreview,
      aiStatus: aiInsights.status,
      analytics
    });

    const thresholdSimulation = buildThresholdSimulation(finalTransactions, { fieldMap });
    const validationMetrics = buildValidationMetrics(finalTransactions, {
      scoreThreshold: options.scoreThreshold,
      fieldMap
    });

    const report = this._assembleReport(finalTransactions, integrityReport, aiInsights, {
      processingTimeMs: Date.now() - startTime,
      ingestionWarnings,
      fieldMap,
      analytics,
      datasetQuality,
      chargebackPreview,
      confidence,
      chargebackMode: this.chargebackMode,
      dataQualityReport,
      thresholdSimulation,
      validationMetrics
    });

    return { ...report, dataQualityReport, validationMetrics };
  }

  // ============================================================
  // LAYER 1: Data Ingestion & Normalization
  // ============================================================
  _ingest(rawData, options = {}) {
    let rows = [];
    const warnings = [];

    // Accept array, object with array, or CSV string
    try {
      if (typeof rawData === "string") {
        // CSV parsing
        rows = this._parseCSV(rawData);
        warnings.push("Input detected as CSV — parsed automatically");
      } else if (Array.isArray(rawData)) {
        rows = rawData;
      } else if (typeof rawData === "object" && rawData !== null) {
        // Try to find the array inside the object
        const arrayKey = Object.keys(rawData).find(k => Array.isArray(rawData[k]));
        if (arrayKey) {
          rows = rawData[arrayKey];
          warnings.push(`Data extracted from key: "${arrayKey}"`);
        } else {
          rows = [rawData]; // Single transaction object
        }
      } else {
        return { success: false, error: "Unsupported data format. Provide an Array, Object, or CSV string." };
      }

      if (!rows.length) return { success: false, error: "Dataset is empty." };

      // Field map — auto-detect column names with sample validation (e.g. BIN)
      const detectedFieldMap = detectFieldMap(rows);
      const fieldMap = {
        ...detectedFieldMap,
        ...(options.fieldMapOverrides || {})
      };

      // Normalize each row
      const transactions = rows
        .map((row, i) => this._normalizeRow(row, fieldMap, i))
        .filter(t => t !== null);

      const skipped = rows.length - transactions.length;
      if (skipped > 0) warnings.push(`${skipped} rows skipped due to missing critical fields.`);

      return {
        success: true,
        transactions,
        rawRows: rows,
        fieldMap,
        ingestionWarnings: warnings,
        rowCount: rows.length,
        skippedRowCount: skipped
      };
    } catch (err) {
      return { success: false, error: `Ingestion failed: ${err.message}` };
    }
  }

  _parseCSV(csvString) {
    const rows = [];
    let row = [];
    let value = "";
    let inQuotes = false;

    for (let i = 0; i < csvString.length; i++) {
      const char = csvString[i];
      const next = csvString[i + 1];

      if (char === '"' && inQuotes && next === '"') {
        value += '"';
        i++;
      } else if (char === '"') {
        inQuotes = !inQuotes;
      } else if (char === "," && !inQuotes) {
        row.push(value.trim());
        value = "";
      } else if ((char === "\n" || char === "\r") && !inQuotes) {
        if (char === "\r" && next === "\n") i++;
        row.push(value.trim());
        if (row.some(cell => cell !== "")) rows.push(row);
        row = [];
        value = "";
      } else {
        value += char;
      }
    }

    row.push(value.trim());
    if (row.some(cell => cell !== "")) rows.push(row);
    if (!rows.length) return [];

    const headers = rows[0].map(h => h.replace(/^"|"$/g, "").trim());
    return rows.slice(1).map(values =>
      Object.fromEntries(headers.map((h, i) => [h, (values[i] || "").replace(/^"|"$/g, "").trim()]))
    );
  }

  _detectFieldMap(rows) {
    return detectFieldMap(Array.isArray(rows) ? rows : [rows]);
  }

  _normalizeKey(key) {
    return String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  _normalizeRow(row, fieldMap, index) {
    try {
      const get = (field) => fieldMap[field] ? row[fieldMap[field]] : undefined;

      const amount = parseFloat(String(get("amount") || "0").replace(/[^0-9.-]/g, ""));
      if (isNaN(amount)) return null;

      const rawDate = get("date");
      const parsedDate = rawDate ? new Date(rawDate) : new Date();
      const validDate = isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

      const rawSettled = get("settledAt");
      const parsedSettled = rawSettled ? new Date(rawSettled) : null;
      const validSettled = parsedSettled && !isNaN(parsedSettled.getTime()) ? parsedSettled : null;

      const rawDisputeDate = get("disputeDate");
      const parsedDispute = rawDisputeDate ? new Date(rawDisputeDate) : null;
      const validDispute = parsedDispute && !isNaN(parsedDispute.getTime()) ? parsedDispute : null;

      const countryNorm = this._normalizeCountry(get("country"));
      const issuerNorm = this._normalizeOptionalCountry(get("issuerCountry"));
      const ipCountryNorm = this._normalizeOptionalCountry(get("ipCountry"));

      const binResult = normalizeCardBinValue(get("cardBin"));
      const refundRaw = get("refundAmount");
      const refundAmount = refundRaw !== undefined && refundRaw !== ""
        ? parseFloat(String(refundRaw).replace(/[^0-9.-]/g, ""))
        : null;

      const chargebackInfo = this._detectChargeback(row, fieldMap);
      const chargebackReasonCode = String(get("chargebackReasonCode") || "").trim() || null;
      const chargebackReason = chargebackInfo.reason || String(get("chargebackReason") || "").trim() || null;
      const reasonForCategory = chargebackReasonCode || chargebackReason;

      const daysToDisputeRaw = get("daysToDispute");
      const daysToDispute = daysToDisputeRaw !== undefined && daysToDisputeRaw !== ""
        ? parseInt(String(daysToDisputeRaw).replace(/[^\d.-]/g, ""), 10)
        : null;

      const velocityRaw = get("velocity24h");
      const velocity24h = velocityRaw !== undefined && velocityRaw !== ""
        ? parseFloat(String(velocityRaw).replace(/[^\d.-]/g, ""))
        : null;
      const integrityFlags = chargebackInfo.isChargeback ? ["CHARGEBACK_REPORTED"] : [];

      return {
        _index:     index,
        id:         get("id") || `TXN-${String(index + 1).padStart(4, "0")}`,
        merchantId: String(get("merchantId") || "").trim() || null,
        merchant:   String(get("merchant") || "Unknown Merchant").trim(),
        country:    countryNorm.name,
        countryCode: countryNorm.code,
        countryDisplay: formatCountryDisplay(countryNorm.code, countryNorm.name),
        amount:     amount,
        currency:   String(get("currency") || "USD").trim().toUpperCase(),
        method:     String(get("method") || "Unknown").trim(),
        cardNetwork: String(get("cardNetwork") || "").trim() || null,
        date:       validDate.toISOString().split("T")[0],
        timestamp:  validDate.getTime(),
        settledAt:  validSettled ? validSettled.toISOString().split("T")[0] : null,
        settledTimestamp: validSettled ? validSettled.getTime() : null,
        disputeDate: validDispute ? validDispute.toISOString().split("T")[0] : null,
        disputeTimestamp: validDispute ? validDispute.getTime() : null,
        chargeback: chargebackInfo.isChargeback,
        chargebackExplicit: chargebackInfo.detectionType === "explicit_column" ||
          chargebackInfo.detectionType === "chargeback_flag",
        chargebackLabelSource: chargebackInfo.detectionType || null,
        chargebackSignal: chargebackInfo.signal,
        groundTruthActual: parseBinaryLabel(get("groundTruthLabel")),
        chargebackReason,
        chargebackReasonCode,
        chargebackReasonCategory: this._normalizeChargebackReason(reasonForCategory),
        fraudType: String(get("fraudType") || "").trim() || null,
        daysToDispute: Number.isFinite(daysToDispute) ? daysToDispute : null,
        velocity24h: Number.isFinite(velocity24h) ? velocity24h : null,
        disputeOutcome: String(get("disputeOutcome") || "").trim() || null,
        refundAmount: Number.isFinite(refundAmount) ? refundAmount : null,
        isRefunded: this._parseBoolean(get("isRefunded")),
        customerId: String(get("customerId") || "").trim() || null,
        email: String(get("email") || "").trim().toLowerCase() || null,
        cardBin: binResult ? binResult.bin : null,
        cardBinLength: binResult ? binResult.length : null,
        issuerCountry: issuerNorm ? issuerNorm.name : null,
        issuerCountryCode: issuerNorm ? issuerNorm.code : null,
        ipCountry: ipCountryNorm ? ipCountryNorm.name : null,
        ipCountryCode: ipCountryNorm ? ipCountryNorm.code : null,
        ipAddress: String(get("ipAddress") || "").trim() || null,
        deviceId: String(get("deviceId") || "").trim() || null,
        // Placeholders filled by later layers
        integrityFlags,
        advancedFlags: [],
        riskScore:  0,
        heuristicRiskScore: 0,
        riskLevel:  "PENDING",
        riskBreakdown: {},
        triggeredRules: [],
        aiReason:   null,
      };
    } catch {
      return null;
    }
  }

  _detectChargeback(row, fieldMap) {
    const reasonValue = fieldMap.chargebackReason ? row[fieldMap.chargebackReason] : undefined;
    const reasonText = reasonValue ? String(reasonValue).trim() : null;

    if (fieldMap.chargeback && isStrictChargebackFlagColumn(fieldMap.chargeback)) {
      return {
        isChargeback: this._parseChargebackFlag(row[fieldMap.chargeback]),
        signal: fieldMap.chargeback,
        reason: reasonText,
        detectionType: "chargeback_flag"
      };
    }

    const explicitValue = fieldMap.chargeback ? row[fieldMap.chargeback] : undefined;
    const explicitColumn = fieldMap.chargeback && this._isExplicitChargebackColumn(fieldMap.chargeback);
    if (explicitColumn) {
      const explicit = this._classifyChargebackValue(explicitValue);
      return {
        isChargeback: explicit === true,
        signal: fieldMap.chargeback,
        reason: reasonText,
        detectionType: "explicit_column"
      };
    }

    if (fieldMap.chargeback) {
      const classified = this._classifyChargebackValue(explicitValue);
      if (classified !== null) {
        return {
          isChargeback: classified === true,
          signal: fieldMap.chargeback,
          reason: reasonText,
          detectionType: "explicit_column"
        };
      }
    }

    const outcomeValue = fieldMap.disputeOutcome ? row[fieldMap.disputeOutcome] : undefined;
    const outcomeChargeback = this._classifyDisputeStatusAsChargeback(outcomeValue);
    if (outcomeChargeback !== null) {
      return {
        isChargeback: outcomeChargeback,
        signal: fieldMap.disputeOutcome || null,
        reason: reasonValue ? String(reasonValue).trim() : null,
        detectionType: "dispute_status_column"
      };
    }

    const reason = this._classifyChargebackValue(reasonValue);
    if (reason === true) {
      return {
        isChargeback: true,
        signal: fieldMap.chargebackReason || null,
        reason: String(reasonValue).trim(),
        detectionType: "reason_column"
      };
    }

    if (this.chargebackMode === "strict" || fieldMap.chargeback || fieldMap.groundTruthLabel) {
      return {
        isChargeback: false,
        signal: null,
        reason: reasonText,
        detectionType: fieldMap.chargeback ? "explicit_column_unlabeled" : "strict_mode_no_match"
      };
    }

    const chargebackLikeValues = Object.entries(row)
      .filter(([key]) => {
        const k = this._normalizeKey(key);
        // Descriptive "type/category" columns (e.g. fraud_type) describe the KIND
        // of activity, not whether a chargeback occurred — never infer from them.
        if (/(type|category|class|pattern)/.test(k)) return false;
        return /(chargeback|dispute|fraud|refund|reversal|returned|reason|status|outcome)/.test(k);
      })
      // Use VALUES only — including the key name here would let a column called
      // "fraud_type" inject the word "fraud" and flip every row to a chargeback.
      .map(([, value]) => String(value ?? "").trim())
      .filter(Boolean)
      .join(" | ");

    return {
      isChargeback: this._classifyChargebackValue(chargebackLikeValues) === true,
      signal: chargebackLikeValues || null,
      reason: reasonValue ? String(reasonValue).trim() : null,
      detectionType: chargebackLikeValues ? "inferred_from_row" : "none"
    };
  }

  _isExplicitChargebackColumn(columnName) {
    if (!columnName) return false;
    const normalized = this._normalizeKey(columnName);
    if (/(reason|code)/.test(normalized)) return false;
    const inferredPatterns = ["status", "outcome"];
    if (inferredPatterns.some(pattern => normalized.includes(pattern))) return false;
    // Any column whose name contains "chargeback" is an explicit boolean label
    // (e.g. chargeback, chargeback_flag, is_chargeback, has_chargeback, chargeback_label).
    if (normalized.includes("chargeback")) return true;
    const explicitPatterns = [
      "ischargeback", "haschargeback", "disputed", "isdisputed", "fraud", "fraudulent", "reversed"
    ];
    return explicitPatterns.some(pattern => normalized.includes(pattern));
  }

  _classifyDisputeStatusAsChargeback(value) {
    const v = String(value ?? "").trim().toLowerCase();
    if (!v) return null;
    // Merchant-favorable / non-loss outcomes are NOT realized chargebacks.
    // (won representment, reversed-in-favor, merchandise returns)
    if (/won|representment.?won|reversed|returned/.test(v)) return false;
    if (/lost|open|pending|under.?review|in.?progress|disputed|chargeback/.test(v)) return true;
    if (/none|na|n\/a|closed.?no.?cb|not.?disputed/.test(v)) return false;
    return null;
  }

  _buildChargebackPreview(transactions, fieldMap) {
    const chargebackRows = transactions.filter(t => t.chargeback);
    const chargebackColumn = fieldMap.chargeback || null;
    const usesInferredColumn = chargebackColumn && !this._isExplicitChargebackColumn(chargebackColumn);

    return {
      totalChargebacks: chargebackRows.length,
      chargebackRatePercent: transactions.length
        ? parseFloat((chargebackRows.length / transactions.length * 100).toFixed(2))
        : 0,
      chargebackColumn,
      usesInferredColumn,
      detectionMode: this.chargebackMode,
      examples: chargebackRows.slice(0, 5).map(t => ({
        id: t.id,
        merchant: t.merchant,
        amount: t.amount,
        date: t.date,
        signal: t.chargebackSignal,
        reason: t.chargebackReason
      }))
    };
  }

  _assessDatasetQuality(transactions, fieldMap, ingestionWarnings, rowCount, skippedRowCount) {
    const issues = [];
    const addIssue = (severity, code, message) => issues.push({ severity, code, message });

    if (!fieldMap.amount) addIssue("error", "MISSING_AMOUNT", "No amount column detected.");
    if (!fieldMap.merchant) addIssue("error", "MISSING_MERCHANT", "No merchant column detected.");
    if (!fieldMap.date) addIssue("warning", "MISSING_DATE", "No date column detected — trend analysis will be limited.");

    if (transactions.length === 0) addIssue("error", "NO_VALID_ROWS", "No valid transaction rows could be parsed.");
    if (rowCount > 0 && skippedRowCount / rowCount > 0.25) {
      addIssue("warning", "HIGH_SKIP_RATIO", `${skippedRowCount} of ${rowCount} rows were skipped during parsing.`);
    }
    if (transactions.length > 0 && transactions.length < 20) {
      addIssue("warning", "SMALL_DATASET", `Only ${transactions.length} transactions — results may be low confidence.`);
    }

    const merchants = new Set(transactions.map(t => t.merchant));
    if (merchants.size < 2) addIssue("warning", "SINGLE_MERCHANT", "Dataset contains only one merchant.");

    const dates = new Set(transactions.map(t => t.date));
    if (dates.size < 2) addIssue("warning", "SHORT_DATE_SPAN", "Dataset spans fewer than 2 distinct dates.");

    const binStats = computeBinStats(transactions, fieldMap);
    if (fieldMap.cardBin && binStats.parseRatePercent < 60) {
      addIssue("warning", "BIN_LOW_PARSE_RATE", `BIN column "${fieldMap.cardBin}" mapped but only ${binStats.parseRatePercent}% of rows parsed to valid 6–8 digit BINs.`);
    }
    if (!fieldMap.cardBin) {
      addIssue("warning", "BIN_COLUMN_MISSING", "No BIN / card_bin column detected.");
    } else {
      addIssue("warning", "BIN_COLUMN_DETECTED", `BIN column mapped to "${fieldMap.cardBin}" (${binStats.parseRatePercent}% parse rate).`);
    }

    if (!fieldMap.chargeback && !fieldMap.chargebackReason) {
      addIssue("warning", "NO_CHARGEBACK_COLUMN", "No explicit chargeback or dispute column detected.");
    } else if (fieldMap.chargeback && !this._isExplicitChargebackColumn(fieldMap.chargeback)) {
      addIssue("warning", "INFERRED_CHARGEBACK_COLUMN", `Chargebacks inferred from "${fieldMap.chargeback}" — review before trusting counts.`);
    }

    if (transactions.length > 1) {
      const chargebackCount = transactions.filter(t => t.chargeback === true).length;
      const isExplicitLabel = fieldMap.chargeback && (
        this._isExplicitChargebackColumn(fieldMap.chargeback) ||
        isStrictChargebackFlagColumn(fieldMap.chargeback)
      );
      const strictFlagColumn = fieldMap.chargeback && isStrictChargebackFlagColumn(fieldMap.chargeback);
      if (chargebackCount === transactions.length && !isExplicitLabel) {
        addIssue(
          "error",
          "ALL_POSITIVE_LABELS",
          `All ${transactions.length} rows were classified as chargebacks without a trusted chargeback_flag column — likely a label-parsing issue. Counts are not trustworthy.`
        );
      } else if (chargebackCount === transactions.length && isExplicitLabel) {
        const labelHint = strictFlagColumn ? "chargeback_flag=1" : `via "${fieldMap.chargeback}"`;
        addIssue(
          "warning",
          "ALL_POSITIVE_LABELS",
          `All ${transactions.length} rows are labeled as chargebacks (${labelHint}). Confirm this dataset is intentionally 100% positive.`
        );
      }
    }

    const amounts = transactions.map(t => t.amount);
    if (amounts.length > 1 && new Set(amounts).size === 1) {
      addIssue("warning", "IDENTICAL_AMOUNTS", "All transaction amounts are identical.");
    }

    const defaultedDates = transactions.filter(t => !fieldMap.date).length;
    if (fieldMap.date && defaultedDates > 0) {
      addIssue("warning", "INVALID_DATES", "Some rows had invalid or missing dates.");
    }

    (ingestionWarnings || []).forEach(warning => {
      addIssue("warning", "INGESTION", warning);
    });

    return issues;
  }

  _calculateConfidence(context) {
    const reasons = [];
    let score = 100;

    const { transactions, fieldMap, dataCoverage, datasetQuality, chargebackPreview, aiStatus, analytics } = context;
    const warnings = (datasetQuality || []).filter(item => item.severity === "warning").length;
    const errors = (datasetQuality || []).filter(item => item.severity === "error").length;

    if (errors > 0) { score -= 40; reasons.push("Dataset has blocking quality errors."); }
    if (warnings > 0) { score -= warnings * 8; reasons.push(`${warnings} dataset quality warning(s).`); }
    if ((transactions || []).length < 20) { score -= 15; reasons.push("Small dataset size."); }

    const merchants = new Set((transactions || []).map(t => t.merchant));
    if (merchants.size < 2) { score -= 10; reasons.push("Only one merchant in dataset."); }

    const dates = new Set((transactions || []).map(t => t.date));
    if (dates.size < 2) { score -= 10; reasons.push("Limited date history for trend analysis."); }

    if (chargebackPreview?.usesInferredColumn) {
      score -= 12;
      reasons.push("Chargebacks inferred from a non-explicit status column.");
    }
    if (!fieldMap?.chargeback && !fieldMap?.chargebackReason) {
      score -= 10;
      reasons.push("No chargeback/dispute column mapped.");
    }

    const missingSignals = dataCoverage?.missingSignals || [];
    if (missingSignals.includes("chargebackReasons")) { score -= 5; reasons.push("Reason codes unavailable."); }
    if (missingSignals.includes("binIntelligence")) { score -= 3; }
    if (missingSignals.includes("identityFingerprinting")) { score -= 3; }

    if (aiStatus === "failed") { score -= 15; reasons.push("AI analysis failed — rules-only results shown."); }
    if (aiStatus === "skipped") { score -= 5; reasons.push("AI analysis not run."); }

    const insufficientBaselines = (analytics?.merchantBaselineReport?.merchants || [])
      .filter(m => m.insufficientSample).length;
    if (insufficientBaselines > 0) {
      score -= 5;
      reasons.push("Some merchant baselines had insufficient history.");
    }

    score = Math.max(0, Math.min(100, score));
    let level = "HIGH";
    if (score < 70) level = "MEDIUM";
    if (score < 45) level = "LOW";

    return { level, score, reasons };
  }

  _classifyChargebackValue(value) {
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

  _parseBoolean(value) {
    if (value === true || value === 1) return true;
    if (value === false || value === 0) return false;
    const v = String(value ?? "").trim().toLowerCase();
    if (["true", "yes", "1", "y"].includes(v)) return true;
    if (["false", "no", "0", "n"].includes(v)) return false;
    return null;
  }

  /** Strict chargeback_flag: only 1 / true counts; missing or 0 is not a chargeback. */
  _parseChargebackFlag(value) {
    const parsed = parseBinaryLabel(value);
    return parsed === 1;
  }

  _normalizeCountry(value) {
    return normalizeCountryIso(value);
  }

  _normalizeOptionalCountry(value) {
    if (value === undefined || value === null || String(value).trim() === "") return null;
    return normalizeCountryIso(value);
  }

  _normalizeCardBin(value) {
    const result = normalizeCardBinValue(value);
    return result ? result.bin : null;
  }

  _normalizeChargebackReason(value) {
    const raw = String(value ?? "").trim();
    const normalized = raw.toLowerCase();
    if (!normalized) return "UNKNOWN";

    if (/^\d{1,2}$/.test(raw)) {
      const n = parseInt(raw, 10);
      if ([37, 62, 83, 57, 72, 77, 96].includes(n)) return "UNAUTHORIZED_OR_FRAUD";
      if ([53, 85].includes(n)) return "ITEM_NOT_RECEIVED";
      if ([41, 42, 50, 54, 55, 75, 80].includes(n)) return "REFUND_OR_CANCELLATION";
      if ([30, 46, 60, 70, 71, 73, 74, 79, 82, 86, 97, 98, 99].includes(n)) return "PROCESSING_ERROR";
      return "OTHER";
    }

    if (/(10\.4|4837|fraud|unauthori[sz]ed|stolen|counterfeit|not recognized|no cardholder authorization)/i.test(normalized)) {
      return "UNAUTHORIZED_OR_FRAUD";
    }
    if (/(13\.1|4855|not received|merchandise not received|services not provided|item not received)/i.test(normalized)) {
      return "ITEM_NOT_RECEIVED";
    }
    if (/(13\.3|4853|not as described|defective|quality|product unacceptable)/i.test(normalized)) {
      return "PRODUCT_OR_SERVICE_ISSUE";
    }
    if (/(12\.6|4834|duplicate|paid by other means|processing error|incorrect amount)/i.test(normalized)) {
      return "PROCESSING_ERROR";
    }
    if (/(credit not processed|refund|cancelled|canceled|subscription)/i.test(normalized)) {
      return "REFUND_OR_CANCELLATION";
    }
    if (/(friendly|buyer remorse|recognized|family member)/i.test(normalized)) {
      return "FRIENDLY_FRAUD";
    }
    return "OTHER";
  }

  _buildDataCoverage(fieldMap) {
    const signalDefinitions = {
      coreTransaction: ["id", "merchant", "country", "amount", "currency", "method", "date", "chargeback"],
      merchantHistory: ["merchant", "date", "amount", "chargeback"],
      chargebackReasons: ["chargebackReason", "chargebackReasonCode"],
      binIntelligence: ["cardBin", "issuerCountry"],
      identityFingerprinting: ["customerId", "email", "ipAddress", "deviceId"]
    };

    const coverage = {};
    Object.entries(signalDefinitions).forEach(([signal, fields]) => {
      const presentFields = fields.filter(field => Boolean(fieldMap[field]));
      let available = presentFields.length > 0;
      if (signal === "binIntelligence") {
        available = Boolean(fieldMap.cardBin);
      }
      coverage[signal] = {
        available,
        presentFields,
        missingFields: fields.filter(field => !fieldMap[field])
      };
    });

    return {
      fieldMap,
      availableSignals: Object.entries(coverage).filter(([, value]) => value.available).map(([key]) => key),
      missingSignals: Object.entries(coverage).filter(([, value]) => !value.available).map(([key]) => key),
      details: coverage
    };
  }

  // ============================================================
  // LAYER 2: Math Integrity Checks
  // ============================================================
  _runIntegrityChecks(transactions) {
    const report = {
      duplicates:       [],
      amountOutliers:   [],
      velocityViolations: [],
      roundNumberBias:  [],
      negativeAmounts:  [],
      futureTimestamps: [],
      missingCountries: [],
      currencyMismatches: [],
      summary: {}
    };

    const now = Date.now();

    // ── 1. Negative or Zero Amounts ─────────────────────────
    transactions.forEach(t => {
      if (t.amount <= 0) {
        report.negativeAmounts.push(t.id);
        t.integrityFlags.push("NEGATIVE_OR_ZERO_AMOUNT");
      }
    });

    // ── 2. Future Timestamps ────────────────────────────────
    transactions.forEach(t => {
      if (t.timestamp > now + T.statisticalDetection.futureTimestampGraceMs) {
        report.futureTimestamps.push(t.id);
        t.integrityFlags.push("FUTURE_TIMESTAMP");
      }
    });

    // ── 3. Duplicate Detection ──────────────────────────────
    // Same merchant + amount + date + customer identity = likely duplicate.
    // Identity (customer/email/device) prevents flagging legitimate repeated
    // fixed prices charged to DIFFERENT customers on the same day.
    const dupMap = {};
    transactions.forEach(t => {
      const identity = String(t.customerId || t.email || t.deviceId || "").toLowerCase();
      const key = `${t.merchant.toLowerCase()}|${t.amount}|${t.date}|${identity}`;
      if (!dupMap[key]) dupMap[key] = [];
      dupMap[key].push(t.id);
    });
    Object.values(dupMap).forEach(group => {
      if (group.length > 1) {
        report.duplicates.push({ transactions: group, type: "EXACT_DUPLICATE" });
        group.forEach(id => {
          const t = transactions.find(tx => tx.id === id);
          if (t) t.integrityFlags.push("POTENTIAL_DUPLICATE");
        });
      }
    });

    // ── 4. Amount Outlier Detection (robust modified Z-Score) ─
    const sd = T.statisticalDetection;
    const amounts = transactions.map(t => t.amount);
    const mean = amounts.reduce((s, a) => s + a, 0) / amounts.length;
    const variance = amounts.reduce((s, a) => s + Math.pow(a - mean, 2), 0) / amounts.length;
    const stdDev = Math.sqrt(variance);

    // Median + MAD are resistant to extreme values; a lone mega-outlier no longer
    // inflates the spread and hides smaller, genuine outliers.
    const amountMedian = this._median(amounts);
    const mad = this._median(amounts.map(a => Math.abs(a - amountMedian)));
    const robustScale = mad > 0 ? mad * sd.madScaleConstant : stdDev;

    transactions.forEach(t => {
      const zScore = robustScale > 0 ? Math.abs((t.amount - amountMedian) / robustScale) : 0;
      t._zScore = parseFloat(zScore.toFixed(3));
      // Require a minimum sample before trusting a "statistical" outlier claim.
      if (amounts.length >= sd.zScoreMinSampleSize && zScore > sd.robustZScoreThreshold) {
        report.amountOutliers.push({ id: t.id, amount: t.amount, zScore: t._zScore });
        t.integrityFlags.push(`AMOUNT_OUTLIER_Z${t._zScore}`);
      }
    });

    // Velocity clustering runs in analyze() via runMerchantVelocityClustering

    // ── 5. Round Number Bias ─────────────────────────────────
    // Skip amounts already in the HIGH/CRITICAL amount tier: their magnitude is
    // already scored by the amount-tier rule, and large invoices/wires are
    // legitimately round. Applying round-number bias there double-counts one signal.
    transactions.forEach(t => {
      const isRound = this.ROUND_NUMBER_AMOUNTS.includes(t.amount) ||
        (t.amount >= T.amountTiersUsd.MEDIUM.min && t.amount % 500 === 0) ||
        (t.amount % 100 === 0 && t.amount >= T.amountTiersUsd.MEDIUM.min);
      const alreadyAmountScored = t.amount >= T.amountTiersUsd.HIGH.min;
      if (isRound && !alreadyAmountScored && t.amount >= T.statisticalDetection.roundNumberMinAmount) {
        report.roundNumberBias.push({ id: t.id, amount: t.amount });
        t.integrityFlags.push("ROUND_NUMBER_BIAS");
      }
    });

    // ── 6. Missing Countries ─────────────────────────────────
    transactions.forEach(t => {
      if (!t.country || t.country === "Unknown") {
        report.missingCountries.push(t.id);
        t.integrityFlags.push("MISSING_COUNTRY");
      }
    });

    // ── 7. Currency Mismatches (non-USD in USD-dominant dataset) ──
    const currencies = transactions.map(t => t.currency);
    const dominantCurrency = this._mode(currencies);
    transactions.forEach(t => {
      if (t.currency !== dominantCurrency) {
        report.currencyMismatches.push({ id: t.id, currency: t.currency, dominant: dominantCurrency });
        t.integrityFlags.push(`CURRENCY_MISMATCH_${t.currency}`);
      }
    });

    // ── Summary ──────────────────────────────────────────────
    report.summary = {
      totalTransactions:      transactions.length,
      duplicatesFound:        countDuplicateRows(transactions),
      outlierAmounts:         report.amountOutliers.length,
      velocityViolations:     report.velocityViolations.length,
      roundNumberFlags:       report.roundNumberBias.length,
      negativeAmounts:        report.negativeAmounts.length,
      futureTimestamps:       report.futureTimestamps.length,
      missingCountries:       report.missingCountries.length,
      currencyMismatches:     report.currencyMismatches.length,
      amountStats: {
        mean:    parseFloat(mean.toFixed(2)),
        stdDev:  parseFloat(stdDev.toFixed(2)),
        min:     Math.min(...amounts),
        max:     Math.max(...amounts),
        median:  this._median(amounts),
        total:   parseFloat(amounts.reduce((s, a) => s + a, 0).toFixed(2))
      }
    };

    return report;
  }

  _runMerchantBaselineAnalysis(transactions) {
    const merchantGroups = this._groupBy(transactions, t => t.merchant);
    const merchants = Object.entries(merchantGroups).map(([merchant, txns]) => {
      const amounts = txns.map(t => t.amount);
      const chargebacks = txns.filter(t => t.chargeback);
      const mean = amounts.reduce((sum, amount) => sum + amount, 0) / amounts.length;
      const variance = amounts.reduce((sum, amount) => sum + Math.pow(amount - mean, 2), 0) / amounts.length;
      const stdDev = Math.sqrt(variance);
      const median = this._median(amounts);
      const max = Math.max(...amounts);
      const chargebackRate = parseFloat((chargebacks.length / txns.length * 100).toFixed(2));
      const insufficientSample = txns.length < this.MIN_MERCHANT_BASELINE_TXNS;
      const baseline = {
        merchant,
        transactionCount: txns.length,
        chargebackCount: chargebacks.length,
        chargebackRate,
        avgAmount: parseFloat(mean.toFixed(2)),
        medianAmount: median,
        stdDevAmount: parseFloat(stdDev.toFixed(2)),
        maxAmount: max,
        anomalyCount: 0,
        flags: [],
        insufficientSample
      };

      if (insufficientSample) return baseline;

      const cbRateTier = T.resolveMerchantChargebackRateTier(chargebackRate);
      if (cbRateTier === "HIGH") {
        baseline.flags.push("MERCHANT_CHARGEBACK_RATE_HIGH");
        txns.forEach(t => this._addFlag(t, "MERCHANT_CHARGEBACK_RATE_HIGH"));
      } else if (cbRateTier === "MEDIUM") {
        baseline.flags.push("MERCHANT_CHARGEBACK_RATE_MEDIUM");
        txns.forEach(t => this._addFlag(t, "MERCHANT_CHARGEBACK_RATE_MEDIUM"));
      }

      const ma = T.merchantAnalysis;
      txns.forEach(t => {
        const spikeByStdDev = stdDev > 0 && t.amount > mean + (ma.amountSpikeStdDevMultiplier * stdDev);
        const spikeByMedian = median > 0 && t.amount >= Math.max(median * ma.amountSpikeMedianMultiplier, ma.amountSpikeMedianFloorUsd);
        const newHighValue = t.amount === max && t.amount >= ma.newHighValueMinUsd &&
          t.amount >= Math.max(median * ma.newHighValueMedianMultiplier, mean * ma.newHighValueMeanMultiplier);

        if (spikeByStdDev || spikeByMedian) {
          baseline.anomalyCount++;
          this._addFlag(t, "MERCHANT_AMOUNT_SPIKE");
        }
        if (newHighValue) {
          this._addFlag(t, "MERCHANT_NEW_HIGH_VALUE_TXN");
        }
      });

      return baseline;
    });

    return {
      merchants: merchants.sort((a, b) =>
        b.chargebackRate - a.chargebackRate ||
        b.anomalyCount - a.anomalyCount ||
        b.maxAmount - a.maxAmount
      ),
      topAnomalies: merchants
        .filter(m => m.flags.length || m.anomalyCount > 0)
        .sort((a, b) => b.anomalyCount - a.anomalyCount || b.chargebackRate - a.chargebackRate)
        .slice(0, 8)
    };
  }

  _runTimeSeriesAnalysis(transactions) {
    const timestamps = transactions.map(t => t.timestamp).filter(Boolean);
    const minTs = Math.min(...timestamps);
    const maxTs = Math.max(...timestamps);
    const spanDays = (maxTs - minTs) / 86400000;
    const granularity = spanDays > T.merchantAnalysis.timeSeriesLongSpanDays ? "month" : "week";
    const periodKey = (timestamp) => granularity === "month"
      ? this._monthKey(timestamp)
      : this._weekKey(timestamp);

    const periods = this._summarizePeriods(transactions, periodKey);
    const merchantTrends = this._calculateEntityTrends(
      transactions, t => t.merchant, periodKey, "merchant", this.MIN_MERCHANT_BASELINE_TXNS
    );
    const countryTrends = this._calculateEntityTrends(
      transactions, t => t.country, periodKey, "country", this.MIN_COUNTRY_TREND_TXNS
    );

    merchantTrends.filter(t => t.isWorsening).forEach(trend => {
      transactions
        .filter(t => t.merchant === trend.name && periodKey(t.timestamp) === trend.currentPeriod)
        .forEach(t => this._addFlag(t, "MERCHANT_CHARGEBACK_RATE_SPIKE"));
    });

    countryTrends.filter(t => t.isWorsening).forEach(trend => {
      transactions
        .filter(t => t.country === trend.name && periodKey(t.timestamp) === trend.currentPeriod)
        .forEach(t => this._addFlag(t, "COUNTRY_CHARGEBACK_RATE_SPIKE"));
    });

    return {
      granularity,
      periods,
      merchantTrends: merchantTrends.slice(0, 8),
      countryTrends: countryTrends.slice(0, 8),
      worseningMerchants: merchantTrends.filter(t => t.isWorsening).slice(0, 8),
      worseningCountries: countryTrends.filter(t => t.isWorsening).slice(0, 8)
    };
  }

  _runOptionalSignalAnalysis(transactions, dataCoverage) {
    const binMismatches = [];
    const sharedIdentifiers = [];

    transactions.forEach(t => {
      if (t.cardBin && t.issuerCountry && t.country && t.country !== "Unknown" && t.issuerCountry !== t.country) {
        this._addFlag(t, "BIN_COUNTRY_MISMATCH");
        binMismatches.push({
          id: t.id,
          merchant: t.merchant,
          cardBin: t.cardBin,
          issuerCountry: t.issuerCountry,
          transactionCountry: t.country
        });
      }

      if (t.ipCountryCode && t.countryCode && t.ipCountryCode !== t.countryCode) {
        this._addFlag(t, "IP_BILLING_COUNTRY_MISMATCH");
        binMismatches.push({
          id: t.id,
          merchant: t.merchant,
          ipCountry: t.ipCountry,
          transactionCountry: t.country,
          type: "IP_BILLING"
        });
      } else if (t.ipCountry && t.country && t.country !== "Unknown" && t.ipCountry !== t.country) {
        this._addFlag(t, "IP_BILLING_COUNTRY_MISMATCH");
      }
    });

    [
      { field: "deviceId", label: "DEVICE" },
      { field: "ipAddress", label: "IP" },
      { field: "customerId", label: "CUSTOMER" },
      { field: "email", label: "EMAIL" }
    ].forEach(({ field, label }) => {
      const groups = this._groupBy(transactions.filter(t => t[field]), t => t[field]);
      Object.entries(groups).forEach(([value, txns]) => {
        const merchants = [...new Set(txns.map(t => t.merchant))];
        const chargebacks = txns.filter(t => t.chargeback);
        const ic = T.identityClustering;
        if (txns.length >= ic.sharedIdentifierMinTxns && merchants.length >= ic.sharedIdentifierMinMerchants && chargebacks.length >= ic.sharedIdentifierMinChargebacks) {
          txns.forEach(t => this._addFlag(t, `SHARED_${label}_ACROSS_MERCHANTS`));
          sharedIdentifiers.push({
            type: label,
            value: this._maskIdentifier(value),
            transactionCount: txns.length,
            merchantCount: merchants.length,
            chargebackCount: chargebacks.length,
            merchants: merchants.slice(0, 5)
          });
        }
      });
    });

    return {
      available: {
        binIntelligence: dataCoverage.details.binIntelligence.available,
        identityFingerprinting: dataCoverage.details.identityFingerprinting.available
      },
      binMismatches,
      sharedIdentifiers: sharedIdentifiers
        .sort((a, b) => b.chargebackCount - a.chargebackCount || b.merchantCount - a.merchantCount)
        .slice(0, 10)
    };
  }

  _runReasonCodeAnalysis(transactions) {
    const reasonMap = {};
    transactions.forEach(t => {
      const category = t.chargebackReasonCategory || "UNKNOWN";
      if (!reasonMap[category]) reasonMap[category] = { category, count: 0, chargebacks: 0, volume: 0 };
      reasonMap[category].count++;
      reasonMap[category].volume += t.amount;
      if (t.chargeback) reasonMap[category].chargebacks++;

      if (t.chargeback && category === "UNAUTHORIZED_OR_FRAUD") {
        this._addFlag(t, "REASON_UNAUTHORIZED_OR_FRAUD");
      }
      if (t.chargeback && category === "ITEM_NOT_RECEIVED") {
        this._addFlag(t, "REASON_ITEM_NOT_RECEIVED");
      }
    });

    const categories = Object.values(reasonMap)
      .map(item => ({
        ...item,
        volume: parseFloat(item.volume.toFixed(2)),
        chargebackRate: parseFloat((item.chargebacks / item.count * 100).toFixed(1))
      }))
      .sort((a, b) => b.chargebacks - a.chargebacks || b.volume - a.volume);

    const hasReasonField = transactions.some(
      t => (t.chargebackReasonCode && String(t.chargebackReasonCode).trim()) ||
        (t.chargebackReason && String(t.chargebackReason).trim())
    );

    return {
      available: hasReasonField || categories.some(c => c.category !== "UNKNOWN"),
      categories
    };
  }

  // ============================================================
  // LAYER 3: Rule-Based Risk Scoring (0–100)
  // ============================================================
  _countryRiskTier(country) {
    const cr = T.countryRisk;
    if (cr.HIGH.includes(country)) return "HIGH";
    if (cr.MEDIUM.includes(country)) return "MEDIUM";
    if (cr.LOW.includes(country)) return "LOW";
    return "UNKNOWN";
  }

  // Fallback country-risk object when the intelligence index is unavailable
  // (e.g. a single transaction scored in isolation). Shapes the legacy registry
  // result into the country-intelligence object contract.
  _legacyCountryRisk(t) {
    const { resolveRegion } = require("./regions");
    const region = resolveRegion(t.country);
    const regionRiskPoints = T.countryIntelligence.regionRiskPoints[region.region]
      ?? T.countryIntelligence.regionRiskPoints.UNKNOWN;
    return {
      country: region.country || t.country || "Unknown",
      isoCode: region.isoCode || null,
      region: region.region,
      regionRiskPoints,
      countryTransactionCount: 0,
      countryChargebackCount: 0,
      countryChargebackRate: 0,
      dynamicCountryRiskPoints: 0,
      adjustedDynamicCountryRiskPoints: 0,
      countryMethodTransactionCount: 0,
      countryMethodChargebackRate: 0,
      countryMethodRiskPoints: 0,
      dominantFraudTypes: [],
      confidence: "LOW",
      finalCountryRiskPoints: Math.min(T.countryIntelligence.maxRiskPoints, regionRiskPoints),
      explanation: `Insufficient dataset context; applied ${region.region} region baseline of ${regionRiskPoints} pts (LOW confidence).`
    };
  }

  _aggregateScoreBreakdown(t, breakdown) {
    const w = T.integrityFlagScoreWeights;
    let velocityRisk = 0;
    if (t.integrityFlags.includes("VELOCITY_VIOLATION")) velocityRisk += w.VELOCITY_VIOLATION;
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_BURST")) velocityRisk += w.MERCHANT_VELOCITY_BURST;
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_HIGH_24H")) velocityRisk += w.MERCHANT_VELOCITY_HIGH_24H;
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_CLUSTER")) velocityRisk += w.MERCHANT_VELOCITY_CLUSTER;
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_ANOMALY")) velocityRisk += w.MERCHANT_VELOCITY_ANOMALY;

    let integrityRisk = 0;
    if (t.integrityFlags.includes("POTENTIAL_DUPLICATE")) integrityRisk += w.POTENTIAL_DUPLICATE;
    if (t.integrityFlags.some(f => f.startsWith("AMOUNT_OUTLIER"))) integrityRisk += w.AMOUNT_OUTLIER;
    if (t.integrityFlags.includes("ROUND_NUMBER_BIAS")) integrityRisk += w.ROUND_NUMBER_BIAS;
    if (t.integrityFlags.includes("FUTURE_TIMESTAMP")) integrityRisk += w.FUTURE_TIMESTAMP;
    if (t.integrityFlags.includes("MISSING_COUNTRY")) integrityRisk += w.MISSING_COUNTRY;
    if (t.integrityFlags.some(f => f.startsWith("CURRENCY_MISMATCH"))) integrityRisk += w.CURRENCY_MISMATCH;

    const scoreBreakdown = {
      countryRisk: breakdown.baseCountry || 0,
      amountRisk: (breakdown.transactionAmount || 0) + (breakdown.zScoreAmplifier || 0),
      paymentMethodRisk: breakdown.paymentMethod || 0,
      integrityRisk,
      merchantBaselineRisk: (breakdown.merchantBaseline || 0) + (breakdown.timeTrend || 0),
      velocityRisk,
      chargebackHistoryRisk: (breakdown.chargebackHistory || 0) +
        (breakdown.reasonCode || 0) +
        (breakdown.disputeConsistency || 0) +
        (breakdown.settlementLag || 0)
    };

    if ((breakdown.optionalIdentity || 0) > 0) {
      scoreBreakdown.optionalIdentityRisk = breakdown.optionalIdentity;
    }

    return scoreBreakdown;
  }

  _buildTriggeredRules(t, breakdown) {
    const w = T.integrityFlagScoreWeights;
    const rules = [];
    const push = (ruleName, pointsAdded, explanation) => {
      if (pointsAdded > 0) rules.push({ ruleName, pointsAdded, explanation });
    };

    const countryPts = breakdown.baseCountry || 0;
    if (countryPts > 0) {
      const cr = breakdown.countryRisk || t.countryRisk;
      const countryName = (cr && cr.country) || t.countryDisplay || t.country || "unknown";
      const explanation = (cr && cr.explanation) ||
        `Country risk added ${countryPts} points for ${countryName}.`;
      push("countryRisk", countryPts, explanation);
    }

    const amountPts = breakdown.transactionAmount || 0;
    if (amountPts > 0) {
      const tier = T.resolveAmountTier(t.amount);
      const tierLabel = {
        CRITICAL: `critical (≥$${T.amountTiersUsd.CRITICAL.min.toLocaleString()})`,
        HIGH: `high ($${T.amountTiersUsd.HIGH.min.toLocaleString()}–$${T.amountTiersUsd.HIGH.max.toLocaleString()})`,
        MEDIUM: `medium ($${T.amountTiersUsd.MEDIUM.min.toLocaleString()}–$${T.amountTiersUsd.MEDIUM.max.toLocaleString()})`
      }[tier] || "elevated";
      push(
        "transactionAmount",
        amountPts,
        `Amount risk added ${amountPts} points because the transaction amount $${t.amount.toLocaleString()} is in the ${tierLabel} band.`
      );
    }

    const zPts = breakdown.zScoreAmplifier || 0;
    if (zPts > 0) {
      push(
        "zScoreAmplifier",
        zPts,
        `Z-score amplifier added ${zPts} points because the amount is a statistical outlier (z=${(t._zScore || 0).toFixed(2)}).`
      );
    }

    const methodPts = breakdown.paymentMethod || 0;
    if (methodPts > 0) {
      const mr = T.methodRisk;
      const methodKey = Object.keys(mr).find(m =>
        typeof m === "string" && m !== "defaultMultiplier" && m !== "scoreScale" &&
        t.method.toLowerCase().includes(m.toLowerCase())
      ) || "Unknown";
      push(
        "paymentMethodRisk",
        methodPts,
        `Payment method risk added ${methodPts} points because ${t.method} (${methodKey}) has elevated dispute exposure.`
      );
    }

    if (t.integrityFlags.includes("POTENTIAL_DUPLICATE")) {
      push("potentialDuplicate", w.POTENTIAL_DUPLICATE, `Potential duplicate added ${w.POTENTIAL_DUPLICATE} points because a matching transaction was detected in the dataset.`);
    }
    if (t.integrityFlags.includes("VELOCITY_VIOLATION")) {
      push("velocityViolation", w.VELOCITY_VIOLATION, `Velocity violation added ${w.VELOCITY_VIOLATION} points because transaction velocity exceeded the configured threshold.`);
    }
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_BURST")) {
      push("merchantVelocityBurst", w.MERCHANT_VELOCITY_BURST, `Merchant velocity burst added ${w.MERCHANT_VELOCITY_BURST} points because this merchant showed a sudden burst of activity.`);
    }
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_HIGH_24H")) {
      const count = t.velocity24h != null ? t.velocity24h : "elevated";
      push(
        "merchantVelocityHigh24h",
        w.MERCHANT_VELOCITY_HIGH_24H,
        `Velocity risk added ${w.MERCHANT_VELOCITY_HIGH_24H} points because this merchant had ${count} transactions in 24 hours.`
      );
    }
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_CLUSTER")) {
      push("merchantVelocityCluster", w.MERCHANT_VELOCITY_CLUSTER, `Merchant velocity cluster added ${w.MERCHANT_VELOCITY_CLUSTER} points because transactions clustered in a short time window.`);
    }
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_ANOMALY")) {
      push("merchantVelocityAnomaly", w.MERCHANT_VELOCITY_ANOMALY, `Merchant velocity anomaly added ${w.MERCHANT_VELOCITY_ANOMALY} points because velocity deviated from this merchant's baseline.`);
    }
    if (t.integrityFlags.some(f => f.startsWith("AMOUNT_OUTLIER"))) {
      push("amountOutlier", w.AMOUNT_OUTLIER, `Amount outlier added ${w.AMOUNT_OUTLIER} points because the transaction amount is an outlier for this merchant.`);
    }
    if (t.integrityFlags.includes("ROUND_NUMBER_BIAS")) {
      push(
        "roundNumberBias",
        w.ROUND_NUMBER_BIAS,
        `Round number bias added ${w.ROUND_NUMBER_BIAS} points because the transaction amount $${t.amount.toLocaleString()} was a large round number.`
      );
    }
    if (t.integrityFlags.includes("FUTURE_TIMESTAMP")) {
      push("futureTimestamp", w.FUTURE_TIMESTAMP, `Future timestamp added ${w.FUTURE_TIMESTAMP} points because the transaction date is in the future.`);
    }
    if (t.integrityFlags.includes("MISSING_COUNTRY")) {
      push("missingCountry", w.MISSING_COUNTRY, `Missing country added ${w.MISSING_COUNTRY} points because no billing country was provided.`);
    }
    if (t.integrityFlags.some(f => f.startsWith("CURRENCY_MISMATCH"))) {
      push("currencyMismatch", w.CURRENCY_MISMATCH, `Currency mismatch added ${w.CURRENCY_MISMATCH} points because currency data was inconsistent.`);
    }

    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_HIGH")) {
      push("merchantChargebackRateHigh", w.MERCHANT_CHARGEBACK_RATE_HIGH, `Merchant chargeback rate high added ${w.MERCHANT_CHARGEBACK_RATE_HIGH} points because this merchant's chargeback rate exceeds baseline.`);
    }
    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_MEDIUM")) {
      push("merchantChargebackRateMedium", w.MERCHANT_CHARGEBACK_RATE_MEDIUM, `Merchant chargeback rate medium added ${w.MERCHANT_CHARGEBACK_RATE_MEDIUM} points because this merchant's chargeback rate is elevated.`);
    }
    if (t.integrityFlags.includes("MERCHANT_AMOUNT_SPIKE")) {
      push("merchantAmountSpike", w.MERCHANT_AMOUNT_SPIKE, `Merchant amount spike added ${w.MERCHANT_AMOUNT_SPIKE} points because recent amounts spiked versus baseline.`);
    }
    if (t.integrityFlags.includes("MERCHANT_NEW_HIGH_VALUE_TXN")) {
      push("merchantNewHighValueTxn", w.MERCHANT_NEW_HIGH_VALUE_TXN, `New high-value transaction added ${w.MERCHANT_NEW_HIGH_VALUE_TXN} points because this is an unusually large txn for a new merchant pattern.`);
    }
    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_SPIKE")) {
      push("merchantChargebackRateSpike", w.MERCHANT_CHARGEBACK_RATE_SPIKE, `Merchant chargeback rate spike added ${w.MERCHANT_CHARGEBACK_RATE_SPIKE} points because chargebacks worsened in recent periods.`);
    }
    if (t.integrityFlags.includes("COUNTRY_CHARGEBACK_RATE_SPIKE")) {
      push("countryChargebackRateSpike", w.COUNTRY_CHARGEBACK_RATE_SPIKE, `Country chargeback rate spike added ${w.COUNTRY_CHARGEBACK_RATE_SPIKE} points because this country's chargeback rate is trending up.`);
    }

    if (t.chargeback) {
      push("chargebackHistory", w.CHARGEBACK_HISTORY, `Chargeback history added ${w.CHARGEBACK_HISTORY} points because this transaction is marked as a chargeback or dispute.`);
    }
    if (t.integrityFlags.includes("BIN_COUNTRY_MISMATCH")) {
      push("binCountryMismatch", w.BIN_COUNTRY_MISMATCH, `BIN country mismatch added ${w.BIN_COUNTRY_MISMATCH} points because card issuer country differs from billing country.`);
    }
    if (t.integrityFlags.includes("IP_BILLING_COUNTRY_MISMATCH")) {
      push("ipBillingCountryMismatch", w.IP_BILLING_COUNTRY_MISMATCH, `IP billing mismatch added ${w.IP_BILLING_COUNTRY_MISMATCH} points because IP geolocation country differs from billing country.`);
    }
    if (t.integrityFlags.some(f => /^SHARED_(DEVICE|IP|CUSTOMER|EMAIL)_ACROSS_MERCHANTS$/.test(f))) {
      const sharedFlag = t.integrityFlags.find(f => /^SHARED_(DEVICE|IP|CUSTOMER|EMAIL)_ACROSS_MERCHANTS$/.test(f));
      push(
        "sharedIdentifierAcrossMerchants",
        w.SHARED_IDENTIFIER_ACROSS_MERCHANTS,
        `Shared identifier added ${w.SHARED_IDENTIFIER_ACROSS_MERCHANTS} points because of ${sharedFlag.replaceAll("_", " ").toLowerCase()}.`
      );
    }
    if (t.integrityFlags.includes("REASON_UNAUTHORIZED_OR_FRAUD")) {
      push("reasonUnauthorizedOrFraud", w.REASON_UNAUTHORIZED_OR_FRAUD, `Reason code added ${w.REASON_UNAUTHORIZED_OR_FRAUD} points because the dispute reason indicates fraud or unauthorized use.`);
    }
    if (t.integrityFlags.includes("REASON_ITEM_NOT_RECEIVED")) {
      push("reasonItemNotReceived", w.REASON_ITEM_NOT_RECEIVED, `Reason code added ${w.REASON_ITEM_NOT_RECEIVED} points because the dispute reason is item not received.`);
    }
    if (t.integrityFlags.includes("REASON_CODE_NETWORK_MISMATCH")) {
      push("reasonCodeNetworkMismatch", w.REASON_CODE_NETWORK_MISMATCH, `Reason code network mismatch added ${w.REASON_CODE_NETWORK_MISMATCH} points because the reason code does not match the card network.`);
    }
    if (t.integrityFlags.includes("REASON_CODE_MISSING")) {
      push("reasonCodeMissing", w.REASON_CODE_MISSING, `Reason code missing added ${w.REASON_CODE_MISSING} points because no chargeback reason code was provided.`);
    }
    if (t.integrityFlags.includes("DISPUTE_LOST_NO_REFUND")) {
      push("disputeLostNoRefund", w.DISPUTE_LOST_NO_REFUND, `Dispute lost without refund added ${w.DISPUTE_LOST_NO_REFUND} points because the dispute was lost and no refund was issued.`);
    }
    if (t.integrityFlags.includes("DISPUTE_LOST_WITH_REFUND")) {
      push("disputeLostWithRefund", w.DISPUTE_LOST_WITH_REFUND, `Dispute lost with refund added ${w.DISPUTE_LOST_WITH_REFUND} points because the dispute was lost after a refund.`);
    }
    if (t.integrityFlags.includes("DISPUTE_WON_WITH_REFUND")) {
      push("disputeWonWithRefund", w.DISPUTE_WON_WITH_REFUND, `Dispute won with refund added ${w.DISPUTE_WON_WITH_REFUND} points because the dispute was won but a refund was still issued.`);
    }
    if (t.integrityFlags.includes("DISPUTE_WON_MARKED_CHARGEBACK")) {
      push("disputeWonMarkedChargeback", w.DISPUTE_WON_MARKED_CHARGEBACK, `Dispute won marked chargeback added ${w.DISPUTE_WON_MARKED_CHARGEBACK} points because outcome data is inconsistent.`);
    }
    if (t.integrityFlags.includes("DISPUTE_WINDOW_EXCEEDED")) {
      const days = t.daysToDispute != null ? t.daysToDispute : "the allowed";
      push("disputeWindowExceeded", w.DISPUTE_WINDOW_EXCEEDED, `Dispute window exceeded added ${w.DISPUTE_WINDOW_EXCEEDED} points because filing occurred ${days} days after the transaction.`);
    }
    if (t.integrityFlags.includes("DISPUTE_WINDOW_NEAR_LIMIT")) {
      push("disputeWindowNearLimit", w.DISPUTE_WINDOW_NEAR_LIMIT, `Dispute window near limit added ${w.DISPUTE_WINDOW_NEAR_LIMIT} points because the dispute was filed near the network deadline.`);
    }
    if (t.integrityFlags.includes("SETTLEMENT_LAG_EXTREME")) {
      push("settlementLagExtreme", w.SETTLEMENT_LAG_EXTREME, `Settlement lag extreme added ${w.SETTLEMENT_LAG_EXTREME} points because settlement was unusually delayed.`);
    }
    if (t.integrityFlags.includes("SETTLEMENT_LAG_NEGATIVE")) {
      push("settlementLagNegative", w.SETTLEMENT_LAG_NEGATIVE, `Settlement lag negative added ${w.SETTLEMENT_LAG_NEGATIVE} points because settlement occurred before the transaction date.`);
    }
    if (t.integrityFlags.includes("SETTLEMENT_LAG_INCONSISTENT")) {
      push("settlementLagInconsistent", w.SETTLEMENT_LAG_INCONSISTENT, `Settlement lag inconsistent added ${w.SETTLEMENT_LAG_INCONSISTENT} points because settlement timing data is inconsistent.`);
    }

    return rules;
  }

  _scoreAll(transactions, integrityReport, analytics = {}) {
    return transactions.map(t => this._scoreOne(t, integrityReport, analytics));
  }

  _scoreOne(t, integrityReport, analytics = {}) {
    let score = 0;
    const breakdown = {};
    const w = T.integrityFlagScoreWeights;
    const caps = T.merchantAnalysis.scoreCaps;
    const mr = T.methodRisk;

    // ── A. Country Risk (intelligence layer) ─────────────────
    // Region baseline + dynamic country risk + country-method risk, capped at 35.
    const countryIntel = analytics.countryIntelligence;
    const countryRisk = countryIntel
      ? countryIntel.forTransaction(t)
      : this._legacyCountryRisk(t);
    t.countryRisk = countryRisk;
    breakdown.baseCountry = countryRisk.finalCountryRiskPoints;
    breakdown.countryRisk = countryRisk;
    let triggeredRules = Array.isArray(t.triggeredRules) ? [...t.triggeredRules] : [];
    if (countryRisk.finalCountryRiskPoints > 0) {
      triggeredRules.push({
        rule: "COUNTRY_RISK",
        region: countryRisk.region,
        isoCode: countryRisk.isoCode,
        riskPoints: countryRisk.finalCountryRiskPoints,
        confidence: countryRisk.confidence,
        explanation: countryRisk.explanation
      });
    }

    // ── B. Amount Risk ───────────────────────────────────────
    const amountTier = T.resolveAmountTier(t.amount);
    breakdown.transactionAmount = T.amountScoring[amountTier].scorePoints;

    // ── C. Payment Method Risk ───────────────────────────────
    const methodKey = Object.keys(mr).find(m =>
      typeof m === "string" && m !== "defaultMultiplier" && m !== "scoreScale" &&
      t.method.toLowerCase().includes(m.toLowerCase())
    ) || "Unknown";
    breakdown.paymentMethod = Math.round((mr[methodKey] || mr.defaultMultiplier) * mr.scoreScale);

    // ── D. Integrity Flags ───────────────────────────────────
    let integrityScore = 0;
    if (t.integrityFlags.includes("POTENTIAL_DUPLICATE")) integrityScore += w.POTENTIAL_DUPLICATE;
    if (t.integrityFlags.includes("VELOCITY_VIOLATION")) integrityScore += w.VELOCITY_VIOLATION;
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_BURST")) integrityScore += w.MERCHANT_VELOCITY_BURST;
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_HIGH_24H")) integrityScore += w.MERCHANT_VELOCITY_HIGH_24H;
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_CLUSTER")) integrityScore += w.MERCHANT_VELOCITY_CLUSTER;
    if (t.integrityFlags.includes("MERCHANT_VELOCITY_ANOMALY")) integrityScore += w.MERCHANT_VELOCITY_ANOMALY;
    if (t.integrityFlags.some(f => f.startsWith("AMOUNT_OUTLIER"))) integrityScore += w.AMOUNT_OUTLIER;
    if (t.integrityFlags.includes("ROUND_NUMBER_BIAS")) integrityScore += w.ROUND_NUMBER_BIAS;
    if (t.integrityFlags.includes("FUTURE_TIMESTAMP")) integrityScore += w.FUTURE_TIMESTAMP;
    if (t.integrityFlags.includes("MISSING_COUNTRY")) integrityScore += w.MISSING_COUNTRY;
    if (t.integrityFlags.some(f => f.startsWith("CURRENCY_MISMATCH"))) integrityScore += w.CURRENCY_MISMATCH;
    breakdown.integrity = integrityScore;

    // ── E. Merchant baseline and trend signals ───────────────
    let merchantBaselineScore = 0;
    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_HIGH")) merchantBaselineScore += w.MERCHANT_CHARGEBACK_RATE_HIGH;
    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_MEDIUM")) merchantBaselineScore += w.MERCHANT_CHARGEBACK_RATE_MEDIUM;
    if (t.integrityFlags.includes("MERCHANT_AMOUNT_SPIKE")) merchantBaselineScore += w.MERCHANT_AMOUNT_SPIKE;
    if (t.integrityFlags.includes("MERCHANT_NEW_HIGH_VALUE_TXN")) merchantBaselineScore += w.MERCHANT_NEW_HIGH_VALUE_TXN;
    breakdown.merchantBaseline = Math.min(caps.merchantBaseline, merchantBaselineScore);

    let timeTrendScore = 0;
    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_SPIKE")) timeTrendScore += w.MERCHANT_CHARGEBACK_RATE_SPIKE;
    if (t.integrityFlags.includes("COUNTRY_CHARGEBACK_RATE_SPIKE")) timeTrendScore += w.COUNTRY_CHARGEBACK_RATE_SPIKE;
    breakdown.timeTrend = Math.min(caps.timeTrend, timeTrendScore);

    // ── F. Chargeback history and optional identity signals ───
    breakdown.chargebackHistory = t.chargeback ? w.CHARGEBACK_HISTORY : 0;

    let optionalIdentityScore = 0;
    if (t.integrityFlags.includes("BIN_COUNTRY_MISMATCH")) optionalIdentityScore += w.BIN_COUNTRY_MISMATCH;
    if (t.integrityFlags.includes("IP_BILLING_COUNTRY_MISMATCH")) optionalIdentityScore += w.IP_BILLING_COUNTRY_MISMATCH;
    if (t.integrityFlags.some(f => /^SHARED_(DEVICE|IP|CUSTOMER|EMAIL)_ACROSS_MERCHANTS$/.test(f))) {
      optionalIdentityScore += w.SHARED_IDENTIFIER_ACROSS_MERCHANTS;
    }
    breakdown.optionalIdentity = Math.min(caps.optionalIdentity, optionalIdentityScore);

    let reasonCodeScore = 0;
    if (t.integrityFlags.includes("REASON_UNAUTHORIZED_OR_FRAUD")) reasonCodeScore += w.REASON_UNAUTHORIZED_OR_FRAUD;
    if (t.integrityFlags.includes("REASON_ITEM_NOT_RECEIVED")) reasonCodeScore += w.REASON_ITEM_NOT_RECEIVED;
    if (t.integrityFlags.includes("REASON_CODE_NETWORK_MISMATCH")) reasonCodeScore += w.REASON_CODE_NETWORK_MISMATCH;
    if (t.integrityFlags.includes("REASON_CODE_MISSING")) reasonCodeScore += w.REASON_CODE_MISSING;
    breakdown.reasonCode = Math.min(caps.reasonCode, reasonCodeScore);

    let disputeScore = 0;
    if (t.integrityFlags.includes("DISPUTE_LOST_NO_REFUND")) disputeScore += w.DISPUTE_LOST_NO_REFUND;
    if (t.integrityFlags.includes("DISPUTE_LOST_WITH_REFUND")) disputeScore += w.DISPUTE_LOST_WITH_REFUND;
    if (t.integrityFlags.includes("DISPUTE_WON_WITH_REFUND")) disputeScore += w.DISPUTE_WON_WITH_REFUND;
    if (t.integrityFlags.includes("DISPUTE_WON_MARKED_CHARGEBACK")) disputeScore += w.DISPUTE_WON_MARKED_CHARGEBACK;
    if (t.integrityFlags.includes("DISPUTE_WINDOW_EXCEEDED")) disputeScore += w.DISPUTE_WINDOW_EXCEEDED;
    if (t.integrityFlags.includes("DISPUTE_WINDOW_NEAR_LIMIT")) disputeScore += w.DISPUTE_WINDOW_NEAR_LIMIT;
    breakdown.disputeConsistency = Math.min(caps.disputeConsistency, disputeScore);

    let settlementScore = 0;
    if (t.integrityFlags.includes("SETTLEMENT_LAG_EXTREME")) settlementScore += w.SETTLEMENT_LAG_EXTREME;
    if (t.integrityFlags.includes("SETTLEMENT_LAG_NEGATIVE")) settlementScore += w.SETTLEMENT_LAG_NEGATIVE;
    if (t.integrityFlags.includes("SETTLEMENT_LAG_INCONSISTENT")) settlementScore += w.SETTLEMENT_LAG_INCONSISTENT;
    breakdown.settlementLag = Math.min(caps.settlementLag, settlementScore);

    // ── G. Z-Score Amplifier ─────────────────────────────────
    // Uses the same robust modified z-score / threshold as outlier detection.
    const sd = T.statisticalDetection;
    const zThreshold = sd.robustZScoreThreshold;
    breakdown.zScoreAmplifier = t._zScore > zThreshold
      ? Math.min(
        Math.round((t._zScore - zThreshold) * sd.zScoreAmplifierPointsPerUnit),
        sd.zScoreAmplifierMaxPoints
      )
      : 0;

    // ── Total ────────────────────────────────────────────────
    score = Object.values(breakdown).reduce(
      (s, v) => s + (typeof v === "number" ? v : 0),
      0
    );
    score = Math.min(100, Math.max(0, score));

    const riskLevel = T.resolveRiskLevel(score);
    const scoreBreakdown = this._aggregateScoreBreakdown(t, breakdown);
    triggeredRules.push(...this._buildTriggeredRules(t, breakdown));
    // Cap at 100 so finalRiskScore stays consistent with riskScore / riskLevel
    // (both are 0–100); downstream ML/validation/threshold logic reads finalRiskScore.
    const finalRiskScore = Math.min(100, Object.values(scoreBreakdown).reduce((s, v) => s + v, 0));

    return {
      ...t,
      transactionId: t.id,
      riskScore: score,
      heuristicRiskScore: score,
      finalRiskScore,
      riskLevel,
      riskBreakdown: breakdown,
      scoreBreakdown,
      triggeredRules
    };
  }

  // ============================================================
  // LAYER 4: Claude AI Intelligence
  // ============================================================
  async _runClaudeAnalysis(scoredTransactions, analytics = {}, integrityReport = {}) {
    try {
      const totalTransactions = scoredTransactions.length;
      const highRiskTransactions = scoredTransactions.filter(t => t.riskLevel === "HIGH" || t.riskLevel === "CRITICAL");
      const mediumRiskTransactions = scoredTransactions.filter(t => t.riskLevel === "MEDIUM");
      const chargebacks = scoredTransactions.filter(t => t.chargeback);
      const totalExposure = highRiskTransactions.reduce((s, t) => s + t.amount, 0);
      const totalVolume = scoredTransactions.reduce((s, t) => s + t.amount, 0);
      const averageFinalRiskScore = totalTransactions
        ? parseFloat((scoredTransactions.reduce((s, t) => s + (Number(t.finalRiskScore) || 0), 0) / totalTransactions).toFixed(2))
        : 0;
      const aggregateScoreBreakdown = this._aggregateScoreBreakdowns(scoredTransactions);
      const topHighRiskTransactions = highRiskTransactions
        .sort((a, b) => (Number(b.finalRiskScore) || 0) - (Number(a.finalRiskScore) || 0) || (Number(b.amount) || 0) - (Number(a.amount) || 0))
        .slice(0, 25)
        .map(t => ({
          id: t.id,
          merchant: t.merchant,
          country: t.country,
          amount: t.amount,
          currency: t.currency,
          method: t.method,
          date: t.date,
          riskLevel: t.riskLevel,
          finalRiskScore: t.finalRiskScore,
          heuristicRiskScore: t.heuristicRiskScore,
          chargeback: Boolean(t.chargeback),
          chargebackReasonCategory: t.chargebackReasonCategory || "UNKNOWN",
          integrityFlags: Array.isArray(t.integrityFlags) ? t.integrityFlags : [],
          scoreBreakdown: t.scoreBreakdown || {},
          triggeredRulesSummary: (t.triggeredRules || []).slice(0, 6).map(r => ({
            ruleName: r.ruleName,
            pointsAdded: r.pointsAdded
          }))
        }));

      if (!this.apiKey) {
        throw new Error("ANTHROPIC_API_KEY is not set");
      }

      const chargebackRate = totalTransactions
        ? parseFloat(((chargebacks.length / totalTransactions) * 100).toFixed(2))
        : 0;

      const merchantRiskSummaries = this._buildMerchantRiskSummaries(scoredTransactions);
      const countryRiskSummaries = this._buildCountryRiskSummaries(scoredTransactions);
      const integrityFlagSummary = this._buildIntegrityFlagSummary(scoredTransactions, integrityReport);
      const optionalSignals = this._sanitizeOptionalSignalsForAI(analytics.optionalSignalsReport || {});
      const aggregateContext = {
        portfolioSummary: {
          totalTransactions,
          totalVolumeUSD: parseFloat(totalVolume.toFixed(2)),
          highRiskCount: highRiskTransactions.length,
          mediumRiskCount: mediumRiskTransactions.length,
          chargebackCount: chargebacks.length,
          chargebackRatePercent: chargebackRate,
          highRiskExposureUSD: parseFloat(totalExposure.toFixed(2)),
          averageFinalRiskScore
        },
        scoreBreakdowns: {
          aggregate: aggregateScoreBreakdown,
          topHighRiskTransactions
        },
        merchantRiskSummaries,
        countryRiskSummaries,
        integrityFlagSummary,
        maskedSignals: {
          binAndIpMismatches: optionalSignals.binMismatches,
          sharedIdentifiers: optionalSignals.sharedIdentifiers
        },
        trendSignals: {
          merchantBaselines: analytics.merchantBaselineReport?.topAnomalies || [],
          timeSeries: {
            granularity: analytics.timeSeriesReport?.granularity,
            recentPeriods: (analytics.timeSeriesReport?.periods || []).slice(-6),
            worseningMerchants: analytics.timeSeriesReport?.worseningMerchants || [],
            worseningCountries: analytics.timeSeriesReport?.worseningCountries || []
          },
          reasonCodes: analytics.reasonCodeReport || {}
        }
      };

      const prompt = `You are a senior payments risk analyst reviewing chargeback and dispute exposure for a merchant portfolio.

You have received pre-scored and pre-aggregated risk data from the Chargeback Risk Model engine.
Do NOT calculate risk scores.
Only explain:
1. What happened
2. Why it matters
3. What actions to take
4. Which patterns are most important

DATASET OVERVIEW:
- Total transactions: ${totalTransactions}
- High risk: ${highRiskTransactions.length} (${totalTransactions ? ((highRiskTransactions.length / totalTransactions) * 100).toFixed(1) : "0.0"}%)
- Medium risk: ${mediumRiskTransactions.length} (${totalTransactions ? ((mediumRiskTransactions.length / totalTransactions) * 100).toFixed(1) : "0.0"}%)
- Known chargebacks/disputes/refunds/fraud markers: ${chargebacks.length}
- Chargeback rate: ${chargebackRate}%
- Total high-risk exposure: $${totalExposure.toLocaleString()}

RISK PAYLOAD (sanitized, no raw PII):
${JSON.stringify(aggregateContext, null, 1)}

Use the chargeback_risk_report tool to return your structured analysis.`;

      const analysisTool = {
        name: "chargeback_risk_report",
        description: "Structured Coinflow chargeback risk analysis.",
        input_schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            transactionInsights: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  id: { type: "string" },
                  reason: { type: "string" }
                },
                required: ["id", "reason"]
              }
            },
            executiveSummary: { type: "string" },
            whatHappened: { type: "string" },
            whyItMatters: { type: "string" },
            riskPatterns: {
              type: "array",
              items: { type: "string" },
              minItems: 3,
              maxItems: 6
            },
            recommendations: {
              type: "array",
              items: { type: "string" },
              minItems: 3,
              maxItems: 6
            }
          },
          required: ["transactionInsights", "executiveSummary", "whatHappened", "whyItMatters", "riskPatterns", "recommendations"]
        }
      };

      // Bound the AI call so a slow/unreachable endpoint never stalls analysis.
      const aiController = new AbortController();
      const aiTimeout = setTimeout(() => aiController.abort(), this.aiTimeoutMs);
      let response;
      try {
        response = await fetch(this.apiEndpoint, {
          method: "POST",
          signal: aiController.signal,
          headers: {
            "Content-Type": "application/json",
            ...(this.apiKey ? { "x-api-key": this.apiKey, "anthropic-version": "2023-06-01" } : {})
          },
          body: JSON.stringify({
            model: this.model,
            max_tokens: 1500,
            system: "Do not invent missing data. Only explain based on provided metrics and flags.",
            tools: [analysisTool],
            tool_choice: { type: "tool", name: "chargeback_risk_report" },
            messages: [{ role: "user", content: prompt }]
          })
        });
      } catch (err) {
        if (err.name === "AbortError") {
          throw new Error(`AI request timed out after ${this.aiTimeoutMs}ms`);
        }
        throw err;
      } finally {
        clearTimeout(aiTimeout);
      }

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`API error ${response.status}: ${errText}`);
      }

      const data = await response.json();
      const toolUse = data.content.find(c => c.type === "tool_use" && c.name === "chargeback_risk_report");
      if (toolUse?.input) {
        return this._normalizeClaudeInsights(toolUse.input, { status: "success" });
      }

      const raw = data.content.map(c => c.text || "").join("");
      return this._normalizeClaudeInsights(this._parseClaudeTextJSON(raw), { status: "success" });

    } catch (err) {
      console.warn("Claude API call failed:", err.message);
      // Return fallback structure so the report still works
      return {
        status: "failed",
        failureReason: err.message,
        transactionInsights: [],
        executiveSummary: "AI analysis unavailable — rule-based analysis and dashboard metrics remain available.",
        whatHappened: "Claude analysis could not run. The app is showing rule-based scoring, integrity flags, and dashboard metrics.",
        whyItMatters: "Operational decisions can continue using deterministic risk rules while AI narrative is unavailable.",
        riskPatterns: [],
        recommendations: []
      };
    }
  }

  _parseClaudeTextJSON(raw) {
    const clean = raw.replace(/```json|```/g, "").trim();
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) {
      throw new Error("Claude response did not include structured JSON");
    }
    return JSON.parse(clean.slice(start, end + 1));
  }

  _normalizeClaudeInsights(input, meta = {}) {
    return {
      status: meta.status || "success",
      failureReason: meta.failureReason || null,
      transactionInsights: Array.isArray(input.transactionInsights) ? input.transactionInsights : [],
      executiveSummary: input.executiveSummary || "AI summary unavailable.",
      whatHappened: input.whatHappened || "AI diagnosis unavailable.",
      whyItMatters: input.whyItMatters || "Impact summary unavailable.",
      riskPatterns: Array.isArray(input.riskPatterns) ? input.riskPatterns : [],
      recommendations: Array.isArray(input.recommendations) ? input.recommendations : []
    };
  }

  // ============================================================
  // LAYER 5: Merge AI + Assemble Final Report
  // ============================================================
  _mergeAIInsights(scoredTransactions, aiInsights) {
    const insightMap = {};
    (aiInsights.transactionInsights || []).forEach(i => {
      insightMap[i.id] = i.reason;
    });

    return scoredTransactions.map(t => ({
      ...t,
      aiReason: insightMap[t.id] || this._defaultReason(t)
    }));
  }

  _defaultReason(t) {
    const reasons = [];
    const countryRisk = getCountryRisk(t.country);
    if (countryRisk.riskTier === "HIGH") reasons.push(`High-risk country (${t.country})`);
    else if (countryRisk.riskTier === "UNKNOWN") reasons.push(countryRisk.explanation);
    const amountTier = T.resolveAmountTier(t.amount);
    if (amountTier === "CRITICAL" || amountTier === "HIGH") {
      reasons.push(`Large transaction amount ($${t.amount.toLocaleString()})`);
    }
    if (t.integrityFlags.includes("VELOCITY_VIOLATION")) reasons.push("Velocity violation detected");
    if (t.integrityFlags.includes("POTENTIAL_DUPLICATE")) reasons.push("Potential duplicate transaction");
    if (t.integrityFlags.includes("MERCHANT_AMOUNT_SPIKE")) reasons.push("Unusual amount for this merchant");
    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_HIGH")) reasons.push("Merchant has elevated chargeback rate");
    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_MEDIUM")) reasons.push("Merchant chargeback rate above baseline");
    if (t.integrityFlags.includes("MERCHANT_CHARGEBACK_RATE_SPIKE")) reasons.push("Merchant chargebacks worsening over time");
    if (t.integrityFlags.includes("BIN_COUNTRY_MISMATCH")) reasons.push("Issuer country differs from transaction country");
    if (t.chargeback)                                reasons.push("Historical chargeback on record");
    return reasons.length ? reasons.join("; ") : "Low risk profile — no flags triggered";
  }

  _assembleReport(finalTransactions, integrityReport, aiInsights, meta) {
    const total          = finalTransactions.length;
    const criticalRisk   = finalTransactions.filter(t => t.riskLevel === "CRITICAL");
    const highRisk       = finalTransactions.filter(t => t.riskLevel === "HIGH");
    const medRisk        = finalTransactions.filter(t => t.riskLevel === "MEDIUM");
    const lowRisk        = finalTransactions.filter(t => t.riskLevel === "LOW");
    const chargebacks    = finalTransactions.filter(t => t.chargeback);
    const totalVolume    = finalTransactions.reduce((s, t) => s + t.amount, 0);
    const riskExposure   = [...criticalRisk, ...highRisk].reduce((s, t) => s + t.amount, 0);
    const portfolioRiskScore = total
      ? parseFloat((finalTransactions.reduce((s, t) => s + (Number(t.finalRiskScore) || 0), 0) / total).toFixed(2))
      : 0;
    const portfolioRiskLabel = T.resolveRiskLevel(portfolioRiskScore);
    const analytics      = meta.analytics || {};
    const confidence     = meta.confidence || { level: "LOW", reasons: [] };

    // Country breakdown
    const countryMap = {};
    finalTransactions.forEach(t => {
      const key = t.countryDisplay || t.country;
      if (!countryMap[key]) countryMap[key] = { total: 0, chargebacks: 0, highRisk: 0, volume: 0, countryCode: t.countryCode };
      countryMap[key].total++;
      countryMap[key].volume += t.amount;
      if (t.chargeback)         countryMap[key].chargebacks++;
      if (t.riskLevel === "HIGH" || t.riskLevel === "CRITICAL") countryMap[key].highRisk++;
    });

    const countryBreakdown = Object.entries(countryMap)
      .map(([country, d]) => ({
        country,
        countryDisplay: country,
        totalTransactions: d.total,
        chargebacks:       d.chargebacks,
        highRiskCount:     d.highRisk,
        chargebackRate:    parseFloat((d.chargebacks / d.total * 100).toFixed(1)),
        totalVolume:       parseFloat(d.volume.toFixed(2)),
        riskTier:          getCountryRisk(d.countryCode || country).riskTier
      }))
      .sort((a, b) => b.chargebackRate - a.chargebackRate);

    // Merchant breakdown
    const merchantMap = {};
    finalTransactions.forEach(t => {
      if (!merchantMap[t.merchant]) merchantMap[t.merchant] = { total: 0, chargebacks: 0, highRisk: 0, volume: 0, exposure: 0 };
      merchantMap[t.merchant].total++;
      merchantMap[t.merchant].volume += t.amount;
      if (t.chargeback)           { merchantMap[t.merchant].chargebacks++; merchantMap[t.merchant].exposure += t.amount; }
      if (t.riskLevel === "HIGH" || t.riskLevel === "CRITICAL") merchantMap[t.merchant].highRisk++;
    });

    const merchantBreakdown = Object.entries(merchantMap)
      .map(([merchant, d]) => ({
        merchant,
        totalTransactions: d.total,
        chargebacks:       d.chargebacks,
        chargebackRate:    parseFloat((d.chargebacks / d.total * 100).toFixed(1)),
        totalVolume:       parseFloat(d.volume.toFixed(2)),
        chargebackExposure: parseFloat(d.exposure.toFixed(2)),
        highRiskCount:     d.highRisk
      }))
      .sort((a, b) => b.chargebackExposure - a.chargebackExposure);

    const cbRate = chargebacks.length / total;
    const networkThresholds = {
      visa: T.buildNetworkThresholdStatus(cbRate, T.networkSchemeMonitoring.visa),
      mastercard: T.buildNetworkThresholdStatus(cbRate, T.networkSchemeMonitoring.mastercard),
      amex: T.buildNetworkThresholdStatus(cbRate, T.networkSchemeMonitoring.amex)
    };

    const avgDisputeFee = T.roiEstimates.avgDisputeFeeUsd;
    const fraudMultiplier = T.roiEstimates.fraudMultiplier;
    const totalChargebackVolume = parseFloat(
      chargebacks.reduce((s, t) => s + t.amount, 0).toFixed(2)
    );
    const baseRoi = calculateRoi({
      totalChargebackAmount: totalChargebackVolume,
      numberOfChargebacks: chargebacks.length,
      averageChargebackFee: avgDisputeFee,
      fraudLossMultiplier: fraudMultiplier,
      preventionRate: 0
    });
    const roiPanel = {
      chargebackCount: chargebacks.length,
      totalChargebackVolume,
      estimatedDisputeFees: baseRoi.currentDisputeFees,
      fraudMultiplier,
      estimatedTotalLoss: parseFloat(baseRoi.estimatedTotalFraudCost.toFixed(2)),
      avgDisputeFee,
      costPerDollarLost: fraudMultiplier,
      note: "Estimated total cost = (CB volume × 2.8x multiplier) + ($35/dispute fee). Source: Chargebacks911 2024 industry benchmark."
    };
    const roiCalculatorDefaults = {
      totalTransactionVolume: parseFloat(totalVolume.toFixed(2)),
      totalChargebackAmount: totalChargebackVolume,
      numberOfChargebacks: chargebacks.length,
      averageChargebackFee: avgDisputeFee,
      fraudLossMultiplier: fraudMultiplier,
      productCost: 0,
      preventionRate: 0
    };

    return {
      meta: {
        engineVersion:      "1.2.0",
        processedAt:        new Date().toISOString(),
        processingTimeMs:   meta.processingTimeMs,
        datasetSize:        total,
        fieldMap:           meta.fieldMap,
        ingestionWarnings:  meta.ingestionWarnings,
        datasetQuality:     meta.datasetQuality || [],
        dataQualityReport:  meta.dataQualityReport || null,
        chargebackPreview:  meta.chargebackPreview || {},
        chargebackMode:     meta.chargebackMode || "inferred",
        confidenceLevel:    confidence.level,
        confidenceReasons:  confidence.reasons || [],
        confidenceScore:    confidence.score || 0,
        scoreType:          "heuristic"
      },
      portfolioSummary: {
        totalTransactions:     total,
        totalVolumeUSD:        parseFloat(totalVolume.toFixed(2)),
        riskExposureUSD:       parseFloat(riskExposure.toFixed(2)),
        chargebackCount:       chargebacks.length,
        chargebackRatePercent: parseFloat((chargebacks.length / total * 100).toFixed(2)),
        riskDistribution: {
          CRITICAL: { count: criticalRisk.length, pct: parseFloat((criticalRisk.length / total * 100).toFixed(1)) },
          HIGH:   { count: highRisk.length,   pct: parseFloat((highRisk.length / total * 100).toFixed(1)) },
          MEDIUM: { count: medRisk.length,    pct: parseFloat((medRisk.length / total * 100).toFixed(1)) },
          LOW:    { count: lowRisk.length,    pct: parseFloat((lowRisk.length / total * 100).toFixed(1)) }
        },
        portfolioRiskScore,
        portfolioRiskLabel,
        amountStats:         integrityReport.summary.amountStats
      },
      integrityReport: {
        summary:             integrityReport.summary,
        duplicates:          integrityReport.duplicates,
        amountOutliers:      integrityReport.amountOutliers,
        velocityViolations:  integrityReport.velocityViolations,
        roundNumberBias:     integrityReport.roundNumberBias,
        negativeAmounts:     integrityReport.negativeAmounts,
        futureTimestamps:    integrityReport.futureTimestamps,
        missingCountries:    integrityReport.missingCountries,
        currencyMismatches:  integrityReport.currencyMismatches,
        disputeConsistency:  analytics.disputeConsistency || {},
        disputeWindow:       analytics.disputeWindowReport || {},
        settlementLag:       analytics.settlementLagReport || {}
      },
      aiInsights: {
        status:            aiInsights.status || "success",
        failureReason:     aiInsights.failureReason || null,
        executiveSummary:  aiInsights.executiveSummary,
        whatHappened:      aiInsights.whatHappened,
        whyItMatters:      aiInsights.whyItMatters,
        riskPatterns:      aiInsights.riskPatterns,
        recommendations:   aiInsights.recommendations
      },
      dataCoverage: analytics.dataCoverage || {},
      merchantBaselineReport: analytics.merchantBaselineReport || { merchants: [], topAnomalies: [] },
      timeSeriesReport: analytics.timeSeriesReport || { periods: [], merchantTrends: [], countryTrends: [], worseningMerchants: [], worseningCountries: [] },
      optionalSignalsReport: analytics.optionalSignalsReport || { binMismatches: [], sharedIdentifiers: [] },
      reasonCodeReport: analytics.reasonCodeReport || { available: false, categories: [] },
      merchantVelocityReport: analytics.merchantVelocityReport || { topClusters: [] },
      thresholdSimulation: meta.thresholdSimulation || {
        available: false,
        unavailableReason: null,
        defaultThreshold: 65,
        rows: [],
        recommendations: { maxRecall: null, maxPrecision: null, balancedF1: null }
      },
      networkThresholds,
      roiPanel,
      roiCalculatorDefaults,
      validationMetrics: meta.validationMetrics || buildValidationMetrics(finalTransactions, { fieldMap: meta.fieldMap }),
      countryBreakdown,
      countryRiskIntelligence: {
        note: dataProvenanceNote,
        regionRiskPoints: T.countryIntelligence.regionRiskPoints,
        countries: buildCountryRiskIntelligenceReport(finalTransactions)
      },
      merchantBreakdown,
      transactions: finalTransactions.map(t => {
        const label = resolveTransactionLabel(t);
        return {
        id:             t.id,
        merchantId:     t.merchantId,
        merchant:       t.merchant,
        country:        t.country,
        countryCode:    t.countryCode,
        countryDisplay: t.countryDisplay,
        amount:         t.amount,
        currency:       t.currency,
        method:         t.method,
        date:           t.date,
        chargeback:     t.chargeback,
        actualOutcome:  label.labeled ? label.actual : null,
        chargebackReason: t.chargebackReason,
        chargebackReasonCode: t.chargebackReasonCode,
        chargebackReasonCategory: t.chargebackReasonCategory,
        cardBin:        t.cardBin,
        cardBinLength:  t.cardBinLength,
        cardNetwork:    t.cardNetwork || inferCardNetwork(t),
        issuerCountry:  t.issuerCountry,
        issuerCountryCode: t.issuerCountryCode,
        disputeOutcome: t.disputeOutcome,
        disputeDate:    t.disputeDate,
        settledAt:      t.settledAt,
        settlementLagDays: t.settlementLagDays,
        transactionId:  t.id,
        timestamp:      t.timestamp,
        velocity24h:    t.velocity24h,
        deviceId:       t.deviceId,
        ipAddress:      t.ipAddress,
        riskScore:      t.riskScore,
        heuristicRiskScore: t.heuristicRiskScore,
        finalRiskScore: t.finalRiskScore,
        riskLevel:      t.riskLevel,
        riskBreakdown:  t.riskBreakdown,
        scoreBreakdown: t.scoreBreakdown,
        triggeredRules: t.triggeredRules,
        integrityFlags: t.integrityFlags,
        advancedFlags:  t.advancedFlags,
        aiReason:       t.aiReason,
        zScore:         t._zScore,
        countryRisk:    t.countryRisk || null
      };
      })
    };
  }

  // ============================================================
  // UTILITIES
  // ============================================================
  _addFlag(transaction, flag) {
    if (!transaction.integrityFlags.includes(flag)) {
      transaction.integrityFlags.push(flag);
    }
    if (transaction.advancedFlags && !transaction.advancedFlags.includes(flag)) {
      transaction.advancedFlags.push(flag);
    }
  }

  _groupBy(items, keyFn) {
    return items.reduce((groups, item) => {
      const key = keyFn(item) || "Unknown";
      if (!groups[key]) groups[key] = [];
      groups[key].push(item);
      return groups;
    }, {});
  }

  _monthKey(timestamp) {
    const date = new Date(timestamp);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
  }

  _weekKey(timestamp) {
    const date = new Date(timestamp);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    const days = Math.floor((date - yearStart) / 86400000);
    const week = Math.ceil((days + yearStart.getUTCDay() + 1) / 7);
    return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
  }

  _summarizePeriods(transactions, periodKey) {
    const periodGroups = this._groupBy(transactions, t => periodKey(t.timestamp));
    return Object.entries(periodGroups)
      .map(([period, txns]) => {
        const chargebacks = txns.filter(t => t.chargeback);
        return {
          period,
          transactions: txns.length,
          chargebacks: chargebacks.length,
          chargebackRate: parseFloat((chargebacks.length / txns.length * 100).toFixed(2)),
          volume: parseFloat(txns.reduce((sum, t) => sum + t.amount, 0).toFixed(2))
        };
      })
      .sort((a, b) => a.period.localeCompare(b.period));
  }

  _calculateEntityTrends(transactions, entityFn, periodKey, entityType, minEntityTransactions = 5) {
    const entityGroups = this._groupBy(transactions, entityFn);
    return Object.entries(entityGroups)
      .map(([name, txns]) => {
        const insufficientSample = txns.length < minEntityTransactions;
        const periods = this._summarizePeriods(txns, periodKey);
        if (periods.length < 2 || insufficientSample) {
          const latest = periods[periods.length - 1] || { period: "n/a", chargebackRate: 0, chargebacks: 0, transactions: txns.length };
          return {
            entityType,
            name,
            currentPeriod: latest.period,
            previousPeriod: null,
            currentRate: latest.chargebackRate,
            previousRate: null,
            deltaPctPoints: 0,
            currentChargebacks: latest.chargebacks,
            currentTransactions: latest.transactions,
            isWorsening: false,
            insufficientSample
          };
        }

        const current = periods[periods.length - 1];
        const previous = periods[periods.length - 2];
        const delta = parseFloat((current.chargebackRate - previous.chargebackRate).toFixed(2));
        const hasEnoughPeriodSample =
          current.transactions >= this.MIN_TREND_PERIOD_TXNS &&
          previous.transactions >= this.MIN_TREND_PERIOD_TXNS;
        return {
          entityType,
          name,
          currentPeriod: current.period,
          previousPeriod: previous.period,
          currentRate: current.chargebackRate,
          previousRate: previous.chargebackRate,
          deltaPctPoints: delta,
          currentChargebacks: current.chargebacks,
          currentTransactions: current.transactions,
          isWorsening: hasEnoughPeriodSample && current.chargebacks > 0 && delta >= 15,
          insufficientSample: !hasEnoughPeriodSample
        };
      })
      .sort((a, b) =>
        Number(b.isWorsening) - Number(a.isWorsening) ||
        b.deltaPctPoints - a.deltaPctPoints ||
        b.currentChargebacks - a.currentChargebacks
      );
  }

  _aggregateScoreBreakdowns(transactions) {
    const totals = {};
    transactions.forEach(t => {
      const breakdown = t.scoreBreakdown || {};
      Object.entries(breakdown).forEach(([component, value]) => {
        totals[component] = (totals[component] || 0) + (Number(value) || 0);
      });
    });

    const transactionCount = transactions.length || 1;
    const components = Object.entries(totals)
      .map(([component, totalPoints]) => ({
        component,
        totalPoints: parseFloat(totalPoints.toFixed(2)),
        avgPointsPerTxn: parseFloat((totalPoints / transactionCount).toFixed(2))
      }))
      .sort((a, b) => b.totalPoints - a.totalPoints);

    return {
      transactionCount: transactions.length,
      components
    };
  }

  _buildMerchantRiskSummaries(transactions) {
    const merchantMap = {};
    transactions.forEach(t => {
      if (!merchantMap[t.merchant]) {
        merchantMap[t.merchant] = {
          merchant: t.merchant,
          totalTransactions: 0,
          highRiskCount: 0,
          chargebackCount: 0,
          totalVolumeUSD: 0,
          highRiskExposureUSD: 0,
          avgFinalRiskScore: 0
        };
      }
      const row = merchantMap[t.merchant];
      row.totalTransactions++;
      row.totalVolumeUSD += Number(t.amount) || 0;
      row.avgFinalRiskScore += Number(t.finalRiskScore) || 0;
      if (t.riskLevel === "HIGH" || t.riskLevel === "CRITICAL") {
        row.highRiskCount++;
        row.highRiskExposureUSD += Number(t.amount) || 0;
      }
      if (t.chargeback) row.chargebackCount++;
    });

    return Object.values(merchantMap)
      .map(row => ({
        ...row,
        chargebackRatePercent: parseFloat(((row.chargebackCount / row.totalTransactions) * 100).toFixed(2)),
        highRiskRatePercent: parseFloat(((row.highRiskCount / row.totalTransactions) * 100).toFixed(2)),
        totalVolumeUSD: parseFloat(row.totalVolumeUSD.toFixed(2)),
        highRiskExposureUSD: parseFloat(row.highRiskExposureUSD.toFixed(2)),
        avgFinalRiskScore: parseFloat((row.avgFinalRiskScore / row.totalTransactions).toFixed(2))
      }))
      .sort((a, b) => b.highRiskExposureUSD - a.highRiskExposureUSD || b.chargebackCount - a.chargebackCount)
      .slice(0, 20);
  }

  _buildCountryRiskSummaries(transactions) {
    const countryMap = {};
    transactions.forEach(t => {
      const key = t.countryDisplay || t.country || "Unknown";
      if (!countryMap[key]) {
        countryMap[key] = {
          country: key,
          countryCode: t.countryCode || null,
          totalTransactions: 0,
          highRiskCount: 0,
          chargebackCount: 0,
          totalVolumeUSD: 0,
          highRiskExposureUSD: 0
        };
      }
      const row = countryMap[key];
      row.totalTransactions++;
      row.totalVolumeUSD += Number(t.amount) || 0;
      if (t.riskLevel === "HIGH" || t.riskLevel === "CRITICAL") {
        row.highRiskCount++;
        row.highRiskExposureUSD += Number(t.amount) || 0;
      }
      if (t.chargeback) row.chargebackCount++;
    });

    return Object.values(countryMap)
      .map(row => ({
        ...row,
        riskTier: getCountryRisk(row.countryCode || row.country).riskTier,
        chargebackRatePercent: parseFloat(((row.chargebackCount / row.totalTransactions) * 100).toFixed(2)),
        highRiskRatePercent: parseFloat(((row.highRiskCount / row.totalTransactions) * 100).toFixed(2)),
        totalVolumeUSD: parseFloat(row.totalVolumeUSD.toFixed(2)),
        highRiskExposureUSD: parseFloat(row.highRiskExposureUSD.toFixed(2))
      }))
      .sort((a, b) => b.chargebackRatePercent - a.chargebackRatePercent || b.highRiskExposureUSD - a.highRiskExposureUSD)
      .slice(0, 20);
  }

  _buildIntegrityFlagSummary(transactions, integrityReport = {}) {
    const counts = {};
    transactions.forEach(t => {
      (t.integrityFlags || []).forEach(flag => {
        counts[flag] = (counts[flag] || 0) + 1;
      });
    });

    const topFlags = Object.entries(counts)
      .map(([flag, count]) => ({ flag, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);

    return {
      totals: integrityReport.summary || {},
      topFlags
    };
  }

  _sanitizeOptionalSignalsForAI(optionalSignalsReport = {}) {
    const binMismatches = (optionalSignalsReport.binMismatches || []).map(item => ({
      id: item.id,
      merchant: item.merchant,
      type: item.type || "BIN_ISSUER",
      cardBinMasked: item.cardBin ? this._maskCardBin(item.cardBin) : null,
      issuerCountry: item.issuerCountry || null,
      ipCountry: item.ipCountry || null,
      transactionCountry: item.transactionCountry || null
    }));

    const sharedIdentifiers = (optionalSignalsReport.sharedIdentifiers || []).map(item => ({
      type: item.type,
      valueMasked: this._maskIdentifier(item.value),
      transactionCount: item.transactionCount,
      merchantCount: item.merchantCount,
      chargebackCount: item.chargebackCount,
      merchants: (item.merchants || []).slice(0, 5)
    }));

    return {
      available: optionalSignalsReport.available || {},
      binMismatches: binMismatches.slice(0, 25),
      sharedIdentifiers: sharedIdentifiers.slice(0, 20)
    };
  }

  _maskIdentifier(value) {
    const raw = String(value || "");
    if (!raw) return "";
    if (raw.includes("@")) {
      const [user, domain] = raw.split("@");
      return `${user.slice(0, 2)}***@${domain}`;
    }
    if (raw.length <= 2) return `${raw.slice(0, 1)}***`;
    if (raw.length <= 6) return `${raw.slice(0, 1)}***${raw.slice(-1)}`;
    return `${raw.slice(0, 3)}***${raw.slice(-2)}`;
  }

  _maskCardBin(value) {
    const raw = String(value || "").replace(/\D/g, "");
    if (!raw) return null;
    if (raw.length <= 4) return `${raw.slice(0, 1)}***`;
    return `${raw.slice(0, 2)}****${raw.slice(-2)}`;
  }

  _median(arr) {
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0
      ? sorted[mid]
      : parseFloat(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(2));
  }

  _mode(arr) {
    const freq = {};
    arr.forEach(v => freq[v] = (freq[v] || 0) + 1);
    return Object.entries(freq).sort((a, b) => b[1] - a[1])[0]?.[0];
  }
}

module.exports = { ChargebackRiskEngine, CoinflowRiskEngine: ChargebackRiskEngine };
