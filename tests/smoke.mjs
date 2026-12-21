// Smoke test: full booking journey against a running server.
// Usage:  npm start   (terminal 1)   &&   BASE_URL=http://127.0.0.1:8000 npm test   (terminal 2)
// Requires dev OTP mode (NODE_ENV != production) for the login steps.
import assert from "node:assert";
import crypto from "node:crypto";

const BASE = process.env.BASE_URL || "http://127.0.0.1:8000";
let cookie = "";

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  const sc = res.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  return { status: res.status, json };
}
async function callRaw(path, rawBody, headers = {}) {
  const res = await fetch(BASE + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: rawBody });
  const text = await res.text();
  let json = {}; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}
const sessionCache = new Map(); // reuse OTP sessions per phone (server rate-limits OTP requests)
async function login(phone) {
  if (sessionCache.has(phone)) { const s = sessionCache.get(phone); cookie = s.cookie; return s.user; }
  cookie = "";
  const r1 = await call("POST", "/api/auth/request", { phone });
  assert.equal(r1.status, 200, "OTP request failed: " + JSON.stringify(r1.json));
  assert.ok(r1.json.devCode, "devCode missing — run server with NODE_ENV != production for tests");
  const r2 = await call("POST", "/api/auth/verify", { phone, code: r1.json.devCode });
  assert.equal(r2.status, 200, "OTP verify failed: " + JSON.stringify(r2.json));
  sessionCache.set(phone, { cookie, user: r2.json.user });
  return r2.json.user; // cookie is now set in module state
}
async function pickFreeSlot(doctorId) {
  const r = await call("GET", `/api/doctors/${doctorId}/availability?days=14`);
  for (const d of r.json.days) {
    const s = d.slots.find((x) => x.available);
    if (s) return { date: d.date, slot: s.time };
  }
  throw new Error("no free slot in next 14 days");
}
const step = (n) => console.log("•", n);

// 1) Health + doctors
let r = await call("GET", "/api/health");
assert.equal(r.status, 200); assert.equal(r.json.ok, true);
step("health OK, doctors=" + r.json.stats.doctors);

r = await call("GET", "/api/doctors?sort=rating");
assert.ok(r.json.count >= 1);
const doctor = r.json.doctors[0];
step(`doctor list OK (${r.json.count}), first: ${doctor.name}`);

// 2) Pick a real free slot from availability
const first = await pickFreeSlot(doctor.id);
step(`free slot: ${first.date} ${first.slot}`);

// 3) Invalid phone is rejected
r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "اختبار", phone: "123", date: first.date, slot: first.slot });
assert.equal(r.status, 400);
step("invalid phone rejected (400)");

// 4) Real booking (guest, +967 normalized to 9 digits), 8-digit ref
r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض اختبار", phone: "+967771234567", date: first.date, slot: first.slot });
assert.equal(r.status, 201, JSON.stringify(r.json));
const ref = r.json.appointment.ref;
assert.match(ref, /^ADN-\d{8}$/);
assert.equal(r.json.appointment.phone, "771234567");
step("booking created: " + ref);

// 5) Double booking of same slot is blocked
r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "آخر", phone: "779999999", date: first.date, slot: first.slot });
assert.equal(r.status, 409); assert.equal(r.json.code, "SLOT_TAKEN");
step("double booking blocked (409 SLOT_TAKEN)");

// 6) Patient login (OTP) and “my appointments”
const patient = await login("771234567");
assert.equal(patient.role, "patient");
r = await call("GET", "/api/me/appointments");
assert.ok(r.json.appointments.some((a) => a.ref === ref), "booking not in mine");
step("patient OTP login + mine contains booking");

// 7) Review BEFORE the visit is rejected (regression: competitors invite review after completion)
r = await call("POST", `/api/doctors/${doctor.id}/reviews`, { patientName: "مريض اختبار", phone: "771234567", rating: 5, comment: "قبل الزيارة", bookingRef: ref });
assert.equal(r.status, 403, "future-booking review must be rejected, got " + r.status);
step("review before visit rejected (403)");

// 8) Doctor login (clinic phone) confirms then completes the visit
assert.ok(doctor.phone && doctor.phone.length === 9, "doctor phone must be 9 digits: " + doctor.phone);
const docUser = await login(doctor.phone);
assert.equal(docUser.role, "doctor"); assert.equal(docUser.doctorId, doctor.id);
r = await call("GET", "/api/doctor/appointments");
assert.ok(r.json.appointments.some((a) => a.ref === ref));
r = await call("PATCH", `/api/appointments/${ref}/status`, { status: "confirmed" });
assert.equal(r.status, 200); assert.equal(r.json.appointment.status, "confirmed");
r = await call("PATCH", `/api/appointments/${ref}/status`, { status: "completed" });
assert.equal(r.status, 200); assert.equal(r.json.appointment.status, "completed");
step("doctor OTP login + confirmed + completed booking");

// 8b) Doctor manages holidays, blocked slots, and clinic profile
let av = (await call("GET", `/api/doctors/${doctor.id}/availability?days=14`)).json.days;
const holDay = av.find((d) => d.date !== first.date) || av[1];
assert.ok(holDay && holDay.slots.length, "need a second working day for holiday test");
r = await call("PATCH", "/api/doctor/holidays", { date: holDay.date, action: "add" });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.ok(r.json.holidays.includes(holDay.date));
av = (await call("GET", `/api/doctors/${doctor.id}/availability?days=14`)).json.days;
assert.ok(!av.some((d) => d.date === holDay.date), "holiday date must vanish from availability");
const docDetail = (await call("GET", `/api/doctors/${doctor.id}`)).json.doctor;
r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض اختبار", phone: "771234567", date: holDay.date, slot: docDetail.slots[0] });
assert.equal(r.status, 400, "booking on holiday must be rejected");
r = await call("PATCH", "/api/doctor/holidays", { date: holDay.date, action: "remove" });
assert.equal(r.status, 200);
av = (await call("GET", `/api/doctors/${doctor.id}/availability?days=14`)).json.days;
assert.ok(av.some((d) => d.date === holDay.date), "date must return after holiday removal");
step("doctor holidays: add blocks date, remove restores it");

const dayB = av.find((d) => d.slots.some((s) => s.available));
const slotB = dayB.slots.find((s) => s.available).time;
r = await call("PATCH", "/api/doctor/blocked", { date: dayB.date, slot: slotB, action: "add" });
assert.equal(r.status, 200, JSON.stringify(r.json));
let av2 = (await call("GET", `/api/doctors/${doctor.id}/availability?days=14`)).json.days;
const dayBAfter = av2.find((d) => d.date === dayB.date);
assert.equal(dayBAfter.slots.find((s) => s.time === slotB).available, false, "blocked slot must be unavailable");
r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض اختبار", phone: "771234567", date: dayB.date, slot: slotB });
assert.equal(r.status, 400, "booking a blocked slot must be rejected");
r = await call("PATCH", "/api/doctor/blocked", { date: dayB.date, slot: slotB, action: "remove" });
assert.equal(r.status, 200);
step("doctor blocked slot: blocks one time, removal restores it");

r = await call("PATCH", "/api/doctor/profile", { phone: "770000777", hours: "دوام اختبار" });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.doctor.phone, "770000777");
r = await call("PATCH", "/api/doctor/profile", { phone: doctor.phone });
assert.equal(r.status, 200);
step("doctor profile update works (and restored)");

// 9) Verified review AFTER completion works, duplicate blocked
await login("771234567");
r = await call("POST", `/api/doctors/${doctor.id}/reviews`, { patientName: "مريض اختبار", phone: "771234567", rating: 5, comment: "تجربة ممتازة", bookingRef: ref });
assert.equal(r.status, 201, JSON.stringify(r.json));
r = await call("POST", `/api/doctors/${doctor.id}/reviews`, { patientName: "مريض اختبار", phone: "771234567", rating: 4, bookingRef: ref });
assert.equal(r.status, 409);
step("verified review after visit OK, duplicate blocked");

// 10) Cancel frees the slot: book another slot, cancel by phone, rebook it
const second = await pickFreeSlot(doctor.id);
cookie = "";
r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض اختبار", phone: "771234567", date: second.date, slot: second.slot });
assert.equal(r.status, 201, JSON.stringify(r.json));
const ref2 = r.json.appointment.ref;
r = await call("PATCH", `/api/appointments/${ref2}/status`, { status: "cancelled", phone: "771234567" });
assert.equal(r.status, 200); assert.equal(r.json.appointment.status, "cancelled");
r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض اختبار", phone: "771234567", date: second.date, slot: second.slot });
assert.equal(r.status, 201, "slot was not freed after cancel: " + JSON.stringify(r.json));
step("cancel freed the slot, rebooked: " + r.json.appointment.ref);

// 10b) Phase B: services, 15-min hold, reschedule, waitlist, insurance, payment
{
  const slotX = await pickFreeSlot(doctor.id);
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض اختبار", phone: "771234567", date: slotX.date, slot: slotX.slot, serviceIndex: 99 });
  assert.equal(r.status, 400, "invalid serviceIndex must be rejected");
  const docNow = (await call("GET", `/api/doctors/${doctor.id}`)).json.doctor;
  assert.ok(docNow.services && docNow.services.length >= 2, "doctor must expose priced services");
  cookie = "";
  r = await call("POST", "/api/bookings/hold", { doctorId: doctor.id, date: slotX.date, slot: slotX.slot, phone: "771234567" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const holdToken = r.json.holdToken;
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "آخر", phone: "779999999", date: slotX.date, slot: slotX.slot });
  assert.equal(r.status, 409); assert.equal(r.json.code, "SLOT_HELD");
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض اختبار", phone: "771234567", date: slotX.date, slot: slotX.slot, serviceIndex: 1, holdToken });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.appointment.price, docNow.services[1].price);
  assert.equal(r.json.appointment.service_name, docNow.services[1].name);
  const refHold = r.json.appointment.ref;
  step("hold blocks others (SLOT_HELD); holder books chosen service at its price");

  const slotY = await pickFreeSlot(doctor.id);
  cookie = "";
  r = await call("PATCH", `/api/appointments/${refHold}/reschedule`, { date: slotY.date, slot: slotY.slot, phone: "771234567" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.appointment.date, slotY.date); assert.equal(r.json.appointment.slot, slotY.slot);
  assert.equal(r.json.appointment.ref, refHold);
  step("reschedule keeps ref, moves slot: " + refHold);

  const slotW = await pickFreeSlot(doctor.id);
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض اختبار", phone: "771234567", date: slotW.date, slot: slotW.slot });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refW = r.json.appointment.ref;
  r = await call("POST", "/api/waitlist", { doctorId: doctor.id, patientName: "منتظر فرصة", phone: "778888888", date: slotW.date, slot: slotW.slot });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await call("PATCH", `/api/appointments/${refW}/status`, { status: "cancelled", phone: "771234567" });
  assert.equal(r.status, 200);
  r = await call("GET", "/api/waitlist?phone=778888888");
  assert.equal(r.status, 200);
  assert.ok(r.json.entries.some((w) => w.date === slotW.date && w.status === "notified"), "waitlist entry must be notified after cancellation frees the slot");
  step("waitlist: cancellation notified the waiting patient");

  r = await call("GET", "/api/doctors?insurance=" + encodeURIComponent("خاص"));
  assert.equal(r.status, 200);
  assert.ok(r.json.count >= 1 && r.json.doctors.every((d) => (d.insurance || []).includes("خاص")));
  step("insurance filter works (count=" + r.json.count + ")");

  await login(doctor.phone);
  r = await call("PATCH", `/api/appointments/${refHold}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/appointments/${refHold}/status`, { status: "completed", paymentStatus: "paid_at_clinic", paymentMethod: "cash" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.appointment.payment_status, "paid_at_clinic");
  step("payment marked paid_at_clinic on completion");
}

// 10c) Phase C: teleconsult booking, secure thread + documents, online payment, SSR, pagination
{
  // Pagination on doctors list
  r = await call("GET", "/api/doctors?limit=3&offset=0");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.total >= 3 && r.json.count <= 3 && r.json.doctors.length === r.json.count, "pagination total/count broken");
  step(`pagination OK (total=${r.json.total}, page=${r.json.count})`);

  // Teleconsult: find a doctor offering a remote type
  const allDocs = (await call("GET", "/api/doctors?limit=100")).json.doctors;
  const teleDoc = allDocs.find((d) => (d.teleconsult || []).length) || doctor;
  const teleType = (teleDoc.teleconsult || []).includes("video") ? "video" : "phone";
  const tSlot = await pickFreeSlot(teleDoc.id);
  cookie = "";
  r = await call("POST", "/api/bookings", { doctorId: teleDoc.id, patientName: "مريض اختبار", phone: "771234567", date: tSlot.date, slot: tSlot.slot, consultationType: teleType });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.appointment.consultation_type, teleType);
  const refTele = r.json.appointment.ref;
  step(`teleconsult booking OK (${teleType}): ${refTele}`);

  // Invalid + unsupported consultation types rejected
  const tSlot2 = await pickFreeSlot(teleDoc.id);
  r = await call("POST", "/api/bookings", { doctorId: teleDoc.id, patientName: "مريض اختبار", phone: "771234567", date: tSlot2.date, slot: tSlot2.slot, consultationType: "hologram" });
  assert.equal(r.status, 400, "invalid consultationType must be rejected");
  const noTele = allDocs.find((d) => !(d.teleconsult || []).includes("video"));
  if (noTele && noTele.id !== teleDoc.id) {
    const nSlot = await pickFreeSlot(noTele.id);
    r = await call("POST", "/api/bookings", { doctorId: noTele.id, patientName: "مريض اختبار", phone: "771234567", date: nSlot.date, slot: nSlot.slot, consultationType: "video" });
    assert.equal(r.status, 400, "unsupported teleconsult must be rejected");
  }
  step("invalid/unsupported consultation types rejected (400)");

  // Secure thread: patient posts by phone, strangers blocked, doctor replies
  cookie = "";
  r = await call("POST", `/api/appointments/${refTele}/messages`, { phone: "771234567", body: "مرحباً، هذه نتيجة تحليل حديثة سأحضرها معي" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.message.sender_role, "patient");
  r = await call("GET", `/api/appointments/${refTele}/thread?phone=770000999`);
  assert.equal(r.status, 403, "stranger must not read thread");
  r = await call("GET", `/api/appointments/${refTele}/thread?phone=771234567`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.messages.some((m) => m.sender_role === "patient"), "patient message must appear in thread");
  step("thread: patient message stored, stranger blocked (403)");

  await login(teleDoc.phone);
  r = await call("POST", `/api/appointments/${refTele}/messages`, { body: "شكراً، وصلت رسالتك وسنراجع النتيجة قبل الموعد" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.message.sender_role, "doctor");
  step("thread: doctor reply stored with doctor role");

  // Documents: real PDF magic accepted, fake content rejected, owner downloads, stranger blocked
  cookie = "";
  const pdfB64 = Buffer.from("%PDF-1.4\n% smoke test document\n").toString("base64");
  r = await call("POST", `/api/appointments/${refTele}/documents`, { phone: "771234567", fileName: "تحليل.pdf", mime: "application/pdf", dataBase64: pdfB64 });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.ok(r.json.document && r.json.document.id, "document id missing");
  const docId = r.json.document.id;
  assert.ok(!("storage_key" in r.json.document), "storage_key must never leak");
  r = await call("POST", `/api/appointments/${refTele}/documents`, { phone: "771234567", fileName: "مزيف.pdf", mime: "application/pdf", dataBase64: Buffer.from("hello not pdf").toString("base64") });
  assert.equal(r.status, 400, "fake PDF magic must be rejected");
  const dl = await fetch(BASE + `/api/documents/${docId}?phone=771234567`);
  assert.equal(dl.status, 200); assert.match(dl.headers.get("content-type") || "", /pdf/);
  const dlBad = await fetch(BASE + `/api/documents/${docId}?phone=770000999`);
  assert.equal(dlBad.status, 403);
  step("documents: PDF upload + owner download OK, fake/stranger blocked");

  // Online payment: full signed flow when a gateway is configured, graceful 503 otherwise
  r = await call("POST", "/api/payments/initiate", { ref: refTele, phone: "771234567", method: "wallet" });
  if (r.status === 503 && r.json.code === "PAYMENT_NOT_CONFIGURED") {
    step("payments: not configured on this server (503 PAYMENT_NOT_CONFIGURED) — set PAYMENT_WEBHOOK_URL for full flow");
  } else {
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.checkoutUrl && (r.json.providerRef || r.json.paymentId), "checkout must return providerRef/paymentId");
    // Bad signature rejected (only when server secret is known to the test)
    const secret = process.env.PAYMENT_WEBHOOK_SECRET || "";
    const badBody = JSON.stringify({ providerRef: r.json.providerRef, status: "paid" });
    const bad = await callRaw("/api/payments/callback", badBody, secret ? { "x-webhook-signature": "sha256=deadbeef" } : {});
    if (secret) assert.equal(bad.status, 401, "bad webhook signature must be rejected");
    // Signed callback marks appointment paid_online
    const goodHeaders = secret ? { "x-webhook-signature": "sha256=" + crypto.createHmac("sha256", secret).update(badBody).digest("hex") } : {};
    const good = await callRaw("/api/payments/callback", badBody, goodHeaders);
    assert.equal(good.status, 200, JSON.stringify(good.json));
    r = await call("GET", `/api/appointments/${refTele}?phone=771234567`);
    assert.equal(r.json.appointment.payment_status, "paid_online", "signed callback must set paid_online");
    r = await call("POST", "/api/payments/initiate", { ref: refTele, phone: "771234567", method: "wallet" });
    assert.equal(r.status, 409, "already-paid appointment must not be charged twice");
    step("payments: initiate + signed callback -> paid_online, double-charge blocked");
  }

  // SSR doctor page is crawlable without JS
  const ssr = await fetch(BASE + `/doctor/${teleDoc.id}`);
  assert.equal(ssr.status, 200);
  const ssrHtml = await ssr.text();
  assert.ok(ssrHtml.includes(teleDoc.name) && ssrHtml.includes("application/ld+json") && ssrHtml.includes("Physician"), "SSR page must contain doctor + JSON-LD");
  step("SSR doctor page OK (crawlable, JSON-LD Physician)");

  // Gzip negotiated for large JSON when requested
  const gz = await fetch(BASE + "/api/doctors?limit=100", { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers.get("content-encoding"), "gzip", "large JSON must be gzipped when accepted");
  await gz.json();
  step("gzip JSON OK");
}


// 11) Admin login + stats + invalid-slot rejection + create doctor
const adminPhone = process.env.ADMIN_PHONE_TEST || "770000000";
const admin = await login(adminPhone);
assert.equal(admin.role, "admin", "ADMIN_PHONE_TEST must be in ADMIN_PHONES env (default 770000000)");
r = await call("GET", "/api/admin/stats");
assert.ok(r.json.stats.appointments >= 2);
r = await call("GET", "/api/admin/metrics?days=7");
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.ok(Array.isArray(r.json.metrics.days) && r.json.metrics.days.length === 7, "metrics must return 7-day series");
assert.ok("revenueCollected" in r.json.metrics && "paidCount" in r.json.metrics);
step("admin analytics metrics OK (7 days, revenue=" + r.json.metrics.revenueCollected + ")");
r = await call("GET", "/api/admin/notifications?ref=" + encodeURIComponent(ref));
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.ok(r.json.notifications.length >= 1, "notification records must exist for the booking");
step("admin notifications log contains booking notifications");
r = await call("POST", "/api/admin/doctors", { name: "د. أوقات خاطئة", spec: "طب أسنان", gender: "f", area: "المعلا", clinic: "عيادة", phone: "770000124", fee: 100, slots: ["abc", "25:00 ص"] });
assert.equal(r.status, 400, "invalid slot format must be rejected, got " + r.status);
r = await call("POST", "/api/admin/doctors", { name: "د. اختبار آلي", spec: "طب أسنان", gender: "f", area: "المعلا", clinic: "عيادة اختبار", phone: "770000123", fee: 9000, slots: ["09:00 ص"], workdays: [0, 1] });
assert.equal(r.status, 201, JSON.stringify(r.json));
step("admin login + stats + slot validation + create doctor OK");


// 12) Phase D: labs + pharmacies (admin creates, patient orders, role dashboards act)
{
  // Admin is still logged in from step 11 — invalid lab tests rejected, then valid creates
  r = await call("POST", "/api/admin/labs", { name: "مختبر فاشل", area: "المعلا", phone: "770200098", tests: [{ name: "فحص خاطئ", price: -5 }] });
  assert.equal(r.status, 400, "negative test price must be rejected");
  r = await call("POST", "/api/admin/labs", { name: "مختبر اختبار آلي", area: "المعلا", phone: "770200099", hours: "8ص – 8م", homeCollection: true, tests: [{ name: "صورة دم كاملة", price: 6000, fasting: false }, { name: "سكر صائم", price: 2500, fasting: true }] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const newLab = r.json.lab;
  r = await call("POST", "/api/admin/pharmacies", { name: "صيدلية اختبار آلي", area: "كريتر", phone: "770300099", hours: "8ص – 11م", delivery: true, deliveryFee: 1000 });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const newPharm = r.json.pharmacy;
  r = await call("GET", "/api/labs");
  assert.ok(r.json.labs.some((l) => l.id === newLab.id), "new lab must appear in list");
  r = await call("GET", "/api/pharmacies");
  assert.ok(r.json.pharmacies.some((p2) => p2.id === newPharm.id), "new pharmacy must appear in list");
  step("admin created lab + pharmacy, both listed");

  const dSlot = await pickFreeSlot(doctor.id);
  cookie = "";
  r = await call("POST", "/api/lab-orders", { labId: newLab.id, patientName: "مريض اختبار", phone: "771234567", date: dSlot.date, slot: newLab.slots[0], testIndexes: [99] });
  assert.equal(r.status, 400, "invalid test index must be rejected");
  r = await call("POST", "/api/lab-orders", { labId: newLab.id, patientName: "مريض اختبار", phone: "771234567", date: dSlot.date, slot: newLab.slots[0], testIndexes: [0, 1], homeCollection: true, address: "المعلا — شارع حافون، جوار الصيدلية، منزل 5" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.match(r.json.order.ref, /^LAB-\d{8}$/);
  assert.equal(r.json.order.total, 8500);
  const labRef = r.json.order.ref;
  r = await call("POST", "/api/lab-orders", { labId: newLab.id, patientName: "آخر", phone: "779999999", date: dSlot.date, slot: newLab.slots[0], testIndexes: [0] });
  assert.equal(r.status, 409); assert.equal(r.json.code, "SLOT_TAKEN");
  step("lab order booked (8500, home collection), slot conflict blocked");

  r = await call("PATCH", `/api/lab-orders/${labRef}/status`, { status: "completed", phone: "771234567" });
  assert.equal(r.status, 403, "patient must not complete own lab order");
  const labUser = await login(newLab.phone);
  assert.equal(labUser.role, "lab"); assert.equal(labUser.labId, newLab.id);
  r = await call("GET", "/api/lab/orders");
  assert.ok(r.json.orders.some((o) => o.ref === labRef), "lab dashboard must list the order");
  r = await call("PATCH", `/api/lab-orders/${labRef}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/lab-orders/${labRef}/status`, { status: "completed" });
  assert.equal(r.status, 200); assert.equal(r.json.order.status, "completed");
  step("lab role login + dashboard confirm/complete OK");

  await login("771234567");
  r = await call("GET", "/api/me/lab-orders");
  assert.ok(r.json.orders.some((o) => o.ref === labRef && o.status === "completed"), "patient must see completed lab order in mine");
  r = await call("GET", "/api/lab/orders");
  assert.equal(r.status, 403, "patient must not access lab dashboard");
  step("patient mine shows lab order; lab dashboard blocked for patient (403)");

  cookie = "";
  const rxPdf = Buffer.from("%PDF-1.4\n% prescription smoke\n").toString("base64");
  r = await call("POST", "/api/pharmacy-orders", { pharmacyId: newPharm.id, patientName: "مريض اختبار", phone: "771234567", meds: "بنادول 500mg — علبة", notes: "حبتان كل 8 ساعات", method: "delivery", address: "كريتر — حي الشهيد عمارة 2", fileName: "وصفة.pdf", mime: "application/pdf", dataBase64: rxPdf });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.match(r.json.order.ref, /^PHR-\d{8}$/);
  assert.equal(r.json.order.hasPrescription, true);
  assert.ok(!("prescription_key" in r.json.order), "prescription storage key must never leak");
  const pharmRef = r.json.order.ref;
  step("pharmacy order with prescription uploaded: " + pharmRef);
  // Regression (full audit): a >1MB file within the 2MB limit must upload fine (base64 inflates it past old 1MB body cap)
  const bigPdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(1_200_000, 120)]);
  cookie = "";
  r = await call("POST", "/api/pharmacy-orders", { pharmacyId: newPharm.id, patientName: "مريض اختبار", phone: "771234567", meds: "دواء اختبار الحجم الكبير", method: "pickup", fileName: "وصفة-كبيرة.pdf", mime: "application/pdf", dataBase64: bigPdf.toString("base64") });
  assert.equal(r.status, 201, "1.2MB prescription must be accepted: " + JSON.stringify(r.json).slice(0, 200));
  step("large prescription (1.2MB) upload OK");

  const pharmUser = await login(newPharm.phone);
  assert.equal(pharmUser.role, "pharmacy"); assert.equal(pharmUser.pharmacyId, newPharm.id);
  r = await call("GET", "/api/pharmacy/orders");
  assert.ok(r.json.orders.some((o) => o.ref === pharmRef), "pharmacy dashboard must list the order");
  r = await call("PATCH", `/api/pharmacy-orders/${pharmRef}/status`, { status: "confirmed" });
  assert.equal(r.status, 400, "confirming without a price quote must be rejected");
  r = await call("PATCH", `/api/pharmacy-orders/${pharmRef}/status`, { status: "confirmed", quotePrice: 8500 });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.order.quote_price, 8500);
  r = await call("PATCH", `/api/pharmacy-orders/${pharmRef}/status`, { status: "preparing" });
  assert.equal(r.status, 200);
  r = await call("PATCH", `/api/pharmacy-orders/${pharmRef}/status`, { status: "delivered" });
  assert.equal(r.status, 200); assert.equal(r.json.order.status, "delivered");
  step("pharmacy role: quote required at confirm, then preparing -> delivered");

  await login("771234567");
  r = await call("GET", "/api/me/pharmacy-orders");
  assert.ok(r.json.orders.some((o) => o.ref === pharmRef && o.status === "delivered"), "patient must see delivered pharmacy order in mine");
  step("patient mine shows delivered pharmacy order");
}


// 13) Phase E: lab results, pharmacy inventory + alternatives, facility ratings, finance export
{
  // Medicine availability search over seeded inventory (alternatives resolved)
  r = await call("GET", "/api/medicines?q=" + encodeURIComponent("بنادول"));
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
  assert.ok(r.json.count >= 1 && r.json.medicines.every((m) => m.available));
  assert.ok(r.json.medicines.some((m) => (m.alternatives || []).length >= 1), "seeded alternatives must resolve");
  step("medicine search across pharmacies OK (count=" + r.json.count + ", alternatives resolved)");

  await login(adminPhone);
  r = await call("POST", "/api/admin/labs", { name: "مختبر مرحلة E", area: "المعلا", phone: "770200077", hours: "8ص – 8م", homeCollection: true, tests: [{ name: "فحص المرحلة E", price: 6000, fasting: false }, { name: "فحص ثانٍ", price: 2000, fasting: false }] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const labE = r.json.lab;
  r = await call("POST", "/api/admin/pharmacies", { name: "صيدلية مرحلة E", area: "كريتر", phone: "770300077", hours: "8ص – 11م", delivery: true, deliveryFee: 1000 });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const pharmE = r.json.pharmacy;

  // Lab result journey: book -> complete -> upload (fake rejected) -> patient downloads -> review
  const dSlotE = await pickFreeSlot(doctor.id);
  cookie = "";
  r = await call("POST", "/api/lab-orders", { labId: labE.id, patientName: "مريض اختبار", phone: "771234567", date: dSlotE.date, slot: labE.slots[1], testIndexes: [0] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const labRefE = r.json.order.ref;
  r = await call("POST", `/api/labs/${labE.id}/reviews`, { patientName: "مريض اختبار", phone: "771234567", rating: 5, orderRef: labRefE });
  assert.equal(r.status, 403, "review before completion must be rejected");
  await login(labE.phone);
  r = await call("PATCH", `/api/lab-orders/${labRefE}/status`, { status: "confirmed" }); assert.equal(r.status, 200);
  r = await call("PATCH", `/api/lab-orders/${labRefE}/status`, { status: "completed" }); assert.equal(r.status, 200);
  const pdfE = Buffer.from("%PDF-1.4\n% lab report E\n").toString("base64");
  r = await call("POST", `/api/lab-orders/${labRefE}/results`, { fileName: "مزيف.pdf", mime: "application/pdf", dataBase64: Buffer.from("not a pdf").toString("base64") });
  assert.equal(r.status, 400, "fake report must be rejected");
  r = await call("POST", `/api/lab-orders/${labRefE}/results`, { fileName: "تقرير-E.pdf", mime: "application/pdf", dataBase64: pdfE, note: "النتيجة طبيعية" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.ok(!("storage_key" in r.json.result), "result storage_key must never leak");
  const resultIdE = r.json.result.id;
  cookie = "";
  r = await call("GET", `/api/lab-orders/${labRefE}/results?phone=771234567`);
  assert.equal(r.status, 200); assert.equal(r.json.results.length, 1);
  const dlE = await fetch(BASE + `/api/lab-results/${resultIdE}?phone=771234567`);
  assert.equal(dlE.status, 200); assert.match(dlE.headers.get("content-type") || "", /pdf/); await dlE.arrayBuffer();
  const dlBadE = await fetch(BASE + `/api/lab-results/${resultIdE}?phone=770000999`);
  assert.equal(dlBadE.status, 403);
  step("lab result uploaded, owner downloads, stranger blocked (403)");

  await login("771234567");
  r = await call("POST", `/api/labs/${labE.id}/reviews`, { patientName: "مريض اختبار", phone: "771234567", rating: 5, comment: "تقرير سريع وواضح", orderRef: labRefE });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await call("POST", `/api/labs/${labE.id}/reviews`, { patientName: "مريض اختبار", phone: "771234567", rating: 4, orderRef: labRefE });
  assert.equal(r.status, 409, "duplicate lab review must be blocked");
  r = await call("GET", `/api/labs/${labE.id}`);
  assert.equal(r.json.lab.rating, 5); assert.ok(r.json.lab.reviews_count >= 1);
  step("verified lab review OK + aggregate rating updated");

  // Pharmacy inventory: create -> searchable -> stock 0 hides -> restock -> delete
  await login(pharmE.phone);
  r = await call("POST", "/api/pharmacy/medicines", { name: "دواء المرحلة E", genericName: "مادة فعالة E", strength: "10mg", form: "أقراص", price: 1234, stock: 9 });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const medE = r.json.medicine.id;
  cookie = "";
  r = await call("GET", "/api/medicines?q=" + encodeURIComponent("المرحلة E"));
  assert.ok(r.json.medicines.some((m) => m.id === medE && m.pharmacyName === pharmE.name), "new medicine must be searchable");
  await login(pharmE.phone);
  r = await call("PATCH", `/api/pharmacy/medicines/${medE}`, { stock: 0 });
  assert.equal(r.status, 200);
  cookie = "";
  r = await call("GET", "/api/medicines?q=" + encodeURIComponent("المرحلة E"));
  assert.equal(r.json.count, 0, "out-of-stock medicine must leave public search");
  await login(pharmE.phone);
  r = await call("PATCH", `/api/pharmacy/medicines/${medE}`, { stock: 5 });
  assert.equal(r.status, 200);
  step("pharmacy inventory CRUD affects public availability search");

  // Pharmacy delivered order -> verified review
  cookie = "";
  r = await call("POST", "/api/pharmacy-orders", { pharmacyId: pharmE.id, patientName: "مريض اختبار", phone: "771234567", meds: "دواء المرحلة E — علبة", method: "pickup" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const pharmRefE = r.json.order.ref;
  await login(pharmE.phone);
  r = await call("PATCH", `/api/pharmacy-orders/${pharmRefE}/status`, { status: "confirmed", quotePrice: 1234 }); assert.equal(r.status, 200);
  r = await call("PATCH", `/api/pharmacy-orders/${pharmRefE}/status`, { status: "preparing" }); assert.equal(r.status, 200);
  r = await call("PATCH", `/api/pharmacy-orders/${pharmRefE}/status`, { status: "delivered" }); assert.equal(r.status, 200);
  await login("771234567");
  r = await call("POST", `/api/pharmacies/${pharmE.id}/reviews`, { patientName: "مريض اختبار", phone: "771234567", rating: 5, comment: "تسليم سريع", orderRef: pharmRefE });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await call("GET", `/api/pharmacies/${pharmE.id}`);
  assert.equal(r.json.pharmacy.rating, 5);
  step("verified pharmacy review after delivery OK");

  // Finance: JSON totals with commission math + CSV export + bad rate rejected
  await login(adminPhone);
  r = await call("GET", "/api/admin/finance?rate=0.1");
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
  const labRowE = r.json.rows.find((x) => x.type === "lab" && x.id === labE.id);
  assert.ok(labRowE && labRowE.gross === 6000 && labRowE.commission === 600 && labRowE.net === 5400, "commission math broken: " + JSON.stringify(labRowE));
  assert.ok(r.json.totals.gross >= 6000 && r.json.totals.commission + r.json.totals.net === r.json.totals.gross);
  const csvRes = await fetch(BASE + "/api/admin/finance?format=csv&rate=0.1", { headers: { Cookie: cookie } });
  assert.equal(csvRes.status, 200); assert.match(csvRes.headers.get("content-type") || "", /csv/);
  const csvText = await csvRes.text();
  assert.ok(csvText.includes("commission_yer") && csvText.includes(labE.name));
  r = await call("GET", "/api/admin/finance?rate=2");
  assert.equal(r.status, 400, "commission rate > 0.5 must be rejected");
  step("finance report JSON + CSV export OK, commission math verified (10% of 6000 = 600)");
}


// 14) Phase F: signed action links, family members, lab sample tracking, audit log, SEO pages
{
  // Signed one-tap cancel link taken from the actual WhatsApp notification record
  const slotF = await pickFreeSlot(doctor.id);
  cookie = "";
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض رابط", phone: "771234567", date: slotF.date, slot: slotF.slot });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refF = r.json.appointment.ref;
  await login(adminPhone);
  r = await call("GET", "/api/admin/notifications?ref=" + encodeURIComponent(refF));
  const tokMatch = JSON.stringify(r.json).match(/\/action\/([A-Za-z0-9._-]+)/);
  assert.ok(tokMatch, "booking notification must contain a signed action link");
  const actionTok = tokMatch[1];
  cookie = "";
  r = await call("GET", "/api/action/" + actionTok);
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.ref, refF);
  r = await call("GET", "/api/action/" + actionTok + "x");
  assert.equal(r.status, 401, "tampered action token must be rejected");
  r = await call("POST", "/api/action/" + actionTok + "/cancel", {});
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.status, "cancelled");
  r = await call("POST", "/api/action/" + actionTok + "/cancel", {});
  assert.equal(r.status, 409, "second cancel via link must be rejected (already cancelled)");
  const pageF = await fetch(BASE + "/action/" + actionTok);
  assert.equal(pageF.status, 200); assert.ok((await pageF.text()).includes("طبيبي عدن"));
  step("signed action link: summary + one-tap cancel OK, tamper/replay rejected, landing page serves");

  // Family members (session-scoped)
  await login("771234567");
  r = await call("POST", "/api/me/family", { name: "أم الفحص العائلي", relation: "والدة" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const famId = r.json.member.id;
  r = await call("GET", "/api/me/family");
  assert.ok(r.json.members.some((m) => m.id === famId));
  r = await call("DELETE", "/api/me/family/" + famId);
  assert.equal(r.status, 200);
  r = await call("GET", "/api/me/family");
  assert.ok(!r.json.members.some((m) => m.id === famId));
  cookie = "";
  r = await call("GET", "/api/me/family");
  assert.equal(r.status, 401, "family list must require login");
  step("family members add/list/delete OK, login required");

  // Lab sample tracking: lab advances, patient sees, patient cannot forge
  const labsF = (await call("GET", "/api/labs")).json.labs;
  const labF = labsF[0];
  const dF = await pickFreeSlot(doctor.id);
  cookie = "";
  let labOrderF = null;
  for (const slot of labF.slots) {
    r = await call("POST", "/api/lab-orders", { labId: labF.id, patientName: "مريض عينة", phone: "771234567", date: dF.date, slot, testIndexes: [0] });
    if (r.status === 201) { labOrderF = r.json.order; break; }
  }
  assert.ok(labOrderF, "could not book a lab order for sample tracking test");
  r = await call("PATCH", `/api/lab-orders/${labOrderF.ref}/sample`, { sampleStatus: "received", phone: "771234567" });
  assert.equal(r.status, 403, "patient must not forge sample status");
  await login(labF.phone);
  r = await call("PATCH", `/api/lab-orders/${labOrderF.ref}/sample`, { sampleStatus: "received" });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.order.sample_status, "received");
  r = await call("PATCH", `/api/lab-orders/${labOrderF.ref}/sample`, { sampleStatus: "bogus" });
  assert.equal(r.status, 400);
  await login("771234567");
  r = await call("GET", "/api/me/lab-orders");
  assert.ok(r.json.orders.some((o) => o.ref === labOrderF.ref && o.sample_status === "received"), "patient must see sample status");
  step("lab sample tracking OK (received visible to patient, forged rejected)");

  // Audit log: admin actions recorded, patients blocked
  await login(adminPhone);
  r = await call("GET", "/api/admin/audit?limit=30");
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
  assert.ok(r.json.entries.some((e) => e.action === "doctor.create"), "audit must contain doctor.create");
  assert.ok(r.json.entries.some((e) => e.action === "laborder.sample"), "audit must contain laborder.sample");
  await login("771234567");
  r = await call("GET", "/api/admin/audit");
  assert.equal(r.status, 403, "audit log must be admin-only");
  step("audit log records admin/facility actions, admin-only access");

  // SEO pages for labs + pharmacies render with structured data; sitemap lists them
  const labPage = await fetch(BASE + `/lab/${labF.id}`);
  assert.equal(labPage.status, 200);
  const labHtml = await labPage.text();
  assert.ok(labHtml.includes("MedicalBusiness") && labHtml.includes(labF.name));
  const pharmF = (await call("GET", "/api/pharmacies")).json.pharmacies[0];
  const pharmPage = await fetch(BASE + `/pharmacy/${pharmF.id}`);
  assert.equal(pharmPage.status, 200);
  const pharmHtml = await pharmPage.text();
  assert.ok(pharmHtml.includes('"Pharmacy"') && pharmHtml.includes(pharmF.name));
  const smF = await (await fetch(BASE + "/sitemap.xml")).text();
  assert.ok(smF.includes("/lab/") && smF.includes("/pharmacy/"), "sitemap must list lab + pharmacy pages");
  step("SSR SEO pages for labs/pharmacies OK + sitemap includes them");
}

// 15) Phase G: professional admin — facility edit/reactivate, filtered lists, queues/health, resend, review moderation, phone blocklist, saved settings
{
  await login(adminPhone);
  r = await call("GET", "/api/admin/doctors");
  assert.equal(r.status, 200);
  const gDoc = r.json.doctors.find((x) => x.id === doctor.id);
  assert.ok(gDoc, "admin doctor list must include the test doctor");
  const gFee = (gDoc.fee || 0) + 111;
  r = await call("PATCH", `/api/admin/doctors/${doctor.id}`, { fee: gFee });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.doctor.fee, gFee);
  r = await call("GET", `/api/doctors/${doctor.id}`);
  assert.equal(r.json.doctor.fee, gFee, "edited fee must reflect publicly");
  r = await call("PATCH", `/api/admin/doctors/${doctor.id}`, { fee: gDoc.fee });
  assert.equal(r.status, 200);
  r = await call("PATCH", `/api/admin/doctors/${doctor.id}/active`, { active: false });
  assert.equal(r.status, 200);
  r = await call("GET", "/api/admin/doctors");
  const gOff = r.json.doctors.find((x) => x.id === doctor.id);
  assert.ok(gOff && !gOff.active, "deactivated doctor must remain in admin list as inactive");
  r = await call("GET", "/api/doctors?limit=100");
  assert.ok(!r.json.doctors.some((x) => x.id === doctor.id), "deactivated doctor must vanish from public list");
  r = await call("PATCH", `/api/admin/doctors/${doctor.id}/active`, { active: true });
  assert.equal(r.status, 200); assert.ok(r.json.doctor.active);
  step("admin facilities: full list incl. inactive, edit reflects publicly, reactivate works");

  r = await call("GET", "/api/admin/appointments?q=771234567&status=completed&page=1&limit=5");
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
  assert.ok(r.json.total >= 1 && r.json.pages >= 1 && r.json.appointments.every((a) => a.status === "completed"));
  r = await call("GET", "/api/admin/appointments?from=bad-date&page=1");
  assert.equal(r.status, 400);
  r = await call("GET", "/api/admin/lab-orders?status=completed&page=1&limit=5");
  assert.ok(r.json.orders.every((o) => o.status === "completed"));
  step("admin lists: search + status/date filters + pagination OK, bad date rejected");

  r = await call("GET", "/api/admin/queues");
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.queues.pendingAppts) && Array.isArray(r.json.queues.labStale) && Array.isArray(r.json.queues.pharmStale));
  assert.equal(typeof r.json.queues.notifications.failed, "number");
  r = await call("GET", "/api/admin/health");
  assert.equal(r.status, 200);
  assert.ok("notifyProvider" in r.json.health.config && "notifications" in r.json.health);
  step("ops queues + system health endpoints OK");

  r = await call("GET", "/api/admin/notifications?limit=20");
  const queuedN = r.json.notifications.find((n) => n.status !== "sent");
  assert.ok(queuedN, "need a queued/failed notification to resend");
  r = await call("POST", `/api/admin/notifications/${queuedN.id}/resend`, {});
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.notification.status, "queued");
  r = await call("POST", "/api/admin/notifications/999999/resend", {});
  assert.equal(r.status, 404);
  step("notification resend OK (reset to queued), missing id 404");

  r = await call("GET", "/api/admin/audit?q=doctor.update&page=1&limit=10");
  assert.equal(r.status, 200);
  assert.ok(r.json.entries.some((e) => e.action === "doctor.update"), "audit search must find doctor.update");
  assert.ok(typeof r.json.total === "number" && r.json.pages >= 1);
  step("audit log search + pagination OK");

  const labsG2 = (await call("GET", "/api/labs")).json.labs;
  const labG = labsG2[0];
  const dateG = (await pickFreeSlot(doctor.id)).date;
  cookie = "";
  let labOrderG = null;
  for (const s of labG.slots) {
    r = await call("POST", "/api/lab-orders", { labId: labG.id, patientName: "مريض إشراف", phone: "771234567", date: dateG, slot: s, testIndexes: [0] });
    if (r.status === 201) { labOrderG = r.json.order; break; }
  }
  assert.ok(labOrderG, "lab booking for moderation test");
  await login(labG.phone);
  r = await call("PATCH", `/api/lab-orders/${labOrderG.ref}/status`, { status: "confirmed" }); assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/lab-orders/${labOrderG.ref}/status`, { status: "completed" }); assert.equal(r.status, 200, JSON.stringify(r.json));
  cookie = "";
  r = await call("POST", `/api/labs/${labG.id}/reviews`, { patientName: "مريض إشراف", phone: "771234567", rating: 2, comment: "تعليق سيتم إخفاؤه", orderRef: labOrderG.ref });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const revId = r.json.review.id;
  await login(adminPhone);
  r = await call("PATCH", `/api/admin/reviews/lab/${revId}/hide`, { hidden: true });
  assert.equal(r.status, 200); assert.equal(r.json.review.hidden, 1);
  cookie = "";
  r = await call("GET", `/api/labs/${labG.id}/reviews`);
  assert.ok(!r.json.reviews.some((x) => x.id === revId), "hidden lab review must not appear publicly");
  await login(adminPhone);
  r = await call("PATCH", `/api/admin/reviews/lab/${revId}/hide`, { hidden: false });
  assert.equal(r.status, 200);
  cookie = "";
  r = await call("GET", `/api/labs/${labG.id}/reviews`);
  assert.ok(r.json.reviews.some((x) => x.id === revId), "unhidden lab review must reappear");
  step("reviews moderation: hide removes publicly, unhide restores");

  await login(adminPhone);
  r = await call("POST", "/api/admin/blocked-phones", { phone: "779999888", reason: "اختبار حظر" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  cookie = "";
  const slotB = await pickFreeSlot(doctor.id);
  r = await call("POST", "/api/bookings/hold", { doctorId: doctor.id, date: slotB.date, slot: slotB.slot, phone: "779999888" });
  assert.equal(r.status, 403, "blocked phone must not hold slots");
  const labsG = (await call("GET", "/api/labs")).json.labs;
  r = await call("POST", "/api/lab-orders", { labId: labsG[0].id, patientName: "محظور", phone: "779999888", date: slotB.date, slot: labsG[0].slots[0], testIndexes: [0] });
  assert.equal(r.status, 403, "blocked phone must not order labs");
  await login(adminPhone);
  r = await call("DELETE", "/api/admin/blocked-phones/779999888");
  assert.equal(r.status, 200);
  r = await call("POST", "/api/bookings/hold", { doctorId: doctor.id, date: slotB.date, slot: slotB.slot, phone: "779999888" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  step("phone blocklist: hold + lab order blocked (403), unblock restores");

  await login(adminPhone);
  r = await call("POST", "/api/admin/settings", { commissionRate: 2 });
  assert.equal(r.status, 400);
  r = await call("POST", "/api/admin/settings", { commissionRate: 0.5 });
  assert.equal(r.status, 200);
  r = await call("GET", "/api/admin/finance");
  assert.equal(r.json.rate, 0.5, "saved setting must become finance default");
  r = await call("POST", "/api/admin/settings", { commissionRate: 0.05 });
  assert.equal(r.status, 200);
  step("saved commission setting OK (validates range, drives finance default)");

  cookie = "";
  r = await call("GET", "/api/admin/doctors");
  assert.ok([401, 403].includes(r.status), "admin lists must require admin role");
  step("admin endpoints reject unauthenticated access");
}

// 16) Phase H (G3): broadcast announcements, maintenance mode, doctor performance + patient drill-downs
{
  await login(adminPhone);
  r = await call("GET", "/api/admin/broadcast/preview?audience=all");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.count >= 1, "audience must include earlier smoke patients");
  const bcastCount = r.json.count;
  r = await call("POST", "/api/admin/broadcast", { message: "", audience: "all" });
  assert.equal(r.status, 400);
  r = await call("POST", "/api/admin/broadcast", { message: "إعلان اختبار من الإدارة", audience: "all" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.queued, bcastCount);
  r = await call("GET", "/api/admin/broadcasts?limit=5");
  assert.ok(r.json.broadcasts.some((b) => b.message.includes("إعلان اختبار")), "broadcast history must contain the campaign");
  r = await call("GET", "/api/admin/notifications?kind=broadcast&limit=5");
  assert.ok(r.json.notifications.length >= 1 && r.json.notifications.every((n) => n.kind === "broadcast"));
  step("broadcast: preview count, send queues notifications, history + kind filter OK");

  r = await call("GET", "/api/admin/broadcast/preview?audience=all");
  const beforeBlock = r.json.count;
  r = await call("POST", "/api/admin/blocked-phones", { phone: "771234567", reason: "اختبار استثناء البث" });
  assert.equal(r.status, 201);
  r = await call("GET", "/api/admin/broadcast/preview?audience=all");
  assert.equal(r.json.count, beforeBlock - 1, "blocked phone must be excluded from broadcast audience");
  r = await call("DELETE", "/api/admin/blocked-phones/771234567");
  assert.equal(r.status, 200);
  step("broadcast audience excludes blocked phones");

  r = await call("GET", `/api/admin/doctors/${doctor.id}/performance`);
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
  assert.equal(r.json.doctor.id, doctor.id);
  assert.ok(r.json.counts.total >= 2 && r.json.recent.length >= 1);
  assert.equal(typeof r.json.revenue, "number");
  r = await call("GET", "/api/admin/doctors/999999/performance");
  assert.equal(r.status, 404);
  step("doctor performance drill-down OK (counts/revenue/recent), missing doctor 404");

  r = await call("GET", "/api/admin/patients/771234567");
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
  assert.ok(r.json.counts.appointments >= 1 && r.json.counts.labOrders >= 1);
  assert.equal(r.json.blocked, false);
  r = await call("GET", "/api/admin/patients/770000111");
  assert.equal(r.status, 404);
  r = await call("GET", "/api/admin/patients/123");
  assert.equal(r.status, 400);
  step("patient drill-down OK (appointments+labs+pharmacy by phone), unknown 404, invalid 400");

  r = await call("POST", "/api/admin/settings", { maintenance: true, maintenanceMessage: "صيانة مجدولة للاختبار" });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.maintenance, true);
  cookie = "";
  r = await call("GET", "/api/maintenance");
  assert.equal(r.status, 200); assert.equal(r.json.on, true); assert.ok(r.json.message.includes("صيانة مجدولة"));
  const slotM = await pickFreeSlot(doctor.id);
  r = await call("POST", "/api/bookings/hold", { doctorId: doctor.id, date: slotM.date, slot: slotM.slot, phone: "771234567" });
  assert.equal(r.status, 503, JSON.stringify(r.json)); assert.equal(r.json.code, "MAINTENANCE");
  await login(adminPhone);
  r = await call("GET", "/api/admin/health");
  assert.equal(r.status, 200); assert.equal(r.json.health.config.maintenance, true);
  r = await call("POST", "/api/admin/settings", { maintenance: false, maintenanceMessage: "" });
  assert.equal(r.status, 200); assert.equal(r.json.maintenance, false);
  cookie = "";
  r = await call("GET", "/api/maintenance");
  assert.equal(r.json.on, false);
  r = await call("POST", "/api/bookings/hold", { doctorId: doctor.id, date: slotM.date, slot: slotM.slot, phone: "771234567" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  step("maintenance mode: patients frozen (503 MAINTENANCE), admin/auth fine, release restores");

  cookie = "";
  r = await call("POST", "/api/admin/broadcast", { message: "محاولة غير مصرحة", audience: "all" });
  assert.ok([401, 403].includes(r.status));
  r = await call("GET", "/api/admin/patients/771234567");
  assert.ok([401, 403].includes(r.status));
  step("broadcast + patient drill-down reject unauthenticated access");
}

// 17) Phase I: clinic dashboard — scoped agenda, summary/finance, no_show, remind, reschedule, unread, reply, photo, patients, self-schedule
{
  await login(doctor.phone);
  r = await call("GET", "/api/doctor/summary");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok("todayTotal" in r.json.summary && "unreadMessages" in r.json.summary && "revenueToday" in r.json.summary);
  const slotI = await pickFreeSlot(doctor.id);
  cookie = "";
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض عيادة", phone: "771234567", date: slotI.date, slot: slotI.slot });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refI = r.json.appointment.ref;

  await login(doctor.phone);
  r = await call("GET", "/api/doctor/appointments?scope=upcoming&q=771234567");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.total >= 1 && "pages" in r.json && r.json.page === 1);
  r = await call("GET", "/api/doctor/appointments?scope=history&limit=5");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("GET", "/api/doctor/appointments?scope=upcoming&status=no_show");
  assert.equal(r.status, 200);
  r = await call("GET", "/api/doctor/appointments?scope=bogus");
  assert.equal(r.status, 400);
  r = await call("GET", "/api/doctor/finance?range=all");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok("gross" in r.json && "byStatus" in r.json && "paidCount" in r.json);
  r = await call("GET", "/api/doctor/finance?range=bogus");
  assert.equal(r.status, 400);
  r = await call("PATCH", `/api/appointments/${refI}/status`, { status: "completed" });
  assert.equal(r.status, 409);
  r = await call("POST", `/api/doctor/remind/${refI}`, {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/appointments/${refI}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));

  // patient message + unread tracking on the same booking
  cookie = "";
  r = await call("POST", `/api/appointments/${refI}/messages`, { phone: "771234567", body: "سؤال اختبار من المريض" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  await login(doctor.phone);
  const unreadBefore = (await call("GET", "/api/doctor/summary")).json.summary.unreadMessages;
  assert.ok(unreadBefore >= 1, "patient message must raise doctor unread count");
  r = await call("GET", `/api/appointments/${refI}/thread?phone=771234567`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const unreadAfter = (await call("GET", "/api/doctor/summary")).json.summary.unreadMessages;
  assert.equal(unreadAfter, unreadBefore - 1);
  step("clinic: unread tracking OK (increments on patient message, clears on doctor read)");

  // doctor reschedule to another free slot, then no_show
  const avR = await call("GET", `/api/doctors/${doctor.id}/availability?days=14`);
  let target = null;
  for (const d of avR.json.days) { const s = d.slots.find((x) => x.available && !(d.date === slotI.date && x.time === slotI.slot)); if (s) { target = { date: d.date, slot: s.time }; break; } }
  assert.ok(target, "need an alternate slot for reschedule");
  r = await call("PATCH", `/api/appointments/${refI}/reschedule`, { date: target.date, slot: target.slot });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/appointments/${refI}/status`, { status: "no_show" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.appointment.status, "no_show");
  r = await call("POST", `/api/doctor/remind/${refI}`, {});
  assert.equal(r.status, 409);
  step("clinic: summary + scoped lists + finance OK, remind/reschedule/no_show OK");

  // review + doctor reply on an earlier completed booking of the same patient+doctor (no extra booking needed)
  r = await call("GET", "/api/doctor/patients/771234567");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  let ridI = null, revErr = "";
  for (const cand of (r.json.appointments || []).filter((a) => a.status === "completed")) {
    cookie = "";
    const rr = await call("POST", `/api/doctors/${doctor.id}/reviews`, { patientName: "مريض اختبار", phone: "771234567", rating: 5, comment: "تعامل ممتاز", bookingRef: cand.ref });
    if (rr.status === 201) { ridI = rr.json.review.id; break; }
    revErr = JSON.stringify(rr.json);
  }
  assert.ok(ridI, "expected a reviewable completed booking: " + revErr);
  await login(doctor.phone);
  r = await call("PATCH", `/api/doctors/${doctor.id}/reviews/${ridI}/reply`, { reply: "شكراً لثقتكم الغالية" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  cookie = "";
  r = await call("GET", `/api/doctors/${doctor.id}/reviews`);
  assert.ok(r.json.reviews.some((x) => x.doctor_reply), "doctor reply must be public");

  await login(doctor.phone);
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  r = await call("POST", "/api/doctor/photo", { mime: "image/png", dataBase64: PNG });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.photo.startsWith("/photos/doctor-" + doctor.id + "-"));
  const photoPath = r.json.photo;
  cookie = "";
  r = await call("GET", photoPath);
  assert.equal(r.status, 200, "photo must be served");
  await login(doctor.phone);
  r = await call("DELETE", "/api/doctor/photo");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const docNow = (await call("GET", `/api/doctors/${doctor.id}`)).json.doctor;
  r = await call("PATCH", "/api/doctor/profile", { fee: docNow.fee, slots: docNow.slots, workdays: docNow.workdays });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", "/api/doctor/profile", { slots: ["not-a-time"] });
  assert.equal(r.status, 400);
  r = await call("GET", "/api/doctor/patients?q=771234567");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.patients.length >= 1);
  r = await call("GET", "/api/doctor/patients/771234567");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.counts.total >= 2 && r.json.counts.no_show >= 1);
  r = await call("GET", "/api/doctor/patients/799999999");
  assert.equal(r.status, 404);
  r = await call("GET", "/api/doctor/waitlist");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(Array.isArray(r.json.entries));
  step("clinic: review reply + photo + self-schedule + patient file + waitlist OK");
}

// 18) Phase I3: secretary role, per-weekday slots, capacity>1, per-doctor booking window, video-call rooms
{
  await login(doctor.phone);
  r = await call("POST", "/api/doctor/staff", { phone: "770011122", name: "سكرتيرة العيادة" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await call("POST", "/api/doctor/staff", { phone: "770011122", name: "تكرار" });
  assert.equal(r.status, 409);
  r = await call("POST", "/api/doctor/staff", { phone: doctor.phone, name: "رقم الطبيب" });
  assert.equal(r.status, 409);
  r = await call("GET", "/api/doctor/staff");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.staff.some((s) => s.phone === "770011122"));
  const secUser = await login("770011122");
  assert.equal(secUser.role, "secretary");
  assert.equal(secUser.doctorId, doctor.id);
  r = await call("GET", "/api/doctor/summary");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.summary.revenueToday, 0);
  r = await call("GET", "/api/doctor/appointments?scope=upcoming");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("GET", "/api/doctor/finance?range=all");
  assert.equal(r.status, 403);
  r = await call("PATCH", "/api/doctor/profile", { fee: 1 });
  assert.equal(r.status, 403);
  r = await call("GET", "/api/doctor/staff");
  assert.equal(r.status, 403);
  await login(doctor.phone);
  const staffId = (await call("GET", "/api/doctor/staff")).json.staff.find((s) => s.phone === "770011122").id;
  r = await call("DELETE", `/api/doctor/staff/${staffId}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  step("secretary: doctor-managed staff CRUD, ops access without finance/settings, removal demotes");

  // per-weekday slots: override one weekday, availability reflects, restore
  const avW1 = (await call("GET", `/api/doctors/${doctor.id}/availability?days=14`)).json.days;
  const wDay = avW1[1];
  assert.ok(wDay && wDay.slots.length >= 1);
  r = await call("PATCH", "/api/doctor/profile", { weekdaySlots: { [String(wDay.weekday)]: ["08:30 ص"] } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const avW2 = (await call("GET", `/api/doctors/${doctor.id}/availability?days=14`)).json.days;
  const wDay2 = avW2.find((d) => d.date === wDay.date);
  assert.ok(wDay2);
  assert.deepEqual(wDay2.slots.map((s) => s.time), ["08:30 ص"]);
  r = await call("PATCH", "/api/doctor/profile", { weekdaySlots: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));

  // per-doctor booking window: clamp availability, far booking rejected, restore
  r = await call("PATCH", "/api/doctor/profile", { bookingWindowDays: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const avW3 = (await call("GET", `/api/doctors/${doctor.id}/availability?days=14`)).json.days;
  assert.ok(avW3.length <= 2, "window=2 must clamp availability days");
  cookie = "";
  const farDate = new Date(Date.now() + 12 * 864e5).toISOString().slice(0, 10);
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "بعيد المدى", phone: "771234567", date: farDate, slot: "09:00 ص" });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  await login(doctor.phone);
  r = await call("PATCH", "/api/doctor/profile", { bookingWindowDays: 14 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  step("per-weekday slots + per-doctor booking window OK (override, clamp, far-date rejection, restore)");

  // capacity>1 + video rooms on a video-capable doctor
  const allDocs = (await call("GET", "/api/doctors?limit=100")).json.doctors;
  const vdoc = allDocs.find((d) => (d.teleconsult || []).includes("video"));
  assert.ok(vdoc, "need a video-capable doctor in seed");
  await login(vdoc.phone);
  r = await call("PATCH", "/api/doctor/profile", { capacityPerSlot: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const vDays = (await call("GET", `/api/doctors/${vdoc.id}/availability?days=14`)).json.days;
  let vSlot = null;
  for (const d of vDays.slice(2)) { const s = d.slots.find((x) => x.available); if (s) { vSlot = { date: d.date, slot: s.time }; break; } }
  assert.ok(vSlot);
  cookie = "";
  r = await call("POST", "/api/bookings", { doctorId: vdoc.id, patientName: "مريض فيديو أ", phone: "771234567", date: vSlot.date, slot: vSlot.slot, consultationType: "video" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refA = r.json.appointment.ref;
  r = await call("POST", "/api/bookings", { doctorId: vdoc.id, patientName: "مريض فيديو ب", phone: "779999999", date: vSlot.date, slot: vSlot.slot, consultationType: "video" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await call("POST", "/api/bookings", { doctorId: vdoc.id, patientName: "مريض ثالث", phone: "771234567", date: vSlot.date, slot: vSlot.slot, consultationType: "video" });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  r = await call("GET", `/api/appointments/${refA}/call-link?phone=771234567`);
  assert.equal(r.status, 409);
  await login(vdoc.phone);
  r = await call("PATCH", `/api/appointments/${refA}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  cookie = "";
  r = await call("GET", `/api/appointments/${refA}/call-link?phone=771234567`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.url.startsWith(`/call/${refA}?k=`));
  const callUrl = r.json.url;
  r = await call("GET", `/api/appointments/${refA}/call-link?phone=799999999`);
  assert.equal(r.status, 403);
  r = await call("GET", callUrl);
  assert.equal(r.status, 403, "patient room must stay closed before appointment day");
  r = await call("GET", callUrl + "x");
  assert.equal(r.status, 404);
  await login(vdoc.phone);
  const pageRes = await fetch(BASE + callUrl, { headers: { Cookie: cookie } });
  assert.equal(pageRes.status, 200);
  const pageText = await pageRes.text();
  assert.ok(pageText.includes("meet.jit.si"), "doctor must reach the video room page");
  r = await call("PATCH", "/api/doctor/profile", { capacityPerSlot: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  step("capacity>1 (2 booked, 3rd rejected) + video room link/page gating OK");
}

// 19) Phase J1: lab capacity per slot, home-collection address, availability, closed days/holidays, dashboard lists/summary/remind/no_show
{
  await login("770000000");
  r = await call("POST", "/api/admin/labs", { name: "مختبر مرحلة J1", area: "التواهي", phone: "770200055", hours: "8ص – 8م", homeCollection: true, tests: [{ name: "فحص شامل", price: 8000, fasting: true }, { name: "صورة دم كاملة", price: 4000, fasting: false }] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const labJ = r.json.lab;
  await login(labJ.phone);
  const capOrig = labJ.capacity_per_slot;
  r = await call("PATCH", "/api/lab/profile", { capacityPerSlot: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const avJ = (await call("GET", `/api/labs/${labJ.id}/availability?days=14`)).json.days;
  let slotJ = null;
  for (const d of avJ.slice(1)) { const s = d.slots.find((x) => x.available); if (s) { slotJ = { date: d.date, slot: s.time, weekday: d.weekday }; break; } }
  assert.ok(slotJ);
  const dayJ = avJ.find((d) => d.date === slotJ.date);
  const s2 = dayJ.slots.find((x) => x.available && x.time !== slotJ.slot);
  assert.ok(s2, "need a second slot on the same day");
  const slotJ2 = { date: slotJ.date, slot: s2.time };
  cookie = "";
  r = await call("POST", "/api/lab-orders", { labId: labJ.id, patientName: "مريض سعة أ", phone: "771234567", date: slotJ.date, slot: slotJ.slot, testIndexes: [0] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refJ = r.json.order.ref;
  r = await call("POST", "/api/lab-orders", { labId: labJ.id, patientName: "مريض سعة ب", phone: "779999999", date: slotJ.date, slot: slotJ.slot, testIndexes: [0] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await call("POST", "/api/lab-orders", { labId: labJ.id, patientName: "مريض سعة ج", phone: "771234567", date: slotJ.date, slot: slotJ.slot, testIndexes: [0] });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  step("lab capacity: 2 orders in same slot OK, third rejected");

  r = await call("POST", "/api/lab-orders", { labId: labJ.id, patientName: "مريض منزلي", phone: "771234567", date: slotJ2.date, slot: slotJ2.slot, testIndexes: [0], homeCollection: true });
  assert.equal(r.status, 400, "home collection without address must be rejected");
  r = await call("POST", "/api/lab-orders", { labId: labJ.id, patientName: "مريض منزلي", phone: "771234567", date: slotJ2.date, slot: slotJ2.slot, testIndexes: [0], homeCollection: true, address: "المنصورة — حي السكني، جوار المدرسة، منزل 12" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.ok(r.json.order.address && r.json.order.address.includes("المنصورة"));
  step("lab home collection: address required and stored");

  await login(labJ.phone);
  r = await call("GET", "/api/lab/summary");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok("awaitingResults" in r.json.summary && "todayHome" in r.json.summary);
  r = await call("GET", "/api/lab/orders?scope=upcoming&q=771234567");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.total >= 2 && "pages" in r.json);
  r = await call("GET", "/api/lab/orders?scope=bogus");
  assert.equal(r.status, 400);
  r = await call("POST", `/api/lab/remind/${refJ}`, {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/lab-orders/${refJ}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/lab-orders/${refJ}/status`, { status: "no_show" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.order.status, "no_show");
  r = await call("POST", `/api/lab/remind/${refJ}`, {});
  assert.equal(r.status, 409);
  step("lab dashboard: summary + scoped lists + remind + no_show OK");

  r = await call("PATCH", "/api/lab/profile", { closedDays: [slotJ.weekday] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const avJ2 = (await call("GET", `/api/labs/${labJ.id}/availability?days=14`)).json.days;
  assert.ok(avJ2.every((d) => d.date !== slotJ.date));
  cookie = "";
  r = await call("POST", "/api/lab-orders", { labId: labJ.id, patientName: "يوم مغلق", phone: "771234567", date: slotJ.date, slot: slotJ.slot, testIndexes: [0] });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  await login(labJ.phone);
  r = await call("PATCH", "/api/lab/profile", { closedDays: [] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", "/api/lab/holidays", { date: slotJ.date, action: "add" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const avJ3 = (await call("GET", `/api/labs/${labJ.id}/availability?days=14`)).json.days;
  assert.ok(avJ3.every((d) => d.date !== slotJ.date));
  r = await call("PATCH", "/api/lab/holidays", { date: slotJ.date, action: "remove" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", "/api/lab/profile", { capacityPerSlot: capOrig });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  step("lab schedule: closed weekdays + holidays hide days and reject bookings");
}

// 20) Phase J2: lab result gating (ready only after upload), cash collection, finance, patient file
{
  await login("770000000");
  r = await call("POST", "/api/admin/labs", { name: "مختبر مرحلة J2", area: "التواهي", phone: "770200057", hours: "8ص – 8م", homeCollection: false, tests: [{ name: "فحص مالية", price: 7000, fasting: false }] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const labK = r.json.lab;
  // NB: lab ops below run as admin (cached session, no new OTP) — the routes
  // accept admin; lab-role paths are covered in §E/§19 and the J2 probe.
  const avK = (await call("GET", `/api/labs/${labK.id}/availability?days=14`)).json.days;
  let slotKA = null, slotKB = null;
  for (const d of avK.slice(1)) { const free = d.slots.filter((s) => s.available); if (free.length >= 2) { slotKA = { date: d.date, slot: free[0].time }; slotKB = { date: d.date, slot: free[1].time }; break; } }
  assert.ok(slotKA && slotKB);
  cookie = "";
  r = await call("POST", "/api/lab-orders", { labId: labK.id, patientName: "مريض مالية", phone: "771234567", date: slotKA.date, slot: slotKA.slot, testIndexes: [0] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refK1 = r.json.order.ref;
  r = await call("PATCH", `/api/lab-orders/${refK1}/pay`, { paid: true });
  assert.equal(r.status, 403, "patient must not mark own lab order paid");
  await login("770000000");
  r = await call("PATCH", `/api/lab-orders/${refK1}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/lab-orders/${refK1}/status`, { status: "completed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.notEqual(r.json.order.sample_status, "ready", "completion alone must not mark sample ready");
  const pdfK = Buffer.from("%PDF-1.4\n% lab result J2 smoke\n").toString("base64");
  r = await call("POST", `/api/lab-orders/${refK1}/results`, { fileName: "نتيجة-J2.pdf", mime: "application/pdf", dataBase64: pdfK, note: "طبيعية" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  r = await call("GET", `/api/lab/orders?scope=upcoming&q=771234567&labId=${labK.id}`);
  const oK1 = r.json.orders.find((o) => o.ref === refK1);
  assert.ok(oK1 && oK1.sample_status === "ready", "result upload must mark sample ready");
  step("lab result: sample ready only after report upload, not at completion");

  r = await call("PATCH", `/api/lab-orders/${refK1}/pay`, { paid: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.order.paid_at, "paid_at must be set after collection");
  cookie = "";
  r = await call("POST", "/api/lab-orders", { labId: labK.id, patientName: "مريض مالية", phone: "771234567", date: slotKB.date, slot: slotKB.slot, testIndexes: [0] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refK2 = r.json.order.ref;
  await login("770000000");
  r = await call("PATCH", `/api/lab-orders/${refK2}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/lab-orders/${refK2}/status`, { status: "completed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("GET", `/api/lab/finance?from=${slotKA.date}&to=${slotKA.date}&labId=${labK.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.finance.billed, 14000);
  assert.equal(r.json.finance.collected, 7000);
  assert.equal(r.json.finance.outstanding, 7000);
  assert.equal(r.json.finance.completedCount, 2);
  step("lab finance: billed/collected/outstanding correct, collection gated to lab");
  r = await call("GET", `/api/lab/patient?phone=771234567&labId=${labK.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.patient.totals.orders, 2);
  assert.equal(r.json.patient.totals.collected, 7000);
  assert.equal(r.json.patient.totals.outstanding, 7000);
  r = await call("GET", `/api/lab/summary?labId=${labK.id}`);
  assert.equal(r.json.summary.unpaid, 1);
  assert.equal(r.json.summary.unpaidAmount, 7000);
  step("lab patient file + summary unpaid OK");
}

// 21) Phase J3: cross-lab test search, lab receptionist (staff ops without finance/settings), fasting reminder
{
  r = await call("GET", "/api/lab-tests?q=" + encodeURIComponent("سكر صائم"));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.results.length >= 2, "fasting sugar offered by several labs");
  const px = r.json.results.map((x) => x.price);
  assert.ok(px.every((v, i) => i === 0 || v >= px[i - 1]), "results sorted by price asc");
  assert.equal(r.json.results[0].fasting, true);
  r = await call("GET", "/api/lab-tests?q=" + encodeURIComponent("فحص غير موجود أبداً"));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.results.length, 0);
  r = await call("GET", "/api/lab-tests?q=x");
  assert.equal(r.status, 400);
  step("cross-lab test search: price-sorted results, fasting flag, short query rejected");

  const ownerJ3 = await login("770200055"); // §19 lab owner (cached session)
  assert.equal(ownerJ3.role, "lab");
  r = await call("POST", "/api/lab/staff", { phone: "771234567", name: "موظف استقبال J3" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const staffIdJ3 = r.json.staff.id;
  r = await call("POST", "/api/lab/staff", { phone: "771234567", name: "موظف مكرر" });
  assert.equal(r.status, 409, "duplicate staff phone must be rejected");
  step("lab staff: owner adds receptionist, duplicates blocked");

  await login("771234567"); // cached session; server resolves lab staff per-request
  r = await call("GET", "/api/me");
  assert.equal(r.json.user.labStaff, true, "staff resolves as lab receptionist");
  r = await call("GET", "/api/lab/orders?scope=today");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("GET", `/api/lab/finance?labId=${ownerJ3.labId}`);
  assert.equal(r.status, 403, "staff must not access finance");
  r = await call("PATCH", "/api/lab/profile", { hours: "9ص – 9م" });
  assert.equal(r.status, 403, "staff must not edit lab profile");
  r = await call("POST", "/api/lab/staff", { phone: "779999999", name: "موظف ثانٍ" });
  assert.equal(r.status, 403, "staff must not manage staff");
  r = await call("GET", "/api/lab/summary");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.summary.unpaidAmount, 0, "staff summary money fields zeroed");
  step("lab receptionist: ops access works, finance/settings/staff-management blocked");

  const avL = (await call("GET", `/api/labs/${ownerJ3.labId}/availability?days=14`)).json.days;
  let slotL = null;
  for (const d of avL.slice(1)) { const s = d.slots.find((x) => x.available); if (s) { slotL = { date: d.date, slot: s.time }; break; } }
  assert.ok(slotL);
  cookie = "";
  r = await call("POST", "/api/lab-orders", { labId: ownerJ3.labId, patientName: "مريض صيام J3", phone: "771234567", date: slotL.date, slot: slotL.slot, testIndexes: [0] });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refL = r.json.order.ref;
  await login("771234567"); // staff
  r = await call("PATCH", `/api/lab-orders/${refL}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("POST", `/api/lab/remind/${refL}`, {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await login("770000000");
  r = await call("GET", `/api/admin/notifications?ref=${refL}&kind=lab-reminder`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.notifications.some((n) => (n.message || "").includes("صيام مطلوب")), "reminder WhatsApp must include fasting instruction");
  step("fasting instruction included in lab reminder WhatsApp");

  await login("770200055");
  r = await call("DELETE", `/api/lab/staff/${staffIdJ3}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await login("771234567");
  r = await call("GET", "/api/lab/orders?scope=today");
  assert.equal(r.status, 403, "removed receptionist loses lab access immediately");
  step("lab receptionist removal demotes access immediately");
}

// 22) Phase K: pharmacy daily ops — scoped lists, transition guard, cash collection, finance, patient file, low stock
{
  await login("770000000");
  r = await call("POST", "/api/admin/pharmacies", { name: "صيدلية مرحلة K", area: "المعلا", phone: "770300055", hours: "8ص – 11م", delivery: true, deliveryFee: 1000 });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const pharmK = r.json.pharmacy;
  r = await call("POST", "/api/pharmacy/medicines", { pharmacyId: pharmK.id, name: "بنادول اختبار K", price: 2000, stock: 3, lowStockThreshold: 5 });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.medicine.lowStock, true);
  cookie = "";
  r = await call("POST", "/api/pharmacy-orders", { pharmacyId: pharmK.id, patientName: "مريض صيدلية K", phone: "771234567", meds: "بنادول علبة", method: "delivery", address: "المعلا — شارع حافون عمارة 3" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refP1 = r.json.order.ref;
  r = await call("PATCH", `/api/pharmacy-orders/${refP1}/pay`, { paid: true });
  assert.equal(r.status, 403, "patient must not mark own pharmacy order paid");
  await login("770000000");
  r = await call("GET", `/api/pharmacy/orders?scope=today&pharmacyId=${pharmK.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.orders.some((o) => o.ref === refP1));
  r = await call("GET", `/api/pharmacy/orders?scope=bogus&pharmacyId=${pharmK.id}`);
  assert.equal(r.status, 400);
  r = await call("PATCH", `/api/pharmacy-orders/${refP1}/status`, { status: "confirmed", quotePrice: 5000 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/pharmacy-orders/${refP1}/status`, { status: "delivered" });
  assert.equal(r.status, 409, "confirmed -> delivered must be rejected (preparing first)");
  r = await call("PATCH", `/api/pharmacy-orders/${refP1}/status`, { status: "preparing" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/pharmacy-orders/${refP1}/status`, { status: "delivered" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("GET", `/api/pharmacy/summary?pharmacyId=${pharmK.id}`);
  assert.equal(r.json.summary.lowStock, 1);
  assert.equal(r.json.summary.unpaidDelivered, 1);
  assert.equal(r.json.summary.unpaidAmount, 5000);
  step("pharmacy ops: scoped lists, transition guard, low-stock + unpaid summary");
  r = await call("PATCH", `/api/pharmacy-orders/${refP1}/pay`, { paid: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.order.paid_at);
  const todayK = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Aden", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  r = await call("GET", `/api/pharmacy/finance?from=${todayK}&to=${todayK}&pharmacyId=${pharmK.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.finance.billed, 5000);
  assert.equal(r.json.finance.collected, 5000);
  assert.equal(r.json.finance.outstanding, 0);
  step("pharmacy collection + finance totals OK");
  cookie = "";
  r = await call("POST", "/api/pharmacy-orders", { pharmacyId: pharmK.id, patientName: "مريض صيدلية K", phone: "771234567", meds: "فيتامين سي", method: "pickup" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const refP2 = r.json.order.ref;
  await login("770000000");
  r = await call("POST", `/api/pharmacy/remind/${refP2}`, {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("GET", `/api/admin/notifications?ref=${refP2}&kind=pharmacy-reminder`);
  assert.ok((r.json.notifications || []).some((n) => (n.message || "").includes(refP2)), "manual pharmacy reminder WhatsApp queued");
  r = await call("GET", `/api/pharmacy/patient?phone=771234567&pharmacyId=${pharmK.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.patient.totals.orders, 2);
  assert.equal(r.json.patient.totals.collected, 5000);
  step("pharmacy reminder + patient file OK");
}

// 23) Phase K3: pharmacy receptionist — ops access without finance/inventory/settings; immediate demotion
{
  const pharmListK3 = (await call("GET", "/api/pharmacies?limit=100")).json.pharmacies;
  const pharmK3 = pharmListK3.find((x) => x.phone === "770300055");
  assert.ok(pharmK3, "§22 pharmacy must be listed");
  await login("770000000");
  r = await call("POST", "/api/pharmacy/staff", { pharmacyId: pharmK3.id, phone: "771234567", name: "موظف استقبال K3" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const staffIdK3 = r.json.staff.id;
  r = await call("POST", "/api/pharmacy/staff", { pharmacyId: pharmK3.id, phone: "771234567", name: "موظف مكرر" });
  assert.equal(r.status, 409, "duplicate pharmacy staff phone must be rejected");
  step("pharmacy staff: added, duplicates blocked");

  await login("771234567"); // cached session; server resolves pharmacy staff per-request
  r = await call("GET", "/api/me");
  assert.equal(r.json.user.pharmacyStaff, true, "staff resolves as pharmacy receptionist");
  assert.equal(r.json.user.role, "pharmacy");
  r = await call("GET", "/api/pharmacy/orders?scope=today");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("GET", `/api/pharmacy/finance?pharmacyId=${pharmK3.id}`);
  assert.equal(r.status, 403, "staff must not access finance");
  r = await call("PATCH", "/api/pharmacy/profile", { hours: "9ص – 9م" });
  assert.equal(r.status, 403, "staff must not edit pharmacy profile");
  r = await call("POST", "/api/pharmacy/medicines", { name: "دواء ممنوع", price: 100, stock: 1 });
  assert.equal(r.status, 403, "staff must not write medicines/inventory");
  r = await call("POST", "/api/pharmacy/staff", { phone: "779999999", name: "موظف ثانٍ" });
  assert.equal(r.status, 403, "staff must not manage staff");
  r = await call("GET", "/api/pharmacy/summary");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.summary.unpaidAmount, 0, "staff summary money fields zeroed");
  step("pharmacy receptionist: ops access works, finance/inventory/settings/staff-management blocked");

  await login("770000000");
  r = await call("DELETE", `/api/pharmacy/staff/${staffIdK3}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await login("771234567");
  r = await call("GET", "/api/pharmacy/orders?scope=today");
  assert.equal(r.status, 403, "removed receptionist loses pharmacy access immediately");
  step("pharmacy receptionist removal demotes access immediately");

  // ---- §24 Phase L1: patient UI (mobile nav, next-appt card, Arabic dates, quick review, photo) ----
  const homeRes = await fetch(BASE + "/");
  const homeText = await homeRes.text();
  assert.equal(homeRes.status, 200);
  for (const marker of ['id="mobileNav"', 'id="nextApptWrap"', "mobileNavGo", "arDateTime", "refreshNextAppt", "openApptReview", "موعدك القادم"]) {
    assert.ok(homeText.includes(marker), "homepage missing L1 marker: " + marker);
  }
  step("L1 homepage markers: mobile nav + next-appt card + Arabic dates + quick review");

  const ssrRes = await fetch(BASE + "/doctor/" + doctor.id);
  assert.equal(ssrRes.status, 200, "SSR doctor page must render");
  step("SSR doctor page renders (photo slot included)");

  cookie = "";
  const l1Slot = await pickFreeSlot(doctor.id);
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض L1", phone: "771234567", date: l1Slot.date, slot: l1Slot.slot });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const l1Ref = r.json.appointment.ref;
  await login("771234567");
  r = await call("GET", "/api/me/appointments");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.appointments.some((a) => a.ref === l1Ref), "next-appt card source must include the booking");
  await login(doctor.phone);
  r = await call("PATCH", `/api/appointments/${l1Ref}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await call("PATCH", `/api/appointments/${l1Ref}/status`, { status: "completed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await login("771234567");
  r = await call("POST", `/api/doctors/${doctor.id}/reviews`, { patientName: "مريض L1", phone: "771234567", rating: 5, comment: "تجربة L1 ممتازة", bookingRef: l1Ref });
  assert.equal(r.status, 201, "quick review on completed appointment must succeed: " + JSON.stringify(r.json));
  step("L1 quick review: booking → confirmed → completed → verified review (201)");

  // ---- §25 Phase L2: day chips/fullness, hold countdown, summary, insurance payable, timelines, offline/install ----
  const homeRes2 = await fetch(BASE + "/");
  const homeText2 = await homeRes2.text();
  assert.equal(homeRes2.status, 200);
  for (const marker of ['id="dayChips"', 'id="bookSummary"', "updateBookingSummary", "startHoldTimer", "labTimeline", "pharmTimeline", "beforeinstallprompt", "لا يوجد اتصال بالإنترنت", "insuranceCoverage", "pickLabDay", 'id="netBanner"', 'id="installBar"', 'id="labDayChips"']) {
    assert.ok(homeText2.includes(marker), "homepage missing L2 marker: " + marker);
  }
  step("L2 homepage markers: day chips + summary + hold countdown + timelines + offline/install + insurance");

  const avL2 = (await call("GET", `/api/doctors/${doctor.id}/availability?days=14`)).json.days;
  assert.ok(avL2.length && avL2.every((d) => Number.isInteger(d.free) && Number.isInteger(d.total) && d.free >= 0 && d.free <= d.total), "availability must include free/total per day");
  step("L2 availability: per-day free/total counts present");

  // Insurance: prefer the §1 doctor (cached session); otherwise first doctor accepting خاص
  let insDoc = (await call("GET", `/api/doctors/${doctor.id}`)).json.doctor;
  if (!(insDoc.insurance || []).includes("خاص")) {
    const all = (await call("GET", "/api/doctors?insurance=" + encodeURIComponent("خاص") + "&limit=100")).json.doctors || [];
    const found = all.find((d) => (d.insurance || []).includes("خاص"));
    assert.ok(found, "need a doctor accepting private insurance");
    insDoc = (await call("GET", `/api/doctors/${found.id}`)).json.doctor;
  }

  cookie = "";
  const s1 = await pickFreeSlot(insDoc.id);
  r = await call("POST", "/api/bookings", { doctorId: insDoc.id, patientName: "مريض تأمين L2", phone: "771234567", date: s1.date, slot: s1.slot, insuranceType: "خاص" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.appointment.insurance_type, "خاص");
  assert.equal(r.json.appointment.insuranceType, "خاص");
  assert.equal(r.json.appointment.price, r.json.appointment.full_price, "no coverage configured -> payable equals full price");
  step("L2 insurance booking: type stored, payable = full price without coverage");

  if (!(insDoc.insurance || []).includes("حكومي")) {
    const s2 = await pickFreeSlot(insDoc.id);
    r = await call("POST", "/api/bookings", { doctorId: insDoc.id, patientName: "مريض تأمين L2", phone: "771234567", date: s2.date, slot: s2.slot, insuranceType: "حكومي" });
    assert.equal(r.status, 400, "unaccepted insurance type must be rejected: " + JSON.stringify(r.json));
    step("L2 insurance: unaccepted type rejected (400)");
  }

  await login("770000000");
  r = await call("PATCH", `/api/admin/doctors/${insDoc.id}`, { insuranceCoverage: { "خاص": 50 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.doctor.insurance_coverage["خاص"], 50);
  r = await call("PATCH", `/api/admin/doctors/${insDoc.id}`, { insuranceCoverage: { "خاص": 150 } });
  assert.equal(r.status, 400, "coverage >100 must be rejected");
  step("L2 insurance coverage: admin set 50% OK, 150% rejected");

  cookie = "";
  const s3 = await pickFreeSlot(insDoc.id);
  r = await call("POST", "/api/bookings", { doctorId: insDoc.id, patientName: "مريض تأمين L2", phone: "771234567", date: s3.date, slot: s3.slot, insuranceType: "خاص" });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.appointment.price, Math.round(r.json.appointment.full_price / 2), "payable must be halved by 50% coverage");
  step("L2 insurance payable: 50% coverage halves the payable price");

  // Doctor self-edit persistence (regression guard: services/insurance/coverage were dropped by updateDoctorProfile)
  await login(doctor.phone);
  r = await call("PATCH", "/api/doctor/profile", { insurance: ["خاص"], insuranceCoverage: { "خاص": 40 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.doctor.insurance, ["خاص"], "doctor self-edit insurance list must persist");
  assert.equal(r.json.doctor.insurance_coverage["خاص"], 40, "doctor self-edit coverage must persist");
  step("L2 doctor self-edit: insurance + coverage persist");

  // ---- §26 Phase L3: pagination, skeletons, unified search, share/rebook UI, in-app notifications ----
  const homeRes3 = await fetch(BASE + "/");
  const homeText3 = await homeRes3.text();
  assert.equal(homeRes3.status, 200);
  for (const marker of ['id="loadMoreBtn"', "loadMoreDoctors", "skeletonCards", "skel-card", "openUnifiedSearch", "runUnifiedSearch", "shareAppt", "reorderLab", "reorderPharm", "tabibi-notif-seen", "إشعاراتي", "بحث شامل", "شارك الحجز", "احجز مجدداً"]) {
    assert.ok(homeText3.includes(marker), "homepage missing L3 marker: " + marker);
  }
  step("L3 homepage markers: pagination + skeletons + unified search + share/rebook + notifications");

  // Doctors pagination API (limit/offset + total)
  const pg1 = await call("GET", "/api/doctors?limit=5&offset=0");
  assert.equal(pg1.status, 200, JSON.stringify(pg1.json));
  assert.equal(pg1.json.doctors.length, 5);
  assert.ok(pg1.json.total >= 5, "total must be reported");
  const pg2 = await call("GET", "/api/doctors?limit=5&offset=5");
  assert.equal(pg2.status, 200);
  assert.ok(pg2.json.doctors.length >= 1 && pg2.json.doctors[0].id !== pg1.json.doctors[0].id, "second page must differ");
  step("L3 doctors pagination: page1/page2 distinct, total reported");

  // Unified search backends
  const um = await call("GET", "/api/medicines?q=" + encodeURIComponent("باراسيتامول"));
  assert.equal(um.status, 200); assert.ok(Array.isArray(um.json.medicines));
  const ut = await call("GET", "/api/lab-tests?q=" + encodeURIComponent("سكر"));
  assert.equal(ut.status, 200); assert.ok(Array.isArray(ut.json.results));
  step("L3 unified search backends: medicines + lab-tests respond");

  // In-app notifications: booking + confirmation create patient-visible rows
  cookie = "";
  r = await call("GET", "/api/me/notifications");
  assert.equal(r.status, 401, "notifications require login");
  const nSlot = await pickFreeSlot(doctor.id);
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض إشعارات L3", phone: "771234567", date: nSlot.date, slot: nSlot.slot });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const nRef = r.json.appointment.ref;
  await login(doctor.phone);
  r = await call("PATCH", `/api/appointments/${nRef}/status`, { status: "confirmed" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await login("771234567");
  r = await call("GET", "/api/me/notifications?limit=20");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const mine = (r.json.notifications || []).filter((n) => n.ref === nRef);
  assert.ok(mine.length >= 1, "patient notifications must include the booking ref");
  assert.ok(mine.some((n) => String(n.message).includes(nRef)), "notification message must mention the ref");
  assert.ok(mine.every((n) => n.created_at && n.message), "notifications carry message + timestamp");
  step("L3 notifications: created+confirmed rows visible to the patient, login required");

  // ---- §27 WhatsApp-only notifications (SMS removed app-wide) ----
  const homeRes4 = await fetch(BASE + "/");
  const homeText4 = await homeRes4.text();
  assert.equal(homeRes4.status, 200);
  assert.ok(!homeText4.includes("SMS"), "homepage must not mention SMS anywhere");
  assert.ok(homeText4.includes("عبر واتساب إلى جوالك"), "OTP copy must say WhatsApp");
  step("WhatsApp-only: no SMS mention in patient UI, OTP copy via WhatsApp");

  cookie = "";
  const wSlot = await pickFreeSlot(doctor.id);
  r = await call("POST", "/api/bookings", { doctorId: doctor.id, patientName: "مريض واتساب", phone: "771234567", date: wSlot.date, slot: wSlot.slot });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const wRef = r.json.appointment.ref;
  await login("771234567");
  r = await call("GET", "/api/me/notifications?limit=50");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const wMine = r.json.notifications || [];
  assert.ok(wMine.length >= 2, "patient must have notifications (incl. OTP + booking)");
  assert.ok(wMine.every((n) => n.channel === "whatsapp"), "every patient notification must be whatsapp, got: " + [...new Set(wMine.map((n) => n.channel))].join(","));
  assert.ok(wMine.some((n) => n.ref === wRef), "booking notification present");
  step("WhatsApp-only: patient notifications are all whatsapp");

  await login("770000000");
  const admNotifs = (await call("GET", "/api/admin/notifications?limit=200")).json.notifications || [];
  assert.ok(admNotifs.length >= 10, "admin notification log must be populated");
  assert.ok(admNotifs.every((n) => n.channel === "whatsapp"), "no sms channel anywhere in the notification log");
  assert.ok(admNotifs.some((n) => String(n.message || "").includes("رمزك في طبيبي عدن") && n.channel === "whatsapp"), "OTP notifications are WhatsApp");
  step("WhatsApp-only: entire notification log is whatsapp (incl. OTP), zero sms rows");
  r = await call("GET", "/api/admin/health");
  assert.equal(r.status, 200);
  assert.ok("notifyProvider" in r.json.health.config && !("smsProvider" in r.json.health.config), "health config must expose notifyProvider only");
  step("WhatsApp-only: admin health exposes notifyProvider only");

  // ---- §28 UI polish: single-row header + hamburger, emergency dot, search icons, delayed install bar ----
  const homeRes5 = await fetch(BASE + "/");
  const homeText5 = await homeRes5.text();
  assert.equal(homeRes5.status, 200);
  for (const marker of ['id="burgerBtn"', "toggleNavMenu", 'id="navLinks"', 'class="field-ico"', 'class="field-arrow"', 'placeholder="ابحث عن طبيب أو عيادة..."', "appearance:none", ".emergency .wrap{display:flex;gap:8px;align-items:flex-start", "deferredInstall && !installDismissed()", 'id="authBtn"', 'id="mineBtn"', 'id="favToggle"', 'id="q"', 'id="areaSelect"', 'id="dashBtn"']) {
    assert.ok(homeText5.includes(marker), "homepage missing UI-polish marker: " + marker);
  }
  assert.ok(!homeText5.includes('placeholder="🔍'), "search emoji placeholder must be gone");
  assert.equal((homeText5.match(/id="authBtn"/g) || []).length, 1, "authBtn must exist exactly once");
  assert.equal((homeText5.match(/id="mineBtn"/g) || []).length, 1, "mineBtn must exist exactly once");
  step("UI polish: hamburger header, emergency dot inline, SVG search icons, appearance-none select, delayed compact install bar");

  // ---- §29 Freshness: SW v15 network-first HTML bypass + no-store index ----
  const swRes = await fetch(BASE + "/sw.js");
  assert.equal(swRes.status, 200);
  const swText = await swRes.text();
  assert.ok(swText.includes('const CACHE = "tabibi-v17"'), "SW must be v15");
  assert.ok(swText.includes('cache: "no-cache"'), "SW must bypass HTTP cache for HTML");
  const idxRes = await fetch(BASE + "/");
  assert.equal(idxRes.status, 200);
  const cc = idxRes.headers.get("cache-control") || "";
  assert.ok(cc.includes("no-store"), "index must be no-store, got: " + cc);
  const idxText = await idxRes.text();
  assert.ok(idxText.includes("@media(max-width:1024px)"), "1024px hamburger media query must be served");
  assert.ok(idxText.includes('id="burgerBtn"'), "burger button must be served");
  step("Freshness: SW v17 + HTML cache-bypass + no-store index + 1024px media query served");

  // ---- §30 Audit fixes: call-secret fail-closed guard (marker), timeline scroll, unified-search SVG ----
  const homeRes6 = await fetch(BASE + "/");
  const homeText6 = await homeRes6.text();
  assert.equal(homeRes6.status, 200);
  assert.ok(homeText6.includes(".tl{display:flex;align-items:flex-start;margin:10px 2px 2px;overflow-x:auto"), "timeline must scroll horizontally on narrow screens");
  assert.ok(homeText6.includes('class="u-search-ico"'), "unified search must use SVG icon");
  assert.ok(!homeText6.includes("🔎 بحث شامل"), "search emoji must be replaced by SVG");
  const callBad = await fetch(BASE + "/call/ADN-00000000?k=x");
  assert.equal(callBad.status, 404, "invalid call ref still 404 (guard must not break normal flow)");
  step("Audit fixes: timeline overflow contained, unified-search SVG, call route intact");

  // ---- §31 P1/P2: security headers, OTP HMAC, secret separation+call limit, SVG header icons, offline page, toggles ----
  const swRes2 = await fetch(BASE + "/sw.js");
  const swText2 = await swRes2.text();
  assert.ok(swText2.includes('const CACHE = "tabibi-v17"'), "SW must be v17");
  assert.ok(swText2.includes("أنت غير متصل بالإنترنت"), "SW must carry the Arabic offline page");
  const hdrRes = await fetch(BASE + "/");
  const csp = hdrRes.headers.get("content-security-policy") || "";
  assert.ok(csp.includes("default-src 'self'"), "CSP must be present");
  assert.ok((hdrRes.headers.get("x-content-type-options") || "").includes("nosniff"), "nosniff must be present");
  assert.ok(!/^DENY$/i.test(hdrRes.headers.get("x-frame-options") || ""), "dev preview must stay frameable (DENY is prod-only)");
  const homeRes7 = await fetch(BASE + "/");
  const homeText7 = await homeRes7.text();
  assert.ok(homeText7.includes('class="btn-ico"'), "header SVG icons present");
  assert.ok(homeText7.includes('id="authLbl"'), "auth label span present");
  assert.ok(homeText7.includes("M12 20.5C7 16.5"), "heart SVG present");
  assert.ok(!homeText7.includes("👤 دخول"), "user emoji removed from auth button");
  assert.ok(!homeText7.includes("♥ المفضلة"), "heart emoji removed from favorites button");
  assert.ok(!homeText7.includes(">📅 حجوزاتي</button>"), "calendar emoji removed from mine button");
  assert.ok(homeText7.includes("بالطابور ⏳"), "admin notification statuses arabized");
  assert.ok(homeText7.includes("window.TABIBI_CFG") === false || homeText7.includes("<!--TABIBI_CFG-->"), "pay config placeholder present (injection seam)");
  step("P1/P2 markers: CSP+nosniff headers, SW v17 offline page, SVG header icons, arabized admin statuses");

  let saw429 = false;
  for (let i = 0; i < 35; i++) {
    const cr = await fetch(BASE + "/call/ADN-11111111?k=x");
    if (cr.status === 429) { saw429 = true; break; }
    await cr.text();
  }
  assert.ok(saw429, "/call must rate-limit after 30/min");
  step("P1: /call rate limited (429 after burst)");

  await login("770000000");
  r = await call("GET", "/api/admin/health");
  assert.equal(r.status, 200);
  assert.ok("otpSecret" in r.json.health.config, "health config exposes otpSecret");
  assert.equal(r.json.health.config.onlinePay, true, "online pay enabled by default");
  step("P1/P2: health config exposes otpSecret + onlinePay flags");
}

console.log("\n✅ SMOKE TEST PASSED — full journey works end to end.");
