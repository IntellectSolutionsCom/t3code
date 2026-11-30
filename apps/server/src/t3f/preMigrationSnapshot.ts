// @effect-diagnostics nodeBuiltinImport:off - statfs and the copy worker have no Effect platform API.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { hasPendingMigrations, migrationManifest } from "../persistence/Migrations.ts";
import { forkMigrationManifest, hasPendingForkMigrations } from "./migrations.ts";

/** Copies of this many build versions are kept; older ones are removed. */
const KEEP_BUILD_VERSIONS = 2;
const COPY_FILE = "statev2.sqlite";
/** The scrub is built from this table; a test fails on a credential-shaped column missing here.
 * "fresh" gives a set value a new random one, so an old URL or signature fails closed. */
export const CREDENTIAL_COLUMNS = [
  { table: "scheduled_tasks", column: "webhook_token", treatment: "null" },
  { table: "scheduled_tasks", column: "webhook_secret", treatment: "fresh" },
  { table: "auth_pairing_links", column: "credential", treatment: "delete-row" },
  { table: "workflow_hooks", column: "token", treatment: "fresh" },
] as const;
const MANIFEST_FILE = "manifest.json";
const PUBLISHED = /^(\d{8}T\d{6}Z)-(.+)$/;
const STAGING = /^\.staging-(\d+)-[A-Za-z0-9]{6}$/;

const Ledger = Schema.Array(Schema.Tuple([Schema.Number, Schema.String]));
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      buildVersion: Schema.String,
      bytes: Schema.Number,
      ledgers: Schema.Struct({ upstream: Ledger, fork: Ledger }),
    }),
  ),
);
type Ledgers = { readonly upstream: typeof Ledger.Type; readonly fork: typeof Ledger.Type };

/** Equal to the copy's ledger, or past it only by this build's own migrations (a failed start). */
const continuesFrom = (
  current: typeof Ledger.Type,
  copied: typeof Ledger.Type,
  known: ReadonlyArray<readonly [number, string]>,
) => {
  const key = ([id, name]: readonly [number, string]) => `${id}_${name}`;
  const currentKeys = new Set(current.map(key));
  const allowed = new Set([...copied, ...known].map(key));
  return (
    copied.every((entry) => currentKeys.has(key(entry))) &&
    current.every((entry) => allowed.has(key(entry)))
  );
};

/** Both ledgers as the copy itself records them; null when it cannot be read. */
const copyLedgers = (file: string): Ledgers | null => {
  try {
    const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
    try {
      const read = (table: string) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) ===
        undefined
          ? []
          : db
              .prepare(`SELECT migration_id, name FROM ${table} ORDER BY migration_id`)
              .all()
              .map((row) => [Number(row.migration_id), String(row.name)] as const);
      return { upstream: read("effect_sql_migrations"), fork: read("t3f_migrations") };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
};

export class PreMigrationSnapshotError extends Schema.TaggedError<PreMigrationSnapshotError>()(
  "PreMigrationSnapshotError",
  {
    folder: Schema.String,
    neededBytes: Schema.optional(Schema.Number),
    freeBytes: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.neededBytes === undefined
      ? `T3 Code could not copy its database to ${this.folder} before upgrading it, so it did not upgrade it. The database was not changed.`
      : `T3 Code needs ${this.neededBytes} bytes free in ${this.folder} to copy its database before upgrading it, and ${this.freeBytes ?? 0} are free. Free space there, then start T3 Code again. The database was not changed.`;
  }
}

/** Free bytes in a folder; tests replace it. */
export const FreeSpaceProbe = Context.Reference<
  (folder: string) => Effect.Effect<number, PreMigrationSnapshotError>
>("t3/t3f/preMigrationSnapshot/FreeSpaceProbe", {
  defaultValue: () => (folder) =>
    Effect.tryPromise({
      try: () => NodeFSP.statfs(folder),
      catch: (cause) => new PreMigrationSnapshotError({ folder, cause }),
    }).pipe(Effect.map((stats) => stats.bavail * stats.bsize)),
});

// Runs off the event loop. secure_delete zeroes freed cells and pages; journal_mode MEMORY keeps
// the pre-scrub pages out of any file.
const copyWorkerSource = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { sourcePath, stagingDir, publishedDir } = workerData;
const copyPath = path.join(stagingDir, "${COPY_FILE}");
const ledgers = (db) => {
  const read = (table) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) === undefined
      ? []
      : db.prepare("SELECT migration_id, name FROM " + table + " ORDER BY migration_id").all()
          .map((row) => [Number(row.migration_id), String(row.name)]);
  return { upstream: read("effect_sql_migrations"), fork: read("t3f_migrations") };
};
const hasColumn = (db, table, column) =>
  db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
const syncPath = (target) => {
  const fd = fs.openSync(target, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};
// VACUUM INTO fills an existing empty file, so the copy is never wider than 0600 under any umask.
fs.writeFileSync(copyPath, "", { mode: 0o600, flag: "wx" });
fs.chmodSync(copyPath, 0o600);
const source = new DatabaseSync(sourcePath, { readOnly: true });
let sourceLedgers;
try {
  sourceLedgers = ledgers(source);
  source.prepare("VACUUM INTO ?").run(copyPath);
} finally {
  source.close();
}
if ((fs.statSync(copyPath).mode & 0o777) !== 0o600) throw new Error("The copy is not private.");
const copy = new DatabaseSync(copyPath);
try {
  copy.exec("PRAGMA journal_mode = DELETE");
  copy.exec("PRAGMA journal_mode = MEMORY");
  copy.exec("PRAGMA secure_delete = ON");
  copy.exec("BEGIN");
  for (const { table, column, treatment } of workerData.credentials) {
    if (!hasColumn(copy, table, column)) continue;
    if (treatment === "null") {
      copy.exec(\`UPDATE "\${table}" SET "\${column}" = NULL\`);
    } else if (treatment === "delete-row") {
      copy.exec(\`DELETE FROM "\${table}"\`);
    } else if (treatment === "fresh") {
      const update = copy.prepare(\`UPDATE "\${table}" SET "\${column}" = ? WHERE rowid = ?\`);
      const set = copy.prepare(\`SELECT rowid FROM "\${table}" WHERE "\${column}" IS NOT NULL\`);
      for (const { rowid } of set.all()) update.run(crypto.randomBytes(32).toString("base64url"), rowid);
    } else {
      throw new Error("Unknown credential treatment: " + treatment);
    }
  }
  copy.exec("COMMIT");
} finally {
  copy.close();
}
const check = new DatabaseSync(copyPath, { readOnly: true });
try {
  if (JSON.stringify(ledgers(check)) !== JSON.stringify(sourceLedgers)) {
    throw new Error("The copy's migration ledgers differ from the database's.");
  }
} finally {
  check.close();
}
const hash = crypto.createHash("sha256");
const buffer = Buffer.alloc(1024 * 1024);
const fd = fs.openSync(copyPath, "r");
let bytes = 0;
try {
  for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0; bytes += read) {
    hash.update(buffer.subarray(0, read));
  }
  fs.fsyncSync(fd);
} finally {
  fs.closeSync(fd);
}
const manifest = { ...workerData.manifest, ledgers: sourceLedgers, bytes, sha256: hash.digest("hex") };
const manifestPath = path.join(stagingDir, "${MANIFEST_FILE}");
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\\n", { mode: 0o600 });
fs.chmodSync(manifestPath, 0o600);
syncPath(manifestPath);
syncPath(stagingDir);
fs.renameSync(stagingDir, publishedDir);
syncPath(path.dirname(publishedDir));
parentPort.postMessage(bytes);
`;

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const utcStamp = (takenAt: string) => takenAt.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

const runCopyWorker = (
  folder: string,
  workerData: {
    readonly sourcePath: string;
    readonly credentials: typeof CREDENTIAL_COLUMNS;
    readonly stagingDir: string;
    readonly publishedDir: string;
    readonly manifest: Record<string, unknown>;
  },
) =>
  Effect.callback<number, PreMigrationSnapshotError>((resume) => {
    const fail = (cause: unknown) =>
      resume(Effect.fail(new PreMigrationSnapshotError({ folder, cause })));
    let bytes = 0;
    const worker = new NodeWorkerThreads.Worker(copyWorkerSource, { eval: true, workerData });
    worker.once("message", (value: number) => {
      bytes = value;
    });
    worker.once("error", fail);
    worker.once("exit", (code) =>
      code === 0 ? resume(Effect.succeed(bytes)) : fail(`Copy worker exited with ${code}`),
    );
    // Interruption waits for the worker to exit before staging is removed.
    return Effect.promise(() => worker.terminate());
  });

/**
 * Before any pending migration, on either ledger, publishes a copy of the database without its
 * credentials under `<baseDir>/backups/pre-migration/`. A build that already copied is not copied
 * again, so a start that fails part-way never replaces the clean copy.
 */
export const preMigrationSnapshot = Effect.fn("preMigrationSnapshot")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(baseDir, "backups", "pre-migration");
  const buildVersion = packageJson.version;
  const fail = (cause: unknown) => new PreMigrationSnapshotError({ folder, cause });

  // Abandoned staging holds credentials, so it goes at every start, pending migration or not.
  const existing = yield* fs.readDirectory(folder).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
    Effect.mapError(fail),
  );
  for (const entry of existing) {
    const staging = STAGING.exec(entry);
    if (staging === null || isProcessAlive(Number(staging[1]))) continue;
    yield* fs
      .remove(path.join(folder, entry), { recursive: true })
      .pipe(Effect.ignore({ log: true }));
  }

  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{
    readonly count: number;
  }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
  if ((tables[0]?.count ?? 0) === 0) return;
  if (!(yield* hasPendingMigrations()) && !(yield* hasPendingForkMigrations())) return;

  yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(fail));
  yield* fs.chmod(folder, 0o700).pipe(Effect.mapError(fail));
  const entries = yield* fs.readDirectory(folder).pipe(Effect.mapError(fail));
  const readLedger = Effect.fn("preMigrationSnapshot.readLedger")(function* (table: string) {
    const exists = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
    if (exists.length === 0) return [];
    const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return rows.map((row) => [row.migration_id, row.name] as const);
  });
  const current: Ledgers = {
    upstream: yield* readLedger("effect_sql_migrations"),
    fork: yield* readLedger("t3f_migrations"),
  };
  const published: Array<{
    readonly entry: string;
    readonly stamp: string;
    readonly version: string;
    readonly reusable: boolean;
  }> = [];
  for (const entry of entries) {
    const match = PUBLISHED.exec(entry);
    if (match === null) continue;
    const manifest = decodeManifest(
      yield* fs
        .readFileString(path.join(folder, entry, MANIFEST_FILE))
        .pipe(Effect.orElseSucceed(() => "")),
    );
    if (Option.isNone(manifest)) continue;
    const copySize = yield* fs.stat(path.join(folder, entry, COPY_FILE)).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => -1),
    );
    const { buildVersion: version, bytes } = manifest.value;
    const ledgers =
      version === buildVersion && copySize === bytes
        ? copyLedgers(path.join(folder, entry, COPY_FILE))
        : null;
    published.push({
      entry,
      stamp: match[1]!,
      version,
      reusable:
        ledgers !== null &&
        continuesFrom(current.upstream, ledgers.upstream, migrationManifest) &&
        continuesFrom(current.fork, ledgers.fork, forkMigrationManifest),
    });
  }
  const kept = published.find(({ reusable }) => reusable);
  if (kept !== undefined) {
    yield* Effect.log(
      "Database copy before migrating already taken by this build; keeping it",
    ).pipe(Effect.annotateLogs({ folder: path.join(folder, kept.entry) }));
    return;
  }

  const sizeOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => 0),
    );
  const liveBytes = (yield* sizeOf(dbPath)) + (yield* sizeOf(`${dbPath}-wal`));
  const neededBytes = Math.ceil(liveBytes * 1.1);
  const probe = yield* FreeSpaceProbe;
  const freeBytes = yield* probe(folder);
  if (freeBytes < neededBytes) {
    return yield* new PreMigrationSnapshotError({ folder, neededBytes, freeBytes });
  }

  const startedAt = yield* Clock.currentTimeMillis;
  const takenAt = DateTime.formatIso(DateTime.makeUnsafe(startedAt));
  // The PID keeps two processes' copies in the same second apart; older names have none.
  const publishedDir = path.join(folder, `${utcStamp(takenAt)}-${process.pid}-${buildVersion}`);
  yield* Effect.log("Copying the database before migrating it").pipe(
    Effect.annotateLogs({ bytes: liveBytes, folder: publishedDir }),
  );
  const stagingDir = yield* fs
    .makeTempDirectory({ directory: folder, prefix: `.staging-${process.pid}-` })
    .pipe(Effect.mapError(fail));
  const bytes = yield* fs.chmod(stagingDir, 0o700).pipe(
    Effect.mapError(fail),
    Effect.andThen(
      runCopyWorker(folder, {
        sourcePath: dbPath,
        credentials: CREDENTIAL_COLUMNS,
        stagingDir,
        publishedDir,
        manifest: {
          buildVersion,
          takenAt,
          source: dbPath,
          scrubbed: CREDENTIAL_COLUMNS,
        },
      }),
    ),
    Effect.ensuring(fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
  yield* Effect.log("Copied the database before migrating it").pipe(
    Effect.annotateLogs({
      bytes,
      folder: publishedDir,
      durationMs: (yield* Clock.currentTimeMillis) - startedAt,
    }),
  );

  // This build's older copies no longer match the database, so only the new one stays for it.
  const versions = [...published]
    .sort((left, right) => right.stamp.localeCompare(left.stamp))
    .map(({ version }) => version)
    .filter((version, index, all) => version !== buildVersion && all.indexOf(version) === index)
    .slice(0, KEEP_BUILD_VERSIONS - 1);
  for (const { entry, version } of published) {
    if (versions.includes(version)) continue;
    yield* fs
      .remove(path.join(folder, entry), { recursive: true })
      .pipe(Effect.ignore({ log: true }));
  }
});
