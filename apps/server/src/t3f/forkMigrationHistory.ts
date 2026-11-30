// @effect-diagnostics nodeBuiltinImport:off - read synchronously by the preflight subprocess.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import {
  FORK_MIGRATIONS_TABLE,
  forkMigrationHistoryProblems,
  forkMigrationManifest,
} from "./migrations.ts";

/** Fork migrations the database records, read-only. A missing database or table records none; one
 * that exists but cannot be read is null, since its history is unknown. */
function recordedForkMigrations(
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> | null {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    return NodeFS.existsSync(databasePath) ? null : [];
  }
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(FORK_MIGRATIONS_TABLE);
    if (hasTable === undefined) return [];
    return db
      .prepare(`SELECT migration_id, name FROM ${FORK_MIGRATIONS_TABLE} ORDER BY migration_id`)
      .all()
      .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

/** Why this build must not run on the database's fork schema, or undefined when it may. */
export function forkMigrationPreflightBlock(
  databasePath: string,
  version: string,
): string | undefined {
  const recorded = recordedForkMigrations(databasePath);
  if (recorded === null) {
    return `Could not read this database's fork migration history to confirm t3@${version} supports it.`;
  }
  const { mismatched, newer } = forkMigrationHistoryProblems(forkMigrationManifest, recorded);
  if (newer.length > 0) {
    return `This database has fork migrations that t3@${version} does not know: ${newer.join(", ")}. A newer build wrote them, and running t3@${version} on this database is not safe. Stay on the newer release, or wait for a release that includes these migrations.`;
  }
  if (mismatched.length > 0) {
    return `This database has incompatible fork migration history: ${mismatched.join(", ")}. Start the build that wrote it.`;
  }
  return undefined;
}
