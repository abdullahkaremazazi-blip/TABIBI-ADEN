// SQLite store (Node built-in node:sqlite, Node >= 22). Single-file DB with
// WAL, foreign keys, and a partial unique index that prevents double-booking.
"use strict";
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { DOCTORS, SEED_REVIEWS, defaultServices, teleForIndex, LABS, PHARMACIES, MEDICINE_CATALOG } = require("./seed");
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
-- Phase I3: per-slot capacity (doctors.capacity_per_slot) is enforced in code inside BEGIN IMMEDIATE transactions.
DROP INDEX IF EXISTS idx_no_double_booking;
CREATE INDEX IF NOT EXISTS idx_appt_slot_status ON appointments(doctor_id, date, slot, status);
CREATE INDEX IF NOT EXISTS idx_appt_phone ON appointments(phone);
CREATE INDEX IF NOT EXISTS idx_appt_doctor_date ON appointments(doctor_id, date);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doctor_id INTEGER NOT NULL REFERENCES doctors(id),
  patient_name TEXT NOT NULL, rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT DEFAULT '', booking_ref TEXT NOT NULL UNIQUE,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE, name TEXT DEFAULT '',
  role TEXT NOT NULL DEFAULT 'patient', doctor_id INTEGER REFERENCES doctors(id),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS clinic_staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
  phone TEXT NOT NULL UNIQUE, name TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS lab_staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lab_id INTEGER NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
  phone TEXT NOT NULL UNIQUE, name TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS pharmacy_staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  phone TEXT NOT NULL UNIQUE, name TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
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
CREATE TABLE IF NOT EXISTS labs (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL, area TEXT NOT NULL, address TEXT DEFAULT '',
  phone TEXT DEFAULT '', whatsapp TEXT DEFAULT '', hours TEXT DEFAULT '',
  slots TEXT DEFAULT '[]', tests TEXT DEFAULT '[]',
  home_collection INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  rating REAL NOT NULL DEFAULT 0, reviews_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS pharmacies (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL, area TEXT NOT NULL, address TEXT DEFAULT '',
  phone TEXT DEFAULT '', whatsapp TEXT DEFAULT '', hours TEXT DEFAULT '',
  delivery INTEGER NOT NULL DEFAULT 0, delivery_fee INTEGER NOT NULL DEFAULT 0,
  is24h INTEGER NOT NULL DEFAULT 0, services TEXT DEFAULT '[]',
  rating REAL NOT NULL DEFAULT 0, reviews_count INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS lab_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  lab_id INTEGER NOT NULL REFERENCES labs(id),
  patient_name TEXT NOT NULL, phone TEXT NOT NULL,
  date TEXT NOT NULL, slot TEXT NOT NULL,
  tests TEXT DEFAULT '[]', total INTEGER NOT NULL DEFAULT 0,
  home_collection INTEGER NOT NULL DEFAULT 0, notes TEXT DEFAULT '',
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  sample_status TEXT DEFAULT '',
  paid_at TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
-- Phase J1: per-slot capacity (labs.capacity_per_slot) enforced in code inside BEGIN IMMEDIATE.
DROP INDEX IF EXISTS idx_no_double_lab_slot;
CREATE INDEX IF NOT EXISTS idx_lab_orders_slot_status ON lab_orders(lab_id, date, slot, status);
CREATE INDEX IF NOT EXISTS idx_lab_orders_phone ON lab_orders(phone);
CREATE TABLE IF NOT EXISTS pharmacy_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id),
  patient_name TEXT NOT NULL, phone TEXT NOT NULL,
  meds TEXT NOT NULL, notes TEXT DEFAULT '',
  delivery_method TEXT NOT NULL DEFAULT 'pickup', address TEXT DEFAULT '',
  quote_price INTEGER, prescription_key TEXT DEFAULT '', prescription_name TEXT DEFAULT '', prescription_mime TEXT DEFAULT '',
  reminder_sent INTEGER NOT NULL DEFAULT 0,
  paid_at TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
CREATE INDEX IF NOT EXISTS idx_pharm_orders_phone ON pharmacy_orders(phone);
CREATE INDEX IF NOT EXISTS idx_pharm_orders_pharmacy ON pharmacy_orders(pharmacy_id, created_at DESC);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_phone TEXT DEFAULT '', actor_role TEXT DEFAULT '',
  action TEXT NOT NULL, entity_type TEXT DEFAULT '', entity_id TEXT DEFAULT '', detail TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(id DESC);
CREATE TABLE IF NOT EXISTS family_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_phone TEXT NOT NULL, name TEXT NOT NULL, relation TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
CREATE INDEX IF NOT EXISTS idx_family_owner ON family_members(owner_phone, id);
CREATE TABLE IF NOT EXISTS blocked_phones (
  phone TEXT PRIMARY KEY, reason TEXT DEFAULT '', created_by TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY, v TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message TEXT NOT NULL, audience TEXT NOT NULL DEFAULT 'all',
  recipients INTEGER NOT NULL DEFAULT 0, created_by TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS lab_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lab_order_ref TEXT NOT NULL REFERENCES lab_orders(ref),
  lab_id INTEGER NOT NULL REFERENCES labs(id),
  file_name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  storage_key TEXT NOT NULL UNIQUE, note TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
CREATE INDEX IF NOT EXISTS idx_lab_results_ref ON lab_results(lab_order_ref, id);
CREATE TABLE IF NOT EXISTS medicines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id),
  name TEXT NOT NULL, generic_name TEXT DEFAULT '', strength TEXT DEFAULT '', form TEXT DEFAULT '',
  price INTEGER NOT NULL DEFAULT 0, stock INTEGER NOT NULL DEFAULT 0,
  low_stock_threshold INTEGER NOT NULL DEFAULT 5,
  requires_prescription INTEGER NOT NULL DEFAULT 0,
  alternatives TEXT DEFAULT '[]',
  created_at TEXT DEFAULT (datetime('now','+3 hours'))
);
CREATE INDEX IF NOT EXISTS idx_medicines_pharmacy ON medicines(pharmacy_id, name);
CREATE TABLE IF NOT EXISTS lab_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lab_id INTEGER NOT NULL REFERENCES labs(id),
  patient_name TEXT NOT NULL, rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT DEFAULT '', lab_order_ref TEXT NOT NULL UNIQUE,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS pharmacy_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id),
  patient_name TEXT NOT NULL, rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT DEFAULT '', pharmacy_order_ref TEXT NOT NULL UNIQUE,
  hidden INTEGER NOT NULL DEFAULT 0,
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
    blocked_slots: parse(d.blocked_slots, "[]"), services: parse(d.services, "[]"), insurance: parse(d.insurance, "[]"), teleconsult: parse(d.teleconsult, "[]"),
    weekday_slots: (() => { try { const x = JSON.parse(d.weekday_slots || "{}"); return x && typeof x === "object" && !Array.isArray(x) ? x : {}; } catch { return {}; } })(),
    insurance_coverage: (() => { try { const x = JSON.parse(d.insurance_coverage || "{}"); return x && typeof x === "object" && !Array.isArray(x) ? x : {}; } catch { return {}; } })(),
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
ensureColumn("appointments", "insurance_type", "TEXT DEFAULT ''");
ensureColumn("appointments", "full_price", "INTEGER");
ensureColumn("notifications", "kind", "TEXT DEFAULT ''");
ensureColumn("notifications", "attempts", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("notifications", "last_attempt_at", "TEXT");
// WhatsApp-only notifications: relabel any legacy sms rows (idempotent).
const smsRelabel = db.prepare("UPDATE notifications SET channel='whatsapp' WHERE channel='sms'").run();
if (smsRelabel.changes) console.log(`[db] relabeled ${smsRelabel.changes} notification(s) sms -> whatsapp`);
ensureColumn("users", "lab_id", "INTEGER REFERENCES labs(id)");
ensureColumn("users", "pharmacy_id", "INTEGER REFERENCES pharmacies(id)");
ensureColumn("users", "lab_staff", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("users", "pharmacy_staff", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("labs", "rating", "REAL NOT NULL DEFAULT 0");
ensureColumn("labs", "reviews_count", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("pharmacies", "rating", "REAL NOT NULL DEFAULT 0");
ensureColumn("pharmacies", "reviews_count", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("lab_orders", "reminder_sent", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("pharmacy_orders", "reminder_sent", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("lab_orders", "sample_status", "TEXT DEFAULT ''");
ensureColumn("lab_orders", "paid_at", "TEXT DEFAULT ''");
ensureColumn("pharmacy_orders", "paid_at", "TEXT DEFAULT ''");
ensureColumn("medicines", "low_stock_threshold", "INTEGER NOT NULL DEFAULT 5");
ensureColumn("reviews", "hidden", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("lab_reviews", "hidden", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("pharmacy_reviews", "hidden", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("doctors", "photo", "TEXT DEFAULT ''");
ensureColumn("messages", "read_by_doctor", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("messages", "read_by_patient", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("reviews", "doctor_reply", "TEXT DEFAULT ''");
ensureColumn("reviews", "doctor_reply_at", "TEXT DEFAULT ''");
const labCapAdded = ensureColumn("labs", "capacity_per_slot", "INTEGER NOT NULL DEFAULT 1");
if (labCapAdded) {
  // Seed labs handled several patients per collection slot in practice; the new
  // column defaults existing rows to 1, so restore the seed value (owners can
  // still change it from the lab dashboard).
  db.exec("UPDATE labs SET capacity_per_slot = 5 WHERE phone IN ('770200001','770200002','770200003','770200004','770200005','770200006')");
  console.log("[db] backfilled seed labs capacity_per_slot=5");
}
ensureColumn("labs", "closed_days", "TEXT DEFAULT '[]'");
ensureColumn("labs", "holidays", "TEXT DEFAULT '[]'");
ensureColumn("lab_orders", "address", "TEXT DEFAULT ''");
ensureColumn("doctors", "capacity_per_slot", "INTEGER NOT NULL DEFAULT 1");
ensureColumn("doctors", "booking_window_days", "INTEGER NOT NULL DEFAULT 14");
ensureColumn("doctors", "weekday_slots", "TEXT DEFAULT '{}'");
ensureColumn("doctors", "insurance_coverage", "TEXT DEFAULT '{}'");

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

const SEED_ON = process.env.DISABLE_SEED !== "true";
if (!SEED_ON) console.log("[db] DISABLE_SEED=true — demo seed disabled (empty database stays empty)");
// Seed once (only when doctors table is empty).
const count = db.prepare("SELECT COUNT(*) AS c FROM doctors").get().c;
if (count === 0 && SEED_ON) {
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

// Seed labs/pharmacies once each (independent of doctors).
try {
  if (SEED_ON && db.prepare("SELECT COUNT(*) c FROM labs").get().c === 0) {
    const ins = db.prepare(`INSERT INTO labs (name,area,address,phone,whatsapp,hours,slots,tests,home_collection,active,capacity_per_slot) VALUES (?,?,?,?,?,?,?,?,?,1,5)`);
    for (const l of LABS) ins.run(l.name, l.area, l.address, l.phone, l.whatsapp, l.hours, JSON.stringify(l.slots), JSON.stringify(l.tests), l.homeCollection ? 1 : 0);
    console.log(`[db] seeded ${LABS.length} demo labs`);
  }
  if (SEED_ON && db.prepare("SELECT COUNT(*) c FROM pharmacies").get().c === 0) {
    const ins = db.prepare(`INSERT INTO pharmacies (name,area,address,phone,whatsapp,hours,delivery,delivery_fee,is24h,services,active) VALUES (?,?,?,?,?,?,?,?,?,?,1)`);
    for (const ph of PHARMACIES) ins.run(ph.name, ph.area, ph.address, ph.phone, ph.whatsapp, ph.hours, ph.delivery ? 1 : 0, ph.deliveryFee || 0, ph.is24h ? 1 : 0, JSON.stringify(ph.services || []));
    console.log(`[db] seeded ${PHARMACIES.length} demo pharmacies`);
  }
} catch (e) { console.error("[db] labs/pharmacies seed skipped:", e.message); }
try {
  if (SEED_ON && db.prepare("SELECT COUNT(*) c FROM medicines").get().c === 0) {
    const pharmRows = db.prepare("SELECT id FROM pharmacies ORDER BY id").all();
    const insMed = db.prepare(`INSERT INTO medicines (pharmacy_id,name,generic_name,strength,form,price,stock,requires_prescription,alternatives) VALUES (?,?,?,?,?,?,?,?,?)`);
    const updAlt = db.prepare("UPDATE medicines SET alternatives=? WHERE id=?");
    let seeded = 0;
    pharmRows.forEach((ph, pi) => {
      const factor = 0.95 + (pi % 4) * 0.07;
      const idsByGeneric = new Map();
      const inserted = MEDICINE_CATALOG.map((m, mi) => {
        const price = Math.max(100, Math.round((m.price * factor) / 50) * 50);
        const r = insMed.run(ph.id, m.name, m.generic, m.strength, m.form, price, m.stock, m.requiresPrescription ? 1 : 0, "[]");
        const id = Number(r.lastInsertRowid); seeded++;
        if (!idsByGeneric.has(m.generic)) idsByGeneric.set(m.generic, []);
        idsByGeneric.get(m.generic).push(id);
        return { id, generic: m.generic };
      });
      for (const row of inserted) {
        const alts = (idsByGeneric.get(row.generic) || []).filter((x) => x !== row.id);
        if (alts.length) updAlt.run(JSON.stringify(alts), row.id);
      }
    });
    console.log(`[db] seeded ${seeded} demo medicines`);
  }
} catch (e) { console.error("[db] medicines seed skipped:", e.message); }

function publicPharmacyOrder(o) {
  if (!o) return o;
  const { prescription_key, ...rest } = o;
  return { ...rest, hasPrescription: !!prescription_key };
}
function normalizeMedicine(m) {
  if (!m) return m;
  let alts = [];
  try { alts = JSON.parse(m.alternatives || "[]"); } catch { alts = []; }
  return { ...m, alternatives: Array.isArray(alts) ? alts : [], requiresPrescription: !!m.requires_prescription, requires_prescription: undefined, available: (m.stock || 0) > 0, lowStock: (m.stock || 0) <= (m.low_stock_threshold ?? 5) };
}
function normalizeLab(l) {
  if (!l) return l;
  const parse = (v) => { try { const x = JSON.parse(v || "[]"); return Array.isArray(x) ? x : []; } catch { return []; } };
  return { ...l, slots: parse(l.slots), tests: parse(l.tests), closed_days: parse(l.closed_days), holidays: parse(l.holidays), homeCollection: !!l.home_collection, home_collection: undefined, active: !!l.active };
}
function normalizePharmacy(ph) {
  if (!ph) return ph;
  const parse = (v) => { try { const x = JSON.parse(v || "[]"); return Array.isArray(x) ? x : []; } catch { return []; } };
  return { ...ph, services: parse(ph.services), delivery: !!ph.delivery, is24h: !!ph.is24h, deliveryFee: ph.delivery_fee, delivery_fee: undefined, active: !!ph.active };
}
function normalizeLabOrder(o) {
  if (!o) return o;
  try { o.tests = JSON.parse(o.tests || "[]"); } catch { o.tests = []; }
  o.homeCollection = !!o.home_collection;
  o.paid = !!o.paid_at;
  return o;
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
    const allowed = { phone: "phone", whatsapp: "whatsapp", hours: "hours", address: "address", bio: "bio", qualifications: "qualifications", languages: "languages", teleconsult: "teleconsult", fee: "fee", slots: "slots", workdays: "workdays", capacity_per_slot: "capacity_per_slot", booking_window_days: "booking_window_days", weekday_slots: "weekday_slots" };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(allowed)) {
      if (fields[k] === undefined) continue;
      sets.push(`${col}=?`);
      vals.push(Array.isArray(fields[k]) || (fields[k] && typeof fields[k] === "object") ? JSON.stringify(fields[k]) : fields[k]);
    }
    if (fields.services !== undefined) { sets.push("services=?"); vals.push(JSON.stringify(fields.services)); }
    if (fields.insurance !== undefined) { sets.push("insurance=?"); vals.push(JSON.stringify(fields.insurance)); }
    if (fields.insurance_coverage !== undefined) { sets.push("insurance_coverage=?"); vals.push(JSON.stringify(fields.insurance_coverage || {})); }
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
    // BEGIN IMMEDIATE + in-txn capacity count => no overbooking race (capacity_per_slot, default 1).
    db.exec("BEGIN IMMEDIATE");
    try {
      const capRow = q("SELECT capacity_per_slot FROM doctors WHERE id=?").get(a.doctorId);
      const cap = Math.max(1, parseInt((capRow || {}).capacity_per_slot, 10) || 1);
      const cnt = q("SELECT COUNT(*) c FROM appointments WHERE doctor_id=? AND date=? AND slot=? AND status IN ('pending','confirmed')").get(a.doctorId, a.date, a.slot).c;
      if (cnt >= cap) { const err = new Error("SLOT_TAKEN"); err.code = "SLOT_TAKEN"; throw err; }
      const r = q(`INSERT INTO appointments (ref,doctor_id,patient_name,phone,notes,date,slot,status,price,service_name,payment_method,consultation_type,insurance_type,full_price)
        VALUES (?,?,?,?,?,?,?,'pending',?,?,?,?,?,?)`)
        .run(a.ref, a.doctorId, a.patientName, a.phone, a.notes || "", a.date, a.slot, a.price, a.serviceName || "", a.paymentMethod || "cash", a.consultationType || "clinic", a.insuranceType || "", a.fullPrice ?? a.price);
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
      const own = q("SELECT doctor_id, date, slot FROM appointments WHERE ref=?").get(ref);
      if (!own) throw new Error("NOT_FOUND");
      if (!(own.date === date && own.slot === slot)) {
        const capRow = q("SELECT capacity_per_slot FROM doctors WHERE id=?").get(own.doctor_id);
        const cap = Math.max(1, parseInt((capRow || {}).capacity_per_slot, 10) || 1);
        const cnt = q("SELECT COUNT(*) c FROM appointments WHERE doctor_id=? AND date=? AND slot=? AND status IN ('pending','confirmed') AND ref!=?").get(own.doctor_id, date, slot, ref).c;
        if (cnt >= cap) { const err = new Error("SLOT_TAKEN"); err.code = "SLOT_TAKEN"; throw err; }
      }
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
  listReviews(doctorId) { return q("SELECT * FROM reviews WHERE doctor_id=? AND hidden=0 ORDER BY created_at DESC, id DESC").all(doctorId); },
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
    const r = q("INSERT INTO users (phone,name,role,doctor_id,lab_id,pharmacy_id) VALUES (?,?,?,?,?,?)")
      .run(u.phone, u.name || "", u.role || "patient", u.doctorId || null, u.labId || null, u.pharmacyId || null);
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
  listNotificationsByRecipient(phone, limit = 20) {
    return q("SELECT id, appointment_ref AS ref, channel, kind, message, datetime(created_at,'+3 hours') AS created_at FROM notifications WHERE recipient=? ORDER BY id DESC LIMIT ?").all(phone, Math.min(50, Math.max(1, parseInt(limit, 10) || 20)));
  },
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
      AND NOT ((kind='otp' OR message LIKE 'رمزك في طبيبي عدن%') AND datetime(created_at) < datetime('now','-5 minutes'))
      ORDER BY id ASC LIMIT ?`).all(limit);
  },
  listNotifications({ status = "", ref = "", kind = "", limit = 100 } = {}) {
    const where = [], vals = [];
    if (ref) { where.push("appointment_ref=?"); vals.push(ref); }
    if (status) { where.push("status=?"); vals.push(status); }
    if (kind) { where.push("kind=?"); vals.push(kind); }
    const w = where.length ? " WHERE " + where.join(" AND ") : "";
    return q(`SELECT * FROM notifications${w} ORDER BY id DESC LIMIT ?`).all(...vals, Math.min(500, Math.max(1, parseInt(limit, 10) || 100)));
  },

  bookedSlotsInRange(doctorId, from, to) {
    return q("SELECT date, slot FROM appointments WHERE doctor_id=? AND date BETWEEN ? AND ? AND status IN ('pending','confirmed')").all(doctorId, from, to);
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

  // Labs ---------------------------------------------------------------
  listLabs() { return q("SELECT * FROM labs WHERE active=1 ORDER BY name").all().map(normalizeLab); },
  getLab(id) { return normalizeLab(q("SELECT * FROM labs WHERE id=?").get(id)); },
  getLabByPhone(phone) { return normalizeLab(q("SELECT * FROM labs WHERE phone=? OR whatsapp=? LIMIT 1").get(phone, phone)); },
  insertLab(l) {
    const r = q(`INSERT INTO labs (name,area,address,phone,whatsapp,hours,slots,tests,home_collection,active,capacity_per_slot) VALUES (?,?,?,?,?,?,?,?,?,1,?)`)
      .run(l.name, l.area, l.address || "", l.phone || "", l.whatsapp || l.phone || "", l.hours || "", JSON.stringify(l.slots || []), JSON.stringify(l.tests || []), l.homeCollection ? 1 : 0, Math.min(20, Math.max(1, parseInt(l.capacityPerSlot, 10) || 1)));
    return store.getLab(Number(r.lastInsertRowid));
  },
  setLabActive(id, active) { return q("UPDATE labs SET active=? WHERE id=?").run(active ? 1 : 0, id).changes > 0; },
  updateLabProfile(id, fields) {
    const allowed = { phone: "phone", whatsapp: "whatsapp", hours: "hours", address: "address", homeCollection: "home_collection", tests: "tests", slots: "slots", capacity_per_slot: "capacity_per_slot", closed_days: "closed_days", holidays: "holidays" };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(allowed)) {
      if (fields[k] === undefined) continue;
      sets.push(`${col}=?`);
      vals.push(Array.isArray(fields[k]) ? JSON.stringify(fields[k]) : (k === "homeCollection" ? (fields[k] ? 1 : 0) : fields[k]));
    }
    if (sets.length) q(`UPDATE labs SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
    return store.getLab(id);
  },
  labSlotTaken(labId, date, slot) {
    return !!q("SELECT 1 FROM lab_orders WHERE lab_id=? AND date=? AND slot=? AND status!='cancelled' LIMIT 1").get(labId, date, slot);
  },
  createLabOrder(o) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const capRow = q("SELECT capacity_per_slot FROM labs WHERE id=?").get(o.labId);
      const cap = Math.min(20, Math.max(1, parseInt((capRow || {}).capacity_per_slot, 10) || 1));
      const cnt = q("SELECT COUNT(*) c FROM lab_orders WHERE lab_id=? AND date=? AND slot=? AND status IN ('pending','confirmed')").get(o.labId, o.date, o.slot).c;
      if (cnt >= cap) { const err = new Error("SLOT_TAKEN"); err.code = "SLOT_TAKEN"; throw err; }
      const r = q(`INSERT INTO lab_orders (ref,lab_id,patient_name,phone,date,slot,tests,total,home_collection,notes,address,status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`)
        .run(o.ref, o.labId, o.patientName, o.phone, o.date, o.slot, JSON.stringify(o.tests), o.total, o.homeCollection ? 1 : 0, o.notes || "", o.address || "");
      db.exec("COMMIT");
      return normalizeLabOrder(store.getLabOrderByRef(o.ref));
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      if (String(e.message).includes("UNIQUE") || String(e.message).includes("idx_no_double_lab_slot")) { const err = new Error("SLOT_TAKEN"); err.code = "SLOT_TAKEN"; throw err; }
      throw e;
    }
  },
  getLabOrderByRef(ref) { return q("SELECT * FROM lab_orders WHERE ref=?").get(ref); },
  listLabOrdersByPhone(phone) { return q("SELECT * FROM lab_orders WHERE phone=? ORDER BY date DESC, created_at DESC").all(phone).map(normalizeLabOrder); },
  listLabOrdersByLab(labId) {
    const rows = labId ? q("SELECT * FROM lab_orders WHERE lab_id=? ORDER BY date, slot").all(labId) : q("SELECT * FROM lab_orders ORDER BY date DESC, created_at DESC LIMIT 300").all();
    return rows.map((o) => { const lab = store.getLab(o.lab_id); return { ...normalizeLabOrder(o), labName: lab ? lab.name : "" }; });
  },
  setLabOrderStatus(ref, status) { return q("UPDATE lab_orders SET status=? WHERE ref=?").run(status, ref).changes > 0; },

  // Pharmacies -----------------------------------------------------------
  listPharmacies() { return q("SELECT * FROM pharmacies WHERE active=1 ORDER BY name").all().map(normalizePharmacy); },
  getPharmacy(id) { return normalizePharmacy(q("SELECT * FROM pharmacies WHERE id=?").get(id)); },
  getPharmacyByPhone(phone) { return normalizePharmacy(q("SELECT * FROM pharmacies WHERE phone=? OR whatsapp=? LIMIT 1").get(phone, phone)); },
  insertPharmacy(ph) {
    const r = q(`INSERT INTO pharmacies (name,area,address,phone,whatsapp,hours,delivery,delivery_fee,is24h,services,active) VALUES (?,?,?,?,?,?,?,?,?,?,1)`)
      .run(ph.name, ph.area, ph.address || "", ph.phone || "", ph.whatsapp || ph.phone || "", ph.hours || "", ph.delivery ? 1 : 0, ph.deliveryFee || 0, ph.is24h ? 1 : 0, JSON.stringify(ph.services || []));
    return store.getPharmacy(Number(r.lastInsertRowid));
  },
  setPharmacyActive(id, active) { return q("UPDATE pharmacies SET active=? WHERE id=?").run(active ? 1 : 0, id).changes > 0; },
  updatePharmacyProfile(id, fields) {
    const allowed = { phone: "phone", whatsapp: "whatsapp", hours: "hours", address: "address" };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(allowed)) { if (fields[k] === undefined) continue; sets.push(`${col}=?`); vals.push(fields[k]); }
    if (fields.delivery !== undefined) { sets.push("delivery=?"); vals.push(fields.delivery ? 1 : 0); }
    if (fields.deliveryFee !== undefined) { sets.push("delivery_fee=?"); vals.push(fields.deliveryFee); }
    if (fields.services !== undefined) { sets.push("services=?"); vals.push(JSON.stringify(fields.services)); }
    if (sets.length) q(`UPDATE pharmacies SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
    return store.getPharmacy(id);
  },
  createPharmacyOrder(o) {
    const r = q(`INSERT INTO pharmacy_orders (ref,pharmacy_id,patient_name,phone,meds,notes,delivery_method,address,prescription_key,prescription_name,prescription_mime,status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending')`)
      .run(o.ref, o.pharmacyId, o.patientName, o.phone, o.meds, o.notes || "", o.deliveryMethod || "pickup", o.address || "", o.prescriptionKey || "", o.prescriptionName || "", o.prescriptionMime || "");
    return store.getPharmacyOrderByRef(o.ref);
  },
  getPharmacyOrderByRef(ref) { return q("SELECT * FROM pharmacy_orders WHERE ref=?").get(ref); },
  listPharmacyOrdersByPhone(phone) { return q("SELECT * FROM pharmacy_orders WHERE phone=? ORDER BY created_at DESC").all(phone).map(publicPharmacyOrder); },
  pharmacyOrdersFiltered({ pharmacyId, scope = "today", search = "", status = "", limit = 100, offset = 0 }) {
    const where = ["pharmacy_id=?"], vals = [pharmacyId];
    const today = todayISO(0);
    if (scope === "today") { where.push("date(created_at)=?"); vals.push(today); }
    else if (scope === "active") { where.push("status IN ('pending','confirmed','preparing')"); }
    else { where.push("(status IN ('delivered','cancelled') OR date(created_at)<?)"); vals.push(today); }
    if (status) { where.push("status=?"); vals.push(status); }
    if (search) { where.push("(ref LIKE ? OR patient_name LIKE ? OR phone LIKE ?)"); const l = "%" + search + "%"; vals.push(l, l, l); }
    const w = " WHERE " + where.join(" AND ");
    const order = scope === "history" ? "created_at DESC" : "created_at ASC";
    const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
    const off = Math.max(0, parseInt(offset, 10) || 0);
    const total = q(`SELECT COUNT(*) c FROM pharmacy_orders${w}`).get(...vals).c;
    const rows = q(`SELECT * FROM pharmacy_orders${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...vals, lim, off);
    return { rows, total };
  },
  pharmacySummary(pharmacyId) {
    const today = todayISO(0);
    const one = (sql, ...v) => q(sql).get(...v).c;
    return {
      pending: one("SELECT COUNT(*) c FROM pharmacy_orders WHERE pharmacy_id=? AND status='pending'", pharmacyId),
      preparing: one("SELECT COUNT(*) c FROM pharmacy_orders WHERE pharmacy_id=? AND status='preparing'", pharmacyId),
      todayOrders: one("SELECT COUNT(*) c FROM pharmacy_orders WHERE pharmacy_id=? AND date(created_at)=? AND status!='cancelled'", pharmacyId, today),
      todayDelivery: one("SELECT COUNT(*) c FROM pharmacy_orders WHERE pharmacy_id=? AND date(created_at)=? AND delivery_method='delivery' AND status!='cancelled'", pharmacyId, today),
      lowStock: one("SELECT COUNT(*) c FROM medicines WHERE pharmacy_id=? AND stock<=low_stock_threshold", pharmacyId),
      unpaidDelivered: one("SELECT COUNT(*) c FROM pharmacy_orders WHERE pharmacy_id=? AND status='delivered' AND (paid_at IS NULL OR paid_at='')", pharmacyId),
      unpaidAmount: one("SELECT COALESCE(SUM(quote_price),0) c FROM pharmacy_orders WHERE pharmacy_id=? AND status='delivered' AND (paid_at IS NULL OR paid_at='')", pharmacyId),
    };
  },
  markPharmacyPaid(ref, paid) {
    return q("UPDATE pharmacy_orders SET paid_at=CASE WHEN ?=1 THEN datetime('now','+3 hours') ELSE '' END WHERE ref=?").run(paid ? 1 : 0, ref).changes > 0;
  },
  pharmacyFinance(pharmacyId, from, to) {
    const rows = q("SELECT * FROM pharmacy_orders WHERE pharmacy_id=? AND date(created_at)>=? AND date(created_at)<=? ORDER BY created_at DESC LIMIT 500").all(pharmacyId, from, to);
    let billed = 0, collected = 0, deliveredCount = 0, paidCount = 0;
    const byStatus = {};
    for (const o of rows) {
      byStatus[o.status] = (byStatus[o.status] || 0) + 1;
      if (o.status === "delivered") {
        deliveredCount++;
        const amt = o.quote_price || 0;
        billed += amt;
        if (o.paid_at) { paidCount++; collected += amt; }
      }
    }
    return { from, to, billed, collected, outstanding: billed - collected, deliveredCount, paidCount, byStatus, orders: rows };
  },
  pharmacyPatientOrders(pharmacyId, phone) {
    const rows = q("SELECT * FROM pharmacy_orders WHERE pharmacy_id=? AND phone=? ORDER BY created_at DESC LIMIT 100").all(pharmacyId, phone);
    let billed = 0, collected = 0, deliveredCount = 0;
    for (const o of rows) {
      if (o.status === "delivered") { deliveredCount++; const amt = o.quote_price || 0; billed += amt; if (o.paid_at) collected += amt; }
    }
    return { orders: rows, totals: { orders: rows.length, delivered: deliveredCount, billed, collected, outstanding: billed - collected } };
  },
  expireStalePendingPharmacies(hours = 24) {
    return q("SELECT * FROM pharmacy_orders WHERE status='pending' AND datetime(created_at) <= datetime('now','+3 hours', ?) ORDER BY created_at ASC LIMIT 100").all(`-${Math.max(1, parseInt(hours, 10) || 24)} hours`);
  },
  listPharmacyOrdersByPharmacy(pharmacyId) {
    const rows = pharmacyId ? q("SELECT * FROM pharmacy_orders WHERE pharmacy_id=? ORDER BY created_at DESC").all(pharmacyId) : q("SELECT * FROM pharmacy_orders ORDER BY created_at DESC LIMIT 300").all();
    return rows.map((o) => { const ph = store.getPharmacy(o.pharmacy_id); return { ...publicPharmacyOrder(o), pharmacyName: ph ? ph.name : "" }; });
  },
  setPharmacyOrderStatus(ref, status, quotePrice) {
    if (quotePrice !== undefined && quotePrice !== null) return q("UPDATE pharmacy_orders SET status=?, quote_price=? WHERE ref=?").run(status, quotePrice, ref).changes > 0;
    return q("UPDATE pharmacy_orders SET status=? WHERE ref=?").run(status, ref).changes > 0;
  },

  // Phase E: lab results ---------------------------------------------------
  addLabResult(r) {
    const x = q("INSERT INTO lab_results (lab_order_ref,lab_id,file_name,mime,size,storage_key,note) VALUES (?,?,?,?,?,?,?)")
      .run(r.ref, r.labId, r.fileName, r.mime, r.size, r.storageKey, r.note || "");
    return q("SELECT * FROM lab_results WHERE id=?").get(Number(x.lastInsertRowid));
  },
  listLabResults(ref) { return q("SELECT id,lab_order_ref,lab_id,file_name,mime,size,note,created_at FROM lab_results WHERE lab_order_ref=? ORDER BY id ASC").all(ref); },
  getLabResult(id) { return q("SELECT * FROM lab_results WHERE id=?").get(id); },

  // Phase E: pharmacy medicine inventory ----------------------------------
  listMedicinesForPharmacy(pharmacyId, includeAll = false) {
    const rows = includeAll
      ? q("SELECT * FROM medicines WHERE pharmacy_id=? ORDER BY name").all(pharmacyId)
      : q("SELECT * FROM medicines WHERE pharmacy_id=? AND stock>0 ORDER BY name").all(pharmacyId);
    return rows.map(normalizeMedicine);
  },
  getMedicine(id) { return normalizeMedicine(q("SELECT * FROM medicines WHERE id=?").get(id)); },
  searchMedicines(term, pharmacyId = null) {
    const like = "%" + term + "%";
    const rows = pharmacyId
      ? q("SELECT * FROM medicines WHERE pharmacy_id=? AND stock>0 AND (name LIKE ? OR generic_name LIKE ?) ORDER BY name LIMIT 50").all(pharmacyId, like, like)
      : q("SELECT * FROM medicines WHERE stock>0 AND (name LIKE ? OR generic_name LIKE ?) ORDER BY name LIMIT 50").all(like, like);
    return rows.map(normalizeMedicine);
  },
  insertMedicine(m) {
    const r = q(`INSERT INTO medicines (pharmacy_id,name,generic_name,strength,form,price,stock,low_stock_threshold,requires_prescription,alternatives)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(m.pharmacyId, m.name, m.genericName || "", m.strength || "", m.form || "", m.price, m.stock, m.lowStockThreshold ?? 5, m.requiresPrescription ? 1 : 0, JSON.stringify(m.alternatives || []));
    return store.getMedicine(Number(r.lastInsertRowid));
  },
  updateMedicine(id, fields) {
    const allowed = { name: "name", genericName: "generic_name", strength: "strength", form: "form", price: "price", stock: "stock", lowStockThreshold: "low_stock_threshold" };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(allowed)) { if (fields[k] === undefined) continue; sets.push(`${col}=?`); vals.push(fields[k]); }
    if (fields.requiresPrescription !== undefined) { sets.push("requires_prescription=?"); vals.push(fields.requiresPrescription ? 1 : 0); }
    if (fields.alternatives !== undefined) { sets.push("alternatives=?"); vals.push(JSON.stringify(fields.alternatives)); }
    if (sets.length) q(`UPDATE medicines SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
    return store.getMedicine(id);
  },
  deleteMedicine(id) { return q("DELETE FROM medicines WHERE id=?").run(id).changes > 0; },
  findMedicineIdByName(pharmacyId, name) {
    const row = q("SELECT id FROM medicines WHERE pharmacy_id=? AND name=? LIMIT 1").get(pharmacyId, name);
    return row ? row.id : null;
  },

  // Phase E: lab + pharmacy reviews ---------------------------------------
  addLabReview(r) {
    const x = q("INSERT INTO lab_reviews (lab_id,patient_name,rating,comment,lab_order_ref) VALUES (?,?,?,?,?)")
      .run(r.labId, r.patientName, r.rating, r.comment || "", r.orderRef);
    store.recomputeLabRating(r.labId);
    return q("SELECT * FROM lab_reviews WHERE id=?").get(Number(x.lastInsertRowid));
  },
  listLabReviews(labId) { return q("SELECT * FROM lab_reviews WHERE lab_id=? AND hidden=0 ORDER BY id DESC").all(labId); },
  recomputeLabRating(labId) {
    const row = q("SELECT COUNT(*) c, COALESCE(AVG(rating),0) a FROM lab_reviews WHERE lab_id=? AND hidden=0").get(labId);
    q("UPDATE labs SET rating=?, reviews_count=? WHERE id=?").run(Math.round(row.a * 10) / 10, row.c, labId);
  },
  addPharmacyReview(r) {
    const x = q("INSERT INTO pharmacy_reviews (pharmacy_id,patient_name,rating,comment,pharmacy_order_ref) VALUES (?,?,?,?,?)")
      .run(r.pharmacyId, r.patientName, r.rating, r.comment || "", r.orderRef);
    store.recomputePharmacyRating(r.pharmacyId);
    return q("SELECT * FROM pharmacy_reviews WHERE id=?").get(Number(x.lastInsertRowid));
  },
  listPharmacyReviews(pharmacyId) { return q("SELECT * FROM pharmacy_reviews WHERE pharmacy_id=? AND hidden=0 ORDER BY id DESC").all(pharmacyId); },
  recomputePharmacyRating(pharmacyId) {
    const row = q("SELECT COUNT(*) c, COALESCE(AVG(rating),0) a FROM pharmacy_reviews WHERE pharmacy_id=? AND hidden=0").get(pharmacyId);
    q("UPDATE pharmacies SET rating=?, reviews_count=? WHERE id=?").run(Math.round(row.a * 10) / 10, row.c, pharmacyId);
  },

  // Phase E: reminders for lab orders + stale pharmacy orders -------------
  dueLabReminders() {
    return q(`SELECT * FROM lab_orders WHERE reminder_sent=0 AND status IN ('pending','confirmed')
      AND date BETWEEN date('now','+3 hours') AND date('now','localtime','+1 day')`).all();
  },
  markLabReminderSent(ref) { q("UPDATE lab_orders SET reminder_sent=1 WHERE ref=?").run(ref); },
  stalePharmacyReminders() {
    return q(`SELECT * FROM pharmacy_orders WHERE reminder_sent=0 AND status='pending'
      AND created_at <= datetime('now','+3 hours','-2 hours')`).all();
  },
  markPharmacyReminderSent(ref) { q("UPDATE pharmacy_orders SET reminder_sent=1 WHERE ref=?").run(ref); },

  // Phase E: finance report (gross collected per facility; commission applied by caller) --
  finance(from = "", to = "") {
    const range = (col) => (from && to ? ` AND date(${col},'+3 hours') BETWEEN ? AND ?` : "");
    const args = from && to ? [from, to] : [];
    const doctors = q(`SELECT d.id AS id, d.name AS name, COUNT(*) AS orders, COALESCE(SUM(a.price),0) AS gross
      FROM appointments a JOIN doctors d ON d.id=a.doctor_id
      WHERE a.payment_status IN ('paid_at_clinic','paid_online')${range("a.created_at")} GROUP BY d.id ORDER BY gross DESC`).all(...args);
    const labs = q(`SELECT l.id AS id, l.name AS name, COUNT(*) AS orders, COALESCE(SUM(o.total),0) AS gross
      FROM lab_orders o JOIN labs l ON l.id=o.lab_id
      WHERE o.status='completed'${range("o.created_at")} GROUP BY l.id ORDER BY gross DESC`).all(...args);
    const pharmacies = q(`SELECT p.id AS id, p.name AS name, COUNT(*) AS orders, COALESCE(SUM(o.quote_price),0) AS gross
      FROM pharmacy_orders o JOIN pharmacies p ON p.id=o.pharmacy_id
      WHERE o.status='delivered'${range("o.created_at")} GROUP BY p.id ORDER BY gross DESC`).all(...args);
    return {
      doctors: doctors.map((r) => ({ type: "doctor", ...r })),
      labs: labs.map((r) => ({ type: "lab", ...r })),
      pharmacies: pharmacies.map((r) => ({ type: "pharmacy", ...r })),
    };
  },

  // Phase F: lab sample tracking -------------------------------------------
  setLabSampleStatus(ref, sampleStatus) { return q("UPDATE lab_orders SET sample_status=? WHERE ref=?").run(sampleStatus, ref).changes > 0; },

  // Phase F: admin audit log -------------------------------------------------
  addAudit(a) {
    const r = q("INSERT INTO audit_log (actor_phone,actor_role,action,entity_type,entity_id,detail) VALUES (?,?,?,?,?,?)")
      .run(a.actorPhone || "", a.actorRole || "", a.action, a.entityType || "", String(a.entityId || ""), a.detail || "");
    return q("SELECT * FROM audit_log WHERE id=?").get(Number(r.lastInsertRowid));
  },
  listAudit(limit = 100) { return q("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(Math.min(500, Math.max(1, parseInt(limit, 10) || 100))); },

  // Phase F: family members ---------------------------------------------------
  addFamilyMember(phone, name, relation) {
    const r = q("INSERT INTO family_members (owner_phone,name,relation) VALUES (?,?,?)").run(phone, name, relation || "");
    return q("SELECT * FROM family_members WHERE id=?").get(Number(r.lastInsertRowid));
  },
  listFamilyMembers(phone) { return q("SELECT * FROM family_members WHERE owner_phone=? ORDER BY name").all(phone); },
  deleteFamilyMember(id, phone) { return q("DELETE FROM family_members WHERE id=? AND owner_phone=?").run(id, phone).changes > 0; },
  // Phase G: professional admin ------------------------------------------------
  listAllDoctors() { return q("SELECT * FROM doctors ORDER BY active DESC, rating DESC, name").all().map(normalizeRow); },
  listAllLabs() { return q("SELECT * FROM labs ORDER BY active DESC, name").all().map(normalizeLab); },
  listAllPharmacies() { return q("SELECT * FROM pharmacies ORDER BY active DESC, name").all().map(normalizePharmacy); },

  updateDoctorAdmin(id, f) {
    const allowed = { name: "name", spec: "spec", gender: "gender", area: "area", clinic: "clinic", address: "address", phone: "phone", whatsapp: "whatsapp", fee: "fee", exp: "exp", hours: "hours", bio: "bio", qualifications: "qualifications", workdays: "workdays", slots: "slots", tags: "tags", services: "services", insurance: "insurance", teleconsult: "teleconsult", languages: "languages", capacity_per_slot: "capacity_per_slot", booking_window_days: "booking_window_days", weekday_slots: "weekday_slots", insurance_coverage: "insurance_coverage" };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(allowed)) {
      if (f[k] === undefined) continue;
      sets.push(`${col}=?`); vals.push(Array.isArray(f[k]) || (f[k] && typeof f[k] === "object") ? JSON.stringify(f[k]) : f[k]);
    }
    if (sets.length) q(`UPDATE doctors SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
    return store.getDoctor(id);
  },
  updateLabAdmin(id, f) {
    const allowed = { name: "name", area: "area", address: "address", phone: "phone", whatsapp: "whatsapp", hours: "hours", slots: "slots", tests: "tests", home_collection: "home_collection" };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(allowed)) {
      if (f[k] === undefined) continue;
      sets.push(`${col}=?`); vals.push(Array.isArray(f[k]) ? JSON.stringify(f[k]) : f[k]);
    }
    if (sets.length) q(`UPDATE labs SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
    return store.getLab(id);
  },
  updatePharmacyAdmin(id, f) {
    const allowed = { name: "name", area: "area", address: "address", phone: "phone", whatsapp: "whatsapp", hours: "hours", delivery: "delivery", delivery_fee: "delivery_fee", is24h: "is24h", services: "services" };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(allowed)) {
      if (f[k] === undefined) continue;
      sets.push(`${col}=?`); vals.push(Array.isArray(f[k]) ? JSON.stringify(f[k]) : f[k]);
    }
    if (sets.length) q(`UPDATE pharmacies SET ${sets.join(",")} WHERE id=?`).run(...vals, id);
    return store.getPharmacy(id);
  },

  _adminWhere({ search = "", status = "", from = "", to = "", extraCol = "", extraVal = null, dateCol = "date" }) {
    const where = [], vals = [];
    if (status) { where.push("status=?"); vals.push(status); }
    if (extraCol && extraVal) { where.push(`${extraCol}=?`); vals.push(extraVal); }
    if (from) { where.push(`${dateCol}>=?`); vals.push(from); }
    if (to) { where.push(`${dateCol}<=?`); vals.push(to); }
    if (search) { where.push("(ref LIKE ? OR patient_name LIKE ? OR phone LIKE ?)"); const l = "%" + search + "%"; vals.push(l, l, l); }
    return { w: where.length ? " WHERE " + where.join(" AND ") : "", vals };
  },
  adminAppointments(opts = {}) {
    const { w, vals } = store._adminWhere({ ...opts, extraCol: "doctor_id", extraVal: opts.doctorId || null });
    const limit = Math.min(100, Math.max(1, parseInt(opts.limit, 10) || 25));
    const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
    const total = q(`SELECT COUNT(*) c FROM appointments${w}`).get(...vals).c;
    const rows = q(`SELECT * FROM appointments${w} ORDER BY date DESC, created_at DESC LIMIT ? OFFSET ?`).all(...vals, limit, offset);
    return { rows, total };
  },
  adminLabOrders(opts = {}) {
    const { w, vals } = store._adminWhere({ ...opts, extraCol: "lab_id", extraVal: opts.labId || null });
    const limit = Math.min(100, Math.max(1, parseInt(opts.limit, 10) || 25));
    const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
    const total = q(`SELECT COUNT(*) c FROM lab_orders${w}`).get(...vals).c;
    const rows = q(`SELECT * FROM lab_orders${w} ORDER BY date DESC, created_at DESC LIMIT ? OFFSET ?`).all(...vals, limit, offset);
    return { rows: rows.map(normalizeLabOrder), total };
  },
  adminPharmacyOrders(opts = {}) {
    const { w, vals } = store._adminWhere({ ...opts, extraCol: "pharmacy_id", extraVal: opts.pharmacyId || null, dateCol: "created_at" });
    const limit = Math.min(100, Math.max(1, parseInt(opts.limit, 10) || 25));
    const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
    const total = q(`SELECT COUNT(*) c FROM pharmacy_orders${w}`).get(...vals).c;
    const rows = q(`SELECT * FROM pharmacy_orders${w} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...vals, limit, offset);
    return { rows, total };
  },

  opsQueues() {
    const pendingAppts = q(`SELECT a.ref, a.patient_name, a.phone, a.date, a.slot, a.created_at, d.name AS doctor_name
      FROM appointments a LEFT JOIN doctors d ON d.id=a.doctor_id
      WHERE a.status='pending' AND datetime(a.created_at) <= datetime('now','-2 hours')
      ORDER BY a.created_at ASC LIMIT 20`).all();
    const labStale = q(`SELECT o.ref, o.patient_name, o.phone, o.date, o.slot, o.status, o.sample_status, o.created_at, l.name AS lab_name
      FROM lab_orders o LEFT JOIN labs l ON l.id=o.lab_id
      WHERE o.status IN ('pending','confirmed') AND datetime(o.created_at) <= datetime('now','-24 hours')
      ORDER BY o.created_at ASC LIMIT 20`).all();
    const pharmStale = q(`SELECT o.ref, o.patient_name, o.phone, o.delivery_method, o.created_at, ph.name AS pharmacy_name
      FROM pharmacy_orders o LEFT JOIN pharmacies ph ON ph.id=o.pharmacy_id
      WHERE o.status='pending' AND datetime(o.created_at) <= datetime('now','-2 hours')
      ORDER BY o.created_at ASC LIMIT 20`).all();
    const notif = q("SELECT status, COUNT(*) c FROM notifications GROUP BY status").all();
    const notifBy = { queued: 0, sent: 0, failed: 0 };
    for (const r of notif) notifBy[r.status] = r.c;
    return { pendingAppts, labStale, pharmStale, notifications: notifBy };
  },

  listAuditFiltered(opts = {}) {
    const where = [], vals = [];
    if (opts.actor) { where.push("actor_phone=?"); vals.push(opts.actor); }
    if (opts.entity) { where.push("entity_type=?"); vals.push(opts.entity); }
    if (opts.search) { where.push("(action LIKE ? OR detail LIKE ? OR entity_id LIKE ? OR actor_phone LIKE ?)"); const l = "%" + opts.search + "%"; vals.push(l, l, l, l); }
    const w = where.length ? " WHERE " + where.join(" AND ") : "";
    const limit = Math.min(200, Math.max(1, parseInt(opts.limit, 10) || 50));
    const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
    const total = q(`SELECT COUNT(*) c FROM audit_log${w}`).get(...vals).c;
    const rows = q(`SELECT * FROM audit_log${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...vals, limit, offset);
    return { rows, total };
  },

  getNotification(id) { return q("SELECT * FROM notifications WHERE id=?").get(id); },
  resetNotification(id) { q("UPDATE notifications SET status='queued', attempts=0 WHERE id=?").run(id); return store.getNotification(id); },

  recomputeDoctorRating(doctorId) {
    const row = q("SELECT COUNT(*) c, COALESCE(AVG(rating),0) a FROM reviews WHERE doctor_id=? AND hidden=0").get(doctorId);
    q("UPDATE doctors SET rating=?, reviews_count=? WHERE id=?").run(Math.round(row.a * 10) / 10, row.c, doctorId);
  },
  adminDoctorReviews() { return q("SELECT r.*, d.name AS target_name FROM reviews r LEFT JOIN doctors d ON d.id=r.doctor_id ORDER BY r.id DESC LIMIT 500").all(); },
  adminLabReviewsList() { return q("SELECT r.*, l.name AS target_name FROM lab_reviews r LEFT JOIN labs l ON l.id=r.lab_id ORDER BY r.id DESC LIMIT 500").all(); },
  adminPharmacyReviewsList() { return q("SELECT r.*, p.name AS target_name FROM pharmacy_reviews r LEFT JOIN pharmacies p ON p.id=r.pharmacy_id ORDER BY r.id DESC LIMIT 500").all(); },
  setReviewHidden(kind, id, hidden) {
    const map = { doctor: ["reviews", "doctor_id"], lab: ["lab_reviews", "lab_id"], pharmacy: ["pharmacy_reviews", "pharmacy_id"] };
    const tbl = map[kind];
    if (!tbl) return null;
    const row = q(`SELECT * FROM ${tbl[0]} WHERE id=?`).get(id);
    if (!row) return null;
    q(`UPDATE ${tbl[0]} SET hidden=? WHERE id=?`).run(hidden ? 1 : 0, id);
    const fk = row[tbl[1]];
    if (kind === "doctor") store.recomputeDoctorRating(fk);
    else if (kind === "lab") store.recomputeLabRating(fk);
    else store.recomputePharmacyRating(fk);
    return { ...row, hidden: hidden ? 1 : 0 };
  },

  blockPhone(phone, reason, by) {
    q("INSERT INTO blocked_phones (phone,reason,created_by) VALUES (?,?,?) ON CONFLICT(phone) DO UPDATE SET reason=excluded.reason, created_by=excluded.created_by").run(phone, reason || "", by || "");
    return q("SELECT * FROM blocked_phones WHERE phone=?").get(phone);
  },
  unblockPhone(phone) { return q("DELETE FROM blocked_phones WHERE phone=?").run(phone).changes > 0; },
  isPhoneBlocked(phone) { return !!q("SELECT 1 FROM blocked_phones WHERE phone=?").get(phone || ""); },
  listBlockedPhones(search = "") {
    return search
      ? q("SELECT * FROM blocked_phones WHERE phone LIKE ? ORDER BY created_at DESC LIMIT 200").all("%" + search + "%")
      : q("SELECT * FROM blocked_phones ORDER BY created_at DESC LIMIT 200").all();
  },

  getSetting(k, def = "") { const r = q("SELECT v FROM settings WHERE k=?").get(k); return r ? r.v : def; },
  setSetting(k, v) { q("INSERT INTO settings (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v)); },

  // Phase H (G3): broadcast announcements --------------------------------------
  broadcastAudience(kind = "all") {
    const recent = kind === "recent";
    const since = "datetime('now','-30 days')";
    const rows = recent
      ? q(`SELECT phone FROM appointments WHERE created_at >= ${since}
           UNION SELECT phone FROM lab_orders WHERE created_at >= ${since}
           UNION SELECT phone FROM pharmacy_orders WHERE created_at >= ${since}`).all()
      : q(`SELECT phone FROM appointments
           UNION SELECT phone FROM lab_orders
           UNION SELECT phone FROM pharmacy_orders`).all();
    const blocked = new Set(q("SELECT phone FROM blocked_phones").all().map((r) => r.phone));
    return [...new Set(rows.map((r) => r.phone).filter(Boolean))].filter((ph) => !blocked.has(ph));
  },
  createBroadcast(b) {
    const r = q("INSERT INTO broadcasts (message,audience,recipients,created_by) VALUES (?,?,?,?)")
      .run(b.message, b.audience || "all", b.count || 0, b.by || "");
    return q("SELECT * FROM broadcasts WHERE id=?").get(Number(r.lastInsertRowid));
  },
  listBroadcasts(limit = 50) { return q("SELECT * FROM broadcasts ORDER BY id DESC LIMIT ?").all(Math.min(200, Math.max(1, parseInt(limit, 10) || 50))); },

  // Phase I: clinic dashboard --------------------------------------------------
  doctorAppointments({ doctorId, scope = "upcoming", search = "", status = "", limit = 100, offset = 0 }) {
    const where = ["doctor_id=?"], vals = [doctorId];
    const today = todayISO(0);
    if (scope === "today") { where.push("date=?"); vals.push(today); }
    else if (scope === "history") { where.push("date<?"); vals.push(today); }
    else { where.push("date>=?"); vals.push(today); if (!status) where.push("status!='cancelled'"); }
    if (status) { where.push("status=?"); vals.push(status); }
    if (search) { where.push("(ref LIKE ? OR patient_name LIKE ? OR phone LIKE ?)"); const l = "%" + search + "%"; vals.push(l, l, l); }
    const w = " WHERE " + where.join(" AND ");
    const order = scope === "history" ? "date DESC, slot DESC" : "date ASC, slot ASC";
    const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
    const off = Math.max(0, parseInt(offset, 10) || 0);
    const total = q(`SELECT COUNT(*) c FROM appointments${w}`).get(...vals).c;
    const rows = q(`SELECT * FROM appointments${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...vals, lim, off);
    return { rows, total };
  },
  doctorSummary(doctorId) {
    const today = todayISO(0);
    const one = (sql, ...v) => q(sql).get(...v).c;
    const rev = (from) => q("SELECT COALESCE(SUM(price),0) s FROM appointments WHERE doctor_id=? AND payment_status IN ('paid_at_clinic','paid_online') AND date>=?").get(doctorId, from).s;
    return {
      pending: one("SELECT COUNT(*) c FROM appointments WHERE doctor_id=? AND status='pending'", doctorId),
      todayTotal: one("SELECT COUNT(*) c FROM appointments WHERE doctor_id=? AND date=?", doctorId, today),
      todayPending: one("SELECT COUNT(*) c FROM appointments WHERE doctor_id=? AND date=? AND status='pending'", doctorId, today),
      upcoming: one("SELECT COUNT(*) c FROM appointments WHERE doctor_id=? AND date>=? AND status IN ('pending','confirmed')", doctorId, today),
      unreadMessages: one("SELECT COUNT(*) c FROM messages m JOIN appointments a ON a.ref=m.appointment_ref WHERE a.doctor_id=? AND m.sender_role='patient' AND m.read_by_doctor=0", doctorId),
      waitlistWaiting: one("SELECT COUNT(*) c FROM waitlist WHERE doctor_id=? AND status='waiting'", doctorId),
      revenueToday: rev(today),
      revenueWeek: rev(todayISO(-6)),
      revenueMonth: rev(todayISO(-29)),
    };
  },
  doctorFinance(doctorId, from = "", to = "") {
    const where = ["doctor_id=?"], vals = [doctorId];
    if (from) { where.push("date>=?"); vals.push(from); }
    if (to) { where.push("date<=?"); vals.push(to); }
    const w = " WHERE " + where.join(" AND ");
    const byStatus = { pending: 0, confirmed: 0, completed: 0, cancelled: 0, no_show: 0 };
    for (const r of q(`SELECT status, COUNT(*) c FROM appointments${w} GROUP BY status`).all(...vals)) if (byStatus[r.status] !== undefined) byStatus[r.status] = r.c;
    const paid = q(`SELECT COUNT(*) c, COALESCE(SUM(price),0) s FROM appointments${w} AND payment_status IN ('paid_at_clinic','paid_online')`).get(...vals);
    const total = q(`SELECT COUNT(*) c FROM appointments${w}`).get(...vals).c;
    return { gross: paid.s, paidCount: paid.c, byStatus, total };
  },
  listWaitlistByDoctor(doctorId) {
    return q("SELECT * FROM waitlist WHERE doctor_id=? AND status='waiting' ORDER BY created_at ASC").all(doctorId);
  },
  searchDoctorPatients(doctorId, search = "") {
    const l = "%" + search + "%";
    return q(`SELECT phone, patient_name, COUNT(*) visits, MAX(date) last_date, MAX(created_at) last_at
      FROM appointments WHERE doctor_id=? AND status!='cancelled' AND (?='' OR phone LIKE ? OR patient_name LIKE ?)
      GROUP BY phone ORDER BY last_at DESC LIMIT 50`).all(doctorId, search, l, l);
  },
  setDoctorPhoto(id, photoPath) {
    q("UPDATE doctors SET photo=? WHERE id=?").run(photoPath || "", id);
    return store.getDoctor(id);
  },
  markMessagesReadByDoctor(ref) { q("UPDATE messages SET read_by_doctor=1 WHERE appointment_ref=? AND sender_role='patient'").run(ref); },
  markMessagesReadByPatient(ref) { q("UPDATE messages SET read_by_patient=1 WHERE appointment_ref=? AND sender_role!='patient'").run(ref); },
  setDoctorReviewReply(reviewId, doctorId, reply) {
    const row = q("SELECT * FROM reviews WHERE id=? AND doctor_id=?").get(reviewId, doctorId);
    if (!row) return null;
    q("UPDATE reviews SET doctor_reply=?, doctor_reply_at=datetime('now') WHERE id=?").run(reply, reviewId);
    return q("SELECT * FROM reviews WHERE id=?").get(reviewId);
  },
  expireStalePending(hours = 24) {
    return q("SELECT * FROM appointments WHERE status='pending' AND datetime(created_at) <= datetime('now', ?) ORDER BY created_at ASC LIMIT 100").all(`-${Math.max(1, parseInt(hours, 10) || 24)} hours`);
  },

  // Phase I3: slot occupancy + clinic staff (secretaries) -------------------
  slotCounts(doctorId, date, slot, excludePhone = "") {
    const appts = q("SELECT COUNT(*) c FROM appointments WHERE doctor_id=? AND date=? AND slot=? AND status IN ('pending','confirmed')").get(doctorId, date, slot).c;
    const holds = excludePhone
      ? q("SELECT COUNT(*) c FROM holds WHERE doctor_id=? AND date=? AND slot=? AND expires_at > ? AND phone!=?").get(doctorId, date, slot, new Date().toISOString(), excludePhone).c
      : q("SELECT COUNT(*) c FROM holds WHERE doctor_id=? AND date=? AND slot=? AND expires_at > ?").get(doctorId, date, slot, new Date().toISOString()).c;
    return { appts, holds };
  },
  getStaffByPhone(phone) { return q("SELECT * FROM clinic_staff WHERE phone=? AND active=1 LIMIT 1").get(phone) || null; },
  listStaffByDoctor(doctorId) { return q("SELECT * FROM clinic_staff WHERE doctor_id=? ORDER BY id ASC").all(doctorId); },
  addStaff({ doctorId, phone, name }) {
    try {
      const r = q("INSERT INTO clinic_staff (doctor_id,phone,name) VALUES (?,?,?)").run(doctorId, phone, name || "");
      return q("SELECT * FROM clinic_staff WHERE id=?").get(Number(r.lastInsertRowid));
    } catch (e) {
      if (String(e.message).includes("UNIQUE")) { const err = new Error("STAFF_PHONE_TAKEN"); err.code = "STAFF_PHONE_TAKEN"; throw err; }
      throw e;
    }
  },
  removeStaff(id, doctorId) {
    const row = q("SELECT * FROM clinic_staff WHERE id=?").get(id);
    if (!row || (doctorId && row.doctor_id !== doctorId)) return false;
    q("DELETE FROM clinic_staff WHERE id=?").run(id);
    q("UPDATE users SET role='patient', doctor_id=NULL WHERE phone=? AND role='secretary'").run(row.phone);
    return true;
  },

  // Phase J1: lab capacity counts, scoped dashboard lists, summary, expiry --
  labSlotCounts(labId, date, slot) {
    return q("SELECT COUNT(*) c FROM lab_orders WHERE lab_id=? AND date=? AND slot=? AND status IN ('pending','confirmed')").get(labId, date, slot).c;
  },
  labOrdersInRange(labId, from, to) {
    return q("SELECT date, slot FROM lab_orders WHERE lab_id=? AND date BETWEEN ? AND ? AND status IN ('pending','confirmed')").all(labId, from, to);
  },
  labOrdersFiltered({ labId, scope = "upcoming", search = "", status = "", limit = 100, offset = 0 }) {
    const where = ["lab_id=?"], vals = [labId];
    const today = todayISO(0);
    if (scope === "today") { where.push("date=?"); vals.push(today); }
    else if (scope === "history") { where.push("date<?"); vals.push(today); }
    else { where.push("date>=?"); vals.push(today); if (!status) where.push("status!='cancelled'"); }
    if (status) { where.push("status=?"); vals.push(status); }
    if (search) { where.push("(ref LIKE ? OR patient_name LIKE ? OR phone LIKE ?)"); const l = "%" + search + "%"; vals.push(l, l, l); }
    const w = " WHERE " + where.join(" AND ");
    const order = scope === "history" ? "date DESC, slot DESC" : "date ASC, slot ASC";
    const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 100));
    const off = Math.max(0, parseInt(offset, 10) || 0);
    const total = q(`SELECT COUNT(*) c FROM lab_orders${w}`).get(...vals).c;
    const rows = q(`SELECT * FROM lab_orders${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...vals, lim, off).map(normalizeLabOrder);
    return { rows, total };
  },
  labSummary(labId) {
    const today = todayISO(0);
    const one = (sql, ...v) => q(sql).get(...v).c;
    return {
      pending: one("SELECT COUNT(*) c FROM lab_orders WHERE lab_id=? AND status='pending' AND date>=?", labId, today),
      todayTotal: one("SELECT COUNT(*) c FROM lab_orders WHERE lab_id=? AND date=? AND status!='cancelled'", labId, today),
      todayHome: one("SELECT COUNT(*) c FROM lab_orders WHERE lab_id=? AND date=? AND home_collection=1 AND status!='cancelled'", labId, today),
      inAnalysis: one("SELECT COUNT(*) c FROM lab_orders WHERE lab_id=? AND sample_status='in_analysis' AND status IN ('pending','confirmed')", labId),
      awaitingResults: one("SELECT COUNT(*) c FROM lab_orders o WHERE o.lab_id=? AND o.status='completed' AND NOT EXISTS (SELECT 1 FROM lab_results r WHERE r.lab_order_ref=o.ref)", labId),
      unpaid: one("SELECT COUNT(*) c FROM lab_orders WHERE lab_id=? AND status='completed' AND (paid_at IS NULL OR paid_at='')", labId),
      unpaidAmount: one("SELECT COALESCE(SUM(total),0) c FROM lab_orders WHERE lab_id=? AND status='completed' AND (paid_at IS NULL OR paid_at='')", labId),
      upcoming: one("SELECT COUNT(*) c FROM lab_orders WHERE lab_id=? AND date>=? AND status IN ('pending','confirmed')", labId, today),
    };
  },
  markLabPaid(ref, paid) {
    return q("UPDATE lab_orders SET paid_at=CASE WHEN ?=1 THEN datetime('now','+3 hours') ELSE '' END WHERE ref=?").run(paid ? 1 : 0, ref).changes > 0;
  },
  labFinance(labId, from, to) {
    const rows = q("SELECT * FROM lab_orders WHERE lab_id=? AND date>=? AND date<=? ORDER BY date DESC, created_at DESC LIMIT 500").all(labId, from, to).map(normalizeLabOrder);
    let billed = 0, collected = 0, completedCount = 0, paidCount = 0;
    const byStatus = {};
    for (const o of rows) {
      byStatus[o.status] = (byStatus[o.status] || 0) + 1;
      if (o.status === "completed") {
        completedCount++;
        billed += o.total || 0;
        if (o.paid_at) { paidCount++; collected += o.total || 0; }
      }
    }
    return { from, to, billed, collected, outstanding: billed - collected, completedCount, paidCount, byStatus, orders: rows };
  },
  labPatientOrders(labId, phone) {
    const rows = q("SELECT * FROM lab_orders WHERE lab_id=? AND phone=? ORDER BY date DESC, created_at DESC LIMIT 100").all(labId, phone).map(normalizeLabOrder);
    let billed = 0, collected = 0, completedCount = 0;
    for (const o of rows) {
      if (o.status === "completed") { completedCount++; billed += o.total || 0; if (o.paid_at) collected += o.total || 0; }
    }
    return { orders: rows, totals: { orders: rows.length, completed: completedCount, billed, collected, outstanding: billed - collected } };
  },
  getLabStaffByPhone(phone) { return q("SELECT * FROM lab_staff WHERE phone=? AND active=1 LIMIT 1").get(phone) || null; },
  listStaffByLab(labId) { return q("SELECT * FROM lab_staff WHERE lab_id=? ORDER BY id ASC").all(labId); },
  addLabStaff({ labId, phone, name }) {
    try {
      const r = q("INSERT INTO lab_staff (lab_id,phone,name) VALUES (?,?,?)").run(labId, phone, name || "");
      return q("SELECT * FROM lab_staff WHERE id=?").get(Number(r.lastInsertRowid));
    } catch (e) {
      if (String(e.message).includes("UNIQUE")) { const err = new Error("LAB_STAFF_PHONE_TAKEN"); err.code = "LAB_STAFF_PHONE_TAKEN"; throw err; }
      throw e;
    }
  },
  removeLabStaff(id, labId) {
    const row = q("SELECT * FROM lab_staff WHERE id=?").get(id);
    if (!row || (labId && row.lab_id !== labId)) return false;
    q("DELETE FROM lab_staff WHERE id=?").run(id);
    q("UPDATE users SET role='patient', lab_id=NULL, lab_staff=0 WHERE phone=? AND role='lab' AND lab_staff=1").run(row.phone);
    return true;
  },
  searchLabTests(query) {
    const needle = String(query || "").trim().toLowerCase();
    if (needle.length < 2) return [];
    const out = [];
    for (const lab of store.listLabs()) {
      for (const x of lab.tests || []) {
        if (String(x.name || "").toLowerCase().includes(needle)) {
          out.push({ test: x.name, price: x.price || 0, fasting: !!x.fasting, labId: lab.id, labName: lab.name, area: lab.area, homeCollection: !!lab.homeCollection });
        }
      }
    }
    out.sort((a, b) => a.price - b.price || a.labName.localeCompare(b.labName, "ar"));
    return out.slice(0, 100);
  },
  getPharmacyStaffByPhone(phone) { return q("SELECT * FROM pharmacy_staff WHERE phone=? AND active=1 LIMIT 1").get(phone) || null; },
  listStaffByPharmacy(pharmacyId) { return q("SELECT * FROM pharmacy_staff WHERE pharmacy_id=? ORDER BY id ASC").all(pharmacyId); },
  addPharmacyStaff({ pharmacyId, phone, name }) {
    try {
      const r = q("INSERT INTO pharmacy_staff (pharmacy_id,phone,name) VALUES (?,?,?)").run(pharmacyId, phone, name || "");
      return q("SELECT * FROM pharmacy_staff WHERE id=?").get(Number(r.lastInsertRowid));
    } catch (e) {
      if (String(e.message).includes("UNIQUE")) { const err = new Error("PHARM_STAFF_PHONE_TAKEN"); err.code = "PHARM_STAFF_PHONE_TAKEN"; throw err; }
      throw e;
    }
  },
  removePharmacyStaff(id, pharmacyId) {
    const row = q("SELECT * FROM pharmacy_staff WHERE id=?").get(id);
    if (!row || (pharmacyId && row.pharmacy_id !== pharmacyId)) return false;
    q("DELETE FROM pharmacy_staff WHERE id=?").run(id);
    q("UPDATE users SET role='patient', pharmacy_id=NULL, pharmacy_staff=0 WHERE phone=? AND role='pharmacy' AND pharmacy_staff=1").run(row.phone);
    return true;
  },
  setLabHolidays(id, holidays) {
    q("UPDATE labs SET holidays=? WHERE id=?").run(JSON.stringify(holidays), id);
    return store.getLab(id);
  },
  expireStalePendingLabs(hours = 24) {
    return q("SELECT * FROM lab_orders WHERE status='pending' AND datetime(created_at) <= datetime('now','+3 hours', ?) ORDER BY created_at ASC LIMIT 100").all(`-${Math.max(1, parseInt(hours, 10) || 24)} hours`).map(normalizeLabOrder);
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
      noShow: one("SELECT COUNT(*) c FROM appointments WHERE status='no_show'"),
      labs: one("SELECT COUNT(*) c FROM labs WHERE active=1"),
      pharmacies: one("SELECT COUNT(*) c FROM pharmacies WHERE active=1"),
      labOrders: one("SELECT COUNT(*) c FROM lab_orders"),
      pharmacyOrders: one("SELECT COUNT(*) c FROM pharmacy_orders"),
    };
  },
};

module.exports = store;
