-- Learn page tables: learning paths, steps, certification statuses, and awesome index cache.
-- User-editable state lives in SQLite; legacy data/learning-path.json is imported once if present.

CREATE TABLE learn_topics (
  id         TEXT PRIMARY KEY CHECK (length(id) >= 1 AND length(id) <= 60),
  name       TEXT NOT NULL CHECK (length(name) >= 1 AND length(name) <= 80),
  why        TEXT NOT NULL DEFAULT '' CHECK (length(why) <= 160),
  added_at   TEXT NOT NULL CHECK (length(added_at) >= 10),
  sort_order INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE learn_steps (
  topic_id   TEXT NOT NULL REFERENCES learn_topics(id) ON DELETE CASCADE,
  id         TEXT NOT NULL CHECK (length(id) >= 1 AND length(id) <= 20),
  title      TEXT NOT NULL CHECK (length(title) >= 1 AND length(title) <= 200),
  url        TEXT NOT NULL DEFAULT '' CHECK (length(url) <= 2048),
  kind       TEXT NOT NULL CHECK (kind IN ('course', 'reading', 'project', 'practice', 'exam', 'setup')),
  done_at    TEXT CHECK (done_at IS NULL OR length(done_at) = 10),
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (topic_id, id)
) STRICT;

CREATE INDEX idx_learn_steps_topic_order ON learn_steps(topic_id, sort_order);

CREATE TABLE learn_cert_statuses (
  cert_id    TEXT PRIMARY KEY CHECK (length(cert_id) >= 1 AND length(cert_id) <= 60),
  status     TEXT NOT NULL CHECK (status IN ('planned', 'studying', 'booked', 'passed')),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 10)
) STRICT;

CREATE TABLE learn_awesome_cache (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  fetched_at TEXT,
  source     TEXT NOT NULL DEFAULT '',
  lists_json TEXT NOT NULL DEFAULT '[]'
) STRICT;
