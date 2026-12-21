// Smoke test: full booking journey against a running server.
// Usage:  npm start   (terminal 1)   &&   BASE_URL=http://127.0.0.1:8000 npm test   (terminal 2)
// Requires dev OTP mode (NODE_ENV != production) for the login steps.
import assert from "node:assert";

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
async function login(phone) {
  cookie = "";
  const r1 = await call("POST", "/api/auth/request", { phone });
  assert.equal(r1.status, 200, "OTP request failed: " + JSON.stringify(r1.json));
  assert.ok(r1.json.devCode, "devCode missing — run server with NODE_ENV != production for tests");
  const r2 = await call("POST", "/api/auth/verify", { phone, code: r1.json.devCode });
  assert.equal(r2.status, 200, "OTP verify failed: " + JSON.stringify(r2.json));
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

// 11) Admin login + stats + invalid-slot rejection + create doctor
const adminPhone = process.env.ADMIN_PHONE_TEST || "770000000";
const admin = await login(adminPhone);
assert.equal(admin.role, "admin", "ADMIN_PHONE_TEST must be in ADMIN_PHONES env (default 770000000)");
r = await call("GET", "/api/admin/stats");
assert.ok(r.json.stats.appointments >= 2);
r = await call("GET", "/api/admin/notifications?ref=" + encodeURIComponent(ref));
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.ok(r.json.notifications.length >= 1, "notification records must exist for the booking");
step("admin notifications log contains booking notifications");
r = await call("POST", "/api/admin/doctors", { name: "د. أوقات خاطئة", spec: "طب أسنان", gender: "f", area: "المعلا", clinic: "عيادة", phone: "770000124", fee: 100, slots: ["abc", "25:00 ص"] });
assert.equal(r.status, 400, "invalid slot format must be rejected, got " + r.status);
r = await call("POST", "/api/admin/doctors", { name: "د. اختبار آلي", spec: "طب أسنان", gender: "f", area: "المعلا", clinic: "عيادة اختبار", phone: "770000123", fee: 9000, slots: ["09:00 ص"], workdays: [0, 1] });
assert.equal(r.status, 201, JSON.stringify(r.json));
step("admin login + stats + slot validation + create doctor OK");

console.log("\n✅ SMOKE TEST PASSED — full journey works end to end.");
