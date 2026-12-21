// TABIBI ADEN — API + static server (Node >= 22, zero npm dependencies)
// Serves the single-page app at "/" and a JSON API under "/api".
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const store = require("./lib/db");
const { sha256, normalizePhone, intlPhone, todayISO, parseISODate, daysAhead, cleanStr, isNonEmptyStr, bookingRef, newToken, newOtp, dayLabel, adenHour } = require("./lib/util");

const PORT = process.env.PORT || 8000;
const HOST = "0.0.0.0";
const IS_PROD = process.env.NODE_ENV === "production";
const MAX_BOOKING_DAYS = 14;
const SESSION_DAYS = 30;
const ADMIN_PHONES = new Set((process.env.ADMIN_PHONES || "770000000").split(",").map((p) => normalizePhone(p.trim())).filter(Boolean));
const ROOT = __dirname;

// ---------------------------------------------------------------- utilities
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache" });
  res.end(body);
}
const fail = (res, status, msg, code) => sendJson(res, status, { ok: false, error: msg, code: code || "" });

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1_000_000) req.destroy(); });
    req.on("end", () => {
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
  return u || null;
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
function availability(doctor, wantDays = 7) {
  const out = [];
  const holidays = new Set(doctor.holidays || []);
  const blocked = new Set((doctor.blocked_slots || []).map((b) => b.date + "|" + b.slot));
  for (let off = 0; off < MAX_BOOKING_DAYS && out.length < wantDays; off++) {
    const d = parseISODate(todayISO(off));
    if (!d || holidays.has(todayISO(off)) || !(doctor.workdays || []).includes(d.getDay())) continue;
    const date = todayISO(off);
    const slots = (doctor.slots || []).map((slot) => {
      let available = !blocked.has(date + "|" + slot) && !store.isSlotTaken(doctor.id, date, slot);
      if (available && off === 0) {
        const h = slotHour(slot);
        if (h !== null && h <= adenHour()) available = false;
      }
      return { time: slot, available };
    });
    out.push({ date, label: dayLabel(date), weekday: d.getDay(), slots });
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
    status: { patient: `تحديث حجزك ${ref}: أصبحت الحالة «${appt.status}». — طبيبي عدن`, clinic: `تحديث الحجز ${ref} الخاصة بـ ${appt.patient_name}: ${appt.status}.` },
  };
  const t = templates[kind] || templates.created;
  const jobs = [
    { channel: "sms", recipient: appt.phone, message: t.patient },
    ...(doctor.whatsapp ? [{ channel: "whatsapp", recipient: doctor.whatsapp, message: t.clinic }] : []),
  ];
  for (const j of jobs) {
    const id = store.addNotification({ ref, kind, ...j, status: "queued" });
    if (!process.env.NOTIFY_WEBHOOK_URL) {
      console.log(`[notify] ${j.channel} -> ${j.recipient} (${kind}/${ref}): queued (no provider configured)`);
      continue;
    }
    const ok = await postWebhook({ ref, kind, ...j });
    const st = store.recordNotificationAttempt(id, ok);
    console.log(`[notify] ${j.channel} -> ${j.recipient} (${kind}/${ref}): ${st}`);
  }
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
  try {
    for (const a of store.dueReminders()) {
      const d = store.getDoctor(a.doctor_id);
      if (d) notify(a.ref, "reminder", a, d).then(() => store.markReminderSent(a.ref));
    }
  } catch (e) { console.error("[reminders]", e.message); }
}

// ------------------------------------------------------------------- routes
async function api(req, res, seg) {
  const method = req.method;
  const q = new URL(req.url, "http://x").searchParams;
  const user = sessionUser(req);
  const body = (method === "POST" || method === "PATCH") ? await readBody(req) : {};
  if (body === null) return fail(res, 400, "بيانات JSON غير صالحة");

  // GET /api/config
  if (seg[1] === "config" && method === "GET")
    return sendJson(res, 200, { ok: true, devOtp: !IS_PROD, maxBookingDays: MAX_BOOKING_DAYS, currency: "ر.ي", payment: "cash_at_clinic" });

  // GET /api/health
  if (seg[1] === "health" && method === "GET")
    return sendJson(res, 200, { ok: true, service: "TABIBI ADEN", time: new Date().toISOString(), stats: store.stats() });

  // ------------------------------------------------------------ auth (OTP)
  if (seg[1] === "auth") {
    if (seg[2] === "request" && method === "POST") {
      const phone = normalizePhone(body.phone);
      if (!phone) return fail(res, 400, "رقم جوال يمني غير صحيح (9 أرقام يبدأ بـ 7)");
      if (rateLimited("otp:" + phone, 3, 10 * 60 * 1000) || rateLimited("otpip:" + ipOf(req), 10, 60 * 60 * 1000))
        return fail(res, 429, "طلبات كثيرة، انتظر قليلاً ثم حاول مجدداً");
      const code = newOtp();
      store.saveOtp(phone, sha256(phone + ":" + code), new Date(Date.now() + 5 * 60 * 1000).toISOString());
      const msg = `رمزك في طبيبي عدن: ${code}. لا تشاركه مع أحد.`;
      const id = store.addNotification({ ref: null, channel: "sms", recipient: phone, message: msg, status: "queued" });
      const ok = await postWebhook({ kind: "otp", channel: "sms", recipient: phone, message: msg });
      store.setNotificationStatus(id, ok ? "sent" : "queued");
      console.log(`[otp] ${phone}: ${ok ? "sent via webhook" : IS_PROD ? "queued (configure SMS provider)" : "dev code issued"}`);
      return sendJson(res, 200, { ok: true, expiresInMin: 5, ...(IS_PROD ? {} : { devCode: code }) });
    }
    if (seg[2] === "verify" && method === "POST") {
      const phone = normalizePhone(body.phone);
      const code = cleanStr(body.code, 10).replace(/\s/g, "");
      if (!phone || !/^\d{6}$/.test(code)) return fail(res, 400, "أدخل رقم الجوال والرمز المكوّن من 6 أرقام");
      const otp = store.getOtp(phone);
      if (!otp) return fail(res, 400, "لا يوجد رمز طلب مؤخراً، اطلب رمزاً جديداً");
      if (otp.expires_at < new Date().toISOString()) { store.deleteOtp(phone); return fail(res, 400, "انتهت صلاحية الرمز، اطلب رمزاً جديداً"); }
      if (otp.attempts >= 5) return fail(res, 429, "محاولات كثيرة، اطلب رمزاً جديداً");
      if (sha256(phone + ":" + code) !== otp.code_hash) { store.bumpOtpAttempts(phone); return fail(res, 401, "الرمز غير صحيح"); }
      store.deleteOtp(phone);
      // Resolve role: env admins > doctors (by clinic phone) > patients.
      let role = "patient", doctorId = null;
      const doc = store.getDoctorByPhone(phone);
      if (ADMIN_PHONES.has(phone)) role = "admin";
      else if (doc) { role = "doctor"; doctorId = doc.id; }
      let u = store.getUserByPhone(phone);
      if (!u) u = store.createUser({ phone, name: cleanStr(body.name, 80), role, doctorId });
      else if (u.role !== role || (u.doctor_id || null) !== doctorId) {
        store.db.prepare("UPDATE users SET role=?, doctor_id=? WHERE id=?").run(role, doctorId, u.id);
        u = store.getUserById(u.id);
      }
      const tok = newToken();
      store.createSession(sha256(tok), u.id, new Date(Date.now() + SESSION_DAYS * 86400000).toISOString());
      res.setHeader("Set-Cookie", `tabibi_session=${tok}; HttpOnly; Path=/; Max-Age=${SESSION_DAYS * 86400}; SameSite=Lax${IS_PROD ? "; Secure" : ""}`);
      return sendJson(res, 200, { ok: true, user: { id: u.id, phone: u.phone, name: u.name, role: u.role, doctorId: u.doctor_id } });
    }
    if (seg[2] === "logout" && method === "POST") {
      const tok = cookies(req).tabibi_session;
      if (tok) store.deleteSession(sha256(tok));
      res.setHeader("Set-Cookie", "tabibi_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax");
      return sendJson(res, 200, { ok: true });
    }
  }
  if (seg[1] === "me" && seg.length === 2 && method === "GET") {
    if (!user) return fail(res, 401, "غير مسجل الدخول");
    return sendJson(res, 200, { ok: true, user: { id: user.id, phone: user.phone, name: user.name, role: user.role, doctorId: user.doctor_id } });
  }
  if (seg[1] === "me" && seg[2] === "appointments" && method === "GET") {
    if (!user) return fail(res, 401, "سجل الدخول برقم جوالك لعرض حجوزاتك");
    return sendJson(res, 200, { ok: true, appointments: store.listAppointmentsByPhone(user.phone).map(enrichAppointment) });
  }

  // -------------------------------------------------------------- doctors
  if (seg[1] === "doctors" && seg.length === 2 && method === "GET") {
    let list = store.listDoctors();
    const spec = q.get("spec"), area = q.get("area"), gender = q.get("gender");
    const minRating = parseFloat(q.get("minRating") || "0");
    const maxFee = parseInt(q.get("maxFee") || "0", 10);
    const query = normalizeAr(q.get("q") || "");
    const availableToday = q.get("availableToday") === "1";
    list = list.filter((d) => {
      if (spec && spec !== "الكل" && d.spec !== spec) return false;
      if (area && d.area !== area) return false;
      if (gender && d.gender !== gender) return false;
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
    return sendJson(res, 200, { ok: true, count: list.length, doctors: list.map(publicDoctor) });
  }
  if (seg[1] === "doctors" && seg[3] === "availability" && method === "GET") {
    const d = store.getDoctor(Number(seg[2]));
    if (!d || !d.active) return fail(res, 404, "الطبيب غير موجود");
    const days = Math.min(14, Math.max(1, parseInt(q.get("days") || "7", 10) || 7));
    return sendJson(res, 200, { ok: true, doctorId: d.id, days: availability(d, days) });
  }
  if (seg[1] === "doctors" && seg[3] === "reviews" && method === "GET") {
    const d = store.getDoctor(Number(seg[2]));
    if (!d) return fail(res, 404, "الطبيب غير موجود");
    return sendJson(res, 200, { ok: true, reviews: store.listReviews(d.id) });
  }
  if (seg[1] === "doctors" && seg[3] === "reviews" && method === "POST") {
    const d = store.getDoctor(Number(seg[2]));
    if (!d || !d.active) return fail(res, 404, "الطبيب غير موجود");
    const phone = normalizePhone(body.phone);
    const ref = cleanStr(body.bookingRef, 20).toUpperCase();
    const rating = parseInt(body.rating, 10);
    if (!isNonEmptyStr(body.patientName, 2, 80)) return fail(res, 400, "أدخل اسمك");
    if (!phone) return fail(res, 400, "رقم جوال غير صحيح");
    if (!(rating >= 1 && rating <= 5)) return fail(res, 400, "التقييم يجب أن يكون من 1 إلى 5");
    if (!ref) return fail(res, 400, "أدخل الرقم المرجعي للحجز (يظهر بعد الحجز) للتقييم الموثّق");
    const appt = store.getAppointmentByRef(ref);
    if (!appt || appt.doctor_id !== d.id || appt.phone !== phone || appt.status === "cancelled")
      return fail(res, 403, "لا يوجد حجز مطابق لهذا الرقم والجوال لدى هذا الطبيب");
    if (!(appt.status === "completed" || appt.date < todayISO(0)))
      return fail(res, 403, "يمكن التقييم بعد إتمام الزيارة لدى الطبيب");
    if (rateLimited("review:" + ipOf(req), 10, 60 * 1000)) return fail(res, 429, "طلبات كثيرة، انتظر قليلاً");
    if (store.reviewByRef(ref)) return fail(res, 409, "سبق تقييم هذا الحجز");
    const review = store.addReview({ doctorId: d.id, patientName: cleanStr(body.patientName, 80), rating, comment: cleanStr(body.comment, 500), bookingRef: ref });
    const count = d.reviews_count + 1;
    const avg = Math.round(((d.rating * d.reviews_count + rating) / count) * 10) / 10;
    store.updateDoctorRating(d.id, avg, count);
    return sendJson(res, 201, { ok: true, review, doctorRating: avg, reviewsCount: count });
  }
  if (seg[1] === "doctors" && seg.length === 3 && method === "GET") {
    const d = store.getDoctor(Number(seg[2]));
    if (!d || !d.active) return fail(res, 404, "الطبيب غير موجود");
    return sendJson(res, 200, { ok: true, doctor: publicDoctor(d), reviews: store.listReviews(d.id), availability: availability(d, 7) });
  }

  // ------------------------------------------------------------ bookings
  if (seg[1] === "bookings" && method === "POST") {
    if (rateLimited("book:" + ipOf(req), 15, 10 * 60 * 1000)) return fail(res, 429, "طلبات كثيرة، انتظر قليلاً");
    const doctorId = parseInt(body.doctorId, 10);
    const d = store.getDoctor(doctorId);
    if (!d || !d.active) return fail(res, 404, "الطبيب غير موجود");
    const phone = normalizePhone(user && body.phone ? body.phone : body.phone);
    const date = cleanStr(body.date, 10);
    const slot = cleanStr(body.slot, 20);
    if (!isNonEmptyStr(body.patientName, 2, 80)) return fail(res, 400, "أدخل اسم المريض (حرفان على الأقل)");
    if (!phone) return fail(res, 400, "رقم جوال يمني غير صحيح — 9 أرقام تبدأ بـ 7 (أو بصيغة +967)");
    if (!daysAhead(date, MAX_BOOKING_DAYS)) return fail(res, 400, `التاريخ يجب أن يكون خلال ${MAX_BOOKING_DAYS} يوماً قادمة`);
    const dt = parseISODate(date);
    if ((d.holidays || []).includes(date)) return fail(res, 400, "الطبيب في إجازة هذا اليوم");
    if (!(d.workdays || []).includes(dt.getDay())) return fail(res, 400, "العيادة مغلقة هذا اليوم (يوم عطلة للطبيب)");
    if (!(d.slots || []).includes(slot)) return fail(res, 400, "وقت غير متاح لدى هذا الطبيب");
    if ((d.blocked_slots || []).some((b) => b.date === date && b.slot === slot)) return fail(res, 400, "هذا الوقت محظور لدى العيادة (إجازة/حظر) — اختر وقتاً آخر");
    if (date === todayISO(0)) { const h = slotHour(slot); if (h !== null && h <= adenHour()) return fail(res, 400, "هذا الوقت مضى اليوم، اختر وقتاً لاحقاً"); }
    let ref = bookingRef();
    let appt;
    for (let tries = 0; tries < 5; tries++) {
      try { appt = store.createAppointment({ ref, doctorId: d.id, patientName: cleanStr(body.patientName, 80), phone, notes: cleanStr(body.notes, 500), date, slot, price: d.fee }); break; }
      catch (e) {
        if (e.code === "SLOT_TAKEN") return fail(res, 409, "عذراً، تم حجز هذا الوقت للتو — اختر وقتاً آخر", "SLOT_TAKEN");
        if (tries === 4) throw e;
        ref = bookingRef();
      }
    }
    notify(ref, "created", appt, d);
    return sendJson(res, 201, { ok: true, appointment: enrichAppointment(appt) });
  }

  if (seg[1] === "appointments") {
    // GET /api/appointments/:ref?phone=
    if (seg.length === 3 && method === "GET") {
      if (rateLimited("lookup:" + ipOf(req), 20, 60 * 1000)) return fail(res, 429, "طلبات كثيرة، انتظر قليلاً");
      const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
      const phone = normalizePhone(q.get("phone") || "");
      if (!appt || !phone || appt.phone !== phone) return fail(res, 404, "الحجز غير موجود أو بيانات التحقق غير مطابقة");
      return sendJson(res, 200, { ok: true, appointment: enrichAppointment(appt) });
    }
    // PATCH /api/appointments/:ref/status
    if (seg.length === 4 && seg[3] === "status" && method === "PATCH") {
      if (rateLimited("status:" + ipOf(req), 30, 60 * 1000)) return fail(res, 429, "طلبات كثيرة، انتظر قليلاً");
      const appt = store.getAppointmentByRef(cleanStr(seg[2], 20).toUpperCase());
      if (!appt) return fail(res, 404, "الحجز غير موجود");
      const to = cleanStr(body.status, 20);
      const transitions = { pending: ["confirmed", "cancelled"], confirmed: ["completed", "cancelled"] };
      if (!(transitions[appt.status] || []).includes(to)) return fail(res, 409, `لا يمكن نقل الحجز من «${appt.status}» إلى «${to}»`);
      const phone = normalizePhone(body.phone || "");
      const isOwner = (user && user.phone === appt.phone) || (phone && phone === appt.phone);
      const isDoctorOwn = user && user.role === "doctor" && user.doctor_id === appt.doctor_id;
      const isAdmin = user && user.role === "admin";
      if (to === "cancelled") { if (!isOwner && !isDoctorOwn && !isAdmin) return fail(res, 403, "غير مصرّح بإلغاء هذا الحجز"); }
      else if (!isDoctorOwn && !isAdmin) return fail(res, 403, "تحديث حالة الحجز للعيادة أو الإدارة فقط");
      store.setAppointmentStatus(appt.ref, to);
      const updated = store.getAppointmentByRef(appt.ref);
      const d = store.getDoctor(appt.doctor_id);
      if (d) notify(appt.ref, to === "cancelled" ? "cancelled" : "status", updated, d);
      return sendJson(res, 200, { ok: true, appointment: enrichAppointment(updated) });
    }
  }

  // ------------------------------------------------- doctor / admin panels
  const needRole = (roles, msg) => {
    if (!user) { fail(res, 401, "سجل الدخول أولاً"); return false; }
    if (!roles.includes(user.role)) { fail(res, 403, msg || "غير مصرّح"); return false; }
    return true;
  };
  if (seg[1] === "doctor" && seg[2] === "appointments" && method === "GET") {
    if (!needRole(["doctor", "admin"])) return;
    const doctorId = user.role === "admin" ? parseInt(q.get("doctorId") || "0", 10) || null : user.doctor_id;
    const list = doctorId ? store.listAppointmentsByDoctor(doctorId) : store.listAllAppointments();
    return sendJson(res, 200, { ok: true, appointments: list.map(enrichAppointment) });
  }
  // Doctor self-service: holidays, blocked slots, public profile.
  if (seg[1] === "doctor" && (seg[2] === "holidays" || seg[2] === "blocked" || seg[2] === "profile") && method === "PATCH") {
    if (!needRole(["doctor", "admin"])) return;
    const doctorId = user.role === "admin" ? parseInt(body.doctorId || q.get("doctorId") || "0", 10) : user.doctor_id;
    const doc = doctorId ? store.getDoctor(doctorId) : null;
    if (!doc) return fail(res, 404, "الطبيب غير موجود");
    const validDate = (s) => { const v = cleanStr(s, 10); return parseISODate(v) ? v : null; };
    if (seg[2] === "holidays") {
      let holidays = [...(doc.holidays || [])];
      if (Array.isArray(body.holidays)) {
        holidays = [...new Set(body.holidays.map(validDate).filter(Boolean))].sort();
        if (holidays.length !== new Set(body.holidays.map((x) => cleanStr(x, 10))).size) return fail(res, 400, "صيغة تاريخ غير صالحة في قائمة الإجازات");
      } else {
        const date = validDate(body.date);
        if (!date) return fail(res, 400, "تاريخ غير صالح (YYYY-MM-DD)");
        holidays = body.action === "remove" ? holidays.filter((h) => h !== date) : [...new Set([...holidays, date])].sort();
      }
      const updated = store.setDoctorHolidays(doc.id, holidays);
      return sendJson(res, 200, { ok: true, holidays: updated.holidays });
    }
    if (seg[2] === "blocked") {
      const date = validDate(body.date);
      const slot = cleanStr(body.slot, 20);
      if (!date) return fail(res, 400, "تاريخ غير صالح");
      if (!(doc.slots || []).includes(slot)) return fail(res, 400, "الوقت ليس من أوقات دوام هذا الطبيب");
      let blocked = (doc.blocked_slots || []).filter((b) => !(b.date === date && b.slot === slot));
      if (body.action !== "remove") blocked = [...blocked, { date, slot }];
      const updated = store.setDoctorBlockedSlots(doc.id, blocked);
      return sendJson(res, 200, { ok: true, blocked_slots: updated.blocked_slots });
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
      if (!norm) return fail(res, 400, `رقم ${k === "phone" ? "الجوال" : "واتساب"} غير صحيح`);
      fields[k] = norm;
    }
    return sendJson(res, 200, { ok: true, doctor: store.updateDoctorProfile(doc.id, fields) });
  }
  if (seg[1] === "admin") {
    if (!needRole(["admin"], "هذه الصلاحية للإدارة فقط")) return;
    if (seg[2] === "stats" && method === "GET") return sendJson(res, 200, { ok: true, stats: store.stats() });
    if (seg[2] === "notifications" && method === "GET") {
      const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "100", 10) || 100));
      return sendJson(res, 200, { ok: true, notifications: store.listNotifications({ status: q.get("status") || "", ref: (q.get("ref") || "").toUpperCase(), limit }) });
    }
    if (seg[2] === "appointments" && method === "GET") {
      const doctorId = parseInt(q.get("doctorId") || "0", 10);
      const list = doctorId ? store.listAppointmentsByDoctor(doctorId, false) : store.listAllAppointments(300);
      return sendJson(res, 200, { ok: true, appointments: list.map(enrichAppointment) });
    }
    if (seg[2] === "doctors" && method === "POST") {
      const phone = normalizePhone(body.phone || "");
      const slotOk = (s) => { const m = String(s).match(/^(\d{1,2}):(\d{2})\s*(ص|م)$/); return m && +m[1] >= 1 && +m[1] <= 12 && +m[2] <= 59; };
      const slots = Array.isArray(body.slots) ? [...new Set(body.slots.map((s) => cleanStr(s, 20)).filter(Boolean))] : [];
      let workdays = [0, 1, 2, 3, 4];
      if (body.workdays !== undefined) {
        workdays = Array.isArray(body.workdays) ? [...new Set(body.workdays.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))] : [];
        if (!workdays.length) return fail(res, 400, "أيام الدوام غير صالحة");
      }
      if (!isNonEmptyStr(body.name, 2, 100) || !isNonEmptyStr(body.spec, 2, 60) || !isNonEmptyStr(body.clinic, 2, 120) || !isNonEmptyStr(body.area, 1, 60))
        return fail(res, 400, "الاسم والتخصص والعيادة والمنطقة مطلوبة");
      if (body.gender && !["m", "f"].includes(body.gender)) return fail(res, 400, "الجنس يجب أن يكون m أو f");
      if (!slots.length) return fail(res, 400, "أضف أوقاتاً متاحة واحدة على الأقل");
      if (!slots.every(slotOk)) return fail(res, 400, "صيغة وقت غير صالحة — مثال: 09:00 ص أو 04:00 م");
      const fee = parseInt(body.fee, 10);
      if (!(fee >= 0)) return fail(res, 400, "سعر الكشفية غير صحيح");
      const doctor = store.insertDoctor({
        name: cleanStr(body.name, 100), spec: cleanStr(body.spec, 60), gender: body.gender || "m",
        area: cleanStr(body.area, 60), clinic: cleanStr(body.clinic, 120), address: cleanStr(body.address, 200),
        phone: phone || "", whatsapp: phone || "", fee, exp: parseInt(body.exp, 10) || 0,
        hours: cleanStr(body.hours, 60), bio: cleanStr(body.bio, 1000), qualifications: cleanStr(body.qualifications, 300),
        languages: ["العربية"], tags: Array.isArray(body.tags) ? body.tags.map((t) => cleanStr(t, 40)).filter(Boolean) : [],
        workdays, slots, holidays: [],
      });
      return sendJson(res, 201, { ok: true, doctor });
    }
    if (seg[2] === "doctors" && seg[4] === "active" && method === "PATCH") {
      const id = Number(seg[3]);
      if (!store.getDoctor(id)) return fail(res, 404, "الطبيب غير موجود");
      store.setDoctorActive(id, body.active !== false);
      return sendJson(res, 200, { ok: true, doctor: store.getDoctor(id) });
    }
  }
  return fail(res, 404, "المسار غير موجود");
}

// ------------------------------------------------------------------- server
const MANIFEST = {
  name: "طبيبي عدن — TABIBI ADEN", short_name: "طبيبي عدن", lang: "ar", dir: "rtl",
  start_url: "/", display: "standalone", background_color: "#f4f8f7", theme_color: "#0e7c6b",
  description: "ابحث عن الأطباء والعيادات في عدن واحجز موعدك",
};
const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="#0e7c6b"/><text x="50" y="73" font-size="64" text-anchor="middle" fill="#fff">✚</text></svg>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const pathname = url.pathname;
    if (pathname.startsWith("/api/")) {
      const seg = pathname.split("/").filter(Boolean);
      return await api(req, res, seg);
    }
    if (pathname === "/" || pathname === "/index.html") {
      fs.readFile(path.join(ROOT, "index.html"), "utf-8", (err, html) => {
        if (err) { res.writeHead(500); return res.end("500"); }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-cache" });
        res.end(html);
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
    // Everything else (including .git, data files, source files) is refused.
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    res.end("404 - غير موجود");
  } catch (e) {
    console.error("[error]", e);
    if (!res.headersSent) fail(res, 500, "خطأ داخلي في الخادم");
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
