// oxlint-disable-next-line effecttsgo/node-builtin-import -- generates unique sandbox and snapshot IDs
import * as NodeCrypto from "node:crypto";

import {
  MicrosandboxId,
  type IsoDateTime,
  type MicrosandboxCheckpointInput,
  type MicrosandboxExecInput,
  type MicrosandboxExecResult,
  type MicrosandboxForkInput,
  type MicrosandboxMetrics,
  type MicrosandboxPublishedPort,
  type MicrosandboxRecord,
  type MicrosandboxSnapshotRecord,
  type MicrosandboxSpec,
  type MicrosandboxStatus,
  type MicrosandboxVolumeMount,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  allocateLoopbackPort,
  buildT3SandboxEnv,
  resolveHostEndpoint,
  resolveSecretEnvs,
} from "./bootstrap.ts";
import { makeCliMicrosandboxDriver, type CliMicrosandboxDriverOptions } from "./cliDriver.ts";
import {
  MicrosandboxDriver,
  type DriverDestroyOptions,
  type DriverLogsOptions,
  type DriverSandboxStatus,
  type DriverStopOptions,
  type MicrosandboxDriverKind,
  type MicrosandboxDriverShape,
} from "./driver.ts";
import {
  AlreadyExistsError,
  DriverUnavailableError,
  NotFoundError,
  type MicrosandboxError,
} from "./errors.ts";
import {
  makeInMemoryMicrosandboxDriver,
  type InMemoryMicrosandboxDriverOptions,
} from "./memoryDriver.ts";
import { makeSdkMicrosandboxDriver, type SdkMicrosandboxDriverOptions } from "./sdkDriver.ts";
import { MicrosandboxStore, makeMicrosandboxStore } from "./store.ts";

const nowIso = Effect.map(Clock.currentTimeMillis, (ms) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)),
);

export type MicrosandboxDriverSelection = "auto" | MicrosandboxDriverKind;

export interface SelectDriverOptions {
  readonly driver: MicrosandboxDriverSelection;
  readonly sdkDriver?: MicrosandboxDriverShape;
  readonly cliDriver?: MicrosandboxDriverShape;
  readonly memoryDriver?: MicrosandboxDriverShape;
  readonly sdkOptions?: SdkMicrosandboxDriverOptions;
  readonly cliOptions?: CliMicrosandboxDriverOptions;
  readonly memoryOptions?: InMemoryMicrosandboxDriverOptions;
}

export interface MicrosandboxStatusEvent {
  readonly sandboxId: MicrosandboxId;
  readonly name: string;
  readonly status: MicrosandboxStatus;
  readonly previousStatus: MicrosandboxStatus | null;
  readonly record: MicrosandboxRecord;
  readonly timestamp: IsoDateTime;
}

export interface MicrosandboxCreateOptions {
  readonly hubUrl?: string;
  readonly hubToken?: string;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface MicrosandboxMetadataPatch {
  readonly environmentId?: string | null;
  readonly hubTokenId?: string | null;
  readonly peerLinked?: boolean;
  readonly hostEndpoint?: string | null;
  readonly lastError?: string | null;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface MicrosandboxServiceShape {
  readonly driverKind: MicrosandboxDriverKind;
  readonly create: (
    spec: MicrosandboxSpec,
    options?: MicrosandboxCreateOptions,
  ) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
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
  readonly get: (id: MicrosandboxId) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly list: () => Effect.Effect<ReadonlyArray<MicrosandboxRecord>, MicrosandboxError>;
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
  readonly updateMetadata: (
    id: MicrosandboxId,
    patch: MicrosandboxMetadataPatch,
  ) => Effect.Effect<MicrosandboxRecord, MicrosandboxError>;
  readonly subscribeStatusEvents: Stream.Stream<MicrosandboxStatusEvent>;
}

export class MicrosandboxService extends Context.Service<
  MicrosandboxService,
  MicrosandboxServiceShape
>()("@t3tools/microsandbox/MicrosandboxService") {}

/** Selects a concrete driver without silently falling back to the in-memory driver. */
export const selectDriver = Effect.fn("microsandbox.selectDriver")(function* (
  options: SelectDriverOptions,
): Effect.fn.Return<MicrosandboxDriverShape, DriverUnavailableError> {
  if (options.driver === "memory") {
    return options.memoryDriver ?? makeInMemoryMicrosandboxDriver(options.memoryOptions);
  }

  const getSdk = () => options.sdkDriver ?? makeSdkMicrosandboxDriver(options.sdkOptions);
  const getCli = () => options.cliDriver ?? makeCliMicrosandboxDriver(options.cliOptions);

  if (options.driver === "sdk") {
    const sdk = getSdk();
    if (yield* sdk.isAvailable) return sdk;
    return yield* new DriverUnavailableError({
      driver: "sdk",
      reason: 'Optional package "microsandbox" could not be loaded.',
    });
  }

  if (options.driver === "cli") {
    const cli = getCli();
    if (yield* cli.isAvailable) return cli;
    return yield* new DriverUnavailableError({
      driver: "cli",
      reason: 'CLI executable "msb" is not available.',
    });
  }

  const sdk = getSdk();
  if (yield* sdk.isAvailable) return sdk;

  const cli = getCli();
  if (yield* cli.isAvailable) return cli;

  return yield* new DriverUnavailableError({
    driver: "auto",
    reason: 'Neither the "microsandbox" SDK nor the "msb" CLI is available.',
  });
});

const ensurePersistentVolumes = (
  spec: MicrosandboxSpec,
): ReadonlyArray<MicrosandboxVolumeMount> => {
  const volumes = [...spec.volumes];
  if (!spec.persistent) return volumes;
  const ensureMount = (guestPath: string, suffix: string) => {
    const normalized = guestPath.replace(/\/+$/u, "") || "/";
    const exists = volumes.some(
      (vol) => (vol.guestPath.replace(/\/+$/u, "") || "/") === normalized,
    );
    if (!exists) {
      volumes.push({
        name: `${spec.name}-${suffix}`,
        guestPath,
        createIfMissing: true,
      });
    }
  };
  ensureMount(spec.workdir, "workspace");
  ensureMount(spec.t3Bootstrap.guestStateDir, "state");
  return volumes;
};

const portsEqual = (
  a: ReadonlyArray<MicrosandboxPublishedPort>,
  b: ReadonlyArray<MicrosandboxPublishedPort>,
): boolean =>
  a.length === b.length &&
  a.every((entry, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      entry.hostPort === other.hostPort &&
      entry.guestPort === other.guestPort &&
      entry.protocol === other.protocol &&
      entry.hostBind === other.hostBind
    );
  });

/** Builds a MicrosandboxService from injected driver and store dependencies. */
export const makeMicrosandboxService: Effect.Effect<
  MicrosandboxServiceShape,
  never,
  MicrosandboxDriver | MicrosandboxStore | Scope.Scope
> = Effect.gen(function* () {
  const driver = yield* MicrosandboxDriver;
  const store = yield* MicrosandboxStore;
  const statusEvents = yield* Effect.acquireRelease(
    PubSub.unbounded<MicrosandboxStatusEvent>(),
    PubSub.shutdown,
  );

  const emitStatus = Effect.fn("MicrosandboxService.emitStatus")(function* (
    record: MicrosandboxRecord,
    previousStatus: MicrosandboxStatus | null,
  ) {
    const timestamp = yield* nowIso;
    yield* PubSub.publish(statusEvents, {
      sandboxId: record.id,
      name: record.name,
      status: record.status,
      previousStatus,
      record,
      timestamp,
    });
  });

  const requireRecord = (
    id: MicrosandboxId,
  ): Effect.Effect<MicrosandboxRecord, MicrosandboxError> =>
    store.get(id).pipe(
      Effect.filterOrFail(
        (record): record is MicrosandboxRecord => record !== null,
        () => new NotFoundError({ id, resource: "sandbox" }),
      ),
    );

  const applyDriverStatus = Effect.fn("MicrosandboxService.applyDriverStatus")(function* (
    existing: MicrosandboxRecord,
    driverStatus: DriverSandboxStatus,
  ): Effect.fn.Return<MicrosandboxRecord, MicrosandboxError> {
    const nextPorts = driverStatus.publishedPorts ?? existing.publishedPorts;
    const nextEndpoint =
      driverStatus.publishedPorts !== undefined
        ? (resolveHostEndpoint(
            driverStatus.publishedPorts,
            existing.publishedPorts[0]?.guestPort ?? 3773,
          ) ?? existing.hostEndpoint)
        : existing.hostEndpoint;
    const updated = yield* store.update(existing.id, {
      status: driverStatus.status,
      publishedPorts: nextPorts,
      hostEndpoint: nextEndpoint,
      ...(driverStatus.lastError !== undefined ? { lastError: driverStatus.lastError } : {}),
    });
    yield* emitStatus(updated, existing.status);
    return updated;
  });

  const create = Effect.fn("MicrosandboxService.create")(function* (
    spec: MicrosandboxSpec,
    options?: MicrosandboxCreateOptions,
  ): Effect.fn.Return<MicrosandboxRecord, MicrosandboxError> {
    const duplicate = yield* store.getByName(spec.name);
    if (duplicate !== null) {
      return yield* new AlreadyExistsError({ identifier: spec.name, resource: "sandbox" });
    }

    const id = MicrosandboxId.make(`msb-${NodeCrypto.randomUUID()}`);
    const publishedPorts: Array<MicrosandboxPublishedPort> = [...spec.network.publishPorts];

    if (spec.t3Bootstrap.autoStartT3) {
      const guestPort = spec.t3Bootstrap.guestPort;
      const existingIndex = publishedPorts.findIndex((entry) => entry.guestPort === guestPort);
      if (existingIndex === -1) {
        const hostPort = yield* allocateLoopbackPort();
        publishedPorts.push({
          hostPort,
          guestPort,
          protocol: "tcp",
          hostBind: "127.0.0.1",
        });
      } else {
        const current = publishedPorts[existingIndex]!;
        if (current.hostPort === undefined) {
          const hostPort = yield* allocateLoopbackPort();
          publishedPorts[existingIndex] = { ...current, hostPort };
        }
      }
    }

    const volumes = ensurePersistentVolumes(spec);
    const resolvedSecrets = resolveSecretEnvs(spec.secretEnvs, options?.hostEnv);
    const hubUrl = options?.hubUrl ?? spec.t3Bootstrap.hubUrl;
    const extraEnv: Record<string, string> = {
      ...options?.extraEnv,
      ...(spec.t3Bootstrap.autoStartT3 || hubUrl !== undefined || options?.hubToken !== undefined
        ? buildT3SandboxEnv({
            sandboxId: id,
            sandboxName: spec.name,
            ...(hubUrl !== undefined ? { hubUrl } : {}),
            ...(options?.hubToken !== undefined ? { hubToken: options.hubToken } : {}),
            secretEnvs: resolvedSecrets,
            ...(options?.hostEnv !== undefined ? { hostEnv: options.hostEnv } : {}),
          })
        : {}),
    };

    const effectiveSpec: MicrosandboxSpec = {
      ...spec,
      volumes,
      secretEnvs: resolvedSecrets,
      network: {
        ...spec.network,
        publishPorts: publishedPorts,
      },
    };

    const handle = yield* driver.create(effectiveSpec, { publishedPorts, extraEnv });
    const finalPorts = handle.publishedPorts.length > 0 ? handle.publishedPorts : publishedPorts;
    const hostEndpoint = resolveHostEndpoint(finalPorts, spec.t3Bootstrap.guestPort);
    const now = yield* nowIso;

    const record: MicrosandboxRecord = {
      id,
      name: spec.name,
      environmentId: null,
      driverKind: driver.driverKind,
      status: handle.status,
      image: spec.image,
      cpus: spec.cpus,
      memoryMiB: spec.memoryMiB,
      rootDiskMiB: spec.rootDiskMiB ?? null,
      persistent: spec.persistent,
      workdir: spec.workdir,
      securityProfile: spec.securityProfile,
      volumes,
      publishedPorts: finalPorts,
      hostEndpoint,
      hubTokenId: null,
      peerLinked: false,
      parentSandboxId: null,
      labels: spec.labels,
      lastError: handle.lastError ?? null,
      createdAt: now,
      updatedAt: now,
    };

    const inserted = yield* store
      .insert(record)
      .pipe(
        Effect.tapError(() =>
          driver.destroy(spec.name, { removeVolumes: false }).pipe(Effect.ignore),
        ),
      );
    yield* emitStatus(inserted, null);
    return inserted;
  });

  const start = Effect.fn("MicrosandboxService.start")(function* (id: MicrosandboxId) {
    const existing = yield* requireRecord(id);
    const nextStatus = yield* driver.start(existing.name);
    return yield* applyDriverStatus(existing, nextStatus);
  });

  const stop = Effect.fn("MicrosandboxService.stop")(function* (
    id: MicrosandboxId,
    options?: DriverStopOptions,
  ) {
    const existing = yield* requireRecord(id);
    const nextStatus = yield* driver.stop(existing.name, options);
    return yield* applyDriverStatus(existing, nextStatus);
  });

  const pause = Effect.fn("MicrosandboxService.pause")(function* (id: MicrosandboxId) {
    const existing = yield* requireRecord(id);
    const nextStatus = yield* driver.pause(existing.name);
    return yield* applyDriverStatus(existing, nextStatus);
  });

  const resume = Effect.fn("MicrosandboxService.resume")(function* (id: MicrosandboxId) {
    const existing = yield* requireRecord(id);
    const nextStatus = yield* driver.resume(existing.name);
    return yield* applyDriverStatus(existing, nextStatus);
  });

  const restart = Effect.fn("MicrosandboxService.restart")(function* (id: MicrosandboxId) {
    const existing = yield* requireRecord(id);
    if (existing.status !== "stopped" && existing.status !== "created") {
      yield* driver.stop(existing.name);
    }
    const nextStatus = yield* driver.start(existing.name);
    return yield* applyDriverStatus(existing, nextStatus);
  });

  const destroy = Effect.fn("MicrosandboxService.destroy")(function* (
    id: MicrosandboxId,
    options?: DriverDestroyOptions,
  ) {
    const existing = yield* requireRecord(id);
    yield* driver.destroy(existing.name, options).pipe(
      Effect.catchTags({
        NotFound: () => Effect.void,
      }),
    );
    yield* store.delete(id);
    const updatedAt = yield* nowIso;
    const stoppedRecord: MicrosandboxRecord = {
      ...existing,
      status: "stopped",
      updatedAt,
    };
    yield* emitStatus(stoppedRecord, existing.status);
  });

  const exec = Effect.fn("MicrosandboxService.exec")(function* (input: MicrosandboxExecInput) {
    const existing = yield* requireRecord(input.id);
    return yield* driver.exec(existing.name, {
      command: input.command,
      ...(input.args !== undefined ? { args: input.args } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
  });

  const get = (id: MicrosandboxId): Effect.Effect<MicrosandboxRecord, MicrosandboxError> =>
    requireRecord(id);

  const list = (): Effect.Effect<ReadonlyArray<MicrosandboxRecord>, MicrosandboxError> =>
    store.list();

  const logs = Effect.fn("MicrosandboxService.logs")(function* (
    id: MicrosandboxId,
    options?: DriverLogsOptions,
  ) {
    const existing = yield* requireRecord(id);
    return yield* driver.logs(existing.name, options);
  });

  const metrics = Effect.fn("MicrosandboxService.metrics")(function* (id: MicrosandboxId) {
    const existing = yield* requireRecord(id);
    return yield* driver.metrics(existing.name, existing.id);
  });

  const checkpoint = Effect.fn("MicrosandboxService.checkpoint")(function* (
    input: MicrosandboxCheckpointInput,
  ) {
    const existing = yield* requireRecord(input.id);
    const duplicate = yield* store.getSnapshot(existing.id, input.name);
    if (duplicate !== null) {
      return yield* new AlreadyExistsError({ identifier: input.name, resource: "snapshot" });
    }
    yield* driver.checkpoint(existing.name, input.name);
    const createdAt = yield* nowIso;
    const snapshot: MicrosandboxSnapshotRecord = {
      id: `snap-${NodeCrypto.randomUUID()}`,
      sandboxId: existing.id,
      name: input.name,
      createdAt,
      labels: input.labels ?? {},
    };
    return yield* store.insertSnapshot(snapshot);
  });

  const fork = Effect.fn("MicrosandboxService.fork")(function* (input: MicrosandboxForkInput) {
    const source = yield* requireRecord(input.id);
    const duplicate = yield* store.getByName(input.name);
    if (duplicate !== null) {
      return yield* new AlreadyExistsError({ identifier: input.name, resource: "sandbox" });
    }
    if (input.snapshotName !== undefined) {
      const snapshot = yield* store.getSnapshot(source.id, input.snapshotName);
      if (snapshot === null) {
        return yield* new NotFoundError({
          id: `${source.name}:${input.snapshotName}`,
          resource: "snapshot",
        });
      }
    }

    const handle = yield* driver.fork(source.name, input.name, {
      ...(input.snapshotName !== undefined ? { snapshotName: input.snapshotName } : {}),
      ...(input.autoStart !== undefined ? { autoStart: input.autoStart } : {}),
    });

    const forkedVolumes = source.volumes.map((vol) => ({
      ...vol,
      name: `${input.name}-${vol.name}`,
    }));
    const now = yield* nowIso;
    const record: MicrosandboxRecord = {
      id: MicrosandboxId.make(`msb-${NodeCrypto.randomUUID()}`),
      name: input.name,
      environmentId: null,
      driverKind: driver.driverKind,
      status: handle.status,
      image: source.image,
      cpus: source.cpus,
      memoryMiB: source.memoryMiB,
      rootDiskMiB: source.rootDiskMiB,
      persistent: source.persistent,
      workdir: source.workdir,
      securityProfile: source.securityProfile,
      volumes: forkedVolumes,
      publishedPorts: handle.publishedPorts,
      hostEndpoint: resolveHostEndpoint(
        handle.publishedPorts,
        source.publishedPorts[0]?.guestPort ?? 3773,
      ),
      hubTokenId: null,
      peerLinked: false,
      parentSandboxId: source.id,
      labels: source.labels,
      lastError: handle.lastError ?? null,
      createdAt: now,
      updatedAt: now,
    };

    const inserted = yield* store
      .insert(record)
      .pipe(
        Effect.tapError(() =>
          driver.destroy(input.name, { removeVolumes: true }).pipe(Effect.ignore),
        ),
      );
    yield* emitStatus(inserted, null);
    return inserted;
  });

  const listSnapshots = Effect.fn("MicrosandboxService.listSnapshots")(function* (
    id: MicrosandboxId,
  ) {
    yield* requireRecord(id);
    return yield* store.listSnapshots(id);
  });

  const reconcile = Effect.fn("MicrosandboxService.reconcile")(function* () {
    const records = yield* store.list();
    const liveStatuses = yield* driver.list();
    const byName = new Map<string, DriverSandboxStatus>(
      liveStatuses.map((entry) => [entry.name, entry]),
    );

    const results: Array<MicrosandboxRecord> = [];
    for (const record of records) {
      const live = byName.get(record.name);
      if (live === undefined) {
        if (record.status !== "stopped" && record.status !== "crashed") {
          const updated = yield* store.update(record.id, {
            status: "stopped",
            lastError: "Sandbox missing from driver during reconcile.",
          });
          yield* emitStatus(updated, record.status);
          results.push(updated);
        } else {
          results.push(record);
        }
        continue;
      }

      const nextPorts = live.publishedPorts ?? record.publishedPorts;
      const changed =
        live.status !== record.status || !portsEqual(nextPorts, record.publishedPorts);
      if (changed) {
        const updated = yield* store.update(record.id, {
          status: live.status,
          publishedPorts: nextPorts,
          ...(live.lastError !== undefined ? { lastError: live.lastError } : {}),
        });
        yield* emitStatus(updated, record.status);
        results.push(updated);
      } else {
        results.push(record);
      }
    }
    return results;
  });

  const updateMetadata = Effect.fn("MicrosandboxService.updateMetadata")(function* (
    id: MicrosandboxId,
    patch: MicrosandboxMetadataPatch,
  ) {
    const existing = yield* requireRecord(id);
    return yield* store.update(existing.id, patch);
  });

  return MicrosandboxService.of({
    driverKind: driver.driverKind,
    create,
    start,
    stop,
    pause,
    resume,
    restart,
    destroy,
    exec,
    get,
    list,
    logs,
    metrics,
    checkpoint,
    fork,
    listSnapshots,
    reconcile,
    updateMetadata,
    subscribeStatusEvents: Stream.fromPubSub(statusEvents),
  });
});

/** Layer providing MicrosandboxService from MicrosandboxDriver and MicrosandboxStore layers. */
export const layer: Layer.Layer<
  MicrosandboxService,
  never,
  MicrosandboxDriver | MicrosandboxStore
> = Layer.effect(MicrosandboxService, makeMicrosandboxService);

export interface MicrosandboxLayerConfig extends SelectDriverOptions {
  readonly dbPath: string;
}

/** Convenience layer selecting the driver, opening the SQLite store, and building the service. */
export const layerFromConfig = (
  config: MicrosandboxLayerConfig,
): Layer.Layer<MicrosandboxService, MicrosandboxError> => {
  const driverLayer = Layer.effect(MicrosandboxDriver, selectDriver(config));
  const storeLayer = Layer.effect(
    MicrosandboxStore,
    Effect.acquireRelease(makeMicrosandboxStore(config.dbPath), (store) =>
      store.close().pipe(Effect.ignore),
    ),
  );
  return layer.pipe(Layer.provide(Layer.merge(driverLayer, storeLayer)));
};
