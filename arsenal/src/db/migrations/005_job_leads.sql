-- Job leads inbox and configurable on-site region filter owned by the local Career Arsenal app.

CREATE TABLE main.job_leads (
  id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('posting', 'linkedin_message', 'onsite')),
  company TEXT NOT NULL,
  role TEXT NOT NULL,
  location TEXT NOT NULL,
  region TEXT NOT NULL,
  source TEXT NOT NULL,
  url TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('new', 'reviewing', 'saved', 'applied', 'dismissed')
  ),
  lane TEXT NOT NULL CHECK (lane IN ('career_track', 'off_target', 'unsorted')),
  remote_ok INTEGER NOT NULL DEFAULT 0 CHECK (remote_ok IN (0, 1)),
  unread INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1)),
  inmail INTEGER NOT NULL DEFAULT 0 CHECK (inmail IN (0, 1)),
  sender_name TEXT NOT NULL DEFAULT '',
  message_preview TEXT NOT NULL DEFAULT '',
  posted_date TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX main.idx_job_leads_kind_status ON job_leads (kind, status, posted_date, id);
CREATE INDEX main.idx_job_leads_updated ON job_leads (updated_at, id);

CREATE TABLE main.job_leads_settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
