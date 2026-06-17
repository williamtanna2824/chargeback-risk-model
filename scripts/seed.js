const { migrate } = require("../lib/db");
const { registerOrgAndUser, createApiKey } = require("../lib/auth");
const { loadLocalEnv } = require("../lib/env");

loadLocalEnv();
migrate();

const email = process.env.SEED_EMAIL || "admin@coinflow.local";
const password = process.env.SEED_PASSWORD || "coinflow123";
const orgName = process.env.SEED_ORG || "Coinflow Demo";

try {
  const { token, user, org } = registerOrgAndUser({ orgName, email, password });
  const apiKey = createApiKey(org.id, "webhook", process.env.WEBHOOK_HMAC_SECRET || "dev-webhook-secret");

  console.log("Seed complete.");
  console.log(`  Org:     ${org.name} (${org.id})`);
  console.log(`  Email:   ${email}`);
  console.log(`  Password:${password}`);
  console.log(`  JWT:     ${token.slice(0, 20)}...`);
  console.log(`  API Key: ${apiKey.key}`);
} catch (err) {
  if (err.message === "Email already registered") {
    console.log("Seed skipped — user already exists:", email);
  } else {
    console.error(err.message);
    process.exit(1);
  }
}
