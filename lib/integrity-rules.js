const { validateReasonForNetwork } = require("./reason-codes");
const T = require("./config/risk-thresholds");

const DISPUTE_WINDOW_DAYS = T.disputeRules.windowDays;
const DISPUTE_NEAR_LIMIT_DAYS = T.disputeRules.nearLimitDays;
const MS_PER_DAY = T.disputeRules.msPerDay;
const VELOCITY_CLUSTER_WINDOW_MS = T.velocityRules.clusterWindowMs;
const VELOCITY_CLUSTER_MIN_TXNS = T.velocityRules.clusterMinTxns;
const VELOCITY_CLUSTER_MIN_AMOUNT = T.velocityRules.clusterMinAmountUsd;
const SETTLEMENT_LAG_EXTREME_DAYS = T.settlementRules.lagExtremeDays;
const VELOCITY_24H_COLUMN_THRESHOLD = T.velocityRules.columnHigh24hMin;

function addFlag(t, flag) {
  if (!t.integrityFlags.includes(flag)) t.integrityFlags.push(flag);
}

function normalizeOutcome(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (!v) return null;
  if (/won|accept|merchant.?won|representment.?won|reversed.?cb/.test(v)) return "won";
  if (/lost|declined|merchant.?lost|chargeback.?upheld/.test(v)) return "lost";
  if (/open|pending|under.?review|in.?progress/.test(v)) return "open";
  return v;
}

function hasRefundSignal(t) {
  if (t.isRefunded === true) return true;
  if (t.refundAmount && Number(t.refundAmount) > 0) return true;
  const refundText = String(t.refundIssued ?? "").trim().toLowerCase();
  if (["yes", "true", "1", "y"].includes(refundText)) return true;
  return false;
}

function runReasonNetworkValidation(transactions) {
  const validations = [];
  transactions.forEach(t => {
    const result = validateReasonForNetwork(t);
    if (result.status === "missing" && (t.chargeback || t.chargebackReasonCode)) {
      addFlag(t, "REASON_CODE_MISSING");
    }
    if (result.status === "mismatch") {
      addFlag(t, "REASON_CODE_NETWORK_MISMATCH");
    }
    if (result.status === "valid" || result.status === "mismatch" || result.status === "missing") {
      validations.push({ id: t.id, ...result });
    }
  });
  return {
    validations,
    mismatchCount: validations.filter(v => v.status === "mismatch").length,
    missingCount: validations.filter(v => v.status === "missing").length
  };
}

function runDisputeConsistencyChecks(transactions) {
  const issues = [];
  const disputeWindow = { exceeded: [], nearLimit: [], invalid: [] };

  transactions.forEach(t => {
    const outcome = normalizeOutcome(t.disputeOutcome);

    if (outcome === "lost" && !hasRefundSignal(t)) {
      addFlag(t, "DISPUTE_LOST_NO_REFUND");
      issues.push({ id: t.id, flag: "DISPUTE_LOST_NO_REFUND" });
    }
    if (outcome === "lost" && hasRefundSignal(t)) {
      addFlag(t, "DISPUTE_LOST_WITH_REFUND");
      issues.push({ id: t.id, flag: "DISPUTE_LOST_WITH_REFUND" });
    }
    if (outcome === "won" && hasRefundSignal(t)) {
      addFlag(t, "DISPUTE_WON_WITH_REFUND");
      issues.push({ id: t.id, flag: "DISPUTE_WON_WITH_REFUND" });
    }
    if (outcome === "won" && t.chargeback) {
      addFlag(t, "DISPUTE_WON_MARKED_CHARGEBACK");
      issues.push({ id: t.id, flag: "DISPUTE_WON_MARKED_CHARGEBACK" });
    }
    if (outcome === "open" && outcome && !t.chargeback) {
      addFlag(t, "DISPUTE_OPEN_NOT_MARKED_CHARGEBACK");
    }

    if (t.daysToDispute != null && Number.isFinite(t.daysToDispute)) {
      const days = Math.round(t.daysToDispute);
      if (days < 0) {
        addFlag(t, "DISPUTE_DATE_BEFORE_TXN");
        disputeWindow.invalid.push({ id: t.id, days, source: "column" });
      } else if (days >= DISPUTE_WINDOW_DAYS) {
        addFlag(t, "DISPUTE_WINDOW_EXCEEDED");
        disputeWindow.exceeded.push({ id: t.id, days, source: "column" });
      } else if (days >= DISPUTE_NEAR_LIMIT_DAYS) {
        addFlag(t, "DISPUTE_WINDOW_NEAR_LIMIT");
        disputeWindow.nearLimit.push({ id: t.id, days, source: "column" });
      }
    } else if (t.disputeTimestamp && t.timestamp) {
      const days = Math.round((t.disputeTimestamp - t.timestamp) / MS_PER_DAY);
      if (days < 0) {
        addFlag(t, "DISPUTE_DATE_BEFORE_TXN");
        disputeWindow.invalid.push({ id: t.id, days });
      } else if (days >= DISPUTE_WINDOW_DAYS) {
        addFlag(t, "DISPUTE_WINDOW_EXCEEDED");
        disputeWindow.exceeded.push({ id: t.id, days });
      } else if (days >= DISPUTE_NEAR_LIMIT_DAYS) {
        addFlag(t, "DISPUTE_WINDOW_NEAR_LIMIT");
        disputeWindow.nearLimit.push({ id: t.id, days });
      }
    }
  });

  return {
    issues,
    disputeWindow,
    summary: {
      lostNoRefund: issues.filter(i => i.flag === "DISPUTE_LOST_NO_REFUND").length,
      wonWithRefund: issues.filter(i => i.flag === "DISPUTE_WON_WITH_REFUND").length,
      windowExceeded: disputeWindow.exceeded.length
    }
  };
}

function runMerchantVelocityClustering(transactions, options = {}) {
  const minTxns = options.minMerchantTxns || 5;
  const groups = {};

  transactions.forEach(t => {
    const key = (t.merchantId || t.merchant || "unknown").toString().toLowerCase();
    if (!groups[key]) groups[key] = { merchant: t.merchant, merchantId: t.merchantId, txns: [] };
    groups[key].txns.push(t);
  });

  const clusters = [];
  const velocityViolations = [];

  transactions.forEach(t => {
    if (t.velocity24h == null || !Number.isFinite(t.velocity24h)) return;
    if (t.velocity24h < VELOCITY_24H_COLUMN_THRESHOLD) return;
    addFlag(t, "MERCHANT_VELOCITY_HIGH_24H");
    velocityViolations.push({
      merchant: t.merchant,
      merchantId: t.merchantId,
      type: "velocity_column",
      count: t.velocity24h,
      windowHours: 24,
      transactions: [t.id]
    });
  });

  Object.values(groups).forEach(group => {
    if (group.txns.length < minTxns) return;

    const txns = group.txns.slice().sort((a, b) => a.timestamp - b.timestamp);

    // 24h burst (legacy)
    let maxBurst = 0;
    let burstIds = [];
    for (let i = 0; i < txns.length; i++) {
      const window = txns.filter(
        x => x.timestamp >= txns[i].timestamp && x.timestamp <= txns[i].timestamp + 86400000
      );
      if (window.length > maxBurst) {
        maxBurst = window.length;
        burstIds = window.map(x => x.id);
      }
    }
    if (maxBurst >= T.velocityRules.burstMinTxnCount) {
      burstIds.forEach(id => {
        const t = txns.find(x => x.id === id);
        if (t) addFlag(t, "MERCHANT_VELOCITY_BURST");
      });
      velocityViolations.push({
        merchant: group.merchant,
        type: "burst",
        count: maxBurst,
        windowHours: 24,
        transactions: burstIds
      });
    }

    // 7-day cluster
    for (let i = 0; i < txns.length; i++) {
      const window = txns.filter(
        x => x.timestamp >= txns[i].timestamp && x.timestamp <= txns[i].timestamp + VELOCITY_CLUSTER_WINDOW_MS
      );
      const volume = window.reduce((s, x) => s + x.amount, 0);
      if (window.length >= VELOCITY_CLUSTER_MIN_TXNS && volume >= VELOCITY_CLUSTER_MIN_AMOUNT) {
        window.forEach(x => addFlag(x, "MERCHANT_VELOCITY_CLUSTER"));
        clusters.push({
          merchant: group.merchant,
          merchantId: group.merchantId,
          transactionCount: window.length,
          volume: parseFloat(volume.toFixed(2)),
          windowDays: 7,
          startDate: new Date(window[0].timestamp).toISOString().split("T")[0],
          transactionIds: window.map(x => x.id)
        });
        break;
      }
    }

    // Density anomaly: >2x median daily txn count
    const dayCounts = {};
    txns.forEach(t => {
      dayCounts[t.date] = (dayCounts[t.date] || 0) + 1;
    });
    const counts = Object.values(dayCounts);
    const median = counts.sort((a, b) => a - b)[Math.floor(counts.length / 2)] || 1;
    Object.entries(dayCounts).forEach(([date, count]) => {
      if (count >= Math.max(T.velocityRules.densityAnomalyMinDailyCount, median * T.velocityRules.densityAnomalyMedianMultiplier)) {
        txns.filter(t => t.date === date).forEach(t => addFlag(t, "MERCHANT_VELOCITY_ANOMALY"));
      }
    });
  });

  return {
    topClusters: clusters.sort((a, b) => b.volume - a.volume).slice(0, 5),
    velocityViolations,
    burstCount: velocityViolations.filter(v => v.type === "burst").length,
    clusterCount: clusters.length
  };
}

function runSettlementLagChecks(transactions) {
  const perMerchant = {};
  const flagged = [];

  transactions.forEach(t => {
    if (!t.settledTimestamp || !t.timestamp) return;
    const lagDays = Math.round((t.settledTimestamp - t.timestamp) / MS_PER_DAY);
    t.settlementLagDays = lagDays;

    const mKey = (t.merchantId || t.merchant || "unknown").toString();
    if (!perMerchant[mKey]) perMerchant[mKey] = [];
    perMerchant[mKey].push(lagDays);

    if (lagDays < 0) {
      addFlag(t, "SETTLEMENT_LAG_NEGATIVE");
      flagged.push({ id: t.id, lagDays, flag: "SETTLEMENT_LAG_NEGATIVE" });
    } else if (lagDays > SETTLEMENT_LAG_EXTREME_DAYS) {
      addFlag(t, "SETTLEMENT_LAG_EXTREME");
      flagged.push({ id: t.id, lagDays, flag: "SETTLEMENT_LAG_EXTREME" });
    }
  });

  const merchantStats = Object.entries(perMerchant).map(([merchant, lags]) => {
    lags.sort((a, b) => a - b);
    const median = lags[Math.floor(lags.length / 2)];
    const p95 = lags[Math.floor(lags.length * 0.95)] || lags[lags.length - 1];
    const mean = lags.reduce((s, v) => s + v, 0) / lags.length;
    const stdDev = Math.sqrt(lags.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / lags.length);
    return { merchant, median, p95, stdDev: parseFloat(stdDev.toFixed(2)), sampleSize: lags.length };
  });

  const globalMedian = merchantStats.length
    ? merchantStats.map(m => m.median).sort((a, b) => a - b)[Math.floor(merchantStats.length / 2)]
    : 0;

  transactions.forEach(t => {
    if (t.settlementLagDays === undefined) return;
    const mKey = (t.merchantId || t.merchant || "unknown").toString();
    const stats = merchantStats.find(m => m.merchant === mKey);
    if (stats && stats.stdDev > T.settlementRules.inconsistentStdDevMin &&
      Math.abs(t.settlementLagDays - stats.median) > stats.stdDev * T.settlementRules.inconsistentStdDevMultiplier) {
      addFlag(t, "SETTLEMENT_LAG_INCONSISTENT");
      flagged.push({ id: t.id, lagDays: t.settlementLagDays, flag: "SETTLEMENT_LAG_INCONSISTENT" });
    }
  });

  return {
    flagged,
    merchantStats: merchantStats.sort((a, b) => b.p95 - a.p95).slice(0, 10),
    globalMedianLagDays: globalMedian
  };
}

module.exports = {
  DISPUTE_WINDOW_DAYS,
  runReasonNetworkValidation,
  runDisputeConsistencyChecks,
  runMerchantVelocityClustering,
  runSettlementLagChecks
};
