-- Applications index built from data/applications.md, data/status-log.tsv, and reports/.
-- Everything here is a rebuildable copy; the files in the data root remain the source of truth.

CREATE TABLE main.applications (
  -- Stable public id: the tracker number as text, or "num~hash" for duplicates.
  id TEXT PRIMARY KEY NOT NULL,
  -- Content alias "num~hash", so an old duplicate link still finds a row that became unique.
  alias TEXT NOT NULL,
  num INTEGER NOT NULL,
  line_no INTEGER NOT NULL,
  date TEXT NOT NULL,
  company TEXT NOT NULL,
  via TEXT NOT NULL,
  role TEXT NOT NULL,
  location TEXT NOT NULL,
  url TEXT NOT NULL,
  score_text TEXT NOT NULL,
  score REAL,
  status_raw TEXT NOT NULL,
  status_id TEXT,
  pdf_ready INTEGER NOT NULL,
  report_numbers TEXT NOT NULL,
  report_file TEXT,
  -- Report link as written in the tracker, used to keep a stored copy on a read error.
  report_link TEXT,
  -- Link target of the report cell, used to match a stored copy on a read error.
  report_target TEXT,
  -- Report text as read at sync time, so detail never reads the disk.
  report_text TEXT,
  notes TEXT NOT NULL,
  applied_date TEXT,
  applied_date_approx INTEGER NOT NULL,
  duplicate_num INTEGER NOT NULL,
  search_doc_id TEXT NOT NULL
) STRICT;

CREATE INDEX main.idx_applications_num ON applications (num);
CREATE INDEX main.idx_applications_alias ON applications (alias);
CREATE INDEX main.idx_applications_status_id ON applications (status_id);
CREATE INDEX main.idx_applications_applied_date ON applications (applied_date);
CREATE INDEX main.idx_applications_score ON applications (score);

CREATE TABLE main.status_events (
  id INTEGER PRIMARY KEY,
  num INTEGER NOT NULL,
  date TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  source TEXT NOT NULL,
  note TEXT NOT NULL,
  line_no INTEGER NOT NULL
) STRICT;

CREATE INDEX main.idx_status_events_num ON status_events (num, line_no);
