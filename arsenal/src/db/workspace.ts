import { closeDatabase, databasePath, openDatabase, type Database } from "./database.ts";
import { migrate } from "./migrate.ts";

/**
 * Opens the local workspace SQLite database for a data root, enforces that it
 * never lands inside engine/, and runs pending migrations.
 */
export interface WorkspaceDatabase {
  readonly db: Database;
  readonly path: string;
  /** Safe to call more than once. */
  close: () => void;
}

export function openWorkspaceDatabase(paths: {
  dataRoot: string;
  engineDir: string;
}): WorkspaceDatabase {
  const path = databasePath(paths);
  const db = openDatabase(path, { keepOutOf: paths.engineDir });
  try {
    migrate(db);
  } catch (error) {
    closeDatabase(db);
    throw error;
  }
  return {
    db,
    path,
    close: () => closeDatabase(db),
  };
}
