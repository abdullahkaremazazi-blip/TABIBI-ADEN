// Create a consistent SQLite snapshot (works while the server is running)
// via VACUUM INTO, keep the newest 14 backups, and print the path.
// Usage: npm run backup        (optional env: BACKUP_DIR, DATABASE_PATH)
// Suggested cron (daily 03:00):  0 3 * * *  cd /opt/tabibi-aden && npm run backup >> backups/cron.log 2>&1
"use strict";
const fs = require("fs");
const path = require("path");

const store = require("../lib/db");
const dir = process.env.BACKUP_DIR || path.join(__dirname, "..", "backups");
fs.mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const target = path.join(dir, `tabibi-${stamp}.db`);
store.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
const size = fs.statSync(target).size;

// Prune: keep newest 14 snapshots.
const files = fs.readdirSync(dir)
  .filter((f) => /^tabibi-.*\.db$/.test(f))
  .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
  .sort((a, b) => b.m - a.m)
  .slice(14);
for (const old of files) fs.rmSync(path.join(dir, old.f), { force: true });

console.log(`backup created: ${target} (${(size / 1024).toFixed(1)} KB), pruned ${files.length} old`);
try { store.db.close(); } catch {}
process.exit(0);
