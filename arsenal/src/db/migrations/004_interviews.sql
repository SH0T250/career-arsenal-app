-- Interviews schedule and follow-up tracker owned by the local Career Arsenal app.

CREATE TABLE main.interviews (
  id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  application_id TEXT,
  company TEXT NOT NULL,
  role TEXT NOT NULL,
  round TEXT NOT NULL,
  interview_date TEXT NOT NULL,
  interview_time TEXT,
  duration_minutes INTEGER,
  location TEXT NOT NULL,
  calendar_url TEXT,
  meeting_url TEXT,
  outcome TEXT NOT NULL CHECK (
    outcome IN ('scheduled', 'awaiting_outcome', 'passed', 'rejected', 'cancelled')
  ),
  follow_up_date TEXT,
  notes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX main.idx_interviews_date_time ON interviews (interview_date, interview_time, id);
CREATE INDEX main.idx_interviews_application_id ON interviews (application_id);
CREATE INDEX main.idx_interviews_outcome ON interviews (outcome);
