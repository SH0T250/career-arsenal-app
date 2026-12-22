-- Action Queue items: things only the user can unblock (a key, a yes, a login).
-- Shown as a strip on every page (expanded on War Room desktop, one-line peek elsewhere).
-- Check off moves an item to Completed without deleting it; Restore brings it back.
-- Optional auto_rule lets stale-sweep items hide themselves at read time when Email Sweep is fresh.

CREATE TABLE main.action_queue_items (
  id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  added_date TEXT NOT NULL,
  by_label TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  auto_rule TEXT NOT NULL DEFAULT '' CHECK (auto_rule IN ('', 'mail-sweep')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed', 'closed')),
  prev_status TEXT NOT NULL DEFAULT '' CHECK (prev_status IN ('', 'open', 'done', 'dismissed', 'closed')),
  done_at TEXT,
  checked_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX main.idx_action_queue_created
  ON action_queue_items(created_at ASC, id ASC);
