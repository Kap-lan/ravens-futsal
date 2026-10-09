process.env.TZ = "Africa/Lusaka"; // keep first: all times below use Lusaka time

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");
const { sendBookingSms } = require("./sms");

const app = express();
app.disable("x-powered-by");
const PORT = 3000;

// ---------- SETTINGS (must match the website) ----------
const PRICE_PER_HOUR = { 1: 300, 2: 300, 3: 450 };
const BALL_PRICE = 10;
const FEE_PER_HOUR = 5;  // booking fee per paid hour, goes to the business
const FEE_CAP = 15;      // maximum fee per booking
const feeFor = (hours) => Math.min(FEE_PER_HOUR * hours, FEE_CAP);
const BIB_PRICE = 5;
const MAX_BALLS = 5;
const MAX_BIBS = 30;
const OPEN_HOUR = 7;
const CLOSE_HOUR = 21;
const HOLD_MINUTES = 5;
const CASH_DEADLINE_MIN = 30;
const BOOKING_WINDOW_DAYS = 7;     // customers
const MANAGER_WINDOW_DAYS = 60;    // managers can block/book further ahead
const RESCHEDULE_MIN_HOURS = 3;
const SESSION_HOURS = 8;

// ---------- DATABASE ----------
const db = new DatabaseSync(path.join(__dirname, "futsal.db"));

db.exec(`
  CREATE TABLE IF NOT EXISTS bookings (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    code           TEXT NOT NULL UNIQUE,
    pitch_id       INTEGER NOT NULL,
    date           TEXT NOT NULL,
    start_hour     INTEGER NOT NULL,
    end_hour       INTEGER NOT NULL,
    customer_name  TEXT NOT NULL,
    customer_phone TEXT,
    payment_method TEXT NOT NULL,
    price_per_hour INTEGER NOT NULL,
    ball_qty       INTEGER NOT NULL DEFAULT 0,
    bibs_qty       INTEGER NOT NULL DEFAULT 0,
    total          INTEGER NOT NULL,
    status         TEXT NOT NULL,
    taken_by       TEXT,
    collected_by   TEXT,
    rescheduled    INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS holds (
    token          TEXT PRIMARY KEY,
    pitch_id       INTEGER NOT NULL,
    date           TEXT NOT NULL,
    start_hour     INTEGER NOT NULL,
    end_hour       INTEGER NOT NULL,
    customer_name  TEXT NOT NULL,
    customer_phone TEXT NOT NULL,
    ball_qty       INTEGER NOT NULL,
    bibs_qty       INTEGER NOT NULL,
    price_per_hour INTEGER NOT NULL,
    total          INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS managers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    username     TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    salt         TEXT NOT NULL,
    hash         TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    manager_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
`);

// Adds a column to an existing table if it isn't there yet
function addColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
addColumn("bookings", "cancelled_by", "TEXT");
addColumn("bookings", "cancelled_from", "TEXT"); // status before cancelling
addColumn("bookings", "fee", "INTEGER NOT NULL DEFAULT 0");
addColumn("holds", "fee", "INTEGER NOT NULL DEFAULT 0");

// ---------- HELPERS ----------
const pad = (n) => String(n).padStart(2, "0");
function fmtDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const todayStr = () => fmtDate(new Date());
function dateAfter(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return fmtDate(d);
}
function startTime(date, hour) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d, hour);
}
function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number);
  return fmtDate(new Date(y, m - 1, d)) === date;
}
function isCashExpired(row) {
  return row.status === "awaiting_cash" &&
    Date.now() >= startTime(row.date, row.start_hour).getTime() - CASH_DEADLINE_MIN * 60000;
}
function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c = "";
  for (let i = 0; i < 6; i++) c += chars[crypto.randomInt(chars.length)];
  return c;
}
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
function cleanHolds() {
  db.prepare("DELETE FROM holds WHERE expires_at <= ?").run(Date.now());
}

// Passwords are never stored, only a salted scrypt hash
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function checkPassword(password, salt, hash) {
  const a = Buffer.from(hashPassword(password, salt), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Failed-attempt tracking (in memory) to slow down guessing
const fails = new Map();
function recentFails(key, windowMs) {
  const now = Date.now();
  const list = (fails.get(key) || []).filter((t) => now - t < windowMs);
  fails.set(key, list);
  return list;
}
const locked = (key, max, windowMs) => recentFails(key, windowMs).length >= max;
const addFail = (key) => recentFails(key, 3600000).push(Date.now());
const clearFails = (key) => fails.delete(key);

// What a manager sees for one booking
function bookingJson(r) {
  return {
    id: r.id, code: r.code, pitchId: r.pitch_id, date: r.date,
    startHour: r.start_hour, endHour: r.end_hour,
    customerName: r.customer_name, customerPhone: r.customer_phone || "",
    paymentMethod: r.payment_method, ball: r.ball_qty, bibs: r.bibs_qty,
    total: r.total, status: isCashExpired(r) ? "expired" : r.status,
    takenBy: r.taken_by, collectedBy: r.collected_by,
    rescheduled: !!r.rescheduled,
    fee: r.fee || 0, 
  };
}

// Checks a customer's request and works out the price ITSELF.
function validate(body) {
  const b = body || {};
  const pitchId = Number(b.pitchId);
  const date = String(b.date || "");
  const start = Number(b.startHour);
  const end = Number(b.endHour);
  const name = String(b.name || "").trim();
  const phone = String(b.phone || "").trim();
  const ball = Number(b.ball ?? 0);
  const bibs = Number(b.bibs ?? 0);

  if (!PRICE_PER_HOUR[pitchId]) return { error: "Unknown pitch." };
  if (!validDate(date)) return { error: "Invalid date." };
  if (date < todayStr() || date > dateAfter(BOOKING_WINDOW_DAYS)) {
    return { error: "Date must be within the next 7 days." };
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) ||
      start < OPEN_HOUR || end > CLOSE_HOUR || end <= start) {
    return { error: "Invalid hours." };
  }
  if (date === todayStr() && start <= new Date().getHours()) {
    return { error: "That time has already started." };
  }
  if (name.length < 2 || name.length > 60) return { error: "Please enter your name." };
  if (!/^0[79]\d{8}$/.test(phone)) return { error: "Enter a valid phone number, e.g. 0971234567." };
  if (!Number.isInteger(ball) || ball < 0 || ball > MAX_BALLS) return { error: "Invalid number of balls." };
  if (!Number.isInteger(bibs) || bibs < 0 || bibs > MAX_BIBS) return { error: "Invalid number of bibs." };

  const pricePerHour = PRICE_PER_HOUR[pitchId];
  const total = (end - start) * pricePerHour + ball * BALL_PRICE + bibs * BIB_PRICE;
  return { v: { pitchId, date, start, end, name, phone, ball, bibs, pricePerHour, total } };
}

// True if no booking and no live hold overlaps this range (ignoreId = a booking being moved)
function rangeFree(pitchId, date, start, end, ignoreId = 0) {
  cleanHolds();
  const rows = db.prepare(
    `SELECT * FROM bookings
     WHERE pitch_id = ? AND date = ? AND status != 'cancelled' AND id != ?
       AND start_hour < ? AND end_hour > ?`
  ).all(pitchId, date, ignoreId, end, start);
  if (rows.some((r) => !isCashExpired(r))) return false;

  const hold = db.prepare(
    `SELECT 1 FROM holds
     WHERE pitch_id = ? AND date = ? AND start_hour < ? AND end_hour > ?`
  ).get(pitchId, date, end, start);
  return !hold;
}

function insertBooking(v, paymentMethod, status, takenBy, collectedBy) {
  let code;
  do { code = makeCode(); }
  while (db.prepare("SELECT 1 FROM bookings WHERE code = ?").get(code));

  const fee = v.fee || 0;
  const info = db.prepare(
    `INSERT INTO bookings
     (code, pitch_id, date, start_hour, end_hour, customer_name, customer_phone,
      payment_method, price_per_hour, ball_qty, bibs_qty, total, status,
      taken_by, collected_by, created_at, fee)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(code, v.pitchId, v.date, v.start, v.end, v.name, v.phone,
        paymentMethod, v.pricePerHour, v.ball, v.bibs, v.total, status,
        takenBy, collectedBy, new Date().toISOString(), fee);

  return {
    id: Number(info.lastInsertRowid),
    code, status, pitchId: v.pitchId, date: v.date,
    startHour: v.start, endHour: v.end,
    ball: v.ball, bibs: v.bibs, total: v.total, fee,
  };
}

// ---------- LOGIN CHECK FOR PRIVATE ROUTES ----------
function requireManager(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Please log in." });

  const row = db.prepare(
    `SELECT m.id, m.display_name, s.expires_at
     FROM sessions s JOIN managers m ON m.id = s.manager_id
     WHERE s.token_hash = ?`
  ).get(sha256(token));

  if (!row || row.expires_at <= Date.now()) {
    if (row) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
    return res.status(401).json({ error: "Session expired. Please log in again." });
  }
  req.manager = { id: row.id, name: row.display_name };
  req.tokenHash = sha256(token);
  next();
}

// ---------- MIDDLEWARE ----------
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.get("/manager", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "manager.html"));
});

// =====================================================
//                    PUBLIC ROUTES
// =====================================================
app.get("/api/health", (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// Availability. Deliberately NO names or phone numbers.
app.get("/api/availability", (req, res) => {
  const date = String(req.query.date || "");
  if (!validDate(date)) {
    return res.status(400).json({ error: "date must look like 2026-09-30" });
  }
  cleanHolds();
  const bookingRows = db
    .prepare("SELECT * FROM bookings WHERE date = ? AND status != 'cancelled'")
    .all(date)
    .filter((r) => !isCashExpired(r))
    .map((r) => ({ pitchId: r.pitch_id, startHour: r.start_hour, endHour: r.end_hour, status: r.status }));

  const holdRows = db
    .prepare("SELECT pitch_id, start_hour, end_hour FROM holds WHERE date = ?")
    .all(date)
    .map((r) => ({ pitchId: r.pitch_id, startHour: r.start_hour, endHour: r.end_hour, status: "held" }));

  res.json([...bookingRows, ...holdRows]);
});

// Start a mobile money booking: hold the slot for 5 minutes
app.post("/api/holds", (req, res) => {
  const { v, error } = validate(req.body);
  if (error) return res.status(400).json({ error });

  cleanHolds();
  if (db.prepare("SELECT 1 FROM holds WHERE customer_phone = ?").get(v.phone)) {
    return res.status(409).json({ error: "This phone number already has a payment in progress." });
  }
  if (!rangeFree(v.pitchId, v.date, v.start, v.end)) {
    return res.status(409).json({ error: "Sorry, that slot was just taken." });
  }

  const token = crypto.randomUUID();
    const fee = feeFor(v.end - v.start);
  const expiresAt = Date.now() + HOLD_MINUTES * 60000;
    db.prepare(
    `INSERT INTO holds
     (token, pitch_id, date, start_hour, end_hour, customer_name, customer_phone,
      ball_qty, bibs_qty, price_per_hour, total, expires_at, fee)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(token, v.pitchId, v.date, v.start, v.end, v.name, v.phone,
                v.ball, v.bibs, v.pricePerHour, v.total, expiresAt, fee);

    res.json({ token, expiresAt, total: v.total, fee, payTotal: v.total + fee });
});

// DEMO ONLY: stands in for the mobile money provider's confirmation.
app.post("/api/holds/:token/pay-demo", (req, res) => {
  cleanHolds();
  const hold = db.prepare("SELECT * FROM holds WHERE token = ?").get(req.params.token);
  if (!hold) return res.status(404).json({ error: "Hold not found or expired." });

  const result = req.body && req.body.result;
  if (result !== "approved" && result !== "declined") {
    return res.status(400).json({ error: "result must be approved or declined." });
  }

  db.prepare("DELETE FROM holds WHERE token = ?").run(hold.token);
  if (result === "declined") return res.json({ status: "released" });

  const v = {
    pitchId: hold.pitch_id, date: hold.date, start: hold.start_hour, end: hold.end_hour,
    name: hold.customer_name, phone: hold.customer_phone,
    ball: hold.ball_qty, bibs: hold.bibs_qty,
    pricePerHour: hold.price_per_hour, total: hold.total, fee: hold.fee,
  };
  const { id, ...publicBooking } = insertBooking(v, "mobile_money", "paid", "Online", "Online");
  sendBookingSms(v.phone, publicBooking);
  res.json(publicBooking);
});

// Customer cancels before paying
app.delete("/api/holds/:token", (req, res) => {
  db.prepare("DELETE FROM holds WHERE token = ?").run(req.params.token);
  res.json({ status: "released" });
});

// Same-day cash reservation
app.post("/api/bookings/cash", (req, res) => {
  const { v, error } = validate(req.body);
  if (error) return res.status(400).json({ error });

  if (v.date !== todayStr() ||
      startTime(v.date, v.start).getTime() - Date.now() <= CASH_DEADLINE_MIN * 60000) {
    return res.status(400).json({ error: "Cash is only available for today, at least 30 minutes before kickoff." });
  }

  const open = db
    .prepare("SELECT * FROM bookings WHERE customer_phone = ? AND status = 'awaiting_cash'")
    .all(v.phone)
    .filter((r) => !isCashExpired(r));
  if (open.length > 0) {
    return res.status(409).json({ error: "This phone number already has an unpaid cash reservation." });
  }
  if (!rangeFree(v.pitchId, v.date, v.start, v.end)) {
    return res.status(409).json({ error: "Sorry, that slot was just taken." });
  }

  const { id, ...publicBooking } = insertBooking(v, "cash", "awaiting_cash", "Online", null);
  sendBookingSms(v.phone, publicBooking);
  res.json(publicBooking);
});

// ----- Customer: find a booking by code + phone -----
function findByCodePhone(code, phone) {
  return db.prepare(
    "SELECT * FROM bookings WHERE code = ? AND customer_phone = ? AND status != 'blocked'"
  ).get(String(code || "").trim().toUpperCase(), String(phone || "").trim());
}

function moveReason(r) {
  if (r.status === "cancelled") return "This booking was cancelled.";
  if (r.status === "awaiting_cash") return "Cash reservations can't be moved. Pay at the venue or let it expire.";
  if (r.status !== "paid") return "This booking can't be moved.";
  if (r.rescheduled) return "This booking has already been moved once.";
  if (startTime(r.date, r.start_hour).getTime() - Date.now() < RESCHEDULE_MIN_HOURS * 3600000) {
    return `Bookings can only be moved at least ${RESCHEDULE_MIN_HOURS} hours before kickoff.`;
  }
  return "";
}

app.post("/api/bookings/lookup", (req, res) => {
  const key = "lookup:" + req.ip;
  if (locked(key, 15, 10 * 60000)) {
    return res.status(429).json({ error: "Too many attempts. Please wait a few minutes." });
  }
  const r = findByCodePhone((req.body || {}).code, (req.body || {}).phone);
  if (!r) {
    addFail(key);
    return res.status(404).json({ error: "No booking found. Check the code and phone number." });
  }
  const reason = moveReason(r);
  res.json({
    code: r.code, pitchId: r.pitch_id, date: r.date,
    startHour: r.start_hour, endHour: r.end_hour, total: r.total,
    status: isCashExpired(r) ? "expired" : r.status,
    canMove: reason === "", moveReason: reason,
  });
});

app.post("/api/bookings/reschedule", (req, res) => {
  const key = "lookup:" + req.ip;
  if (locked(key, 15, 10 * 60000)) {
    return res.status(429).json({ error: "Too many attempts. Please wait a few minutes." });
  }
  const b = req.body || {};
  const r = findByCodePhone(b.code, b.phone);
  if (!r) {
    addFail(key);
    return res.status(404).json({ error: "No booking found. Check the code and phone number." });
  }

  const reason = moveReason(r);
  if (reason) return res.status(400).json({ error: reason });

  const date = String(b.date || "");
  const start = Number(b.startHour);
  const dur = r.end_hour - r.start_hour;

  if (!validDate(date) || date < todayStr() || date > dateAfter(BOOKING_WINDOW_DAYS)) {
    return res.status(400).json({ error: "Date must be within the next 7 days." });
  }
  if (!Number.isInteger(start) || start < OPEN_HOUR || start + dur > CLOSE_HOUR) {
    return res.status(400).json({ error: "Invalid start time." });
  }
  if (date === todayStr() && start <= new Date().getHours()) {
    return res.status(400).json({ error: "That time has already started." });
  }
  if (date === r.date && start === r.start_hour) {
    return res.status(400).json({ error: "That is your current time. Pick a different one." });
  }
  if (!rangeFree(r.pitch_id, date, start, start + dur, r.id)) {
    return res.status(409).json({ error: "That time was just taken." });
  }

  db.prepare(
    "UPDATE bookings SET date = ?, start_hour = ?, end_hour = ?, rescheduled = 1 WHERE id = ?"
  ).run(date, start, start + dur, r.id);
  res.json({ status: "moved", date, startHour: start, endHour: start + dur });
});

// =====================================================
//               PRIVATE (MANAGER) ROUTES
// =====================================================
app.post("/api/manager/login", (req, res) => {
  const key = "login:" + req.ip;
  if (locked(key, 8, 15 * 60000)) {
    return res.status(429).json({ error: "Too many failed attempts. Try again in 15 minutes." });
  }
  const username = String((req.body || {}).username || "").trim().toLowerCase();
  const password = String((req.body || {}).password || "");

  const m = db.prepare("SELECT * FROM managers WHERE username = ?").get(username);
  // For unknown usernames we still do the hashing work, so timing gives nothing away
  const ok = m ? checkPassword(password, m.salt, m.hash) : (hashPassword(password, "no-such-user"), false);
  if (!ok) {
    addFail(key);
    return res.status(401).json({ error: "Wrong username or password." });
  }

  clearFails(key);
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions (token_hash, manager_id, expires_at) VALUES (?, ?, ?)")
    .run(sha256(token), m.id, Date.now() + SESSION_HOURS * 3600000);
  res.json({ token, name: m.display_name });
});

app.post("/api/manager/logout", requireManager, (req, res) => {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(req.tokenHash);
  res.json({ ok: true });
});

// Lets the page check a saved token is still valid after a refresh
app.get("/api/manager/me", requireManager, (req, res) => {
  res.json({ name: req.manager.name });
});

app.get("/api/manager/bookings", requireManager, (req, res) => {
  const date = String(req.query.date || "");
  if (!validDate(date)) return res.status(400).json({ error: "Invalid date." });
  const rows = db
    .prepare("SELECT * FROM bookings WHERE date = ? ORDER BY start_hour, pitch_id")
    .all(date);
  res.json(rows.map(bookingJson));
});

app.post("/api/manager/bookings/:id/paid", requireManager, (req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare("SELECT * FROM bookings WHERE id = ?").get(id);
  if (!r) return res.status(404).json({ error: "Booking not found." });
  if (r.status !== "awaiting_cash") {
    return res.status(409).json({ error: "Only unpaid cash reservations can be marked as paid." });
  }
  if (isCashExpired(r)) {
    return res.status(409).json({ error: "This reservation has expired and the slot was released." });
  }
  db.prepare("UPDATE bookings SET status = 'paid', collected_by = ? WHERE id = ?")
    .run(req.manager.name, id);
  res.json(bookingJson(db.prepare("SELECT * FROM bookings WHERE id = ?").get(id)));
});

app.post("/api/manager/bookings/:id/cancel", requireManager, (req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare("SELECT * FROM bookings WHERE id = ?").get(id);
  if (!r) return res.status(404).json({ error: "Booking not found." });
  if (r.status === "cancelled") return res.status(409).json({ error: "Already cancelled." });

  db.prepare(
    "UPDATE bookings SET status = 'cancelled', cancelled_by = ?, cancelled_from = ? WHERE id = ?"
  ).run(req.manager.name, r.status, id);
  res.json({ status: "cancelled" });
});

// Walk-in (cash or mobile money) or block a pitch
app.post("/api/manager/bookings", requireManager, (req, res) => {
  const b = req.body || {};
  const pitchId = Number(b.pitchId);
  const date = String(b.date || "");
  const start = Number(b.startHour);
  const end = Number(b.endHour);
  const name = String(b.name || "").trim();
  const phone = String(b.phone || "").trim();
  const type = String(b.type || "");
  const isBlock = type === "block";
  const ball = isBlock ? 0 : Number(b.ball ?? 0);
  const bibs = isBlock ? 0 : Number(b.bibs ?? 0);

  if (!PRICE_PER_HOUR[pitchId]) return res.status(400).json({ error: "Unknown pitch." });
  if (!["cash", "mobile_money", "block"].includes(type)) return res.status(400).json({ error: "Invalid type." });
  if (!validDate(date) || date < todayStr() || date > dateAfter(MANAGER_WINDOW_DAYS)) {
    return res.status(400).json({ error: "Pick a valid date (today up to 60 days ahead)." });
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) ||
      start < OPEN_HOUR || end > CLOSE_HOUR || end <= start) {
    return res.status(400).json({ error: "Invalid hours." });
  }
  if (date === todayStr() && start < new Date().getHours()) {
    return res.status(400).json({ error: "That time has already passed." });
  }
  if (name.length < 1 || name.length > 60) return res.status(400).json({ error: "Enter a name (or a reason if blocking)." });
  if (phone && !/^0[79]\d{8}$/.test(phone)) return res.status(400).json({ error: "Phone number looks wrong. Leave it empty or use e.g. 0971234567." });
  if (!Number.isInteger(ball) || ball < 0 || ball > MAX_BALLS) return res.status(400).json({ error: "Invalid number of balls." });
  if (!Number.isInteger(bibs) || bibs < 0 || bibs > MAX_BIBS) return res.status(400).json({ error: "Invalid number of bibs." });

  if (!rangeFree(pitchId, date, start, end)) {
    return res.status(409).json({ error: "That time overlaps an existing booking or hold." });
  }

  const pricePerHour = PRICE_PER_HOUR[pitchId];
  const total = isBlock ? 0 : (end - start) * pricePerHour + ball * BALL_PRICE + bibs * BIB_PRICE;
  const v = { pitchId, date, start, end, name, phone, ball, bibs, pricePerHour, total };

  res.json(insertBooking(
    v,
    isBlock ? "none" : type,
    isBlock ? "blocked" : "paid",
    req.manager.name,
    isBlock ? null : req.manager.name
  ));
});

// Daily money summary. Cancelled-after-payment bookings are listed separately
// so money can't quietly disappear.
app.get("/api/manager/summary", requireManager, (req, res) => {
  const date = String(req.query.date || "");
  if (!validDate(date)) return res.status(400).json({ error: "Invalid date." });

  const rows = db.prepare(
    `SELECT COALESCE(collected_by, 'Online') AS collected_by, payment_method,
            COUNT(*) AS n, SUM(total) AS amount, SUM(fee) AS fees
     FROM bookings WHERE date = ? AND status = 'paid'
     GROUP BY COALESCE(collected_by, 'Online'), payment_method`
  ).all(date);

  const cancelledAfterPayment = db.prepare(
    `SELECT code, total + fee AS total, payment_method, collected_by, cancelled_by
     FROM bookings WHERE date = ? AND status = 'cancelled' AND cancelled_from = 'paid'`
  ).all(date);

  res.json({ rows, cancelledAfterPayment });
});

// ---------- FALLBACKS ----------
app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));

app.use((err, req, res, next) => {
  res.status(400).json({ error: "Bad request." });
});

app.listen(PORT, () => {
  console.log(`futsalBook running at http://localhost:${PORT}`);
});