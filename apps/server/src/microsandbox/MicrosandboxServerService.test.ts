import {
  DEFAULT_MICROSANDBOX_BOOTSTRAP_CONFIG,
  MicrosandboxSpec,
  type MicrosandboxRecord,
} from "@t3tools/contracts";
import {
  makeInMemoryMicrosandboxDriver,
  type MicrosandboxDriverShape,
} from "@t3tools/microsandbox";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as CentralHubServerService from "../hub/CentralHubServerService.ts";
import * as MicrosandboxServerService from "./MicrosandboxServerService.ts";

const decodeMicrosandboxSpec = Schema.decodeUnknownEffect(MicrosandboxSpec);

const makeTestLayer = (baseDir: string) => {
  const capturedExtraEnv = new Map<string, Readonly<Record<string, string>>>();
  const baseDriver = makeInMemoryMicrosandboxDriver();
  const driver: MicrosandboxDriverShape = {
    ...baseDriver,
    create: (spec, options) => {
      if (options?.extraEnv !== undefined) {
        capturedExtraEnv.set(spec.name, options.extraEnv);
      }
      return baseDriver.create(spec, options);
    },
  };
  return Effect.gen(function* () {
    const baseConfig = yield* ServerConfig.ServerConfig;
    const config: ServerConfig.ServerConfig["Service"] = {
      ...baseConfig,
      role: "orchestrator",
      enableEmbeddedHub: true,
      port: 3999,
    };
    const path = yield* Path.Path;
    const serviceLayer = MicrosandboxServerService.layer.pipe(
      Layer.provideMerge(CentralHubServerService.layer),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(
        Layer.succeed(MicrosandboxServerService.MicrosandboxServerDriverOverride, driver),
      ),
      Layer.provide(
        Layer.succeed(
          MicrosandboxServerService.MicrosandboxServerDbPathOverride,
          path.join(config.stateDir, "microsandbox.sqlite"),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          CentralHubServerService.CentralHubDbPathOverride,
          path.join(config.stateDir, "hub.sqlite"),
        ),
      ),
    );
    return { capturedExtraEnv, serviceLayer };
  }).pipe(Effect.provide(ServerConfig.layerTest(baseDir, baseDir)));
};

it.layer(NodeServices.layer)("MicrosandboxServerService + CentralHubServerService", (it) => {
  it.effect(
    "mints scoped hub token on create, reflects pause/stop/resume in hub, forks independently, and revokes token on destroy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-msb-server-" });
        const { capturedExtraEnv, serviceLayer } = yield* makeTestLayer(baseDir);

        yield* Effect.gen(function* () {
          const hub = yield* CentralHubServerService.CentralHubServerService;
          const sandboxes = yield* MicrosandboxServerService.MicrosandboxServerService;

          expect(hub.isEnabled).toBe(true);
          expect(hub.isEmbedded).toBe(true);
          expect(hub.getEffectiveHubUrl()).toBe("http://127.0.0.1:3999");

          const spec = yield* decodeMicrosandboxSpec({
            name: "worker-alpha",
            persistent: true,
            t3Bootstrap: {
              ...DEFAULT_MICROSANDBOX_BOOTSTRAP_CONFIG,
              syncToHub: true,
              autoStartT3: true,
              autoPairPeerLink: false,
            },
          });

          const created: MicrosandboxRecord = yield* sandboxes.create(spec);
          assert(created.environmentId !== null);
          assert(created.hubTokenId !== null);
          expect(created.persistent).toBe(true);
          expect(created.hostEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);

          const tokensAfterCreate = yield* hub.listTokens();
          const mintedToken = tokensAfterCreate.find((tok) => tok.id === created.hubTokenId);
          assert(mintedToken !== undefined);
          expect(mintedToken.scopes).toEqual(["sync:write"]);
          expect(mintedToken.boundEnvironmentId).toBe(created.environmentId);
          expect(mintedToken.revokedAt).toBeNull();

          const extraEnv = capturedExtraEnv.get("worker-alpha");
          assert(extraEnv !== undefined);
          expect(extraEnv.T3CODE_ROLE).toBe("sandbox");
          expect(extraEnv.T3CODE_HUB_URL).toBe("http://127.0.0.1:3999");
          expect(extraEnv.T3CODE_HUB_TOKEN?.startsWith("t3hub_")).toBe(true);
          expect(extraEnv.T3_BOOTSTRAP_COMMAND).toBe("t3");

          const started = yield* sandboxes.start(created.id);
          expect(started.status).toBe("running");

          const paused = yield* sandboxes.pause(created.id);
          expect(paused.status).toBe("paused");
          const envAfterPause = (yield* hub.listEnvironments()).find(
            (env) => env.environmentId === created.environmentId,
          );
          expect(envAfterPause?.status).toBe("paused");

          const resumed = yield* sandboxes.resume(created.id);
          expect(resumed.status).toBe("running");
          const envAfterResume = (yield* hub.listEnvironments()).find(
            (env) => env.environmentId === created.environmentId,
          );
          expect(envAfterResume?.status).toBe("online");

          const stopped = yield* sandboxes.stop(created.id);
          expect(stopped.status).toBe("stopped");
          const envAfterStop = (yield* hub.listEnvironments()).find(
            (env) => env.environmentId === created.environmentId,
          );
          expect(envAfterStop?.status).toBe("stopped");

          const snapshot = yield* sandboxes.checkpoint({
            id: created.id,
            name: "clean-base",
          });
          expect(snapshot.sandboxId).toBe(created.id);

          const forked = yield* sandboxes.fork({
            id: created.id,
            name: "worker-beta",
            snapshotName: "clean-base",
          });
          expect(forked.id).not.toBe(created.id);
          expect(forked.parentSandboxId).toBe(created.id);
          expect(forked.hubTokenId).toBeNull();

          yield* sandboxes.destroy(created.id);

          const tokensAfterDestroy = yield* hub.listTokens();
          const revokedToken = tokensAfterDestroy.find((tok) => tok.id === created.hubTokenId);
          assert(revokedToken !== undefined);
          expect(revokedToken.revokedAt).not.toBeNull();

          const remaining = yield* sandboxes.list();
          expect(remaining.map((item) => item.id)).toEqual([forked.id]);
        }).pipe(Effect.provide(serviceLayer));
      }),
  );
});
