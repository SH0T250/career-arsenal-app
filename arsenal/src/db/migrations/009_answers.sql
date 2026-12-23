-- Answers page (answer bank): saved answers, agent-logged questions needing
-- review or an answer, and hidden learned-question keys.
-- Standing answers are read from config/profile.yml and learned questions are
-- harvested from reports/*.md at read time.

CREATE TABLE main.answer_entries (
  id TEXT PRIMARY KEY NOT NULL,
  question TEXT NOT NULL,
  topic TEXT,
  answer TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('saved', 'needed', 'review')),
  source TEXT NOT NULL CHECK (source IN ('user', 'agent')),
  where_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX main.idx_answer_entries_status_updated
  ON answer_entries(status ASC, updated_at DESC, id ASC);

CREATE TABLE main.answer_hidden_keys (
  key TEXT PRIMARY KEY NOT NULL,
  hidden_at TEXT NOT NULL
) STRICT;
