/**
 * Card network ↔ chargeback reason code validation
 */

const NETWORKS = ["visa", "mastercard", "amex", "discover", "unknown"];

const NETWORK_PATTERNS = {
  visa: [
    /^10\.\d$/i,
    /^11\.\d$/i,
    /^12\.\d$/i,
    /^13\.\d$/i,
    /^10\d$/i,
    /^11\d$/i,
    /^12\d$/i,
    /^13\d$/i
  ],
  mastercard: [
    /^48\d{2}$/i,
    /^4837$/i,
    /^4853$/i,
    /^4855$/i,
    /^4834$/i,
    /^4841$/i,
    /^4850$/i,
    /^(30|41|42|46|50|53|54|55|57|60|62|70|71|72|73|74|75|77|79|80|82|83|85|86|96|97|98|99)$/
  ],
  amex: [
    /^F\d{2}$/i,
    /^C\d{2}$/i,
    /^M\d{2}$/i,
    /^P\d{2}$/i,
    /^F24$/i,
    /^C08$/i,
    /^C31$/i
  ],
  discover: [
    /^UA\d{2}$/i,
    /^AW$/i,
    /^DP$/i
  ]
};

function inferCardNetwork(transaction) {
  const explicit = String(transaction.cardNetwork || "").toLowerCase().trim();
  if (explicit) {
    if (/visa/.test(explicit)) return "visa";
    if (/master|mc/.test(explicit)) return "mastercard";
    if (/amex|american/.test(explicit)) return "amex";
    if (/discover|diners/.test(explicit)) return "discover";
  }

  const method = String(transaction.method || "").toLowerCase();
  if (/visa/.test(method)) return "visa";
  if (/master|mc/.test(method)) return "mastercard";
  if (/amex|american express/.test(method)) return "amex";
  if (/discover/.test(method)) return "discover";

  return "unknown";
}

function codeMatchesNetwork(code, network) {
  const normalized = String(code || "").trim();
  if (!normalized) return false;
  if (network === "unknown") return true;

  const patterns = NETWORK_PATTERNS[network] || [];
  if (patterns.some(p => p.test(normalized))) return true;

  // Category-style codes in reason text
  const lower = normalized.toLowerCase();
  if (network === "visa" && /^(fraud|10\.|11\.|12\.|13\.)/i.test(lower)) return true;
  if (network === "mastercard" && /^48/.test(lower)) return true;
  if (network === "amex" && /^[FCPM]\d/i.test(lower)) return true;

  return false;
}

function validateReasonForNetwork(transaction) {
  const network = inferCardNetwork(transaction);
  const code = transaction.chargebackReasonCode || transaction.chargebackReason || "";
  const codeStr = String(code).trim();

  if (!codeStr) {
    if (!transaction.chargeback) {
      return { network, code: codeStr, valid: true, status: "not_applicable" };
    }
    return { network, code: null, valid: false, status: "missing" };
  }

  if (network === "unknown") {
    return { network, code: codeStr, valid: true, status: "network_unknown" };
  }

  const valid = codeMatchesNetwork(codeStr, network);
  return {
    network,
    code: codeStr,
    valid,
    status: valid ? "valid" : "mismatch",
    expectedNetworks: valid ? [network] : NETWORKS.filter(n => n !== "unknown" && codeMatchesNetwork(codeStr, n))
  };
}

module.exports = {
  NETWORKS,
  inferCardNetwork,
  codeMatchesNetwork,
  validateReasonForNetwork
};
