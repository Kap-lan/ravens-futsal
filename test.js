const BASE = "http://localhost:3000";
const pad = (n) => String(n).padStart(2, "0");

function dateStr(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const randPhone = () => "09" + String(Math.floor(Math.random() * 1e8)).padStart(8, "0");

async function call(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS  " + name); }
  else { failed++; console.log("FAIL  " + name + (detail ? "  -> " + JSON.stringify(detail) : "")); }
}

// Every free start position for a booking of this many hours
async function freeSlots(date, hours) {
  const r = await call("GET", "/api/availability?date=" + date);
  const found = [];
  for (const pitchId of [1, 2, 3]) {
    for (let s = 7; s + hours <= 21; s++) {
      const clash = r.data.some((a) => a.pitchId === pitchId && s < a.endHour && s + hours > a.startHour);
      if (!clash) found.push({ pitchId, s });
    }
  }
  return found;
}

async function main() {
  const date = dateStr(2);
  const phoneA = randPhone();
  const phoneB = randPhone();

  const slots = await freeSlots(date, 2);
  if (!slots.length) return console.log("No free 2-hour slots on " + date);
  const slot = slots[0];
  const price = slot.pitchId === 3 ? 450 : 300;
  const base = { pitchId: slot.pitchId, date, startHour: slot.s, endHour: slot.s + 2, name: "Test Player", phone: phoneA };

  // --- validation ---
  let r = await call("POST", "/api/holds", { ...base, phone: "12345" });
  check("rejects a bad phone number", r.status === 400, r);

  r = await call("POST", "/api/holds", { ...base, date: dateStr(10) });
  check("rejects a date more than 7 days ahead", r.status === 400, r);

  r = await call("POST", "/api/holds", { ...base, endHour: 25 });
  check("rejects hours outside opening times", r.status === 400, r);

  r = await call("POST", "/api/holds", { ...base, bibs: 500 });
  check("rejects 500 bibs", r.status === 400, r);

  // --- hold, with the browser trying to cheat on the price ---
  r = await call("POST", "/api/holds", { ...base, ball: 1, bibs: 10, total: 1 });
  const expected = 2 * price + 10 + 50;
  check("server calculates the price itself and ignores total: 1", r.status === 200 && r.data.total === expected, r);
      check("fee is K5 x 2 hours = K10 for mobile money", r.data.fee === 10 && r.data.payTotal === expected + 10, r);
  const token = r.data.token;

  let av = await call("GET", "/api/availability?date=" + date);
  check("held slot shows as held", av.data.some((a) => a.status === "held" && a.pitchId === slot.pitchId && a.startHour === slot.s), av.data);

  r = await call("POST", "/api/holds", { ...base, phone: phoneB });
  check("second person cannot hold the same slot", r.status === 409, r);

  const other = (await freeSlots(date, 1))[0];
  r = await call("POST", "/api/holds", { ...base, pitchId: other.pitchId, startHour: other.s, endHour: other.s + 1 });
  check("same phone cannot hold two slots at once", r.status === 409, r);

  // --- payment approved ---
  r = await call("POST", `/api/holds/${token}/pay-demo`, { result: "approved" });
  check("approved payment creates a paid booking with a code", r.status === 200 && r.data.status === "paid" && r.data.code.length === 6, r);
      check("the paid booking stores the K10 fee", r.data.fee === 10, r);

  r = await call("POST", "/api/holds", { ...base, phone: phoneB });
  check("booked slot cannot be held again", r.status === 409, r);

  r = await call("POST", `/api/holds/${token}/pay-demo`, { result: "approved" });
  check("the same hold cannot be paid twice", r.status === 404, r);

  // --- payment declined ---
  const s2 = (await freeSlots(date, 1))[0];
  const b2 = { pitchId: s2.pitchId, date, startHour: s2.s, endHour: s2.s + 1, name: "Decline Tester", phone: phoneB };
  r = await call("POST", "/api/holds", b2);
  const token2 = r.data.token;
  check("a 1-hour booking pays a K5 fee", r.data.fee === 5, r);
  await call("POST", `/api/holds/${token2}/pay-demo`, { result: "declined" });
  av = await call("GET", "/api/availability?date=" + date);
  check("declined payment frees the slot", !av.data.some((a) => a.pitchId === s2.pitchId && a.startHour <= s2.s && a.endHour > s2.s), av.data);

  // --- cash ---
  r = await call("POST", "/api/bookings/cash", base);
  check("cash booking for a future date is refused", r.status === 400, r);

  const h = new Date().getHours() + 2;
  if (h >= 7 && h <= 20) {
    const today = dateStr(0);
    const avToday = (await call("GET", "/api/availability?date=" + today)).data;
    const free = [1, 2, 3].filter((p) => !avToday.some((a) => a.pitchId === p && h < a.endHour && h + 1 > a.startHour));
    if (free.length) {
      const cb = { pitchId: free[0], date: today, startHour: h, endHour: h + 1, name: "Cash Tester", phone: randPhone() };
      r = await call("POST", "/api/bookings/cash", cb);
      check("cash booking today is accepted", r.status === 200 && r.data.status === "awaiting_cash", r);
      if (free.length > 1) {
        r = await call("POST", "/api/bookings/cash", { ...cb, pitchId: free[1] });
        check("second unpaid cash booking on the same phone is refused", r.status === 409, r);
      }
    }
  } else {
    console.log("SKIP  cash-today tests (too early or too late in the day)");
  }

  console.log(`\n${passed} passed, ${failed} failed`);
}

main().catch((e) => console.log("Could not run tests. Is the server running?", e.message));