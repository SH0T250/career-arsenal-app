-- Action Queue items: things only the user can unblock (a key, a yes, a login).
-- Shown as a strip on every page (expanded on War Room desktop, one-line peek elsewhere).
-- Check off moves an item to Completed without deleting it; Restore brings it back.
-- Optional auto_rule lets stale-sweep or source-health items close themselves automatically.

CREATE TABLE action_queue_items (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  added_date TEXT NOT NULL,
  by_label TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  auto_rule TEXT NOT NULL DEFAULT '' CHECK (auto_rule IN ('', 'mail-sweep', 'source-health')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed', 'closed')),
  prev_status TEXT NOT NULL DEFAULT '',
  done_at TEXT,
  checked_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_action_queue_status_created
  ON action_queue_items(status, created_at DESC);
