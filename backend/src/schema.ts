/**
 * Schema is applied idempotently at boot (CREATE ... IF NOT EXISTS) under an advisory lock.
 * DB-level CHECK constraints are the *last* line of defence against overselling:
 * even if application logic were wrong, `booked <= capacity` cannot be violated.
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS trucks (
  id          TEXT PRIMARY KEY,
  plate       TEXT NOT NULL,
  origin      TEXT NOT NULL,
  destination TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DEGRADED','BROKEN_DOWN')),
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  eta_minutes INT NOT NULL DEFAULT 120
);

CREATE TABLE IF NOT EXISTS truck_zones (
  id          SERIAL PRIMARY KEY,
  truck_id    TEXT NOT NULL REFERENCES trucks(id),
  temp_class  TEXT NOT NULL CHECK (temp_class IN ('FROZEN','CHILLED')),
  capacity    INT  NOT NULL CHECK (capacity >= 0),
  booked      INT  NOT NULL DEFAULT 0,
  operational BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT zone_not_oversold CHECK (booked >= 0 AND booked <= capacity),
  UNIQUE (truck_id, temp_class)
);

CREATE TABLE IF NOT EXISTS bookings (
  id                TEXT PRIMARY KEY,
  customer          TEXT NOT NULL,
  temp_class        TEXT NOT NULL CHECK (temp_class IN ('FROZEN','CHILLED')),
  pallets           INT  NOT NULL CHECK (pallets > 0),
  origin            TEXT NOT NULL,
  destination       TEXT NOT NULL,
  priority          TEXT NOT NULL DEFAULT 'STANDARD' CHECK (priority IN ('STANDARD','HIGH_VALUE_MEDICAL')),
  spoilage_deadline TIMESTAMPTZ NOT NULL,
  status            TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','RELOCATED')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS allocations (
  id         SERIAL PRIMARY KEY,
  booking_id TEXT NOT NULL REFERENCES bookings(id),
  zone_id    INT  NOT NULL REFERENCES truck_zones(id),
  pallets    INT  NOT NULL CHECK (pallets >= 0),
  status     TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','MOVED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS allocations_zone_active ON allocations(zone_id) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS allocations_booking ON allocations(booking_id);

-- Idempotency: the PRIMARY KEY is the arbiter. Inserted inside the same tx as the booking,
-- so a concurrent duplicate blocks on the unique index until the first request commits.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key          TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response     JSONB,
  status_code  INT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS incidents (
  id         SERIAL PRIMARY KEY,
  truck_id   TEXT NOT NULL REFERENCES trucks(id),
  type       TEXT NOT NULL CHECK (type IN ('COOLING_FAILURE','BREAKDOWN','DELAY')),
  status     TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESCUED')),
  params     JSONB NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- IoT alert storms: at most one OPEN incident per (truck, type)
CREATE UNIQUE INDEX IF NOT EXISTS incidents_one_open ON incidents(truck_id, type) WHERE status = 'OPEN';

CREATE TABLE IF NOT EXISTS rescue_plans (
  id          SERIAL PRIMARY KEY,
  incident_id INT NOT NULL REFERENCES incidents(id),
  strategy    TEXT NOT NULL,
  planner     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED','EXECUTED','SUPERSEDED','STALE')),
  moves       JSONB NOT NULL,
  unresolved  JSONB NOT NULL DEFAULT '[]'::jsonb,
  rationale   JSONB NOT NULL DEFAULT '[]'::jsonb,
  score       DOUBLE PRECISION NOT NULL DEFAULT 0,
  version     INT NOT NULL DEFAULT 1,
  created_by  TEXT NOT NULL,
  decided_by  TEXT,
  decided_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tamper-evident audit trail: each row hashes the previous row's hash (payload stored as the exact hashed text).
CREATE TABLE IF NOT EXISTS audit_log (
  seq       BIGSERIAL PRIMARY KEY,
  ts        TEXT NOT NULL,
  actor     TEXT NOT NULL,
  action    TEXT NOT NULL,
  entity    TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload   TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash      TEXT NOT NULL
);
`;
