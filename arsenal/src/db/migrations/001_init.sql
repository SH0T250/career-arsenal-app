-- Career Arsenal local index, first schema.
-- Everything here is built from the data root's files and can be rebuilt.
-- The engine's files stay the source of truth.

-- Small settings and markers, for example the time of the last index build.
CREATE TABLE meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT;

-- Full-text search across documents such as reports, notes and job leads.
-- doc_type and doc_id say where a row came from; only title and body are searched.
-- unicode61 with remove_diacritics 2 lets "resume" find "résumé".
CREATE VIRTUAL TABLE search_index USING fts5(
  doc_type UNINDEXED,
  doc_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
