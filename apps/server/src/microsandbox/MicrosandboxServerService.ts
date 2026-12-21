// oxlint-disable-next-line effecttsgo/node-builtin-import -- Generates deterministic sandbox environment IDs when minting scoped hub tokens.
import * as NodeCrypto from "node:crypto";

import {
  DEFAULT_MICROSANDBOX_SETTINGS,
  EnvironmentId,
  type MicrosandboxCheckpointInput,
  type MicrosandboxExecInput,
  type MicrosandboxExecResult,
  type MicrosandboxForkInput,
  type MicrosandboxId,
  type MicrosandboxMetrics,
  type MicrosandboxRecord,
  type MicrosandboxSnapshotRecord,
  type MicrosandboxSpec,
} from "@t3tools/contracts";
import {
  MicrosandboxDriver,
  MicrosandboxStore,
  StoreError,
  buildT3SandboxBootstrapCommand,
  buildT3SandboxEnv,
  makeMicrosandboxService,
  makeMicrosandboxStore,
  selectDriver,
  type DriverDestroyOptions,
  type DriverLogsOptions,
  type DriverStopOptions,
  type MicrosandboxDriverShape,
  type MicrosandboxError,
  type MicrosandboxServiceShape,
} from "@t3tools/microsandbox";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as CentralHubServerService from "../hub/CentralHubServerService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Optional driver override for tests (e.g. `makeInMemoryMicrosandboxDriver()`). */
export const MicrosandboxServerDriverOverride = Context.Reference<
  MicrosandboxDriverShape | undefined
>("t3/microsandbox/MicrosandboxServerService/DriverOverride", {
  defaultValue: () => undefined,
});

/** Optional SQLite path override for tests. */
export const MicrosandboxServerDbPathOverride = Context.Reference<string | undefined>(
  "t3/microsandbox/MicrosandboxServerService/DbPathOverride",
  { defaultValue: () => undefined },
);

export interface MicrosandboxServerServiceShape {
  readonly list: () => Effect.Effect<ReadonlyArray<MicrosandboxRecord>, MicrosandboxError>;
  readonly get: (id: MicrosandboxId) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly create: (spec: MicrosandboxSpec) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly start: (id: MicrosandboxId) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly stop: (
    id: MicrosandboxId,
    options?: DriverStopOptions,
  ) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly pause: (id: MicrosandboxId) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly resume: (id: MicrosandboxId) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly restart: (id: MicrosandboxId) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly destroy: (
    id: MicrosandboxId,
    options?: DriverDestroyOptions,
  ) => Effect.Effect<void, MicrosandboxError>;
  readonly exec: (
    input: MicrosandboxExecInput,
  ) => Effect.Effect<MicrosandboxExecResult, MicrosandboxError>;
  readonly logs: (
    id: MicrosandboxId,
    options?: DriverLogsOptions,
  ) => Effect.Effect<ReadonlyArray<string>, MicrosandboxError>;
  readonly metrics: (id: MicrosandboxId) => Effect.Effect<MicrosandboxMetrics, MicrosandboxError>;
  readonly checkpoint: (
    input: MicrosandboxCheckpointInput,
  ) => Effect.Effect<MicrosandboxSnapshotRecord, MicrosandboxError>;
  readonly fork: (
    input: MicrosandboxForkInput,
  ) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly listSnapshots: (
    id: MicrosandboxId,
  ) => Effect.Effect<ReadonlyArray<MicrosandboxSnapshotRecord>, MicrosandboxError>;
  readonly reconcile: () => Effect.Effect<ReadonlyArray<MicrosandboxRecord>, MicrosandboxError>;
}

/** Server-side microsandbox manager integrating SQLite persistence, hub token minting, and peer links. */
export class MicrosandboxServerService extends Context.Service<
  MicrosandboxServerService,
  MicrosandboxServerServiceShape
>()("t3/microsandbox/MicrosandboxServerService") {}

const encodeStringArrayJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const makeSandboxEnvironmentId = (name: string): string => {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const suffix = NodeCrypto.randomUUID().slice(0, 8);
  return `msb-${slug || "sandbox"}-${suffix}`;
};

const readMicrosandboxSettings = Effect.gen(function* () {
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (Option.isNone(settingsService)) {
    return DEFAULT_MICROSANDBOX_SETTINGS;
  }
  return yield* settingsService.value.getSettings.pipe(
    Effect.map((settings) => settings.microsandbox),
    Effect.orElseSucceed(() => DEFAULT_MICROSANDBOX_SETTINGS),
  );
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const driverOverride = yield* MicrosandboxServerDriverOverride;
  const dbPathOverride = yield* MicrosandboxServerDbPathOverride;
  const hubOpt = yield* Effect.serviceOption(CentralHubServerService.CentralHubServerService);
  const peerLinksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);

  let initialized: MicrosandboxServiceShape | null = null;
  let storeInstance: MicrosandboxStore["Service"] | null = null;

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() =>
      storeInstance !== null ? storeInstance.close().pipe(Effect.ignore) : Effect.void,
    ),
  );

  const getService = Effect.fn("MicrosandboxServerService.getService")(
    function* (): Effect.fn.Return<MicrosandboxServiceShape, MicrosandboxError> {
      if (initialized !== null) {
        return initialized;
      }
      const settings = yield* readMicrosandboxSettings;
      const driver =
        driverOverride !== undefined
          ? driverOverride
          : yield* selectDriver({
              driver: settings.driver,
              sdkOptions: {
                context: settings.context,
                hostEnv: process.env,
              },
              cliOptions: {
                env: process.env,
              },
            });
      const dbPath = dbPathOverride ?? path.join(config.stateDir, "microsandbox.sqlite");
      const store = storeInstance ?? (yield* makeMicrosandboxStore(dbPath));
      storeInstance = store;

      const service = yield* makeMicrosandboxService.pipe(
        Effect.provideService(MicrosandboxDriver, driver),
        Effect.provideService(MicrosandboxStore, store),
        Effect.provideService(Scope.Scope, scope),
      );
      initialized = service;
      return service;
    },
  );

  const reportHubStatus = Effect.fn("MicrosandboxServerService.reportHubStatus")(function* (
    record: MicrosandboxRecord,
    status: "online" | "paused" | "stopped" | "offline",
  ) {
    if (Option.isNone(hubOpt) || !hubOpt.value.isEnabled || record.environmentId === null) {
      return;
    }
    yield* hubOpt.value
      .reportEnvironmentStatus(record.environmentId, status, {
        sandboxId: record.id,
        sandboxName: record.name,
        sandboxStatus: record.status,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to update sandbox status in central hub.", {
            sandboxId: record.id,
            environmentId: record.environmentId,
            status,
            error,
          }),
        ),
      );
  });

  const create = Effect.fn("MicrosandboxServerService.create")(function* (
    spec: MicrosandboxSpec,
  ): Effect.fn.Return<MicrosandboxRecord, MicrosandboxError> {
    const service = yield* getService();
    const hub = Option.getOrUndefined(hubOpt);
    const hubUrl =
      spec.t3Bootstrap.hubUrl !== undefined && spec.t3Bootstrap.hubUrl.trim().length > 0
        ? spec.t3Bootstrap.hubUrl.trim()
        : (hub?.getEffectiveHubUrl() ?? undefined);

    let sandboxEnvironmentId: string | null = null;
    let mintedTokenId: string | null = null;
    let mintedTokenValue: string | undefined = undefined;

    if (spec.t3Bootstrap.syncToHub && hub !== undefined && hub.isEnabled) {
      sandboxEnvironmentId = makeSandboxEnvironmentId(spec.name);
      const minted = yield* hub.mintSandboxSyncToken(sandboxEnvironmentId, spec.name).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Failed to mint hub sync token for sandbox.", {
            sandboxName: spec.name,
            error,
          }),
        ),
        Effect.orElseSucceed(() => null),
      );
      if (minted !== null) {
        mintedTokenId = minted.record.id;
        mintedTokenValue = minted.token;
      }
    }

    const bootstrapEnvInput = {
      sandboxId: (sandboxEnvironmentId ?? spec.name) as MicrosandboxId,
      sandboxName: spec.name,
      ...(hubUrl !== undefined ? { hubUrl } : {}),
      ...(mintedTokenValue !== undefined ? { hubToken: mintedTokenValue } : {}),
      secretEnvs: spec.secretEnvs,
      hostEnv: process.env,
    };
    const bootstrapEnv = buildT3SandboxEnv(bootstrapEnvInput);
    const bootstrapCommand = spec.t3Bootstrap.autoStartT3
      ? buildT3SandboxBootstrapCommand({
          ...bootstrapEnvInput,
          guestPort: spec.t3Bootstrap.guestPort,
          guestStateDir: spec.t3Bootstrap.guestStateDir,
          extraArgs: spec.t3Bootstrap.t3Args,
        })
      : null;

    const bootstrapArgsJson = yield* encodeStringArrayJson(bootstrapCommand?.args ?? []).pipe(
      Effect.orElseSucceed(() => "[]"),
    );
    const extraEnv: Record<string, string> = {
      ...bootstrapEnv,
      ...(bootstrapCommand !== null
        ? {
            T3_BOOTSTRAP_COMMAND: bootstrapCommand.command,
            T3_BOOTSTRAP_ARGS: bootstrapArgsJson,
          }
        : {}),
    };

    const created = yield* service
      .create(spec, {
        ...(hubUrl !== undefined ? { hubUrl } : {}),
        ...(mintedTokenValue !== undefined ? { hubToken: mintedTokenValue } : {}),
        hostEnv: process.env,
        extraEnv,
      })
      .pipe(
        Effect.tapError(() =>
          mintedTokenId !== null && hub !== undefined
            ? hub.revokeToken(mintedTokenId).pipe(Effect.ignore)
            : Effect.void,
        ),
      );

    let record = created;
    if (sandboxEnvironmentId !== null || mintedTokenId !== null) {
      record = yield* service.updateMetadata(record.id, {
        environmentId: sandboxEnvironmentId,
        hubTokenId: mintedTokenId,
      });
    }

    if (
      sandboxEnvironmentId !== null &&
      hub !== undefined &&
      hub.isEmbedded &&
      hub.store !== null
    ) {
      const targetStore = hub.store;
      yield* Effect.try({
        try: () => {
          targetStore.registerEnvironment({
            environmentId: sandboxEnvironmentId,
            label: record.name,
            role: "sandbox",
            sandboxId: record.id,
            sandboxName: record.name,
            endpointUrl: record.hostEndpoint,
          });
        },
        catch: (cause) =>
          new StoreError({
            operation: "hub.registerEnvironment",
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to pre-register sandbox in embedded hub.", {
            sandboxId: record.id,
            environmentId: sandboxEnvironmentId,
            error,
          }),
        ),
      );
    }

    if (spec.t3Bootstrap.autoPairPeerLink && record.hostEndpoint !== null) {
      if (Option.isSome(peerLinksOpt)) {
        const pairingCode =
          spec.labels["t3.pairingCode"]?.trim() || spec.envs.T3CODE_PAIRING_CODE?.trim();
        if (pairingCode !== undefined && pairingCode.length > 0) {
          const linked = yield* peerLinksOpt.value
            .link({
              url: record.hostEndpoint,
              pairingCode,
              access: "full-access",
              ...(sandboxEnvironmentId !== null
                ? { expectedEnvironmentId: EnvironmentId.make(sandboxEnvironmentId) }
                : {}),
              expectedLabel: record.name,
            })
            .pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning("Failed to auto-pair sandbox peer link.", {
                  sandboxId: record.id,
                  hostEndpoint: record.hostEndpoint,
                  error,
                }).pipe(Effect.as(false)),
              ),
            );
          if (linked) {
            record = yield* service.updateMetadata(record.id, { peerLinked: true });
          }
        } else {
          yield* Effect.logInfo(
            "Skipping sandbox peer auto-pairing until pairing code is available.",
            {
              sandboxId: record.id,
              hostEndpoint: record.hostEndpoint,
            },
          );
        }
      }
    }

    return record;
  });

  const start = Effect.fn("MicrosandboxServerService.start")(function* (id: MicrosandboxId) {
    const service = yield* getService();
    const record = yield* service.start(id);
    yield* reportHubStatus(record, "online");
    return record;
  });

  const stop = Effect.fn("MicrosandboxServerService.stop")(function* (
    id: MicrosandboxId,
    options?: DriverStopOptions,
  ) {
    const service = yield* getService();
    const record = yield* service.stop(id, options);
    yield* reportHubStatus(record, "stopped");
    return record;
  });

  const pause = Effect.fn("MicrosandboxServerService.pause")(function* (id: MicrosandboxId) {
    const service = yield* getService();
    const record = yield* service.pause(id);
    yield* reportHubStatus(record, "paused");
    return record;
  });

  const resume = Effect.fn("MicrosandboxServerService.resume")(function* (id: MicrosandboxId) {
    const service = yield* getService();
    const record = yield* service.resume(id);
    yield* reportHubStatus(record, "online");
    return record;
  });

  const restart = Effect.fn("MicrosandboxServerService.restart")(function* (id: MicrosandboxId) {
    const service = yield* getService();
    const record = yield* service.restart(id);
    yield* reportHubStatus(record, "online");
    return record;
  });

  const destroy = Effect.fn("MicrosandboxServerService.destroy")(function* (
    id: MicrosandboxId,
    options?: DriverDestroyOptions,
  ) {
    const service = yield* getService();
    const existing = yield* service.get(id);
    if (existing.hubTokenId !== null && Option.isSome(hubOpt) && hubOpt.value.isEnabled) {
      yield* hubOpt.value.revokeToken(existing.hubTokenId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to revoke sandbox hub token during destroy.", {
            sandboxId: id,
            hubTokenId: existing.hubTokenId,
            error,
          }),
        ),
      );
    }
    yield* reportHubStatus(existing, "stopped");
    yield* service.destroy(id, options);
  });

  const list = Effect.fn("MicrosandboxServerService.list")(function* () {
    return yield* (yield* getService()).list();
  });
  const get = Effect.fn("MicrosandboxServerService.get")(function* (id: MicrosandboxId) {
    return yield* (yield* getService()).get(id);
  });
  const exec = Effect.fn("MicrosandboxServerService.exec")(function* (
    input: MicrosandboxExecInput,
  ) {
    return yield* (yield* getService()).exec(input);
  });
  const logs = Effect.fn("MicrosandboxServerService.logs")(function* (
    id: MicrosandboxId,
    options?: DriverLogsOptions,
  ) {
    return yield* (yield* getService()).logs(id, options);
  });
  const metrics = Effect.fn("MicrosandboxServerService.metrics")(function* (id: MicrosandboxId) {
    return yield* (yield* getService()).metrics(id);
  });
  const checkpoint = Effect.fn("MicrosandboxServerService.checkpoint")(function* (
    input: MicrosandboxCheckpointInput,
  ) {
    return yield* (yield* getService()).checkpoint(input);
  });
  const fork = Effect.fn("MicrosandboxServerService.fork")(function* (
    input: MicrosandboxForkInput,
  ) {
    return yield* (yield* getService()).fork(input);
  });
  const listSnapshots = Effect.fn("MicrosandboxServerService.listSnapshots")(function* (
    id: MicrosandboxId,
  ) {
    return yield* (yield* getService()).listSnapshots(id);
  });
  const reconcile = Effect.fn("MicrosandboxServerService.reconcile")(function* () {
    return yield* (yield* getService()).reconcile();
  });

  return MicrosandboxServerService.of({
    list,
    get,
    create,
    start,
    stop,
    pause,
    resume,
    restart,
    destroy,
    exec,
    logs,
    metrics,
    checkpoint,
    fork,
    listSnapshots,
    reconcile,
  });
});

/** Layer providing MicrosandboxServerService with lazy driver selection and scoped SQLite cleanup. */
export const layer: Layer.Layer<
  MicrosandboxServerService,
  never,
  ServerConfig.ServerConfig | Path.Path
> = Layer.effect(MicrosandboxServerService, make);

export const makeMicrosandboxServerService: Effect.Effect<
  MicrosandboxServerServiceShape,
  never,
  ServerConfig.ServerConfig | Path.Path | Scope.Scope
> = make;
