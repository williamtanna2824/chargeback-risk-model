const { migrate, dbPath } = require("../lib/db");

const result = migrate();
console.log(`Migrations applied. Database: ${result.path}`);
