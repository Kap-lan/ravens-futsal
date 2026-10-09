const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
const toDateString = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => toDateString(new Date());
const formatHour = (h) => (h % 12 === 0 ? 12 : h % 12) + (h >= 12 ? "pm" : "am");
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const pitches = [
  { id: 1, name: "Pitch 1", size: "5-a-side" },
  { id: 2, name: "Pitch 2", size: "5-a-side" },
  { id: 3, name: "Pitch 3", size: "7-a-side" },
];
const pitchOf = (id) => pitches.find((p) => p.id === id);
const OPEN_HOUR = 7;
const CLOSE_HOUR = 21;

// The login token lives in sessionStorage: cleared when the tab closes
let token = sessionStorage.getItem("futsalBook.token") || "";
let managerName = "";

async function api(method, url, body) {
  try {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch (e) {}
    if (res.status === 401 && token) { logoutLocal("Session ended. Please sign in again."); }
    return { ok: res.ok, status: res.status, data: data === null ? {} : data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: "Cannot reach the server." } };
  }
}

function logoutLocal(message) {
  token = "";
  managerName = "";
  sessionStorage.removeItem("futsalBook.token");
  $("mgrPanel").hidden = true;
  $("mgrLogin").hidden = false;
  $("loginMsg").textContent = message || "";
}

// ---------- LOGIN ----------
async function showPanel() {
  $("mgrLogin").hidden = true;
  $("mgrPanel").hidden = false;
  $("mgrWho").textContent = managerName;
  await render();
}

$("loginBtn").addEventListener("click", async () => {
  $("loginBtn").disabled = true;
  const r = await api("POST", "/api/manager/login", {
    username: $("mgrUser").value, password: $("mgrPass").value,
  });
  $("loginBtn").disabled = false;
  if (!r.ok) {
    $("loginMsg").textContent = r.data.error || "Login failed.";
    return;
  }
  token = r.data.token;
  managerName = r.data.name;
  sessionStorage.setItem("futsalBook.token", token);
  $("mgrPass").value = "";
  $("loginMsg").textContent = "";
  await showPanel();
});
$("mgrPass").addEventListener("keydown", (e) => { if (e.key === "Enter") $("loginBtn").click(); });
$("mgrUser").addEventListener("keydown", (e) => { if (e.key === "Enter") $("mgrPass").focus(); });

$("logoutBtn").addEventListener("click", async () => {
  await api("POST", "/api/manager/logout");
  logoutLocal("");
});

// ---------- DATE NAVIGATION ----------
const mgrDate = $("mgrDate");
mgrDate.value = todayStr();

function shiftDay(n) {
  const [y, m, d] = (mgrDate.value || todayStr()).split("-").map(Number);
  mgrDate.value = toDateString(new Date(y, m - 1, d + n));
  render();
}
$("prevDay").addEventListener("click", () => shiftDay(-1));
$("nextDay").addEventListener("click", () => shiftDay(1));
$("todayBtn").addEventListener("click", () => { mgrDate.value = todayStr(); render(); });
mgrDate.addEventListener("change", render);

// ---------- DATA + RENDER ----------
let bookings = [];

const isLive = (b) => b.status !== "cancelled" && b.status !== "expired";
const statusText = (b) =>
  ({ paid: "Paid", awaiting_cash: "Awaiting cash", blocked: "Closed", cancelled: "Cancelled", expired: "Expired" }[b.status] || b.status);

function extrasText(b) {
  const parts = [];
  if (b.ball > 0) parts.push(`Ball x${b.ball}`);
  if (b.bibs > 0) parts.push(`Bibs x${b.bibs}`);
  return parts.length ? parts.join(", ") : "";
}

function statsHtml() {
  const real = bookings.filter((b) => b.status === "paid" || b.status === "awaiting_cash");
  const paid = bookings.filter((b) => b.status === "paid");
  const awaiting = bookings.filter((b) => b.status === "awaiting_cash");
  const sum = (list) => list.reduce((t, b) => t + b.total + (b.fee || 0), 0);
  return `
    <div class="stat"><span>Bookings</span><strong>${real.length}</strong></div>
    <div class="stat good"><span>Collected</span><strong>K${sum(paid)}</strong></div>
    <div class="stat warn"><span>Cash to collect</span><strong>K${sum(awaiting)}</strong></div>`;
}

function gridHtml() {
  let h = "<table><tr><th>Time</th>";
  pitches.forEach((p) => { h += `<th>${p.name}<br>${p.size}</th>`; });
  h += "</tr>";
  for (let hour = OPEN_HOUR; hour < CLOSE_HOUR; hour++) {
    h += `<tr><td>${formatHour(hour)} - ${formatHour(hour + 1)}</td>`;
    pitches.forEach((p) => {
      const b = bookings.find((x) => isLive(x) && x.pitchId === p.id && hour >= x.startHour && hour < x.endHour);
      if (!b) h += `<td class="free">Free</td>`;
      else if (b.status === "blocked") h += `<td class="blocked">Closed: ${esc(b.customerName)}</td>`;
      else h += `<td class="${b.status === "awaiting_cash" ? "awaiting" : "booked"}">${esc(b.customerName)}<br><small>${esc(b.code)}</small></td>`;
    });
    h += "</tr>";
  }
  return h + "</table>";
}

function listHtml() {
  const list = bookings.filter((b) => b.status !== "cancelled");
  if (!list.length) return '<div class="empty">No bookings for this date yet.</div>';
  return list.map((b) => {
    let actions = "";
    if (b.status === "awaiting_cash") actions += `<button class="act-paid" data-action="paid" data-id="${b.id}">Mark cash paid</button>`;
    if (b.status !== "expired") actions += `<button class="ghost act-cancel" data-action="cancel" data-id="${b.id}">${b.status === "blocked" ? "Remove" : "Cancel"}</button>`;
    const extras = extrasText(b);
    const method = b.paymentMethod === "cash" ? "Cash" : b.paymentMethod === "mobile_money" ? "Mobile money" : "";
    return `
    <div class="bk s-${b.status}">
      <div class="bk-time">
        <strong>${formatHour(b.startHour)}</strong>
        <span>to ${formatHour(b.endHour)}</span>
      </div>
      <div class="bk-main">
        <div class="bk-top">
          <span class="bk-name">${esc(b.customerName)}</span>
          <span class="pill p-${b.status}">${statusText(b)}</span>
        </div>
        <div class="bk-meta">${esc(pitchOf(b.pitchId).name)} &middot; ${esc(b.customerPhone || "no phone")} &middot; <b>${esc(b.code)}</b></div>
        ${extras ? `<div class="bk-meta">${extras}</div>` : ""}
        <div class="bk-meta">${b.status === "blocked" ? "" :`K${b.total + b.fee}${b.fee ? " (incl. K" + b.fee + " fee)" : ""}${method ? " &middot; " + method : ""} &middot; `}taken by ${esc(b.takenBy || "-")}</div>
        ${actions ? `<div class="bk-actions">${actions}</div>` : ""}
      </div>
    </div>`;
  }).join("");
}

function summaryHtml(data) {
  const byPerson = {};
  data.rows.forEach((r) => {
    const o = byPerson[r.collected_by] || (byPerson[r.collected_by] = { n: 0, cash: 0, mm: 0, fees: 0 });
    o.n += r.n;
    o.fees += r.fees || 0;
    if (r.payment_method === "cash") o.cash += r.amount; else o.mm += r.amount;
  });
  const names = Object.keys(byPerson);
  let h = "";
  if (!names.length) {
    h += '<div class="empty">No paid bookings for this date.</div>';
  } else {
    h += "<table><tr><th>Collected by</th><th>Bookings</th><th>Cash</th><th>Mobile money</th><th>Booking fees</th><th>Total</th></tr>";
    let n = 0, cash = 0, mm = 0, fees = 0;
    names.forEach((w) => {
      const o = byPerson[w];
      n += o.n; cash += o.cash; mm += o.mm; fees += o.fees;
      h += `<tr><td>${esc(w)}</td><td>${o.n}</td><td>K${o.cash}</td><td>K${o.mm}</td><td>K${o.fees}</td><td>K${o.cash + o.mm + o.fees}</td></tr>`;
    });
    h += `<tr><th>All</th><th>${n}</th><th>K${cash}</th><th>K${mm}</th><th>K${fees}</th><th>K${cash + mm + fees}</th></tr></table>`;
  }
  if (data.cancelledAfterPayment.length) {
    h += "<h3>Cancelled after payment</h3><table><tr><th>Code</th><th>Amount</th><th>Method</th><th>Collected by</th><th>Cancelled by</th></tr>";
    data.cancelledAfterPayment.forEach((r) => {
      h += `<tr><td>${esc(r.code)}</td><td>K${r.total}</td><td>${esc(r.payment_method)}</td><td>${esc(r.collected_by || "Online")}</td><td>${esc(r.cancelled_by || "-")}</td></tr>`;
    });
    h += "</table>";
  }
  return h;
}

let renderSeq = 0;
async function render() {
  if (!token) return;
  const date = mgrDate.value;
  if (!date) return;
  const seq = ++renderSeq;
  const [b, s] = await Promise.all([
    api("GET", "/api/manager/bookings?date=" + date),
    api("GET", "/api/manager/summary?date=" + date),
  ]);
  if (seq !== renderSeq || !token) return;
  if (!b.ok || !s.ok) {
    $("mgrError").textContent = (b.data && b.data.error) || (s.data && s.data.error) || "Could not load data.";
    return;
  }
  $("mgrError").textContent = "";
  bookings = b.data;
  $("mgrStats").innerHTML = statsHtml();
  $("mgrGrid").innerHTML = gridHtml();
  $("mgrList").innerHTML = listHtml();
  $("mgrSummary").innerHTML = summaryHtml(s.data);
}

$("mgrList").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const id = btn.dataset.id;
  if (btn.dataset.action === "cancel") {
    const b = bookings.find((x) => x.id === Number(id));
    const q = b && b.status === "blocked" ? "Remove this block?" : "Cancel this booking? No refund is issued automatically.";
    if (!confirm(q)) return;
  }
  btn.disabled = true;
  const r = await api("POST", `/api/manager/bookings/${id}/${btn.dataset.action === "paid" ? "paid" : "cancel"}`);
  if (!r.ok) alert(r.data.error || "Something went wrong.");
  await render();
});

// ---------- WALK-INS ----------
pitches.forEach((p) => { $("wiPitch").innerHTML += `<option value="${p.id}">${p.name} (${p.size})</option>`; });
for (let h = OPEN_HOUR; h < CLOSE_HOUR; h++) $("wiStart").innerHTML += `<option value="${h}">${formatHour(h)}</option>`;
for (let h = OPEN_HOUR + 1; h <= CLOSE_HOUR; h++) $("wiEnd").innerHTML += `<option value="${h}">${formatHour(h)}</option>`;
$("wiEnd").value = OPEN_HOUR + 1;

$("wiAdd").addEventListener("click", async () => {
  const msg = $("wiMsg");
  msg.className = "error";
  const start = Number($("wiStart").value);
  const end = Number($("wiEnd").value);
  if (end <= start) return (msg.textContent = "End time must be after start time.");

  $("wiAdd").disabled = true;
  const r = await api("POST", "/api/manager/bookings", {
    pitchId: Number($("wiPitch").value), date: mgrDate.value,
    startHour: start, endHour: end,
    name: $("wiName").value, phone: $("wiPhone").value, type: $("wiType").value,
    ball: Number($("wiBall").value) || 0, bibs: Number($("wiBibs").value) || 0,
  });
  $("wiAdd").disabled = false;

  if (!r.ok) return (msg.textContent = r.data.error || "Could not add.");
  ["wiName", "wiPhone"].forEach((id) => { $(id).value = ""; });
  $("wiBall").value = 0;
  $("wiBibs").value = 0;
  msg.className = "ok";
  msg.textContent = "Added.";
  await render();
});

// ---------- START + AUTO REFRESH ----------
setInterval(() => { if (token && !document.hidden) render(); }, 20000);

(async function init() {
  if (!token) return;
  const r = await api("GET", "/api/manager/me");
  if (r.ok) { managerName = r.data.name; await showPanel(); }
})();