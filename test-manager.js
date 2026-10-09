const BASE = "http://localhost:3000";
const [, , USER, PASS] = process.argv;
const pad = (n) => String(n).padStart(2, "0");

function dateStr(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const randPhone = () => "09" + String(Math.floor(Math.random() * 1e8)).padStart(8, "0");

async function call(method, url, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const res = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, data };
}

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS  " + name); }
  else { failed++; console.log("FAIL  " + name + (detail ? "  -> " + JSON.stringify(detail) : "")); }
}

async function firstFree(date, hours, onlyPitch) {
  const r = await call("GET", "/api/availability?date=" + date);
  for (const pitchId of onlyPitch ? [onlyPitch] : [1, 2, 3]) {
    for (let s = 7; s + hours <= 21; s++) {
      const clash = r.data.some((a) => a.pitchId === pitchId && s < a.endHour && s + hours > a.startHour);
      if (!clash) return { pitchId, s };
    }
  }
  return null;
}

async function main() {
  if (!USER || !PASS) return console.log("Usage: node test-manager.js <username> <password>");

  // ----- the private area is locked -----
  let r = await call("GET", "/api/manager/bookings?date=" + dateStr(0));
  check("manager data needs a login", r.status === 401, r);
  r = await call("GET", "/api/manager/bookings?date=" + dateStr(0), null, "fake-token");
  check("a fake token is rejected", r.status === 401, r);
  r = await call("POST", "/api/manager/login", { username: USER, password: "wrong-password" });
  check("wrong password is rejected", r.status === 401, r);
  r = await call("POST", "/api/manager/login", { username: USER, password: PASS });
  check("correct login returns a token", r.status === 200 && !!r.data.token, r);
  if (!r.data || !r.data.token) return console.log("Cannot continue without logging in.");
  const token = r.data.token;

  // ----- walk-ins and blocks -----
  const date = dateStr(5);
  const slot = await firstFree(date, 2);
  const slot2 = await firstFree(date, 1, slot ? (slot.pitchId % 3) + 1 : 1);
  if (!slot || !slot2) return console.log("No free slots on " + date + ". Delete futsal.db and retry.");
  const price = slot.pitchId === 3 ? 450 : 300;

  const walk = { pitchId: slot.pitchId, date, startHour: slot.s, endHour: slot.s + 2, name: "Walk In Team", type: "cash", ball: 1, bibs: 0 };
  r = await call("POST", "/api/manager/bookings", walk, token);
  check("manager adds a cash walk-in with the server-calculated price", r.status === 200 && r.data.status === "paid" && r.data.total === 2 * price + 10, r);
  const walkId = r.data.id;

  r = await call("POST", "/api/manager/bookings", { ...walk, name: "Clash" }, token);
  check("overlapping walk-in is refused", r.status === 409, r);

  let av = await call("GET", "/api/availability?date=" + date);
  check("public availability shows the walk-in but no name",
    av.data.some((a) => a.pitchId === slot.pitchId && a.startHour === slot.s) &&
    !JSON.stringify(av.data).includes("Walk In Team"), av.data);

  r = await call("GET", "/api/manager/bookings?date=" + date, null, token);
  check("manager list includes the walk-in with the name", r.status === 200 && r.data.some((b) => b.id === walkId && b.customerName === "Walk In Team"), r);

  r = await call("POST", `/api/manager/bookings/${walkId}/paid`, null, token);
  check("an already-paid booking can't be marked paid again", r.status === 409, r);

  r = await call("POST", "/api/manager/bookings", { pitchId: slot2.pitchId, date, startHour: slot2.s, endHour: slot2.s + 1, name: "Maintenance", type: "block" }, token);
  check("manager blocks a pitch", r.status === 200 && r.data.status === "blocked" && r.data.total === 0, r);
  const blockId = r.data.id;
  av = await call("GET", "/api/availability?date=" + date);
  check("blocked hour shows as blocked publicly", av.data.some((a) => a.status === "blocked" && a.pitchId === slot2.pitchId), av.data);

  // ----- cancelling keeps a paper trail -----
  r = await call("POST", `/api/manager/bookings/${walkId}/cancel`, null, token);
  check("manager cancels the walk-in", r.status === 200, r);
  r = await call("POST", `/api/manager/bookings/${blockId}/cancel`, null, token);
  check("manager removes the block", r.status === 200, r);
  r = await call("GET", "/api/manager/summary?date=" + date, null, token);
  check("cancelled-after-payment shows in the summary", r.status === 200 && r.data.cancelledAfterPayment.length >= 1, r);

  // ----- cash reservation marked paid (only if there's time today) -----
  const hNow = new Date().getHours() + 2;
  if (hNow >= 7 && hNow <= 20) {
    const today = dateStr(0);
    const avT = (await call("GET", "/api/availability?date=" + today)).data;
    const freeP = [1, 2, 3].find((p) => !avT.some((a) => a.pitchId === p && hNow < a.endHour && hNow + 1 > a.startHour));
    if (freeP) {
      r = await call("POST", "/api/bookings/cash", { pitchId: freeP, date: today, startHour: hNow, endHour: hNow + 1, name: "Cash Tester", phone: randPhone() });
      const cashCode = r.data.code;
      const list = await call("GET", "/api/manager/bookings?date=" + today, null, token);
      const row = list.data.find((b) => b.code === cashCode);
      r = await call("POST", `/api/manager/bookings/${row.id}/paid`, null, token);
      check("manager marks a cash reservation as paid", r.status === 200 && r.data.status === "paid" && !!r.data.collectedBy, r);
    }
  } else {
    console.log("SKIP  cash mark-paid test (too early or too late in the day)");
  }

  // ----- customer lookup and reschedule -----
  const d3 = dateStr(3), d4 = dateStr(4);
  const s3 = await firstFree(d3, 1);
  const s4 = s3 && await firstFree(d4, 1, s3.pitchId);
  if (!s3 || !s4) return console.log("No free slots for the reschedule test.");
  const phone = randPhone();
  const hold = await call("POST", "/api/holds", { pitchId: s3.pitchId, date: d3, startHour: s3.s, endHour: s3.s + 1, name: "Move Tester", phone });
  const paid = await call("POST", `/api/holds/${hold.data.token}/pay-demo`, { result: "approved" });
  const code = paid.data.code;

  r = await call("POST", "/api/bookings/lookup", { code, phone: randPhone() });
  check("lookup with the wrong phone finds nothing", r.status === 404, r);
  r = await call("POST", "/api/bookings/lookup", { code, phone });
  check("lookup with code and phone works", r.status === 200 && r.data.canMove === true, r);
  r = await call("POST", "/api/bookings/reschedule", { code, phone, date: d3, startHour: s3.s });
  check("moving to the current slot is refused", r.status === 400, r);
  r = await call("POST", "/api/bookings/reschedule", { code, phone, date: d4, startHour: s4.s });
  check("reschedule to another day works", r.status === 200 && r.data.status === "moved", r);
  av = await call("GET", "/api/availability?date=" + d3);
  check("the old slot is free again", !av.data.some((a) => a.pitchId === s3.pitchId && a.startHour <= s3.s && a.endHour > s3.s), av.data);
  r = await call("POST", "/api/bookings/reschedule", { code, phone, date: d3, startHour: s3.s });
  check("a second move is refused", r.status === 400, r);

  // ----- logout -----
  r = await call("POST", "/api/manager/logout", null, token);
  check("logout works", r.status === 200, r);
  r = await call("GET", "/api/manager/bookings?date=" + dateStr(0), null, token);
  check("the token stops working after logout", r.status === 401, r);

  console.log(`\n${passed} passed, ${failed} failed`);
}

main().catch((e) => console.log("Could not run tests. Is the server running?", e.message));