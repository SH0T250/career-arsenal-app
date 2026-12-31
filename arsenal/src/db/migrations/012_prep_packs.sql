-- Interview prep packs: metadata, interactive checklist state, and custom notes
-- paired with workspace markdown files at interview-prep/<slug>.md.

CREATE TABLE main.prep_packs (
  application_id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  company TEXT NOT NULL,
  role TEXT NOT NULL,
  file_rel TEXT NOT NULL,
  sources_json TEXT NOT NULL DEFAULT '[]',
  checklist_json TEXT NOT NULL DEFAULT '[]',
  custom_notes TEXT NOT NULL DEFAULT '',
  built_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE INDEX main.idx_prep_packs_updated
  ON prep_packs (updated_at DESC, application_id ASC);
