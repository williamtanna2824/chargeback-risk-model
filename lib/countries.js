/**
 * ISO-3166 alpha-2 / alpha-3 → canonical English name
 */
const ISO_MAP = {
  us: { code: "US", name: "United States" },
  usa: { code: "US", name: "United States" },
  unitedstates: { code: "US", name: "United States" },
  unitedstatesofamerica: { code: "US", name: "United States" },
  uk: { code: "GB", name: "United Kingdom" },
  gb: { code: "GB", name: "United Kingdom" },
  gbr: { code: "GB", name: "United Kingdom" },
  greatbritain: { code: "GB", name: "United Kingdom" },
  ca: { code: "CA", name: "Canada" },
  can: { code: "CA", name: "Canada" },
  de: { code: "DE", name: "Germany" },
  deu: { code: "DE", name: "Germany" },
  ger: { code: "DE", name: "Germany" },
  au: { code: "AU", name: "Australia" },
  aus: { code: "AU", name: "Australia" },
  jp: { code: "JP", name: "Japan" },
  jpn: { code: "JP", name: "Japan" },
  fr: { code: "FR", name: "France" },
  fra: { code: "FR", name: "France" },
  nl: { code: "NL", name: "Netherlands" },
  nld: { code: "NL", name: "Netherlands" },
  sg: { code: "SG", name: "Singapore" },
  sgp: { code: "SG", name: "Singapore" },
  ch: { code: "CH", name: "Switzerland" },
  che: { code: "CH", name: "Switzerland" },
  se: { code: "SE", name: "Sweden" },
  swe: { code: "SE", name: "Sweden" },
  no: { code: "NO", name: "Norway" },
  nor: { code: "NO", name: "Norway" },
  dk: { code: "DK", name: "Denmark" },
  dnk: { code: "DK", name: "Denmark" },
  nz: { code: "NZ", name: "New Zealand" },
  nzl: { code: "NZ", name: "New Zealand" },
  kr: { code: "KR", name: "South Korea" },
  kor: { code: "KR", name: "South Korea" },
  ng: { code: "NG", name: "Nigeria" },
  nga: { code: "NG", name: "Nigeria" },
  ru: { code: "RU", name: "Russia" },
  rus: { code: "RU", name: "Russia" },
  ua: { code: "UA", name: "Ukraine" },
  ukr: { code: "UA", name: "Ukraine" },
  gh: { code: "GH", name: "Ghana" },
  gha: { code: "GH", name: "Ghana" },
  id: { code: "ID", name: "Indonesia" },
  idn: { code: "ID", name: "Indonesia" },
  br: { code: "BR", name: "Brazil" },
  bra: { code: "BR", name: "Brazil" },
  mx: { code: "MX", name: "Mexico" },
  mex: { code: "MX", name: "Mexico" },
  cn: { code: "CN", name: "China" },
  chn: { code: "CN", name: "China" },
  in: { code: "IN", name: "India" },
  ind: { code: "IN", name: "India" },
  ph: { code: "PH", name: "Philippines" },
  phl: { code: "PH", name: "Philippines" },
  vn: { code: "VN", name: "Vietnam" },
  vnm: { code: "VN", name: "Vietnam" },
  pk: { code: "PK", name: "Pakistan" },
  pak: { code: "PK", name: "Pakistan" },
  bd: { code: "BD", name: "Bangladesh" },
  bgd: { code: "BD", name: "Bangladesh" },
  eg: { code: "EG", name: "Egypt" },
  egy: { code: "EG", name: "Egypt" },
  ma: { code: "MA", name: "Morocco" },
  mar: { code: "MA", name: "Morocco" },
  ir: { code: "IR", name: "Iran" },
  irn: { code: "IR", name: "Iran" },
  ve: { code: "VE", name: "Venezuela" },
  ven: { code: "VE", name: "Venezuela" },
  by: { code: "BY", name: "Belarus" },
  blr: { code: "BY", name: "Belarus" },
  sy: { code: "SY", name: "Syria" },
  syr: { code: "SY", name: "Syria" },
  cu: { code: "CU", name: "Cuba" },
  cub: { code: "CU", name: "Cuba" },
  mm: { code: "MM", name: "Myanmar" },
  mmr: { code: "MM", name: "Myanmar" },
  kp: { code: "KP", name: "North Korea" },
  prk: { code: "KP", name: "North Korea" }
};

function normalizeKey(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizeCountry(value) {
  const raw = String(value ?? "").trim();
  if (!raw || /^unknown$/i.test(raw)) {
    return { code: null, name: "Unknown", raw: raw || "Unknown" };
  }

  const key = normalizeKey(raw);
  if (ISO_MAP[key]) {
    return { code: ISO_MAP[key].code, name: ISO_MAP[key].name, raw };
  }

  // Already a full country name — try reverse match by name
  const byName = Object.values(ISO_MAP).find(
    e => e.name.toLowerCase() === raw.toLowerCase()
  );
  if (byName) return { code: byName.code, name: byName.name, raw };

  // Two-letter code not in map
  if (/^[a-z]{2}$/i.test(raw)) {
    return { code: raw.toUpperCase(), name: raw.toUpperCase(), raw };
  }

  return { code: null, name: raw, raw };
}

function formatCountryDisplay(countryCode, countryName) {
  if (countryCode && countryName && countryCode !== countryName) {
    return `${countryCode} · ${countryName}`;
  }
  return countryName || countryCode || "Unknown";
}

module.exports = { normalizeCountry, formatCountryDisplay, ISO_MAP };
