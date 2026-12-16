import { z } from "zod";
import type { Database } from "./database.ts";

/**
 * Full-text search over the search_index table from 001_init.sql.
 * Rows are copies of documents that live as files in the data root.
 */

export const searchDocumentSchema = z.object({
  /** A short kind label such as "report" or "lead". */
  docType: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "docType is a short lowercase label"),
  /** Stable id within its type, for example a path relative to the data root. */
  docId: z.string().trim().min(1).max(1024),
  title: z.string().max(1000),
  body: z.string().max(5_000_000),
});

export type SearchDocument = z.input<typeof searchDocumentSchema>;

export const searchQuerySchema = z.object({
  text: z.string().max(500),
  docType: searchDocumentSchema.shape.docType.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});

export type SearchQuery = z.input<typeof searchQuerySchema>;

export interface SearchResult {
  docType: string;
  docId: string;
  title: string;
  /** A short piece of the body around the match, with matches wrapped in [ and ]. */
  snippet: string;
  /** Higher is a better match. It is the negated bm25 rank. */
  score: number;
}

const resultRowSchema = z.object({
  doc_type: z.string(),
  doc_id: z.string(),
  title: z.string(),
  snippet: z.string(),
  rank: z.number(),
});

/** Title matches count this many times more than body matches. */
export const TITLE_WEIGHT = 5;

/**
 * Turns what a person typed into a safe FTS5 query.
 *
 * FTS5 has its own query language: quotes, AND, OR, NOT, NEAR, column
 * filters, * and ^ all mean something. Typed text must never reach it raw.
 * Each word becomes a quoted string, with any quote inside doubled, so every
 * character is plain text. Words are joined with spaces, which FTS5 reads as
 * AND: every word must appear. Words with no letter or digit are dropped.
 * Returns null when nothing searchable is left.
 */
export function toFtsQuery(text: string): string | null {
  const terms = text
    .split(/\s+/u)
    .filter((term) => /[\p{L}\p{N}]/u.test(term))
    .map((term) => `"${term.replaceAll('"', '""')}"`);
  return terms.length > 0 ? terms.join(" ") : null;
}

/** Adds a document, or replaces the one with the same type and id. */
export function upsertDocument(db: Database, input: SearchDocument): void {
  const doc = searchDocumentSchema.parse(input);
  // A savepoint, not BEGIN, so this also works inside a caller's transaction.
  db.exec("SAVEPOINT upsert_document;");
  try {
    db.prepare("DELETE FROM search_index WHERE doc_type = ? AND doc_id = ?").run(
      doc.docType,
      doc.docId,
    );
    db.prepare("INSERT INTO search_index (doc_type, doc_id, title, body) VALUES (?, ?, ?, ?)").run(
      doc.docType,
      doc.docId,
      doc.title,
      doc.body,
    );
    db.exec("RELEASE upsert_document;");
  } catch (error) {
    db.exec("ROLLBACK TO upsert_document; RELEASE upsert_document;");
    throw error;
  }
}

/** Removes a document. Returns true when something was removed. */
export function removeDocument(db: Database, docType: string, docId: string): boolean {
  const key = searchDocumentSchema.pick({ docType: true, docId: true }).parse({ docType, docId });
  const result = db
    .prepare("DELETE FROM search_index WHERE doc_type = ? AND doc_id = ?")
    .run(key.docType, key.docId);
  return Number(result.changes) > 0;
}

/** Finds documents matching every word, best match first. */
export function search(db: Database, input: SearchQuery): SearchResult[] {
  const query = searchQuerySchema.parse(input);
  const match = toFtsQuery(query.text);
  if (match === null) return [];
  // bm25 takes one weight per column: doc_type and doc_id are not searched, so 0.
  const sql = `
    SELECT doc_type, doc_id, title,
      snippet(search_index, 3, '[', ']', '...', 12) AS snippet,
      bm25(search_index, 0, 0, ${TITLE_WEIGHT}, 1) AS rank
    FROM search_index
    WHERE search_index MATCH ?${query.docType === undefined ? "" : " AND doc_type = ?"}
    ORDER BY rank
    LIMIT ?`;
  const params =
    query.docType === undefined ? [match, query.limit] : [match, query.docType, query.limit];
  const rows = z.array(resultRowSchema).parse(db.prepare(sql).all(...params));
  return rows.map((row) => ({
    docType: row.doc_type,
    docId: row.doc_id,
    title: row.title,
    snippet: row.snippet,
    score: -row.rank,
  }));
}
