-- Krikbuzz Live database schema.
-- Every statement is IF NOT EXISTS, so the app can run this on every start
-- and it is safe on an empty database.

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS matches (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'live',
  seq        INTEGER NOT NULL DEFAULT 0,   -- last sequence number handed out
  cycle      INTEGER NOT NULL DEFAULT 1,   -- how many times the demo match has looped
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per delivery. seq increases per match and never repeats, so a client
-- can ask for "everything after seq N" and get every ball it missed.
CREATE TABLE IF NOT EXISTS balls (
  id             BIGSERIAL PRIMARY KEY,
  match_id       TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq            INTEGER NOT NULL,
  cycle          INTEGER NOT NULL DEFAULT 1,
  innings        INTEGER NOT NULL,
  over_no        INTEGER NOT NULL,
  ball_no        INTEGER NOT NULL,
  legal          BOOLEAN NOT NULL DEFAULT TRUE,
  batter         TEXT NOT NULL,
  bowler         TEXT NOT NULL,
  runs           INTEGER NOT NULL DEFAULT 0,   -- runs scored off this delivery
  extras         INTEGER NOT NULL DEFAULT 0,
  is_wicket      BOOLEAN NOT NULL DEFAULT FALSE,
  wicket_type    TEXT,
  score_runs     INTEGER NOT NULL,
  score_wickets  INTEGER NOT NULL,
  overs_text     TEXT NOT NULL,                -- legal balls only, e.g. "15.3"
  commentary     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (match_id, seq)
);

CREATE INDEX IF NOT EXISTS balls_match_seq_idx ON balls (match_id, seq DESC);

CREATE TABLE IF NOT EXISTS predictions (
  id         SERIAL PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cycle      INTEGER NOT NULL,
  innings    INTEGER NOT NULL,
  over_no    INTEGER NOT NULL,
  bucket     TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points     INTEGER,
  correct    BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- one prediction per fan per over, enforced by the database itself
  UNIQUE (match_id, cycle, user_id, innings, over_no)
);

CREATE INDEX IF NOT EXISTS predictions_match_idx ON predictions (match_id, cycle);

CREATE TABLE IF NOT EXISTS chat_messages (
  id         SERIAL PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_name  TEXT NOT NULL,
  body       TEXT NOT NULL,
  blocked    BOOLEAN NOT NULL DEFAULT FALSE,
  reason     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chat_match_id_idx ON chat_messages (match_id, id DESC);

-- Where the simulator got to, so a restart continues the match instead of
-- starting it over.
CREATE TABLE IF NOT EXISTS sim_state (
  match_id   TEXT PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
  cycle      INTEGER NOT NULL DEFAULT 1,
  plan_index INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Small key/value cache so model output is generated once and reused.
CREATE TABLE IF NOT EXISTS llm_cache (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Counts model calls per day so the free tier is never exceeded.
CREATE TABLE IF NOT EXISTS llm_budget (
  day   DATE PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0
);
