const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./db");
const { loadLocalEnv } = require("./env");

loadLocalEnv();

const JWT_SECRET = process.env.JWT_SECRET || "coinflow-dev-secret-change-in-production";
const JWT_EXPIRES = process.env.JWT_EXPIRES || "7d";

function hashPassword(password) {
  return bcrypt.hashSync(password, 10);
}

function verifyPassword(password, hash) {
  return bcrypt.compareSync(password, hash);
}

function signToken(user) {
  return jwt.sign(
    { sub: user.id, orgId: user.org_id, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES }
  );
}

function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET);
}

function generateApiKey() {
  return `cfk_${crypto.randomBytes(24).toString("hex")}`;
}

function hashApiKey(key) {
  return crypto.createHash("sha256").update(key).digest("hex");
}

function getKeyPrefix(key) {
  return key.slice(0, 12);
}

function createOrg(name) {
  const id = uuidv4();
  getDb().prepare("INSERT INTO organizations (id, name) VALUES (?, ?)").run(id, name);
  getDb().prepare(
    "INSERT INTO org_webhook_config (org_id, field_map_json) VALUES (?, ?)"
  ).run(id, JSON.stringify(defaultWebhookFieldMap()));
  return id;
}

function createUser(orgId, email, password, role = "admin") {
  const id = uuidv4();
  getDb().prepare(
    "INSERT INTO users (id, org_id, email, password_hash, role) VALUES (?, ?, ?, ?, ?)"
  ).run(id, orgId, email.toLowerCase(), hashPassword(password), role);
  return getDb().prepare("SELECT id, org_id, email, role FROM users WHERE id = ?").get(id);
}

function findUserByEmail(email) {
  return getDb().prepare("SELECT * FROM users WHERE email = ?").get(email.toLowerCase());
}

function findUserById(id) {
  return getDb().prepare("SELECT id, org_id, email, role FROM users WHERE id = ?").get(id);
}

function getOrg(orgId) {
  return getDb().prepare("SELECT id, name, created_at FROM organizations WHERE id = ?").get(orgId);
}

function registerOrgAndUser({ orgName, email, password }) {
  const existing = findUserByEmail(email);
  if (existing) throw new Error("Email already registered");

  const orgId = createOrg(orgName || `${email.split("@")[0]} Org`);
  const user = createUser(orgId, email, password, "admin");
  const org = getOrg(orgId);
  const token = signToken({ ...user, org_id: orgId });
  return {
    token,
    user: { id: user.id, email: user.email, role: user.role, orgId },
    org
  };
}

function loginUser(email, password) {
  const user = findUserByEmail(email);
  if (!user || !verifyPassword(password, user.password_hash)) {
    throw new Error("Invalid email or password");
  }
  const org = getOrg(user.org_id);
  const token = signToken(user);
  return {
    token,
    user: { id: user.id, email: user.email, role: user.role, orgId: user.org_id },
    org
  };
}

function createApiKey(orgId, label = "default", webhookSecret = null) {
  const key = generateApiKey();
  const id = uuidv4();
  const webhookSecretHash = webhookSecret
    ? crypto.createHash("sha256").update(webhookSecret).digest("hex")
    : null;

  getDb().prepare(
    `INSERT INTO api_keys (id, org_id, key_hash, key_prefix, label, webhook_secret_hash)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, orgId, hashApiKey(key), getKeyPrefix(key), label, webhookSecretHash);

  return { id, key, prefix: getKeyPrefix(key), label };
}

function listApiKeys(orgId) {
  return getDb().prepare(
    "SELECT id, key_prefix, label, created_at FROM api_keys WHERE org_id = ? ORDER BY created_at DESC"
  ).all(orgId);
}

function deleteApiKey(orgId, keyId) {
  const result = getDb().prepare(
    "DELETE FROM api_keys WHERE id = ? AND org_id = ?"
  ).run(keyId, orgId);
  return result.changes > 0;
}

function resolveApiKey(bearerToken) {
  if (!bearerToken || !bearerToken.startsWith("cfk_")) return null;
  const hash = hashApiKey(bearerToken);
  const row = getDb().prepare(
    "SELECT id, org_id, webhook_secret_hash FROM api_keys WHERE key_hash = ?"
  ).get(hash);
  return row ? { orgId: row.org_id, keyId: row.id, webhookSecretHash: row.webhook_secret_hash } : null;
}

function defaultWebhookFieldMap() {
  return {
    amount: ["amount", "amt", "value", "total"],
    merchant: ["merchant", "merchant_name", "vendor", "seller"],
    country: ["country", "billing_country", "nation"],
    date: ["date", "created_at", "timestamp", "time"],
    chargeback: ["chargeback", "is_dispute", "disputed", "dispute"],
    externalId: ["id", "transaction_id", "txn_id", "external_id"],
    currency: ["currency", "curr"],
    method: ["method", "payment_method", "type"],
    cardBin: ["card_bin", "cardbin", "bin", "iin", "first6", "first_6"],
    cardNetwork: ["card_brand", "network", "scheme"],
    chargebackReasonCode: ["reason_code", "reasoncode", "network_reason_code"],
    disputeOutcome: ["dispute_status", "outcome", "case_status"],
    disputeDate: ["dispute_date", "chargeback_date"],
    settledAt: ["settled_at", "settlement_date", "capture_date"]
  };
}

function getWebhookConfig(orgId) {
  const row = getDb().prepare(
    "SELECT field_map_json FROM org_webhook_config WHERE org_id = ?"
  ).get(orgId);
  if (!row) return defaultWebhookFieldMap();
  try {
    return { ...defaultWebhookFieldMap(), ...JSON.parse(row.field_map_json) };
  } catch {
    return defaultWebhookFieldMap();
  }
}

function setWebhookConfig(orgId, fieldMap) {
  getDb().prepare(
    `INSERT INTO org_webhook_config (org_id, field_map_json, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(org_id) DO UPDATE SET field_map_json = excluded.field_map_json, updated_at = datetime('now')`
  ).run(orgId, JSON.stringify(fieldMap));
}

module.exports = {
  JWT_SECRET,
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  registerOrgAndUser,
  loginUser,
  findUserById,
  getOrg,
  createApiKey,
  listApiKeys,
  deleteApiKey,
  resolveApiKey,
  hashApiKey,
  defaultWebhookFieldMap,
  getWebhookConfig,
  setWebhookConfig
};
