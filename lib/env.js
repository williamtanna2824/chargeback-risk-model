const fs = require("fs");
const path = require("path");

function loadLocalEnv() {
  if (loadLocalEnv.loaded) return;
  loadLocalEnv.loaded = true;

  try {
    const envPath = path.join(__dirname, "..", ".env");
    if (!fs.existsSync(envPath)) return;

    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    lines.forEach(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return;

      const equalsIndex = trimmed.indexOf("=");
      if (equalsIndex === -1) return;

      const key = trimmed.slice(0, equalsIndex).trim();
      let value = trimmed.slice(equalsIndex + 1).trim();
      value = value.replace(/^['"]|['"]$/g, "");

      // Override if unset OR set to empty string (shell may export empty vars)
      if (key && (process.env[key] === undefined || process.env[key] === "")) {
        process.env[key] = value;
      }
    });
  } catch (err) {
    console.warn(`Could not load .env file: ${err.message}`);
  }
}

module.exports = { loadLocalEnv };
