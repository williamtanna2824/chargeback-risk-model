const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { loadLocalEnv } = require("./env");

loadLocalEnv();

const dbPath = process.env.DATABASE_PATH || path.join(__dirname, "..", "chargeback-risk.db");
let db = null;

function getDb() {
  if (!db) {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys = ON");
  }
  return db;
}

function migrate() {
  const database = getDb();
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const migrationsDir = path.join(__dirname, "..", "migrations");
  const files = fs.readdirSync(migrationsDir)
    .filter(name => name.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const applied = database.prepare(
      "SELECT 1 AS ok FROM schema_migrations WHERE name = ?"
    ).get(file);
    if (applied) continue;

    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    database.exec(sql);
    database.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(file);
  }

  return { ok: true, path: dbPath, migrations: files };
}

function checkDb() {
  try {
    getDb().prepare("SELECT 1 AS ok").get();
    return true;
  } catch {
    return false;
  }
}

module.exports = { getDb, migrate, checkDb, dbPath };
