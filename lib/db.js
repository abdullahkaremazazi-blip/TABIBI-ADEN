// SQLite store (Node built-in node:sqlite, Node >= 22). Single-file DB with
// WAL, foreign keys, and a partial unique index that prevents double-booking.
"use strict";
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { DOCTORS, SEED_REVIEWS, defaultServices, teleForIndex } = require("./seed");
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
  services TEXT DEFAULT '[]', insurance TEXT DEFAULT '[]', teleconsult TEXT DEFAULT '[]',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  doctor_id INTEGER NOT NULL REFERENCES doctors(id),
  patient_name TEXT NOT NULL, phone TEXT NOT NULL, notes TEXT DEFAULT '',
  date TEXT NOT NULL, slot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', price INTEGER NOT NULL DEFAULT 0,
  service_name TEXT DEFAULT '', payment_status TEXT NOT NULL DEFAULT 'unpaid', payment_method TEXT NOT NULL DEFAULT 'cash', consultation_type TEXT NOT NULL DEFAULT 'clinic',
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
CREATE TABLE IF NOT EXISTS holds (
  token_hash TEXT PRIMARY KEY, doctor_id INTEGER NOT NULL REFERENCES doctors(id),
  date TEXT NOT NULL, slot TEXT NOT NULL, phone TEXT NOT NULL, expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_holds_slot ON holds(doctor_id, date, slot);
CREATE TABLE IF NOT EXISTS waitlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT, doctor_id INTEGER NOT NULL REFERENCES doctors(id),
  patient_name TEXT NOT NULL, phone TEXT NOT NULL, date TEXT NOT NULL, slot TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'waiting', notified_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_waitlist_match ON waitlist(doctor_id, date, status);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, appointment_ref TEXT NOT NULL REFERENCES appointments(ref),
  sender_role TEXT NOT NULL, sender_phone TEXT DEFAULT '', body TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
CREATE INDEX IF NOT EXISTS idx_messages_ref ON messages(appointment_ref, id);
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, appointment_ref TEXT NOT NULL REFERENCES appointments(ref),
  patient_name TEXT DEFAULT '', file_name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  storage_key TEXT NOT NULL UNIQUE, created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
CREATE INDEX IF NOT EXISTS idx_documents_ref ON documents(appointment_ref, id);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, appointment_ref TEXT NOT NULL REFERENCES appointments(ref),
  provider TEXT NOT NULL DEFAULT 'generic', provider_ref TEXT UNIQUE, method TEXT NOT NULL DEFAULT 'wallet',
  amount INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'YER',
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
CREATE INDEX IF NOT EXISTS idx_payments_ref ON payments(appointment_ref, id);

`);

function normalizeRow(d) {
  if (!d) return d;
  const parse = (v, fb) => { try { const x = JSON.parse(v || fb); return Array.isArray(x) ? x : []; } catch { return []; } };
  return {
    ...d,
    tags: parse(d.tags, "[]"), languages: parse(d.languages, "[]"),
    workdays: parse(d.workdays, "[]"), slots: parse(d.slots, "[]"), holidays: parse(d.holidays, "[]"),
    blocked_slots: parse(d.blocked_slots, "[]"), services: parse(d.services, "[]"), insurance: parse(d.insurance, "[]"), teleconsult: parse(d.teleconsult, "[]"),
    featured: !!d.featured, active: !!d.active,
  };
}

// Lightweight forward migrations for databases created by earlier versions.
function ensureColumn(table, column, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
    console.log(`[db] migrated: ${table}.${column}`);
    return true;
  }
  return false;
}
ensureColumn("doctors", "blocked_slots", "TEXT DEFAULT '[]'");
ensureColumn("doctors", "services", "TEXT DEFAULT '[]'");
ensureColumn("doctors", "insurance", "TEXT DEFAULT '[]'");
const teleAdded = ensureColumn("doctors", "teleconsult", "TEXT DEFAULT '[]'");
ensureColumn("appointments", "consultation_type", "TEXT NOT NULL DEFAULT 'clinic'");
ensureColumn("appointments", "service_name", "TEXT DEFAULT ''");
ensureColumn("appointments", "payment_status", "TEXT NOT NULL DEFAULT 'unpaid'");
ensureColumn("appointments", "payment_method", "TEXT NOT NULL DEFAULT 'cash'");
ensureColumn("notifications", "kind", "TEXT DEFAULT ''");
ensureColumn("notifications", "attempts", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("notifications", "last_attempt_at", "TEXT");

// One-time backfill: doctors created before services existed get defaults
// derived from their fee/specialty (and demo insurance by id rotation).
// Runs only while services is empty, so later intentional edits are safe.
try {
  const need = db.prepare("SELECT id, spec, fee FROM doctors WHERE services IS NULL OR services='[]' OR services=''").all();
  if (need.length) {
    const upd = db.prepare("UPDATE doctors SET services=?, insurance=? WHERE id=?");
    for (const d of need) {
      const ins = (d.id - 1) % 3 === 0 ? ["خاص", "حكومي"] : ((d.id - 1) % 3 === 1 ? ["خاص"] : ["حكومي"]);
      upd.run(JSON.stringify(defaultServices(d.spec, d.fee)), JSON.stringify(ins), d.id);
    }
    console.log(`[db] backfilled services/insurance for ${need.length} existing doctors`);
  }
} catch (e) { console.error("[db] backfill skipped:", e.message); }
if (teleAdded) {
  const rows = db.prepare("SELECT id FROM doctors").all();
  const upd = db.prepare("UPDATE doctors SET teleconsult=? WHERE id=?");
  for (const r of rows) upd.run(JSON.stringify(teleForIndex(r.id - 1)), r.id);
  console.log(`[db] backfilled teleconsult for ${rows.length} existing doctors`);
}

// Seed once (only when doctors table is empty).
const count = db.prepare("SELECT COUNT(*) AS c FROM doctors").get().c;
if (count === 0) {
  const ins = db.prepare(`INSERT INTO doctors
    (name,spec,gender,area,clinic,address,phone,whatsapp,fee,exp,hours,rating,reviews_count,bio,qualifications,languages,tags,featured,active,workdays,slots,holidays,services,insurance,teleconsult)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.exec("BEGIN");
  try {
    for (const d of DOCTORS) {
      ins.run(d.name, d.spec, d.gender, d.area, d.clinic, d.address, d.phone, d.whatsapp, d.fee, d.exp, d.hours,
        d.rating, d.reviews, d.bio, d.qualifications, JSON.stringify(d.languages), JSON.stringify(d.tags),
        d.featured ? 1 : 0, 1, JSON.stringify(d.workdays), JSON.stringify(d.slots), JSON.stringify(d.holidays),
        JSON.stringify(d.services || []), JSON.stringify(d.insurance || []), JSON.stringify(d.teleconsult || []));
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
    const r = q(`INSERT INTO doctors (name,spec,gender,area,clinic,address,phone,whatsapp,fee,exp,hours,rating,reviews_count,bio,qualifications,languages,tags,featured,active,workdays,slots,holidays,services,insurance,teleconsult)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0,?,?,?,?,0,1,?,?,?,?,?,?)`)
      .run(d.name, d.spec, d.gender, d.area, d.clinic, d.address || "", d.phone || "", d.whatsapp || d.phone || "",
        d.fee, d.exp || 0, d.hours || "", d.bio || "", d.qualifications || "", JSON.stringify(d.languages || ["العربية"]),
        JSON.stringify(d.tags || []), JSON.stringify(d.workdays), JSON.stringify(d.slots), JSON.stringify(d.holidays || []),
        JSON.stringify(d.services || []), JSON.stringify(d.insurance || []), JSON.stringify(d.teleconsult || []));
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
    const allowed = { phone: "phone", whatsapp: "whatsapp", hours: "hours", address: "address", bio: "bio", qualifications: "qualifications", languages: "languages", teleconsult: "teleconsult" };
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
      const r = q(`INSERT INTO appointments (ref,doctor_id,patient_name,phone,notes,date,slot,status,price,service_name,payment_method,consultation_type)
        VALUES (?,?,?,?,?,?,?,'pending',?,?,?,?)`)
        .run(a.ref, a.doctorId, a.patientName, a.phone, a.notes || "", a.date, a.slot, a.price, a.serviceName || "", a.paymentMethod || "cash", a.consultationType || "clinic");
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

  rescheduleAppointment(ref, date, slot) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const own = q("SELECT doctor_id FROM appointments WHERE ref=?").get(ref);
      if (!own) throw new Error("NOT_FOUND");
      q("UPDATE appointments SET date=?, slot=? WHERE ref=?").run(date, slot, ref);
      db.exec("COMMIT");
      return store.getAppointmentByRef(ref);
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      if (String(e.message).includes("UNIQUE") || String(e.message).includes("idx_no_double_booking")) {
        const err = new Error("SLOT_TAKEN"); err.code = "SLOT_TAKEN"; throw err;
      }
      throw e;
    }
  },
  updateAppointmentPayment(ref, paymentStatus, paymentMethod) {
    const sets = [], vals = [];
    if (paymentStatus) { sets.push("payment_status=?"); vals.push(paymentStatus); }
    if (paymentMethod) { sets.push("payment_method=?"); vals.push(paymentMethod); }
    if (sets.length) q(`UPDATE appointments SET ${sets.join(",")} WHERE ref=?`).run(...vals, ref);
  },

  // Holds (15-min slot reservation while the patient completes the form) ---
  clearExpiredHolds() { return q("DELETE FROM holds WHERE expires_at <= ?").run(new Date().toISOString()).changes; },
  activeHoldFor(doctorId, date, slot) {
    return q("SELECT * FROM holds WHERE doctor_id=? AND date=? AND slot=? AND expires_at > ? LIMIT 1")
      .get(doctorId, date, slot, new Date().toISOString());
  },
  createHold(h) {
    store.clearExpiredHolds();
    q("INSERT INTO holds (token_hash,doctor_id,date,slot,phone,expires_at) VALUES (?,?,?,?,?,?)")
      .run(h.tokenHash, h.doctorId, h.date, h.slot, h.phone, h.expiresAt);
  },
  getHold(tokenHash) { return q("SELECT * FROM holds WHERE token_hash=?").get(tokenHash); },
  deleteHold(tokenHash) { q("DELETE FROM holds WHERE token_hash=?").run(tokenHash); },
  deleteHoldsFor(doctorId, date, slot, phone) {
    q("DELETE FROM holds WHERE doctor_id=? AND date=? AND slot=? AND phone=?").run(doctorId, date, slot, phone);
  },

  // Waitlist ---------------------------------------------------------------
  addWaitlistEntry(w) {
    const r = q("INSERT INTO waitlist (doctor_id,patient_name,phone,date,slot) VALUES (?,?,?,?,?)")
      .run(w.doctorId, w.patientName, w.phone, w.date, w.slot || "");
    return q("SELECT * FROM waitlist WHERE id=?").get(Number(r.lastInsertRowid));
  },
  listWaitlistByPhone(phone) { return q("SELECT * FROM waitlist WHERE phone=? ORDER BY created_at DESC").all(phone); },
  listWaitlistAll(limit = 100) { return q("SELECT * FROM waitlist ORDER BY created_at DESC LIMIT ?").all(limit); },
  matchingWaitlist(doctorId, date, slot) {
    return q("SELECT * FROM waitlist WHERE doctor_id=? AND date=? AND status='waiting' AND (slot='' OR slot=?) ORDER BY id ASC")
      .all(doctorId, date, slot);
  },
  markWaitlistNotified(id) {
    q("UPDATE waitlist SET status='notified', notified_at=datetime('now','+3 hours') WHERE id=?").run(id);
  },
  removeWaitlistEntry(id, phone) {
    return q("DELETE FROM waitlist WHERE id=? AND phone=?").run(id, phone).changes > 0;
  },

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

  bookedSlotsInRange(doctorId, from, to) {
    return q("SELECT date, slot FROM appointments WHERE doctor_id=? AND date BETWEEN ? AND ? AND status!='cancelled'").all(doctorId, from, to);
  },
  activeHoldsInRange(doctorId, from, to) {
    return q("SELECT date, slot FROM holds WHERE doctor_id=? AND date BETWEEN ? AND ? AND expires_at > ?").all(doctorId, from, to, new Date().toISOString());
  },
  addMessage(m) {
    const r = q("INSERT INTO messages (appointment_ref,sender_role,sender_phone,body) VALUES (?,?,?,?)").run(m.ref, m.senderRole, m.senderPhone || "", m.body);
    return q("SELECT * FROM messages WHERE id=?").get(Number(r.lastInsertRowid));
  },
  listMessages(ref) { return q("SELECT * FROM messages WHERE appointment_ref=? ORDER BY id ASC").all(ref); },
  addDocument(d) {
    const r = q("INSERT INTO documents (appointment_ref,patient_name,file_name,mime,size,storage_key) VALUES (?,?,?,?,?,?)")
      .run(d.ref, d.patientName || "", d.fileName, d.mime, d.size, d.storageKey);
    return q("SELECT * FROM documents WHERE id=?").get(Number(r.lastInsertRowid));
  },
  listDocuments(ref) { return q("SELECT * FROM documents WHERE appointment_ref=? ORDER BY id ASC").all(ref); },
  getDocument(id) { return q("SELECT * FROM documents WHERE id=?").get(id); },
  createPayment(p) {
    const r = q("INSERT INTO payments (appointment_ref,provider,provider_ref,method,amount,currency,status) VALUES (?,?,?,?,?,?,?)")
      .run(p.ref, p.provider || "generic", p.providerRef || null, p.method, p.amount, p.currency || "YER", p.status || "pending");
    return q("SELECT * FROM payments WHERE id=?").get(Number(r.lastInsertRowid));
  },
  getPaymentByProviderRef(pref) { return q("SELECT * FROM payments WHERE provider_ref=?").get(pref); },
  paymentsByRef(ref) { return q("SELECT * FROM payments WHERE appointment_ref=? ORDER BY id DESC").all(ref); },
  setPaymentStatus(id, status, providerRef) {
    if (providerRef) q("UPDATE payments SET status=?, provider_ref=? WHERE id=?").run(status, providerRef, id);
    else q("UPDATE payments SET status=? WHERE id=?").run(status, id);
  },
  metrics(days = 7) {
    const n = Math.min(30, Math.max(1, parseInt(days, 10) || 7));
    const daily = q(`SELECT date(created_at,'+3 hours') AS d, COUNT(*) AS c,
      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled
      FROM appointments WHERE date(created_at,'+3 hours') >= date('now','+3 hours', ?) GROUP BY d`).all(`-${n - 1} days`);
    const byDate = new Map(daily.map((r) => [r.d, r]));
    const { todayISO } = require("./util");
    const series = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = todayISO(-i);
      const r = byDate.get(d);
      series.push({ date: d, bookings: r ? r.c : 0, completed: r ? (r.completed || 0) : 0, cancelled: r ? (r.cancelled || 0) : 0 });
    }
    const topDoctors = q(`SELECT a.doctor_id AS doctorId, d.name AS name, COUNT(*) AS bookings
      FROM appointments a JOIN doctors d ON d.id=a.doctor_id GROUP BY a.doctor_id ORDER BY bookings DESC LIMIT 5`).all();
    const revenue = q("SELECT COALESCE(SUM(price),0) AS s, COUNT(*) AS c FROM appointments WHERE payment_status IN ('paid_at_clinic','paid_online')").get();
    const noShow = q("SELECT COUNT(*) c FROM appointments WHERE date < ? AND status IN ('pending','confirmed')").get(todayISO(0)).c;
    return { days: series, topDoctors, revenueCollected: revenue.s, paidCount: revenue.c, noShowCandidates: noShow };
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
      paid: one("SELECT COUNT(*) c FROM appointments WHERE payment_status IN ('paid_at_clinic','paid_online')"),
      waitlistWaiting: one("SELECT COUNT(*) c FROM waitlist WHERE status='waiting'"),
    };
  },
};

module.exports = store;
