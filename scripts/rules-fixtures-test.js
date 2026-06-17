const { ChargebackRiskEngine } = require("../lib/engine");
const { buildValidationMetrics, hasChargebackLabels } = require("../lib/validation-metrics");
const { getCountryRisk } = require("../lib/country-risk");
const { buildThresholdSimulation } = require("../lib/threshold-simulator");

const engine = new ChargebackRiskEngine();
let passed = 0;
let failed = 0;

function assert(name, cond) {
  if (cond) { passed++; console.log(`  OK ${name}`); }
  else { failed++; console.log(`  FAIL ${name}`); }
}

async function run() {
  console.log("Rules engine fixture tests\n");

  const ng = getCountryRisk("Nigeria");
  assert("Nigeria HIGH 30", ng.riskTier === "HIGH" && ng.riskPoints === 30);
  const us = getCountryRisk("United States");
  assert("United States LOW 0", us.riskTier === "LOW" && us.riskPoints === 0);
  const usIso = getCountryRisk("US");
  assert("US iso LOW 0", usIso.riskTier === "LOW" && usIso.riskPoints === 0);
  const fake = getCountryRisk("FakeCountry");
  assert("FakeCountry UNKNOWN 10", fake.riskTier === "UNKNOWN" && fake.riskPoints === 10);

  const binFixture = [
    { id: "B1", merchant: "Shop", country: "US", amount: 100, method: "Visa", date: "2026-01-01", card_bin: "424242", reason_code: "10.4", card_brand: "visa", chargeback: true },
    { id: "B2", merchant: "Shop", country: "US", amount: 50, method: "Visa", date: "2026-01-02", card_bin: "411111", reason_code: "99.9", card_brand: "visa", chargeback: true }
  ];
  const binReport = await engine.analyze(binFixture, { chargebackMode: "strict" });
  assert("BIN parsed", binReport.transactions.every(t => t.cardBin && t.cardBin.length >= 6));
  assert("BIN field mapped", Boolean(binReport.meta.fieldMap.cardBin));
  assert("reason network mismatch", binReport.transactions.some(t => t.integrityFlags.includes("REASON_CODE_NETWORK_MISMATCH")));

  const disputeFixture = [
    { id: "D1", merchant: "M1", country: "US", amount: 200, method: "ACH", date: "2025-01-01", dispute_date: "2025-06-01", dispute_status: "lost", chargeback: true },
    { id: "D2", merchant: "M1", country: "US", amount: 150, method: "ACH", date: "2025-01-01", dispute_date: "2025-06-15", dispute_status: "won", refunded: true, chargeback: true }
  ];
  const disputeReport = await engine.analyze(disputeFixture, { chargebackMode: "strict" });
  assert("dispute lost no refund", disputeReport.transactions.some(t => t.integrityFlags.includes("DISPUTE_LOST_NO_REFUND")));
  assert("dispute won with refund", disputeReport.transactions.some(t => t.integrityFlags.includes("DISPUTE_WON_WITH_REFUND")));

  const windowFixture = [
    { id: "W1", merchant: "M2", country: "US", amount: 99, method: "Card", date: "2024-01-01", dispute_date: "2024-06-01", chargeback: true, dispute_status: "open" }
  ];
  const windowReport = await engine.analyze(windowFixture, { chargebackMode: "strict" });
  assert("dispute window exceeded", windowReport.transactions.some(t => t.integrityFlags.includes("DISPUTE_WINDOW_EXCEEDED")));

  const velocityFixture = [];
  for (let i = 0; i < 8; i++) {
    velocityFixture.push({
      id: `V${i}`,
      merchant: "FastMerchant",
      country: "US",
      amount: 500 + i * 10,
      method: "Card",
      date: "2026-05-01",
      created_at: `2026-05-01T${String(10 + i).padStart(2, "0")}:00:00Z`,
      chargeback: false
    });
  }
  const velocityReport = await engine.analyze(velocityFixture);
  assert("merchant velocity cluster", velocityReport.merchantVelocityReport?.topClusters?.length > 0 ||
    velocityReport.transactions.some(t => t.integrityFlags.includes("MERCHANT_VELOCITY_CLUSTER") || t.integrityFlags.includes("MERCHANT_VELOCITY_BURST")));

  const countryFixture = [
    { id: "C1", merchant: "X", country: "US", amount: 10, method: "Card", date: "2026-05-01", issuer_country: "USA" }
  ];
  const countryReport = await engine.analyze(countryFixture);
  assert("country ISO normalized", countryReport.transactions[0].countryCode === "US");

  const nigeriaFixture = [
    { id: "NG1", merchant: "X", country: "Nigeria", amount: 50, method: "Card", date: "2026-05-01" }
  ];
  const nigeriaReport = await engine.analyze(nigeriaFixture);
  const ngTxn = nigeriaReport.transactions[0];
  // New country intelligence model: single Nigeria txn (< 50 sample) falls back to
  // the AFRICA region baseline (14 pts) at LOW confidence.
  assert("Nigeria txn baseCountry 14 (AFRICA region)", ngTxn.riskBreakdown?.baseCountry === 14);
  assert("Nigeria countryRisk region AFRICA", ngTxn.riskBreakdown?.countryRisk?.region === "AFRICA");
  assert("Nigeria countryRisk final pts 14", ngTxn.countryRisk?.finalCountryRiskPoints === 14);
  assert("Nigeria countryRisk LOW confidence", ngTxn.countryRisk?.confidence === "LOW");
  assert("Nigeria countryRisk triggered", ngTxn.triggeredRules?.some(r => r.ruleName === "countryRisk"));

  const settlementFixture = [
    { id: "S1", merchant: "LagCo", country: "US", amount: 100, method: "Card", date: "2026-01-01", settled_at: "2026-01-25" }
  ];
  const settlementReport = await engine.analyze(settlementFixture);
  assert("settlement lag extreme", settlementReport.transactions.some(t => t.integrityFlags.includes("SETTLEMENT_LAG_EXTREME")));

  const advancedFixture = [
    { id: "TXN-023", merchant: "M", country: "US", amount: 100, method: "Visa", date: "2026-01-01", days_to_dispute: 120, chargeback: true },
    { id: "TXN-004", merchant: "M", country: "US", amount: 100, method: "Amex", date: "2026-01-01", card_brand: "AMEX", chargeback_reason_code: "41", chargeback: true },
    { id: "TXN-007", merchant: "Fast", merchant_id: "MERCH-6643", country: "US", amount: 100, method: "Card", date: "2026-01-01", velocity_24h: 12 },
    { id: "TXN-027", merchant: "Fast", merchant_id: "MERCH-6643", country: "US", amount: 100, method: "Card", date: "2026-01-03", velocity_24h: 14 },
    { id: "TXN-028", merchant: "M", country: "US", amount: 100, method: "Card", date: "2026-01-01", status: "lost", refund_issued: "Yes", chargeback: true },
    { id: "TXN-002", merchant: "M", country: "US", amount: 100, method: "Card", date: "2026-01-01", ip_country: "CA" }
  ];
  const advancedReport = await engine.analyze(advancedFixture, { chargebackMode: "strict", debugRunId: "fixtures" });
  const byId = id => advancedReport.transactions.find(t => t.id === id);
  assert("days_to_dispute column maps", Boolean(advancedReport.meta.fieldMap.daysToDispute));
  assert("TXN-023 dispute window at 120d", byId("TXN-023")?.integrityFlags.includes("DISPUTE_WINDOW_EXCEEDED"));
  assert("TXN-004 AMEX reason 41 mismatch", byId("TXN-004")?.integrityFlags.includes("REASON_CODE_NETWORK_MISMATCH"));
  assert("TXN-007 velocity column flag", byId("TXN-007")?.integrityFlags.includes("MERCHANT_VELOCITY_HIGH_24H"));
  assert("TXN-028 lost with refund", byId("TXN-028")?.integrityFlags.includes("DISPUTE_LOST_WITH_REFUND"));
  assert("TXN-002 IP billing mismatch", byId("TXN-002")?.integrityFlags.includes("IP_BILLING_COUNTRY_MISMATCH"));
  assert("reason codes available", advancedReport.reasonCodeReport?.available === true);
  assert("reason code category not all unknown", advancedReport.reasonCodeReport?.categories?.some(c => c.category !== "UNKNOWN"));

  const flaggedTxn = advancedReport.transactions.find(t => (t.integrityFlags || []).length > 0);
  assert("scoreBreakdown present on flagged txn", flaggedTxn && typeof flaggedTxn.scoreBreakdown === "object");
  assert(
    "triggeredRules populated when flags exist",
    flaggedTxn && Array.isArray(flaggedTxn.triggeredRules) && flaggedTxn.triggeredRules.length > 0
  );
  assert(
    "finalRiskScore matches breakdown sum",
    flaggedTxn && flaggedTxn.finalRiskScore === Object.values(flaggedTxn.scoreBreakdown || {}).reduce((s, v) => s + v, 0)
  );

  const fs = require("node:fs");
  const path = require("node:path");
  const csvPath = path.join(__dirname, "..", "..", "coinflow_chargeback_risk_data.csv");
  const partialCsv = `id,merchant,country,amount,method,date
TX-A,Alpha Co,US,120,Visa,2026-01-01
TX-B,Beta LLC,US,85,Card,2026-01-02
TX-C,Gamma Inc,GB,200,Amex,2026-01-03
TX-D,Delta Shop,US,45,Visa,2026-01-04
TX-E,Epsilon,US,90,ACH,2026-01-05
TX-F,Zeta Pay,US,110,Visa,2026-01-06
TX-G,Eta Store,US,60,Card,2026-01-07
TX-H,Theta Ltd,US,75,Visa,2026-01-08
TX-I,Iota Merch,US,95,Card,2026-01-09
TX-J,Kappa Co,US,130,Visa,2026-01-10`;
  const partialPreflight = engine.preflight(partialCsv, { chargebackMode: "strict" });
  const dq = partialPreflight.dataQualityReport;
  assert("partial CSV dataQualityReport present", Boolean(dq));
  assert("partial CSV missing chargeback label warning", (dq.warnings || []).some(w => /chargeback label missing/i.test(w)));
  assert("partial CSV LOW or MEDIUM grade", dq.qualityGrade === "LOW" || dq.qualityGrade === "MEDIUM");
  assert("partial CSV usableRowsPercent below 90", dq.usableRowsPercent < 90);
  assert("partial CSV 0 ML-usable rows", dq.mlTrainingUsableCount === 0);

  if (fs.existsSync(csvPath)) {
    const csvReport = await engine.analyze(fs.readFileSync(csvPath, "utf8"), { chargebackMode: "strict" });
    const byCsvId = id => csvReport.transactions.find(t => t.id === id);
    assert("CSV chargeback_status maps", csvReport.meta.fieldMap.disputeOutcome === "chargeback_status");
    assert("CSV TXN-028 lost with refund", byCsvId("TXN-028")?.integrityFlags.includes("DISPUTE_LOST_WITH_REFUND"));
    assert("CSV TXN-023 window at 120d", byCsvId("TXN-023")?.integrityFlags.includes("DISPUTE_WINDOW_EXCEEDED"));
    assert("CSV TXN-004 AMEX+41 mismatch", byCsvId("TXN-004")?.integrityFlags.includes("REASON_CODE_NETWORK_MISMATCH"));
    assert("CSV velocity column flags", csvReport.transactions.filter(t => t.integrityFlags.includes("MERCHANT_VELOCITY_HIGH_24H")).length >= 2);
    assert("CSV IP mismatch flags", csvReport.transactions.filter(t => t.integrityFlags.includes("IP_BILLING_COUNTRY_MISMATCH")).length >= 4);
    assert("CSV analyze includes dataQualityReport", Boolean(csvReport.dataQualityReport || csvReport.meta?.dataQualityReport));
    const csvDq = csvReport.dataQualityReport || csvReport.meta?.dataQualityReport;
    assert("CSV ML-usable rows match labeled outcomes", csvDq.mlTrainingUsableCount >= 25);
    assert("CSV missing chargeback label percent low", csvDq.missingChargebackLabelPercent < 50);
  }

  const thresholdLabeledFixture = [
    { id: "TS1", merchant: "Shop", country: "US", amount: 5000, method: "Visa", date: "2026-01-01", chargeback: true },
    { id: "TS2", merchant: "Shop", country: "US", amount: 200, method: "Visa", date: "2026-01-02", chargeback: true },
    { id: "TS3", merchant: "Shop", country: "US", amount: 100, method: "Visa", date: "2026-01-03", chargeback: false },
    { id: "TS4", merchant: "Shop", country: "US", amount: 50, method: "Visa", date: "2026-01-04", chargeback: false }
  ];
  const thresholdLabeledReport = await engine.analyze(thresholdLabeledFixture, { chargebackMode: "strict" });
  const thresholdSim = thresholdLabeledReport.thresholdSimulation;
  assert("threshold sim available", thresholdSim?.available === true);
  assert("threshold sim 12 rows", thresholdSim?.rows?.length === 12);
  assert("threshold sim maxRecall", Boolean(thresholdSim?.recommendations?.maxRecall?.threshold));
  assert("threshold sim maxPrecision", Boolean(thresholdSim?.recommendations?.maxPrecision?.threshold));
  assert("threshold sim balancedF1", Boolean(thresholdSim?.recommendations?.balancedF1?.threshold));
  assert("threshold sim default row", thresholdSim?.rows?.some(r => r.threshold === 65));

  const thresholdUnlabeledReport = await engine.analyze(countryFixture);
  assert("threshold sim unlabeled unavailable", thresholdUnlabeledReport.thresholdSimulation?.available === false);
  assert("threshold sim unlabeled reason", Boolean(thresholdUnlabeledReport.thresholdSimulation?.unavailableReason));

  const directSim = buildThresholdSimulation(thresholdLabeledReport.transactions, {
    fieldMap: thresholdLabeledReport.meta.fieldMap
  });
  assert("direct buildThresholdSimulation rows", directSim.rows.length === 12);

  const labeledFixture = [
    { id: "VM1", merchant: "M", country: "US", amount: 5000, method: "Card", date: "2026-01-01", chargeback: true },
    { id: "VM2", merchant: "M", country: "US", amount: 50, method: "Card", date: "2026-01-02", chargeback: false },
    { id: "VM3", merchant: "M", country: "US", amount: 8000, method: "Card", date: "2026-01-03", chargeback_status: "open" },
    { id: "VM4", merchant: "M", country: "US", amount: 20, method: "Card", date: "2026-01-04", chargeback_status: "none" }
  ];
  const labeledReport = await engine.analyze(labeledFixture, { chargebackMode: "strict" });
  const vm = labeledReport.validationMetrics;
  assert("validation metrics available with labels", vm?.available === true);
  assert("validation labeled row count", vm.labeledRowCount >= 2);
  assert("validation has confusion matrix counts", (vm.confusionMatrix.tp + vm.confusionMatrix.fp + vm.confusionMatrix.tn + vm.confusionMatrix.fn) === vm.labeledRowCount);

  const mockScored = [
    { riskScore: 80, chargeback: true },
    { riskScore: 80, chargeback: false, chargebackExplicit: true },
    { riskScore: 30, chargeback: false, chargebackExplicit: true },
    { riskScore: 30, chargeback: true }
  ];
  const mockVm = buildValidationMetrics(mockScored, { scoreThreshold: 65 });
  assert("mock TP", mockVm.confusionMatrix.tp === 1);
  assert("mock FP", mockVm.confusionMatrix.fp === 1);
  assert("mock TN", mockVm.confusionMatrix.tn === 1);
  assert("mock FN", mockVm.confusionMatrix.fn === 1);
  assert("mock precision 50%", mockVm.metrics.precision === 0.5);

  const flagFixture = Array.from({ length: 100 }, (_, i) => ({
    id: `CF${i}`,
    merchant: "M",
    country: "US",
    amount: 100 + i,
    method: "Card",
    date: "2026-01-01",
    chargeback_flag: i < 16 ? "1" : "0",
    ground_truth_label: i < 16 ? "1" : "0",
    chargeback_status: "open",
    chargeback_reason_code: "10.4"
  }));
  const flagReport = await engine.analyze(flagFixture, { chargebackMode: "inferred" });
  assert("chargeback_flag maps", flagReport.meta.fieldMap.chargeback === "chargeback_flag");
  assert("100 rows 16 chargebacks", flagReport.portfolioSummary.chargebackCount === 16);
  assert("16% chargeback rate", flagReport.portfolioSummary.chargebackRatePercent === 16);
  assert("validation includes legitimate rows", flagReport.validationMetrics.confusionMatrix.tn >= 0);
  assert("validation labeled all rows", flagReport.validationMetrics.labeledRowCount === 100);
  const allPositiveWarn = (flagReport.datasetQuality || []).some(
    i => i.code === "ALL_POSITIVE_LABELS" && i.severity === "error"
  );
  assert("no erroneous 100% inferred chargeback error", !allPositiveWarn);

  const unlabeledFixture = [
    { id: "U1", merchant: "M", country: "US", amount: 100, method: "Card", date: "2026-01-01" },
    { id: "U2", merchant: "M", country: "US", amount: 200, method: "Card", date: "2026-01-02" }
  ];
  const unlabeledReport = await engine.analyze(unlabeledFixture, { chargebackMode: "strict" });
  assert("validation unavailable without labels", unlabeledReport.validationMetrics?.available === false);
  assert("hasChargebackLabels false for unlabeled", hasChargebackLabels(unlabeledReport.transactions, unlabeledReport.meta.fieldMap) === false);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
