// oxlint-disable-next-line effecttsgo/node-builtin-import -- manages temp directory for SQLite persistence test
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins temp database path
import * as NodePath from "node:path";

import {
  MicrosandboxId,
  type MicrosandboxRecord,
  type MicrosandboxSnapshotRecord,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { makeMicrosandboxStore } from "./store.ts";

const FIXED_TIME = "2026-01-01T00:00:00.000Z";
const UPDATED_TIME = "2026-01-01T00:05:00.000Z";

const makeRecord = (overrides: Partial<MicrosandboxRecord> = {}): MicrosandboxRecord => ({
  id: MicrosandboxId.make("msb-store-1"),
  name: "dev-box",
  environmentId: null,
  driverKind: "memory",
  status: "created",
  image: "microsandbox/node:22",
  cpus: 2,
  memoryMiB: 2048,
  rootDiskMiB: 10240,
  persistent: true,
  workdir: "/workspace",
  securityProfile: "default",
  volumes: [{ name: "dev-box-workspace", guestPath: "/workspace", createIfMissing: true }],
  publishedPorts: [{ hostPort: 41234, guestPort: 3773, protocol: "tcp", hostBind: "127.0.0.1" }],
  hostEndpoint: "http://127.0.0.1:41234",
  hubTokenId: null,
  peerLinked: false,
  parentSandboxId: null,
  labels: { role: "dev" },
  lastError: null,
  createdAt: FIXED_TIME,
  updatedAt: FIXED_TIME,
  ...overrides,
});

const withTempDb = <A, E>(fn: (dbPath: string) => Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-msb-store-"))),
    (dir) => fn(NodePath.join(dir, "microsandboxes.sqlite")),
    (dir) =>
      Effect.sync(() => {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }),
  );

describe("MicrosandboxStore", () => {
  it.effect("persists records across close and reopen on disk", () =>
    withTempDb((dbPath) =>
      Effect.gen(function* () {
        const record = makeRecord();
        const store1 = yield* makeMicrosandboxStore(dbPath);
        assert.strictEqual(yield* store1.getSchemaVersion(), 1);
        yield* store1.insert(record);

        const duplicate = yield* Effect.exit(store1.insert(record));
        assert.isTrue(Exit.isFailure(duplicate));

        const updated = yield* store1.update(record.id, {
          status: "running",
          environmentId: "env-1",
          hostEndpoint: "http://127.0.0.1:41235",
          hubTokenId: "tok-1",
          peerLinked: true,
          lastError: "transient warning",
          updatedAt: UPDATED_TIME,
        });
        assert.strictEqual(updated.status, "running");
        assert.strictEqual(updated.environmentId, "env-1");
        assert.strictEqual(updated.hostEndpoint, "http://127.0.0.1:41235");
        assert.strictEqual(updated.hubTokenId, "tok-1");
        assert.strictEqual(updated.peerLinked, true);
        assert.strictEqual(updated.lastError, "transient warning");
        yield* store1.close();

        const store2 = yield* makeMicrosandboxStore(dbPath);
        const byId = yield* store2.get(record.id);
        const byName = yield* store2.getByName(record.name);
        const listed = yield* store2.list();

        assert.deepStrictEqual(byId, updated);
        assert.deepStrictEqual(byName, updated);
        assert.strictEqual(listed.length, 1);

        const deleted = yield* store2.delete(record.id);
        assert.isTrue(deleted);
        assert.isNull(yield* store2.get(record.id));
        assert.isFalse(yield* store2.delete(record.id));
        yield* store2.close();
      }),
    ),
  );

  it.effect("supports snapshot CRUD and cascades delete with parent sandbox", () =>
    withTempDb((dbPath) =>
      Effect.gen(function* () {
        const store = yield* makeMicrosandboxStore(dbPath);
        const record = makeRecord({ id: MicrosandboxId.make("msb-snap-parent"), name: "snap-box" });
        yield* store.insert(record);

        const snap1: MicrosandboxSnapshotRecord = {
          id: "snap-1",
          sandboxId: record.id,
          name: "initial",
          createdAt: FIXED_TIME,
          labels: { stage: "clean" },
        };
        const snap2: MicrosandboxSnapshotRecord = {
          id: "snap-2",
          sandboxId: record.id,
          name: "after-build",
          createdAt: UPDATED_TIME,
          labels: {},
        };

        yield* store.insertSnapshot(snap1);
        yield* store.insertSnapshot(snap2);

        const fetched = yield* store.getSnapshot(record.id, "initial");
        assert.deepStrictEqual(fetched, snap1);

        const list = yield* store.listSnapshots(record.id);
        assert.deepStrictEqual(list, [snap1, snap2]);

        const duplicate = yield* Effect.exit(store.insertSnapshot({ ...snap1, id: "snap-dup" }));
        assert.isTrue(Exit.isFailure(duplicate));

        assert.isTrue(yield* store.deleteSnapshot("snap-1"));
        assert.isNull(yield* store.getSnapshot(record.id, "initial"));

        yield* store.delete(record.id);
        assert.deepStrictEqual(yield* store.listSnapshots(record.id), []);
        yield* store.close();
      }),
    ),
  );
});
