-- Platforms page: personal status tracking for AI-training and local/freelance gig platforms.

CREATE TABLE IF NOT EXISTS platform_statuses (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('watching', 'applied', 'assessment', 'active', 'dropped')),
  updated_at TEXT NOT NULL
);
