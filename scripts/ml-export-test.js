const { ChargebackRiskEngine } = require("../lib/engine");
const {
  ML_COLUMNS,
  buildMlDatasetRows,
  mlDatasetToCsv,
  getMlDataDictionary,
  reportToMlRows
} = require("../lib/ml-dataset-export");

const engine = new ChargebackRiskEngine();
let passed = 0;
let failed = 0;

function assert(name, cond) {
  if (cond) { passed++; console.log(`  OK ${name}`); }
  else { failed++; console.log(`  FAIL ${name}`); }
}

async function run() {
  console.log("ML dataset export tests\n");

  const fixture = [
    { id: "ML-1", merchant: "Shop", merchant_id: "M-1", country: "Nigeria", amount: 500, method: "Visa", date: "2026-05-01", chargeback: true },
    { id: "ML-2", merchant: "Shop", merchant_id: "M-1", country: "US", amount: 100, method: "ACH", date: "2026-05-02", chargeback: false },
    { id: "ML-3", merchant: "Other", country: "US", amount: 1000, method: "Card", date: "2026-05-03", ip_country: "CA" }
  ];

  const report = await engine.analyze(fixture, { chargebackMode: "strict" });
  const rows = reportToMlRows(report);
  const csv = mlDatasetToCsv(rows);
  const headerLine = csv.split("\n")[0];
  const headers = headerLine.split(",");

  assert("rows match transaction count", rows.length === report.transactions.length);
  assert("CSV header has all ML columns", ML_COLUMNS.every(col => headers.includes(col)));
  assert("dictionary has all columns", getMlDataDictionary().length === ML_COLUMNS.length);

  rows.forEach(row => {
    assert(`row ${row.transaction_id} has transaction_id`, Boolean(row.transaction_id));
    ML_COLUMNS.forEach(col => assert(`row ${row.transaction_id} has ${col}`, Object.prototype.hasOwnProperty.call(row, col)));
  });

  const labels = rows.map(r => r.chargeback_label).filter(v => v === 0 || v === 1);
  assert("chargeback_label includes 0 and 1", labels.includes(0) && labels.includes(1));

  const analytics = {
    merchantBaselineReport: report.merchantBaselineReport,
    optionalSignalsReport: report.optionalSignalsReport,
    fieldMap: report.meta?.fieldMap
  };
  const directRows = buildMlDatasetRows(report.transactions, analytics, { fieldMap: report.meta?.fieldMap });
  assert("buildMlDatasetRows matches reportToMlRows", directRows.length === rows.length);

  const ngRow = rows.find(r => r.transaction_id === "ML-1");
  const usRow = rows.find(r => r.transaction_id === "ML-2");
  // New country intelligence model: a single Nigeria txn (< 50 sample) gets the
  // AFRICA region baseline (14 pts), which is elevated relative to the US
  // (NORTH_AMERICA = 8 pts) baseline.
  assert("Nigeria country_risk_score AFRICA baseline", ngRow && ngRow.country_risk_score === 14);
  assert("Nigeria elevated vs US region baseline", ngRow && usRow && ngRow.country_risk_score > usRow.country_risk_score);
  assert("binary flags are 0 or 1", rows.every(r =>
    [r.is_duplicate, r.is_round_number, r.is_amount_outlier].every(v => v === 0 || v === 1)
  ));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
