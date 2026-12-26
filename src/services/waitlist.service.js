import { query } from "../config/db.js";
import { getBusiness, localToUTC, bookAppointment } from "./appointment.service.js";
import { sendWhatsAppText } from "./whatsapp.service.js";

const NOTIFY_LIMIT = 5; // how many waiters get pinged per opening, oldest first

// pg parses a DATE column into a Date built from local calendar components, not UTC —
// so .toISOString() can shift the day on hosts west of UTC. Read the components back
// directly instead.
function pgDateToYMD(value) {
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return value;
}

// ─── Join the waitlist (no slots were available for the requested date) ──────
export async function addToWaitlist({ businessId, staffId, serviceId, customerPhone, customerName, requestedDate }) {
  // Don't duplicate an existing active entry for the same customer/staff/date.
  const { rows: existing } = await query(
    `SELECT * FROM waitlist
      WHERE business_id = $1 AND staff_id = $2 AND requested_date = $3
        AND customer_phone = $4 AND status IN ('waiting', 'notified')`,
    [businessId, staffId, requestedDate, customerPhone],
  );
  if (existing[0]) return existing[0];

  const { rows } = await query(
    `INSERT INTO waitlist (business_id, staff_id, service_id, customer_phone, customer_name, requested_date)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [businessId, staffId, serviceId, customerPhone, customerName, requestedDate],
  );
  return rows[0];
}

// ─── Dashboard: list active waitlist entries ──────────────────────────────────
export async function getActiveWaitlist(businessId) {
  const { rows } = await query(
    `SELECT w.*, st.name AS staff_name, sv.name AS service_name
       FROM waitlist w
       LEFT JOIN staff st ON st.id = w.staff_id
       LEFT JOIN services sv ON sv.id = w.service_id
      WHERE w.business_id = $1 AND w.status IN ('waiting', 'notified')
      ORDER BY w.created_at ASC`,
    [businessId],
  );
  return rows;
}

export async function removeFromWaitlist(id, businessId) {
  const { rowCount } = await query(
    `UPDATE waitlist SET status = 'cancelled' WHERE id = $1 AND business_id = $2 AND status IN ('waiting', 'notified')`,
    [id, businessId],
  );
  return rowCount > 0;
}

// ─── A confirmed slot just opened up — ping waiters for that staff/date ──────
// Call this right after an appointment is cancelled. First reply wins ("BOOK").
export async function notifyWaitlistOnOpening({ businessId, staffId, date, time, durationMinutes }) {
  if (!staffId) return 0;
  const { rows: waiters } = await query(
    `SELECT * FROM waitlist
      WHERE business_id = $1 AND staff_id = $2 AND requested_date = $3 AND status = 'waiting'
      ORDER BY created_at ASC
      LIMIT $4`,
    [businessId, staffId, date, NOTIFY_LIMIT],
  );
  if (!waiters.length) return 0;

  const business = await getBusiness(businessId);
  const tz = business?.timezone || "Asia/Kolkata";
  const when = localToUTC(date, time, tz);
  const dateLabel = when.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: tz });
  const timeLabel = when.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: tz });

  let notified = 0;
  for (const w of waiters) {
    await query(
      `UPDATE waitlist
          SET status = 'notified', notified_at = NOW(), notified_time = $2, notified_duration_minutes = $3
        WHERE id = $1`,
      [w.id, time, durationMinutes],
    );
    try {
      await sendWhatsAppText(
        w.customer_phone,
        `Good news! A slot just opened up at *${business?.name || "our business"}* on *${dateLabel}* at *${timeLabel}*.\n\nReply *BOOK* now to grab it — first reply wins!`,
        businessId,
      );
      notified += 1;
    } catch (err) {
      console.error(`[Waitlist] Failed to notify ${w.customer_phone}:`, err.message);
    }
  }
  return notified;
}

// ─── Customer replies "BOOK" — first one wins, atomically ─────────────────────
// Returns { appointment, staffName, serviceName } or null if there was nothing
// to claim / it was already taken by someone else.
export async function claimWaitlistSlot(customerPhone, businessId) {
  const { rows } = await query(
    `UPDATE waitlist
        SET status = 'booked'
      WHERE id = (
        SELECT id FROM waitlist
         WHERE customer_phone = $1 AND business_id = $2 AND status = 'notified'
         ORDER BY notified_at DESC
         LIMIT 1
      )
      RETURNING *`,
    [customerPhone, businessId],
  );
  const entry = rows[0];
  if (!entry) return null;

  const { rows: joined } = await query(
    `SELECT st.name AS staff_name, sv.name AS service_name
       FROM waitlist w
       LEFT JOIN staff st ON st.id = w.staff_id
       LEFT JOIN services sv ON sv.id = w.service_id
      WHERE w.id = $1`,
    [entry.id],
  );
  const { staff_name: staffName, service_name: serviceName } = joined[0] || {};

  try {
    const appointment = await bookAppointment({
      businessId,
      staffId: entry.staff_id,
      serviceId: entry.service_id,
      customerPhone: entry.customer_phone,
      customerName: entry.customer_name,
      date: pgDateToYMD(entry.requested_date),
      time: entry.notified_time,
      durationMinutes: entry.notified_duration_minutes || 30,
      notes: "Booked from waitlist",
    });
    return { appointment, staffName, serviceName };
  } catch (err) {
    // Someone else grabbed it first via the dashboard, or it's otherwise gone.
    await query(`UPDATE waitlist SET status = 'expired' WHERE id = $1`, [entry.id]);
    return null;
  }
}

// ─── Convenience: notify waiters right after a cancellation, from the row ────
// Pass the row returned by cancelAppointment / cancelAppointmentById.
export async function notifyWaitlistForCancelledAppointment(appt) {
  if (!appt) return 0;
  const business = await getBusiness(appt.business_id);
  const tz = business?.timezone || "Asia/Kolkata";
  const when = new Date(appt.scheduled_at);
  const date = when.toLocaleDateString("en-CA", { timeZone: tz });
  const time = when.toLocaleTimeString("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false });
  return notifyWaitlistOnOpening({
    businessId: appt.business_id,
    staffId: appt.staff_id,
    date,
    time,
    durationMinutes: appt.duration_minutes,
  });
}

// ─── Does this phone currently have a slot waiting to be claimed? ────────────
export async function hasNotifiedWaitlistEntry(customerPhone, businessId) {
  const { rows } = await query(
    `SELECT id FROM waitlist WHERE customer_phone = $1 AND business_id = $2 AND status = 'notified' LIMIT 1`,
    [customerPhone, businessId],
  );
  return !!rows[0];
}
