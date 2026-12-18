import { z } from "zod";
import type { Database } from "./database.ts";

/**
 * Full-text search over the search_index table from 001_init.sql.
 * Rows are copies of documents that live as files in the data root.
 *
 * search_docs (002_search_docs.sql) maps each (doc_type, doc_id) to the rowid
 * of its search_index row. It is the lookup for replacing, removing and
 * filtering, because FTS5 cannot index its UNINDEXED columns. Both tables are
 * always changed together, inside one savepoint.
 */

const docTypeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/, "docType is a short lowercase label");

// Matches a UTF-16 surrogate half that has no partner. (No u flag: it works on code units.)
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const docIdSchema = z
  .string()
  .min(1)
  .max(1024)
  // Never trimmed for the caller: "a" and "a " would silently become one document.
  .refine((id) => id === id.trim(), "docId must not start or end with whitespace")
  // SQLite hands text back cut at a NUL, so an id with one would be read back as another id.
  .refine((id) => !id.includes("\0"), "docId must not contain NUL")
  // A lone surrogate is stored as the replacement character, so it would collide with that character.
  .refine((id) => !LONE_SURROGATE.test(id), "docId must be valid text (no lone surrogate)");

export const searchDocumentSchema = z.object({
  /** A short kind label such as "report" or "lead". */
  docType: docTypeSchema,
  /** Stable id within its type, for example a path relative to the data root. */
  docId: docIdSchema,
  // SQLite cuts text at a NUL byte on readback, so refuse NUL in titles like docId.
  title: z
    .string()
    .max(1000)
    .refine((title) => !title.includes("\0"), "title must not contain NUL"),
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
  /** A short piece of the best matching text, title or body, with matches wrapped in [ and ]. */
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
 * A NUL character cannot be part of a query (FTS5 reports an unterminated
 * string), so it counts as a space.
 * Returns null when nothing searchable is left.
 */
export function toFtsQuery(text: string): string | null {
  const terms = text
    .split(/[\s\0]+/u)
    .filter((term) => /[\p{L}\p{N}]/u.test(term))
    .map((term) => `"${term.replaceAll('"', '""')}"`);
  return terms.length > 0 ? terms.join(" ") : null;
}

/** Runs `work` in a savepoint, so it also works inside a caller's transaction. */
function inSavepoint<T>(db: Database, work: () => T): T {
  const hadTransaction = db.isTransaction;
  db.exec("SAVEPOINT search_write;");
  try {
    const result = work();
    db.exec("RELEASE search_write;");
    return result;
  } catch (error) {
    // SQLite can undo the savepoint itself (for example when the disk is full). Then there
    // is nothing to roll back, and a failed cleanup must not hide the original error.
    if (db.isTransaction) {
      try {
        db.exec("ROLLBACK TO search_write; RELEASE search_write;");
      } catch {
        // The first error is the one worth reporting. If this ran inside a caller's own
        // transaction and ROLLBACK TO failed, the caller must roll back rather than commit.
        // If the savepoint was our own transaction, do not leave the connection holding it.
        if (!hadTransaction && db.isTransaction) {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // Nothing more can be done here.
          }
        }
      }
    }
    throw error;
  }
}

// Row numbers are read as bigint: rows from before 002 may carry any 64-bit rowid.
const idRowSchema = z.object({ id: z.bigint() });

/** Adds a document, or replaces the one with the same type and id. */
export function upsertDocument(db: Database, input: SearchDocument): void {
  const doc = searchDocumentSchema.parse(input);
  inSavepoint(db, () => {
    // One indexed insert-or-find gives the document its rowid in search_index.
    // It is also the first write, so the savepoint takes its write lock straight away.
    const upsert = db.prepare(
      `INSERT INTO main.search_docs (doc_type, doc_id) VALUES (?, ?)
       ON CONFLICT (doc_type, doc_id) DO UPDATE SET doc_id = excluded.doc_id
       RETURNING id`,
    );
    upsert.setReadBigInts(true);
    const row = idRowSchema.parse(upsert.get(doc.docType, doc.docId));
    db.prepare("DELETE FROM main.search_index WHERE rowid = ?").run(row.id);
    db.prepare(
      "INSERT INTO main.search_index (rowid, doc_type, doc_id, title, body) VALUES (?, ?, ?, ?, ?)",
    ).run(row.id, doc.docType, doc.docId, doc.title, doc.body);
  });
}

/** Removes a document. Returns true when something was removed. */
export function removeDocument(db: Database, docType: string, docId: string): boolean {
  const key = z.object({ docType: docTypeSchema, docId: docIdSchema }).parse({
    docType,
    docId,
  });
  return inSavepoint(db, () => {
    // The delete comes first so the lookup and the write are one step: no other
    // writer can slip in between a read and the write that depends on it.
    const remove = db.prepare(
      "DELETE FROM main.search_docs WHERE doc_type = ? AND doc_id = ? RETURNING id",
    );
    remove.setReadBigInts(true);
    const row = remove.get(key.docType, key.docId);
    if (row === undefined) return false;
    const { id } = idRowSchema.parse(row);
    db.prepare("DELETE FROM main.search_index WHERE rowid = ?").run(id);
    return true;
  });
}

/** Finds documents matching every word, best match first. */
export function search(db: Database, input: SearchQuery): SearchResult[] {
  const query = searchQuerySchema.parse(input);
  const match = toFtsQuery(query.text);
  if (match === null) return [];
  // bm25 takes one weight per column: doc_type and doc_id are not searched, so 0.
  // Column -1 in snippet() lets FTS5 pick the column with the best match.
  const sql = `
    SELECT d.doc_type AS doc_type, d.doc_id AS doc_id, search_index.title AS title,
      snippet(search_index, -1, '[', ']', '...', 12) AS snippet,
      bm25(search_index, 0, 0, ${TITLE_WEIGHT}, 1) AS rank
    FROM main.search_index
    JOIN main.search_docs AS d ON d.id = search_index.rowid
    WHERE search_index MATCH ?${query.docType === undefined ? "" : " AND d.doc_type = ?"}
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
