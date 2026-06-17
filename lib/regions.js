/**
 * Region intelligence layer.
 *
 * Maps ISO-3166 alpha-2 country codes to one of six payment-fraud macro regions.
 * Region groupings follow the regional breakdowns used by the 2023–2025 Global
 * eCommerce Payments & Fraud Reports, which support *regional* and *fraud-type*
 * benchmarking even where complete country-by-country fraud rates are unavailable.
 *
 * Regions:
 *   EUROPE, NORTH_AMERICA, APAC, LATAM, MIDDLE_EAST, AFRICA, UNKNOWN
 */

const { normalizeCountry } = require("./countries");

const REGIONS = Object.freeze({
  EUROPE: "EUROPE",
  NORTH_AMERICA: "NORTH_AMERICA",
  APAC: "APAC",
  LATAM: "LATAM",
  MIDDLE_EAST: "MIDDLE_EAST",
  AFRICA: "AFRICA",
  UNKNOWN: "UNKNOWN"
});

// ISO alpha-2 → region. Comprehensive enough for 125+ country corridors.
const REGION_BY_ISO = {
  // ── North America ──
  US: "NORTH_AMERICA", CA: "NORTH_AMERICA",

  // ── LATAM (Mexico, Central/South America, Caribbean) ──
  MX: "LATAM", BR: "LATAM", AR: "LATAM", CL: "LATAM", CO: "LATAM", PE: "LATAM",
  VE: "LATAM", BO: "LATAM", EC: "LATAM", PY: "LATAM", UY: "LATAM", GT: "LATAM",
  CR: "LATAM", PA: "LATAM", DO: "LATAM", HN: "LATAM", NI: "LATAM", SV: "LATAM",
  CU: "LATAM", JM: "LATAM", TT: "LATAM", HT: "LATAM", BS: "LATAM", BZ: "LATAM",
  PR: "LATAM",

  // ── Europe ──
  GB: "EUROPE", IE: "EUROPE", FR: "EUROPE", DE: "EUROPE", NL: "EUROPE", BE: "EUROPE",
  LU: "EUROPE", CH: "EUROPE", AT: "EUROPE", IT: "EUROPE", ES: "EUROPE", PT: "EUROPE",
  SE: "EUROPE", NO: "EUROPE", DK: "EUROPE", FI: "EUROPE", IS: "EUROPE", PL: "EUROPE",
  CZ: "EUROPE", SK: "EUROPE", HU: "EUROPE", RO: "EUROPE", BG: "EUROPE", GR: "EUROPE",
  HR: "EUROPE", SI: "EUROPE", RS: "EUROPE", BA: "EUROPE", MK: "EUROPE", AL: "EUROPE",
  ME: "EUROPE", EE: "EUROPE", LV: "EUROPE", LT: "EUROPE", UA: "EUROPE", BY: "EUROPE",
  MD: "EUROPE", RU: "EUROPE", CY: "EUROPE", MT: "EUROPE",

  // ── Middle East ──
  AE: "MIDDLE_EAST", SA: "MIDDLE_EAST", QA: "MIDDLE_EAST", KW: "MIDDLE_EAST",
  BH: "MIDDLE_EAST", OM: "MIDDLE_EAST", IL: "MIDDLE_EAST", JO: "MIDDLE_EAST",
  LB: "MIDDLE_EAST", IQ: "MIDDLE_EAST", IR: "MIDDLE_EAST", SY: "MIDDLE_EAST",
  YE: "MIDDLE_EAST", TR: "MIDDLE_EAST",

  // ── Africa ──
  NG: "AFRICA", GH: "AFRICA", CI: "AFRICA", BJ: "AFRICA", SN: "AFRICA", ZA: "AFRICA",
  KE: "AFRICA", EG: "AFRICA", MA: "AFRICA", DZ: "AFRICA", TN: "AFRICA", ET: "AFRICA",
  TZ: "AFRICA", UG: "AFRICA", CM: "AFRICA", AO: "AFRICA", ZM: "AFRICA", ZW: "AFRICA",
  RW: "AFRICA", ML: "AFRICA", BF: "AFRICA", NE: "AFRICA", TG: "AFRICA", CD: "AFRICA",
  CG: "AFRICA", GA: "AFRICA", MZ: "AFRICA", BW: "AFRICA", NA: "AFRICA", MU: "AFRICA",
  LY: "AFRICA", SD: "AFRICA",

  // ── APAC (Asia-Pacific) ──
  CN: "APAC", JP: "APAC", KR: "APAC", IN: "APAC", ID: "APAC", MY: "APAC", SG: "APAC",
  TH: "APAC", VN: "APAC", PH: "APAC", HK: "APAC", TW: "APAC", AU: "APAC", NZ: "APAC",
  PK: "APAC", BD: "APAC", LK: "APAC", KH: "APAC", MM: "APAC", LA: "APAC", NP: "APAC",
  MN: "APAC", BN: "APAC", FJ: "APAC", PG: "APAC", MO: "APAC", KZ: "APAC", UZ: "APAC",
  KG: "APAC", TJ: "APAC", TM: "APAC", AZ: "APAC", GE: "APAC", AM: "APAC", KP: "APAC"
};

function resolveRegion(countryInput) {
  const norm = normalizeCountry(countryInput);
  const iso = norm.code ? String(norm.code).toUpperCase() : null;
  if (iso && REGION_BY_ISO[iso]) {
    return { region: REGION_BY_ISO[iso], isoCode: iso, country: norm.name };
  }
  return { region: REGIONS.UNKNOWN, isoCode: iso, country: norm.name };
}

module.exports = { REGIONS, REGION_BY_ISO, resolveRegion };
