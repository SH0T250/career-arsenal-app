-- Email sweep log and metadata owned by the local Career Arsenal app.

CREATE TABLE main.email_sweep_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  scanned_at TEXT,
  labels_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE main.email_sweep_items (
  id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('action', 'reply', 'confirmation', 'outreach', 'gig')),
  app_num INTEGER CHECK (app_num IS NULL OR app_num >= 1),
  event_date TEXT,
  who TEXT NOT NULL DEFAULT '',
  firm TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  reply_kind TEXT NOT NULL DEFAULT '' CHECK (
    reply_kind IN ('', 'interview', 'rejection', 'recruiter', 'other')
  ),
  outreach_state TEXT NOT NULL DEFAULT '' CHECK (
    outreach_state IN ('', 'awaiting_you', 'replied', 'you_sent', 'none')
  ),
  confirm_state TEXT NOT NULL DEFAULT '' CHECK (confirm_state IN ('', 'ok', 'gap')),
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX main.idx_email_sweep_items_kind ON email_sweep_items (kind, event_date, id);
CREATE INDEX main.idx_email_sweep_items_app_num ON email_sweep_items (app_num, kind);
CREATE INDEX main.idx_email_sweep_items_updated ON email_sweep_items (updated_at, id);
CREATE UNIQUE INDEX main.idx_email_sweep_confirm_app
  ON email_sweep_items (app_num)
  WHERE kind = 'confirmation' AND app_num IS NOT NULL;
