-- Platforms page: personal status tracking for AI-training and local/freelance gig platforms.

CREATE TABLE IF NOT EXISTS platform_statuses (
  id         TEXT PRIMARY KEY CHECK (length(id) >= 1 AND length(id) <= 40),
  status     TEXT NOT NULL CHECK (status IN ('watching', 'applied', 'assessment', 'active', 'dropped')),
  updated_at TEXT NOT NULL CHECK (length(updated_at) = 10)
) STRICT;
