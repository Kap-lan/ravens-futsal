// ================= HELPERS =================
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");

function toDateString(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function formatHour(h) {
  return (h % 12 === 0 ? 12 : h % 12) + (h >= 12 ? "pm" : "am");
}
function timeText(d) {
  const h = d.getHours();
  return `${h % 12 === 0 ? 12 : h % 12}:${pad(d.getMinutes())}${h >= 12 ? "pm" : "am"}`;
}
function playEndText(endHour) {
  const l = endHour - 1;
  return `${l % 12 === 0 ? 12 : l % 12}:55${l >= 12 ? "pm" : "am"}`;
}
function startTime(date, hour) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d, hour);
}
function qtyOf(id, max) {
  const n = Math.floor(Number($(id).value) || 0);
  return Math.min(max, Math.max(0, n));
}
function extrasText(ball, bibs) {
  const parts = [];
  if (ball > 0) parts.push(`Ball x${ball}`);
  if (bibs > 0) parts.push(`Bibs x${bibs}`);
  return parts.length ? parts.join(", ") : "None";
}

// ================= SETTINGS (server enforces the real rules) =================
const pitches = [
  { id: 1, name: "Pitch 1", size: "5-a-side", pricePerHour: 300 },
  { id: 2, name: "Pitch 2", size: "5-a-side", pricePerHour: 300 },
  { id: 3, name: "Pitch 3", size: "7-a-side", pricePerHour: 450 },
];
const pitchOf = (id) => pitches.find((p) => p.id === id);

const BALL_PRICE = 10;
const BOOKING_FEE=5;
const FEE_PER_HOUR = 5;  // booking fee per paid hour, goes to the business
const FEE_CAP = 15;      // maximum fee per booking
const BIB_PRICE = 5;
const MAX_BALLS = 5;
const MAX_BIBS = 30;
const OPEN_HOUR = 7;
const CLOSE_HOUR = 21;
const CASH_DEADLINE_MIN = 30;

const todayStr = () => toDateString(new Date());
function maxStr() {
  const d = new Date();
  d.setDate(d.getDate() + 7);
  return toDateString(d);
}
const dateOk = (date) => !!date && date >= todayStr() && date <= maxStr();

// ================= SERVER CALLS =================
async function api(method, url, body) {
  try {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) {}
    return { ok: res.ok, status: res.status, data: data || {} };
  } catch (e) {
    return { ok: false, status: 0, data: { error: "Cannot reach the server. Check your connection." } };
  }
}

// ================= TABS =================
function showView(v) {
  ["book", "manage"].forEach((n) => { $("view-" + n).hidden = n !== v; });
  document.querySelectorAll(".tab").forEach((t) =>
    t.classList.toggle("active", t.dataset.view === v));
}
document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => showView(t.dataset.view)));

// ================= AVAILABILITY =================
const datePicker = $("datePicker");
function refreshLimits() {
  datePicker.min = todayStr();
  datePicker.max = maxStr();
}
refreshLimits();
datePicker.value = todayStr();

let availability = [];
let availDate = "";
let selection = null;
let activeHold = null;   // { token, expiresAt, total, phone }
let loadSeq = 0;

async function loadAvailability() {
  const date = datePicker.value;
  if (!dateOk(date)) {
    availability = [];
    availDate = "";
    return;
  }
  const seq = ++loadSeq;
  const r = await api("GET", "/api/availability?date=" + date);
  if (seq !== loadSeq) return; // a newer request is already running
  availability = r.ok && Array.isArray(r.data) ? r.data : [];
  availDate = date;
}

function blockerAt(pitchId, hour) {
  return availability.find((a) => a.pitchId === pitchId && hour >= a.startHour && hour < a.endHour);
}
function isRangeFreeLocal(pitchId, start, end) {
  for (let h = start; h < end; h++) if (blockerAt(pitchId, h)) return false;
  return true;
}
function isPast(date, hour) {
  const now = new Date();
  return date === toDateString(now) && hour <= now.getHours();
}
function cashAllowed(date, startHour) {
  return date === todayStr() &&
    startTime(date, startHour).getTime() - Date.now() > CASH_DEADLINE_MIN * 60000;
}

async function refresh() {
  refreshLimits();
  await loadAvailability();
  renderGrid();
}

// ================= GRID + SELECTION =================
function isSelected(pitchId, hour) {
  return selection && selection.pitchId === pitchId &&
    hour >= selection.startHour && hour < selection.endHour;
}

function handleSlotClick(pitchId, hour) {
  if (activeHold) return;
  showNotice("");
  if (!selection || selection.pitchId !== pitchId) {
    selection = { pitchId, startHour: hour, endHour: hour + 1 };
  } else if (hour === selection.endHour) {
    selection.endHour++;
  } else if (hour === selection.startHour - 1) {
    selection.startHour--;
  } else if (hour === selection.endHour - 1) {
    if (selection.endHour - selection.startHour === 1) selection = null;
    else selection.endHour--;
  } else if (hour === selection.startHour) {
    selection.startHour++;
  } else {
    selection = { pitchId, startHour: hour, endHour: hour + 1 };
  }
  renderGrid();
}

function renderGrid() {
  const date = datePicker.value;
  if (!dateOk(date)) {
    selection = null;
    $("grid").innerHTML = '<p class="error">Please choose a date within the next 7 days.</p>';
    renderSummary();
    return;
  }
  if (date !== availDate) {
    $("grid").innerHTML = "<p>Loading...</p>";
    renderSummary();
    return;
  }

  let html = "<table><tr><th>Time</th>";
  pitches.forEach((p) => { html += `<th>${p.name}<br>${p.size}<br>K${p.pricePerHour}/hr</th>`; });
  html += "</tr>";

  for (let hour = OPEN_HOUR; hour < CLOSE_HOUR; hour++) {
    html += `<tr><td>${formatHour(hour)} - ${formatHour(hour + 1)}</td>`;
    pitches.forEach((p) => {
      const b = blockerAt(p.id, hour);
      if (isPast(date, hour)) html += `<td class="past">Past</td>`;
      else if (b && b.status === "blocked") html += `<td class="blocked">Closed</td>`;
      else if (b && b.status === "held") html += `<td class="held">Held</td>`;
      else if (b) html += `<td class="booked">Booked</td>`;
      else if (isSelected(p.id, hour))
        html += `<td class="selected" data-pitch="${p.id}" data-hour="${hour}">Selected</td>`;
      else html += `<td class="free" data-pitch="${p.id}" data-hour="${hour}">Free</td>`;
    });
    html += "</tr>";
  }
  $("grid").innerHTML = html + "</table>";
  renderSummary();
}

function calcTotal() {
  const pitch = pitchOf(selection.pitchId);
  const hours = selection.endHour - selection.startHour;
  const ball = qtyOf("ballQty", MAX_BALLS);
  const bibs = qtyOf("bibsQty", MAX_BIBS);
  const pitchCost = hours * pitch.pricePerHour;
  return { pitch, hours, ball, bibs, pitchCost,
           ballCost: ball * BALL_PRICE, bibsCost: bibs * BIB_PRICE,
           total: pitchCost + ball * BALL_PRICE + bibs * BIB_PRICE };
}

function renderSummary() {
  const box = $("summary");
  const form = $("bookingForm");
  if (activeHold) {
    box.innerHTML = "<p>Finish or cancel your payment below to book another slot.</p>";
    form.hidden = true;
    return;
  }
  if (!selection) {
    box.innerHTML = "<p>Click a free slot to start a booking.</p>";
    form.hidden = true;
    return;
  }
  const c = calcTotal();
  box.innerHTML = `
    <div class="summary-box">
      <p><strong>${c.pitch.name}</strong> (${c.pitch.size})</p>
      <p>${formatHour(selection.startHour)} to ${formatHour(selection.endHour)}
         (${c.hours} hour${c.hours > 1 ? "s" : ""})</p>
      <p>Play ends at ${playEndText(selection.endHour)} (last 5 minutes is for changing teams)</p>
      <button id="clearBtn">Clear selection</button>
    </div>`;
  $("clearBtn").addEventListener("click", () => { selection = null; renderGrid(); });

  const cashOk = cashAllowed(datePicker.value, selection.startHour);
  $("cashOption").hidden = !cashOk;
  if (!cashOk) document.querySelector('input[name="payMethod"][value="mobile_money"]').checked = true;

   const method = document.querySelector('input[name="payMethod"]:checked').value;
  const fee = method === "mobile_money" ? Math.min(FEE_PER_HOUR * c.hours, FEE_CAP) : 0;
  let lines = `<p>Pitch: K${c.pitchCost}</p>`;
  if (c.ball > 0) lines += `<p>Ball x${c.ball}: K${c.ballCost}</p>`;
  if (c.bibs > 0) lines += `<p>Bibs x${c.bibs}: K${c.bibsCost}</p>`;
  if (fee) lines += `<p>Booking fee: K${fee}${FEE_PER_HOUR * c.hours > FEE_CAP ? " (capped at K" + FEE_CAP + ")" : " (K" + FEE_PER_HOUR + " per hour)"}</p>`;
  $("formTotal").innerHTML = lines + `<p class="total">Total: K${c.total + fee}</p>`;
  form.hidden = false;
}

// ================= BOOKING FLOW =================
function showMessage(text, isError) {
  $("formMessage").textContent = text;
  $("formMessage").className = isError ? "error" : "ok";
}
function showNotice(text) { $("notice").textContent = text; }

function showConfirmation(b) {
  const p = pitchOf(b.pitchId);
  const paid = b.status === "paid";
  const deadline = timeText(new Date(startTime(b.date, b.startHour).getTime() - CASH_DEADLINE_MIN * 60000));
  const box = $("confirmation");
  box.innerHTML = `
    <h2>${paid ? "Booking confirmed" : "Slot reserved"}</h2>
    <p class="code">${b.code}</p>
    <p>${p.name} (${p.size})</p>
    <p>${b.date}, ${formatHour(b.startHour)} to ${formatHour(b.endHour)}</p>
    <p>Play ends at ${playEndText(b.endHour)}. Please clear the pitch for the next team.</p>
    <p>Extras: ${extrasText(b.ball, b.bibs)}</p>
        ${b.fee ? `<p>Booking fee: K${b.fee}</p>` : ""}
    <p class="total">${paid ? "Paid" : "To pay in cash"}: K${b.total + (b.fee || 0)}</p>
    <p>${paid ? "Show this code at the venue. No refunds, but you can move it to another day under My booking."
              : `Pay at the venue by ${deadline} or the slot is released. Show this code.`}</p>
    <button id="doneBtn">Done</button>`;
  box.hidden = false;
  $("doneBtn").addEventListener("click", () => { box.hidden = true; });
  document.querySelectorAll('input[name="payMethod"]').forEach((r) =>
  r.addEventListener("change", () => { if (selection) renderSummary(); }));
}

function resetForm() {
  $("custName").value = "";
  $("custPhone").value = "";
  $("ballQty").value = 0;
  $("bibsQty").value = 0;
  $("formMessage").textContent = "";
}

function setPayButtons(on) {
  ["approveBtn", "declineBtn", "cancelPayBtn"].forEach((id) => { $(id).disabled = !on; });
}
function endHold() {
  activeHold = null;
  $("paymentBox").hidden = true;
  setPayButtons(true);
}
function updateCountdown() {
  if (!activeHold) return;
  const left = Math.max(0, activeHold.expiresAt - Date.now());
  $("countdown").textContent =
    `${Math.floor(left / 60000)}:${pad(Math.floor((left % 60000) / 1000))}`;
}

let busy = false; // stops double clicks while a request is running

$("bookBtn").addEventListener("click", async () => {
  if (busy || !selection) return;
  const name = $("custName").value.trim();
  const phone = $("custPhone").value.trim();
  if (name.length < 2) return showMessage("Please enter your name.", true);
  if (!/^0[79]\d{8}$/.test(phone)) return showMessage("Enter a valid phone number, e.g. 0971234567.", true);

  const payMethod = document.querySelector('input[name="payMethod"]:checked').value;
  const c = calcTotal();
  const request = {
    pitchId: selection.pitchId, date: datePicker.value,
    startHour: selection.startHour, endHour: selection.endHour,
    name, phone, ball: c.ball, bibs: c.bibs,
  };

  busy = true;
  $("bookBtn").disabled = true;
  showMessage("Please wait...", false);

  const r = payMethod === "cash"
    ? await api("POST", "/api/bookings/cash", request)
    : await api("POST", "/api/holds", request);

  busy = false;
  $("bookBtn").disabled = false;

  if (!r.ok) {
    showMessage(r.data.error || "Something went wrong.", true);
    if (r.status === 409) { selection = null; await refresh(); }
    return;
  }

  if (payMethod === "cash") {
    selection = null;
    resetForm();
    showNotice("");
    await refresh();
    showConfirmation({ ...r.data, ball: r.data.ball, bibs: r.data.bibs });
  } else {
    resetForm();
    activeHold = { token: r.data.token, expiresAt: r.data.expiresAt, total: r.data.total, phone };
    selection = null;
    $("payInfo").textContent =
      `A mobile money prompt for K${r.data.payTotal} has been sent to ${phone}. ` +
      `Approve it on your phone to confirm the booking.`;
    $("paymentBox").hidden = false;
    $("confirmation").hidden = true;
    showNotice("");
    updateCountdown();
    await refresh();
  }
});

$("approveBtn").addEventListener("click", async () => {
  if (!activeHold) return;
  setPayButtons(false);
  $("payInfo").textContent = "Confirming payment...";
  const token = activeHold.token;
  const r = await api("POST", `/api/holds/${token}/pay-demo`, { result: "approved" });
  if (!activeHold || activeHold.token !== token) return; // timer already ended it
  endHold();
  if (r.ok) {
    showNotice("");
    await refresh();
    showConfirmation(r.data);
  } else {
    showNotice(r.data.error || "Payment could not be completed. Please try again.");
    await refresh();
  }
});

$("declineBtn").addEventListener("click", async () => {
  if (!activeHold) return;
  const token = activeHold.token;
  endHold();
  await api("POST", `/api/holds/${token}/pay-demo`, { result: "declined" });
  showNotice("Payment failed. The slot has been released.");
  await refresh();
});

$("cancelPayBtn").addEventListener("click", async () => {
  if (!activeHold) return;
  const token = activeHold.token;
  endHold();
  await api("DELETE", `/api/holds/${token}`);
  showNotice("Payment cancelled. The slot has been released.");
  await refresh();
});

$("grid").addEventListener("click", (e) => {
  const cell = e.target.closest("td[data-hour]");
  if (cell) handleSlotClick(Number(cell.dataset.pitch), Number(cell.dataset.hour));
});
$("ballQty").addEventListener("input", () => { if (selection) renderSummary(); });
$("bibsQty").addEventListener("input", () => { if (selection) renderSummary(); });
datePicker.addEventListener("change", async () => {
  selection = null;
  renderGrid();
  await refresh();
});

// ================= MY BOOKING (LOOKUP + RESCHEDULE) =================
let found = null; // { code, phone, booking }

function renderFound(msg, isError) {
  const box = $("foundBox");
  if (!found) {
    box.innerHTML = msg ? `<p class="${isError ? "error" : "ok"}">${msg}</p>` : "";
    return;
  }
  const b = found.booking;
  const p = pitchOf(b.pitchId);
  const statusText = { paid: "Paid", awaiting_cash: "Awaiting cash", expired: "Expired", cancelled: "Cancelled" }[b.status] || b.status;
  let html = `<div class="form-box">
    <p class="code">${b.code}</p>
    <p>${p.name} (${p.size})</p>
    <p>${b.date}, ${formatHour(b.startHour)} to ${formatHour(b.endHour)}</p>
    <p>Status: ${statusText}</p>`;
  if (!b.canMove) html += `<p class="demo-note">${b.moveReason}</p>`;
  else html += `<h3>Move to another day (same pitch, same length)</h3>
    <label>New date <input type="date" id="mvDate" min="${todayStr()}" max="${maxStr()}"></label>
    <label>Start time <select id="mvStart"><option value="">Pick a date first</option></select></label>
    <button id="mvBtn">Move booking</button><p id="mvMsg"></p>`;
  box.innerHTML = html + "</div>";
  if (msg) {
    const note = document.createElement("p");
    note.className = isError ? "error" : "ok";
    note.textContent = msg;
    box.appendChild(note);
  }
  if (b.canMove) {
    $("mvDate").addEventListener("change", fillMoveHours);
    $("mvBtn").addEventListener("click", doMove);
  }
}

async function fillMoveHours() {
  const b = found.booking;
  const date = $("mvDate").value;
  if (!dateOk(date)) {
    $("mvStart").innerHTML = '<option value="">Pick a date within the next 7 days</option>';
    return;
  }
  const r = await api("GET", "/api/availability?date=" + date);
  if ($("mvDate").value !== date) return; // date changed while loading
  const busySlots = (r.ok && Array.isArray(r.data) ? r.data : []).filter(
    // the booking's own slot doesn't block a move on the same day
    (a) => !(date === b.date && a.pitchId === b.pitchId && a.startHour === b.startHour && a.endHour === b.endHour)
  );
  const dur = b.endHour - b.startHour;
  let opts = "";
  for (let h = OPEN_HOUR; h + dur <= CLOSE_HOUR; h++) {
    if (date === b.date && h === b.startHour) continue;
    if (isPast(date, h)) continue;
    const clash = busySlots.some((a) => a.pitchId === b.pitchId && h < a.endHour && h + dur > a.startHour);
    if (!clash) opts += `<option value="${h}">${formatHour(h)} to ${formatHour(h + dur)}</option>`;
  }
  $("mvStart").innerHTML = opts || '<option value="">No free times that day</option>';
}

async function doMove() {
  const msg = $("mvMsg");
  msg.className = "error";
  const date = $("mvDate").value;
  const start = Number($("mvStart").value);
  if (!date || !start) return (msg.textContent = "Pick a date and a start time.");

  $("mvBtn").disabled = true;
  const r = await api("POST", "/api/bookings/reschedule", {
    code: found.code, phone: found.phone, date, startHour: start,
  });
  if (!r.ok) {
    $("mvBtn").disabled = false;
    msg.textContent = r.data.error || "Could not move the booking.";
    return;
  }
  await lookup(found.code, found.phone, "Booking moved.");
  await refresh();
}

async function lookup(code, phone, successMsg) {
  const r = await api("POST", "/api/bookings/lookup", { code, phone });
  if (!r.ok) {
    found = null;
    renderFound(r.data.error || "No booking found.", true);
    return;
  }
  found = { code, phone, booking: r.data };
  renderFound(successMsg || "", false);
}

$("findBtn").addEventListener("click", () => {
  lookup($("findCode").value.trim().toUpperCase(), $("findPhone").value.trim());
});

// ================= TIMERS =================
let ticks = 0;
setInterval(async () => {
  ticks++;
  if (activeHold) {
    if (activeHold.expiresAt <= Date.now()) {
      endHold();
      showNotice("Time ran out. The slot has been released. Please try again.");
      await refresh();
    } else {
      updateCountdown();
    }
  }
  // Pick up other customers' bookings without a page refresh
  if (ticks % 15 === 0 && !document.hidden) await refresh();
}, 1000);

refresh();