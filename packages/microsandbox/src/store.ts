// oxlint-disable-next-line effecttsgo/node-builtin-import -- manages SQLite parent directory
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- resolves SQLite parent directory
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  type MicrosandboxId,
  MicrosandboxPublishedPort,
  MicrosandboxRecord,
  MicrosandboxSnapshotRecord,
  type MicrosandboxStatus,
  MicrosandboxVolumeMount,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { AlreadyExistsError, NotFoundError, StoreError, type MicrosandboxError } from "./errors.ts";

const SCHEMA_VERSION = 1;

const VolumesJson = Schema.fromJsonString(Schema.Array(MicrosandboxVolumeMount));
const PublishedPortsJson = Schema.fromJsonString(Schema.Array(MicrosandboxPublishedPort));
const LabelsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

const decodeVolumesJson = Schema.decodeUnknownSync(VolumesJson);
const encodeVolumesJson = Schema.encodeSync(VolumesJson);
const decodePublishedPortsJson = Schema.decodeUnknownSync(PublishedPortsJson);
const encodePublishedPortsJson = Schema.encodeSync(PublishedPortsJson);
const decodeLabelsJson = Schema.decodeUnknownSync(LabelsJson);
const encodeLabelsJson = Schema.encodeSync(LabelsJson);
const decodeRecord = Schema.decodeUnknownSync(MicrosandboxRecord);
const decodeSnapshotRecord = Schema.decodeUnknownSync(MicrosandboxSnapshotRecord);

const nowIso = Effect.map(Clock.currentTimeMillis, (ms) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)),
);

export interface MicrosandboxStorePatch {
  readonly status?: MicrosandboxStatus;
  readonly environmentId?: string | null;
  readonly publishedPorts?: ReadonlyArray<MicrosandboxPublishedPort>;
  readonly hostEndpoint?: string | null;
  readonly hubTokenId?: string | null;
  readonly peerLinked?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
  readonly lastError?: string | null;
  readonly updatedAt?: string;
}

export interface MicrosandboxStoreShape {
  readonly getSchemaVersion: () => Effect.Effect<number, StoreError>;
  readonly insert: (
    record: MicrosandboxRecord,
  ) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly get: (id: MicrosandboxId) => Effect.Effect<MicrosandboxRecord | null, StoreError>;
  readonly getByName: (name: string) => Effect.Effect<MicrosandboxRecord | null, StoreError>;
  readonly list: () => Effect.Effect<ReadonlyArray<MicrosandboxRecord>, StoreError>;
  readonly update: (
    id: MicrosandboxId,
    patch: MicrosandboxStorePatch,
  ) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly delete: (id: MicrosandboxId) => Effect.Effect<boolean, StoreError>;
  readonly insertSnapshot: (
    snapshot: MicrosandboxSnapshotRecord,
  ) => Effect.Effect<MicrosandboxSnapshotRecord, MicrosandboxError>;
  readonly listSnapshots: (
    sandboxId: MicrosandboxId,
  ) => Effect.Effect<ReadonlyArray<MicrosandboxSnapshotRecord>, StoreError>;
  readonly getSnapshot: (
    sandboxId: MicrosandboxId,
    name: string,
  ) => Effect.Effect<MicrosandboxSnapshotRecord | null, StoreError>;
  readonly deleteSnapshot: (id: string) => Effect.Effect<boolean, StoreError>;
  readonly close: () => Effect.Effect<void, StoreError>;
}

export class MicrosandboxStore extends Context.Service<MicrosandboxStore, MicrosandboxStoreShape>()(
  "@t3tools/microsandbox/store/MicrosandboxStore",
) {}

interface RawSandboxRow {
  readonly id: string;
  readonly name: string;
  readonly environment_id: string | null;
  readonly driver_kind: string;
  readonly status: string;
  readonly image: string;
  readonly cpus: number;
  readonly memory_mib: number;
  readonly root_disk_mib: number | null;
  readonly persistent: number;
  readonly workdir: string;
  readonly security_profile: string;
  readonly volumes_json: string;
  readonly published_ports_json: string;
  readonly host_endpoint: string | null;
  readonly hub_token_id: string | null;
  readonly peer_linked: number;
  readonly parent_sandbox_id: string | null;
  readonly labels_json: string;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawSnapshotRow {
  readonly id: string;
  readonly sandbox_id: string;
  readonly name: string;
  readonly created_at: string;
  readonly labels_json: string;
}

const errorReason = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const isUniqueConstraintError = (cause: unknown): boolean =>
  /UNIQUE constraint failed/i.test(errorReason(cause));

const mapSandboxRow = (row: RawSandboxRow): MicrosandboxRecord =>
  decodeRecord({
    id: row.id,
    name: row.name,
    environmentId: row.environment_id,
    driverKind: row.driver_kind,
    status: row.status,
    image: row.image,
    cpus: row.cpus,
    memoryMiB: row.memory_mib,
    rootDiskMiB: row.root_disk_mib,
    persistent: row.persistent !== 0,
    workdir: row.workdir,
    securityProfile: row.security_profile,
    volumes: decodeVolumesJson(row.volumes_json),
    publishedPorts: decodePublishedPortsJson(row.published_ports_json),
    hostEndpoint: row.host_endpoint,
    hubTokenId: row.hub_token_id,
    peerLinked: row.peer_linked !== 0,
    parentSandboxId: row.parent_sandbox_id,
    labels: decodeLabelsJson(row.labels_json),
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

const mapSnapshotRow = (row: RawSnapshotRow): MicrosandboxSnapshotRecord =>
  decodeSnapshotRecord({
    id: row.id,
    sandboxId: row.sandbox_id,
    name: row.name,
    createdAt: row.created_at,
    labels: decodeLabelsJson(row.labels_json),
  });

const runStoreSync = <A>(operation: string, fn: () => A): Effect.Effect<A, StoreError> =>
  Effect.try({
    try: fn,
    catch: (cause) =>
      new StoreError({
        operation,
        reason: errorReason(cause),
        cause,
      }),
  });

const initializeSchema = (db: NodeSqlite.DatabaseSync): void => {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS microsandbox_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS microsandboxes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      environment_id TEXT,
      driver_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      image TEXT NOT NULL,
      cpus INTEGER NOT NULL,
      memory_mib INTEGER NOT NULL,
      root_disk_mib INTEGER,
      persistent INTEGER NOT NULL,
      workdir TEXT NOT NULL,
      security_profile TEXT NOT NULL,
      volumes_json TEXT NOT NULL,
      published_ports_json TEXT NOT NULL,
      host_endpoint TEXT,
      hub_token_id TEXT,
      peer_linked INTEGER NOT NULL DEFAULT 0,
      parent_sandbox_id TEXT,
      labels_json TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS microsandbox_snapshots (
      id TEXT PRIMARY KEY,
      sandbox_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      labels_json TEXT NOT NULL,
      UNIQUE (sandbox_id, name),
      FOREIGN KEY (sandbox_id) REFERENCES microsandboxes(id) ON DELETE CASCADE
    );
  `);
  db.prepare(
    "INSERT OR REPLACE INTO microsandbox_meta (key, value) VALUES ('schema_version', ?)",
  ).run(String(SCHEMA_VERSION));
};

const readSandboxRow = (
  db: NodeSqlite.DatabaseSync,
  query: string,
  param: string,
): MicrosandboxRecord | null => {
  const row = db.prepare(query).get(param) as RawSandboxRow | undefined;
  return row !== undefined ? mapSandboxRow(row) : null;
};

/** Opens a SQLite-backed microsandbox store using Node's DatabaseSync. */
export const makeMicrosandboxStore = Effect.fn("microsandbox.makeStore")(function* (
  dbPath: string,
): Effect.fn.Return<MicrosandboxStoreShape, StoreError> {
  const db = yield* runStoreSync("open", () => {
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
    }
    const instance = new NodeSqlite.DatabaseSync(dbPath);
    initializeSchema(instance);
    return instance;
  });

  const getSchemaVersion = (): Effect.Effect<number, StoreError> =>
    runStoreSync("getSchemaVersion", () => {
      const row = db
        .prepare("SELECT value FROM microsandbox_meta WHERE key = 'schema_version'")
        .get() as { readonly value: string } | undefined;
      return row !== undefined ? Number.parseInt(row.value, 10) : 0;
    });

  const insert = (
    record: MicrosandboxRecord,
  ): Effect.Effect<MicrosandboxRecord, MicrosandboxError> =>
    Effect.try({
      try: () => {
        db.prepare(`
          INSERT INTO microsandboxes (
            id, name, environment_id, driver_kind, status, image, cpus, memory_mib,
            root_disk_mib, persistent, workdir, security_profile, volumes_json,
            published_ports_json, host_endpoint, hub_token_id, peer_linked,
            parent_sandbox_id, labels_json, last_error, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          )
        `).run(
          record.id,
          record.name,
          record.environmentId,
          record.driverKind,
          record.status,
          record.image,
          record.cpus,
          record.memoryMiB,
          record.rootDiskMiB,
          record.persistent ? 1 : 0,
          record.workdir,
          record.securityProfile,
          encodeVolumesJson(record.volumes),
          encodePublishedPortsJson(record.publishedPorts),
          record.hostEndpoint,
          record.hubTokenId,
          record.peerLinked ? 1 : 0,
          record.parentSandboxId,
          encodeLabelsJson(record.labels),
          record.lastError,
          record.createdAt,
          record.updatedAt,
        );
        return record;
      },
      catch: (cause) =>
        isUniqueConstraintError(cause)
          ? new AlreadyExistsError({ identifier: record.name, resource: "sandbox" })
          : new StoreError({ operation: "insert", reason: errorReason(cause), cause }),
    });

  const get = (id: MicrosandboxId): Effect.Effect<MicrosandboxRecord | null, StoreError> =>
    runStoreSync("get", () => readSandboxRow(db, "SELECT * FROM microsandboxes WHERE id = ?", id));

  const getByName = (name: string): Effect.Effect<MicrosandboxRecord | null, StoreError> =>
    runStoreSync("getByName", () =>
      readSandboxRow(db, "SELECT * FROM microsandboxes WHERE name = ?", name),
    );

  const list = (): Effect.Effect<ReadonlyArray<MicrosandboxRecord>, StoreError> =>
    runStoreSync("list", () => {
      const rows = db
        .prepare("SELECT * FROM microsandboxes ORDER BY created_at ASC, name ASC")
        .all() as unknown as ReadonlyArray<RawSandboxRow>;
      return rows.map(mapSandboxRow);
    });

  const update = Effect.fn("MicrosandboxStore.update")(function* (
    id: MicrosandboxId,
    patch: MicrosandboxStorePatch,
  ): Effect.fn.Return<MicrosandboxRecord, MicrosandboxError> {
    const existing = yield* get(id);
    if (existing === null) {
      return yield* new NotFoundError({ id, resource: "sandbox" });
    }
    const updatedAt = patch.updatedAt ?? (yield* nowIso);
    const next: MicrosandboxRecord = {
      ...existing,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.environmentId !== undefined ? { environmentId: patch.environmentId } : {}),
      ...(patch.publishedPorts !== undefined ? { publishedPorts: patch.publishedPorts } : {}),
      ...(patch.hostEndpoint !== undefined ? { hostEndpoint: patch.hostEndpoint } : {}),
      ...(patch.hubTokenId !== undefined ? { hubTokenId: patch.hubTokenId } : {}),
      ...(patch.peerLinked !== undefined ? { peerLinked: patch.peerLinked } : {}),
      ...(patch.labels !== undefined ? { labels: patch.labels } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      updatedAt,
    };
    yield* runStoreSync("update", () => {
      db.prepare(`
        UPDATE microsandboxes
        SET status = ?,
            environment_id = ?,
            published_ports_json = ?,
            host_endpoint = ?,
            hub_token_id = ?,
            peer_linked = ?,
            labels_json = ?,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        next.status,
        next.environmentId,
        encodePublishedPortsJson(next.publishedPorts),
        next.hostEndpoint,
        next.hubTokenId,
        next.peerLinked ? 1 : 0,
        encodeLabelsJson(next.labels),
        next.lastError,
        next.updatedAt,
        id,
      );
    });
    return next;
  });

  const remove = (id: MicrosandboxId): Effect.Effect<boolean, StoreError> =>
    runStoreSync("delete", () => {
      const result = db.prepare("DELETE FROM microsandboxes WHERE id = ?").run(id);
      return Number(result.changes) > 0;
    });

  const insertSnapshot = (
    snapshot: MicrosandboxSnapshotRecord,
  ): Effect.Effect<MicrosandboxSnapshotRecord, MicrosandboxError> =>
    Effect.try({
      try: () => {
        db.prepare(`
          INSERT INTO microsandbox_snapshots (id, sandbox_id, name, created_at, labels_json)
          VALUES (?, ?, ?, ?, ?)
        `).run(
          snapshot.id,
          snapshot.sandboxId,
          snapshot.name,
          snapshot.createdAt,
          encodeLabelsJson(snapshot.labels),
        );
        return snapshot;
      },
      catch: (cause) =>
        isUniqueConstraintError(cause)
          ? new AlreadyExistsError({ identifier: snapshot.name, resource: "snapshot" })
          : new StoreError({ operation: "insertSnapshot", reason: errorReason(cause), cause }),
    });

  const listSnapshots = (
    sandboxId: MicrosandboxId,
  ): Effect.Effect<ReadonlyArray<MicrosandboxSnapshotRecord>, StoreError> =>
    runStoreSync("listSnapshots", () => {
      const rows = db
        .prepare(
          "SELECT * FROM microsandbox_snapshots WHERE sandbox_id = ? ORDER BY created_at ASC, name ASC",
        )
        .all(sandboxId) as unknown as ReadonlyArray<RawSnapshotRow>;
      return rows.map(mapSnapshotRow);
    });

  const getSnapshot = (
    sandboxId: MicrosandboxId,
    name: string,
  ): Effect.Effect<MicrosandboxSnapshotRecord | null, StoreError> =>
    runStoreSync("getSnapshot", () => {
      const row = db
        .prepare("SELECT * FROM microsandbox_snapshots WHERE sandbox_id = ? AND name = ?")
        .get(sandboxId, name) as RawSnapshotRow | undefined;
      return row !== undefined ? mapSnapshotRow(row) : null;
    });

  const deleteSnapshot = (id: string): Effect.Effect<boolean, StoreError> =>
    runStoreSync("deleteSnapshot", () => {
      const result = db.prepare("DELETE FROM microsandbox_snapshots WHERE id = ?").run(id);
      return Number(result.changes) > 0;
    });

  const close = (): Effect.Effect<void, StoreError> =>
    runStoreSync("close", () => {
      db.close();
    });

  return MicrosandboxStore.of({
    getSchemaVersion,
    insert,
    get,
    getByName,
    list,
    update,
    delete: remove,
    insertSnapshot,
    listSnapshots,
    getSnapshot,
    deleteSnapshot,
    close,
  });
});

/** Scoped layer managing a SQLite MicrosandboxStore lifecycle. */
export const layer = (dbPath: string): Layer.Layer<MicrosandboxStore, StoreError> =>
  Layer.effect(
    MicrosandboxStore,
    Effect.acquireRelease(makeMicrosandboxStore(dbPath), (store) =>
      store.close().pipe(Effect.ignore),
    ),
  );
