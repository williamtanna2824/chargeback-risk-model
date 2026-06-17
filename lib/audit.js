const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./db");

function logAudit({ orgId, userId, action, details = {}, ipAddress = null }) {
  getDb().prepare(
    `INSERT INTO audit_logs (id, org_id, user_id, action, details_json, ip_address)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    uuidv4(),
    orgId || null,
    userId || null,
    action,
    JSON.stringify(details),
    ipAddress
  );
}

module.exports = { logAudit };
