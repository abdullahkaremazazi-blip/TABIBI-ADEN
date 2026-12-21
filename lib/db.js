// SQLite store (Node built-in node:sqlite, Node >= 22). Single-file DB with
// WAL, foreign keys, and a partial unique index that prevents double-booking.
"use strict";
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { DOCTORS, SEED_REVIEWS } = require("./seed");
const { todayISO } = require("./util");

const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, "..", "data", "tabibi.db");
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS doctors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL, spec TEXT NOT NULL, gender TEXT NOT NULL DEFAULT 'm',
  area TEXT NOT NULL, clinic TEXT NOT NULL, address TEXT DEFAULT '',
  phone TEXT DEFAULT '', whatsapp TEXT DEFAULT '',
  fee INTEGER NOT NULL DEFAULT 0, exp INTEGER NOT NULL DEFAULT 0,
  hours TEXT DEFAULT '', rating REAL NOT NULL DEFAULT 0, reviews_count INTEGER NOT NULL DEFAULT 0,
  bio TEXT DEFAULT '', qualifications TEXT DEFAULT '', languages TEXT DEFAULT '[]',
  tags TEXT DEFAULT '[]', featured INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  workdays TEXT DEFAULT '[]', slots TEXT DEFAULT '[]', holidays TEXT DEFAULT '[]',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  doctor_id INTEGER NOT NULL REFERENCES doctors(id),
  patient_name TEXT NOT NULL, phone TEXT NOT NULL, notes TEXT DEFAULT '',
  date TEXT NOT NULL, slot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', price INTEGER NOT NULL DEFAULT 0,
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
-- The guard rail: one active booking per doctor+date+slot, enforced by the DB itself.
CREATE UNIQUE INDEX IF NOT EXISTS idx_no_double_booking
  ON appointments(doctor_id, date, slot) WHERE status != 'cancelled';
CREATE INDEX IF NOT EXISTS idx_appt_phone ON appointments(phone);
CREATE INDEX IF NOT EXISTS idx_appt_doctor_date ON appointments(doctor_id, date);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doctor_id INTEGER NOT NULL REFERENCES doctors(id),
  patient_name TEXT NOT NULL, rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT DEFAULT '', booking_ref TEXT NOT NULL UNIQUE,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE, name TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'patient', doctor_id INTEGER REFERENCES doctors(id),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS otps (
  phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  appointment_ref TEXT, channel TEXT NOT NULL, recipient TEXT NOT NULL,
  message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
  created_at TEXT DEFAULT (datetime('now'))
);
`);

function normalizeRow(d) {
  if (!d) return d;
  const parse = (v, fb) => { try { const x = JSON.parse(v || fb); return Array.isArray(x) ? x : []; } catch { return []; } };
  return {
    ...d,
    tags: parse(d.tags, "[]"), languages: parse(d.languages, "[]"),
    workdays: parse(d.workdays, "[]"), slots: parse(d.slots, "[]"), holidays: parse(d.holidays, "[]"),
    blocked_slots: parse(d.blocked_slots, "[]"),
    featured: !!d.featured, active: !!d.active,
  };
}

// Lightweight forward migrations for databases created by earlier versions.
function ensureColumn(table, column, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    console.log(`[db] migrated: ${table}.${column}`);
  }
}
ensureColumn("doctors", "blocked_slots", "TEXT DEFAULT '[]'");
ensureColumn("notifications", "kind", "TEXT DEFAULT ''");
ensureColumn("notifications", "attempts", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("notifications", "last_attempt_at", "TEXT");

// Seed once (only when doctors table is empty).
const count = db.prepare("SELECT COUNT(*) AS c FROM doctors").get().c;
if (count === 0) {
  const ins = db.prepare(`INSERT INTO doctors
    (name,spec,gender,area,clinic,address,phone,whatsapp,fee,exp,hours,rating,reviews_count,bio,qualifications,languages,tags,featured,active,workdays,slots,holidays)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.exec("BEGIN");
  try {
    for (const d of DOCTORS) {
      ins.run(d.name, d.spec, d.gender, d.area, d.clinic, d.address, d.phone, d.whatsapp, d.fee, d.exp, d.hours,
        d.rating, d.reviews, d.bio, d.qualifications, JSON.stringify(d.languages), JSON.stringify(d.tags),
        d.featured ? 1 : 0, 1, JSON.stringify(d.workdays), JSON.stringify(d.slots), JSON.stringify(d.holidays));
    }
    // id is AUTOINCREMENT-less here; rows inserted in order start at 1. Explicit ids:
    const revIns = db.prepare("INSERT INTO reviews (doctor_id,patient_name,rating,comment,booking_ref) VALUES (?,?,?,?,?)");
    SEED_REVIEWS.forEach((r, i) => revIns.run(r.doctorId, r.patientName, r.rating, r.comment, `SEED-${r.doctorId}-${i + 1}`));
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  console.log(`[db] seeded ${DOCTORS.length} demo doctors -> ${DB_PATH}`);
}

const prepared = new Map();
function q(sql) {
  if (!prepared.has(sql)) prepared.set(sql, db.prepare(sql));
  return prepared.get(sql);
}

const store = {
  db,
  listDoctors() { return q("SELECT * FROM doctors WHERE active=1 ORDER BY rating DESC").all().map(normalizeRow); },
  getDoctor(id) { return normalizeRow(q("SELECT * FROM doctors WHERE id=?").get(id)); },
  getDoctorByPhone(phone) { return normalizeRow(q("SELECT * FROM doctors WHERE phone=? OR whatsapp=? LIMIT 1").get(phone, phone)); },
  insertDoctor(d) {
    const r = q(`INSERT INTO doctors (name,spec,gender,area,clinic,address,phone,whatsapp,fee,exp,hours,rating,reviews_count,bio,qualifications,languages,tags,featured,active,workdays,slots,holidays)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0,?,?,?,?,0,1,?,?,?)`)
      .run(d.name, d.spec, d.gender, d.area, d.clinic, d.address || "", d.phone || "", d.whatsapp || d.phone || "",
        d.fee, d.exp || 0, d.hours || "", d.bio || "", d.qualifications || "", JSON.stringify(d.languages || ["العربية"]),
        JSON.stringify(d.tags || []), JSON.stringify(d.workdays), JSON.stringify(d.slots), JSON.stringify(d.holidays || []));
    return store.getDoctor(Number(r.lastInsertRowid));
  },
  setDoctorActive(id, active) { return q("UPDATE doctors SET active=? WHERE id=?").run(active ? 1 : 0, id).changes > 0; },
  setDoctorHolidays(id, holidays) {
    q("UPDATE doctors SET holidays=? WHERE id=?").run(JSON.stringify(holidays), id);
    return store.getDoctor(id);
  },
  setDoctorBlockedSlots(id, blocked) {
    q("UPDATE doctors SET blocked_slots=? WHERE id=?").run(JSON.stringify(blocked), id);
    return store.getDoctor(id);
  },
  updateDoctorProfile(id, fields) {
    const allowed = { phone: "phone", whatsapp: "whatsapp", hours: "hours", address: "address", bio: "bio", qualifications: "qualifications", languages: "languages" };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(allowed)) {
      if (fields[k] === undefined) continue;
      sets.push(`${col}=?`);
      vals.push(Array.isArray(fields[k]) ? JSON.stringify(fields[k]) : fields[k]);
    }
    if (sets.length) q(`UPDATE doctors SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
    return store.getDoctor(id);
  },
  updateDoctorRating(doctorId, rating, reviewsCount) {
    q("UPDATE doctors SET rating=?, reviews_count=? WHERE id=?").run(rating, reviewsCount, doctorId);
  },

  // Appointments -----------------------------------------------------------
  isSlotTaken(doctorId, date, slot) {
    return !!q("SELECT 1 FROM appointments WHERE doctor_id=? AND date=? AND slot=? AND status!='cancelled' LIMIT 1")
      .get(doctorId, date, slot);
  },
  createAppointment(a) {
    // BEGIN IMMEDIATE + DB partial-unique index => no double booking race.
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = q(`INSERT INTO appointments (ref,doctor_id,patient_name,phone,notes,date,slot,status,price)
        VALUES (?,?,?,?,?,?,?,'pending',?)`)
        .run(a.ref, a.doctorId, a.patientName, a.phone, a.notes || "", a.date, a.slot, a.price);
      db.exec("COMMIT");
      return store.getAppointmentByRef(a.ref);
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      if (String(e.message).includes("UNIQUE") || String(e.message).includes("idx_no_double_booking")) {
        const err = new Error("SLOT_TAKEN"); err.code = "SLOT_TAKEN"; throw err;
      }
      throw e;
    }
  },
  getAppointmentByRef(ref) { return q("SELECT * FROM appointments WHERE ref=?").get(ref); },
  listAppointmentsByPhone(phone) { return q("SELECT * FROM appointments WHERE phone=? ORDER BY date DESC, slot DESC").all(phone); },
  listAppointmentsByDoctor(doctorId, onlyFuture = true) {
    return onlyFuture
      ? q("SELECT * FROM appointments WHERE doctor_id=? AND date>=? ORDER BY date, slot").all(doctorId, todayISO(0))
      : q("SELECT * FROM appointments WHERE doctor_id=? ORDER BY date DESC").all(doctorId);
  },
  listAllAppointments(limit = 200) { return q("SELECT * FROM appointments ORDER BY date DESC, created_at DESC LIMIT ?").all(limit); },
  setAppointmentStatus(ref, status) {
    return q("UPDATE appointments SET status=? WHERE ref=?").run(status, ref).changes > 0;
  },
  dueReminders() {
    return q(`SELECT * FROM appointments WHERE reminder_sent=0 AND status IN ('pending','confirmed')
      AND date BETWEEN date('now','+3 hours') AND date('now','localtime','+1 day')`).all();
  },
  markReminderSent(ref) { q("UPDATE appointments SET reminder_sent=1 WHERE ref=?").run(ref); },

  // Reviews ---------------------------------------------------------------
  listReviews(doctorId) { return q("SELECT * FROM reviews WHERE doctor_id=? ORDER BY created_at DESC, id DESC").all(doctorId); },
  reviewByRef(ref) { return q("SELECT * FROM reviews WHERE booking_ref=?").get(ref); },
  addReview(r) {
    const info = q("INSERT INTO reviews (doctor_id,patient_name,rating,comment,booking_ref) VALUES (?,?,?,?,?)")
      .run(r.doctorId, r.patientName, r.rating, r.comment || "", r.bookingRef);
    return q("SELECT * FROM reviews WHERE id=?").get(Number(info.lastInsertRowid));
  },

  // Users / sessions / OTP --------------------------------------------------
  getUserByPhone(phone) { return q("SELECT * FROM users WHERE phone=?").get(phone); },
  getUserById(id) { return q("SELECT * FROM users WHERE id=?").get(id); },
  createUser(u) {
    const r = q("INSERT INTO users (phone,name,role,doctor_id) VALUES (?,?,?,?)")
      .run(u.phone, u.name || "", u.role || "patient", u.doctorId || null);
    return store.getUserById(Number(r.lastInsertRowid));
  },
  saveOtp(phone, codeHash, expiresAt) {
    q(`INSERT INTO otps (phone,code_hash,expires_at,attempts,created_at) VALUES (?,?,?,0,datetime('now'))
       ON CONFLICT(phone) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, created_at=datetime('now')`)
      .run(phone, codeHash, expiresAt);
  },
  getOtp(phone) { return q("SELECT * FROM otps WHERE phone=?").get(phone); },
  bumpOtpAttempts(phone) { q("UPDATE otps SET attempts=attempts+1 WHERE phone=?").run(phone); },
  deleteOtp(phone) { q("DELETE FROM otps WHERE phone=?").run(phone); },
  createSession(tokenHash, userId, expiresAt) {
    q("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(tokenHash, userId, expiresAt);
  },
  getSession(tokenHash) {
    const s = q("SELECT * FROM sessions WHERE token_hash=?").get(tokenHash);
    if (!s) return null;
    if (s.expires_at < new Date().toISOString()) { store.deleteSession(tokenHash); return null; }
    return s;
  },
  deleteSession(tokenHash) { q("DELETE FROM sessions WHERE token_hash=?").run(tokenHash); },

  addNotification(n) {
    const r = q("INSERT INTO notifications (appointment_ref,channel,recipient,message,status,kind) VALUES (?,?,?,?,?,?)")
      .run(n.ref || null, n.channel, n.recipient, n.message, n.status || "queued", n.kind || "");
    return Number(r.lastInsertRowid);
  },
  setNotificationStatus(id, status) { q("UPDATE notifications SET status=? WHERE id=?").run(status, id); },
  // Record one delivery attempt; returns the new status (sent | queued | failed).
  recordNotificationAttempt(id, success, maxAttempts = 5) {
    const row = q("SELECT attempts FROM notifications WHERE id=?").get(id);
    const attempts = (row ? row.attempts : 0) + 1;
    const status = success ? "sent" : (attempts >= maxAttempts ? "failed" : "queued");
    q("UPDATE notifications SET attempts=?, status=?, last_attempt_at=datetime('now','+3 hours') WHERE id=?").run(attempts, status, id);
    return status;
  },
  pendingNotifications(limit = 20) {
    return q(`SELECT * FROM notifications WHERE status='queued' AND attempts < 5
      AND (last_attempt_at IS NULL OR datetime(last_attempt_at) <= datetime('now','+3 hours','-1 minute'))
      ORDER BY id ASC LIMIT ?`).all(limit);
  },
  listNotifications({ status = "", ref = "", limit = 100 } = {}) {
    if (ref) return q("SELECT * FROM notifications WHERE appointment_ref=? ORDER BY id DESC LIMIT ?").all(ref, limit);
    if (status) return q("SELECT * FROM notifications WHERE status=? ORDER BY id DESC LIMIT ?").all(status, limit);
    return q("SELECT * FROM notifications ORDER BY id DESC LIMIT ?").all(limit);
  },

  stats() {
    const one = (sql) => q(sql).get().c;
    return {
      doctors: one("SELECT COUNT(*) c FROM doctors WHERE active=1"),
      appointments: one("SELECT COUNT(*) c FROM appointments"),
      upcoming: one(`SELECT COUNT(*) c FROM appointments WHERE date>=date('now','+3 hours') AND status!='cancelled'`),
      today: one(`SELECT COUNT(*) c FROM appointments WHERE date=date('now','+3 hours')`),
      cancelled: one("SELECT COUNT(*) c FROM appointments WHERE status='cancelled'"),
      completed: one("SELECT COUNT(*) c FROM appointments WHERE status='completed'"),
      pending: one("SELECT COUNT(*) c FROM appointments WHERE status='pending'"),
      reviews: one("SELECT COUNT(*) c FROM reviews"),
    };
  },
};

module.exports = store;
