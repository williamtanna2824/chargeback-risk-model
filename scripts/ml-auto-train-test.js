const { assessReportForTraining } = require("../lib/ml-auto-train");
const { ChargebackRiskEngine } = require("../lib/engine");

let passed = 0;
let failed = 0;
function assert(name, ok) {
  if (ok) { passed++; console.log("  OK", name); }
  else { failed++; console.log("  FAIL", name); }
}

(async () => {
  const engine = new ChargebackRiskEngine();
  const rows = Array.from({ length: 100 }, (_, i) => ({
    id: `T${i}`,
    merchant: "M",
    country: "US",
    amount: 100 + i,
    method: "Card",
    date: "2026-01-01",
    chargeback_flag: i < 16 ? "1" : "0"
  }));
  const report = await engine.analyze(rows, { chargebackMode: "inferred" });
  const a = assessReportForTraining(report);
  assert("100 rows with 16 CB eligible", a.eligible === true);
  assert("labeled count 100", a.stats.labeledCount === 100);

  const tiny = await engine.analyze([
    { id: "1", merchant: "M", country: "US", amount: 10, method: "Card", date: "2026-01-01", chargeback_flag: "1" }
  ]);
  const b = assessReportForTraining(tiny);
  assert("single row not eligible", b.eligible === false);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
