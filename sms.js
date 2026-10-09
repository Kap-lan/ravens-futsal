// SMS_MODE=demo (default) prints messages in the terminal instead of sending them.
const SMS_MODE = process.env.SMS_MODE || "demo";

function fmtHour(h) {
  return (h % 12 === 0 ? 12 : h % 12) + (h >= 12 ? "pm" : "am");
}

// 0971234567 -> 260971234567
function toIntl(phone) {
  return "260" + String(phone).replace(/^0/, "");
}

// Plain characters only (no emojis or accents), so it stays one 160-character SMS
function buildText(b) {
  const where = `Pitch ${b.pitchId}, ${b.date}, ${fmtHour(b.startHour)}-${fmtHour(b.endHour)}`;
  const last = b.endHour - 1;
  const playEnds = `${last % 12 === 0 ? 12 : last % 12}:55${last >= 12 ? "pm" : "am"}`;

  if (b.status === "paid") {
    return `Ravens Futsal: CONFIRMED. Code ${b.code}. ${where}. Play ends ${playEnds}. Paid K${b.total + (b.fee || 0)}. Show code at venue.`;
  }
  // cash reservation: must be paid 30 minutes before kickoff
  const deadline = `${(b.startHour - 1) % 12 === 0 ? 12 : (b.startHour - 1) % 12}:30${b.startHour - 1 >= 12 ? "pm" : "am"}`;
  return `Ravens Futsal: RESERVED. Code ${b.code}. ${where}. Pay K${b.total} cash by ${deadline} or the slot is released.`;
}

async function sendSms(phone, text) {
  if (SMS_MODE === "demo") {
    console.log(`\n[SMS demo] To ${toIntl(phone)} (${text.length} chars):\n${text}\n`);
    return { ok: true };
  }
  // Real provider goes here later: call their API with toIntl(phone) and text.
  console.log("SMS provider not set up yet.");
  return { ok: false };
}

// Fire and forget: a failed SMS must never break a booking
function sendBookingSms(phone, booking) {
  if (!phone) return;
  sendSms(phone, buildText(booking)).catch((e) => console.log("SMS failed:", e.message));
}

module.exports = { sendBookingSms };