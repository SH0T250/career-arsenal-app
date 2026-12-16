-- A lookup table for documents in the search index.
-- The FTS5 table from 001_init.sql keeps doc_type and doc_id as UNINDEXED
-- columns, so finding one document there means reading every row. This table
-- has a real index on (doc_type, doc_id) and gives each document the rowid it
-- uses in search_index, so replacing or removing one document is a direct
-- lookup. It is also the place the type filter and the returned ids come from.
-- Every table is named with main. so a temporary table of the same name cannot take its place.
CREATE TABLE main.search_docs (
  id INTEGER PRIMARY KEY,
  doc_type TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  UNIQUE (doc_type, doc_id)
) STRICT;

-- An id that holds a NUL character cannot be read back whole (SQLite hands
-- text back cut at the NUL), so such a row could be shown under the wrong id.
-- New ids with a NUL are refused, and any old row with one is dropped here.
-- The index is only a copy built from files, so it can be rebuilt.
-- instr on text sees the NUL in UTF-8 and in both UTF-16 database encodings.
DELETE FROM main.search_index WHERE instr(doc_id, char(0)) > 0;

-- Documents indexed before this step keep their rowid.
INSERT INTO main.search_docs (id, doc_type, doc_id)
SELECT rowid, doc_type, doc_id FROM main.search_index;
