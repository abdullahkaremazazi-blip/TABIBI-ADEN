// TABIBI ADEN — API + static server (Node >= 22, zero npm dependencies)
// Serves the single-page app at "/" and a JSON API under "/api".
"use strict";
const http = require("http");
const crypto = require("crypto");
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");
const store = require("./lib/db");
const { sha256, normalizePhone, intlPhone, todayISO, parseISODate, daysAhead, cleanStr, isNonEmptyStr, bookingRef, newToken, newOtp, dayLabel, adenHour } = require("./lib/util");

const PORT = process.env.PORT || 8000;
const HOST = "0.0.0.0";
const IS_PROD = process.env.NODE_ENV === "production";
const CSP_BASE = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; frame-src https://meet.jit.si; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";
const CSP_PROD = CSP_BASE + "; frame-ancestors 'none'";
const OTP_SECRET_RESOLVED = process.env.OTP_SECRET || (IS_PROD ? crypto.randomBytes(32).toString("hex") : "dev-otp-secret");
if (IS_PROD && !process.env.OTP_SECRET) console.warn("[boot] OTP_SECRET غير مضبوط — يُستخدم سر تجزئة OTP مؤقت لكل تشغيل (أضف OTP_SECRET للإنتاج)");
function otpHashFor(phone, code) { return crypto.createHmac("sha256", OTP_SECRET_RESOLVED).update(phone + ":" + code).digest("hex"); }
const MAX_BOOKING_DAYS = 14;
const SESSION_DAYS = 30;
const ADMIN_PHONES = new Set((process.env.ADMIN_PHONES || "770000000").split(",").map((p) => normalizePhone(p.trim())).filter(Boolean));
const ROOT = __dirname;

// ---------------------------------------------------------------- utilities
function sendJson(req, res, status, obj) {
  let body = Buffer.from(JSON.stringify(obj));
  const headers = { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache" };
  if (body.length > 1024 && (req.headers["accept-encoding"] || "").includes("gzip")) {
    body = zlib.gzipSync(body);
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = body.length;
  res.writeHead(status, headers);
  res.end(body);
}
const fail = (req, res, status, msg, code) => sendJson(req, res, status, { ok: false, error: msg, code: code || "" });

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    let tooBig = false;
    req.on("data", (c) => {
      if (tooBig) return; // drain remaining bytes, answer 400 at end (never destroy the socket)
      data += c;
      if (data.length > 4_000_000) { tooBig = true; data = ""; }
    });
    req.on("end", () => {
      req._rawBody = data;
      if (tooBig) return resolve(null);
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { resolve(null); }
    });
    req.on("error", () => resolve(null));
  });
}
const cookies = (req) => Object.fromEntries((req.headers.cookie || "").split(";").map((s) => s.trim().split("=").map(decodeURIComponent)).filter((p) => p[0]));
function sessionUser(req) {
  const tok = cookies(req).tabibi_session;
  if (!tok) return null;
  const s = store.getSession(sha256(tok));
  if (!s) return null;
  const u = store.getUserById(s.user_id);
  if (!u) return null;
  // Phase J3: lab receptionists resolve per-request so staffing changes apply immediately.
  if (u.phone) {
    const ls = store.getLabStaffByPhone(u.phone);
    if (ls && u.role === "patient") { u.role = "lab"; u.lab_id = ls.lab_id; u.lab_staff = 1; }
    else if (!ls && u.role === "lab" && u.lab_staff) { u.role = "patient"; u.lab_id = null; u.lab_staff = 0; }
    const ps = store.getPharmacyStaffByPhone(u.phone);
    if (ps && u.role === "patient") { u.role = "pharmacy"; u.pharmacy_id = ps.pharmacy_id; u.pharmacy_staff = 1; }
    else if (!ps && u.role === "pharmacy" && u.pharmacy_staff) { u.role = "patient"; u.pharmacy_id = null; u.pharmacy_staff = 0; }
  }
  return u;
}

// Tiny in-memory rate limiter (per-process; fine for single-instance MVP).
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
  return arr.length > max;
}
const ipOf = (req) => (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "unknown";

// ------------------------------------------------------- availability logic
function slotHour(slot) {
  const m = String(slot).match(/(\d{1,2}):(\d{2})\s*(ص|م)/);
  if (!m) return null;
  let h = parseInt(m[1], 10) % 12;
  if (m[3] === "م") h += 12;
  return h;
}
function validateServices(input) {
  if (input === undefined || input === null) return { services: null };
  if (!Array.isArray(input) || !input.length || input.length > 10) return { error: "قائمة الخدمات يجب أن تحتوي من خدمة واحدة إلى 10" };
  const out = [];
  for (const s of input) {
    const name = cleanStr(s && s.name, 60);
    const price = parseInt(s && s.price, 10);
    const duration = s && s.duration !== undefined ? parseInt(s.duration, 10) : 30;
    if (!name || !(price >= 0) || !(duration >= 5 && duration <= 240)) return { error: "كل خدمة تحتاج اسماً وسعراً صحيحاً ومدة بين 5 و240 دقيقة" };
    out.push({ name, price, duration });
  }
  return { services: out };
}
const INSURANCE_TYPES = ["خاص", "حكومي"];
function validateInsurance(input) {
  if (input === undefined || input === null) return { insurance: null };
  const arr = Array.isArray(input) ? input : [input];
  const out = [...new Set(arr.map((x) => cleanStr(x, 20)).filter(Boolean))];
  if (!out.every((x) => INSURANCE_TYPES.includes(x))) return { error: "أنواع التأمين المدعومة: خاص، حكومي" };
  return { insurance: out };
}
function validateInsuranceCoverage(input) {
  if (input === undefined || input === null) return { coverage: null };
  if (typeof input !== "object" || Array.isArray(input)) return { error: "نسب تغطية التأمين غير صالحة" };
  const out = {};
  for (const ty of INSURANCE_TYPES) {
    if (input[ty] === undefined || input[ty] === null || input[ty] === "") continue;
    const n = parseInt(input[ty], 10);
    if (!Number.isInteger(n) || n < 0 || n > 100) return { error: `نسبة تغطية التأمين ${ty} يجب أن تكون بين 0 و100` };
    if (n > 0) out[ty] = n;
  }
  return { coverage: out };
}
function validateTests(input) {
  if (input === undefined || input === null) return { tests: null };
  if (!Array.isArray(input) || !input.length || input.length > 20) return { error: "قائمة الفحوصات يجب أن تحتوي من فحص واحد إلى 20 فحصاً" };
  const out = [];
  for (const x of input) {
    const name = cleanStr(x && x.name, 80);
    const price = parseInt(x && x.price, 10);
    if (!name || !(price >= 0)) return { error: "كل فحص يحتاج اسماً وسعراً صحيحاً (ر.ي)" };
    out.push({ name, price, fasting: !!(x && x.fasting) });
  }
  return { tests: out };
}
function enrichMedicine(m, includeStock = false) {
  if (!m) return null;
  const alts = (m.alternatives || []).map((id) => store.getMedicine(id)).filter(Boolean).map((a) => ({
    id: a.id, name: a.name, genericName: a.generic_name, price: a.price, available: a.available, ...(includeStock ? { stock: a.stock } : {}),
  }));
  const { alternatives, ...rest } = m;
  return { ...rest, alternatives: alts, ...(includeStock ? {} : { stock: undefined }) };
}
function validateMedicineFields(body) {
  const fields = {};
  if (body.name !== undefined) { const v = cleanStr(body.name, 120); if (v.length < 2) return { error: "اسم الدواء مطلوب" }; fields.name = v; }
  for (const [k, col] of [["genericName", 120], ["strength", 40], ["form", 40]]) if (body[k] !== undefined) fields[k] = cleanStr(body[k], col);
  if (body.price !== undefined) { const v = parseInt(body.price, 10); if (!(v >= 0)) return { error: "سعر الدواء غير صحيح" }; fields.price = v; }
  if (body.stock !== undefined) { const v = parseInt(body.stock, 10); if (!(v >= 0)) return { error: "الكمية بالمخزون غير صحيحة" }; fields.stock = v; }
  if (body.lowStockThreshold !== undefined) { const v = parseInt(body.lowStockThreshold, 10); if (!(v >= 0) || v > 9999) return { error: "حد تنبيه المخزون المنخفض غير صحيح" }; fields.lowStockThreshold = v; }
  if (body.requiresPrescription !== undefined) fields.requiresPrescription = !!body.requiresPrescription;
  return { fields };
}
function resolveAlternativeIds(pharmacyId, names) {
  if (!Array.isArray(names)) return [];
  return [...new Set(names.map((n) => store.findMedicineIdByName(pharmacyId, cleanStr(n, 120))).filter(Boolean))];
}
function decodeUploadedFile(body) {
  const mimeOk = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };
  const ext = mimeOk[body.mime];
  if (!ext) return { error: "الصيغ المسموحة: PDF أو PNG أو JPG" };
  let buf;
  try { buf = Buffer.from(String(body.dataBase64 || ""), "base64"); } catch { return { error: "بيانات الملف غير صالحة" }; }
  if (!buf.length || buf.length > 2 * 1024 * 1024) return { error: "حجم الملف يجب أن يكون بين 1 بايت و2 ميجابايت" };
  const magicOk = ext === "pdf" ? buf.subarray(0, 4).toString() === "%PDF" : ext === "png" ? buf.subarray(0, 4).toString("hex") === "89504e47" : buf.subarray(0, 3).toString("hex") === "ffd8ff";
  if (!magicOk) return { error: "محتوى الملف لا يطابق صيغته المعلنة" };
  return { buf, ext };
}
function saveUploadedFile(buf, ext) {
  const key = crypto.randomUUID() + "." + ext;
  const dir = path.join(__dirname, "data", "uploads");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, key), buf);
  return key;
}
// Phase F: signed one-tap action links (cancel from WhatsApp without login) + audit log
function baseUrl(req) {
  const env = (process.env.APP_BASE_URL || "").replace(/\/$/, "");
  if (env) return env;
  if (req) {
    const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0];
    if (req.headers.host) return `${proto}://${req.headers.host}`;
  }
  return `http://127.0.0.1:${PORT}`;
}
function actionSecret() {
  return process.env.ACTION_LINK_SECRET || (IS_PROD ? "" : "dev-action-secret");
}
function makeActionToken(type, ref) {
  const secret = actionSecret();
  if (!secret) return null;
  const payload = Buffer.from(JSON.stringify({ t: type, r: ref, exp: Date.now() + 7 * 86400000 })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex").slice(0, 32);
  return payload + "." + sig;
}
function verifyActionToken(token) {
  const secret = actionSecret();
  if (!secret) return null;
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig) return null;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex").slice(0, 32);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const o = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8"));
    if (!o.r || !o.t || !o.exp || o.exp < Date.now()) return null;
    return o;
  } catch { return null; }
}
function actionLink(type, ref, req) {
  const tok = makeActionToken(type, ref);
  return tok ? `${baseUrl(req)}/action/${tok}` : "";
}
function audit(user, action, entityType, entityId, detail) {
  try {
    store.addAudit({
      actorPhone: user ? user.phone : "", actorRole: user ? user.role : "system",
      action, entityType, entityId, detail: String(detail || "").slice(0, 500),
    });
  } catch {}
}
const LAB_STATUSES = ["pending", "confirmed", "completed", "cancelled", "no_show"];
const PHARM_STATUSES = ["pending", "confirmed", "preparing", "delivered", "cancelled"];
function enrichLabOrder(o) {
  if (!o) return null;
  const n = store.getLab(o.lab_id);
  return { ...normalizeLabOrderForApi(o), labName: n ? n.name : "", labPhone: n ? n.phone : "", labWhatsapp: n ? n.whatsapp : "" };
}
function normalizeLabOrderForApi(o) {
  if (!o) return o;
  const c = { ...o };
  try { c.tests = typeof o.tests === "string" ? JSON.parse(o.tests || "[]") : (o.tests || []); } catch { c.tests = []; }
  c.homeCollection = !!o.home_collection;
  return c;
}
function enrichPharmacyOrder(o) {
  if (!o) return null;
  const { prescription_key, ...rest } = o;
  const n = store.getPharmacy(o.pharmacy_id);
  return { ...rest, paid: !!rest.paid_at, hasPrescription: !!prescription_key, pharmacyName: n ? n.name : "", pharmacyPhone: n ? n.phone : "", deliveryFee: n ? n.deliveryFee || 0 : 0 };
}
function effectiveSlots(doctor, dow) {
  const ws = doctor.weekday_slots && typeof doctor.weekday_slots === "object" ? doctor.weekday_slots[String(dow)] : null;
  return Array.isArray(ws) && ws.length ? ws : (doctor.slots || []);
}
function bookingWindowDays(doctor) {
  const w = parseInt((doctor || {}).booking_window_days, 10);
  return Number.isInteger(w) ? Math.min(60, Math.max(1, w)) : MAX_BOOKING_DAYS;
}
function capacityOf(doctor) {
  const c = parseInt((doctor || {}).capacity_per_slot, 10);
  return Number.isInteger(c) ? Math.min(10, Math.max(1, c)) : 1;
}
function callSecret() {
  return process.env.CALL_LINK_SECRET || (IS_PROD ? "" : "dev-call-secret");
}
function callToken(ref) {
  return crypto.createHmac("sha256", callSecret()).update("call-token:" + ref).digest("hex").slice(0, 32);
}
function callRoom(ref) {
  return "tabibiaden-" + String(ref).toLowerCase() + "-" + crypto.createHmac("sha256", callSecret()).update("call-room:" + ref).digest("hex").slice(0, 10);
}
function availability(doctor, wantDays = 7) {
  const out = [];
  const win = bookingWindowDays(doctor);
  const cap = capacityOf(doctor);
  const holidays = new Set(doctor.holidays || []);
  const blocked = new Set((doctor.blocked_slots || []).map((b) => b.date + "|" + b.slot));
  const countOf = (rows) => { const m = new Map(); for (const r of rows) { const k = r.date + "|" + r.slot; m.set(k, (m.get(k) || 0) + 1); } return m; };
  const taken = countOf(store.bookedSlotsInRange(doctor.id, todayISO(0), todayISO(win - 1)));
  const held = countOf(store.activeHoldsInRange(doctor.id, todayISO(0), todayISO(win - 1)));
  for (let off = 0; off < win && out.length < wantDays; off++) {
    const d = parseISODate(todayISO(off));
    if (!d || holidays.has(todayISO(off)) || !(doctor.workdays || []).includes(d.getDay())) continue;
    const date = todayISO(off);
    const slots = effectiveSlots(doctor, d.getDay()).map((slot) => {
      let available = !blocked.has(date + "|" + slot) && ((taken.get(date + "|" + slot) || 0) + (held.get(date + "|" + slot) || 0)) < cap;
      if (available && off === 0) {
        const h = slotHour(slot);
        if (h !== null && h <= adenHour()) available = false;
      }
      return { time: slot, available };
    });
    out.push({ date, label: dayLabel(date), weekday: d.getDay(), slots, free: slots.filter((s) => s.available).length, total: slots.length });
  }
  return out;
}
function labCapacity(lab) {
  const c = parseInt((lab || {}).capacity_per_slot, 10);
  return Number.isInteger(c) ? Math.min(20, Math.max(1, c)) : 1;
}
function labFastingNote(order) {
  let tests = order ? order.tests : [];
  if (typeof tests === "string") { try { tests = JSON.parse(tests || "[]"); } catch { tests = []; } }
  const fasting = (Array.isArray(tests) ? tests : []).filter((x) => x && x.fasting).map((x) => x.name);
  return fasting.length ? ` ⚠️ صيام مطلوب قبل فحص: ${fasting.join("، ")} — امتنع عن الطعام والمشروبات عدا الماء قبل موعد السحب بـ 8 ساعات.` : "";
}
function labAvailability(lab, wantDays = 7) {
  const out = [];
  const holidays = new Set(lab.holidays || []);
  const closed = new Set(lab.closed_days || []);
  const cap = labCapacity(lab);
  const counts = new Map();
  for (const r of store.labOrdersInRange(lab.id, todayISO(0), todayISO(MAX_BOOKING_DAYS - 1))) { const k = r.date + "|" + r.slot; counts.set(k, (counts.get(k) || 0) + 1); }
  for (let off = 0; off < MAX_BOOKING_DAYS && out.length < wantDays; off++) {
    const date = todayISO(off);
    const d = parseISODate(date);
    if (!d || holidays.has(date) || closed.has(d.getDay())) continue;
    const slots = (lab.slots || []).map((slot) => {
      let available = (counts.get(date + "|" + slot) || 0) < cap;
      if (available && off === 0) { const h = slotHour(slot); if (h !== null && h <= adenHour()) available = false; }
      return { time: slot, available };
    });
    out.push({ date, label: dayLabel(date), weekday: d.getDay(), slots, free: slots.filter((s) => s.available).length, total: slots.length });
  }
  return out;
}
function nextFree(doctor) {
  for (const day of availability(doctor, 7)) {
    const s = day.slots.find((x) => x.available);
    if (s) return { date: day.date, label: day.label, slot: s.time };
  }
  return null;
}

// Arabic-insensitive search: unify alef forms, teh marbuta, ya/alef maqsura.
const normalizeAr = (s) => String(s || "").toLowerCase()
  .replace(/[ً-ٰٟ]/g, "").replace(/[إأآ]/g, "ا").replace(/ة/g, "ه")
  .replace(/ى/g, "ي").replace(/ؤ/g, "و").replace(/ئ/g, "ي").trim();

function publicDoctor(d) {
  if (!d) return null;
  return { ...d, nextAvailable: nextFree(d) };
}
function enrichAppointment(a) {
  if (!a) return null;
  const d = store.getDoctor(a.doctor_id);
  return {
    ...a, price: a.price ?? (d ? d.fee : 0),
    doctorName: d ? d.name : "", doctorSpec: d ? d.spec : "", clinic: d ? d.clinic : "",
    area: d ? d.area : "", address: d ? d.address : "", doctorPhone: d ? d.phone : "", doctorWhatsapp: d ? d.whatsapp : "",
    insuranceType: a.insurance_type || "", fullPrice: a.full_price ?? a.price ?? (d ? d.fee : 0),
  };
}

// ------------------------------------------------------------ notifications
async function postWebhook(payload) {
  const url = process.env.NOTIFY_WEBHOOK_URL;
  if (!url) return false;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(process.env.NOTIFY_WEBHOOK_TOKEN ? { Authorization: `Bearer ${process.env.NOTIFY_WEBHOOK_TOKEN}` } : {}) }, body: JSON.stringify(payload), signal: ctl.signal });
    clearTimeout(t);
    return r.ok;
  } catch { return false; }
}
async function notify(ref, kind, appt, doctor) {
  const templates = {
    created: { patient: `تم استلام حجزك ${ref} لدى ${doctor.name} يوم ${dayLabel(appt.date)} الساعة ${appt.slot}. سنؤكد لك الموعد قريباً. — طبيبي عدن`, clinic: `حجز جديد ${ref}: ${appt.patient_name} (${appt.phone}) — ${dayLabel(appt.date)} ${appt.slot}.` },
    reminder: { patient: `تذكير: موعدك ${ref} لدى ${doctor.name} ${dayLabel(appt.date)} الساعة ${appt.slot}. فضلاً احضر قبل 15 دقيقة.`, clinic: `تذكير بموعد ${ref} غداً: ${appt.patient_name} الساعة ${appt.slot}.` },
    cancelled: { patient: `تم إلغاء حجزك ${ref} لدى ${doctor.name}. يمكنك الحجز مجدداً من طبيبي عدن.`, clinic: `أُلغي الحجز ${ref} (${appt.patient_name}) الخاصة بـ ${dayLabel(appt.date)} ${appt.slot}.` },
    no_show: { patient: `حجزك ${ref} لدى ${doctor.name} ${dayLabel(appt.date)} ${appt.slot} لم تتمكن من الحضور — لم يُخصم منك شيء. يمكنك الحجز مجدداً من طبيبي عدن متى أردت. — طبيبي عدن`, clinic: `لم يحضر المريض حجز ${ref} (${appt.patient_name}) — ${dayLabel(appt.date)} ${appt.slot}.` },
    status: { patient: `تحديث حجزك ${ref}: أصبحت الحالة «${appt.status}». — طبيبي عدن`, clinic: `تحديث الحجز ${ref} الخاصة بـ ${appt.patient_name}: ${appt.status}.` },
    rescheduled: { patient: `تم تعديل موعد حجزك ${ref} لدى ${doctor.name} إلى ${dayLabel(appt.date)} الساعة ${appt.slot}. — طبيبي عدن`, clinic: `عُدّل الحجز ${ref} (${appt.patient_name}) إلى ${dayLabel(appt.date)} ${appt.slot}.` },
  };
  const t = templates[kind] || templates.created;
  const apptLink = ["created", "reminder"].includes(kind) ? actionLink("appt", ref) : "";
  const callLink = kind === "status" && appt.status === "confirmed" && appt.consultation_type === "video" && process.env.APP_BASE_URL ? `\n📹 رابط مكالمة الفيديو يوم الموعد: ${process.env.APP_BASE_URL}/call/${ref}?k=${callToken(ref)}` : "";
  const jobs = [
    { channel: "whatsapp", recipient: appt.phone, message: t.patient + callLink + (apptLink ? ` للإلغاء بنقرة واحدة دون تسجيل دخول: ${apptLink}` : "") },
    ...(doctor.whatsapp ? [{ channel: "whatsapp", recipient: doctor.whatsapp, message: t.clinic }] : []),
  ];
  for (const j of jobs) await sendNotification(ref, kind, j);
}
async function sendNotification(ref, kind, j) {
  const id = store.addNotification({ ref, kind, ...j, status: "queued" });
  if (!process.env.NOTIFY_WEBHOOK_URL) {
    console.log(`[notify] ${j.channel} -> ${j.recipient} (${kind}/${ref}): queued (no provider configured)`);
    return;
  }
  const ok = await postWebhook({ ref, kind, ...j });
  const st = store.recordNotificationAttempt(id, ok);
  console.log(`[notify] ${j.channel} -> ${j.recipient} (${kind}/${ref}): ${st}`);
}
// When a slot frees up, notify everyone waiting for that doctor/date(/slot).
async function notifyWaitlist(doctor, date, slot) {
  try {
    for (const w of store.matchingWaitlist(doctor.id, date, slot)) {
      store.markWaitlistNotified(w.id);
      await sendNotification(`WL-${w.id}`, "waitlist", {
        channel: "whatsapp", recipient: w.phone,
        message: `خبر سار ${w.patient_name}: فُتح وقت لدى ${doctor.name} بتاريخ ${dayLabel(date)} الساعة ${slot}. احجز الآن قبل أن يُحجز لغيرك — طبيبي عدن`,
      });
      console.log(`[waitlist] notified entry #${w.id} for freed slot ${doctor.id} ${date} ${slot}`);
    }
  } catch (e) { console.error("[waitlist]", e.message); }
}
// Retry queued notifications (only when a provider webhook is configured,
// so attempts are never burned while no provider exists). Max 5 attempts.
let retryRunning = false;
async function retryNotifications() {
  if (retryRunning || !process.env.NOTIFY_WEBHOOK_URL) return;
  retryRunning = true;
  try {
    for (const n of store.pendingNotifications(20)) {
      const ok = await postWebhook({ ref: n.appointment_ref, kind: n.kind || "notification", channel: n.channel, recipient: n.recipient, message: n.message });
      const st = store.recordNotificationAttempt(n.id, ok);
      console.log(`[notify-retry] #${n.id} ${n.channel} -> ${n.recipient}: attempt ${n.attempts + 1} -> ${st}`);
    }
  } catch (e) { console.error("[notify-retry]", e.message); }
  retryRunning = false;
}
function runReminders() {
  try { store.clearExpiredHolds(); } catch {}
  try {
    const hours = Math.min(168, Math.max(1, parseInt(process.env.PENDING_CONFIRM_HOURS || "24", 10) || 24));
    const stale = store.expireStalePending(hours);
    for (const a of stale) {
      store.setAppointmentStatus(a.ref, "cancelled");
      const upd = store.getAppointmentByRef(a.ref);
      const d = store.getDoctor(a.doctor_id);
      if (d && upd) notify(a.ref, "cancelled", upd, d);
      audit(null, "appointment.expire_pending", "appointment", a.ref, `unconfirmed >${hours}h`);
    }
    if (stale.length) console.log(`[pending-expire] cancelled ${stale.length} stale pending booking(s)`);
  } catch (e) { console.error("[pending-expire]", e.message); }
  try {
    const hoursL = Math.min(168, Math.max(1, parseInt(process.env.PENDING_CONFIRM_HOURS || "24", 10) || 24));
    const staleL = store.expireStalePendingLabs(hoursL);
    for (const o of staleL) {
      store.setLabOrderStatus(o.ref, "cancelled");
      const lab = store.getLab(o.lab_id);
      sendNotification(o.ref, "lab-expired", { channel: "whatsapp", recipient: o.phone, message: `انتهت صلاحية طلب التحاليل ${o.ref} لدى ${lab ? lab.name : "المختبر"} لعدم تأكيده خلال ${hoursL} ساعة — أعد الحجز متى أردت من طبيبي عدن.` });
      audit(null, "laborder.expire_pending", "lab_order", o.ref, `unconfirmed >${hoursL}h`);
    }
    if (staleL.length) console.log(`[lab-expire] cancelled ${staleL.length} stale pending lab order(s)`);
  } catch (e) { console.error("[lab-expire]", e.message); }
  try {
    const hoursP = parseInt(process.env.PENDING_CONFIRM_HOURS || "24", 10) || 24;
    const staleP = store.expireStalePendingPharmacies(hoursP);
    for (const o of staleP) {
      store.setPharmacyOrderStatus(o.ref, "cancelled");
      const pharm = store.getPharmacy(o.pharmacy_id);
      sendNotification(o.ref, "pharmacy-expired", { channel: "whatsapp", recipient: o.phone, message: `انتهت صلاحية طلب الدواء ${o.ref} لدى ${pharm ? pharm.name : "الصيدلية"} لعدم تأكيده خلال ${hoursP} ساعة — أعد الطلب متى أردت من طبيبي عدن.` });
      audit(null, "pharmacyorder.expire_pending", "pharmacy_order", o.ref, `unconfirmed >${hoursP}h`);
    }
    if (staleP.length) console.log(`[pharmacy-expire] cancelled ${staleP.length} stale pending pharmacy order(s)`);
  } catch (e) { console.error("[pharmacy-expire]", e.message); }
  try {
    for (const a of store.dueReminders()) {
      const d = store.getDoctor(a.doctor_id);
      if (d) notify(a.ref, "reminder", a, d).then(() => store.markReminderSent(a.ref));
    }
    for (const o of store.dueLabReminders()) {
      const lab = store.getLab(o.lab_id);
      sendNotification(o.ref, "lab-reminder", { channel: "whatsapp", recipient: o.phone, message: `تذكير: موعد سحب تحاليلك لدى ${lab ? lab.name : "المختبر"} غداً ${o.date} الساعة ${o.slot} (${o.home_collection ? "سحب منزلي" : "حضور للمختبر"})${labFastingNote(o)} — رقم الطلب ${o.ref}.${actionLink("lab", o.ref) ? " للإلغاء بنقرة: " + actionLink("lab", o.ref) : ""}` })
        .then(() => store.markLabReminderSent(o.ref));
    }
    for (const o of store.stalePharmacyReminders()) {
      const pharm = store.getPharmacy(o.pharmacy_id);
      sendNotification(o.ref, "pharmacy-reminder", { channel: "whatsapp", recipient: o.phone, message: `طلبك ${o.ref} لدى ${pharm ? pharm.name : "الصيدلية"} قيد المراجعة منذ ساعتين — سنتابع مع الصيدلية ونعلمك بأي تحديث.${actionLink("pharm", o.ref) ? " للإلغاء بنقرة: " + actionLink("pharm", o.ref) : ""}` })
        .then(() => store.markPharmacyReminderSent(o.ref));
    }
  } catch (e) { console.error("[reminders]", e.message); }
}

// ------------------------------------------------------------------- routes
async function api(req, res, seg) {
  const method = req.method;
  const q = new URL(req.url, "http://x").searchParams;
  const user = sessionUser(req);
  const body = (method === "POST" || method === "PATCH") ? await readBody(req) : {};
  if (body === null) return fail(req, res, 400, "بيانات JSON غير صالحة");

  // Phase H (G3): maintenance mode — freeze patient mutations, admin/auth/action/payments-callback exempt
  const maintOn = store.getSetting("maintenance_mode", "") === "1";
  if (maintOn && method !== "GET" && seg[1] && ["admin", "auth", "action"].includes(seg[1]) === false
    && !(seg[1] === "payments" && seg[2] === "callback") && !(user && user.role === "admin")) {
    return fail(req, res, 503, store.getSetting("maintenance_message", "") || "الخدمة متوقفة مؤقتاً للصيانة — نعتذر، جرّب لاحقاً", "MAINTENANCE");
  }

  // GET /api/maintenance (public banner state)
  if (seg[1] === "maintenance" && method === "GET") {
    return sendJson(req, res, 200, { ok: true, on: maintOn, message: store.getSetting("maintenance_message", "") });
  }

  // GET /api/config
  if (seg[1] === "config" && method === "GET")
    return sendJson(req, res, 200, { ok: true, devOtp: !IS_PROD, maxBookingDays: MAX_BOOKING_DAYS, currency: "ر.ي", payment: "cash_at_clinic" });

  // GET /api/health
  if (seg[1] === "health" && method === "GET")
    return sendJson(req, res, 200, { ok: true, service: "TABIBI ADEN", time: new Date().toISOString(), stats: store.stats() });

  // ------------------------------------------------------------ auth (OTP)
  if (seg[1] === "auth") {
    if (seg[2] === "request" && method === "POST") {
      const phone = normalizePhone(body.phone);
      if (!phone) return fail(req, res, 400, "رقم جوال يمني غير صحيح (9 أرقام يبدأ بـ 7)");
      if (rateLimited("otp:" + phone, 3, 10 * 60 * 1000) || rateLimited("otpip:" + ipOf(req), 10, 60 * 60 * 1000))
        return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً ثم حاول مجدداً");
      const code = newOtp();
      store.saveOtp(phone, otpHashFor(phone, code), new Date(Date.now() + 5 * 60 * 1000).toISOString());
      const msg = `رمزك في طبيبي عدن: ${code}. لا تشاركه مع أحد.`;
      const id = store.addNotification({ ref: null, kind: "otp", channel: "whatsapp", recipient: phone, message: msg, status: "queued" });
      const ok = await postWebhook({ kind: "otp", channel: "whatsapp", recipient: phone, message: msg });
      store.setNotificationStatus(id, ok ? "sent" : "queued");
      console.log(`[otp] ${phone}: ${ok ? "sent via webhook" : IS_PROD ? "queued (configure WhatsApp provider)" : "dev code issued"}`);
      return sendJson(req, res, 200, { ok: true, expiresInMin: 5, ...(IS_PROD ? {} : { devCode: code }) });
    }
    if (seg[2] === "verify" && method === "POST") {
      const phone = normalizePhone(body.phone);
      const code = cleanStr(body.code, 10).replace(/\s/g, "");
      if (!phone || !/^\d{6}$/.test(code)) return fail(req, res, 400, "أدخل رقم الجوال والرمز المكوّن من 6 أرقام");
      const otp = store.getOtp(phone);
      if (!otp) return fail(req, res, 400, "لا يوجد رمز طلب مؤخراً، اطلب رمزاً جديداً");
      if (otp.expires_at < new Date().toISOString()) { store.deleteOtp(phone); return fail(req, res, 400, "انتهت صلاحية الرمز، اطلب رمزاً جديداً"); }
      if (otp.attempts >= 5) return fail(req, res, 429, "محاولات كثيرة، اطلب رمزاً جديداً");
      if (otpHashFor(phone, code) !== otp.code_hash) { store.bumpOtpAttempts(phone); return fail(req, res, 401, "الرمز غير صحيح"); }
      store.deleteOtp(phone);
      // Resolve role: env admins > doctors > labs > pharmacies > patients (by registered phone).
      let role = "patient", doctorId = null, labId = null, pharmacyId = null, labStaff = 0, pharmacyStaff = 0;
      const doc = store.getDoctorByPhone(phone);
      const lab = store.getLabByPhone(phone);
      const pharm = store.getPharmacyByPhone(phone);
      if (ADMIN_PHONES.has(phone)) role = "admin";
      else if (doc) { role = "doctor"; doctorId = doc.id; }
      else if (lab) { role = "lab"; labId = lab.id; }
      else if (pharm) { role = "pharmacy"; pharmacyId = pharm.id; }
      if (role === "patient") { const staff = store.getStaffByPhone(phone); if (staff) { role = "secretary"; doctorId = staff.doctor_id; } }
      if (role === "patient") { const lstaff = store.getLabStaffByPhone(phone); if (lstaff) { role = "lab"; labId = lstaff.lab_id; labStaff = 1; } }
      if (role === "patient") { const pstaff = store.getPharmacyStaffByPhone(phone); if (pstaff) { role = "pharmacy"; pharmacyId = pstaff.pharmacy_id; pharmacyStaff = 1; } }
      let u = store.getUserByPhone(phone);
      if (!u) u = store.createUser({ phone, name: cleanStr(body.name, 80), role, doctorId, labId, pharmacyId });
      if (u.role !== role || (u.doctor_id || null) !== doctorId || (u.lab_id || null) !== labId || (u.pharmacy_id || null) !== pharmacyId || (parseInt(u.lab_staff, 10) || 0) !== labStaff || (parseInt(u.pharmacy_staff, 10) || 0) !== pharmacyStaff) {
        store.db.prepare("UPDATE users SET role=?, doctor_id=?, lab_id=?, pharmacy_id=?, lab_staff=?, pharmacy_staff=? WHERE id=?").run(role, doctorId, labId, pharmacyId, labStaff, pharmacyStaff, u.id);
        u = store.getUserById(u.id);
      }
      const tok = newToken();
      store.createSession(sha256(tok), u.id, new Date(Date.now() + SESSION_DAYS * 86400000).toISOString());
      res.setHeader("Set-Cookie", `tabibi_session=${tok}; HttpOnly; Path=/; Max-Age=${SESSION_DAYS * 86400}; SameSite=Lax${IS_PROD ? "; Secure" : ""}`);
      return sendJson(req, res, 200, { ok: true, user: { id: u.id, phone: u.phone, name: u.name, role: u.role, doctorId: u.doctor_id, labId: u.lab_id || null, pharmacyId: u.pharmacy_id || null, labStaff: !!u.lab_staff, pharmacyStaff: !!u.pharmacy_staff } });
    }
    if (seg[2] === "logout" && method === "POST") {
      const tok = cookies(req).tabibi_session;
      if (tok) store.deleteSession(sha256(tok));
      res.setHeader("Set-Cookie", "tabibi_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax");
      return sendJson(req, res, 200, { ok: true });
    }
  }
  if (seg[1] === "me" && seg.length === 2 && method === "GET") {
    if (!user) return fail(req, res, 401, "غير مسجل الدخول");
    return sendJson(req, res, 200, { ok: true, user: { id: user.id, phone: user.phone, name: user.name, role: user.role, doctorId: user.doctor_id, labId: user.lab_id || null, pharmacyId: user.pharmacy_id || null, labStaff: !!user.lab_staff, pharmacyStaff: !!user.pharmacy_staff } });
  }
  if (seg[1] === "me" && seg[2] === "appointments" && method === "GET") {
    if (!user) return fail(req, res, 401, "سجل الدخول برقم جوالك لعرض حجوزاتك");
    return sendJson(req, res, 200, { ok: true, appointments: store.listAppointmentsByPhone(user.phone).map(enrichAppointment) });
  }
  if (seg[1] === "me" && seg[2] === "lab-orders" && method === "GET") {
    if (!user) return fail(req, res, 401, "سجل الدخول برقم جوالك لعرض طلباتك");
    return sendJson(req, res, 200, { ok: true, orders: store.listLabOrdersByPhone(user.phone).map(enrichLabOrder) });
  }
  if (seg[1] === "me" && seg[2] === "pharmacy-orders" && method === "GET") {
    if (!user) return fail(req, res, 401, "سجل الدخول برقم جوالك لعرض طلباتك");
    return sendJson(req, res, 200, { ok: true, orders: store.listPharmacyOrdersByPhone(user.phone).map(enrichPharmacyOrder) });
  }
  if (seg[1] === "me" && seg[2] === "notifications" && method === "GET") {
    if (!user) return fail(req, res, 401, "سجل الدخول برقم جوالك لعرض إشعاراتك");
    return sendJson(req, res, 200, { ok: true, notifications: store.listNotificationsByRecipient(user.phone, q.get("limit") || 20) });
  }

  // -------------------------------------------------------------- doctors
  if (seg[1] === "doctors" && seg.length === 2 && method === "GET") {
    let list = store.listDoctors();
    const spec = q.get("spec"), area = q.get("area"), gender = q.get("gender"), insurance = q.get("insurance");
    const minRating = parseFloat(q.get("minRating") || "0");
    const maxFee = parseInt(q.get("maxFee") || "0", 10);
    const query = normalizeAr(q.get("q") || "");
    const availableToday = q.get("availableToday") === "1";
    list = list.filter((d) => {
      if (spec && spec !== "الكل" && d.spec !== spec) return false;
      if (area && d.area !== area) return false;
      if (gender && d.gender !== gender) return false;
      if (insurance === "any" && !(d.insurance || []).length) return false;
      else if (insurance && insurance !== "any" && !(d.insurance || []).includes(insurance)) return false;
      if (minRating && d.rating < minRating) return false;
      if (maxFee && d.fee > maxFee) return false;
      if (query && !normalizeAr(`${d.name} ${d.clinic} ${d.spec} ${d.area} ${(d.tags || []).join(" ")}`).includes(query)) return false;
      if (availableToday) {
        const t = availability(d, 1)[0];
        if (!t || t.date !== todayISO(0) || !t.slots.some((s) => s.available)) return false;
      }
      return true;
    });
    const sorts = { rating: (a, b) => b.rating - a.rating, reviews: (a, b) => b.reviews_count - a.reviews_count, feeAsc: (a, b) => a.fee - b.fee, feeDesc: (a, b) => b.fee - a.fee, exp: (a, b) => b.exp - a.exp };
    list.sort(sorts[q.get("sort")] || sorts.rating);
    const total = list.length;
    if (q.has("limit")) {
      const limit = Math.min(100, Math.max(1, parseInt(q.get("limit"), 10) || 20));
      const offset = Math.max(0, parseInt(q.get("offset") || "0", 10) || 0);
      list = list.slice(offset, offset + limit);
    }
    return sendJson(req, res, 200, { ok: true, count: list.length, total, doctors: list.map(publicDoctor) });
  }
  if (seg[1] === "doctors" && seg[3] === "availability" && method === "GET") {
    const d = store.getDoctor(Number(seg[2]));
    if (!d || !d.active) return fail(req, res, 404, "الطبيب غير موجود");
    const days = Math.min(14, Math.max(1, parseInt(q.get("days") || "7", 10) || 7));
    return sendJson(req, res, 200, { ok: true, doctorId: d.id, days: availability(d, days) });
  }
  if (seg[1] === "doctors" && seg[3] === "reviews" && method === "GET") {
    const d = store.getDoctor(Number(seg[2]));
    if (!d) return fail(req, res, 404, "الطبيب غير موجود");
    return sendJson(req, res, 200, { ok: true, reviews: store.listReviews(d.id) });
  }
  if (seg[1] === "doctors" && seg[3] === "reviews" && method === "POST") {
    const d = store.getDoctor(Number(seg[2]));
    if (!d || !d.active) return fail(req, res, 404, "الطبيب غير موجود");
    const phone = normalizePhone(body.phone);
    const ref = cleanStr(body.bookingRef, 20).toUpperCase();
    const rating = parseInt(body.rating, 10);
    if (!isNonEmptyStr(body.patientName, 2, 80)) return fail(req, res, 400, "أدخل اسمك");
    if (!phone) return fail(req, res, 400, "رقم جوال غير صحيح");
    if (!(rating >= 1 && rating <= 5)) return fail(req, res, 400, "التقييم يجب أن يكون من 1 إلى 5");
    if (!ref) return fail(req, res, 400, "أدخل الرقم المرجعي للحجز (يظهر بعد الحجز) للتقييم الموثّق");
    const appt = store.getAppointmentByRef(ref);
    if (!appt || appt.doctor_id !== d.id || appt.phone !== phone || appt.status === "cancelled")
      return fail(req, res, 403, "لا يوجد حجز مطابق لهذا الرقم والجوال لدى هذا الطبيب");
    if (!(appt.status === "completed" || appt.date < todayISO(0)))
      return fail(req, res, 403, "يمكن التقييم بعد إتمام الزيارة لدى الطبيب");
    if (rateLimited("review:" + ipOf(req), 10, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    if (store.reviewByRef(ref)) return fail(req, res, 409, "سبق تقييم هذا الحجز");
    const review = store.addReview({ doctorId: d.id, patientName: cleanStr(body.patientName, 80), rating, comment: cleanStr(body.comment, 500), bookingRef: ref });
    const count = d.reviews_count + 1;
    const avg = Math.round(((d.rating * d.reviews_count + rating) / count) * 10) / 10;
    store.updateDoctorRating(d.id, avg, count);
    return sendJson(req, res, 201, { ok: true, review, doctorRating: avg, reviewsCount: count });
  }
  if (seg[1] === "doctors" && seg.length === 3 && method === "GET") {
    const d = store.getDoctor(Number(seg[2]));
    if (!d || !d.active) return fail(req, res, 404, "الطبيب غير موجود");
    return sendJson(req, res, 200, { ok: true, doctor: publicDoctor(d), reviews: store.listReviews(d.id), availability: availability(d, 7) });
  }

  // ------------------------------------------------------------ bookings
  // POST /api/bookings/hold — reserve a slot for 15 minutes while completing the form
  if (seg[1] === "bookings" && seg[2] === "hold" && method === "POST") {
    if (rateLimited("hold:" + ipOf(req), 20, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const d = store.getDoctor(parseInt(body.doctorId, 10));
    if (!d || !d.active) return fail(req, res, 404, "الطبيب غير موجود");
    const phone = normalizePhone(body.phone);
    const date = cleanStr(body.date, 10), slot = cleanStr(body.slot, 20);
    if (!phone) return fail(req, res, 400, "رقم جوال غير صحيح");
    if (store.isPhoneBlocked(phone)) return fail(req, res, 403, "هذا الرقم محظور من الخدمة — تواصل مع الإدارة لمراجعة الحظر");
    if (!daysAhead(date, bookingWindowDays(d))) return fail(req, res, 400, "التاريخ خارج النطاق المتاح");
    const dt = parseISODate(date);
    if ((d.holidays || []).includes(date) || !(d.workdays || []).includes(dt.getDay())) return fail(req, res, 400, "العيادة مغلقة هذا اليوم");
    if (!effectiveSlots(d, dt.getDay()).includes(slot)) return fail(req, res, 400, "وقت غير متاح لدى هذا الطبيب");
    if ((d.blocked_slots || []).some((b) => b.date === date && b.slot === slot)) return fail(req, res, 400, "هذا الوقت محظور");
    if (date === todayISO(0)) { const h = slotHour(slot); if (h !== null && h <= adenHour()) return fail(req, res, 400, "هذا الوقت مضى اليوم"); }
    const countsH = store.slotCounts(d.id, date, slot, phone);
    if (countsH.appts + countsH.holds >= capacityOf(d)) return fail(req, res, 409, "الوقت ممتلئ في هذا الموعد", "SLOT_TAKEN");
    store.deleteHoldsFor(d.id, date, slot, phone); // renew own hold
    const tok = newToken();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    store.clearExpiredHolds();
    store.createHold({ tokenHash: sha256(tok), doctorId: d.id, date, slot, phone, expiresAt });
    return sendJson(req, res, 201, { ok: true, holdToken: tok, expiresAt, expiresInMin: 15 });
  }
  if (seg[1] === "bookings" && method === "POST") {
    if (rateLimited("book:" + ipOf(req), 30, 10 * 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const doctorId = parseInt(body.doctorId, 10);
    const d = store.getDoctor(doctorId);
    if (!d || !d.active) return fail(req, res, 404, "الطبيب غير موجود");
    const phone = normalizePhone(user && body.phone ? body.phone : body.phone);
    const date = cleanStr(body.date, 10);
    const slot = cleanStr(body.slot, 20);
    if (!isNonEmptyStr(body.patientName, 2, 80)) return fail(req, res, 400, "أدخل اسم المريض (حرفان على الأقل)");
    if (!phone) return fail(req, res, 400, "رقم جوال يمني غير صحيح — 9 أرقام تبدأ بـ 7 (أو بصيغة +967)");
    if (store.isPhoneBlocked(phone)) return fail(req, res, 403, "هذا الرقم محظور من الخدمة — تواصل مع الإدارة لمراجعة الحظر");
    if (!daysAhead(date, bookingWindowDays(d))) return fail(req, res, 400, `التاريخ يجب أن يكون خلال ${bookingWindowDays(d)} يوماً قادمة`);
    const dt = parseISODate(date);
    if ((d.holidays || []).includes(date)) return fail(req, res, 400, "الطبيب في إجازة هذا اليوم");
    if (!(d.workdays || []).includes(dt.getDay())) return fail(req, res, 400, "العيادة مغلقة هذا اليوم (يوم عطلة للطبيب)");
    if (!effectiveSlots(d, dt.getDay()).includes(slot)) return fail(req, res, 400, "وقت غير متاح لدى هذا الطبيب");
    if ((d.blocked_slots || []).some((b) => b.date === date && b.slot === slot)) return fail(req, res, 400, "هذا الوقت محظور لدى العيادة (إجازة/حظر) — اختر وقتاً آخر");
    if (date === todayISO(0)) { const h = slotHour(slot); if (h !== null && h <= adenHour()) return fail(req, res, 400, "هذا الوقت مضى اليوم، اختر وقتاً لاحقاً"); }
    // Service selection (price/duration) + payment method
    const services = d.services || [];
    let serviceName = "", price = d.fee;
    if (body.serviceName !== undefined || body.serviceIndex !== undefined) {
      let svc = null;
      if (body.serviceName) svc = services.find((s) => s.name === cleanStr(body.serviceName, 60));
      else { const idx = parseInt(body.serviceIndex, 10); if (idx >= 0) svc = services[idx]; }
      if (!svc) return fail(req, res, 400, "الخدمة المختارة غير موجودة لدى هذا الطبيب");
      serviceName = svc.name; price = svc.price;
    } else if (services.length) { serviceName = services[0].name; price = services[0].price; }
    const consultationType = body.consultationType === undefined ? "clinic" : cleanStr(body.consultationType, 20);
    if (!["clinic", "video", "phone"].includes(consultationType)) return fail(req, res, 400, "نوع استشارة غير صالح");
    if (consultationType !== "clinic" && !(d.teleconsult || []).includes(consultationType)) return fail(req, res, 400, "هذا الطبيب لا يقدم هذه الاستشارة عن بُعد حالياً — اختر في العيادة");
    const paymentMethod = body.paymentMethod === undefined ? "cash" : cleanStr(body.paymentMethod, 20);
    if (!["cash", "wallet", "card"].includes(paymentMethod)) return fail(req, res, 400, "طريقة الدفع غير صالحة");
    // Insurance (Phase L2): type must be accepted by the doctor; optional coverage % reduces the payable price.
    const insuranceType = body.insuranceType === undefined ? "" : cleanStr(body.insuranceType, 20);
    if (insuranceType && !INSURANCE_TYPES.includes(insuranceType)) return fail(req, res, 400, "نوع تأمين غير صالح");
    if (insuranceType && !(d.insurance || []).includes(insuranceType)) return fail(req, res, 400, "هذا الطبيب لا يقبل هذا النوع من التأمين — اختر «بدون تأمين» أو نوعاً مقبولاً لديه");
    const fullPrice = price;
    const covMap = d.insurance_coverage || {};
    const covPct = insuranceType ? Math.min(100, Math.max(0, parseInt(covMap[insuranceType], 10) || 0)) : 0;
    if (covPct > 0) price = Math.round(fullPrice * (100 - covPct) / 100);
    // Hold + capacity enforcement: other patients' holds/appointments fill the slot up to capacity_per_slot.
    let holdRow = null;
    if (body.holdToken) {
      holdRow = store.getHold(sha256(cleanStr(body.holdToken, 80)));
      if (!holdRow || holdRow.expires_at <= new Date().toISOString() || holdRow.doctor_id !== d.id || holdRow.date !== date || holdRow.slot !== slot || holdRow.phone !== phone)
        return fail(req, res, 409, "انتهى الحجز المؤقت لهذا الوقت أو لا يطابقه — أعد اختيار الوقت", "HOLD_INVALID");
    }
    const counts = store.slotCounts(d.id, date, slot, phone);
    if (holdRow) { if (counts.appts >= capacityOf(d)) return fail(req, res, 409, "عذراً، امتلأ هذا الوقت للتو — اختر وقتاً آخر", "SLOT_TAKEN"); }
    else if (counts.appts >= capacityOf(d)) return fail(req, res, 409, "عذراً، تم حجز هذا الوقت للتو — اختر وقتاً آخر", "SLOT_TAKEN");
    else if (counts.appts + counts.holds >= capacityOf(d)) return fail(req, res, 409, "الوقت محجوز مؤقتاً لمريض آخر — اختر وقتاً آخر أو انتظر دقائق", "SLOT_HELD");
    let ref = bookingRef();
    let appt;
    for (let tries = 0; tries < 5; tries++) {
      try { appt = store.createAppointment({ ref, doctorId: d.id, patientName: cleanStr(body.patientName, 80), phone, notes: cleanStr(body.notes, 500), date, slot, price, fullPrice, insuranceType, serviceName, paymentMethod, consultationType }); break; }
      catch (e) {
        if (e.code === "SLOT_TAKEN") return fail(req, res, 409, "عذراً، تم حجز هذا الوقت للتو — اختر وقتاً آخر", "SLOT_TAKEN");
        if (tries === 4) throw e;
        ref = bookingRef();
      }
    }
    if (holdRow) store.deleteHold(holdRow.token_hash);
    notify(ref, "created", appt, d);
    return sendJson(req, res, 201, { ok: true, appointment: enrichAppointment(appt) });
  }

  if (seg[1] === "appointments") {
    // GET /api/appointments/:ref?phone=
    if (seg.length === 3 && method === "GET") {
      if (rateLimited("lookup:" + ipOf(req), 20, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
      const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
      const phone = normalizePhone(q.get("phone") || "");
      if (!appt || !phone || appt.phone !== phone) return fail(req, res, 404, "الحجز غير موجود أو بيانات التحقق غير مطابقة");
      return sendJson(req, res, 200, { ok: true, appointment: enrichAppointment(appt) });
    }
    // PATCH /api/appointments/:ref/status
    if (seg.length === 4 && seg[3] === "status" && method === "PATCH") {
      if (rateLimited("status:" + ipOf(req), 30, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
      const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
      if (!appt) return fail(req, res, 404, "الحجز غير موجود");
      const to = cleanStr(body.status, 20);
      const transitions = { pending: ["confirmed", "cancelled", "no_show"], confirmed: ["completed", "cancelled", "no_show"] };
      if (!(transitions[appt.status] || []).includes(to)) return fail(req, res, 409, `لا يمكن نقل الحجز من «${appt.status}» إلى «${to}»`);
      const phone = normalizePhone(body.phone || "");
      const isOwner = (user && user.phone === appt.phone) || (phone && phone === appt.phone);
      const isDoctorOwn = user && (user.role === "doctor" || user.role === "secretary") && user.doctor_id === appt.doctor_id;
      const isClinicOwn = isDoctorOwn || (user && user.role === "secretary" && user.doctor_id === appt.doctor_id);
      const isAdmin = user && user.role === "admin";
      if (to === "cancelled") { if (!isOwner && !isClinicOwn && !isAdmin) return fail(req, res, 403, "غير مصرّح بإلغاء هذا الحجز"); }
      else if (!isClinicOwn && !isAdmin) return fail(req, res, 403, "تحديث حالة الحجز للعيادة أو الإدارة فقط");
      if (body.paymentStatus !== undefined) {
        if (!isDoctorOwn && !isAdmin) return fail(req, res, 403, "تحديث حالة الدفع للطبيب أو الإدارة فقط");
        if (!["unpaid", "paid_at_clinic", "paid_online"].includes(body.paymentStatus)) return fail(req, res, 400, "حالة دفع غير صالحة");
      }
      store.setAppointmentStatus(appt.ref, to);
      audit(user, "appointment.status", "appointment", appt.ref, `${appt.status} -> ${to}`);
      if (body.paymentStatus) store.updateAppointmentPayment(appt.ref, body.paymentStatus, ["cash", "wallet", "card"].includes(body.paymentMethod) ? body.paymentMethod : undefined);
      const updated = store.getAppointmentByRef(appt.ref);
      const d = store.getDoctor(appt.doctor_id);
      if (d) notify(appt.ref, to === "cancelled" ? "cancelled" : to === "no_show" ? "no_show" : "status", updated, d);
      if (d && to === "cancelled") notifyWaitlist(d, appt.date, appt.slot);
      return sendJson(req, res, 200, { ok: true, appointment: enrichAppointment(updated) });
    }
    // GET /api/appointments/:ref/call-link?phone= — secure video-call room link (Phase I3)
    if (seg.length === 4 && seg[3] === "call-link" && method === "GET") {
      const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
      if (!appt) return fail(req, res, 404, "الحجز غير موجود");
      if (appt.consultation_type !== "video") return fail(req, res, 400, "هذا الحجز ليس مكالمة فيديو");
      if (appt.status !== "confirmed") return fail(req, res, 409, "تتوفر غرفة المكالمة بعد تأكيد العيادة للحجز");
      const phone = normalizePhone(q.get("phone") || "");
      const isPatient = (user && user.phone === appt.phone) || (phone && phone === appt.phone);
      const isClinic = user && (user.role === "doctor" || user.role === "secretary") && user.doctor_id === appt.doctor_id;
      if (!isPatient && !isClinic && !(user && user.role === "admin")) return fail(req, res, 403, "غير مصرّح بالحصول على رابط المكالمة");
      return sendJson(req, res, 200, { ok: true, url: `/call/${appt.ref}?k=${callToken(appt.ref)}`, room: callRoom(appt.ref), date: appt.date, slot: appt.slot });
    }
  }

  // ---- appointment thread: secure messages + visit documents ----
  const threadAccess = (appt, phoneRaw) => {
    const phone = normalizePhone(phoneRaw || "");
    return {
      owner: (user && user.phone === appt.phone) || (phone && phone === appt.phone),
      doctorOwn: !!(user && (user.role === "doctor" || user.role === "secretary") && user.doctor_id === appt.doctor_id),
      admin: !!(user && user.role === "admin"),
    };
  };
  const canAccessThread = (appt, phoneRaw) => { const a = threadAccess(appt, phoneRaw); return a.owner || a.doctorOwn || a.admin; };
  if (seg[1] === "appointments" && seg[3] === "thread" && method === "GET") {
    if (rateLimited("lookup:" + ipOf(req), 20, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!appt) return fail(req, res, 404, "الحجز غير موجود");
    const acc = threadAccess(appt, q.get("phone"));
    if (!(acc.owner || acc.doctorOwn || acc.admin)) return fail(req, res, 403, "غير مصرّح بعرض هذه المحادثة");
    if (acc.doctorOwn || acc.admin) store.markMessagesReadByDoctor(appt.ref);
    else if (acc.owner) store.markMessagesReadByPatient(appt.ref);
    const docs = store.listDocuments(appt.ref).map(({ storage_key, ...rest }) => rest);
    return sendJson(req, res, 200, { ok: true, appointment: enrichAppointment(appt), messages: store.listMessages(appt.ref), documents: docs });
  }
  if (seg[1] === "appointments" && seg[3] === "messages" && method === "POST") {
    if (rateLimited("msg:" + ipOf(req), 30, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!appt) return fail(req, res, 404, "الحجز غير موجود");
    const acc = threadAccess(appt, body.phone);
    if (!(acc.owner || acc.doctorOwn || acc.admin)) return fail(req, res, 403, "غير مصرّح بالمراسلة على هذا الحجز");
    if (appt.status === "cancelled") return fail(req, res, 409, "الحجز ملغي — المراسلة مغلقة");
    const text = cleanStr(body.body, 2000);
    if (text.length < 1) return fail(req, res, 400, "اكتب نص الرسالة");
    const senderRole = acc.doctorOwn ? "doctor" : (acc.admin ? "admin" : "patient");
    const msg = store.addMessage({ ref: appt.ref, senderRole, senderPhone: user ? user.phone : appt.phone, body: text });
    const doc = store.getDoctor(appt.doctor_id);
    if (doc && senderRole === "patient" && doc.whatsapp)
      sendNotification(appt.ref, "message-clinic", { channel: "whatsapp", recipient: doc.whatsapp, message: `لديك رسالة جديدة من ${appt.patient_name} بخصوص الحجز ${appt.ref} — افتح لوحتك للرد داخل طبيبي عدن.` });
    if (senderRole !== "patient")
      sendNotification(appt.ref, "message-patient", { channel: "whatsapp", recipient: appt.phone, message: `وصلتك رسالة من عيادة ${doc ? doc.name : ""} بخصوص حجزك ${appt.ref} — افتح طبيبي عدن لقراءتها.` });
    return sendJson(req, res, 201, { ok: true, message: msg });
  }
  if (seg[1] === "appointments" && seg[3] === "documents" && method === "POST") {
    if (rateLimited("msg:" + ipOf(req), 30, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!appt) return fail(req, res, 404, "الحجز غير موجود");
    if (!canAccessThread(appt, body.phone)) return fail(req, res, 403, "غير مصرّح برفع ملفات لهذا الحجز");
    const mimeOk = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };
    const ext = mimeOk[body.mime];
    if (!ext) return fail(req, res, 400, "الصيغ المسموحة: PDF أو PNG أو JPG");
    let buf;
    try { buf = Buffer.from(String(body.dataBase64 || ""), "base64"); } catch { return fail(req, res, 400, "بيانات الملف غير صالحة"); }
    if (!buf.length || buf.length > 2 * 1024 * 1024) return fail(req, res, 400, "حجم الملف يجب أن يكون بين 1 بايت و2 ميجابايت");
    const magicOk = ext === "pdf" ? buf.subarray(0, 4).toString() === "%PDF"
      : ext === "png" ? buf.subarray(0, 4).toString("hex") === "89504e47"
      : buf.subarray(0, 3).toString("hex") === "ffd8ff";
    if (!magicOk) return fail(req, res, 400, "محتوى الملف لا يطابق صيغته المعلنة");
    const key = crypto.randomUUID() + "." + ext;
    const dir = path.join(__dirname, "data", "uploads");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, key), buf);
    const docRec = store.addDocument({ ref: appt.ref, patientName: appt.patient_name, fileName: cleanStr(body.fileName, 100) || key, mime: body.mime, size: buf.length, storageKey: key });
    const doc = store.getDoctor(appt.doctor_id);
    if (doc && doc.whatsapp) sendNotification(appt.ref, "message-clinic", { channel: "whatsapp", recipient: doc.whatsapp, message: `رُفع مستند جديد على الحجز ${appt.ref} (${appt.patient_name}) — افتح لوحتك لعرضه.` });
    const { storage_key, ...pub } = docRec;
    return sendJson(req, res, 201, { ok: true, document: pub });
  }
  if (seg[1] === "documents" && seg[2] && method === "GET") {
    if (rateLimited("lookup:" + ipOf(req), 20, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const docRec = store.getDocument(parseInt(seg[2], 10));
    if (!docRec) return fail(req, res, 404, "المستند غير موجود");
    const appt = store.getAppointmentByRef(docRec.appointment_ref);
    if (!appt || !canAccessThread(appt, q.get("phone"))) return fail(req, res, 403, "غير مصرّح بتنزيل هذا المستند");
    const filePath = path.join(__dirname, "data", "uploads", path.basename(docRec.storage_key));
    if (!fs.existsSync(filePath)) return fail(req, res, 404, "الملف المخزن غير موجود");
    res.writeHead(200, {
      "Content-Type": docRec.mime, "Content-Length": docRec.size, "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(docRec.file_name)}`,
    });
    return fs.createReadStream(filePath).pipe(res);
  }

  // ---- online payments via a generic signed-webhook provider ----
  if (seg[1] === "payments" && seg[2] === "initiate" && method === "POST") {
    if (rateLimited("pay:" + ipOf(req), 10, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    if (process.env.DISABLE_ONLINE_PAY === "true") return fail(req, res, 503, "الدفع الإلكتروني متوقف حالياً — الدفع عند الحضور في العيادة", "PAYMENTS_DISABLED");
    const appt = store.getAppointmentByRef(cleanStr(body.ref, 20).toUpperCase());
    if (!appt) return fail(req, res, 404, "الحجز غير موجود");
    const acc = threadAccess(appt, body.phone);
    if (!(acc.owner || acc.doctorOwn || acc.admin)) return fail(req, res, 403, "غير مصرّح بالدفع عن هذا الحجز");
    if (appt.payment_status === "paid_online" || appt.payment_status === "paid_at_clinic") return fail(req, res, 409, "الكشفية مسددة أصلاً");
    if (!(appt.price > 0)) return fail(req, res, 400, "لا توجد رسوم مستحقة على هذا الحجز");
    if (!process.env.PAYMENT_WEBHOOK_URL) return fail(req, res, 503, "الدفع الإلكتروني غير مفعّل بعد — ادفع عند الحضور في العيادة", "PAYMENT_NOT_CONFIGURED");
    const methodPay = cleanStr(body.method, 20) || "wallet";
    if (!["wallet", "card"].includes(methodPay)) return fail(req, res, 400, "طريقة دفع غير صالحة");
    const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0];
    const callbackUrl = process.env.PAYMENT_CALLBACK_URL || `${proto}://${req.headers.host}/api/payments/callback`;
    let providerRes;
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 5000);
      const r = await fetch(process.env.PAYMENT_WEBHOOK_URL, {
        method: "POST", headers: { "Content-Type": "application/json", ...(process.env.PAYMENT_WEBHOOK_TOKEN ? { Authorization: `Bearer ${process.env.PAYMENT_WEBHOOK_TOKEN}` } : {}) },
        body: JSON.stringify({ appointmentRef: appt.ref, amount: appt.price, currency: "YER", method: methodPay, phone: appt.phone, callbackUrl }), signal: ctl.signal });
      clearTimeout(t);
      providerRes = await r.json().catch(() => ({}));
      if (!r.ok || !providerRes.checkoutUrl) return fail(req, res, 502, "خدمة بوابة الدفع غير متاحة حالياً");
    } catch { return fail(req, res, 502, "تعذر الاتصال ببوابة الدفع"); }
    const rec = store.createPayment({ ref: appt.ref, provider: process.env.PAYMENT_PROVIDER || "generic", providerRef: providerRes.providerRef || null, method: methodPay, amount: appt.price, currency: "YER", status: "pending" });
    return sendJson(req, res, 200, { ok: true, checkoutUrl: providerRes.checkoutUrl, paymentId: rec.id, providerRef: providerRes.providerRef || null, amount: appt.price });
  }
  if (seg[1] === "payments" && seg[2] === "callback" && method === "POST") {
    const secret = process.env.PAYMENT_WEBHOOK_SECRET || "";
    if (!secret && IS_PROD) return fail(req, res, 503, "ويبهوك الدفع غير مُهيأ (PAYMENT_WEBHOOK_SECRET مفقود) — رُفض لسلامة الدفع");
    if (secret) {
      const sig = String(req.headers["x-webhook-signature"] || "");
      const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req._rawBody || "").digest("hex");
      const a = Buffer.from(sig), b = Buffer.from(expected);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return fail(req, res, 401, "توقيع الويبهوك غير صالح");
    }
    const pref = cleanStr(body.providerRef, 100);
    const pay = pref ? store.getPaymentByProviderRef(pref) : null;
    if (!pay) return fail(req, res, 404, "عملية الدفع غير موجودة");
    const st = cleanStr(body.status, 20);
    if (st === "paid") {
      store.setPaymentStatus(pay.id, "paid");
      store.updateAppointmentPayment(pay.appointment_ref, "paid_online", pay.method);
    } else if (["failed", "cancelled"].includes(st)) {
      store.setPaymentStatus(pay.id, st);
    } else return fail(req, res, 400, "حالة غير صالحة");
    return sendJson(req, res, 200, { ok: true, paymentId: pay.id, status: st });
  }

  // PATCH /api/appointments/:ref/reschedule {date,slot,phone?}
  if (seg[1] === "appointments" && seg[3] === "reschedule" && method === "PATCH") {
    if (rateLimited("status:" + ipOf(req), 30, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!appt) return fail(req, res, 404, "الحجز غير موجود");
    if (!["pending", "confirmed"].includes(appt.status)) return fail(req, res, 409, "لا يمكن تعديل موعد بحالة «" + appt.status + "»");
    const phone = normalizePhone(body.phone || "");
    const isOwner = (user && user.phone === appt.phone) || (phone && phone === appt.phone);
    const isDoctorOwn = user && user.role === "doctor" && user.doctor_id === appt.doctor_id;
    const isAdmin = user && user.role === "admin";
    if (!isOwner && !isDoctorOwn && !isAdmin) return fail(req, res, 403, "غير مصرّح بتعديل هذا الحجز");
    const d = store.getDoctor(appt.doctor_id);
    if (!d || !d.active) return fail(req, res, 404, "الطبيب غير موجود");
    const date = cleanStr(body.date, 10), slot = cleanStr(body.slot, 20);
    if (!daysAhead(date, bookingWindowDays(d))) return fail(req, res, 400, `التاريخ يجب أن يكون خلال ${bookingWindowDays(d)} يوماً قادمة`);
    const dt = parseISODate(date);
    if ((d.holidays || []).includes(date)) return fail(req, res, 400, "الطبيب في إجازة هذا اليوم");
    if (!(d.workdays || []).includes(dt.getDay())) return fail(req, res, 400, "العيادة مغلقة هذا اليوم");
    if (!effectiveSlots(d, dt.getDay()).includes(slot)) return fail(req, res, 400, "وقت غير متاح لدى هذا الطبيب");
    if ((d.blocked_slots || []).some((b) => b.date === date && b.slot === slot)) return fail(req, res, 400, "هذا الوقت محظور لدى العيادة");
    if (date === todayISO(0)) { const h = slotHour(slot); if (h !== null && h <= adenHour()) return fail(req, res, 400, "هذا الوقت مضى اليوم"); }
    if (date === appt.date && slot === appt.slot) return fail(req, res, 400, "اختر وقتاً مختلفاً عن الحالي");
    const oldDate = appt.date, oldSlot = appt.slot;
    let updated;
    try { updated = store.rescheduleAppointment(appt.ref, date, slot); }
    catch (e) { if (e.code === "SLOT_TAKEN") return fail(req, res, 409, "الوقت الجديد محجوز للتو — اختر وقتاً آخر", "SLOT_TAKEN"); throw e; }
    notify(appt.ref, "rescheduled", updated, d);
    notifyWaitlist(d, oldDate, oldSlot);
    return sendJson(req, res, 200, { ok: true, appointment: enrichAppointment(updated) });
  }

  // -------------------------------------------------------------- waitlist
  if (seg[1] === "waitlist" && seg.length === 2 && method === "POST") {
    if (rateLimited("wait:" + ipOf(req), 10, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const d = store.getDoctor(parseInt(body.doctorId, 10));
    if (!d || !d.active) return fail(req, res, 404, "الطبيب غير موجود");
    const phone = normalizePhone(body.phone);
    const date = cleanStr(body.date, 10), slot = cleanStr(body.slot, 20);
    if (!isNonEmptyStr(body.patientName, 2, 80)) return fail(req, res, 400, "أدخل اسم المريض");
    if (!phone) return fail(req, res, 400, "رقم جوال يمني غير صحيح");
    if (!daysAhead(date, MAX_BOOKING_DAYS)) return fail(req, res, 400, "التاريخ خارج النطاق المتاح");
    if (slot && !(d.slots || []).includes(slot)) return fail(req, res, 400, "الوقت المفضل غير متاح لدى هذا الطبيب");
    const dup = store.listWaitlistByPhone(phone).some((w) => w.doctor_id === d.id && w.date === date && w.slot === slot && w.status === "waiting");
    if (dup) return fail(req, res, 409, "أنت مسجل أصلاً في قائمة انتظار هذا اليوم/الوقت");
    const entry = store.addWaitlistEntry({ doctorId: d.id, patientName: cleanStr(body.patientName, 80), phone, date, slot });
    return sendJson(req, res, 201, { ok: true, entry });
  }
  if (seg[1] === "waitlist" && seg.length === 2 && method === "GET") {
    if (rateLimited("lookup:" + ipOf(req), 20, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const phone = normalizePhone(q.get("phone") || (user ? user.phone : ""));
    if (!phone) return fail(req, res, 400, "أدخل رقم الجوال");
    return sendJson(req, res, 200, { ok: true, entries: store.listWaitlistByPhone(phone) });
  }
  if (seg[1] === "waitlist" && seg[2] === "remove" && method === "POST") {
    const phone = normalizePhone(body.phone || (user ? user.phone : ""));
    const id = parseInt(body.id, 10);
    if (!phone || !id) return fail(req, res, 400, "بيانات ناقصة");
    if (!store.removeWaitlistEntry(id, phone)) return fail(req, res, 404, "الإدخال غير موجود");
    return sendJson(req, res, 200, { ok: true });
  }

  // ------------------------------------------------- doctor / admin panels
  const needRole = (roles, msg) => {
    if (!user) { fail(req, res, 401, "سجل الدخول أولاً"); return false; }
    if (!roles.includes(user.role)) { fail(req, res, 403, msg || "غير مصرّح"); return false; }
    return true;
  };
  // ------------------------------------------------- Phase F: action links, family, sample tracking
  if (seg[1] === "action" && seg[2] && method === "GET" && !seg[3]) {
    const v = verifyActionToken(seg[2]);
    if (!v) return fail(req, res, 401, "رابط غير صالح أو منتهٍ — افتح التطبيق وسجّل الدخول");
    let summary = null;
    if (v.t === "appt") { const a = store.getAppointmentByRef(v.r); if (a) summary = { type: "appt", ref: a.ref, status: a.status, title: "حجز طبيب", detail: `${a.date} الساعة ${a.slot}` }; }
    else if (v.t === "lab") { const o = store.getLabOrderByRef(v.r); if (o) summary = { type: "lab", ref: o.ref, status: o.status, title: "طلب تحاليل", detail: `${o.date} الساعة ${o.slot}` }; }
    else if (v.t === "pharm") { const o = store.getPharmacyOrderByRef(v.r); if (o) summary = { type: "pharm", ref: o.ref, status: o.status, title: "طلب دواء", detail: o.delivery_method === "delivery" ? "توصيل منزلي" : "استلام من الفرع" }; }
    if (!summary) return fail(req, res, 404, "الطلب المرتبط بهذا الرابط غير موجود");
    return sendJson(req, res, 200, { ok: true, ...summary });
  }
  if (seg[1] === "action" && seg[2] && seg[3] === "cancel" && method === "POST") {
    if (rateLimited("action:" + ipOf(req), 10, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const v = verifyActionToken(seg[2]);
    if (!v) return fail(req, res, 401, "رابط غير صالح أو منتهٍ — افتح التطبيق وسجّل الدخول");
    if (v.t === "appt") {
      const a = store.getAppointmentByRef(v.r);
      if (!a) return fail(req, res, 404, "الحجز غير موجود");
      if (a.status === "cancelled") return fail(req, res, 409, "هذا الحجز ملغي أصلاً");
      if (a.status === "completed") return fail(req, res, 409, "لا يمكن إلغاء حجز مكتمل");
      store.setAppointmentStatus(a.ref, "cancelled");
      audit(user, "appointment.cancel.link", "appointment", a.ref, "cancelled via signed WhatsApp link");
      const d = store.getDoctor(a.doctor_id);
      const updated = store.getAppointmentByRef(a.ref);
      if (d) { notify(a.ref, "cancelled", updated, d); notifyWaitlist(d, a.date, a.slot); }
      return sendJson(req, res, 200, { ok: true, ref: a.ref, status: "cancelled" });
    }
    if (v.t === "lab") {
      const o = store.getLabOrderByRef(v.r);
      if (!o) return fail(req, res, 404, "طلب التحاليل غير موجود");
      if (["completed", "cancelled"].includes(o.status)) return fail(req, res, 409, "هذا الطلب مغلق نهائياً");
      store.setLabOrderStatus(o.ref, "cancelled");
      audit(user, "laborder.cancel.link", "lab_order", o.ref, "cancelled via signed WhatsApp link");
      const lab = store.getLab(o.lab_id);
      if (lab && lab.whatsapp) sendNotification(o.ref, "lab-status", { channel: "whatsapp", recipient: lab.whatsapp, message: `أُلغي طلب التحاليل ${o.ref} (${o.patient_name}) من المريض برابط الإلغاء.` });
      return sendJson(req, res, 200, { ok: true, ref: o.ref, status: "cancelled" });
    }
    if (v.t === "pharm") {
      const o = store.getPharmacyOrderByRef(v.r);
      if (!o) return fail(req, res, 404, "طلب الدواء غير موجود");
      if (["delivered", "cancelled"].includes(o.status)) return fail(req, res, 409, "هذا الطلب مغلق نهائياً");
      store.setPharmacyOrderStatus(o.ref, "cancelled");
      audit(user, "pharmacyorder.cancel.link", "pharmacy_order", o.ref, "cancelled via signed WhatsApp link");
      const pharm = store.getPharmacy(o.pharmacy_id);
      if (pharm && pharm.whatsapp) sendNotification(o.ref, "pharmacy-status", { channel: "whatsapp", recipient: pharm.whatsapp, message: `أُلغي طلب الدواء ${o.ref} (${o.patient_name}) من المريض برابط الإلغاء.` });
      return sendJson(req, res, 200, { ok: true, ref: o.ref, status: "cancelled" });
    }
    return fail(req, res, 400, "نوع رابط غير معروف");
  }
  if (seg[1] === "me" && seg[2] === "family" && method === "GET") {
    if (!user) return fail(req, res, 401, "سجل الدخول برقم جوالك لإدارة أفراد عائلتك");
    return sendJson(req, res, 200, { ok: true, members: store.listFamilyMembers(user.phone) });
  }
  if (seg[1] === "me" && seg[2] === "family" && method === "POST") {
    if (!user) return fail(req, res, 401, "سجل الدخول برقم جوالك لإدارة أفراد عائلتك");
    const name = cleanStr(body.name, 80);
    if (name.length < 2) return fail(req, res, 400, "أدخل اسم فرد العائلة");
    const member = store.addFamilyMember(user.phone, name, cleanStr(body.relation, 30) || "أخرى");
    return sendJson(req, res, 201, { ok: true, member });
  }
  if (seg[1] === "me" && seg[2] === "family" && seg[3] && method === "DELETE") {
    if (!user) return fail(req, res, 401, "سجل الدخول برقم جوالك لإدارة أفراد عائلتك");
    if (!store.deleteFamilyMember(parseInt(seg[3], 10), user.phone)) return fail(req, res, 404, "فرد العائلة غير موجود");
    return sendJson(req, res, 200, { ok: true });
  }
  if (seg[1] === "lab-orders" && seg[2] && seg[3] === "sample" && method === "PATCH") {
    const order = store.getLabOrderByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب التحاليل غير موجود");
    const isLab = user && ((user.role === "lab" && user.lab_id === order.lab_id) || user.role === "admin");
    if (!isLab) return fail(req, res, 403, "تتبع العينة من المختبر صاحب الطلب فقط");
    const sampleStatus = cleanStr(body.sampleStatus, 20);
    if (!["received", "in_analysis", "ready"].includes(sampleStatus)) return fail(req, res, 400, "حالة عينة غير صالحة");
    store.setLabSampleStatus(order.ref, sampleStatus);
    audit(user, "laborder.sample", "lab_order", order.ref, `sample -> ${sampleStatus}`);
    const lab = store.getLab(order.lab_id);
    const label = { received: "تم استلام العينة في المختبر", in_analysis: "العينة قيد التحليل الآن", ready: "التحليل جاهز — التقرير في التطبيق" }[sampleStatus];
    sendNotification(order.ref, "lab-sample", { channel: "whatsapp", recipient: order.phone, message: `تحديث عينة طلبك ${order.ref} لدى ${lab ? lab.name : "المختبر"}: ${label}.` });
    return sendJson(req, res, 200, { ok: true, order: enrichLabOrder(store.getLabOrderByRef(order.ref)) });
  }

  // ------------------------------------------------- Phase E: results, inventory, ratings
  // Medicines: public availability search across pharmacies
  if (seg[1] === "medicines" && seg.length === 2 && method === "GET") {
    const term = cleanStr(q.get("q") || "", 80);
    const pharmacyId = parseInt(q.get("pharmacyId") || "0", 10) || null;
    if (term.length < 1) return sendJson(req, res, 200, { ok: true, count: 0, medicines: [] });
    const meds = store.searchMedicines(term, pharmacyId).map((m) => {
      const ph = store.getPharmacy(m.pharmacy_id);
      return { ...enrichMedicine(m), pharmacyName: ph ? ph.name : "", pharmacyArea: ph ? ph.area : "", pharmacyPhone: ph ? ph.phone : "" };
    });
    return sendJson(req, res, 200, { ok: true, count: meds.length, medicines: meds });
  }
  if (seg[1] === "pharmacies" && seg[2] && seg[3] === "medicines" && method === "GET") {
    const pharm = store.getPharmacy(parseInt(seg[2], 10));
    if (!pharm || !pharm.active) return fail(req, res, 404, "الصيدلية غير موجودة");
    const isOwner = user && ((user.role === "pharmacy" && user.pharmacy_id === pharm.id) || user.role === "admin");
    const includeAll = isOwner && q.get("all") === "1";
    const meds = store.listMedicinesForPharmacy(pharm.id, includeAll).map((m) => enrichMedicine(m, includeAll));
    return sendJson(req, res, 200, { ok: true, pharmacyId: pharm.id, count: meds.length, medicines: meds });
  }
  if (seg[1] === "pharmacy" && seg[2] === "medicines" && method === "POST") {
    if (!needRole(["pharmacy", "admin"], "هذه الصلاحية للصيدليات والإدارة")) return;
    if (user.pharmacy_staff) return fail(req, res, 403, "إدارة المخزون والأدوية لمالك الصيدلية فقط");
    const pharmacyId = user.role === "admin" ? parseInt(body.pharmacyId || "0", 10) : user.pharmacy_id;
    const pharm = pharmacyId ? store.getPharmacy(pharmacyId) : null;
    if (!pharm) return fail(req, res, 404, "الصيدلية غير موجودة");
    const v = validateMedicineFields(body);
    if (v.error) return fail(req, res, 400, v.error);
    if (!v.fields.name) return fail(req, res, 400, "اسم الدواء مطلوب");
    const med = store.insertMedicine({
      pharmacyId: pharm.id, name: v.fields.name, genericName: v.fields.genericName || "", strength: v.fields.strength || "",
      form: v.fields.form || "", price: v.fields.price || 0, stock: v.fields.stock || 0, lowStockThreshold: v.fields.lowStockThreshold ?? 5,
      requiresPrescription: !!v.fields.requiresPrescription, alternatives: [],
    });
    if (body.alternativeNames !== undefined) store.updateMedicine(med.id, { alternatives: resolveAlternativeIds(pharm.id, body.alternativeNames).filter((id) => id !== med.id) });
    return sendJson(req, res, 201, { ok: true, medicine: enrichMedicine(store.getMedicine(med.id), true) });
  }
  if (seg[1] === "pharmacy" && seg[2] === "medicines" && seg[3] && method === "PATCH") {
    if (!needRole(["pharmacy", "admin"], "هذه الصلاحية للصيدليات والإدارة")) return;
    if (user.pharmacy_staff) return fail(req, res, 403, "إدارة المخزون والأدوية لمالك الصيدلية فقط");
    const med = store.getMedicine(parseInt(seg[3], 10));
    if (!med) return fail(req, res, 404, "الدواء غير موجود");
    if (user.role !== "admin" && user.pharmacy_id !== med.pharmacy_id) return fail(req, res, 403, "هذا الدواء ليس في مخزون صيدليتك");
    const v = validateMedicineFields(body);
    if (v.error) return fail(req, res, 400, v.error);
    if (body.alternativeNames !== undefined) v.fields.alternatives = resolveAlternativeIds(med.pharmacy_id, body.alternativeNames).filter((id) => id !== med.id);
    return sendJson(req, res, 200, { ok: true, medicine: enrichMedicine(store.updateMedicine(med.id, v.fields), true) });
  }
  if (seg[1] === "pharmacy" && seg[2] === "medicines" && seg[3] && method === "DELETE") {
    if (!needRole(["pharmacy", "admin"], "هذه الصلاحية للصيدليات والإدارة")) return;
    if (user.pharmacy_staff) return fail(req, res, 403, "إدارة المخزون والأدوية لمالك الصيدلية فقط");
    const med = store.getMedicine(parseInt(seg[3], 10));
    if (!med) return fail(req, res, 404, "الدواء غير موجود");
    if (user.role !== "admin" && user.pharmacy_id !== med.pharmacy_id) return fail(req, res, 403, "هذا الدواء ليس في مخزون صيدليتك");
    store.deleteMedicine(med.id);
    return sendJson(req, res, 200, { ok: true });
  }

  // Lab results: upload (lab), list + download (owner/lab/admin)
  const labResultAccess = (order) => user && ((user.role === "lab" && user.lab_id === order.lab_id) || user.role === "admin");
  if (seg[1] === "lab-orders" && seg[2] && seg[3] === "results" && method === "POST") {
    if (rateLimited("labresult:" + ipOf(req), 10, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const order = store.getLabOrderByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب التحاليل غير موجود");
    if (!labResultAccess(order)) return fail(req, res, 403, "رفع النتائج من المختبر صاحب الطلب فقط");
    if (order.status !== "completed") return fail(req, res, 409, "ارفع النتيجة بعد إتمام الطلب (اكتمال السحب/التحليل)");
    const up = decodeUploadedFile(body);
    if (up.error) return fail(req, res, 400, up.error);
    const key = saveUploadedFile(up.buf, up.ext);
    const rec = store.addLabResult({ ref: order.ref, labId: order.lab_id, fileName: cleanStr(body.fileName, 100) || key, mime: body.mime, size: up.buf.length, storageKey: key, note: cleanStr(body.note, 300) });
    if (order.sample_status !== "ready") store.setLabSampleStatus(order.ref, "ready");
    audit(user, "labresult.upload", "lab_order", order.ref, rec.file_name);
    const lab = store.getLab(order.lab_id);
    sendNotification(order.ref, "lab-result", { channel: "whatsapp", recipient: order.phone, message: `نتيجة تحليلك لدى ${lab ? lab.name : "المختبر"} جاهزة الآن (${rec.file_name}) — افتح «حجوزاتي وطلباتي» في طبيبي عدن لتنزيل التقرير.` });
    const { storage_key, ...pub } = rec;
    return sendJson(req, res, 201, { ok: true, result: pub });
  }
  if (seg[1] === "lab-orders" && seg[2] && seg[3] === "results" && method === "GET") {
    const order = store.getLabOrderByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب التحاليل غير موجود");
    const isOwner = (user && user.phone === order.phone) || normalizePhone(q.get("phone") || "") === order.phone;
    if (!isOwner && !labResultAccess(order)) return fail(req, res, 403, "غير مصرّح بعرض نتائج هذا الطلب");
    return sendJson(req, res, 200, { ok: true, results: store.listLabResults(order.ref) });
  }
  if (seg[1] === "lab-results" && seg[2] && method === "GET") {
    const rec = store.getLabResult(parseInt(seg[2], 10));
    if (!rec) return fail(req, res, 404, "النتيجة غير موجودة");
    const order = store.getLabOrderByRef(rec.lab_order_ref);
    const isOwner = order && ((user && user.phone === order.phone) || normalizePhone(q.get("phone") || "") === order.phone);
    if (!order || (!isOwner && !labResultAccess(order))) return fail(req, res, 403, "غير مصرّح بتنزيل هذه النتيجة");
    const filePath = path.join(__dirname, "data", "uploads", path.basename(rec.storage_key));
    if (!fs.existsSync(filePath)) return fail(req, res, 404, "ملف النتيجة غير موجود");
    res.writeHead(200, { "Content-Type": rec.mime, "Content-Length": rec.size, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(rec.file_name)}` });
    return fs.createReadStream(filePath).pipe(res);
  }

  // Verified reviews for labs + pharmacies (after completed/delivered orders only)
  if (seg[1] === "labs" && seg[2] && seg[3] === "reviews" && method === "GET") {
    const lab = store.getLab(parseInt(seg[2], 10));
    if (!lab) return fail(req, res, 404, "المختبر غير موجود");
    return sendJson(req, res, 200, { ok: true, reviews: store.listLabReviews(lab.id) });
  }
  if (seg[1] === "labs" && seg[2] && seg[3] === "reviews" && method === "POST") {
    if (rateLimited("review:" + ipOf(req), 10, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const lab = store.getLab(parseInt(seg[2], 10));
    if (!lab || !lab.active) return fail(req, res, 404, "المختبر غير موجود");
    const phone = normalizePhone(body.phone || (user ? user.phone : ""));
    const order = store.getLabOrderByRef(cleanStr(body.orderRef || body.bookingRef, 20).toUpperCase());
    if (!order || order.lab_id !== lab.id || !phone || order.phone !== phone) return fail(req, res, 403, "التقييم مرتبط بطلب تحاليل موثّق على رقمك لدى هذا المختبر");
    if (order.status !== "completed") return fail(req, res, 403, "التقييم ممكن بعد اكتمال طلب التحاليل فقط");
    const rating = parseInt(body.rating, 10);
    if (!(rating >= 1 && rating <= 5)) return fail(req, res, 400, "التقييم يجب أن يكون بين 1 و5");
    let rev;
    try { rev = store.addLabReview({ labId: lab.id, patientName: cleanStr(body.patientName, 80) || order.patient_name, rating, comment: cleanStr(body.comment, 500), orderRef: order.ref }); }
    catch (e) { if (String(e.message).includes("UNIQUE")) return fail(req, res, 409, "قيّمت هذا الطلب سابقاً"); throw e; }
    return sendJson(req, res, 201, { ok: true, review: rev, lab: store.getLab(lab.id) });
  }
  if (seg[1] === "pharmacies" && seg[2] && seg[3] === "reviews" && method === "GET") {
    const pharm = store.getPharmacy(parseInt(seg[2], 10));
    if (!pharm) return fail(req, res, 404, "الصيدلية غير موجودة");
    return sendJson(req, res, 200, { ok: true, reviews: store.listPharmacyReviews(pharm.id) });
  }
  if (seg[1] === "pharmacies" && seg[2] && seg[3] === "reviews" && method === "POST") {
    if (rateLimited("review:" + ipOf(req), 10, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const pharm = store.getPharmacy(parseInt(seg[2], 10));
    if (!pharm || !pharm.active) return fail(req, res, 404, "الصيدلية غير موجودة");
    const phone = normalizePhone(body.phone || (user ? user.phone : ""));
    const order = store.getPharmacyOrderByRef(cleanStr(body.orderRef || body.bookingRef, 20).toUpperCase());
    if (!order || order.pharmacy_id !== pharm.id || !phone || order.phone !== phone) return fail(req, res, 403, "التقييم مرتبط بطلب دواء موثّق على رقمك لدى هذه الصيدلية");
    if (order.status !== "delivered") return fail(req, res, 403, "التقييم ممكن بعد تسليم الطلب فقط");
    const rating = parseInt(body.rating, 10);
    if (!(rating >= 1 && rating <= 5)) return fail(req, res, 400, "التقييم يجب أن يكون بين 1 و5");
    let rev;
    try { rev = store.addPharmacyReview({ pharmacyId: pharm.id, patientName: cleanStr(body.patientName, 80) || order.patient_name, rating, comment: cleanStr(body.comment, 500), orderRef: order.ref }); }
    catch (e) { if (String(e.message).includes("UNIQUE")) return fail(req, res, 409, "قيّمت هذا الطلب سابقاً"); throw e; }
    return sendJson(req, res, 201, { ok: true, review: rev, pharmacy: store.getPharmacy(pharm.id) });
  }

  // ------------------------------------------------- Phase D: labs + pharmacies
  if (seg[1] === "lab-tests" && method === "GET") {
    const query = cleanStr(q.get("q") || "", 60).trim();
    if (query.length < 2) return fail(req, res, 400, "اكتب حرفين على الأقل للبحث عن فحص");
    return sendJson(req, res, 200, { ok: true, q: query, results: store.searchLabTests(query) });
  }
  if (seg[1] === "labs" && seg.length === 2 && method === "GET") {
    let list = store.listLabs();
    if (q.get("area")) list = list.filter((l) => l.area === q.get("area"));
    if (q.get("q")) { const needle = q.get("q").trim(); list = list.filter((l) => l.name.includes(needle) || l.area.includes(needle)); }
    if (q.get("homeCollection") === "1") list = list.filter((l) => l.homeCollection);
    if (q.has("limit")) {
      const limit = Math.min(100, Math.max(1, parseInt(q.get("limit"), 10) || 20));
      const offset = Math.max(0, parseInt(q.get("offset") || "0", 10) || 0);
      const total = list.length; list = list.slice(offset, offset + limit);
      return sendJson(req, res, 200, { ok: true, count: list.length, total, labs: list });
    }
    return sendJson(req, res, 200, { ok: true, count: list.length, total: list.length, labs: list });
  }
  if (seg[1] === "labs" && seg[2] && seg[3] === "availability" && method === "GET") {
    const lab = store.getLab(parseInt(seg[2], 10));
    if (!lab || !lab.active) return fail(req, res, 404, "المختبر غير موجود");
    const days = Math.min(MAX_BOOKING_DAYS, Math.max(1, parseInt(q.get("days") || "14", 10) || 14));
    return sendJson(req, res, 200, { ok: true, labId: lab.id, days: labAvailability(lab, days) });
  }
  if (seg[1] === "labs" && seg[2] && method === "GET") {
    const lab = store.getLab(parseInt(seg[2], 10));
    if (!lab || !lab.active) return fail(req, res, 404, "المختبر غير موجود");
    return sendJson(req, res, 200, { ok: true, lab });
  }
  if (seg[1] === "lab-orders" && seg.length === 2 && method === "POST") {
    if (rateLimited("laborder:" + ipOf(req), 20, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const lab = store.getLab(parseInt(body.labId, 10));
    if (!lab || !lab.active) return fail(req, res, 404, "المختبر غير موجود");
    const patientName = cleanStr(body.patientName, 80);
    const phone = normalizePhone(body.phone || (user ? user.phone : ""));
    if (patientName.length < 2) return fail(req, res, 400, "أدخل اسم المريض");
    if (!phone) return fail(req, res, 400, "رقم جوال يمني غير صحيح");
    if (store.isPhoneBlocked(phone)) return fail(req, res, 403, "هذا الرقم محظور من الخدمة — تواصل مع الإدارة لمراجعة الحظر");
    const date = cleanStr(body.date, 10);
    if (!daysAhead(date, MAX_BOOKING_DAYS)) return fail(req, res, 400, `التاريخ يجب أن يكون خلال ${MAX_BOOKING_DAYS} يوماً قادمة`);
    const slot = cleanStr(body.slot, 20);
    if (!slot || !(lab.slots || []).includes(slot)) return fail(req, res, 400, "اختر وقتاً متاحاً من أوقات المختبر");
    const dtL = parseISODate(date);
    if ((lab.holidays || []).includes(date) || (lab.closed_days || []).includes(dtL.getDay())) return fail(req, res, 400, "المختبر مغلق في هذا اليوم — اختر يوماً آخر");
    if (date === todayISO(0)) { const h = slotHour(slot); if (h !== null && h <= adenHour()) return fail(req, res, 400, "هذا الوقت مضى اليوم، اختر وقتاً لاحقاً"); }
    const idxs = Array.isArray(body.testIndexes) ? [...new Set(body.testIndexes.map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n)))] : [];
    if (!idxs.length || !idxs.every((i) => i >= 0 && i < (lab.tests || []).length)) return fail(req, res, 400, "اختر فحصاً واحداً على الأقل من قائمة المختبر");
    const homeCollection = !!body.homeCollection;
    const address = cleanStr(body.address || "", 300);
    if (homeCollection && !lab.homeCollection) return fail(req, res, 400, "هذا المختبر لا يوفر سحباً منزلياً");
    if (homeCollection && address.length < 10) return fail(req, res, 400, "أدخل عنوان السحب المنزلي بالتفصيل (الحي والعلامة المميزة ورقم المنزل)");
    const tests = idxs.map((i) => lab.tests[i]);
    const total = tests.reduce((s, x) => s + (x.price || 0), 0);
    const ref = bookingRef().replace("ADN-", "LAB-");
    let order;
    try { order = store.createLabOrder({ ref, labId: lab.id, patientName, phone, date, slot, tests, total, homeCollection, address, notes: cleanStr(body.notes, 500) }); }
    catch (e) { if (e.code === "SLOT_TAKEN") return fail(req, res, 409, "هذا الوقت محجوز أصلاً في المختبر — اختر وقتاً آخر", "SLOT_TAKEN"); throw e; }
    if (lab.whatsapp) sendNotification(ref, "lab-order", { channel: "whatsapp", recipient: lab.whatsapp, message: `طلب تحاليل جديد ${ref} من ${patientName} في ${date} ${slot} (المجموع ${total} ر.ي)${homeCollection ? ` — سحب منزلي، العنوان: ${address}` : ""}. أكّد الطلب من لوحة المختبر.${actionLink("lab", ref, req) ? " للإلغاء بنقرة: " + actionLink("lab", ref, req) : ""}` });
    return sendJson(req, res, 201, { ok: true, order: enrichLabOrder(order) });
  }
  if (seg[1] === "lab" && seg[2] === "orders" && method === "GET") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    const labId = user.role === "admin" ? parseInt(q.get("labId") || "0", 10) || null : user.lab_id;
    const scoped = q.get("scope") !== null || q.get("q") !== null || q.get("status") !== null || q.get("page") !== null;
    if (scoped) {
      if (!labId) return fail(req, res, 400, "labId مطلوب");
      const scope = cleanStr(q.get("scope") || "upcoming", 20);
      if (!["today", "upcoming", "history"].includes(scope)) return fail(req, res, 400, "نطاق غير صالح");
      const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50", 10) || 50));
      const { rows, total } = store.labOrdersFiltered({ labId, scope, search: cleanStr(q.get("q") || "", 60), status: cleanStr(q.get("status") || "", 20), limit, offset: (page - 1) * limit });
      return sendJson(req, res, 200, { ok: true, orders: rows.map(enrichLabOrder), total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
    }
    return sendJson(req, res, 200, { ok: true, orders: store.listLabOrdersByLab(labId).map(enrichLabOrder) });
  }
  if (seg[1] === "lab" && seg[2] === "summary" && method === "GET") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    const labId = user.role === "admin" ? parseInt(q.get("labId") || "0", 10) || null : user.lab_id;
    if (!labId) return fail(req, res, 400, "labId مطلوب");
    const sum = store.labSummary(labId);
    if (user.lab_staff) sum.unpaidAmount = 0;
    return sendJson(req, res, 200, { ok: true, summary: sum });
  }

  if (seg[1] === "lab" && seg[2] === "finance" && method === "GET") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    if (user.lab_staff) return fail(req, res, 403, "مالية المختبر لمالك المختبر فقط");
    const labId = user.role === "admin" ? parseInt(q.get("labId") || "0", 10) || null : user.lab_id;
    if (!labId) return fail(req, res, 400, "labId مطلوب");
    let from = cleanStr(q.get("from") || "", 12), to = cleanStr(q.get("to") || "", 12);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) from = todayISO(-29);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) to = todayISO(0);
    if (from > to) { const tmp = from; from = to; to = tmp; }
    const fin = store.labFinance(labId, from, to);
    return sendJson(req, res, 200, { ok: true, finance: { from: fin.from, to: fin.to, billed: fin.billed, collected: fin.collected, outstanding: fin.outstanding, completedCount: fin.completedCount, paidCount: fin.paidCount, byStatus: fin.byStatus, orders: fin.orders.map(enrichLabOrder) } });
  }
  if (seg[1] === "lab" && seg[2] === "patient" && method === "GET") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    const labId = user.role === "admin" ? parseInt(q.get("labId") || "0", 10) || null : user.lab_id;
    const phone = normalizePhone(q.get("phone") || "");
    if (!labId || !phone) return fail(req, res, 400, "رقم جوال المريض مطلوب");
    const pf = store.labPatientOrders(labId, phone);
    return sendJson(req, res, 200, { ok: true, patient: { phone, orders: pf.orders.map(enrichLabOrder), totals: pf.totals } });
  }
  // Phase J3: lab receptionists — owner (or admin) manages the team; staff get ops access only.
  const resolveLabIdStaff = (bodyLabId) => user.role === "admin" ? parseInt(bodyLabId || q.get("labId") || "0", 10) || null : user.lab_id;
  if (seg[1] === "lab" && seg[2] === "staff" && method === "GET") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    if (user.lab_staff) return fail(req, res, 403, "إدارة الموظفين لمالك المختبر فقط");
    const labId = resolveLabIdStaff();
    if (!labId) return fail(req, res, 400, "labId مطلوب");
    return sendJson(req, res, 200, { ok: true, staff: store.listStaffByLab(labId) });
  }
  if (seg[1] === "lab" && seg[2] === "staff" && method === "POST") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    if (user.lab_staff) return fail(req, res, 403, "إدارة الموظفين لمالك المختبر فقط");
    const labId = resolveLabIdStaff(body.labId);
    if (!labId) return fail(req, res, 400, "labId مطلوب");
    const phone = normalizePhone(body.phone || "");
    if (!phone) return fail(req, res, 400, "رقم جوال غير صحيح — 9 أرقام تبدأ بـ 7");
    if (!isNonEmptyStr(body.name, 2, 80)) return fail(req, res, 400, "اسم الموظف مطلوب (حرفان على الأقل)");
    if (ADMIN_PHONES.has(phone)) return fail(req, res, 409, "هذا الرقم مشرف منصة ولا يمكن إضافته كموظف استقبال");
    if (store.getDoctorByPhone(phone) || store.getLabByPhone(phone) || store.getPharmacyByPhone(phone)) return fail(req, res, 409, "هذا الرقم مسجل لدى منشأة أخرى في المنصة — لا يمكن استعماله لموظف استقبال مختبر");
    if (store.getStaffByPhone(phone) || store.getLabStaffByPhone(phone)) return fail(req, res, 409, "هذا الرقم مضاف مسبقاً كموظف في المنصة");
    let row;
    try { row = store.addLabStaff({ labId, phone, name: cleanStr(body.name, 80) }); }
    catch (e) { if (e.code === "LAB_STAFF_PHONE_TAKEN") return fail(req, res, 409, "هذا الرقم مضاف مسبقاً كموظف استقبال"); throw e; }
    audit(user, "lab.staff_add", "lab", labId, phone);
    return sendJson(req, res, 201, { ok: true, staff: row });
  }
  if (seg[1] === "lab" && seg[2] === "staff" && seg[3] && method === "DELETE") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    if (user.lab_staff) return fail(req, res, 403, "إدارة الموظفين لمالك المختبر فقط");
    const labId = user.role === "admin" ? null : user.lab_id;
    const removed = store.removeLabStaff(parseInt(seg[3], 10), labId);
    if (!removed) return fail(req, res, 404, "الموظف غير موجود لدى مختبرك");
    audit(user, "lab.staff_remove", "lab", seg[3], "");
    return sendJson(req, res, 200, { ok: true });
  }

  if (seg[1] === "lab" && seg[2] === "remind" && seg[3] && method === "POST") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    const order = store.getLabOrderByRef(cleanStr(seg[3], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب التحاليل غير موجود");
    if (user.role === "lab" && user.lab_id !== order.lab_id) return fail(req, res, 403, "هذا الطلب ليس لمختبرك");
    if (!["pending", "confirmed"].includes(order.status)) return fail(req, res, 409, "لا يمكن تذكير طلب بحالة «" + order.status + "»");
    const lab = store.getLab(order.lab_id);
    await sendNotification(order.ref, "lab-reminder", { channel: "whatsapp", recipient: order.phone, message: `تذكير: موعد سحب تحاليلك لدى ${lab ? lab.name : "المختبر"} ${dayLabel(order.date)} الساعة ${order.slot} (${order.home_collection ? "سحب منزلي إلى: " + (order.address || "") : "حضور للمختبر"})${labFastingNote(order)} — رقم الطلب ${order.ref}.` });
    store.markLabReminderSent(order.ref);
    audit(user, "laborder.remind", "lab_order", order.ref, order.phone);
    return sendJson(req, res, 200, { ok: true });
  }
  if (seg[1] === "lab" && seg[2] === "holidays" && method === "PATCH") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    if (user.lab_staff) return fail(req, res, 403, "إدارة إجازات المختبر لمالك المختبر فقط");
    const labId = user.role === "admin" ? parseInt(body.labId || q.get("labId") || "0", 10) : user.lab_id;
    const lab = labId ? store.getLab(labId) : null;
    if (!lab) return fail(req, res, 404, "المختبر غير موجود");
    const validDate = (s) => { const v = cleanStr(s, 10); return parseISODate(v) ? v : null; };
    let holidays = [...(lab.holidays || [])];
    if (Array.isArray(body.holidays)) {
      holidays = [...new Set(body.holidays.map(validDate).filter(Boolean))].sort();
      if (holidays.length !== new Set(body.holidays.map((x) => cleanStr(x, 10))).size) return fail(req, res, 400, "صيغة تاريخ غير صالحة في قائمة الإجازات");
    } else {
      const date = validDate(body.date);
      if (!date) return fail(req, res, 400, "تاريخ غير صالح (YYYY-MM-DD)");
      holidays = body.action === "remove" ? holidays.filter((h) => h !== date) : [...new Set([...holidays, date])].sort();
    }
    const updated = store.setLabHolidays(lab.id, holidays);
    return sendJson(req, res, 200, { ok: true, holidays: updated.holidays });
  }
  if (seg[1] === "lab" && seg[2] === "profile" && method === "PATCH") {
    if (!needRole(["lab", "admin"], "هذه اللوحة للمختبرات والإدارة")) return;
    if (user.lab_staff) return fail(req, res, 403, "تعديل بيانات المختبر وجدوله لمالك المختبر فقط");
    const labId = user.role === "admin" ? parseInt(body.labId || q.get("labId") || "0", 10) : user.lab_id;
    const lab = labId ? store.getLab(labId) : null;
    if (!lab) return fail(req, res, 404, "المختبر غير موجود");
    const fields = {};
    for (const k of ["phone", "whatsapp"]) if (body[k] !== undefined) { const v = normalizePhone(body[k]); if (body[k] && !v) return fail(req, res, 400, "رقم جوال غير صحيح"); fields[k] = v || ""; }
    for (const k of ["hours", "address"]) if (body[k] !== undefined) fields[k] = cleanStr(body[k], k === "hours" ? 60 : 200);
    if (body.homeCollection !== undefined) fields.homeCollection = !!body.homeCollection;
    if (body.tests !== undefined) { const v = validateTests(body.tests); if (v.error) return fail(req, res, 400, v.error); fields.tests = v.tests || []; }
    const slotOkL = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})\s*(ص|م)$/); return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] <= 59; };
    if (body.slots !== undefined) {
      const slots = Array.isArray(body.slots) ? [...new Set(body.slots.map((s) => cleanStr(s, 20)).filter(Boolean))] : [];
      if (!slots.length || !slots.every(slotOkL)) return fail(req, res, 400, "صيغة وقت غير صالحة — مثال: 09:00 ص");
      fields.slots = slots;
    }
    if (body.closedDays !== undefined) {
      fields.closed_days = Array.isArray(body.closedDays) ? [...new Set(body.closedDays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))] : [];
    }
    if (body.capacityPerSlot !== undefined) { const cap = parseInt(body.capacityPerSlot, 10); if (!(cap >= 1 && cap <= 20)) return fail(req, res, 400, "سعة الوقت يجب أن تكون بين 1 و20 طلباً"); fields.capacity_per_slot = cap; }
    return sendJson(req, res, 200, { ok: true, lab: store.updateLabProfile(lab.id, fields) });
  }
  if (seg[1] === "lab-orders" && seg[2] && seg[3] === "status" && method === "PATCH") {
    const order = store.getLabOrderByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب التحاليل غير موجود");
    const status = cleanStr(body.status, 20);
    if (!LAB_STATUSES.includes(status)) return fail(req, res, 400, "حالة غير صالحة");
    const isLab = user && ((user.role === "lab" && user.lab_id === order.lab_id) || user.role === "admin");
    const isOwner = (user && user.phone === order.phone) || normalizePhone(body.phone || "") === order.phone;
    if (!isLab && !isOwner) return fail(req, res, 403, "غير مصرّح بتعديل هذا الطلب");
    if (!isLab && status !== "cancelled") return fail(req, res, 403, "يمكنك إلغاء طلبك فقط؛ التأكيد والإتمام من المختبر");
    if (["completed", "cancelled"].includes(order.status)) return fail(req, res, 409, "الطلب مغلق نهائياً");
    const labTransitions = { pending: ["confirmed", "cancelled", "no_show"], confirmed: ["completed", "cancelled", "no_show"] };
    if (!(labTransitions[order.status] || []).includes(status)) return fail(req, res, 409, `لا يمكن نقل الطلب من «${order.status}» إلى «${status}»`);
    store.setLabOrderStatus(order.ref, status);
    if (status === "completed" && order.sample_status === "received") store.setLabSampleStatus(order.ref, "in_analysis");
    audit(user, "laborder.status", "lab_order", order.ref, `${order.status} -> ${status}`);
    const lab = store.getLab(order.lab_id);
    if (isLab) sendNotification(order.ref, "lab-status", { channel: "whatsapp", recipient: order.phone, message: `تحديث طلب التحاليل ${order.ref} لدى ${lab ? lab.name : "المختبر"}: ${status === "confirmed" ? "تم التأكيد — بانتظارك في الموعد" : status === "completed" ? "اكتمل السحب/التحليل — النتائج تصل عبر المختبر" : status === "no_show" ? "تم إغلاق الطلب لعدم الحضور — يمكنك الحجز مجدداً متى أردت" : "أُلغي الطلب"}.` });
    return sendJson(req, res, 200, { ok: true, order: enrichLabOrder(store.getLabOrderByRef(order.ref)) });
  }

  if (seg[1] === "lab-orders" && seg[2] && seg[3] === "pay" && method === "PATCH") {
    const order = store.getLabOrderByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب التحاليل غير موجود");
    const isLab = user && ((user.role === "lab" && user.lab_id === order.lab_id) || user.role === "admin");
    if (!isLab) return fail(req, res, 403, "تأكيد التحصيل من المختبر صاحب الطلب فقط");
    if (order.status === "cancelled") return fail(req, res, 409, "لا يمكن تحصيل طلب ملغي");
    const paid = body.paid !== false;
    store.markLabPaid(order.ref, paid);
    audit(user, paid ? "laborder.collect" : "laborder.uncollect", "lab_order", order.ref, `${order.total}`);
    return sendJson(req, res, 200, { ok: true, order: enrichLabOrder(store.getLabOrderByRef(order.ref)) });
  }

  if (seg[1] === "pharmacies" && seg.length === 2 && method === "GET") {
    let list = store.listPharmacies();
    if (q.get("area")) list = list.filter((p) => p.area === q.get("area"));
    if (q.get("q")) { const needle = q.get("q").trim(); list = list.filter((p) => p.name.includes(needle) || p.area.includes(needle)); }
    if (q.get("delivery") === "1") list = list.filter((p) => p.delivery);
    if (q.get("open24") === "1") list = list.filter((p) => p.is24h);
    return sendJson(req, res, 200, { ok: true, count: list.length, total: list.length, pharmacies: list });
  }
  if (seg[1] === "pharmacies" && seg[2] && method === "GET") {
    const pharm = store.getPharmacy(parseInt(seg[2], 10));
    if (!pharm || !pharm.active) return fail(req, res, 404, "الصيدلية غير موجودة");
    return sendJson(req, res, 200, { ok: true, pharmacy: pharm });
  }
  if (seg[1] === "pharmacy-orders" && seg.length === 2 && method === "POST") {
    if (rateLimited("pharmorder:" + ipOf(req), 10, 60 * 1000)) return fail(req, res, 429, "طلبات كثيرة، انتظر قليلاً");
    const pharm = store.getPharmacy(parseInt(body.pharmacyId, 10));
    if (!pharm || !pharm.active) return fail(req, res, 404, "الصيدلية غير موجودة");
    const patientName = cleanStr(body.patientName, 80);
    const phone = normalizePhone(body.phone || (user ? user.phone : ""));
    if (patientName.length < 2) return fail(req, res, 400, "أدخل اسم المريض");
    if (!phone) return fail(req, res, 400, "رقم جوال يمني غير صحيح");
    if (store.isPhoneBlocked(phone)) return fail(req, res, 403, "هذا الرقم محظور من الخدمة — تواصل مع الإدارة لمراجعة الحظر");
    const meds = cleanStr(body.meds, 2000);
    if (meds.length < 2) return fail(req, res, 400, "اكتب أسماء الأدوية المطلوبة (مع الجرعة والكمية إن عرفتها)");
    const deliveryMethod = cleanStr(body.method || body.deliveryMethod, 20) || "pickup";
    if (!["pickup", "delivery"].includes(deliveryMethod)) return fail(req, res, 400, "طريقة الاستلام غير صالحة");
    const address = cleanStr(body.address, 300);
    if (deliveryMethod === "delivery") {
      if (!pharm.delivery) return fail(req, res, 400, "هذه الصيدلية لا توفر توصيلاً منزلياً — اختر الاستلام من الفرع");
      if (address.length < 5) return fail(req, res, 400, "أدخل عنوان التوصيل بالتفصيل");
    }
    let prescriptionKey = "", prescriptionName = "", prescriptionMime = "";
    if (body.dataBase64) {
      const mimeOk = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };
      const ext = mimeOk[body.mime];
      if (!ext) return fail(req, res, 400, "صيغة الوصفة المسموحة: PDF أو PNG أو JPG");
      let buf;
      try { buf = Buffer.from(String(body.dataBase64), "base64"); } catch { return fail(req, res, 400, "بيانات ملف الوصفة غير صالحة"); }
      if (!buf.length || buf.length > 2 * 1024 * 1024) return fail(req, res, 400, "حجم ملف الوصفة يجب أن يكون بين 1 بايت و2 ميجابايت");
      const magicOk = ext === "pdf" ? buf.subarray(0, 4).toString() === "%PDF" : ext === "png" ? buf.subarray(0, 4).toString("hex") === "89504e47" : buf.subarray(0, 3).toString("hex") === "ffd8ff";
      if (!magicOk) return fail(req, res, 400, "محتوى ملف الوصفة لا يطابق صيغته");
      prescriptionKey = crypto.randomUUID() + "." + ext;
      prescriptionName = cleanStr(body.fileName, 100) || prescriptionKey;
      prescriptionMime = body.mime;
      const dir = path.join(__dirname, "data", "uploads");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, prescriptionKey), buf);
    }
    const ref = bookingRef().replace("ADN-", "PHR-");
    const order = store.createPharmacyOrder({ ref, pharmacyId: pharm.id, patientName, phone, meds, notes: cleanStr(body.notes, 500), deliveryMethod, address: deliveryMethod === "delivery" ? address : "", prescriptionKey, prescriptionName, prescriptionMime });
    if (pharm.whatsapp) sendNotification(ref, "pharmacy-order", { channel: "whatsapp", recipient: pharm.whatsapp, message: `طلب دواء جديد ${ref} من ${patientName} (${deliveryMethod === "delivery" ? "توصيل منزلي" : "استلام من الفرع"})${body.dataBase64 ? " مع وصفة مرفقة" : ""}. راجعه وأدخل السعر من لوحة الصيدلية.${actionLink("pharm", ref, req) ? " للإلغاء بنقرة: " + actionLink("pharm", ref, req) : ""}` });
    return sendJson(req, res, 201, { ok: true, order: enrichPharmacyOrder(order) });
  }
  if (seg[1] === "pharmacy" && seg[2] === "orders" && method === "GET") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    const pharmacyId = user.role === "admin" ? parseInt(q.get("pharmacyId") || "0", 10) || null : user.pharmacy_id;
    const scoped = q.get("scope") !== null || q.get("q") !== null || q.get("status") !== null || q.get("page") !== null;
    if (scoped) {
      if (!pharmacyId) return fail(req, res, 400, "pharmacyId مطلوب");
      const scope = cleanStr(q.get("scope") || "today", 20);
      if (!["today", "active", "history"].includes(scope)) return fail(req, res, 400, "نطاق غير صالح");
      const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50", 10) || 50));
      const { rows, total } = store.pharmacyOrdersFiltered({ pharmacyId, scope, search: cleanStr(q.get("q") || "", 60), status: cleanStr(q.get("status") || "", 20), limit, offset: (page - 1) * limit });
      return sendJson(req, res, 200, { ok: true, orders: rows.map(enrichPharmacyOrder), total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
    }
    return sendJson(req, res, 200, { ok: true, orders: store.listPharmacyOrdersByPharmacy(pharmacyId).map(enrichPharmacyOrder) });
  }
  if (seg[1] === "pharmacy" && seg[2] === "summary" && method === "GET") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    const pharmacyId = user.role === "admin" ? parseInt(q.get("pharmacyId") || "0", 10) || null : user.pharmacy_id;
    if (!pharmacyId) return fail(req, res, 400, "pharmacyId مطلوب");
    const sum = store.pharmacySummary(pharmacyId);
    if (user.pharmacy_staff) sum.unpaidAmount = 0;
    return sendJson(req, res, 200, { ok: true, summary: sum });
  }
  if (seg[1] === "pharmacy" && seg[2] === "finance" && method === "GET") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    if (user.pharmacy_staff) return fail(req, res, 403, "مالية الصيدلية لمالك الصيدلية فقط");
    const pharmacyId = user.role === "admin" ? parseInt(q.get("pharmacyId") || "0", 10) || null : user.pharmacy_id;
    if (!pharmacyId) return fail(req, res, 400, "pharmacyId مطلوب");
    let from = cleanStr(q.get("from") || "", 12), to = cleanStr(q.get("to") || "", 12);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) from = todayISO(-29);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) to = todayISO(0);
    if (from > to) { const tmp = from; from = to; to = tmp; }
    const fin = store.pharmacyFinance(pharmacyId, from, to);
    return sendJson(req, res, 200, { ok: true, finance: { from: fin.from, to: fin.to, billed: fin.billed, collected: fin.collected, outstanding: fin.outstanding, deliveredCount: fin.deliveredCount, paidCount: fin.paidCount, byStatus: fin.byStatus, orders: fin.orders.map(enrichPharmacyOrder) } });
  }
  if (seg[1] === "pharmacy" && seg[2] === "patient" && method === "GET") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    const pharmacyId = user.role === "admin" ? parseInt(q.get("pharmacyId") || "0", 10) || null : user.pharmacy_id;
    const phone = normalizePhone(q.get("phone") || "");
    if (!pharmacyId || !phone) return fail(req, res, 400, "رقم جوال المريض مطلوب");
    const pf = store.pharmacyPatientOrders(pharmacyId, phone);
    return sendJson(req, res, 200, { ok: true, patient: { phone, orders: pf.orders.map(enrichPharmacyOrder), totals: pf.totals } });
  }
  // Phase K3: pharmacy receptionists — owner (or admin) manages the team; staff get ops access only.
  const resolvePharmacyIdStaff = (bodyPharmacyId) => user.role === "admin" ? parseInt(bodyPharmacyId || q.get("pharmacyId") || "0", 10) || null : user.pharmacy_id;
  if (seg[1] === "pharmacy" && seg[2] === "staff" && method === "GET") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    if (user.pharmacy_staff) return fail(req, res, 403, "إدارة الموظفين لمالك الصيدلية فقط");
    const pharmacyId = resolvePharmacyIdStaff();
    if (!pharmacyId) return fail(req, res, 400, "pharmacyId مطلوب");
    return sendJson(req, res, 200, { ok: true, staff: store.listStaffByPharmacy(pharmacyId) });
  }
  if (seg[1] === "pharmacy" && seg[2] === "staff" && method === "POST") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    if (user.pharmacy_staff) return fail(req, res, 403, "إدارة الموظفين لمالك الصيدلية فقط");
    const pharmacyId = resolvePharmacyIdStaff(body.pharmacyId);
    if (!pharmacyId) return fail(req, res, 400, "pharmacyId مطلوب");
    const phone = normalizePhone(body.phone || "");
    if (!phone) return fail(req, res, 400, "رقم جوال غير صحيح — 9 أرقام تبدأ بـ 7");
    if (!isNonEmptyStr(body.name, 2, 80)) return fail(req, res, 400, "اسم الموظف مطلوب (حرفان على الأقل)");
    if (ADMIN_PHONES.has(phone)) return fail(req, res, 409, "هذا الرقم مشرف منصة ولا يمكن إضافته كموظف استقبال");
    if (store.getDoctorByPhone(phone) || store.getLabByPhone(phone) || store.getPharmacyByPhone(phone)) return fail(req, res, 409, "هذا الرقم مسجل لدى منشأة أخرى في المنصة — لا يمكن استعماله لموظف استقبال صيدلية");
    if (store.getStaffByPhone(phone) || store.getLabStaffByPhone(phone) || store.getPharmacyStaffByPhone(phone)) return fail(req, res, 409, "هذا الرقم مضاف مسبقاً كموظف في المنصة");
    let row;
    try { row = store.addPharmacyStaff({ pharmacyId, phone, name: cleanStr(body.name, 80) }); }
    catch (e) { if (e.code === "PHARM_STAFF_PHONE_TAKEN") return fail(req, res, 409, "هذا الرقم مضاف مسبقاً كموظف استقبال"); throw e; }
    audit(user, "pharmacy.staff_add", "pharmacy", pharmacyId, phone);
    return sendJson(req, res, 201, { ok: true, staff: row });
  }
  if (seg[1] === "pharmacy" && seg[2] === "staff" && seg[3] && method === "DELETE") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    if (user.pharmacy_staff) return fail(req, res, 403, "إدارة الموظفين لمالك الصيدلية فقط");
    const pharmacyId = user.role === "admin" ? null : user.pharmacy_id;
    const removed = store.removePharmacyStaff(parseInt(seg[3], 10), pharmacyId);
    if (!removed) return fail(req, res, 404, "الموظف غير موجود لدى صيدليتك");
    audit(user, "pharmacy.staff_remove", "pharmacy", seg[3], "");
    return sendJson(req, res, 200, { ok: true });
  }

  if (seg[1] === "pharmacy" && seg[2] === "remind" && seg[3] && method === "POST") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    const order = store.getPharmacyOrderByRef(cleanStr(seg[3], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب الدواء غير موجود");
    if (user.role !== "admin" && user.pharmacy_id !== order.pharmacy_id) return fail(req, res, 403, "هذا الطلب ليس لدى صيدليتك");
    if (!["pending", "confirmed", "preparing"].includes(order.status)) return fail(req, res, 409, "التذكير للطلبات قيد التنفيذ فقط");
    const pharm = store.getPharmacy(order.pharmacy_id);
    await sendNotification(order.ref, "pharmacy-reminder", { channel: "whatsapp", recipient: order.phone, message: `تذكير: طلب الدواء ${order.ref} لدى ${pharm ? pharm.name : "الصيدلية"} ما زال قيد التنفيذ — ${order.delivery_method === "delivery" ? "سيصلك توصيلاً إلى: " + (order.address || "") : "استلمه من الفرع عند إشعارك بجاهزيته"}. للاستفسار تواصل مع الصيدلية مباشرة.` });
    audit(user, "pharmacyorder.remind", "pharmacy_order", order.ref, "");
    return sendJson(req, res, 200, { ok: true });
  }
  if (seg[1] === "pharmacy" && seg[2] === "profile" && method === "PATCH") {
    if (!needRole(["pharmacy", "admin"], "هذه اللوحة للصيدليات والإدارة")) return;
    if (user.pharmacy_staff) return fail(req, res, 403, "تعديل بيانات الصيدلية لمالك الصيدلية فقط");
    const pharmacyId = user.role === "admin" ? parseInt(body.pharmacyId || q.get("pharmacyId") || "0", 10) : user.pharmacy_id;
    const pharm = pharmacyId ? store.getPharmacy(pharmacyId) : null;
    if (!pharm) return fail(req, res, 404, "الصيدلية غير موجودة");
    const fields = {};
    for (const k of ["phone", "whatsapp"]) if (body[k] !== undefined) { const v = normalizePhone(body[k]); if (body[k] && !v) return fail(req, res, 400, "رقم جوال غير صحيح"); fields[k] = v || ""; }
    for (const k of ["hours", "address"]) if (body[k] !== undefined) fields[k] = cleanStr(body[k], k === "hours" ? 60 : 200);
    if (body.delivery !== undefined) fields.delivery = !!body.delivery;
    if (body.deliveryFee !== undefined) { const f = parseInt(body.deliveryFee, 10); if (!(f >= 0)) return fail(req, res, 400, "رسوم التوصيل غير صحيحة"); fields.deliveryFee = f; }
    if (body.services !== undefined) fields.services = Array.isArray(body.services) ? body.services.map((s) => cleanStr(s, 60)).filter(Boolean).slice(0, 12) : [];
    return sendJson(req, res, 200, { ok: true, pharmacy: store.updatePharmacyProfile(pharm.id, fields) });
  }
  if (seg[1] === "pharmacy-orders" && seg[2] && seg[3] === "prescription" && method === "GET") {
    const order = store.getPharmacyOrderByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "الطلب غير موجود");
    const ok = (user && user.phone === order.phone) || normalizePhone(q.get("phone") || "") === order.phone || (user && ((user.role === "pharmacy" && user.pharmacy_id === order.pharmacy_id) || user.role === "admin"));
    if (!ok) return fail(req, res, 403, "غير مصرّح بعرض وصفة هذا الطلب");
    if (!order.prescription_key) return fail(req, res, 404, "لا توجد وصفة مرفقة");
    const filePath = path.join(__dirname, "data", "uploads", path.basename(order.prescription_key));
    if (!fs.existsSync(filePath)) return fail(req, res, 404, "ملف الوصفة غير موجود");
    res.writeHead(200, { "Content-Type": order.prescription_mime || "application/octet-stream", "Content-Length": fs.statSync(filePath).size, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(order.prescription_name || "prescription")}` });
    return fs.createReadStream(filePath).pipe(res);
  }
  if (seg[1] === "pharmacy-orders" && seg[2] && seg[3] === "status" && method === "PATCH") {
    const order = store.getPharmacyOrderByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب الدواء غير موجود");
    const status = cleanStr(body.status, 20);
    if (!PHARM_STATUSES.includes(status)) return fail(req, res, 400, "حالة غير صالحة");
    const isPharm = user && ((user.role === "pharmacy" && user.pharmacy_id === order.pharmacy_id) || user.role === "admin");
    const isOwner = (user && user.phone === order.phone) || normalizePhone(body.phone || "") === order.phone;
    if (!isPharm && !isOwner) return fail(req, res, 403, "غير مصرّح بتعديل هذا الطلب");
    if (["delivered", "cancelled"].includes(order.status)) return fail(req, res, 409, "الطلب مغلق نهائياً");
    if (!isPharm && status !== "cancelled") return fail(req, res, 403, "يمكنك إلغاء طلبك فقط؛ بقية الحالات من الصيدلية");
    const pharmTransitions = { pending: ["confirmed", "cancelled"], confirmed: ["preparing", "cancelled"], preparing: ["delivered", "cancelled"] };
    if (!(pharmTransitions[order.status] || []).includes(status)) return fail(req, res, 409, `لا يمكن نقل الطلب من «${order.status}» إلى «${status}»`);
    let quotePrice;
    if (status === "confirmed" && isPharm) {
      quotePrice = parseInt(body.quotePrice, 10);
      if (!(quotePrice >= 0)) return fail(req, res, 400, "أدخل السعر الإجمالي (ر.ي) لتأكيد الطلب");
    }
    store.setPharmacyOrderStatus(order.ref, status, quotePrice);
    audit(user, "pharmacyorder.status", "pharmacy_order", order.ref, `${order.status} -> ${status}${quotePrice !== undefined ? " quote=" + quotePrice : ""}`);
    const pharm = store.getPharmacy(order.pharmacy_id);
    if (isPharm) sendNotification(order.ref, "pharmacy-status", { channel: "whatsapp", recipient: order.phone, message: `تحديث طلب الدواء ${order.ref} لدى ${pharm ? pharm.name : "الصيدلية"}: ${status === "confirmed" ? `تم التأكيد — الإجمالي ${quotePrice} ر.ي` : status === "preparing" ? "جارٍ تجهيز طلبك" : status === "delivered" ? "تم تسليم طلبك بنجاح" : "أُلغي الطلب"}.` });
    return sendJson(req, res, 200, { ok: true, order: enrichPharmacyOrder(store.getPharmacyOrderByRef(order.ref)) });
  }

  if (seg[1] === "pharmacy-orders" && seg[2] && seg[3] === "pay" && method === "PATCH") {
    const order = store.getPharmacyOrderByRef(cleanStr(seg[2], 20).toUpperCase());
    if (!order) return fail(req, res, 404, "طلب الدواء غير موجود");
    const isPharm = user && ((user.role === "pharmacy" && user.pharmacy_id === order.pharmacy_id) || user.role === "admin");
    if (!isPharm) return fail(req, res, 403, "تأكيد التحصيل من الصيدلية صاحبة الطلب فقط");
    if (order.status === "cancelled") return fail(req, res, 409, "لا يمكن تحصيل طلب ملغي");
    const paid = body.paid !== false;
    store.markPharmacyPaid(order.ref, paid);
    audit(user, paid ? "pharmacyorder.collect" : "pharmacyorder.uncollect", "pharmacy_order", order.ref, `${order.quote_price || 0}`);
    return sendJson(req, res, 200, { ok: true, order: enrichPharmacyOrder(store.getPharmacyOrderByRef(order.ref)) });
  }

  if (seg[1] === "doctor" && seg[2] === "appointments" && method === "GET") {
    if (!needRole(["doctor", "secretary", "admin"])) return;
    const doctorId = user.role === "admin" ? parseInt(q.get("doctorId") || "0", 10) || null : user.doctor_id;
    const scoped = q.get("scope") !== null || q.get("q") !== null || q.get("status") !== null || q.get("page") !== null;
    if (scoped) {
      if (!doctorId) return fail(req, res, 400, "doctorId مطلوب");
      const scope = cleanStr(q.get("scope") || "upcoming", 20);
      if (!["today", "upcoming", "history"].includes(scope)) return fail(req, res, 400, "نطاق غير صالح");
      const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50", 10) || 50));
      const { rows, total } = store.doctorAppointments({ doctorId, scope, search: cleanStr(q.get("q") || "", 60), status: cleanStr(q.get("status") || "", 20), limit, offset: (page - 1) * limit });
      return sendJson(req, res, 200, { ok: true, appointments: rows.map(enrichAppointment), total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
    }
    const list = doctorId ? store.listAppointmentsByDoctor(doctorId) : store.listAllAppointments();
    return sendJson(req, res, 200, { ok: true, appointments: list.map(enrichAppointment) });
  }
  if (seg[1] === "doctors" && seg[3] === "reviews" && seg[5] === "reply" && method === "PATCH") {
    if (!needRole(["doctor", "secretary", "admin"])) return;
    const doctorId = parseInt(seg[2], 10);
    const reply = cleanStr(body.reply, 500);
    if (reply.length < 2) return fail(req, res, 400, "اكتب رداً من حرفين على الأقل");
    if ((user.role === "doctor" || user.role === "secretary") && user.doctor_id !== doctorId) return fail(req, res, 403, "لا يمكنك الرد على تقييمات عيادة أخرى");
    const row = store.setDoctorReviewReply(Number(seg[4]), doctorId, reply);
    if (!row) return fail(req, res, 404, "التقييم غير موجود لدى هذا الطبيب");
    audit(user, "review.reply", "review", `${doctorId}/${seg[4]}`, "");
    return sendJson(req, res, 200, { ok: true, review: row });
  }
  // Phase I: clinic summary / finance / waitlist / patients / remind / photo
  const resolveDoctorId = (param) => (user.role === "admin" ? parseInt(param || q.get("doctorId") || "0", 10) || null : user.doctor_id);

  if (seg[1] === "doctor" && seg[2] === "summary" && method === "GET") {
    if (!needRole(["doctor", "secretary", "admin"])) return;
    const doctorId = resolveDoctorId();
    if (!doctorId) return fail(req, res, 400, "doctorId مطلوب");
    const sum = store.doctorSummary(doctorId);
    if (user.role === "secretary") { sum.revenueToday = 0; sum.revenueWeek = 0; sum.revenueMonth = 0; }
    return sendJson(req, res, 200, { ok: true, summary: sum });
  }
  if (seg[1] === "doctor" && seg[2] === "finance" && method === "GET") {
    if (!needRole(["doctor", "admin"])) return;
    const doctorId = resolveDoctorId();
    if (!doctorId) return fail(req, res, 400, "doctorId مطلوب");
    const range = cleanStr(q.get("range") || "month", 20);
    const ranges = { today: [todayISO(0), todayISO(0)], week: [todayISO(-6), todayISO(0)], month: [todayISO(-29), todayISO(0)], all: ["", ""] };
    if (!ranges[range]) return fail(req, res, 400, "نطاق غير صالح");
    let [from, to] = ranges[range];
    if (q.get("from") !== null || q.get("to") !== null) {
      from = cleanStr(q.get("from") || "", 10); to = cleanStr(q.get("to") || "", 10);
      if ((from && !parseISODate(from)) || (to && !parseISODate(to)) || (from && to && from > to)) return fail(req, res, 400, "نطاق التاريخ غير صالح (YYYY-MM-DD)");
    }
    const fin = store.doctorFinance(doctorId, from, to);
    return sendJson(req, res, 200, { ok: true, range, from: from || null, to: to || null, ...fin });
  }
  if (seg[1] === "doctor" && seg[2] === "waitlist" && method === "GET") {
    if (!needRole(["doctor", "secretary", "admin"])) return;
    const doctorId = resolveDoctorId();
    if (!doctorId) return fail(req, res, 400, "doctorId مطلوب");
    return sendJson(req, res, 200, { ok: true, entries: store.listWaitlistByDoctor(doctorId) });
  }
  if (seg[1] === "doctor" && seg[2] === "patients" && !seg[3] && method === "GET") {
    if (!needRole(["doctor", "secretary", "admin"])) return;
    const doctorId = resolveDoctorId();
    if (!doctorId) return fail(req, res, 400, "doctorId مطلوب");
    return sendJson(req, res, 200, { ok: true, patients: store.searchDoctorPatients(doctorId, cleanStr(q.get("q") || "", 60)) });
  }
  if (seg[1] === "doctor" && seg[2] === "patients" && seg[3] && method === "GET") {
    if (!needRole(["doctor", "secretary", "admin"])) return;
    const doctorId = resolveDoctorId();
    if (!doctorId) return fail(req, res, 400, "doctorId مطلوب");
    const phone = normalizePhone(seg[3]);
    if (!phone) return fail(req, res, 400, "رقم جوال غير صحيح");
    const appts = store.listAppointmentsByPhone(phone).filter((a) => a.doctor_id === doctorId);
    if (!appts.length) return fail(req, res, 404, "لا زيارات لهذا المريض لدى عيادتك");
    const counts = { total: appts.length, completed: 0, no_show: 0, cancelled: 0, upcoming: 0 };
    const today = todayISO(0);
    for (const a of appts) {
      if (counts[a.status] !== undefined) counts[a.status]++;
      if (["pending", "confirmed"].includes(a.status) && a.date >= today) counts.upcoming++;
    }
    const sorted = [...appts].sort((a2, b2) => String(b2.date).localeCompare(String(a2.date)) || String(b2.slot).localeCompare(String(a2.slot)));
    return sendJson(req, res, 200, { ok: true, phone, counts, lastVisit: (sorted.find((a) => a.status === "completed") || {}).date || "", appointments: sorted.slice(0, 50).map(enrichAppointment) });
  }
  if (seg[1] === "doctor" && seg[2] === "remind" && seg[3] && method === "POST") {
    if (!needRole(["doctor", "secretary", "admin"])) return;
    const appt = store.getAppointmentByRef(cleanStr(seg[3], 20).toUpperCase());
    if (!appt) return fail(req, res, 404, "الحجز غير موجود");
    if ((user.role === "doctor" || user.role === "secretary") && user.doctor_id !== appt.doctor_id) return fail(req, res, 403, "هذا الحجز ليس لعيادتك");
    if (!["pending", "confirmed"].includes(appt.status)) return fail(req, res, 409, "لا يمكن تذكير حجز بحالة «" + appt.status + "»");
    const d = store.getDoctor(appt.doctor_id);
    if (d) await notify(appt.ref, "reminder", appt, d);
    store.markReminderSent(appt.ref);
    audit(user, "appointment.remind", "appointment", appt.ref, appt.phone);
    return sendJson(req, res, 200, { ok: true });
  }
  if (seg[1] === "doctor" && seg[2] === "photo" && method === "POST") {
    if (!needRole(["doctor"])) return;
    const up = decodeUploadedFile(body);
    if (up.error) return fail(req, res, 400, up.error);
    if (!["png", "jpg"].includes(up.ext)) return fail(req, res, 400, "الصورة يجب أن تكون PNG أو JPG");
    const dir = path.join(__dirname, "data", "photos");
    fs.mkdirSync(dir, { recursive: true });
    const fname = `doctor-${user.doctor_id}-${Date.now()}.${up.ext}`;
    fs.writeFileSync(path.join(dir, fname), up.buf);
    const old = store.getDoctor(user.doctor_id);
    if (old && old.photo) { try { fs.unlinkSync(path.join(dir, path.basename(old.photo))); } catch {} }
    const doc = store.setDoctorPhoto(user.doctor_id, "/photos/" + fname);
    audit(user, "doctor.photo", "doctor", user.doctor_id, fname);
    return sendJson(req, res, 200, { ok: true, photo: doc.photo });
  }
  if (seg[1] === "doctor" && seg[2] === "photo" && method === "DELETE") {
    if (!needRole(["doctor"])) return;
    const dir = path.join(__dirname, "data", "photos");
    const old = store.getDoctor(user.doctor_id);
    if (old && old.photo) { try { fs.unlinkSync(path.join(dir, path.basename(old.photo))); } catch {} }
    store.setDoctorPhoto(user.doctor_id, "");
    audit(user, "doctor.photo_delete", "doctor", user.doctor_id, "");
    return sendJson(req, res, 200, { ok: true });
  }

  // Phase I3: clinic staff (secretaries) management — doctor manages own clinic team
  if (seg[1] === "doctor" && seg[2] === "staff" && method === "GET") {
    if (!needRole(["doctor", "admin"])) return;
    const doctorId = resolveDoctorId();
    if (!doctorId) return fail(req, res, 400, "doctorId مطلوب");
    return sendJson(req, res, 200, { ok: true, staff: store.listStaffByDoctor(doctorId) });
  }
  if (seg[1] === "doctor" && seg[2] === "staff" && method === "POST") {
    if (!needRole(["doctor", "admin"])) return;
    const doctorId = resolveDoctorId(body.doctorId);
    if (!doctorId) return fail(req, res, 400, "doctorId مطلوب");
    const phone = normalizePhone(body.phone || "");
    if (!phone) return fail(req, res, 400, "رقم جوال غير صحيح — 9 أرقام تبدأ بـ 7");
    if (!isNonEmptyStr(body.name, 2, 80)) return fail(req, res, 400, "اسم الموظف مطلوب (حرفان على الأقل)");
    if (ADMIN_PHONES.has(phone)) return fail(req, res, 409, "هذا الرقم مشرف منصة ولا يمكن إضافته كسكرتيرة عيادة");
    if (store.getDoctorByPhone(phone) || store.getLabByPhone(phone) || store.getPharmacyByPhone(phone)) return fail(req, res, 409, "هذا الرقم مسجل لدى منشأة أخرى في المنصة — لا يمكن استعماله لسكرتيرة عيادة");
    if (store.getStaffByPhone(phone)) return fail(req, res, 409, "هذا الرقم مضاف مسبقاً كسكرتيرة عيادة");
    let row;
    try { row = store.addStaff({ doctorId, phone, name: cleanStr(body.name, 80) }); }
    catch (e) { if (e.code === "STAFF_PHONE_TAKEN") return fail(req, res, 409, "هذا الرقم مضاف مسبقاً كسكرتيرة عيادة"); throw e; }
    audit(user, "doctor.staff_add", "doctor", doctorId, phone);
    return sendJson(req, res, 201, { ok: true, staff: row });
  }
  if (seg[1] === "doctor" && seg[2] === "staff" && seg[3] && method === "DELETE") {
    if (!needRole(["doctor", "admin"])) return;
    const doctorId = user.role === "admin" ? null : user.doctor_id;
    const ok = store.removeStaff(parseInt(seg[3], 10), doctorId);
    if (!ok) return fail(req, res, 404, "الموظف غير موجود لدى عيادتك");
    audit(user, "doctor.staff_remove", "doctor", seg[3], "");
    return sendJson(req, res, 200, { ok: true });
  }

  // Doctor self-service: holidays, blocked slots, public profile.
  if (seg[1] === "doctor" && (seg[2] === "holidays" || seg[2] === "blocked" || seg[2] === "profile") && method === "PATCH") {
    if (!needRole(["doctor", "admin"])) return;
    const doctorId = user.role === "admin" ? parseInt(body.doctorId || q.get("doctorId") || "0", 10) : user.doctor_id;
    const doc = doctorId ? store.getDoctor(doctorId) : null;
    if (!doc) return fail(req, res, 404, "الطبيب غير موجود");
    const validDate = (s) => { const v = cleanStr(s, 10); return parseISODate(v) ? v : null; };
    if (seg[2] === "holidays") {
      let holidays = [...(doc.holidays || [])];
      if (Array.isArray(body.holidays)) {
        holidays = [...new Set(body.holidays.map(validDate).filter(Boolean))].sort();
        if (holidays.length !== new Set(body.holidays.map((x) => cleanStr(x, 10))).size) return fail(req, res, 400, "صيغة تاريخ غير صالحة في قائمة الإجازات");
      } else {
        const date = validDate(body.date);
        if (!date) return fail(req, res, 400, "تاريخ غير صالح (YYYY-MM-DD)");
        holidays = body.action === "remove" ? holidays.filter((h) => h !== date) : [...new Set([...holidays, date])].sort();
      }
      const updated = store.setDoctorHolidays(doc.id, holidays);
      return sendJson(req, res, 200, { ok: true, holidays: updated.holidays });
    }
    if (seg[2] === "blocked") {
      const date = validDate(body.date);
      const slot = cleanStr(body.slot, 20);
      if (!date) return fail(req, res, 400, "تاريخ غير صالح");
      const bDt = parseISODate(date); if (!effectiveSlots(doc, bDt.getDay()).includes(slot)) return fail(req, res, 400, "الوقت ليس من أوقات دوام هذا الطبيب");
      let blocked = (doc.blocked_slots || []).filter((b) => !(b.date === date && b.slot === slot));
      if (body.action !== "remove") blocked = [...blocked, { date, slot }];
      const updated = store.setDoctorBlockedSlots(doc.id, blocked);
      return sendJson(req, res, 200, { ok: true, blocked_slots: updated.blocked_slots });
    }
    // profile
    const fields = {};
    for (const k of ["hours", "address", "bio", "qualifications"]) if (body[k] !== undefined) fields[k] = cleanStr(body[k], k === "bio" ? 1000 : 300);
    if (body.languages !== undefined) fields.languages = (Array.isArray(body.languages) ? body.languages : String(body.languages).split(",")).map((x) => cleanStr(x, 30)).filter(Boolean).slice(0, 6);
    for (const k of ["phone", "whatsapp"]) {
      if (body[k] === undefined) continue;
      const raw = cleanStr(body[k], 20);
      if (!raw) { fields[k] = ""; continue; }
      const norm = normalizePhone(raw);
      if (!norm) return fail(req, res, 400, `رقم ${k === "phone" ? "الجوال" : "واتساب"} غير صحيح`);
      fields[k] = norm;
    }
    if (body.services !== undefined) {
      const v = validateServices(body.services);
      if (v.error) return fail(req, res, 400, v.error);
      fields.services = v.services || [];
    }
    if (body.insurance !== undefined) {
      const v = validateInsurance(body.insurance);
      if (v.error) return fail(req, res, 400, v.error);
      fields.insurance = v.insurance || [];
    }
    if (body.insuranceCoverage !== undefined) {
      const v = validateInsuranceCoverage(body.insuranceCoverage);
      if (v.error) return fail(req, res, 400, v.error);
      fields.insurance_coverage = v.coverage || {};
    }
    if (body.teleconsult !== undefined) {
      const arr = Array.isArray(body.teleconsult) ? body.teleconsult : [body.teleconsult];
      const tele = [...new Set(arr.map((x) => cleanStr(x, 20)).filter(Boolean))];
      if (!tele.every((x) => ["video", "phone"].includes(x))) return fail(req, res, 400, "أنواع الاستشارة عن بُعد المدعومة: video، phone");
      fields.teleconsult = tele;
    }
    if (body.fee !== undefined) { const fee = parseInt(body.fee, 10); if (!(fee >= 0)) return fail(req, res, 400, "سعر الكشفية غير صحيح"); fields.fee = fee; }
    if (body.slots !== undefined) {
      const slots = Array.isArray(body.slots) ? [...new Set(body.slots.map((s) => cleanStr(s, 20)).filter(Boolean))] : [];
      const slotOkP = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})\s*(ص|م)$/); return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] <= 59; };
      if (!slots.length || !slots.every(slotOkP)) return fail(req, res, 400, "صيغة وقت غير صالحة — مثال: 09:00 ص");
      fields.slots = slots;
    }
    if (body.workdays !== undefined) {
      const wd = Array.isArray(body.workdays) ? [...new Set(body.workdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))] : [];
      if (!wd.length) return fail(req, res, 400, "أيام الدوام غير صالحة");
      fields.workdays = wd;
    }
    const capIn = body.capacityPerSlot !== undefined ? body.capacityPerSlot : body.capacity_per_slot;
    if (capIn !== undefined) { const cap = parseInt(capIn, 10); if (!(cap >= 1 && cap <= 10)) return fail(req, res, 400, "سعة الوقت يجب أن تكون بين 1 و10 مرضى"); fields.capacity_per_slot = cap; }
    const winIn = body.bookingWindowDays !== undefined ? body.bookingWindowDays : body.booking_window_days;
    if (winIn !== undefined) { const win = parseInt(winIn, 10); if (!(win >= 1 && win <= 60)) return fail(req, res, 400, "نافذة الحجز يجب أن تكون بين 1 و60 يوماً"); fields.booking_window_days = win; }
    if (body.weekdaySlots !== undefined) {
      const slotOkW = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})\s*(ص|م)$/); return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] <= 59; };
      const src = body.weekdaySlots && typeof body.weekdaySlots === "object" && !Array.isArray(body.weekdaySlots) ? body.weekdaySlots : null;
      if (!src) return fail(req, res, 400, "أوقات الأيام غير صالحة");
      const ws = {};
      for (const [k, v] of Object.entries(src)) {
        const dow = parseInt(k, 10);
        if (!(dow >= 0 && dow <= 6)) return fail(req, res, 400, "يوم غير صالح في أوقات الأيام");
        const arr = Array.isArray(v) ? [...new Set(v.map((s) => cleanStr(s, 20)).filter(Boolean))] : [];
        if (arr.length && !arr.every(slotOkW)) return fail(req, res, 400, "صيغة وقت غير صالحة في أوقات الأيام — مثال: 09:00 ص");
        if (arr.length) ws[String(dow)] = arr;
      }
      fields.weekday_slots = ws;
    }
    return sendJson(req, res, 200, { ok: true, doctor: store.updateDoctorProfile(doc.id, fields) });
  }
  if (seg[1] === "admin") {
    if (!needRole(["admin"], "هذه الصلاحية للإدارة فقط")) return;
    if (seg[2] === "stats" && method === "GET") return sendJson(req, res, 200, { ok: true, stats: store.stats() });
    if (seg[2] === "waitlist" && method === "GET") {
      return sendJson(req, res, 200, { ok: true, entries: store.listWaitlistAll(200) });
    }
    if (seg[2] === "metrics" && method === "GET") {
      return sendJson(req, res, 200, { ok: true, metrics: store.metrics(parseInt(q.get("days") || "7", 10)) });
    }
    if (seg[2] === "lab-orders" && method === "GET") {
      const paged = ["page", "limit", "q", "status", "from", "to", "labId"].some((k) => q.get(k) !== null);
      if (!paged) return sendJson(req, res, 200, { ok: true, orders: store.listLabOrdersByLab(null).map(enrichLabOrder) });
      const from = cleanStr(q.get("from") || "", 10), to = cleanStr(q.get("to") || "", 10);
      if ((from && !parseISODate(from)) || (to && !parseISODate(to)) || (from && to && from > to)) return fail(req, res, 400, "نطاق التاريخ غير صالح (YYYY-MM-DD)");
      const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(q.get("limit") || "25", 10) || 25));
      const { rows, total } = store.adminLabOrders({ search: cleanStr(q.get("q") || "", 60), status: cleanStr(q.get("status") || "", 20), labId: parseInt(q.get("labId") || "0", 10), from, to, limit, offset: (page - 1) * limit });
      return sendJson(req, res, 200, { ok: true, orders: rows.map(enrichLabOrder), total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
    }
    if (seg[2] === "pharmacy-orders" && method === "GET") {
      const paged = ["page", "limit", "q", "status", "from", "to", "pharmacyId"].some((k) => q.get(k) !== null);
      if (!paged) return sendJson(req, res, 200, { ok: true, orders: store.listPharmacyOrdersByPharmacy(null).map(enrichPharmacyOrder) });
      const from = cleanStr(q.get("from") || "", 10), to = cleanStr(q.get("to") || "", 10);
      if ((from && !parseISODate(from)) || (to && !parseISODate(to)) || (from && to && from > to)) return fail(req, res, 400, "نطاق التاريخ غير صالح (YYYY-MM-DD)");
      const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(q.get("limit") || "25", 10) || 25));
      const { rows, total } = store.adminPharmacyOrders({ search: cleanStr(q.get("q") || "", 60), status: cleanStr(q.get("status") || "", 20), pharmacyId: parseInt(q.get("pharmacyId") || "0", 10), from, to, limit, offset: (page - 1) * limit });
      return sendJson(req, res, 200, { ok: true, orders: rows.map(enrichPharmacyOrder), total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
    }
    if (seg[2] === "labs" && method === "POST") {
      const phone = normalizePhone(body.phone || "");
      if (!isNonEmptyStr(body.name, 2, 120) || !isNonEmptyStr(body.area, 1, 60)) return fail(req, res, 400, "اسم المختبر والمديرية مطلوبان");
      const tc = validateTests(body.tests);
      if (tc.error) return fail(req, res, 400, tc.error);
      const slotOk2 = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})\s*(ص|م)$/); return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] <= 59; };
      let slots = Array.isArray(body.slots) ? [...new Set(body.slots.map((s) => cleanStr(s, 20)).filter(Boolean))] : [];
      if (!slots.length) slots = ["08:00 ص", "09:00 ص", "10:00 ص", "11:00 ص", "04:00 م", "05:00 م"];
      if (!slots.every(slotOk2)) return fail(req, res, 400, "صيغة وقت غير صالحة — مثال: 09:00 ص");
      const lab = store.insertLab({
        name: cleanStr(body.name, 120), area: cleanStr(body.area, 60), address: cleanStr(body.address, 300),
        phone: phone || "", whatsapp: phone || "", hours: cleanStr(body.hours, 60),
        slots, tests: tc.tests || [], homeCollection: !!body.homeCollection, capacityPerSlot: parseInt(body.capacityPerSlot, 10) || 1,
      });
      audit(user, "lab.create", "lab", lab.id, lab.name);
      return sendJson(req, res, 201, { ok: true, lab });
    }
    if (seg[2] === "labs" && seg[4] === "active" && method === "PATCH") {
      const id = Number(seg[3]);
      if (!store.getLab(id)) return fail(req, res, 404, "المختبر غير موجود");
      store.setLabActive(id, body.active !== false);
      audit(user, body.active === false ? "lab.deactivate" : "lab.activate", "lab", id, "");
      return sendJson(req, res, 200, { ok: true, lab: store.getLab(id) });
    }
    if (seg[2] === "pharmacies" && method === "POST") {
      const phone = normalizePhone(body.phone || "");
      if (!isNonEmptyStr(body.name, 2, 120) || !isNonEmptyStr(body.area, 1, 60)) return fail(req, res, 400, "اسم الصيدلية والمديرية مطلوبان");
      const fee = parseInt(body.deliveryFee, 10);
      const pharm = store.insertPharmacy({
        name: cleanStr(body.name, 120), area: cleanStr(body.area, 60), address: cleanStr(body.address, 300),
        phone: phone || "", whatsapp: phone || "", hours: cleanStr(body.hours, 60),
        delivery: !!body.delivery, deliveryFee: fee >= 0 ? fee : 0, is24h: !!body.is24h,
        services: Array.isArray(body.services) ? body.services.map((s) => cleanStr(s, 60)).filter(Boolean).slice(0, 12) : [],
      });
      audit(user, "pharmacy.create", "pharmacy", pharm.id, pharm.name);
      return sendJson(req, res, 201, { ok: true, pharmacy: pharm });
    }
    if (seg[2] === "pharmacies" && seg[4] === "active" && method === "PATCH") {
      const id = Number(seg[3]);
      if (!store.getPharmacy(id)) return fail(req, res, 404, "الصيدلية غير موجودة");
      store.setPharmacyActive(id, body.active !== false);
      audit(user, body.active === false ? "pharmacy.deactivate" : "pharmacy.activate", "pharmacy", id, "");
      return sendJson(req, res, 200, { ok: true, pharmacy: store.getPharmacy(id) });
    }
    if (seg[2] === "audit" && method === "GET") {
      const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50", 10) || 50));
      const { rows, total } = store.listAuditFiltered({ search: cleanStr(q.get("q") || "", 60), actor: cleanStr(q.get("actor") || "", 20), entity: cleanStr(q.get("entity") || "", 30), limit, offset: (page - 1) * limit });
      return sendJson(req, res, 200, { ok: true, entries: rows, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
    }
    if (seg[2] === "finance" && method === "GET") {
      const from = cleanStr(q.get("from") || "", 10), to = cleanStr(q.get("to") || "", 10);
      if ((from && !parseISODate(from)) || (to && !parseISODate(to)) || (from && to && from > to)) return fail(req, res, 400, "نطاق التاريخ غير صالح (YYYY-MM-DD)");
      const rateRaw = q.get("rate") !== null ? parseFloat(q.get("rate")) : parseFloat(store.getSetting("commission_rate", "") || process.env.COMMISSION_RATE || "0.05");
      if (!(rateRaw >= 0 && rateRaw <= 0.5)) return fail(req, res, 400, "نسبة العمولة يجب أن تكون بين 0 و0.5");
      const rate = Math.round(rateRaw * 10000) / 10000;
      audit(user, "finance.view", "report", "", `rate=${rate} from=${from || "-"} to=${to || "-"} format=${q.get("format") || "json"}`);
      const data = store.finance(from, to);
      const typeAr = { doctor: "عيادة/طبيب", lab: "مختبر", pharmacy: "صيدلية" };
      const rows = [...data.doctors, ...data.labs, ...data.pharmacies]
        .map((r) => ({ ...r, typeAr: typeAr[r.type] || r.type, commission: Math.round(r.gross * rate), net: r.gross - Math.round(r.gross * rate) }))
        .sort((a, b) => b.gross - a.gross);
      const totals = rows.reduce((s, r) => ({ orders: s.orders + r.orders, gross: s.gross + r.gross, commission: s.commission + r.commission, net: s.net + r.net }), { orders: 0, gross: 0, commission: 0, net: 0 });
      if (q.get("format") === "csv") {
        const escCsv = (v) => '"' + String(v ?? "").replace(/"/g, '""') + '"';
        const lines = ["entity_type,name,orders,gross_yer,commission_yer,net_yer"];
        for (const r of rows) lines.push([escCsv(r.typeAr), escCsv(r.name), r.orders, r.gross, r.commission, r.net].join(","));
        lines.push([escCsv("الإجمالي"), escCsv(""), totals.orders, totals.gross, totals.commission, totals.net].join(","));
        const csv = "\uFEFF" + lines.join("\r\n") + "\r\n";
        res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=tabibi-finance.csv", "Cache-Control": "no-store" });
        return res.end(csv);
      }
      return sendJson(req, res, 200, { ok: true, rate, from: from || null, to: to || null, rows, totals });
    }
    if (seg[2] === "notifications" && method === "GET") {
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "100", 10) || 100));
      return sendJson(req, res, 200, { ok: true, notifications: store.listNotifications({ status: q.get("status") || "", ref: (q.get("ref") || "").toUpperCase(), kind: cleanStr(q.get("kind") || "", 30), limit }) });
    }
    if (seg[2] === "appointments" && method === "GET") {
      const doctorId = parseInt(q.get("doctorId") || "0", 10);
      const paged = ["page", "limit", "q", "status", "from", "to"].some((k) => q.get(k) !== null);
      if (!paged) {
        const list = doctorId ? store.listAppointmentsByDoctor(doctorId, false) : store.listAllAppointments(300);
        return sendJson(req, res, 200, { ok: true, appointments: list.map(enrichAppointment) });
      }
      const from = cleanStr(q.get("from") || "", 10), to = cleanStr(q.get("to") || "", 10);
      if ((from && !parseISODate(from)) || (to && !parseISODate(to)) || (from && to && from > to)) return fail(req, res, 400, "نطاق التاريخ غير صالح (YYYY-MM-DD)");
      const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(q.get("limit") || "25", 10) || 25));
      const { rows, total } = store.adminAppointments({ search: cleanStr(q.get("q") || "", 60), status: cleanStr(q.get("status") || "", 20), doctorId, from, to, limit, offset: (page - 1) * limit });
      return sendJson(req, res, 200, { ok: true, appointments: rows.map(enrichAppointment), total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
    }
    if (seg[2] === "doctors" && method === "POST") {
      const phone = normalizePhone(body.phone || "");
      const slotOk = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})\s*(ص|م)$/); return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] <= 59; };
      const slots = Array.isArray(body.slots) ? [...new Set(body.slots.map((s) => cleanStr(s, 20)).filter(Boolean))] : [];
      let workdays = [0, 1, 2, 3, 4];
      if (body.workdays !== undefined) {
        workdays = Array.isArray(body.workdays) ? [...new Set(body.workdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))] : [];
        if (!workdays.length) return fail(req, res, 400, "أيام الدوام غير صالحة");
      }
      if (!isNonEmptyStr(body.name, 2, 100) || !isNonEmptyStr(body.spec, 2, 60) || !isNonEmptyStr(body.clinic, 2, 120) || !isNonEmptyStr(body.area, 1, 60))
        return fail(req, res, 400, "الاسم والتخصص والعيادة والمنطقة مطلوبة");
      if (body.gender && !["m", "f"].includes(body.gender)) return fail(req, res, 400, "الجنس يجب أن يكون m أو f");
      if (!slots.length) return fail(req, res, 400, "أضف أوقاتاً متاحة واحدة على الأقل");
      if (!slots.every(slotOk)) return fail(req, res, 400, "صيغة وقت غير صالحة — مثال: 09:00 ص أو 04:00 م");
      const fee = parseInt(body.fee, 10);
      if (!(fee >= 0)) return fail(req, res, 400, "سعر الكشفية غير صحيح");
      const svcCheck = validateServices(body.services);
      if (svcCheck.error) return fail(req, res, 400, svcCheck.error);
      const insCheck = validateInsurance(body.insurance);
      if (insCheck.error) return fail(req, res, 400, insCheck.error);
      const teleArr = Array.isArray(body.teleconsult) ? [...new Set(body.teleconsult.map((x) => cleanStr(x, 20)).filter(Boolean))] : [];
      if (!teleArr.every((x) => ["video", "phone"].includes(x))) return fail(req, res, 400, "أنواع الاستشارة عن بُعد المدعومة: video، phone");
      const doctor = store.insertDoctor({
        name: cleanStr(body.name, 100), spec: cleanStr(body.spec, 60), gender: body.gender || "m",
        area: cleanStr(body.area, 60), clinic: cleanStr(body.clinic, 120), address: cleanStr(body.address, 200),
        phone: phone || "", whatsapp: phone || "", fee, exp: parseInt(body.exp, 10) || 0,
        hours: cleanStr(body.hours, 60), bio: cleanStr(body.bio, 1000), qualifications: cleanStr(body.qualifications, 300),
        languages: ["العربية"], tags: Array.isArray(body.tags) ? body.tags.map((t) => cleanStr(t, 40)).filter(Boolean) : [],
        workdays, slots, holidays: [],
        services: svcCheck.services || [{ name: "كشفية عامة", price: fee, duration: 30 }],
        insurance: insCheck.insurance || [],
        teleconsult: teleArr,
      });
      audit(user, "doctor.create", "doctor", doctor.id, doctor.name);
      return sendJson(req, res, 201, { ok: true, doctor });
    }
    if (seg[2] === "doctors" && seg[4] === "active" && method === "PATCH") {
      const id = Number(seg[3]);
      if (!store.getDoctor(id)) return fail(req, res, 404, "الطبيب غير موجود");
      store.setDoctorActive(id, body.active !== false);
      audit(user, body.active === false ? "doctor.deactivate" : "doctor.activate", "doctor", id, "");
      return sendJson(req, res, 200, { ok: true, doctor: store.getDoctor(id) });
    }
    // ---- Phase G: full facility lists (incl. inactive) + admin edits ----
    if (seg[2] === "doctors" && !seg[3] && method === "GET") return sendJson(req, res, 200, { ok: true, doctors: store.listAllDoctors() });
    if (seg[2] === "labs" && !seg[3] && method === "GET") return sendJson(req, res, 200, { ok: true, labs: store.listAllLabs() });
    if (seg[2] === "pharmacies" && !seg[3] && method === "GET") return sendJson(req, res, 200, { ok: true, pharmacies: store.listAllPharmacies() });

    const slotFmtOk = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})\s*(ص|م)$/); return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] <= 59; };

    if (seg[2] === "doctors" && seg[3] && !seg[4] && method === "PATCH") {
      const id = Number(seg[3]);
      if (!store.getDoctor(id)) return fail(req, res, 404, "الطبيب غير موجود");
      const f = {};
      if (body.name !== undefined) { if (!isNonEmptyStr(body.name, 2, 100)) return fail(req, res, 400, "الاسم غير صالح"); f.name = cleanStr(body.name, 100); }
      if (body.spec !== undefined) { if (!isNonEmptyStr(body.spec, 2, 60)) return fail(req, res, 400, "التخصص غير صالح"); f.spec = cleanStr(body.spec, 60); }
      if (body.clinic !== undefined) { if (!isNonEmptyStr(body.clinic, 2, 120)) return fail(req, res, 400, "العيادة غير صالحة"); f.clinic = cleanStr(body.clinic, 120); }
      if (body.area !== undefined) { if (!isNonEmptyStr(body.area, 1, 60)) return fail(req, res, 400, "المديرية غير صالحة"); f.area = cleanStr(body.area, 60); }
      if (body.gender !== undefined) { if (!["m", "f"].includes(body.gender)) return fail(req, res, 400, "الجنس يجب أن يكون m أو f"); f.gender = body.gender; }
      if (body.phone !== undefined) f.phone = normalizePhone(body.phone) || "";
      if (body.whatsapp !== undefined) f.whatsapp = normalizePhone(body.whatsapp) || "";
      if (body.fee !== undefined) { const fee = parseInt(body.fee, 10); if (!(fee >= 0)) return fail(req, res, 400, "سعر الكشفية غير صحيح"); f.fee = fee; }
      if (body.exp !== undefined) { const ex = parseInt(body.exp, 10); if (!(ex >= 0)) return fail(req, res, 400, "سنوات الخبرة غير صحيحة"); f.exp = ex; }
      if (body.address !== undefined) f.address = cleanStr(body.address, 200);
      if (body.hours !== undefined) f.hours = cleanStr(body.hours, 60);
      if (body.bio !== undefined) f.bio = cleanStr(body.bio, 1000);
      if (body.qualifications !== undefined) f.qualifications = cleanStr(body.qualifications, 300);
      if (body.slots !== undefined) {
        const slots = Array.isArray(body.slots) ? [...new Set(body.slots.map((s) => cleanStr(s, 20)).filter(Boolean))] : [];
        if (!slots.length || !slots.every(slotFmtOk)) return fail(req, res, 400, "صيغة وقت غير صالحة — مثال: 09:00 ص");
        f.slots = slots;
      }
      if (body.workdays !== undefined) {
        const wd = Array.isArray(body.workdays) ? [...new Set(body.workdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))] : [];
        if (!wd.length) return fail(req, res, 400, "أيام الدوام غير صالحة");
        f.workdays = wd;
      }
      if (body.capacityPerSlot !== undefined) { const cap = parseInt(body.capacityPerSlot, 10); if (!(cap >= 1 && cap <= 10)) return fail(req, res, 400, "سعة الوقت يجب أن تكون بين 1 و10 مرضى"); f.capacity_per_slot = cap; }
      if (body.bookingWindowDays !== undefined) { const win = parseInt(body.bookingWindowDays, 10); if (!(win >= 1 && win <= 60)) return fail(req, res, 400, "نافذة الحجز يجب أن تكون بين 1 و60 يوماً"); f.booking_window_days = win; }
      if (body.weekdaySlots !== undefined) {
        const src = body.weekdaySlots && typeof body.weekdaySlots === "object" && !Array.isArray(body.weekdaySlots) ? body.weekdaySlots : null;
        if (!src) return fail(req, res, 400, "أوقات الأيام غير صالحة");
        const ws = {};
        for (const [k, v] of Object.entries(src)) {
          const dow = parseInt(k, 10);
          if (!(dow >= 0 && dow <= 6)) return fail(req, res, 400, "يوم غير صالح في أوقات الأيام");
          const arr = Array.isArray(v) ? [...new Set(v.map((x) => cleanStr(x, 20)).filter(Boolean))] : [];
          if (arr.length && !arr.every(slotFmtOk)) return fail(req, res, 400, "صيغة وقت غير صالحة في أوقات الأيام");
          if (arr.length) ws[String(dow)] = arr;
        }
        f.weekday_slots = ws;
      }
      if (body.services !== undefined) { const c = validateServices(body.services); if (c.error) return fail(req, res, 400, c.error); f.services = c.services; }
      if (body.insurance !== undefined) { const c = validateInsurance(body.insurance); if (c.error) return fail(req, res, 400, c.error); f.insurance = c.insurance; }
      if (body.insuranceCoverage !== undefined) { const c = validateInsuranceCoverage(body.insuranceCoverage); if (c.error) return fail(req, res, 400, c.error); f.insurance_coverage = c.coverage || {}; }
      if (body.teleconsult !== undefined) {
        const ta = Array.isArray(body.teleconsult) ? [...new Set(body.teleconsult.map((x) => cleanStr(x, 20)).filter(Boolean))] : [];
        if (!ta.every((x) => ["video", "phone"].includes(x))) return fail(req, res, 400, "أنواع الاستشارة عن بُعد المدعومة: video، phone");
        f.teleconsult = ta;
      }
      if (body.tags !== undefined) f.tags = Array.isArray(body.tags) ? body.tags.map((x) => cleanStr(x, 40)).filter(Boolean).slice(0, 12) : [];
      const doc = store.updateDoctorAdmin(id, f);
      audit(user, "doctor.update", "doctor", id, doc.name);
      return sendJson(req, res, 200, { ok: true, doctor: doc });
    }

    if (seg[2] === "labs" && seg[3] && !seg[4] && method === "PATCH") {
      const id = Number(seg[3]);
      if (!store.getLab(id)) return fail(req, res, 404, "المختبر غير موجود");
      const f = {};
      if (body.name !== undefined) { if (!isNonEmptyStr(body.name, 2, 120)) return fail(req, res, 400, "الاسم غير صالح"); f.name = cleanStr(body.name, 120); }
      if (body.area !== undefined) { if (!isNonEmptyStr(body.area, 1, 60)) return fail(req, res, 400, "المديرية غير صالحة"); f.area = cleanStr(body.area, 60); }
      if (body.address !== undefined) f.address = cleanStr(body.address, 300);
      if (body.phone !== undefined) f.phone = normalizePhone(body.phone) || "";
      if (body.whatsapp !== undefined) f.whatsapp = normalizePhone(body.whatsapp) || "";
      if (body.hours !== undefined) f.hours = cleanStr(body.hours, 60);
      if (body.slots !== undefined) {
        const slots = Array.isArray(body.slots) ? [...new Set(body.slots.map((s) => cleanStr(s, 20)).filter(Boolean))] : [];
        if (!slots.length || !slots.every(slotFmtOk)) return fail(req, res, 400, "صيغة وقت غير صالحة — مثال: 09:00 ص");
        f.slots = slots;
      }
      if (body.tests !== undefined) { const tc = validateTests(body.tests); if (tc.error) return fail(req, res, 400, tc.error); f.tests = tc.tests || []; }
      if (body.homeCollection !== undefined) f.home_collection = body.homeCollection ? 1 : 0;
      const lab = store.updateLabAdmin(id, f);
      audit(user, "lab.update", "lab", id, lab.name);
      return sendJson(req, res, 200, { ok: true, lab });
    }

    if (seg[2] === "pharmacies" && seg[3] && !seg[4] && method === "PATCH") {
      const id = Number(seg[3]);
      if (!store.getPharmacy(id)) return fail(req, res, 404, "الصيدلية غير موجودة");
      const f = {};
      if (body.name !== undefined) { if (!isNonEmptyStr(body.name, 2, 120)) return fail(req, res, 400, "الاسم غير صالح"); f.name = cleanStr(body.name, 120); }
      if (body.area !== undefined) { if (!isNonEmptyStr(body.area, 1, 60)) return fail(req, res, 400, "المديرية غير صالحة"); f.area = cleanStr(body.area, 60); }
      if (body.address !== undefined) f.address = cleanStr(body.address, 300);
      if (body.phone !== undefined) f.phone = normalizePhone(body.phone) || "";
      if (body.whatsapp !== undefined) f.whatsapp = normalizePhone(body.whatsapp) || "";
      if (body.hours !== undefined) f.hours = cleanStr(body.hours, 60);
      if (body.deliveryFee !== undefined) { const fee = parseInt(body.deliveryFee, 10); if (!(fee >= 0)) return fail(req, res, 400, "رسوم التوصيل غير صحيحة"); f.delivery_fee = fee; }
      if (body.delivery !== undefined) f.delivery = body.delivery ? 1 : 0;
      if (body.is24h !== undefined) f.is24h = body.is24h ? 1 : 0;
      if (body.services !== undefined) f.services = Array.isArray(body.services) ? body.services.map((s) => cleanStr(s, 60)).filter(Boolean).slice(0, 12) : [];
      const pharm = store.updatePharmacyAdmin(id, f);
      audit(user, "pharmacy.update", "pharmacy", id, pharm.name);
      return sendJson(req, res, 200, { ok: true, pharmacy: pharm });
    }

    // ---- Phase G: ops queues + system health ----
    if (seg[2] === "queues" && method === "GET") return sendJson(req, res, 200, { ok: true, queues: store.opsQueues() });

    if (seg[2] === "health" && method === "GET") {
      let dbSizeMb = 0;
      try {
        const base = path.resolve(process.env.DATABASE_PATH || "data/tabibi.db");
        let bytes = 0;
        for (const f of [base, base + "-wal", base + "-shm"]) { try { bytes += fs.statSync(f).size; } catch {} }
        dbSizeMb = Math.round(bytes / 1024 / 10.24) / 100;
      } catch {}
      return sendJson(req, res, 200, {
        ok: true,
        health: {
          config: {
            notifyProvider: !!process.env.NOTIFY_WEBHOOK_URL,
            payments: !!process.env.PAYMENT_WEBHOOK_URL,
            paymentSecret: !!process.env.PAYMENT_WEBHOOK_SECRET,
            actionLinkSecret: !!actionSecret(),
            callSecret: !!process.env.CALL_LINK_SECRET,
            otpSecret: !!process.env.OTP_SECRET,
            onlinePay: process.env.DISABLE_ONLINE_PAY !== "true",
            appBaseUrl: !!process.env.APP_BASE_URL,
            production: IS_PROD,
            maintenance: store.getSetting("maintenance_mode", "") === "1",
          },
          notifications: store.opsQueues().notifications,
          dbSizeMb,
          uptimeSec: Math.round(process.uptime()),
          commissionRate: store.getSetting("commission_rate", "") || process.env.COMMISSION_RATE || "0.05",
          commissionSource: store.getSetting("commission_rate", "") ? "saved" : (process.env.COMMISSION_RATE ? "env" : "default"),
        },
      });
    }

    // ---- Phase G: notification manual resend ----
    if (seg[2] === "notifications" && seg[4] === "resend" && method === "POST") {
      const id = Number(seg[3]);
      const n = store.getNotification(id);
      if (!n) return fail(req, res, 404, "الإشعار غير موجود");
      if (n.status === "sent") return fail(req, res, 409, "أُرسل أصلاً — لا حاجة لإعادة الإرسال");
      const upd = store.resetNotification(id);
      audit(user, "notification.resend", "notification", id, `${n.channel} -> ${n.recipient}`);
      retryNotifications();
      return sendJson(req, res, 200, { ok: true, notification: upd });
    }

    // ---- Phase G: reviews moderation ----
    if (seg[2] === "reviews" && method === "GET") {
      const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(q.get("limit") || "25", 10) || 25));
      const search = (q.get("q") || "").trim().toLowerCase();
      const kindFilter = q.get("kind") || "";
      const sources = { doctor: store.adminDoctorReviews(), lab: store.adminLabReviewsList(), pharmacy: store.adminPharmacyReviewsList() };
      let all = [];
      for (const [kind, rows] of Object.entries(sources)) {
        if (kindFilter && kindFilter !== kind) continue;
        for (const r of rows) all.push({ id: r.id, kind, target: r.target_name || "", patient_name: r.patient_name, rating: r.rating, comment: r.comment || "", hidden: !!r.hidden, created_at: r.created_at, ref: r.booking_ref || r.lab_order_ref || r.pharmacy_order_ref || "" });
      }
      if (search) all = all.filter((x) => (x.patient_name + " " + x.target + " " + x.comment).toLowerCase().includes(search));
      all.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")) || b.id - a.id);
      const total = all.length;
      return sendJson(req, res, 200, { ok: true, reviews: all.slice((page - 1) * limit, page * limit), total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) });
    }
    if (seg[2] === "reviews" && seg[5] === "hide" && method === "PATCH") {
      const row = store.setReviewHidden(seg[3], Number(seg[4]), body.hidden !== false);
      if (!row) return fail(req, res, 404, "التقييم غير موجود");
      audit(user, body.hidden === false ? "review.unhide" : "review.hide", "review", `${seg[3]}/${seg[4]}`, "");
      return sendJson(req, res, 200, { ok: true, review: row });
    }

    // ---- Phase G: phone blocklist ----
    if (seg[2] === "blocked-phones" && method === "GET") {
      return sendJson(req, res, 200, { ok: true, phones: store.listBlockedPhones(cleanStr(q.get("q") || "", 20)) });
    }
    if (seg[2] === "blocked-phones" && method === "POST") {
      const phone = normalizePhone(body.phone);
      if (!phone) return fail(req, res, 400, "رقم جوال يمني غير صحيح");
      const entry = store.blockPhone(phone, cleanStr(body.reason, 200), user.phone);
      audit(user, "phone.block", "blocked_phone", phone, cleanStr(body.reason, 200));
      return sendJson(req, res, 201, { ok: true, entry });
    }
    if (seg[2] === "blocked-phones" && seg[3] && method === "DELETE") {
      const phone = normalizePhone(seg[3]);
      if (!phone || !store.unblockPhone(phone)) return fail(req, res, 404, "الرقم غير محظور");
      audit(user, "phone.unblock", "blocked_phone", phone, "");
      return sendJson(req, res, 200, { ok: true });
    }

    // ---- Phase G: saved settings (commission rate) ----
    if (seg[2] === "settings" && method === "GET") {
      return sendJson(req, res, 200, {
        ok: true,
        commissionRate: store.getSetting("commission_rate", ""), envRate: process.env.COMMISSION_RATE || "0.05",
        maintenance: store.getSetting("maintenance_mode", "") === "1",
        maintenanceMessage: store.getSetting("maintenance_message", ""),
      });
    }
    if (seg[2] === "settings" && method === "POST") {
      let touched = false;
      if (body.commissionRate !== undefined) {
        const rate = parseFloat(body.commissionRate);
        if (!(rate >= 0 && rate <= 0.5)) return fail(req, res, 400, "نسبة العمولة يجب أن تكون بين 0 و0.5");
        const val = String(Math.round(rate * 10000) / 10000);
        store.setSetting("commission_rate", val);
        audit(user, "settings.commission", "setting", "commission_rate", val);
        touched = true;
      }
      if (body.maintenance !== undefined) {
        store.setSetting("maintenance_mode", body.maintenance ? "1" : "0");
        audit(user, body.maintenance ? "settings.maintenance_on" : "settings.maintenance_off", "setting", "maintenance_mode", body.maintenance ? "1" : "0");
        touched = true;
      }
      if (body.maintenanceMessage !== undefined) {
        store.setSetting("maintenance_message", cleanStr(body.maintenanceMessage, 300));
        touched = true;
      }
      if (!touched) return fail(req, res, 400, "لا تغييرات مُرسلة");
      return sendJson(req, res, 200, {
        ok: true, commissionRate: store.getSetting("commission_rate", ""),
        maintenance: store.getSetting("maintenance_mode", "") === "1",
        maintenanceMessage: store.getSetting("maintenance_message", ""),
      });
    }
    // ---- Phase H (G3): broadcast announcements ----
    if (seg[2] === "broadcast" && seg[3] === "preview" && method === "GET") {
      const audience = cleanStr(q.get("audience") || "all", 20);
      if (!["all", "recent"].includes(audience)) return fail(req, res, 400, "جمهور غير صالح");
      return sendJson(req, res, 200, { ok: true, audience, count: store.broadcastAudience(audience).length });
    }
    if (seg[2] === "broadcast" && method === "POST") {
      const message = cleanStr(body.message, 500);
      if (message.length < 2) return fail(req, res, 400, "اكتب نص الإعلان");
      const audience = cleanStr(body.audience || "all", 20);
      if (!["all", "recent"].includes(audience)) return fail(req, res, 400, "جمهور غير صالح");
      const phones = store.broadcastAudience(audience);
      if (!phones.length) return fail(req, res, 400, "لا مستلمين في هذا الجمهور");
      if (phones.length > 1000) return fail(req, res, 400, `الجمهور كبير (${phones.length} رقماً) — الحد الأقصى 1000 في البث الواحد`);
      const rec = store.createBroadcast({ message, audience, count: phones.length, by: user.phone });
      for (const ph of phones) sendNotification(null, "broadcast", { channel: "whatsapp", recipient: ph, message });
      audit(user, "broadcast.send", "broadcast", rec.id, `audience=${audience} count=${phones.length}`);
      return sendJson(req, res, 201, { ok: true, broadcast: rec, queued: phones.length });
    }
    if (seg[2] === "broadcasts" && method === "GET") {
      return sendJson(req, res, 200, { ok: true, broadcasts: store.listBroadcasts(parseInt(q.get("limit") || "50", 10)) });
    }

    // ---- Phase H (G3): doctor performance drill-down ----
    if (seg[2] === "doctors" && seg[3] && seg[4] === "performance" && method === "GET") {
      const id = Number(seg[3]);
      const d = store.getDoctor(id);
      if (!d) return fail(req, res, 404, "الطبيب غير موجود");
      const all = store.listAppointmentsByDoctor(id, false);
      const counts = { total: all.length, pending: 0, confirmed: 0, completed: 0, cancelled: 0 };
      let revenue = 0, paidCount = 0, upcoming = 0;
      const today = todayISO(0);
      for (const a of all) {
        if (counts[a.status] !== undefined) counts[a.status]++;
        if (["paid_at_clinic", "paid_online"].includes(a.payment_status)) { revenue += a.price || 0; paidCount++; }
        if (a.status !== "cancelled" && a.date >= today) upcoming++;
      }
      const recent = [...all].sort((a2, b2) => String(b2.created_at || "").localeCompare(String(a2.created_at || ""))).slice(0, 8)
        .map((a) => ({ ref: a.ref, patient_name: a.patient_name, phone: a.phone, date: a.date, slot: a.slot, status: a.status, price: a.price, payment_status: a.payment_status, created_at: a.created_at }));
      return sendJson(req, res, 200, {
        ok: true,
        doctor: { id: d.id, name: d.name, spec: d.spec, clinic: d.clinic, area: d.area, phone: d.phone, fee: d.fee, rating: d.rating, reviews_count: d.reviews_count, active: d.active },
        counts, upcoming, revenue, paidCount, recent,
      });
    }

    // ---- Phase H (G3): patient drill-down by phone ----
    if (seg[2] === "patients" && seg[3] && method === "GET") {
      const phone = normalizePhone(seg[3]);
      if (!phone) return fail(req, res, 400, "رقم جوال غير صحيح");
      const appts = store.listAppointmentsByPhone(phone);
      const labs = store.listLabOrdersByPhone(phone);
      const pharms = store.adminPharmacyOrders({ search: phone, limit: 100 }).rows.filter((o) => o.phone === phone);
      if (!appts.length && !labs.length && !pharms.length) return fail(req, res, 404, "لا نشاط لهذا الرقم على المنصة");
      const blk = store.listBlockedPhones(phone).find((b) => b.phone === phone);
      return sendJson(req, res, 200, {
        ok: true, phone,
        blocked: !!blk, blockReason: blk ? blk.reason || "" : "",
        family: store.listFamilyMembers(phone),
        appointments: appts.slice(0, 30).map(enrichAppointment),
        labOrders: labs.slice(0, 30).map(enrichLabOrder),
        pharmacyOrders: pharms.slice(0, 30).map(enrichPharmacyOrder),
        counts: { appointments: appts.length, labOrders: labs.length, pharmacyOrders: pharms.length },
      });
    }
  }
  return fail(req, res, 404, "المسار غير موجود");
}

// ------------------------------------------------------------------- server
const MANIFEST = {
  name: "طبيبي عدن — TABIBI ADEN", short_name: "طبيبي عدن", lang: "ar", dir: "rtl",
  start_url: "/", display: "standalone", background_color: "#f4f8f7", theme_color: "#0e7c6b",
  description: "ابحث عن الأطباء والعيادات في عدن واحجز موعدك",
  icons: [
    { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  ],
};
const SW_JS = `
const CACHE = "tabibi-v17";
const SHELL = ["/", "/icon.svg", "/manifest.json", "/icons/icon-192.png", "/icons/icon-512.png"];
const OFFLINE_HTML = \`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>طبيبي عدن — غير متصل</title><style>body{font-family:system-ui,sans-serif;background:#f4f8f7;color:#12312e;margin:0;display:grid;place-items:center;min-height:100vh;text-align:center;padding:20px}.card{max-width:480px}.big{font-size:54px}h1{color:#0a5f52}button{background:#0e7c6b;color:#fff;border:none;padding:12px 26px;border-radius:12px;font:inherit;font-weight:800;cursor:pointer}</style></head><body><div class="card"><div class="big">📡</div><h1>أنت غير متصل بالإنترنت</h1><p>تعذّر تحميل طبيبي عدن الآن. تحقق من اتصالك ثم أعد المحاولة — حجوزاتك محفوظة بأمان وستعود فور عودة الاتصال.</p><button onclick="location.reload()">↻ إعادة المحاولة</button></div></body></html>\`;
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/")) return;
  e.respondWith((async () => {
    try {
      const isHTML = e.request.mode === "navigate" || url.pathname === "/" || url.pathname.endsWith(".html");
      const fresh = isHTML ? await fetch(e.request, { cache: "no-cache" }) : await fetch(e.request);
      const copy = fresh.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return fresh;
    } catch (err) {
      const cached = await caches.match(e.request, { ignoreSearch: true });
      if (cached) return cached;
      if (e.request.mode === "navigate") { const home = await caches.match("/"); if (home) return home; return new Response(OFFLINE_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } }); }
      throw err;
    }
  })());
});
`;
const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="#0e7c6b"/><text x="50" y="73" font-size="64" text-anchor="middle" fill="#fff">✚</text></svg>`;

// ---- Prerendered (SSR-lite) doctor page: crawlable/shareable without JS ----
const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function serveDoctorPage(req, res, id) {
  const d = store.getDoctor(id);
  if (!d || !d.active) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("404 - الطبيب غير موجود"); }
  const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0];
  const base = `${proto}://${req.headers.host || "localhost"}`;
  const canonical = `${base}/doctor/${d.id}`;
  const avail = availability(d, 7).map((day) => {
    const free = day.slots.filter((s) => s.available).map((s) => s.time);
    return `<li><b>${escHtml(day.label)} (${escHtml(day.date)})</b>: ${free.length ? escHtml(free.join("، ")) : "لا مواعيد متاحة"}</li>`;
  }).join("");
  const services = (d.services || []).map((s) => `<li>${escHtml(s.name)} — ${Number(s.price).toLocaleString("en-US")} ر.ي (${escHtml(s.duration)} دقيقة تقريباً)</li>`).join("");
  const reviews = store.listReviews(d.id).slice(0, 3).map((r) => `<li>★${r.rating} — ${escHtml(r.patient_name)}: ${escHtml(r.comment || "")}</li>`).join("");
  const ld = {
    "@context": "https://schema.org", "@type": "Physician", name: d.name, medicalSpecialty: d.spec,
    telephone: d.phone ? "+967" + d.phone : undefined,
    address: { "@type": "PostalAddress", streetAddress: d.address || d.clinic, addressLocality: d.area + " - عدن", addressCountry: "YE" },
    ...(d.reviews_count ? { aggregateRating: { "@type": "AggregateRating", ratingValue: d.rating, reviewCount: d.reviews_count } } : {}),
    ...(d.fee ? { offers: { "@type": "Offer", price: d.fee, priceCurrency: "YER", availability: "https://schema.org/InStock" } } : {}),
  };
  const title = `${d.name} — ${d.spec} في ${d.area} | طبيبي عدن`;
  const desc = `${d.name} ${d.spec} في ${d.clinic} (${d.area}، عدن). الكشفية ${d.fee} ر.ي. احجز موعدك إلكترونياً عبر طبيبي عدن.`;
  const html = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)}</title>
<meta name="description" content="${escHtml(desc)}">
<link rel="canonical" href="${canonical}">
<meta property="og:title" content="${escHtml(title)}">
<meta property="og:description" content="${escHtml(desc)}">
<meta property="og:type" content="profile">
<meta property="og:url" content="${canonical}">
<link rel="icon" href="/icon.svg">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
<style>body{font-family:Tahoma,Arial,sans-serif;background:#f4f8f7;color:#12312e;margin:0}.wrap{max-width:760px;margin:auto;padding:28px 18px}.card{background:#fff;border:1px solid #dce9e5;border-radius:18px;padding:24px;box-shadow:0 10px 30px rgba(14,124,107,.1)}h1{color:#0a5f52;margin:0 0 4px}.meta{color:#6b7f7a;line-height:1.9}li{line-height:2}.cta{display:inline-block;background:#0e7c6b;color:#fff;font-weight:bold;padding:13px 26px;border-radius:12px;text-decoration:none;margin-top:14px}.stars{color:#f5a623}</style>
</head><body><div class="wrap"><div class="card">
<div class="meta">✚ طبيبي عدن — TABIBI ADEN</div>
<h1>${escHtml(d.name)}</h1>${d.photo ? `<img src="${escHtml(d.photo)}" alt="صورة الطبيب" style="width:96px;height:96px;border-radius:50%;object-fit:cover;border:2px solid #0e7c6b;margin:8px 0">` : ""}
<div><b>${escHtml(d.spec)}</b> • ${d.gender === "f" ? "طبيبة" : "طبيب"} • خبرة ${escHtml(d.exp)} سنة • <span class="stars">★</span> ${escHtml(d.rating)} (${escHtml(d.reviews_count)} مراجعة)</div>
<p>${escHtml(d.bio || "")}</p>
<div class="meta">🏥 ${escHtml(d.clinic)} — ${escHtml(d.address || d.area)}<br>🕘 الدوام: ${escHtml(d.hours)}<br>💰 الكشفية تبدأ من ${Number(d.fee).toLocaleString("en-US")} ر.ي (تُدفع عند الحضور)<br>${d.phone ? `📞 <a dir="ltr" href="tel:+967${escHtml(d.phone)}">+967${escHtml(d.phone)}</a>` : ""}${(d.teleconsult || []).length ? `<br>📱 استشارات عن بُعد: ${escHtml(d.teleconsult.map((x) => x === "video" ? "فيديو" : "هاتف").join("، "))}` : ""}${(d.insurance || []).length ? `<br>🛡️ تأمين مقبول: ${escHtml(d.insurance.join("، "))}` : ""}</div>
${services ? `<h2>الخدمات والأسعار</h2><ul>${services}</ul>` : ""}
<h2>المواعيد القريبة المتاحة</h2><ul>${avail || "<li>لا مواعيد خلال 14 يوماً</li>"}</ul>
${reviews ? `<h2>أحدث التقييمات الموثقة</h2><ul>${reviews}</ul>` : ""}
<a class="cta" href="/?book=${d.id}">احجز موعدك الآن ←</a>
</div></div></body></html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache" });
  res.end(html);
}

function serveLabPage(req, res, id) {
  const l = store.getLab(id);
  if (!l || !l.active) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("404 - المختبر غير موجود"); }
  const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0];
  const base = `${proto}://${req.headers.host || "localhost"}`;
  const canonical = `${base}/lab/${l.id}`;
  const tests = (l.tests || []).map((x) => `<li>${escHtml(x.name)} — ${Number(x.price).toLocaleString("en-US")} ر.ي${x.fasting ? " (صيام مطلوب)" : ""}</li>`).join("");
  const minPrice = l.tests && l.tests.length ? Math.min(...l.tests.map((x) => x.price)) : 0;
  const ld = {
    "@context": "https://schema.org", "@type": "MedicalBusiness", name: l.name,
    telephone: l.phone ? "+967" + l.phone : undefined,
    address: { "@type": "PostalAddress", streetAddress: l.address || l.name, addressLocality: l.area + " - عدن", addressCountry: "YE" },
    ...(l.reviews_count ? { aggregateRating: { "@type": "AggregateRating", ratingValue: l.rating, reviewCount: l.reviews_count } } : {}),
    ...(minPrice ? { offers: { "@type": "Offer", price: minPrice, priceCurrency: "YER", availability: "https://schema.org/InStock" } } : {}),
  };
  const title = `${l.name} — مختبر تحاليل في ${l.area} | طبيبي عدن`;
  const desc = `${l.name} مختبر تحاليل طبية في ${l.area}، عدن. ${l.homeCollection ? "سحب منزلي متوفر. " : ""}فحوصات بأسعار واضحة ونتائج رقمية عبر طبيبي عدن.`;
  const html = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)}</title><meta name="description" content="${escHtml(desc)}">
<link rel="canonical" href="${canonical}">
<meta property="og:title" content="${escHtml(title)}"><meta property="og:description" content="${escHtml(desc)}">
<meta property="og:type" content="website"><meta property="og:url" content="${canonical}">
<link rel="icon" href="/icon.svg">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
<style>body{font-family:Tahoma,Arial,sans-serif;background:#f4f8f7;color:#12312e;margin:0}.wrap{max-width:760px;margin:auto;padding:28px 18px}.card{background:#fff;border:1px solid #dce9e5;border-radius:18px;padding:24px;box-shadow:0 10px 30px rgba(14,124,107,.1)}h1{color:#0a5f52;margin:0 0 4px}.meta{color:#6b7f7a;line-height:1.9}li{line-height:2}.cta{display:inline-block;background:#0e7c6b;color:#fff;font-weight:bold;padding:13px 26px;border-radius:12px;text-decoration:none;margin-top:14px}</style>
</head><body><div class="wrap"><div class="card">
<div class="meta">🧪 طبيبي عدن — TABIBI ADEN</div>
<h1>${escHtml(l.name)}</h1>
<div><b>مختبر تحاليل طبية</b> • ${l.reviews_count ? `★ ${escHtml(l.rating)} (${escHtml(l.reviews_count)} تقييم)` : ""}</div>
<div class="meta">📍 ${escHtml(l.address || l.area)}<br>🕘 ساعات العمل: ${escHtml(l.hours || "—")}<br>${l.homeCollection ? "🏠 سحب منزلي متوفر<br>" : ""}${l.phone ? `📞 <a dir="ltr" href="tel:+967${escHtml(l.phone)}">+967${escHtml(l.phone)}</a>` : ""}</div>
${tests ? `<h2>الفحوصات والأسعار</h2><ul>${tests}</ul>` : ""}
<a class="cta" href="/?lab=${l.id}">احجز تحليلك الآن ←</a>
</div></div></body></html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache" });
  res.end(html);
}

function servePharmacyPage(req, res, id) {
  const ph = store.getPharmacy(id);
  if (!ph || !ph.active) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("404 - الصيدلية غير موجودة"); }
  const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0];
  const base = `${proto}://${req.headers.host || "localhost"}`;
  const canonical = `${base}/pharmacy/${ph.id}`;
  const meds = store.listMedicinesForPharmacy(ph.id, false).slice(0, 10).map((m) => `<li>${escHtml(m.name)} ${escHtml(m.generic_name || "")} — ${Number(m.price).toLocaleString("en-US")} ر.ي</li>`).join("");
  const ld = {
    "@context": "https://schema.org", "@type": "Pharmacy", name: ph.name,
    telephone: ph.phone ? "+967" + ph.phone : undefined,
    address: { "@type": "PostalAddress", streetAddress: ph.address || ph.name, addressLocality: ph.area + " - عدن", addressCountry: "YE" },
    ...(ph.reviews_count ? { aggregateRating: { "@type": "AggregateRating", ratingValue: ph.rating, reviewCount: ph.reviews_count } } : {}),
  };
  const title = `${ph.name} — صيدلية في ${ph.area} | طبيبي عدن`;
  const desc = `${ph.name} صيدلية في ${ph.area}، عدن. ${ph.delivery ? `توصيل منزلي (${Number(ph.deliveryFee || 0).toLocaleString("en-US")} ر.ي). ` : ""}${ph.is24h ? "مفتوحة 24 ساعة. " : ""}اطلب دواءك بوصفة أو بأسماء الأدوية عبر طبيبي عدن.`;
  const html = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(title)}</title><meta name="description" content="${escHtml(desc)}">
<link rel="canonical" href="${canonical}">
<meta property="og:title" content="${escHtml(title)}"><meta property="og:description" content="${escHtml(desc)}">
<meta property="og:type" content="website"><meta property="og:url" content="${canonical}">
<link rel="icon" href="/icon.svg">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>
<style>body{font-family:Tahoma,Arial,sans-serif;background:#f4f8f7;color:#12312e;margin:0}.wrap{max-width:760px;margin:auto;padding:28px 18px}.card{background:#fff;border:1px solid #dce9e5;border-radius:18px;padding:24px;box-shadow:0 10px 30px rgba(14,124,107,.1)}h1{color:#0a5f52;margin:0 0 4px}.meta{color:#6b7f7a;line-height:1.9}li{line-height:2}.cta{display:inline-block;background:#0e7c6b;color:#fff;font-weight:bold;padding:13px 26px;border-radius:12px;text-decoration:none;margin-top:14px}</style>
</head><body><div class="wrap"><div class="card">
<div class="meta">💊 طبيبي عدن — TABIBI ADEN</div>
<h1>${escHtml(ph.name)}</h1>
<div><b>صيدلية</b> ${ph.is24h ? "• 🌙 مفتوحة 24 ساعة" : ""} • ${ph.reviews_count ? `★ ${escHtml(ph.rating)} (${escHtml(ph.reviews_count)} تقييم)` : ""}</div>
<div class="meta">📍 ${escHtml(ph.address || ph.area)}<br>🕘 ساعات العمل: ${escHtml(ph.hours || "—")}<br>${ph.delivery ? `🛵 توصيل منزلي — الرسوم ${Number(ph.deliveryFee || 0).toLocaleString("en-US")} ر.ي<br>` : ""}${ph.phone ? `📞 <a dir="ltr" href="tel:+967${escHtml(ph.phone)}">+967${escHtml(ph.phone)}</a>` : ""}</div>
${meds ? `<h2>أدوية متوفرة الآن (أمثلة)</h2><ul>${meds}</ul>` : ""}
<a class="cta" href="/?pharmacy=${ph.id}">اطلب دواءك الآن ←</a>
</div></div></body></html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache" });
  res.end(html);
}

function serveActionPage(req, res, token) {
  const safeToken = token.replace(/[^A-Za-z0-9._-]/g, "");
  const html = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>إلغاء بنقرة — طبيبي عدن</title><meta name="robots" content="noindex">
<link rel="icon" href="/icon.svg">
<style>body{font-family:Tahoma,Arial,sans-serif;background:#f4f8f7;color:#12312e;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}.card{background:#fff;border:1px solid #dce9e5;border-radius:18px;padding:28px;max-width:480px;width:92%;text-align:center;box-shadow:0 10px 30px rgba(14,124,107,.12)}button,.btn{display:inline-block;background:#c0392b;color:#fff;border:0;font-weight:bold;padding:13px 26px;border-radius:12px;cursor:pointer;text-decoration:none;margin:6px;font-size:16px}.btn{background:#eef4f2;color:#0a5f52;border:1px solid #dce9e5}#msg{line-height:1.9;color:#6b7f7a}</style>
</head><body><div class="card">
<h2>✚ طبيبي عدن</h2>
<div id="sum">جارٍ التحقق من الرابط…</div>
<div id="msg"></div>
<button id="cancelBtn" onclick="doCancel()" hidden>تأكيد الإلغاء</button>
<a class="btn" href="/">فتح التطبيق</a>
</div>
<script>
const TOKEN = ${JSON.stringify(safeToken)};
fetch("/api/action/" + encodeURIComponent(TOKEN)).then(r=>r.json().then(d=>({ok:r.ok,d}))).then(({ok,d})=>{
  if(!ok){ document.getElementById("sum").innerHTML = "<b>الرابط غير صالح أو منتهٍ</b><br>افتح التطبيق وسجّل الدخول لإدارة حجزك."; return; }
  const closed = ["cancelled","completed","delivered"].includes(d.status);
  document.getElementById("sum").innerHTML = "<b>" + (d.title||"طلبك") + " " + (d.ref||"") + "</b><br>" + (d.detail||"") + "<br>الحالة الحالية: " + (d.status||"");
  if(!closed) document.getElementById("cancelBtn").hidden = false;
  else document.getElementById("msg").textContent = "هذا الطلب مغلق نهائياً ولا يمكن إلغاؤه من هنا.";
}).catch(()=>{ document.getElementById("sum").textContent = "تعذر التحقق من الرابط — افتح التطبيق مباشرة."; });
function doCancel(){
  const btn=document.getElementById("cancelBtn"); btn.disabled=true; btn.textContent="جارٍ الإلغاء…";
  fetch("/api/action/" + encodeURIComponent(TOKEN) + "/cancel", {method:"POST", headers:{"Content-Type":"application/json"}, body:"{}"})
    .then(r=>r.json().then(d=>({ok:r.ok,d})))
    .then(({ok,d})=>{
      document.getElementById("msg").textContent = ok ? "تم الإلغاء بنجاح ✓ — سيصل تأكيد الإلغاء برسالة." : ("تعذر الإلغاء: " + (d.error||"حدث خطأ"));
      btn.hidden = true;
    }).catch(()=>{ document.getElementById("msg").textContent = "تعذر الاتصال — حاول مجدداً من التطبيق."; btn.disabled=false; });
}
</script>
</body></html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  try {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", IS_PROD ? CSP_PROD : CSP_BASE);
    if (IS_PROD) { res.setHeader("X-Frame-Options", "DENY"); res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains"); }
    const url = new URL(req.url, "http://x");
    const pathname = url.pathname;
    if (pathname.startsWith("/api/")) {
      const seg = pathname.split("/").filter(Boolean);
      const started = Date.now();
      await api(req, res, seg);
      console.log(`[api] ${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
      return;
    }
    const docRoute = pathname.match(/^\/doctor\/(\d+)\/?$/);
    if (docRoute) return serveDoctorPage(req, res, parseInt(docRoute[1], 10));
    const labRoute = pathname.match(/^\/lab\/(\d+)\/?$/);
    if (labRoute) return serveLabPage(req, res, parseInt(labRoute[1], 10));
    const pharmRoute = pathname.match(/^\/pharmacy\/(\d+)\/?$/);
    if (pharmRoute) return servePharmacyPage(req, res, parseInt(pharmRoute[1], 10));
    const callRoute = pathname.match(/^\/call\/([A-Za-z0-9-]+)$/);
    if (callRoute) {
      const ref = callRoute[1].toUpperCase();
      const k = cleanStr(new URL(req.url, "http://x").searchParams.get("k") || "", 64);
      const page = (title, bodyHtml, status = 200) => {
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title><style>body{font-family:system-ui,sans-serif;background:#f4f7f5;color:#14302a;margin:0;padding:18px}.card{max-width:880px;margin:0 auto;background:#fff;border-radius:16px;padding:20px;box-shadow:0 4px 24px rgba(0,0,0,.08)}iframe{width:100%;height:540px;border:0;border-radius:12px;background:#0b2b23}h1{font-size:20px;margin-top:0}.meta{color:#5b6b66}</style></head><body><div class="card">${bodyHtml}</div></body></html>`);
      };
      if (rateLimited("call:" + ipOf(req), 30, 60 * 1000)) return page("طلبات كثيرة", "<h1>⏳ طلبات كثيرة</h1><p>انتظر قليلاً ثم حاول مجدداً.</p>", 429);
      const appt = store.getAppointmentByRef(ref);
      if (!callSecret()) return page("المكالمات غير مهيأة", "<h1>📹 مكالمات الفيديو غير مهيأة حالياً</h1><p>خدمة مكالمات الفيديو غير مضبوطة على الخادم بعد (سر المكالمات مفقود). تواصل مع العيادة لترتيب الاستشارة.</p>", 503);
      if (!appt || k !== callToken(ref) || appt.consultation_type !== "video") return page("رابط غير صالح", "<h1>🔒 رابط المكالمة غير صالح</h1><p>تأكد من الرابط الكامل المرسل إليك في رسالة التأكيد.</p>", 404);
      const d = store.getDoctor(appt.doctor_id);
      if (appt.status === "cancelled") return page("حجز ملغي", "<h1>هذا الحجز ملغي</h1><p>أُلغي الحجز " + escHtml(ref) + " — لن تتم المكالمة. يمكنك الحجز مجدداً من طبيبي عدن.</p>");
      if (appt.status !== "confirmed") return page("بانتظار التأكيد", "<h1>⏳ بانتظار تأكيد العيادة</h1><p>ستُفتح غرفة المكالمة بعد أن تؤكد العيادة حجزك " + escHtml(ref) + ".</p>");
      const u = sessionUser(req);
      const isClinic = !!(u && (((u.role === "doctor" || u.role === "secretary") && u.doctor_id === appt.doctor_id) || u.role === "admin"));
      if (!isClinic && todayISO(0) !== appt.date) {
        return page("تفتح يوم الموعد", "<h1>📹 غرفة المكالمة تُفتح يوم الموعد</h1><p>موعدك: <b>" + escHtml(dayLabel(appt.date)) + "</b> الساعة " + escHtml(appt.slot) + "<br>عُد إلى هذا الرابط في ذلك اليوم وسينفتح لك الاتصال.</p>", 403);
      }
      const who = isClinic ? "أنت داخل غرفة المكالمة — بانتظار انضمام المريض في وقته." : "أنت داخل غرفة المكالمة — سيظهر الطبيب هنا في وقت الموعد.";
      return page("مكالمة فيديو — طبيبي عدن", `<h1>📹 استشارة فيديو — ${escHtml(d ? d.name : "طبيبي عدن")}</h1><p class="meta">${escHtml(dayLabel(appt.date))} • الساعة ${escHtml(appt.slot)} • الحجز ${escHtml(ref)}</p><p>${who}</p><iframe src="https://meet.jit.si/${callRoom(ref)}" allow="camera; microphone; fullscreen; display-capture" allowfullscreen title="مكالمة الفيديو"></iframe><p>🔒 المكالمة عبر Jitsi — اسمح بالكاميرا والميكروفون عند الطلب. الرابط خاص بحجزك فقط ولا تُشاركه.</p>`);
    }
    const photoRoute = pathname.match(/^\/photos\/([A-Za-z0-9._-]+)$/);
    if (photoRoute) {
      const fname = photoRoute[1];
      const ext = path.extname(fname).toLowerCase();
      const types = { ".jpg": "image/jpeg", ".png": "image/png" };
      const fp = path.join(ROOT, "data", "photos", fname);
      if (!fname.startsWith("doctor-") || fname.includes("..") || !types[ext] || !fs.existsSync(fp)) { res.writeHead(404); return res.end("404"); }
      res.writeHead(200, { "Content-Type": types[ext], "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
      return fs.createReadStream(fp).pipe(res);
    }
    const actionRoute = pathname.match(/^\/action\/([A-Za-z0-9._-]+)\/?$/);
    if (actionRoute) return serveActionPage(req, res, actionRoute[1]);
    if (pathname === "/" || pathname === "/index.html") {
      fs.readFile(path.join(ROOT, "index.html"), (err, data) => {
        if (err) { res.writeHead(500); return res.end("500"); }
        const headers = { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-cache, no-store, must-revalidate" };
        let body = data;
        if (process.env.DISABLE_ONLINE_PAY === "true") body = Buffer.from(body.toString("utf8").replace("<!--TABIBI_CFG-->", '<script>window.TABIBI_CFG={payOnline:false};</script>'), "utf8");
        if ((req.headers["accept-encoding"] || "").includes("gzip") && data.length > 1024) { body = zlib.gzipSync(data); headers["Content-Encoding"] = "gzip"; }
        headers["Content-Length"] = body.length;
        res.writeHead(200, headers);
        res.end(body);
      });
      return;
    }
    if (pathname === "/manifest.json") {
      res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end(JSON.stringify(MANIFEST));
    }
    if (pathname === "/icon.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
      return res.end(ICON_SVG);
    }
    if (pathname === "/sw.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache", "Service-Worker-Allowed": "/" });
      return res.end(SW_JS);
    }
    const iconMatch = pathname.match(/^\/icons\/icon-(192|512)\.png$/);
    if (iconMatch) {
      fs.readFile(path.join(ROOT, "assets", `icon-${iconMatch[1]}.png`), (err, data) => {
        if (err) { res.writeHead(404); return res.end("404"); }
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
        res.end(data);
      });
      return;
    }
    if (pathname === "/robots.txt") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" });
      return res.end("User-agent: *\nAllow: /\nSitemap: /sitemap.xml\n");
    }
    if (pathname === "/sitemap.xml") {
      const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0];
      const base = `${proto}://${req.headers.host || "localhost"}`;
      const today = todayISO(0);
      const urls = [`<url><loc>${base}/</loc><lastmod>${today}</lastmod></url>`];
      for (const d of store.listDoctors()) urls.push(`<url><loc>${base}/doctor/${d.id}</loc><lastmod>${today}</lastmod></url>`);
      for (const l of store.listLabs()) urls.push(`<url><loc>${base}/lab/${l.id}</loc><lastmod>${today}</lastmod></url>`);
      for (const p of store.listPharmacies()) urls.push(`<url><loc>${base}/pharmacy/${p.id}</loc><lastmod>${today}</lastmod></url>`);
      res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" });
      return res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`);
    }
    // Everything else (including .git, data files, source files) is refused.
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    res.end("404 - غير موجود");
  } catch (e) {
    console.error("[error]", e);
    if (!res.headersSent) fail(req, res, 500, "خطأ داخلي في الخادم");
  }
});

server.on("error", (err) => { console.error("Server error:", err.message); process.exit(1); });
server.listen(PORT, HOST, () => console.log(`طبيبي عدن يعمل على http://${HOST}:${PORT} (DB: ${process.env.DATABASE_PATH || "data/tabibi.db"})`));

// Hourly reminder sweep (confirmations are sent immediately on booking).
runReminders();
const timer = setInterval(runReminders, 60 * 60 * 1000);
timer.unref();
const retryMs = Math.max(3000, parseInt(process.env.NOTIFY_RETRY_MS || "60000", 10) || 60000);
const retryTimer = setInterval(retryNotifications, retryMs);
retryTimer.unref();
setTimeout(retryNotifications, 5000).unref();
