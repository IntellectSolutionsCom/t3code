import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import Migration0001 from "./migrations/0001_LinkMessageGrants.ts";
import Migration0002 from "./migrations/0002_ThreadBadges.ts";
import Migration0003 from "./migrations/0003_NativeSessionOut.ts";
import Migration0004 from "./migrations/0004_NativeSessionTakenBackAt.ts";
import Migration0005 from "./migrations/0005_NativeSessionKnownNames.ts";

/**
 * The fork's schema, on a ledger of its own so upstream's ledger and its checks never see it.
 * Ids only grow: a later change appends one entry and never renames, reorders or edits one.
 */
const forkMigrationEntries = [
  [1, "LinkMessageGrants", Migration0001],
  [2, "ThreadBadges", Migration0002],
  [3, "NativeSessionOut", Migration0003],
  [4, "NativeSessionTakenBackAt", Migration0004],
  [5, "NativeSessionKnownNames", Migration0005],
] as const;

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);

export const FORK_MIGRATIONS_TABLE = "t3f_migrations";

const run = Migrator.make({});

/** The migrator skips every id up to the highest recorded, so a skipped or renamed id must stop startup.
 * Ids above the manifest's head come from a newer build. */
export function forkMigrationHistoryProblems(
  manifest: ReadonlyArray<readonly [number, string]>,
  recorded: ReadonlyArray<{ readonly id: number; readonly name: string }>,
) {
  const head = Math.max(0, ...manifest.map(([id]) => id));
  const latestRecordedId = Math.max(0, ...recorded.map(({ id }) => id));
  const recordedNames = new Map(recorded.map(({ id, name }) => [id, name]));
  const renamed = recorded.flatMap(({ id, name }) => {
    const expected = manifest.find(([manifestId]) => manifestId === id)?.[1];
    return expected === undefined || expected === name
      ? []
      : [`${id}_${expected} (recorded: ${name})`];
  });
  const skipped = manifest.flatMap(([id, name]) =>
    id <= latestRecordedId && !recordedNames.has(id) ? [`${id}_${name} (recorded: nothing)`] : [],
  );
  return {
    mismatched: [...renamed, ...skipped],
    newer: recorded.filter(({ id }) => id > head).map(({ id, name }) => `${id}_${name}`),
  };
}

const assertForkMigrationsCanRun = Effect.fn("assertForkMigrationsCanRun")(function* (
  manifest: ReadonlyArray<readonly [number, string]>,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return;
  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)}`;
  const { mismatched, newer } = forkMigrationHistoryProblems(
    manifest,
    recorded.map((row) => ({ id: row.migration_id, name: row.name })),
  );
  if (mismatched.length > 0) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `This database's fork migration history does not match this build: ${mismatched.join(", ")}. Start the build that wrote it.`,
    });
  }
  if (newer.length > 0) {
    yield* Effect.logWarning(
      "Database fork migration history has ids unknown to this build; a newer build wrote them.",
    ).pipe(Effect.annotateLogs({ newer }));
  }
});

// Mirrors the Migrator, which runs only ids above the highest recorded.
export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return forkMigrationEntries.length > 0;
  const rows = yield* sql<{ readonly latestId: number | null }>`
    SELECT MAX(migration_id) AS latestId FROM ${sql(FORK_MIGRATIONS_TABLE)}
  `;
  return (rows[0]?.latestId ?? 0) < Math.max(...forkMigrationEntries.map(([id]) => id));
});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* (
  entries: ReadonlyArray<
    readonly [number, string, Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>]
  > = forkMigrationEntries,
) {
  yield* assertForkMigrationsCanRun(entries.map(([id, name]) => [id, name] as const));
  const executed = yield* run({
    loader: Migrator.fromRecord(
      Object.fromEntries(entries.map(([id, name, migration]) => [`${id}_${name}`, migration])),
    ),
    table: FORK_MIGRATIONS_TABLE,
  });
  if (executed.length > 0) {
    yield* Effect.log("Fork migrations ran successfully").pipe(
      Effect.annotateLogs({ migrations: executed.map(([id, name]) => `${id}_${name}`) }),
    );
  }
  return executed;
});
