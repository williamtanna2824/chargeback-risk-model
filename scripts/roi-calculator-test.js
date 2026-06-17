const {
  calculateRoi,
  DEFAULT_AVG_CHARGEBACK_FEE,
  DEFAULT_FRAUD_LOSS_MULTIPLIER
} = require("../lib/roi-calculator");

let passed = 0;
let failed = 0;

function assert(name, cond) {
  if (cond) {
    passed++;
    console.log(`  OK ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}`);
  }
}

function approx(a, b, eps = 0.01) {
  return Math.abs(a - b) <= eps;
}

console.log("ROI calculator tests\n");

assert("default fee is 35", DEFAULT_AVG_CHARGEBACK_FEE === 35);
assert("default multiplier is 2.8", DEFAULT_FRAUD_LOSS_MULTIPLIER === 2.8);

const example = calculateRoi({
  totalTransactionVolume: 500000,
  totalChargebackAmount: 10000,
  numberOfChargebacks: 100,
  averageChargebackFee: 35,
  fraudLossMultiplier: 2.8,
  preventionRate: 50,
  productCost: 5000
});

assert("direct chargeback loss", example.currentDirectChargebackLoss === 10000);
assert("dispute fees", example.currentDisputeFees === 3500);
assert("total fraud cost", approx(example.estimatedTotalFraudCost, 31500));
assert("preventable loss", approx(example.estimatedPreventableLoss, 15750));
assert("net savings", approx(example.netSavings, 10750));
assert("roi multiple", approx(example.roiMultiple, 3.15));

const pctInput = calculateRoi({
  totalChargebackAmount: 1000,
  numberOfChargebacks: 10,
  preventionRate: 0.4,
  productCost: 100
});
assert("decimal prevention rate", approx(pctInput.estimatedPreventableLoss, 1260));

const zeroProduct = calculateRoi({
  totalChargebackAmount: 1000,
  numberOfChargebacks: 1,
  preventionRate: 10,
  productCost: 0
});
assert("roi null when product cost zero", zeroProduct.roiMultiple === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
