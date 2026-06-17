const http = require("http");
const { loadLocalEnv } = require("../lib/env");

loadLocalEnv();

const BASE = `http://localhost:${process.env.PORT || 3000}`;
let passed = 0;
let failed = 0;

function request(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE);
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {})
      }
    }, res => {
      let data = "";
      res.on("data", c => { data += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch { json = data; }
        resolve({ status: res.statusCode, json, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function assert(name, cond) {
  if (cond) { passed++; console.log(`  OK ${name}`); }
  else { failed++; console.log(`  FAIL ${name}`); }
}

async function run() {
  console.log("Chargeback Risk Model smoke tests\n");

  const health = await request("GET", "/api/health");
  assert("health ok", health.status === 200 && health.json.version === "2.0.0");
  assert("db ok", health.json.dbOk === true);

  const login = await request("POST", "/api/auth/login", {
    email: process.env.SEED_EMAIL || "admin@riskmodel.local",
    password: process.env.SEED_PASSWORD || "riskmodel123"
  });
  assert("login", login.status === 200 && login.json.token);
  const token = login.json.token;

  const me = await request("GET", "/api/auth/me", null, token);
  assert("auth me", me.status === 200 && me.json.user.email);

  const sample = [
    { id: "T1", merchant: "Test Co", country: "United States", amount: 100, method: "ACH", date: "2026-05-01", chargeback: false },
    { id: "T2", merchant: "Test Co", country: "Nigeria", amount: 5000, method: "Credit Card", date: "2026-05-02", chargeback: true }
  ];

  const preflight = await request("POST", "/api/preflight", { data: sample, chargebackMode: "inferred" }, token);
  assert("preflight", preflight.status === 200 && preflight.json.parsedRowCount === 2);

  const analyze = await request("POST", "/api/analyze", { data: sample, chargebackMode: "inferred" }, token);
  assert("analyze", analyze.status === 200 && analyze.json.reportId);
  const reportId = analyze.json.reportId;

  const reports = await request("GET", "/api/reports", null, token);
  assert("list reports", reports.status === 200 && reports.json.reports.length > 0);

  const exportCsv = await request("GET", `/api/reports/${reportId}/export?format=csv`, null, token);
  assert("export csv", exportCsv.status === 200 && String(exportCsv.json).includes("merchant"));

  const keyCreate = await request("POST", "/api/keys", { label: "smoke-test" }, token);
  assert("create api key", keyCreate.status === 201 && keyCreate.json.key);
  const apiKey = keyCreate.json.key;

  const webhook = await request("POST", "/api/webhooks/ingest", {
    transactions: [{ id: "WH1", merchant: "Webhook Merchant", country: "Canada", amount: 50, date: "2026-05-03", chargeback: false }]
  }, apiKey);
  assert("webhook ingest", webhook.status === 200 && webhook.json.ingested >= 1);

  const register2 = await request("POST", "/api/auth/register", {
    email: `isolated-${Date.now()}@test.local`,
    password: "testpass123",
    orgName: "Isolated Org"
  });
  if (register2.status === 201) {
    const otherToken = register2.json.token;
    const cross = await request("GET", `/api/reports/${reportId}`, null, otherToken);
    assert("tenant isolation", cross.status === 404);
  } else {
    console.log("  SKIP tenant isolation (registration disabled)");
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(err => {
  console.error("Smoke test error:", err.message);
  console.error("Start server first: npm start");
  process.exit(1);
});
