-- Ready to Send: local-first review queue for teed-up application packets,
-- user decisions, Approve All undo snapshots, and Career Costs tracking.
-- User decisions live in ready_decisions so packet updates never overwrite them.
-- Nothing in this module sends email, submits applications, or opens network connections.

CREATE TABLE main.ready_packets (
  row_num INTEGER PRIMARY KEY NOT NULL CHECK (row_num >= 1),
  packet_id TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  company TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  pay TEXT NOT NULL DEFAULT '',
  fit REAL,
  reason TEXT NOT NULL DEFAULT '',
  apply_url TEXT NOT NULL DEFAULT '',
  apply_label TEXT NOT NULL DEFAULT 'Open apply page',
  resume_file TEXT NOT NULL DEFAULT '',
  cover_file TEXT NOT NULL DEFAULT '',
  no_cover_note TEXT NOT NULL DEFAULT '',
  notes_json TEXT NOT NULL DEFAULT '[]',
  default_decision TEXT NOT NULL DEFAULT '' CHECK (default_decision IN ('', 'approve', 'skip', 'hold')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX main.idx_ready_packets_order
  ON ready_packets(sort_order ASC, row_num ASC);

CREATE TABLE main.ready_sequence (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  next_row INTEGER NOT NULL DEFAULT 1 CHECK (next_row >= 1)
) STRICT;

CREATE TABLE main.ready_decisions (
  row_num INTEGER PRIMARY KEY NOT NULL CHECK (row_num >= 1),
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'skip', 'hold', 'none')),
  decided_at TEXT NOT NULL,
  bulk_tag TEXT NOT NULL DEFAULT '',
  packet_sig TEXT NOT NULL DEFAULT ''
) STRICT;

CREATE TABLE main.ready_approve_all_undo (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  stamped_at TEXT NOT NULL,
  changed_json TEXT NOT NULL
) STRICT;

CREATE TABLE main.ready_career_costs (
  id TEXT PRIMARY KEY NOT NULL,
  service TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL CHECK (amount >= 0),
  tax REAL NOT NULL DEFAULT 0 CHECK (tax >= 0),
  next_amount REAL,
  last_charge TEXT NOT NULL DEFAULT '',
  next_charge TEXT NOT NULL DEFAULT '',
  next_charge_kind TEXT NOT NULL DEFAULT 'estimate' CHECK (next_charge_kind IN ('stated', 'estimate')),
  next_amount_kind TEXT NOT NULL DEFAULT 'estimate' CHECK (next_amount_kind IN ('stated', 'estimate')),
  cycle TEXT NOT NULL CHECK (cycle IN ('monthly', 'annual')),
  category TEXT NOT NULL DEFAULT 'career' CHECK (category IN ('career', 'tools')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'canceled')),
  notes TEXT NOT NULL DEFAULT '',
  source_date TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
) STRICT;
