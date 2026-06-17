const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./db");
const { getWebhookConfig, defaultWebhookFieldMap } = require("./auth");

function pickField(obj, aliases) {
  if (!aliases || !aliases.length) return undefined;
  const keys = Object.keys(obj);
  for (const alias of aliases) {
    const found = keys.find(k => k.toLowerCase() === alias.toLowerCase() || k.toLowerCase().includes(alias.toLowerCase()));
    if (found !== undefined && obj[found] !== undefined && obj[found] !== "") {
      return obj[found];
    }
  }
  return undefined;
}

function normalizeWebhookRow(row, fieldMap) {
  const map = fieldMap || defaultWebhookFieldMap();
  const amount = parseFloat(String(pickField(row, map.amount) || "0").replace(/[^0-9.-]/g, ""));
  if (Number.isNaN(amount)) return null;

  const cbRaw = pickField(row, map.chargeback);
  const chargeback = cbRaw === true || cbRaw === 1 ||
    ["true", "yes", "1", "disputed", "chargeback"].includes(String(cbRaw || "").toLowerCase());

  const dateRaw = pickField(row, map.date);
  const d = dateRaw ? new Date(dateRaw) : new Date();
  const dateStr = Number.isNaN(d.getTime())
    ? new Date().toISOString().split("T")[0]
    : d.toISOString().split("T")[0];

  return {
    external_id: String(pickField(row, map.externalId) || uuidv4()),
    merchant: String(pickField(row, map.merchant) || "Unknown").trim(),
    country: String(pickField(row, map.country) || "Unknown").trim(),
    amount,
    currency: String(pickField(row, map.currency) || "USD").toUpperCase(),
    method: String(pickField(row, map.method) || "Unknown").trim(),
    date: dateStr,
    chargeback: chargeback ? 1 : 0,
    payload: row
  };
}

function upsertTransaction(orgId, normalized, source = "upload") {
  const db = getDb();
  const id = uuidv4();
  const now = new Date().toISOString();

  if (normalized.external_id) {
    const existing = db.prepare(
      "SELECT id FROM transactions WHERE org_id = ? AND external_id = ?"
    ).get(orgId, normalized.external_id);

    if (existing) {
      db.prepare(
        `UPDATE transactions SET payload_json = ?, merchant = ?, country = ?, amount = ?,
         currency = ?, method = ?, date = ?, chargeback = ?, source = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        JSON.stringify(normalized.payload || normalized),
        normalized.merchant,
        normalized.country,
        normalized.amount,
        normalized.currency,
        normalized.method,
        normalized.date,
        normalized.chargeback,
        source,
        now,
        existing.id
      );
      return existing.id;
    }
  }

  db.prepare(
    `INSERT INTO transactions (id, org_id, external_id, payload_json, merchant, country, amount,
      currency, method, date, chargeback, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    orgId,
    normalized.external_id || id,
    JSON.stringify(normalized.payload || normalized),
    normalized.merchant,
    normalized.country,
    normalized.amount,
    normalized.currency,
    normalized.method,
    normalized.date,
    normalized.chargeback,
    source,
    now,
    now
  );
  return id;
}

function persistRawRows(orgId, rows, source = "upload") {
  const fieldMap = getWebhookConfig(orgId);
  const ids = [];
  for (const row of rows) {
    const normalized = normalizeWebhookRow(row, fieldMap);
    if (normalized) ids.push(upsertTransaction(orgId, normalized, source));
  }
  return ids;
}

function loadOrgTransactionsAsRaw(orgId) {
  const rows = getDb().prepare(
    "SELECT payload_json FROM transactions WHERE org_id = ? ORDER BY created_at ASC"
  ).all(orgId);

  return rows.map(r => {
    try {
      return JSON.parse(r.payload_json);
    } catch {
      return {};
    }
  });
}

function countOrgTransactions(orgId) {
  return getDb().prepare("SELECT COUNT(*) as c FROM transactions WHERE org_id = ?").get(orgId).c;
}

function extractWebhookPayload(body) {
  if (Array.isArray(body)) return body;
  if (body.transactions && Array.isArray(body.transactions)) return body.transactions;
  if (body.transaction && typeof body.transaction === "object") return [body.transaction];
  if (typeof body === "object" && body !== null) {
    const arrayKey = Object.keys(body).find(k => Array.isArray(body[k]));
    if (arrayKey) return body[arrayKey];
    return [body];
  }
  return [];
}

module.exports = {
  normalizeWebhookRow,
  upsertTransaction,
  persistRawRows,
  loadOrgTransactionsAsRaw,
  countOrgTransactions,
  extractWebhookPayload,
  pickField
};
