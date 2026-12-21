// Restore a backup over the live database file.
// Usage: STOP the server first, then:
//   CONFIRM_RESTORE=YES npm run restore -- backups/tabibi-<stamp>.db
"use strict";
const fs = require("fs");
const path = require("path");

const src = process.argv[2];
if (!src || !fs.existsSync(src)) {
  console.error("Usage: CONFIRM_RESTORE=YES npm run restore -- <backup-file>");
  process.exit(1);
}
if (process.env.CONFIRM_RESTORE !== "YES") {
  console.error("Refusing to overwrite without CONFIRM_RESTORE=YES. Stop the server first.");
  process.exit(1);
}
const dbPath = process.env.DATABASE_PATH || path.join(__dirname, "..", "data", "tabibi.db");
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
fs.copyFileSync(src, dbPath);
console.log(`restored ${src} -> ${dbPath}\nNow restart the server: npm start`);
