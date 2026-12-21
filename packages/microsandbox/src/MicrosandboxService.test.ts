import { MicrosandboxSpec } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { MicrosandboxDriver, type MicrosandboxDriverShape } from "./driver.ts";
import { DriverUnavailableError, NotFoundError, toRpcError } from "./errors.ts";
import { makeInMemoryMicrosandboxDriver } from "./memoryDriver.ts";
import { MicrosandboxService, layer as serviceLayer, selectDriver } from "./MicrosandboxService.ts";
import { layer as storeLayer } from "./store.ts";

const decodeSpec = Schema.decodeUnknownSync(MicrosandboxSpec);

const makeServiceLayer = (driver: MicrosandboxDriverShape) =>
  serviceLayer.pipe(
    Layer.provide(Layer.merge(Layer.succeed(MicrosandboxDriver, driver), storeLayer(":memory:"))),
  );

describe("MicrosandboxService", () => {
  it.effect(
    "runs full lifecycle with persistent volumes, CoW fork isolation, and status events",
    () => {
      const driver = makeInMemoryMicrosandboxDriver();
      return Effect.gen(function* () {
        const service = yield* MicrosandboxService;
        const eventsFiber = yield* service.subscribeStatusEvents.pipe(
          Stream.take(7),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const created = yield* service.create(
          decodeSpec({
            name: "alpha",
            persistent: true,
            t3Bootstrap: {
              autoStartT3: true,
              guestPort: 3773,
              guestStateDir: "/var/lib/t3code",
            },
          }),
          { hubUrl: "http://127.0.0.1:3770", hubToken: "tok-hub" },
        );
        assert.strictEqual(created.status, "created");
        assert.strictEqual(created.driverKind, "memory");
        assert.isNotNull(created.hostEndpoint);
        assert.isTrue(created.volumes.some((v) => v.guestPath === "/workspace"));
        assert.isTrue(created.volumes.some((v) => v.guestPath === "/var/lib/t3code"));

        const started = yield* service.start(created.id);
        assert.strictEqual(started.status, "running");

        const writeRes = yield* service.exec({
          id: created.id,
          command: "sh",
          args: ["-c", "echo v1 > /workspace/data.txt"],
        });
        assert.strictEqual(writeRes.exitCode, 0);

        const paused = yield* service.pause(created.id);
        assert.strictEqual(paused.status, "paused");

        const resumed = yield* service.resume(created.id);
        assert.strictEqual(resumed.status, "running");

        const stopped = yield* service.stop(created.id);
        assert.strictEqual(stopped.status, "stopped");

        const restarted = yield* service.start(created.id);
        assert.strictEqual(restarted.status, "running");

        const afterRestart = yield* service.exec({
          id: created.id,
          command: "cat",
          args: ["/workspace/data.txt"],
        });
        assert.strictEqual(afterRestart.exitCode, 0);
        assert.strictEqual(afterRestart.stdout, "v1\n");

        const snapshot = yield* service.checkpoint({
          id: created.id,
          name: "snap-v1",
          labels: { note: "baseline" },
        });
        assert.strictEqual(snapshot.name, "snap-v1");
        assert.deepStrictEqual(yield* service.listSnapshots(created.id), [snapshot]);

        // Mutate source after checkpoint to confirm snapshot-based CoW fork isolates state.
        yield* service.exec({
          id: created.id,
          command: "sh",
          args: ["-c", "echo v2 > /workspace/data.txt"],
        });

        const forked = yield* service.fork({
          id: created.id,
          name: "alpha-fork",
          snapshotName: "snap-v1",
          autoStart: true,
        });
        assert.strictEqual(forked.status, "running");
        assert.strictEqual(forked.parentSandboxId, created.id);

        const forkRead = yield* service.exec({
          id: forked.id,
          command: "cat",
          args: ["/workspace/data.txt"],
        });
        assert.strictEqual(forkRead.stdout, "v1\n");

        yield* service.exec({
          id: forked.id,
          command: "sh",
          args: ["-c", "echo fork-only > /workspace/fork.txt"],
        });

        const sourceRead = yield* service.exec({
          id: created.id,
          command: "cat",
          args: ["/workspace/data.txt"],
        });
        assert.strictEqual(sourceRead.stdout, "v2\n");

        const missingOnSource = yield* service.exec({
          id: created.id,
          command: "cat",
          args: ["/workspace/fork.txt"],
        });
        assert.strictEqual(missingOnSource.exitCode, 1);

        const metrics = yield* service.metrics(created.id);
        assert.strictEqual(metrics.sandboxId, created.id);
        assert.isAbove(metrics.diskUsedBytes ?? 0, 0);

        const logs = yield* service.logs(created.id, { tail: 2 });
        assert.strictEqual(logs.length, 2);

        const metadataUpdated = yield* service.updateMetadata(created.id, {
          environmentId: "env-alpha",
          hubTokenId: "tok-123",
          peerLinked: true,
        });
        assert.strictEqual(metadataUpdated.environmentId, "env-alpha");
        assert.strictEqual(metadataUpdated.hubTokenId, "tok-123");
        assert.isTrue(metadataUpdated.peerLinked);

        yield* service.destroy(forked.id, { removeVolumes: true });
        yield* service.destroy(created.id, { removeVolumes: true });

        const missingExit = yield* Effect.exit(service.get(created.id));
        assert.isTrue(Exit.isFailure(missingExit));

        const collected = yield* Fiber.join(eventsFiber);
        assert.deepStrictEqual(
          collected.map((event) => `${event.name}:${event.status}`),
          [
            "alpha:created",
            "alpha:running",
            "alpha:paused",
            "alpha:running",
            "alpha:stopped",
            "alpha:running",
            "alpha-fork:running",
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(makeServiceLayer(driver)));
    },
  );

  it.effect("reconciles stale status and missing sandboxes from driver", () => {
    const driver = makeInMemoryMicrosandboxDriver();
    return Effect.gen(function* () {
      const service = yield* MicrosandboxService;
      const box1 = yield* service.create(
        decodeSpec({ name: "reconcile-paused", t3Bootstrap: { autoStartT3: false } }),
      );
      const box2 = yield* service.create(
        decodeSpec({ name: "reconcile-gone", t3Bootstrap: { autoStartT3: false } }),
      );
      yield* service.start(box1.id);
      yield* service.start(box2.id);

      // Mutate driver directly so persisted state becomes stale.
      yield* driver.pause(box1.name);
      yield* driver.destroy(box2.name);

      const reconciled = yield* service.reconcile();
      const updated1 = reconciled.find((item) => item.id === box1.id);
      const updated2 = reconciled.find((item) => item.id === box2.id);

      assert.strictEqual(updated1?.status, "paused");
      assert.strictEqual(updated2?.status, "stopped");
      assert.isNotNull(updated2?.lastError);
    }).pipe(Effect.scoped, Effect.provide(makeServiceLayer(driver)));
  });

  it.effect("never silently falls back to memory driver when auto selection finds none", () =>
    Effect.gen(function* () {
      const unavailableSdk: MicrosandboxDriverShape = {
        ...makeInMemoryMicrosandboxDriver(),
        driverKind: "sdk",
        isAvailable: Effect.succeed(false),
      };
      const unavailableCli: MicrosandboxDriverShape = {
        ...makeInMemoryMicrosandboxDriver(),
        driverKind: "cli",
        isAvailable: Effect.succeed(false),
      };
      const availableCli: MicrosandboxDriverShape = {
        ...makeInMemoryMicrosandboxDriver(),
        driverKind: "cli",
        isAvailable: Effect.succeed(true),
      };
      const availableSdk: MicrosandboxDriverShape = {
        ...makeInMemoryMicrosandboxDriver(),
        driverKind: "sdk",
        isAvailable: Effect.succeed(true),
      };

      const failExit = yield* Effect.exit(
        selectDriver({
          driver: "auto",
          sdkDriver: unavailableSdk,
          cliDriver: unavailableCli,
        }),
      );
      assert.isTrue(Exit.isFailure(failExit));

      const pickedCli = yield* selectDriver({
        driver: "auto",
        sdkDriver: unavailableSdk,
        cliDriver: availableCli,
      });
      assert.strictEqual(pickedCli.driverKind, "cli");

      const pickedSdk = yield* selectDriver({
        driver: "auto",
        sdkDriver: availableSdk,
        cliDriver: availableCli,
      });
      assert.strictEqual(pickedSdk.driverKind, "sdk");

      const pickedMemory = yield* selectDriver({ driver: "memory" });
      assert.strictEqual(pickedMemory.driverKind, "memory");

      const rpcErr = toRpcError(new NotFoundError({ id: "box-1" }));
      assert.strictEqual(rpcErr.code, "NOT_FOUND");
      const unavailRpc = toRpcError(
        new DriverUnavailableError({ driver: "sdk", reason: "missing" }),
      );
      assert.strictEqual(unavailRpc.code, "DRIVER_UNAVAILABLE");
    }),
  );
});
