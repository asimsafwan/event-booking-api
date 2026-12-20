-- Event Booking System schema. Idempotent: safe to run on every deploy.
-- gen_random_uuid() is core Postgres since 13, so no extension is needed.

DO $$ BEGIN
  CREATE TYPE user_role AS ENUM ('organizer', 'customer');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE event_status AS ENUM ('published', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE booking_status AS ENUM ('confirmed', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  name          text NOT NULL,
  password_hash text NOT NULL,
  role          user_role NOT NULL,
  is_synthetic  boolean NOT NULL DEFAULT false,   -- load-test users: never emailed
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_key ON users (lower(email));

CREATE TABLE IF NOT EXISTS events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organizer_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title           text NOT NULL,
  description     text NOT NULL DEFAULT '',
  venue           text NOT NULL,
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz,
  capacity        integer NOT NULL CHECK (capacity > 0),
  -- Denormalised counter. Kept in step with bookings by the single atomic
  -- UPDATE in the booking path; the CHECK makes overselling impossible for
  -- any writer that decrements it relatively.
  seats_available integer NOT NULL CHECK (seats_available >= 0),
  price_cents     integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  status          event_status NOT NULL DEFAULT 'published',
  version         integer NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (seats_available <= capacity)
);
CREATE INDEX IF NOT EXISTS events_list_idx ON events (starts_at) WHERE status = 'published';
CREATE INDEX IF NOT EXISTS events_organizer_idx ON events (organizer_id);

CREATE TABLE IF NOT EXISTS bookings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id         uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  quantity         integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  unit_price_cents integer NOT NULL,
  status           booking_status NOT NULL DEFAULT 'confirmed',
  idempotency_key  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  cancelled_at     timestamptz
);
CREATE INDEX IF NOT EXISTS bookings_event_idx ON bookings (event_id) WHERE status = 'confirmed';
CREATE INDEX IF NOT EXISTS bookings_user_idx ON bookings (user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS bookings_idempotency_key
  ON bookings (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- One row per change to an event. Gives the fan-out job a stable id to
-- de-duplicate on, and is an audit trail of what customers were told.
CREATE TABLE IF NOT EXISTS event_updates (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id   uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  version    integer NOT NULL,
  changes    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- set once the notification job is on the queue; the sweeper re-publishes
  -- any row still NULL after a couple of minutes (outbox pattern)
  dispatched_at timestamptz
);
CREATE INDEX IF NOT EXISTS event_updates_undispatched_idx ON event_updates (created_at) WHERE dispatched_at IS NULL;
CREATE INDEX IF NOT EXISTS event_updates_event_idx ON event_updates (event_id, created_at DESC);

-- Every email the background jobs handle. dedupe_key makes at-least-once
-- queue delivery send each email exactly once.
CREATE TABLE IF NOT EXISTS email_log (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,             -- booking_confirmation | event_updated
  dedupe_key  text NOT NULL UNIQUE,
  recipient   text NOT NULL,
  user_id     uuid,
  booking_id  uuid,
  event_id    uuid,
  status      text NOT NULL,             -- pending | sent | skipped | failed
  provider_id text,
  error       text,
  attempts    integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_log_booking_idx ON email_log (booking_id);
CREATE INDEX IF NOT EXISTS email_log_event_idx ON email_log (event_id, created_at DESC);
