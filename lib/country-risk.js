const fs = require("node:fs");
const path = require("node:path");
const { normalizeCountry } = require("./countries");

const REGISTRY_PATH = path.join(__dirname, "..", "data", "country_risk_registry.json");

const RISK_POINTS_BY_TIER = {
  HIGH: 30,
  MEDIUM: 15,
  LOW: 0,
  // UNKNOWN = "not yet classified". Kept below MEDIUM so an unlisted-but-legit
  // country is not penalized more heavily than a known medium-risk corridor.
  UNKNOWN: 10
};

const UNKNOWN_RESULT = {
  riskTier: "UNKNOWN",
  riskPoints: RISK_POINTS_BY_TIER.UNKNOWN,
  sourceName: "Risk Model MVP baseline",
  sourceYear: 2026,
  explanation: "Country not found in registry, elevated risk applied due to missing risk classification."
};

let registryCache = null;
let lookupByName = null;
let lookupByIso = null;

function normalizeLookupKey(value) {
  return String(value || "").trim().toLowerCase();
}

function pointsForTier(tier) {
  return RISK_POINTS_BY_TIER[tier] ?? RISK_POINTS_BY_TIER.UNKNOWN;
}

function buildExplanation(entry, displayName) {
  const label = displayName || entry.countryName;
  if (entry.riskTier === "UNKNOWN") {
    return UNKNOWN_RESULT.explanation;
  }
  if (entry.riskPoints === 0) {
    return `Country risk added 0 points because ${label} is classified as LOW risk (${entry.sourceName}, ${entry.sourceYear}).`;
  }
  return `Country risk added ${entry.riskPoints} points because ${label} is classified as ${entry.riskTier} risk (${entry.sourceName}, ${entry.sourceYear}).`;
}

function enforceEntryPoints(entry) {
  const tier = entry.riskTier || "UNKNOWN";
  const riskPoints = pointsForTier(tier);
  return { ...entry, riskTier: tier, riskPoints };
}

function buildLookups(entries) {
  const byName = new Map();
  const byIso = new Map();

  entries.forEach((raw) => {
    const entry = enforceEntryPoints(raw);
    const nameKey = normalizeLookupKey(entry.countryName);
    if (nameKey) byName.set(nameKey, entry);

    const isoKey = normalizeLookupKey(entry.isoCode);
    if (isoKey) byIso.set(isoKey, entry);
  });

  return { byName, byIso };
}

function loadCountryRiskRegistry(options = {}) {
  if (!options.reload && registryCache) {
    return registryCache;
  }

  const raw = fs.readFileSync(REGISTRY_PATH, "utf8");
  const entries = JSON.parse(raw).map(enforceEntryPoints);
  const lookups = buildLookups(entries);

  registryCache = entries;
  lookupByName = lookups.byName;
  lookupByIso = lookups.byIso;

  return entries;
}

function findRegistryEntry(countryInput) {
  loadCountryRiskRegistry();

  const raw = String(countryInput ?? "").trim();
  if (!raw || /^unknown$/i.test(raw)) {
    return null;
  }

  const normalized = normalizeCountry(raw);
  const nameKey = normalizeLookupKey(normalized.name);
  if (nameKey && lookupByName.has(nameKey)) {
    return lookupByName.get(nameKey);
  }

  const isoKey = normalizeLookupKey(normalized.code || raw);
  if (isoKey && lookupByIso.has(isoKey)) {
    return lookupByIso.get(isoKey);
  }

  const rawKey = normalizeLookupKey(raw);
  if (lookupByName.has(rawKey)) return lookupByName.get(rawKey);
  if (lookupByIso.has(rawKey)) return lookupByIso.get(rawKey);

  return null;
}

function getCountryRisk(countryName) {
  const entry = findRegistryEntry(countryName);
  if (!entry) {
    return { ...UNKNOWN_RESULT };
  }

  const displayName = normalizeCountry(countryName).name || entry.countryName;
  return {
    riskTier: entry.riskTier,
    riskPoints: entry.riskPoints,
    sourceName: entry.sourceName,
    sourceYear: entry.sourceYear,
    explanation: buildExplanation(entry, displayName)
  };
}

module.exports = {
  REGISTRY_PATH,
  RISK_POINTS_BY_TIER,
  loadCountryRiskRegistry,
  getCountryRisk
};
