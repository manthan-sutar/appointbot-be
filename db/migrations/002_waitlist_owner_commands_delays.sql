-- Waitlist auto-fill, owner WhatsApp admin commands, and staff "running late" alerts.
-- Run after schema.sql (and 001_business_calendar_exceptions.sql) on existing databases:
--   psql $DATABASE_URL -f db/migrations/002_waitlist_owner_commands_delays.sql

-- Customers waiting for a slot to open up on a given date (per staff member).
CREATE TABLE IF NOT EXISTS waitlist (
  id                          SERIAL PRIMARY KEY,
  business_id                 INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  staff_id                    INTEGER REFERENCES staff(id) ON DELETE CASCADE,
  service_id                  INTEGER REFERENCES services(id) ON DELETE SET NULL,
  customer_phone              TEXT NOT NULL,
  customer_name               TEXT,
  requested_date               DATE NOT NULL,
  status                      TEXT NOT NULL DEFAULT 'waiting'
                                 CHECK (status IN ('waiting', 'notified', 'booked', 'expired', 'cancelled')),
  notified_at                 TIMESTAMPTZ,
  notified_time               TEXT,
  notified_duration_minutes   INTEGER,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_waitlist_lookup
  ON waitlist (business_id, staff_id, requested_date, status);
CREATE INDEX IF NOT EXISTS idx_waitlist_phone_status
  ON waitlist (customer_phone, business_id, status);

-- Owner's personal WhatsApp number, for admin commands sent to the same bot number.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS owner_whatsapp_phone TEXT;

-- Staff "running late" state, used for leave-now delay alerts to upcoming patients.
ALTER TABLE staff ADD COLUMN IF NOT EXISTS delay_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS delay_set_at TIMESTAMPTZ;
