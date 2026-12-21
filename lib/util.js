// Shared helpers: phones, dates, hashing, validation.
"use strict";
const crypto = require("crypto");

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

/** Normalize a Yemeni mobile to 9 digits starting with 7, or null. Accepts +967 / 00967 / 967 prefixes. */
function normalizePhone(raw) {
  if (raw === undefined || raw === null) return null;
  let p = String(raw).replace(/[\s\-()]/g, "");
  if (p.startsWith("+967")) p = p.slice(4);
  else if (p.startsWith("00967")) p = p.slice(5);
  else if (p.startsWith("967") && p.length === 12) p = p.slice(3);
  return /^7\d{8}$/.test(p) ? p : null;
}

/** International format for tel:/wa.me links: 9677xxxxxxxx */
const intlPhone = (p) => "967" + p;

const pad = (n) => String(n).padStart(2, "0");
function toISODate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
// Yemen runs on Asia/Aden (UTC+3, no DST) regardless of the server's TZ.
const adenFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Aden", year: "numeric", month: "2-digit", day: "2-digit" });
function todayISO(offset = 0) {
  const parts = Object.fromEntries(adenFmt.formatToParts(new Date()).filter((x) => x.type !== "literal").map((x) => [x.type, Number(x.value)]));
  const d = new Date(parts.year, parts.month - 1, parts.day + offset);
  return toISODate(d);
}
const adenHourFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Aden", hour: "2-digit", hourCycle: "h23" });
function adenHour() { return Number(adenHourFmt.format(new Date())); }
function parseISODate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return dt;
}
const isPastDate = (s) => s < todayISO(0);
const daysAhead = (s, max) => {
  const dt = parseISODate(s);
  if (!dt) return false;
  const diff = Math.round((dt - parseISODate(todayISO(0))) / 86400000);
  return diff >= 0 && diff <= max;
};

const cleanStr = (s, max = 200) => (typeof s === "string" ? s.trim().slice(0, max) : "");
const isNonEmptyStr = (s, min = 1, max = 200) => typeof s === "string" && s.trim().length >= min && s.trim().length <= max;

function bookingRef() {
  return "ADN-" + crypto.randomInt(10000000, 100000000);
}
const newToken = () => crypto.randomBytes(32).toString("hex");
const newOtp = () => String(crypto.randomInt(100000, 1000000));

function dayLabel(iso) {
  const d = parseISODate(iso);
  if (!d) return iso;
  const t = todayISO(0);
  if (iso === t) return "اليوم";
  if (iso === todayISO(1)) return "غداً";
  return d.toLocaleDateString("ar-YE", { weekday: "long", day: "numeric", month: "long" });
}

module.exports = { sha256, normalizePhone, intlPhone, toISODate, todayISO, parseISODate, isPastDate, daysAhead, cleanStr, isNonEmptyStr, bookingRef, newToken, newOtp, dayLabel, adenHour };
