// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import Migration0001 from "./migrations/0001_LinkMessageGrants.ts";
import Migration0002 from "./migrations/0002_ThreadBadges.ts";
import Migration0003 from "./migrations/0003_NativeSessionOut.ts";
import Migration0004 from "./migrations/0004_NativeSessionTakenBackAt.ts";
import { runForkMigrations } from "./migrations.ts";
import {
  FreeSpaceProbe,
  PreMigrationSnapshotError,
  preMigrationSnapshot,
  CREDENTIAL_COLUMNS,
} from "./preMigrationSnapshot.ts";

const UPSTREAM_HEAD = Math.max(...migrationManifest.map(([id]) => id));
const forkUpTo4 = [
  [1, "LinkMessageGrants", Migration0001],
  [2, "ThreadBadges", Migration0002],
  [3, "NativeSessionOut", Migration0003],
  [4, "NativeSessionTakenBackAt", Migration0004],
] as const;
// Not credentials: the engine's own resume id, and the name of a secret stored elsewhere.
const NOT_CREDENTIALS = ["workflow_waits.token", "peer_environment_links.secret_name"];

const layerHome = ServerConfig.layerTest(process.cwd(), { prefix: "t3-pre-migration-" });

const prepare = (options: { readonly upstreamTo?: number; readonly fork?: "none" | 4 | 5 }) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: options.upstreamTo });
      if (options.fork === 4) yield* runForkMigrations(forkUpTo4);
      if (options.fork === 5) yield* runForkMigrations();
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    return dbPath;
  });

const startup = Effect.void.pipe(Effect.provide(SqlitePersistence.layerConfig));

const ledgers = (file: string) => {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const read = (table: string) =>
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) ===
      undefined
        ? []
        : db
            .prepare(`SELECT migration_id, name FROM ${table} ORDER BY migration_id`)
            .all()
            .map((row) => [Number(row.migration_id), String(row.name)]);
    return { upstream: read("effect_sql_migrations"), fork: read("t3f_migrations") };
  } finally {
    db.close();
  }
};

const copies = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const folder = path.join(baseDir, "backups", "pre-migration");
  const entries = NodeFS.existsSync(folder) ? NodeFS.readdirSync(folder).sort() : [];
  return { folder, entries, at: (entry: string) => path.join(folder, entry) };
});

const manifestOf = (dir: string) =>
  JSON.parse(NodeFS.readFileSync(`${dir}/manifest.json`, "utf8")) as {
    readonly buildVersion: string;
    readonly ledgers: ReturnType<typeof ledgers>;
    readonly sha256: string;
    readonly bytes: number;
  };

/** Inserts a row with placeholder values for every required column. */
const insertRow = (db: NodeSqlite.DatabaseSync, table: string, values: Record<string, unknown>) => {
  const required = db
    .prepare(
      `SELECT name, type FROM pragma_table_info(?) WHERE "notnull" = 1 AND dflt_value IS NULL AND pk = 0`,
    )
    .all(table)
    .map((column) => [String(column.name), String(column.type).includes("INT") ? 0 : "x"]);
  const row = { ...Object.fromEntries(required), id: undefined, ...values };
  const columns = Object.keys(row).filter((column) => row[column] !== undefined);
  db.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  ).run(...columns.map((column) => row[column] as NodeSqlite.SQLInputValue));
};

it.layer(NodeServices.layer)("database copy before migrating", (it) => {
  it.effect("copies a database with a pending upstream migration, private, before migrating", () =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ upstreamTo: UPSTREAM_HEAD - 1, fork: 5 });
      const before = ledgers(dbPath);

      // A wide umask: the unscrubbed copy must still never be wider than 0600.
      yield* Effect.acquireUseRelease(
        Effect.sync(() => process.umask(0o000)),
        () => startup,
        (previous) => Effect.sync(() => process.umask(previous)),
      );

      const { folder, entries, at } = yield* copies;
      assert.lengthOf(entries, 1);
      assert.match(
        entries[0]!,
        new RegExp(`^\\d{8}T\\d{6}Z-${process.pid}-${packageJson.version}$`),
      );
      const copy = at(entries[0]!);
      const manifest = manifestOf(copy);
      assert.deepEqual(manifest.ledgers, before);
      assert.deepEqual(ledgers(`${copy}/statev2.sqlite`), before);
      assert.equal(manifest.bytes, NodeFS.statSync(`${copy}/statev2.sqlite`).size);
      const check = new NodeSqlite.DatabaseSync(`${copy}/statev2.sqlite`, { readOnly: true });
      assert.deepEqual(check.prepare("PRAGMA integrity_check").all(), [{ integrity_check: "ok" }]);
      check.close();
      assert.deepEqual(NodeFS.readdirSync(copy).sort(), ["manifest.json", "statev2.sqlite"]);
      assert.equal(ledgers(dbPath).upstream.at(-1)?.[0], UPSTREAM_HEAD);

      const mode = (file: string) => NodeFS.statSync(file).mode & 0o777;
      assert.equal(mode(folder), 0o700);
      assert.equal(mode(copy), 0o700);
      assert.equal(mode(`${copy}/statev2.sqlite`), 0o600);
      assert.equal(mode(`${copy}/manifest.json`), 0o600);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("copies a database whose only pending migration is the fork's", () =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ fork: 4 });
      yield* startup;

      const { entries, at } = yield* copies;
      assert.lengthOf(entries, 1);
      assert.lengthOf(manifestOf(at(entries[0]!)).ledgers.fork, 4);
      assert.lengthOf(ledgers(dbPath).fork, 5);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("leaves no byte of a credential in the copy", () =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ fork: 4 });
      const secrets = {
        webhookToken: "webhook-token-6f1d2c",
        unsignedToken: "unsigned-token-5b0e1f",
        webhookSecret: "webhook-secret-8a3b9e",
        pairing: "pairing-credential-41c7aa",
        hook: "hook-token-d29e07",
      };
      const db = new NodeSqlite.DatabaseSync(dbPath);
      insertRow(db, "scheduled_tasks", {
        task_id: "task",
        webhook_token: secrets.webhookToken,
        webhook_secret: secrets.webhookSecret,
      });
      insertRow(db, "scheduled_tasks", {
        task_id: "unsigned",
        webhook_token: "unsigned-token-5b0e1f",
        webhook_secret: null,
      });
      insertRow(db, "auth_pairing_links", { id: "link", credential: secrets.pairing });
      insertRow(db, "workflow_hooks", { hook_id: "hook", token: secrets.hook });
      insertRow(db, "workflow_waits", { run_id: "run", name: "wait", token: "resume-id" });
      db.close();

      yield* startup;

      const { entries, at } = yield* copies;
      const file = `${at(entries[0]!)}/statev2.sqlite`;
      const copy = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      const tasks = copy
        .prepare(
          "SELECT task_id, webhook_token, webhook_secret FROM scheduled_tasks ORDER BY task_id",
        )
        .all();
      assert.deepEqual(
        tasks.map(({ task_id, webhook_token }) => [task_id, webhook_token]),
        [
          ["task", null],
          ["unsigned", null],
        ],
      );
      assert.match(String(tasks[0]?.webhook_secret), /^[A-Za-z0-9_-]{43}$/);
      assert.isNull(tasks[1]?.webhook_secret);
      assert.deepEqual(copy.prepare("SELECT * FROM auth_pairing_links").all(), []);
      const hook = copy.prepare("SELECT token FROM workflow_hooks").get();
      assert.notEqual(hook?.token, secrets.hook);
      assert.match(String(hook?.token), /^[A-Za-z0-9_-]{43}$/);
      assert.deepEqual(copy.prepare("SELECT token FROM workflow_waits").all(), [
        { token: "resume-id" },
      ]);
      copy.close();
      const bytes = NodeFS.readFileSync(file);
      for (const secret of Object.values(secrets)) {
        assert.equal(bytes.indexOf(secret), -1, secret);
      }
      // Every scrubbed column was seeded above, so a new entry needs its own byte check here.
      const seeded = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      for (const { table, column } of CREDENTIAL_COLUMNS) {
        const values = seeded.prepare(`SELECT "${column}" AS value FROM "${table}"`).all();
        assert.isTrue(
          values.some(({ value }) => Object.values(secrets).includes(String(value))),
          `${table}.${column}`,
        );
      }
      seeded.close();
      assert.deepEqual(NodeFS.readdirSync(at(entries[0]!)).sort(), [
        "manifest.json",
        "statev2.sqlite",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("takes no copy when nothing is pending, nor of a new database", () =>
    Effect.gen(function* () {
      const { at } = yield* copies;
      NodeFS.mkdirSync(at(".staging-999999999-abcdef"), { recursive: true });
      yield* startup;
      assert.deepEqual((yield* copies).entries, []);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("takes no copy of an existing database with nothing pending", () =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ fork: 5 });
      const db = new NodeSqlite.DatabaseSync(dbPath);
      insertRow(db, "scheduled_tasks", { task_id: "task" });
      db.close();
      yield* startup;
      assert.deepEqual((yield* copies).entries, []);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("keeps the first copy when a fork migration fails, and takes no second", () =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ fork: 4 });
      const failed = yield* Effect.gen(function* () {
        yield* preMigrationSnapshot(dbPath);
        const sql = yield* SqlClient.SqlClient;
        const broken = Effect.gen(function* () {
          yield* sql`CREATE TABLE t3f_broken (id INTEGER)`;
          return yield* sql`SELECT * FROM missing_table`;
        }).pipe(Effect.asVoid);
        return yield* runForkMigrations([
          ...forkUpTo4,
          [5, "NativeSessionKnownNames", broken],
        ]).pipe(Effect.flip);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      assert.isDefined(failed);

      const first = yield* copies;
      assert.lengthOf(first.entries, 1);
      const copy = `${first.at(first.entries[0]!)}/statev2.sqlite`;
      const sha256 = manifestOf(first.at(first.entries[0]!)).sha256;
      const tables = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      assert.isUndefined(
        tables.prepare("SELECT 1 FROM sqlite_master WHERE name = 't3f_broken'").get(),
      );
      tables.close();
      assert.lengthOf(ledgers(dbPath).fork, 4);

      yield* startup;

      assert.deepEqual((yield* copies).entries, first.entries);
      assert.equal(
        NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(copy)).digest("hex"),
        sha256,
      );
      assert.lengthOf(ledgers(dbPath).fork, 5);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("refuses to migrate without the space for a copy", () =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ upstreamTo: UPSTREAM_HEAD - 1, fork: 4 });
      const db = new NodeSqlite.DatabaseSync(dbPath);
      insertRow(db, "scheduled_tasks", { task_id: "task", title: "Nightly" });
      insertRow(db, "workflow_hooks", { hook_id: "hook", token: "hook-token" });
      db.close();
      const rows = () => {
        const read = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          return ["scheduled_tasks", "workflow_hooks"].map((table) =>
            read.prepare(`SELECT * FROM ${table}`).all(),
          );
        } finally {
          read.close();
        }
      };
      const before = ledgers(dbPath);
      const rowsBefore = rows();
      const size = NodeFS.statSync(dbPath).size;

      const refused = yield* startup.pipe(
        Effect.provideService(FreeSpaceProbe, () => Effect.succeed(size)),
        Effect.flip,
      );

      const { folder, entries } = yield* copies;
      assert.instanceOf(refused, PreMigrationSnapshotError);
      assert.include(refused.message, folder);
      assert.include(refused.message, `needs ${Math.ceil(size * 1.1)} bytes`);
      assert.deepEqual(entries, []);
      assert.deepEqual(ledgers(dbPath), before);
      assert.deepEqual(rows(), rowsBefore);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect.each([
    { change: "a restored older database", from: UPSTREAM_HEAD - 1, reused: false },
    { change: "a start that migrated part-way", from: UPSTREAM_HEAD - 2, reused: true },
    { change: "a copy whose file is missing", from: UPSTREAM_HEAD - 1, reused: false },
  ] as const)("after $change, reuses this build's copy: $reused", ({ change, from, reused }) =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ upstreamTo: from, fork: 5 });
      yield* preMigrationSnapshot(dbPath).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
      );
      const first = (yield* copies).entries;
      assert.lengthOf(first, 1);

      if (change === "a restored older database") {
        for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`])
          NodeFS.rmSync(file, { force: true });
        yield* prepare({ upstreamTo: from - 1, fork: 5 });
      }
      if (change === "a start that migrated part-way") yield* prepare({ upstreamTo: from + 1 });
      if (change === "a copy whose file is missing") {
        NodeFS.rmSync((yield* copies).at(`${first[0]}/statev2.sqlite`));
      }
      yield* TestClock.adjust("1 second");
      yield* startup;

      const after = (yield* copies).entries;
      assert.lengthOf(after, 1);
      assert.equal(after[0] === first[0], reused);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("does not reuse a copy whose own ledgers differ from its manifest", () =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ fork: 4 });
      yield* preMigrationSnapshot(dbPath).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
      );
      const { entries, at } = yield* copies;
      const file = at(`${entries[0]}/statev2.sqlite`);
      const size = NodeFS.statSync(file).size;
      // Another database of the same size: the same pages, a ledger name changed in place.
      const swapped = new NodeSqlite.DatabaseSync(file);
      swapped.exec("UPDATE t3f_migrations SET name = 'Other' WHERE migration_id = 1");
      swapped.close();
      assert.equal(NodeFS.statSync(file).size, size);

      yield* TestClock.adjust("1 second");
      yield* startup;

      const after = (yield* copies).entries;
      assert.lengthOf(after, 1);
      assert.notEqual(after[0], entries[0]);
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("publishes a copy in the same second as another process's", () =>
    Effect.gen(function* () {
      const dbPath = yield* prepare({ upstreamTo: UPSTREAM_HEAD - 1, fork: 5 });
      yield* preMigrationSnapshot(dbPath).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
      );
      const { entries, at } = yield* copies;
      // As another process, or a build before the PID was in the name, published it this second.
      const other = entries[0]!.replace(`-${process.pid}-`, "-");
      NodeFS.renameSync(at(entries[0]!), at(other));
      for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        NodeFS.rmSync(file, { force: true });
      }
      yield* prepare({ upstreamTo: UPSTREAM_HEAD - 2, fork: 5 });

      yield* startup;

      const after = (yield* copies).entries;
      assert.lengthOf(after, 1);
      assert.notEqual(after[0], other);
      assert.equal(after[0]!.slice(0, 16), other.slice(0, 16));
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );

  it.effect("keeps the copies of the newest two builds and removes dead staging", () =>
    Effect.gen(function* () {
      yield* prepare({ fork: 4 });
      const { folder, at } = yield* copies;
      const seeded = [
        "20260101T000000Z-0.0.1",
        "20260201T000000Z-0.0.2",
        "20260301T000000Z-0.0.3",
        ".staging-999999999-abcdef",
        `.staging-${process.pid}-live01`,
        "20250101T000000Z-notes",
        "kept-20250101T000000Z-0.0.0",
      ];
      for (const entry of seeded) {
        NodeFS.mkdirSync(at(entry), { recursive: true });
        // Only these three are copies; the rest are staging or unrelated look-alikes.
        const version = /^\d{8}T\d{6}Z-(0\.0\.\d)$/.exec(entry)?.[1];
        if (version === undefined) continue;
        NodeFS.writeFileSync(at(`${entry}/statev2.sqlite`), "copy");
        NodeFS.writeFileSync(
          at(`${entry}/manifest.json`),
          JSON.stringify({ buildVersion: version, bytes: 4, ledgers: { upstream: [], fork: [] } }),
        );
      }

      yield* startup;

      const after = NodeFS.readdirSync(folder).sort();
      const made = after.filter((entry) => entry.endsWith(`-${packageJson.version}`));
      assert.lengthOf(made, 1);
      assert.deepEqual(
        after,
        [
          `.staging-${process.pid}-live01`,
          "20250101T000000Z-notes",
          "20260301T000000Z-0.0.3",
          "kept-20250101T000000Z-0.0.0",
          made[0],
        ].sort(),
      );
    }).pipe(Effect.scoped, Effect.provide(layerHome)),
  );
});

it.layer(SqlitePersistence.layerMemory)("database copy before migrating", (it) => {
  it.effect("scrubs or names every column that looks like a credential", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const columns = yield* sql<{ readonly table: string; readonly column: string }>`
        SELECT m.name AS "table", p.name AS "column"
        FROM sqlite_master m, pragma_table_info(m.name) p
        WHERE m.type = 'table'
      `;
      assert.deepEqual(
        columns
          .map(({ table, column }) => `${table}.${column}`)
          .filter((name) => /token|secret|credential|password|api_key/i.test(name.split(".")[1]!))
          .sort(),
        [
          ...CREDENTIAL_COLUMNS.map(({ table, column }) => `${table}.${column}`),
          ...NOT_CREDENTIALS,
        ].sort(),
      );
    }),
  );
});
