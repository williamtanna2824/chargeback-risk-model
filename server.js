const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");

const { loadLocalEnv } = require("./lib/env");
const { migrate, checkDb } = require("./lib/db");
const { ChargebackRiskEngine } = require("./lib/engine");
const {
  registerOrgAndUser,
  loginUser,
  findUserById,
  getOrg,
  verifyToken,
  createApiKey,
  listApiKeys,
  deleteApiKey,
  resolveApiKey
} = require("./lib/auth");
const { logAudit } = require("./lib/audit");
const { corsHeaders, checkRateLimit, scanForPan, verifyWebhookHmac, getClientIp } = require("./lib/security");
const { persistRawRows, loadOrgTransactionsAsRaw, extractWebhookPayload } = require("./lib/transactions");
const { saveAnalysisRun, getReport, listReports } = require("./lib/reports");
const { reportToCsv } = require("./lib/export");
const { reportToMlRows, mlDatasetToCsv, getMlDataDictionary } = require("./lib/ml-dataset-export");
const { scheduleAutoTrain, getAutoTrainStatus } = require("./lib/ml-auto-train");
const { getDb } = require("./lib/db");
const {
  updateTransactionOutcome,
  buildFeedbackReport,
  mapFeedbackRow
} = require("./lib/scoring-feedback");
const { scoreAndRecordFeedback, recordFeedbackFromReport } = require("./lib/transaction-scorer");

loadLocalEnv();
migrate();

const port = Number(process.env.PORT || 3000);
const dashboardPath = path.join(__dirname, "dashboard.html");
const allowRegistration = process.env.ALLOW_REGISTRATION !== "false";

function parseUrl(req) {
  const base = `http://${req.headers.host || "localhost"}`;
  return new URL(req.url, base);
}

function sendJson(res, req, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...corsHeaders(req),
    ...extraHeaders
  });
  res.end(JSON.stringify(body));
}

function sendText(res, req, status, text, contentType = "text/plain", extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": contentType,
    ...corsHeaders(req),
    ...extraHeaders
  });
  res.end(text);
}

function readBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > maxBytes) {
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function getBearerToken(req) {
  const auth = req.headers.authorization || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

async function authenticateJwt(req) {
  const token = getBearerToken(req);
  if (!token) return null;
  try {
    const payload = verifyToken(token);
    const user = findUserById(payload.sub);
    if (!user) return null;
    return { userId: user.id, orgId: user.org_id, email: user.email, role: user.role };
  } catch {
    return null;
  }
}

async function authenticateApiKey(req) {
  const token = getBearerToken(req);
  if (!token) return null;
  const resolved = resolveApiKey(token);
  if (!resolved) return null;
  return { orgId: resolved.orgId, keyId: resolved.keyId, webhookSecretHash: resolved.webhookSecretHash };
}

function requireJwt(handler) {
  return async (req, res, url) => {
    const auth = await authenticateJwt(req);
    if (!auth) {
      sendJson(res, req, 401, { error: "Authentication required" });
      return;
    }
    req.auth = auth;
    return handler(req, res, url);
  };
}

function requireJwtOrApiKey(handler) {
  return async (req, res, url) => {
    const jwtAuth = await authenticateJwt(req);
    if (jwtAuth) {
      req.auth = jwtAuth;
      return handler(req, res, url);
    }
    const keyAuth = await authenticateApiKey(req);
    if (keyAuth) {
      req.auth = { ...keyAuth, userId: null, role: "api_key" };
      return handler(req, res, url);
    }
    sendJson(res, req, 401, { error: "Authentication required" });
  };
}

function requireApiKey(handler) {
  return async (req, res, url) => {
    const keyAuth = await authenticateApiKey(req);
    if (!keyAuth) {
      sendJson(res, req, 401, { error: "Valid API key required" });
      return;
    }
    req.auth = { ...keyAuth, userId: null };
    return handler(req, res, url);
  };
}

function rawDataFromParsed(parsed) {
  return parsed.data ?? parsed.rawData ?? parsed;
}

function rowsFromRawData(rawData) {
  if (Array.isArray(rawData)) return rawData;
  const engine = new ChargebackRiskEngine();
  const ing = engine._ingest(rawData, {});
  if (!ing.success) {
    if (rawData && typeof rawData === "object") {
      const k = Object.keys(rawData).find(key => Array.isArray(rawData[key]));
      return k ? rawData[k] : [rawData];
    }
    return [];
  }
  return ing.transactions.map(t => ({
    id: t.id,
    merchant: t.merchant,
    merchant_name: t.merchant,
    country: t.country,
    amount: t.amount,
    currency: t.currency,
    method: t.method,
    date: t.date,
    created_at: t.date,
    chargeback: t.chargeback
  }));
}

async function handleHealth(req, res) {
  sendJson(res, req, 200, {
    ok: true,
    version: "2.0.0",
    engineVersion: "1.1.0",
    aiEnabled: Boolean(process.env.ANTHROPIC_API_KEY) && !/^(1|true|yes)$/i.test(String(process.env.COINFLOW_DISABLE_AI || "")),
    dbOk: checkDb(),
    authConfigured: Boolean(process.env.JWT_SECRET),
    dashboardFound: fs.existsSync(dashboardPath),
    allowRegistration
  });
}

async function handleRegister(req, res) {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip, "auth", 30)) {
    sendJson(res, req, 429, { error: "Too many requests" });
    return;
  }
  if (!allowRegistration) {
    sendJson(res, req, 403, { error: "Registration is disabled" });
    return;
  }
  try {
    const body = JSON.parse(await readBody(req, 1024 * 1024));
    if (scanForPan(body)) {
      sendJson(res, req, 400, { error: "Payload appears to contain card numbers" });
      return;
    }
    const result = registerOrgAndUser({
      orgName: body.orgName,
      email: body.email,
      password: body.password
    });
    logAudit({ orgId: result.org.id, userId: result.user.id, action: "register", ipAddress: ip });
    sendJson(res, req, 201, result);
  } catch (err) {
    sendJson(res, req, 400, { error: err.message });
  }
}

async function handleLogin(req, res) {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip, "auth", 30)) {
    sendJson(res, req, 429, { error: "Too many requests" });
    return;
  }
  try {
    const body = JSON.parse(await readBody(req, 1024 * 1024));
    const result = loginUser(body.email, body.password);
    logAudit({ orgId: result.user.orgId, userId: result.user.id, action: "login", ipAddress: ip });
    sendJson(res, req, 200, result);
  } catch (err) {
    sendJson(res, req, 401, { error: err.message });
  }
}

async function handleMe(req, res) {
  const org = getOrg(req.auth.orgId);
  sendJson(res, req, 200, {
    user: {
      id: req.auth.userId,
      email: req.auth.email,
      role: req.auth.role,
      orgId: req.auth.orgId
    },
    org
  });
}

async function handleCreateKey(req, res) {
  if (req.auth.role !== "admin") {
    sendJson(res, req, 403, { error: "Admin role required" });
    return;
  }
  const body = JSON.parse(await readBody(req, 1024 * 1024));
  const created = createApiKey(req.auth.orgId, body.label || "default", body.webhookSecret || null);
  logAudit({
    orgId: req.auth.orgId,
    userId: req.auth.userId,
    action: "api_key_created",
    details: { keyId: created.id, prefix: created.prefix },
    ipAddress: getClientIp(req)
  });
  sendJson(res, req, 201, {
    id: created.id,
    key: created.key,
    prefix: created.prefix,
    label: created.label,
    message: "Store this key securely. It will not be shown again."
  });
}

async function handleListKeys(req, res) {
  sendJson(res, req, 200, { keys: listApiKeys(req.auth.orgId) });
}

async function handleDeleteKey(req, res, keyId) {
  if (req.auth.role !== "admin") {
    sendJson(res, req, 403, { error: "Admin role required" });
    return;
  }
  const ok = deleteApiKey(req.auth.orgId, keyId);
  if (!ok) {
    sendJson(res, req, 404, { error: "API key not found" });
    return;
  }
  sendJson(res, req, 200, { ok: true });
}

async function handlePreflight(req, res) {
  try {
    const parsed = JSON.parse(await readBody(req));
    if (scanForPan(parsed)) {
      sendJson(res, req, 400, { error: "Payload appears to contain card numbers" });
      return;
    }
    const rawData = rawDataFromParsed(parsed);
    const options = {
      chargebackMode: parsed.chargebackMode || "inferred",
      fieldMapOverrides: parsed.fieldMapOverrides || null
    };
    const engine = new ChargebackRiskEngine();
    const result = engine.preflight(rawData, options);
    sendJson(res, req, result.error ? 400 : 200, result);
  } catch (err) {
    sendJson(res, req, 500, { error: err.message || "Preflight failed." });
  }
}

async function handleImport(req, res) {
  try {
    const parsed = JSON.parse(await readBody(req));
    if (scanForPan(parsed)) {
      sendJson(res, req, 400, { error: "Payload appears to contain card numbers" });
      return;
    }
    const rawData = rawDataFromParsed(parsed);
    const rows = rowsFromRawData(rawData);
    if (!rows.length) {
      sendJson(res, req, 400, { error: "No transactions to import" });
      return;
    }
    const ids = persistRawRows(req.auth.orgId, rows, "upload");
    logAudit({
      orgId: req.auth.orgId,
      userId: req.auth.userId,
      action: "import",
      details: { count: ids.length },
      ipAddress: getClientIp(req)
    });
    sendJson(res, req, 200, { imported: ids.length });
  } catch (err) {
    sendJson(res, req, 500, { error: err.message });
  }
}

async function handleAnalyze(req, res) {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip, "analyze", 60)) {
    sendJson(res, req, 429, { error: "Too many requests" });
    return;
  }

  try {
    const parsed = JSON.parse(await readBody(req));
    if (scanForPan(parsed)) {
      sendJson(res, req, 400, { error: "Payload appears to contain card numbers" });
      return;
    }

    const options = {
      chargebackMode: parsed.chargebackMode || "inferred",
      fieldMapOverrides: parsed.fieldMapOverrides || null
    };
    const engine = new ChargebackRiskEngine();
    let rawData;

    if (parsed.source === "database") {
      rawData = loadOrgTransactionsAsRaw(req.auth.orgId);
      if (!rawData.length) {
        sendJson(res, req, 400, { error: "No transactions in database for this organization" });
        return;
      }
    } else {
      rawData = rawDataFromParsed(parsed);
      const rows = rowsFromRawData(rawData);
      if (rows.length) persistRawRows(req.auth.orgId, rows, "upload");
    }

    const report = await engine.analyze(rawData, options);
    if (report.error) {
      sendJson(res, req, 400, report);
      return;
    }

    const reportId = saveAnalysisRun(req.auth.orgId, req.auth.userId, report, options.chargebackMode);
    const mlTraining = scheduleAutoTrain(report, reportId);
    try {
      recordFeedbackFromReport(req.auth.orgId, report);
    } catch (feedbackErr) {
      console.warn("Scoring feedback recording failed:", feedbackErr.message);
    }
    logAudit({
      orgId: req.auth.orgId,
      userId: req.auth.userId,
      action: "analyze",
      details: {
        reportId,
        datasetSize: report.meta?.datasetSize,
        mlTrainingStatus: mlTraining.status
      },
      ipAddress: ip
    });

    sendJson(res, req, 200, {
      ...report,
      reportId,
      mlTraining,
      mlTrainingStatusUrl: `/api/reports/${reportId}/ml-training`,
      mlExportUrl: `/api/reports/${reportId}/export?format=ml-csv`,
      mlDictionaryUrl: `/api/reports/${reportId}/export?format=ml-dictionary`
    });
  } catch (err) {
    sendJson(res, req, 500, { error: err.message || "Analysis failed." });
  }
}

async function handleListReports(req, res) {
  sendJson(res, req, 200, { reports: listReports(req.auth.orgId) });
}

async function handleMlTrainingStatus(req, res, reportId) {
  const row = getReport(req.auth.orgId, reportId);
  if (!row) {
    sendJson(res, req, 404, { error: "Report not found" });
    return;
  }
  sendJson(res, req, 200, getAutoTrainStatus(reportId));
}

async function handleGetReport(req, res, url) {
  const reportId = url.pathname.split("/").pop();
  const found = getReport(req.auth.orgId, reportId);
  if (!found) {
    sendJson(res, req, 404, { error: "Report not found" });
    return;
  }
  sendJson(res, req, 200, found);
}

async function handleExport(req, res, reportId, format) {
  const found = getReport(req.auth.orgId, reportId);
  if (!found) {
    sendJson(res, req, 404, { error: "Report not found" });
    return;
  }

  logAudit({
    orgId: req.auth.orgId,
    userId: req.auth.userId,
    action: "export",
    details: { reportId, format },
    ipAddress: getClientIp(req)
  });

  if (format === "csv") {
    const csv = reportToCsv(found.report);
    sendText(res, req, 200, csv, "text/csv", {
      "Content-Disposition": `attachment; filename="chargeback-risk-report-${reportId}.csv"`
    });
    return;
  }

  if (format === "ml-csv" || format === "ml") {
    const rows = reportToMlRows(found.report);
    const csv = mlDatasetToCsv(rows);
    sendText(res, req, 200, csv, "text/csv", {
      "Content-Disposition": `attachment; filename="chargeback-risk-dataset-${reportId}.csv"`
    });
    return;
  }

  if (format === "ml-dictionary") {
    sendText(res, req, 200, JSON.stringify(getMlDataDictionary(), null, 2), "application/json", {
      "Content-Disposition": `attachment; filename="chargeback-risk-data-dictionary.json"`
    });
    return;
  }

  sendText(res, req, 200, JSON.stringify(found.report, null, 2), "application/json", {
    "Content-Disposition": `attachment; filename="chargeback-risk-report-${reportId}.json"`
  });
}

async function handleScoreTransactions(req, res) {
  try {
    const parsed = JSON.parse(await readBody(req));
    if (scanForPan(parsed)) {
      sendJson(res, req, 400, { error: "Payload appears to contain card numbers" });
      return;
    }
    const rawData = rawDataFromParsed(parsed);
    const result = scoreAndRecordFeedback(req.auth.orgId, rawData, {
      chargebackMode: parsed.chargebackMode || "inferred",
      fieldMapOverrides: parsed.fieldMapOverrides || null
    });
    if (result.error) {
      sendJson(res, req, 400, { error: result.error });
      return;
    }
    logAudit({
      orgId: req.auth.orgId,
      userId: req.auth.userId,
      action: "score_transactions",
      details: { scoredCount: result.scoredCount },
      ipAddress: getClientIp(req)
    });
    sendJson(res, req, 200, result);
  } catch (err) {
    sendJson(res, req, 500, { error: err.message || "Scoring failed." });
  }
}

async function handleUpdateTransactionOutcome(req, res, transactionId) {
  try {
    const body = JSON.parse(await readBody(req, 1024 * 1024));
    const actualOutcome = body.actual_outcome ?? body.actualOutcome;
    const updated = updateTransactionOutcome(req.auth.orgId, transactionId, actualOutcome);
    if (!updated) {
      sendJson(res, req, 404, { error: "Scoring feedback record not found for this transaction" });
      return;
    }
    logAudit({
      orgId: req.auth.orgId,
      userId: req.auth.userId,
      action: "update_transaction_outcome",
      details: { transactionId, actualOutcome: updated.actual_outcome },
      ipAddress: getClientIp(req)
    });
    sendJson(res, req, 200, { ok: true, record: mapFeedbackRow(updated) });
  } catch (err) {
    sendJson(res, req, 400, { error: err.message });
  }
}

async function handleFeedbackReport(req, res) {
  sendJson(res, req, 200, buildFeedbackReport(req.auth.orgId));
}

async function handleWebhook(req, res) {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip, "webhook", 120)) {
    sendJson(res, req, 429, { error: "Too many requests" });
    return;
  }

  let rawBody;
  try {
    rawBody = await readBody(req);
    if (scanForPan(rawBody)) {
      sendJson(res, req, 400, { error: "Payload appears to contain card numbers" });
      return;
    }

    const signature = req.headers["x-webhook-signature"];
    const globalSecret = process.env.WEBHOOK_HMAC_SECRET;
    const secret = globalSecret || null;

    if (secret && !verifyWebhookHmac(rawBody, signature, secret)) {
      sendJson(res, req, 401, { error: "Invalid webhook signature" });
      return;
    }

    const parsed = JSON.parse(rawBody || "{}");
    const rows = extractWebhookPayload(parsed);
    if (!rows.length) {
      sendJson(res, req, 400, { error: "No transactions in webhook payload" });
      return;
    }

    const eventId = uuidv4();
    getDb().prepare(
      "INSERT INTO webhook_events (id, org_id, raw_json, status) VALUES (?, ?, ?, ?)"
    ).run(eventId, req.auth.orgId, rawBody, "processing");

    const ids = persistRawRows(req.auth.orgId, rows, "webhook");

    getDb().prepare(
      "UPDATE webhook_events SET status = ?, processed_at = datetime('now') WHERE id = ?"
    ).run("processed", eventId);

    logAudit({
      orgId: req.auth.orgId,
      userId: req.auth.userId,
      action: "webhook_ingest",
      details: { eventId, count: ids.length },
      ipAddress: ip
    });

    sendJson(res, req, 200, { ok: true, eventId, ingested: ids.length });
  } catch (err) {
    sendJson(res, req, 500, { error: err.message });
  }
}

const routes = [
  { method: "GET", path: "/api/health", handler: handleHealth },
  { method: "POST", path: "/api/auth/register", handler: handleRegister },
  { method: "POST", path: "/api/auth/login", handler: handleLogin },
  { method: "GET", path: "/api/auth/me", handler: requireJwt(handleMe) },
  { method: "POST", path: "/api/keys", handler: requireJwt(handleCreateKey) },
  { method: "GET", path: "/api/keys", handler: requireJwt(handleListKeys) },
  { method: "POST", path: "/api/preflight", handler: requireJwt(handlePreflight) },
  { method: "POST", path: "/api/transactions/import", handler: requireJwt(handleImport) },
  { method: "POST", path: "/api/transactions/score", handler: requireJwtOrApiKey(handleScoreTransactions) },
  { method: "POST", path: "/api/feedback/report", handler: requireJwt(handleFeedbackReport) },
  { method: "GET", path: "/api/feedback/report", handler: requireJwt(handleFeedbackReport) },
  { method: "POST", path: "/api/analyze", handler: requireJwt(handleAnalyze) },
  { method: "GET", path: "/api/reports", handler: requireJwt(handleListReports) },
  { method: "POST", path: "/api/webhooks/ingest", handler: requireApiKey(handleWebhook) }
];

const server = http.createServer(async (req, res) => {
  const url = parseUrl(req);

  // Lightweight live request log (skips static dashboard + preflight noise).
  if (req.method !== "OPTIONS" && url.pathname !== "/" && url.pathname !== "/dashboard.html") {
    const startedAt = Date.now();
    res.on("finish", () => {
      console.log(`[req] ${req.method} ${url.pathname} -> ${res.statusCode} (${Date.now() - startedAt}ms)`);
    });
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard.html")) {
    fs.readFile(dashboardPath, "utf8", (err, html) => {
      if (err) {
        sendJson(res, req, 500, { error: "Dashboard file not found." });
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...corsHeaders(req) });
      res.end(html);
    });
    return;
  }

  const reportMlExportMatch = url.pathname.match(/^\/api\/reports\/([^/]+)\/export\/ml$/);
  if (req.method === "GET" && reportMlExportMatch) {
    const auth = await authenticateJwt(req);
    if (!auth) {
      sendJson(res, req, 401, { error: "Authentication required" });
      return;
    }
    req.auth = auth;
    await handleExport(req, res, reportMlExportMatch[1], "ml-csv");
    return;
  }

  const reportExportMatch = url.pathname.match(/^\/api\/reports\/([^/]+)\/export$/);
  if (req.method === "GET" && reportExportMatch) {
    const auth = await authenticateJwt(req);
    if (!auth) {
      sendJson(res, req, 401, { error: "Authentication required" });
      return;
    }
    req.auth = auth;
    await handleExport(req, res, reportExportMatch[1], url.searchParams.get("format") || "json");
    return;
  }

  const mlTrainingMatch = url.pathname.match(/^\/api\/reports\/([^/]+)\/ml-training$/);
  if (req.method === "GET" && mlTrainingMatch) {
    return requireJwt(async (r, re) => handleMlTrainingStatus(r, re, mlTrainingMatch[1]))(req, res, url);
  }

  const reportMatch = url.pathname.match(/^\/api\/reports\/([^/]+)$/);
  if (req.method === "GET" && reportMatch && reportMatch[1] !== "export") {
    return requireJwt(handleGetReport)(req, res, url);
  }

  const outcomeMatch = url.pathname.match(/^\/api\/transactions\/([^/]+)\/outcome$/);
  if (req.method === "POST" && outcomeMatch) {
    return requireJwtOrApiKey(async (r, re) => handleUpdateTransactionOutcome(r, re, outcomeMatch[1]))(req, res, url);
  }

  const deleteKeyMatch = url.pathname.match(/^\/api\/keys\/([^/]+)$/);
  if (req.method === "DELETE" && deleteKeyMatch) {
    req.params = { keyId: deleteKeyMatch[1] };
    return requireJwt(async (r, re, u) => handleDeleteKey(r, re, deleteKeyMatch[1]))(req, res, url);
  }

  for (const route of routes) {
    if (req.method === route.method && url.pathname === route.path) {
      return route.handler(req, res, url);
    }
  }

  sendJson(res, req, 404, { error: "Not found." });
});

server.listen(port, () => {
  console.log(`Chargeback Risk Model API v2.0 running at http://localhost:${port}`);
  const aiOff = /^(1|true|yes)$/i.test(String(process.env.COINFLOW_DISABLE_AI || ""));
  console.log(aiOff
    ? "Claude analysis DISABLED (COINFLOW_DISABLE_AI) — heuristic + country intelligence only."
    : (process.env.ANTHROPIC_API_KEY
      ? `Claude analysis enabled (model: ${process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001"}).`
      : "Set ANTHROPIC_API_KEY in .env for Claude analysis."));
  console.log(`Database: ${path.join(__dirname, process.env.DATABASE_PATH || "chargeback-risk.db")}`);
  console.log(allowRegistration ? "Registration enabled." : "Registration disabled.");
});
