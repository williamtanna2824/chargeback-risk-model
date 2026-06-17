/**
 * Coinflow chargeback-risk platform pressure test.
 *
 * Generates synthetic + adversarial datasets, runs them through the real
 * CoinflowRiskEngine, exports the ML dataset, and emits one runtime-evidence
 * event per hypothesis (H1..H14) to the debug ingest endpoint.
 *
 * This file is a TEST HARNESS / instrumentation. It does not modify engine logic.
 */

// Avoid any real Claude network call: force AI to be skipped.
delete process.env.ANTHROPIC_API_KEY;

const fs = require("fs");
const path = require("path");

const { CoinflowRiskEngine } = require("../lib/engine");
const { reportToMlRows, mlDatasetToCsv, ML_COLUMNS } = require("../lib/ml-dataset-export");
const T = require("../lib/config/risk-thresholds");

const OUT_DIR = __dirname;
const RUN_ID = process.env.PT_RUN_ID || "run1";

// ── deterministic RNG ──────────────────────────────────────────
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(20260604);
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const randint = (a, b) => a + Math.floor(rng() * (b - a + 1));

// ── evidence collection (written to evidence_summary.json) ──────
const logBuffer = [];
async function logEvidence(hypothesisId, message, data) {
  logBuffer.push({ hypothesisId, runId: RUN_ID, message, data });
}

function newEngine() {
  return new CoinflowRiskEngine({ apiKey: null });
}

async function runEngine(rows, options = {}) {
  const engine = newEngine();
  return engine.analyze(rows, { chargebackMode: options.chargebackMode || "inferred", ...options });
}

function fmt(n) { return Math.round(n * 1000) / 1000; }
function histogram(values, edges) {
  // edges e.g. [35,65,85] -> LOW<35, MEDIUM, HIGH, CRITICAL
  const bins = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  values.forEach(v => {
    if (v >= edges[2]) bins.CRITICAL++;
    else if (v >= edges[1]) bins.HIGH++;
    else if (v >= edges[0]) bins.MEDIUM++;
    else bins.LOW++;
  });
  return bins;
}

let TXN = 0;
function txid(prefix = "PT") { TXN++; return `${prefix}-${String(TXN).padStart(5, "0")}`; }

// Base clean row builder
function baseRow(over = {}) {
  return {
    transaction_id: txid(),
    merchant: "CleanCo",
    merchant_id: "MID-CLEAN",
    country: "United States",
    amount: "100",
    currency: "USD",
    payment_method: "Credit Card",
    date: "2026-02-15",
    is_chargeback: "false",
    chargeback_status: "None",
    chargeback_reason_code: "",
    chargeback_reason: "",
    dispute_date: "",
    days_to_dispute: "",
    settlement_date: "",
    refund_amount: "",
    refunded: "no",
    card_bin: "411111",
    issuer_country: "United States",
    ip_country: "United States",
    ip_address: "10.0.0.1",
    device_id: "",
    customer_id: "",
    email: "",
    ...over
  };
}

const ALL_RAW_ROWS = []; // accumulate for the raw dashboard CSV deliverable
function collect(rows) { ALL_RAW_ROWS.push(...rows); return rows; }

// ════════════════════════════════════════════════════════════════
//  SCENARIOS + HYPOTHESIS EVIDENCE
// ════════════════════════════════════════════════════════════════

async function H4_amountThresholds() {
  // Clean, low-risk transactions at various amounts — only amount varies.
  const amounts = [500, 900, 1000, 2500, 4999, 5000, 9999, 10000, 25000, 75000, 250000];
  const rows = collect(amounts.map(a => baseRow({
    merchant: "BlueChip Capital", merchant_id: "MID-BLUE",
    amount: String(a), payment_method: "Debit Card",
    date: "2026-03-0" + (1 + (amounts.indexOf(a) % 9))
  })));
  const r = await runEngine(rows);
  const detail = r.transactions.map(t => ({
    amount: t.amount, score: t.riskScore, final: t.finalRiskScore, level: t.riskLevel,
    amountPts: t.scoreBreakdown.amountRisk,
    roundFlag: t.integrityFlags.includes("ROUND_NUMBER_BIAS")
  }));
  const cleanFlaggedReview = detail.filter(d => d.final >= 65).length;
  await logEvidence("H4", "Clean low-risk txns at increasing amounts (only amount varies)", {
    detail, cleanReachingReview65: cleanFlaggedReview, total: detail.length,
    amountScoring: T.amountScoring, amountTiers: T.amountTiersUsd
  });
}

async function H5_countryRisk() {
  const countries = [
    "United States", "Brazil", "Nigeria",   // LOW / MEDIUM / HIGH listed
    "Poland", "Greece", "Iceland", "Estonia", "Slovenia", // legit but UNLISTED -> UNKNOWN
    "Unknown", ""                            // missing
  ];
  const rows = collect(countries.map((c, i) => baseRow({
    merchant: `GShop_${i}`, merchant_id: `MID-G${i}`,
    country: c, amount: String(317 + i * 11), payment_method: "Debit Card",
    issuer_country: c || "", ip_country: c || "",
    date: `2026-03-${String(11 + i).padStart(2, "0")}`
  })));
  const r = await runEngine(rows);
  const detail = r.transactions.map(t => ({
    country: t.country, countryPts: t.scoreBreakdown.countryRisk,
    score: t.riskScore, level: t.riskLevel, flags: t.integrityFlags
  }));
  await logEvidence("H5", "Country risk points: UNKNOWN vs MEDIUM vs LOW", {
    detail, scorePoints: T.countryRisk.scorePoints,
    note: "UNKNOWN scorePoints vs MEDIUM scorePoints"
  });
}

async function H6_merchantCbBands() {
  // merchants with controlled chargeback rates near the 5% and 20% band edges
  const targets = [
    { rate: 0.04, name: "M_4pct" }, { rate: 0.05, name: "M_5pct" },
    { rate: 0.19, name: "M_19pct" }, { rate: 0.20, name: "M_20pct" },
    { rate: 0.049, name: "M_4_9pct" }, { rate: 0.21, name: "M_21pct" }
  ];
  const rows = [];
  targets.forEach((tg, mi) => {
    const N = 100;
    const cbCount = Math.round(N * tg.rate);
    for (let i = 0; i < N; i++) {
      rows.push(baseRow({
        merchant: tg.name, merchant_id: `MID-${mi}`,
        amount: String(200 + (i % 5) * 13),
        is_chargeback: i < cbCount ? "true" : "false",
        chargeback_status: i < cbCount ? "lost" : "None",
        date: `2026-03-${String(1 + (i % 27)).padStart(2, "0")}`
      }));
    }
  });
  collect(rows);
  const r = await runEngine(rows);
  const byMerchant = {};
  r.transactions.forEach(t => {
    byMerchant[t.merchant] = byMerchant[t.merchant] || { flags: new Set(), mbPts: 0 };
    t.integrityFlags.forEach(f => { if (f.startsWith("MERCHANT_CHARGEBACK_RATE")) byMerchant[t.merchant].flags.add(f); });
    byMerchant[t.merchant].mbPts = t.scoreBreakdown.merchantBaselineRisk;
  });
  const baseline = (r.merchantBaselineReport.merchants || []).map(m => ({
    merchant: m.merchant, cbRate: m.chargebackRate, flags: m.flags
  }));
  await logEvidence("H6", "Merchant chargeback-rate band assignment near 5% / 20% edges", {
    baseline, bands: T.merchantChargebackRateBands,
    flagsByMerchant: Object.fromEntries(Object.entries(byMerchant).map(([k, v]) => [k, [...v.flags]]))
  });
}

async function H7_velocity() {
  // A legitimate high-volume merchant: many small clean txns in one day.
  const rows = [];
  const N = 60;
  for (let i = 0; i < N; i++) {
    rows.push(baseRow({
      merchant: "QuickMart", merchant_id: "MID-QM",
      amount: String(5 + (i % 7)),
      velocity_24h: String(N),
      date: "2026-04-10",
      customer_id: `CUST-${i}`
    }));
  }
  collect(rows);
  const r = await runEngine(rows);
  const flagged = r.transactions.filter(t => t.integrityFlags.some(f => f.includes("VELOCITY")));
  const sample = r.transactions[0];
  await logEvidence("H7", "Normal high-volume merchant (60 clean small txns/day)", {
    totalTxns: N, velocityFlaggedCount: flagged.length,
    sampleFlags: sample.integrityFlags, sampleScore: sample.riskScore, sampleLevel: sample.riskLevel,
    velocityViolations: r.integrityReport.summary.velocityViolations,
    velocity24hHighThreshold: T.velocityRules.columnHigh24hMin,
    burstMin: T.velocityRules.burstMinTxnCount
  });
}

async function H8_duplicates() {
  // Legitimate repeated identical prices: fixed-price product & subscription, same day, different customers.
  const rows = [];
  for (let i = 0; i < 30; i++) {
    rows.push(baseRow({
      merchant: "CoffeeBar", merchant_id: "MID-CB",
      amount: "4.50", date: "2026-04-12", customer_id: `C-${i}`, card_bin: "455555"
    }));
  }
  for (let i = 0; i < 25; i++) {
    rows.push(baseRow({
      merchant: "StreamCo", merchant_id: "MID-SC",
      amount: "9.99", date: "2026-04-12", customer_id: `S-${i}`, card_bin: "522222"
    }));
  }
  collect(rows);
  const r = await runEngine(rows);
  const dupFlagged = r.transactions.filter(t => t.integrityFlags.includes("POTENTIAL_DUPLICATE"));
  await logEvidence("H8", "Legit repeated fixed prices (coffee $4.50, subscription $9.99) same day", {
    totalTxns: rows.length, potentialDuplicateFlagged: dupFlagged.length,
    duplicateGroups: r.integrityReport.duplicates.map(d => ({ type: d.type, count: d.transactions.length })),
    dupKeyDefinition: "merchant|amount|date",
    sampleDupScore: dupFlagged[0]?.riskScore, sampleDupLevel: dupFlagged[0]?.riskLevel
  });
}

async function H9_zscore() {
  // (a) tiny dataset n=3 with one clear outlier
  const small = collect([
    baseRow({ merchant: "SmallSet", amount: "100", date: "2026-05-01" }),
    baseRow({ merchant: "SmallSet", amount: "120", date: "2026-05-02" }),
    baseRow({ merchant: "SmallSet", amount: "5000", date: "2026-05-03" })
  ]);
  const rSmall = await runEngine(small);
  const smallDetail = rSmall.transactions.map(t => ({ amount: t.amount, z: t.zScore, outlier: t.integrityFlags.some(f => f.startsWith("AMOUNT_OUTLIER")) }));

  // (b) skewed dataset: one mega outlier inflates std so a genuine 4x-median txn is masked
  const skewRows = [];
  for (let i = 0; i < 19; i++) skewRows.push(baseRow({ merchant: "SkewSet", amount: String(100 + (i % 3) * 10), date: `2026-05-${String(4 + i).padStart(2, "0")}` }));
  skewRows.push(baseRow({ merchant: "SkewSet", amount: "400", date: "2026-05-24" }));   // genuine 4x outlier-ish
  skewRows.push(baseRow({ merchant: "SkewSet", amount: "1000000", date: "2026-05-25" })); // mega outlier inflates std
  collect(skewRows);
  const rSkew = await runEngine(skewRows);
  const z400 = rSkew.transactions.find(t => t.amount === 400);
  const stats = rSkew.portfolioSummary.amountStats;
  const flaggedCount = rSkew.transactions.filter(t => t.integrityFlags.some(f => f.startsWith("AMOUNT_OUTLIER"))).length;
  await logEvidence("H9", "z-score threshold 2.5 on tiny (n=3) and skewed datasets", {
    zThreshold: T.statisticalDetection.zScoreThreshold,
    smallDataset: smallDetail,
    skewStats: { mean: stats.mean, stdDev: stats.stdDev, median: stats.median, max: stats.max },
    genuine4xTxn: { amount: z400?.amount, z: z400?.zScore, flaggedOutlier: z400?.integrityFlags.some(f => f.startsWith("AMOUNT_OUTLIER")) },
    totalOutliersFlaggedInSkew: flaggedCount,
    note: "engine uses population std (÷N); single mega outlier inflates std and masks genuine outliers"
  });
}

async function H10_labelInference() {
  // Rows that are NOT chargebacks but may be mislabeled by inference.
  const rows = collect([
    baseRow({ merchant: "RefundShop", transaction_id: txid(), chargeback_status: "", refund_amount: "50", refunded: "yes", chargeback_reason: "Customer requested refund" }),
    baseRow({ merchant: "WonDispute", transaction_id: txid(), chargeback_status: "Won", is_chargeback: "" }), // merchant WON -> not a chargeback
    baseRow({ merchant: "Reversal", transaction_id: txid(), chargeback_status: "reversed_cb", is_chargeback: "" }),
    baseRow({ merchant: "Returned", transaction_id: txid(), chargeback_status: "returned", is_chargeback: "" }),
    baseRow({ merchant: "OpenCase", transaction_id: txid(), chargeback_status: "under review", is_chargeback: "" }),
    baseRow({ merchant: "CleanNone", transaction_id: txid(), chargeback_status: "None", is_chargeback: "false" }),
    baseRow({ merchant: "RealFraud", transaction_id: txid(), chargeback_status: "lost", is_chargeback: "true", chargeback_reason: "Fraud - unauthorized" })
  ]);
  // Use inferred mode (default dashboard behavior)
  const r = await runEngine(rows, { chargebackMode: "inferred" });
  const detail = r.transactions.map(t => ({
    merchant: t.merchant, status: t.disputeOutcome, refund: t.refundAmount,
    chargeback: t.chargeback, labelSource: t.chargebackReason, actualOutcome: t.actualOutcome
  }));
  // Build ML rows to inspect chargeback_label assigned
  const mlRows = reportToMlRows(r);
  const labelDetail = mlRows.map((m, i) => ({ merchant: r.transactions[i].merchant, chargeback_label: m.chargeback_label, rule_score: m.rule_based_risk_score }));
  const falseChargebacks = r.transactions.filter(t => t.chargeback && ["RefundShop", "WonDispute", "Reversal", "Returned"].includes(t.merchant));
  await logEvidence("H10", "Inferred labels on refunds / won-disputes / reversed / returned / open cases", {
    detail, labelDetail,
    falselyLabeledChargeback: falseChargebacks.map(t => t.merchant),
    falseCount: falseChargebacks.length
  });
}

// Realistic dataset for H1, H2, H3, H14 + ML export (H11/H12/H13)
function buildRealisticDataset(n, baseCbRate) {
  const merchants = [];
  for (let i = 0; i < 25; i++) merchants.push({ name: `Merch_${i}`, id: `RMID-${i}`, base: 50 + randint(0, 1500) });
  const lowCountries = ["United States", "Canada", "United Kingdom", "Germany", "France", "Japan", "Australia"];
  const medCountries = ["Brazil", "India", "Mexico", "Turkey"];
  const highCountries = ["Nigeria", "Ukraine", "Venezuela"];
  const unlisted = ["Poland", "Greece", "Estonia", "Croatia"];
  const methods = ["Credit Card", "Debit Card", "ACH", "Wire", "PayPal", "Crypto", "Bank Transfer"];

  const rows = [];
  for (let i = 0; i < n; i++) {
    const m = pick(merchants);
    // risk factors
    const r0 = rng();
    let country;
    if (r0 < 0.7) country = pick(lowCountries);
    else if (r0 < 0.85) country = pick(medCountries);
    else if (r0 < 0.93) country = pick(highCountries);
    else country = pick(unlisted);
    const method = pick(methods);
    const amount = Math.max(5, Math.round((m.base * (0.3 + rng() * 2.5)) * 100) / 100);
    const issuer = rng() < 0.9 ? country : pick(lowCountries);
    const ip = rng() < 0.92 ? country : pick([...lowCountries, ...highCountries]);
    const device = rng() < 0.05 ? `DEV-SHARED-${randint(0, 4)}` : `DEV-${i}`;

    // Ground-truth chargeback probability driven by real risk
    let p = baseCbRate;
    if (highCountries.includes(country)) p += 0.12;
    if (medCountries.includes(country)) p += 0.04;
    if (method === "Crypto") p += 0.06;
    if (method === "Credit Card") p += 0.02;
    if (amount > 5000) p += 0.05;
    if (ip !== country) p += 0.08;
    if (device.startsWith("DEV-SHARED")) p += 0.15;
    const isCb = rng() < Math.min(0.9, p);

    const day = 1 + (i % 27);
    const month = 1 + (i % 6);
    const date = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    rows.push({
      transaction_id: txid("RT"),
      merchant: m.name, merchant_id: m.id,
      country, amount: String(amount), currency: "USD",
      payment_method: method, date,
      is_chargeback: isCb ? "true" : "false",
      chargeback_status: isCb ? "lost" : "None",
      chargeback_reason_code: isCb ? pick(["10.4", "13.1", "12.6", "13.3"]) : "",
      chargeback_reason: isCb ? pick(["Fraud", "Item not received", "Duplicate", "Not as described"]) : "",
      dispute_date: isCb ? date : "",
      days_to_dispute: isCb ? String(randint(5, 130)) : "",
      settlement_date: date,
      refund_amount: isCb && rng() < 0.3 ? String(amount) : "",
      refunded: isCb && rng() < 0.3 ? "yes" : "no",
      card_bin: pick(["411111", "522222", "344444", "455555", "601111"]),
      issuer_country: issuer, ip_country: ip, ip_address: `8.8.${randint(0, 255)}.${i % 255}`,
      device_id: device, customer_id: `RC-${randint(0, n)}`, email: ""
    });
  }
  return rows;
}

async function H1_H2_H3_H14_realistic() {
  const rows = collect(buildRealisticDataset(900, 0.03)); // ~realistic imbalance baseline
  const r = await runEngine(rows);
  const txns = r.transactions;

  // H1: band distribution for clean vs chargeback
  const clean = txns.filter(t => !t.chargeback).map(t => t.finalRiskScore);
  const cb = txns.filter(t => t.chargeback).map(t => t.finalRiskScore);
  const cleanBands = histogram(clean, [35, 65, 85]);
  const cbBands = histogram(cb, [35, 65, 85]);
  await logEvidence("H1", "finalRiskScore band distribution: clean vs chargeback (bands 35/65/85)", {
    bands: T.finalRiskScoreBands,
    cleanCount: clean.length, chargebackCount: cb.length,
    cleanBands, chargebackBands: cbBands,
    cleanPctInMediumPlus: fmt(((cleanBands.MEDIUM + cleanBands.HIGH + cleanBands.CRITICAL) / Math.max(1, clean.length)) * 100),
    chargebackPctInLow: fmt((cbBands.LOW / Math.max(1, cb.length)) * 100),
    cleanScoreP50: clean.sort((a, b) => a - b)[Math.floor(clean.length / 2)],
    cbScoreP50: cb.sort((a, b) => a - b)[Math.floor(cb.length / 2)]
  });

  // H2: divergence finalRiskScore vs riskScore vs riskLevel
  let scoreNeqFinal = 0, levelMismatch = 0, finalOver100 = 0;
  const examples = [];
  txns.forEach(t => {
    if (t.riskScore !== t.finalRiskScore) scoreNeqFinal++;
    if (t.finalRiskScore > 100) finalOver100++;
    const lvlFromFinal = T.resolveRiskLevel(t.finalRiskScore);
    if (lvlFromFinal !== t.riskLevel) {
      levelMismatch++;
      if (examples.length < 8) examples.push({ id: t.id, riskScore: t.riskScore, finalRiskScore: t.finalRiskScore, riskLevel: t.riskLevel, levelIfFromFinal: lvlFromFinal });
    }
  });
  await logEvidence("H2", "Divergence between riskScore, finalRiskScore and riskLevel", {
    total: txns.length, riskScoreNeqFinalRiskScore: scoreNeqFinal,
    finalRiskScoreOver100: finalOver100,
    riskLevelMismatchVsFinal: levelMismatch, examples,
    note: "riskLevel derived from capped riskScore; finalRiskScore (sum of scoreBreakdown) is uncapped and used by validation/threshold/ML"
  });

  // H3: threshold simulation
  await logEvidence("H3", "Threshold sweep on labeled data (is score 65 the right review cutoff?)", {
    defaultThreshold: r.thresholdSimulation.defaultThreshold,
    available: r.thresholdSimulation.available,
    rows: r.thresholdSimulation.rows.map(x => ({ threshold: x.threshold, precision: x.precision, recall: x.recall, f1: x.f1, flagged: x.transactionsFlagged, cbCaught: x.estimatedChargebacksCaught, cleanFlagged: x.estimatedCleanIncorrectlyFlagged })),
    recommendations: r.thresholdSimulation.recommendations
  });

  // H14: validation exclusions
  await logEvidence("H14", "Validation-metrics row exclusion vs total", {
    total: txns.length,
    labeledRowCount: r.validationMetrics.labeledRowCount,
    excludedRowCount: r.validationMetrics.excludedRowCount,
    excludedPct: fmt((r.validationMetrics.excludedRowCount / txns.length) * 100),
    metricsAvailable: r.validationMetrics.available,
    warnings: r.validationMetrics.warnings
  });

  return r;
}

async function H14_weakLabels() {
  // Dataset where most rows have NO definitive outcome (no chargeback col, no dispute outcome).
  const rows = [];
  for (let i = 0; i < 200; i++) {
    rows.push({
      transaction_id: txid("WL"),
      merchant: `WL_${i % 10}`, merchant_id: `WLMID-${i % 10}`,
      country: "United States", amount: String(100 + i), currency: "USD",
      payment_method: "Credit Card", date: `2026-02-${String(1 + (i % 27)).padStart(2, "0")}`
      // no chargeback / dispute / refund columns at all -> weak labels
    });
  }
  collect(rows);
  const r = await runEngine(rows, { chargebackMode: "strict" });
  await logEvidence("H14b", "Weak-label dataset (no outcome columns) — validation availability", {
    total: rows.length,
    metricsAvailable: r.validationMetrics.available,
    unavailableReason: r.validationMetrics.unavailableReason,
    labeledRowCount: r.validationMetrics.labeledRowCount,
    excludedRowCount: r.validationMetrics.excludedRowCount
  });
}

// ════════════════════════════════════════════════════════════════
//  ML DATASET EXPORT (feeds Python H11/H12/H13)
// ════════════════════════════════════════════════════════════════
async function exportMlDatasets(realisticReport) {
  // (1) export the realistic ~3% imbalance dataset
  const mlRows = reportToMlRows(realisticReport);
  const csv = mlDatasetToCsv(mlRows);
  fs.writeFileSync(path.join(OUT_DIR, "ml_pressure_dataset.csv"), csv);

  // (2) a more severe imbalance set (~1.5%) for stability comparison
  const severeRows = buildRealisticDataset(1200, 0.012);
  const rSevere = await runEngine(severeRows);
  const csvSevere = mlDatasetToCsv(reportToMlRows(rSevere));
  fs.writeFileSync(path.join(OUT_DIR, "ml_pressure_dataset_imbalanced.csv"), csvSevere);

  const cbCount = mlRows.filter(m => m.chargeback_label === 1).length;
  const cbCountSevere = reportToMlRows(rSevere).filter(m => m.chargeback_label === 1).length;
  await logEvidence("H11", "ML export class balance for training", {
    realistic: { rows: mlRows.length, chargebacks: cbCount, rate: fmt(cbCount / mlRows.length * 100) },
    imbalanced: { rows: severeRows.length, chargebacks: cbCountSevere, rate: fmt(cbCountSevere / severeRows.length * 100) },
    columns: ML_COLUMNS
  });
  return { rows: mlRows.length, cbCount };
}

function writeRawDashboardCsv() {
  const headers = [
    "transaction_id", "merchant", "merchant_id", "country", "amount", "currency", "payment_method", "date",
    "is_chargeback", "chargeback_status", "chargeback_reason_code", "chargeback_reason", "dispute_date",
    "days_to_dispute", "settlement_date", "refund_amount", "refunded", "card_bin", "issuer_country",
    "ip_country", "ip_address", "device_id", "customer_id", "email", "velocity_24h"
  ];
  const esc = (v) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.join(",")];
  ALL_RAW_ROWS.forEach(row => lines.push(headers.map(h => esc(row[h])).join(",")));
  fs.writeFileSync(path.join(OUT_DIR, "raw_dashboard_input.csv"), lines.join("\n"));
  return ALL_RAW_ROWS.length;
}

(async () => {
  console.log("== Coinflow pressure test ==");
  await H4_amountThresholds();
  await H5_countryRisk();
  await H6_merchantCbBands();
  await H7_velocity();
  await H8_duplicates();
  await H9_zscore();
  await H10_labelInference();
  const realistic = await H1_H2_H3_H14_realistic();
  await H14_weakLabels();
  const ml = await exportMlDatasets(realistic);
  const rawCount = writeRawDashboardCsv();

  // local summary deliverable (not the debug log)
  fs.writeFileSync(path.join(OUT_DIR, "evidence_summary.json"), JSON.stringify(logBuffer, null, 2));
  console.log(`raw dashboard rows: ${rawCount}`);
  console.log(`ml dataset rows: ${ml.rows} (chargebacks: ${ml.cbCount})`);
  console.log(`evidence events: ${logBuffer.length}`);
  console.log("Wrote: raw_dashboard_input.csv, ml_pressure_dataset.csv, ml_pressure_dataset_imbalanced.csv, evidence_summary.json");
})().catch(e => { console.error("HARNESS ERROR:", e); process.exit(1); });
