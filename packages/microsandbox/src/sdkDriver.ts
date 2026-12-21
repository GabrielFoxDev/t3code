import type {
  MicrosandboxContextConfig,
  MicrosandboxExecResult,
  MicrosandboxId,
  MicrosandboxMetrics,
  MicrosandboxPublishedPort,
  MicrosandboxSpec,
  MicrosandboxStatus,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type {
  DriverCreateOptions,
  DriverDestroyOptions,
  DriverExecInput,
  DriverForkOptions,
  DriverLogsOptions,
  DriverSandboxHandle,
  DriverSandboxStatus,
  DriverStopOptions,
  MicrosandboxDriverShape,
} from "./driver.ts";
import {
  AlreadyExistsError,
  DriverUnavailableError,
  ExecFailedError,
  InvalidStateError,
  NotFoundError,
  type MicrosandboxError,
} from "./errors.ts";

export interface SdkExecResult {
  readonly exitCode?: number;
  readonly exit_code?: number;
  readonly code?: number;
  readonly stdout?: string | (() => string | Promise<string>);
  readonly stderr?: string | (() => string | Promise<string>);
  readonly durationMs?: number;
}

export interface SdkStatusResult {
  readonly name?: string;
  readonly status?: string;
  readonly state?: string;
  readonly pid?: number | null;
  readonly uptimeSeconds?: number | null;
  readonly publishedPorts?: ReadonlyArray<MicrosandboxPublishedPort>;
  readonly image?: string;
  readonly cpus?: number;
  readonly memoryMiB?: number;
  readonly lastError?: string | null;
}

export interface SdkMetricsResult {
  readonly cpuUsagePercent?: number | null;
  readonly memoryUsedBytes?: number | null;
  readonly memoryLimitBytes?: number | null;
  readonly diskUsedBytes?: number | null;
  readonly uptimeSeconds?: number | null;
  readonly observedAt?: string;
}

export interface SdkSandbox {
  readonly name?: string;
  readonly start: () => Promise<unknown>;
  readonly stop: (options?: { timeoutMs?: number; force?: boolean }) => Promise<unknown>;
  readonly pause: () => Promise<unknown>;
  readonly resume: () => Promise<unknown>;
  readonly destroy: (options?: { removeVolumes?: boolean }) => Promise<unknown>;
  readonly exec: (
    command: string,
    args?: ReadonlyArray<string>,
    options?: {
      cwd?: string;
      env?: Readonly<Record<string, string>>;
      timeoutMs?: number;
    },
  ) => Promise<SdkExecResult>;
  readonly status: () => Promise<SdkStatusResult | string>;
  readonly metrics: () => Promise<SdkMetricsResult>;
  readonly checkpoint: (snapshotName: string) => Promise<unknown>;
  readonly fork: (
    targetName: string,
    options?: { snapshotName?: string; autoStart?: boolean },
  ) => Promise<SdkSandbox | SdkStatusResult | void>;
  readonly logs?: (options?: { tail?: number }) => Promise<ReadonlyArray<string> | string>;
}

export interface SdkSandboxBuilder {
  readonly image: (value: string) => SdkSandboxBuilder;
  readonly cpus: (value: number) => SdkSandboxBuilder;
  readonly memory: (value: number) => SdkSandboxBuilder;
  readonly rootDisk: (value: number) => SdkSandboxBuilder;
  readonly detached: (value: boolean) => SdkSandboxBuilder;
  readonly ephemeral: (value: boolean) => SdkSandboxBuilder;
  readonly workdir: (value: string) => SdkSandboxBuilder;
  readonly security: (value: string) => SdkSandboxBuilder;
  readonly portBind: (
    hostPort: number,
    guestPort: number,
    protocol?: "tcp" | "udp",
  ) => SdkSandboxBuilder;
  readonly volume: (
    name: string,
    guestPath: string,
    options?: { readOnly?: boolean; createIfMissing?: boolean },
  ) => SdkSandboxBuilder;
  readonly disableNetwork: () => SdkSandboxBuilder;
  readonly envs: (envs: Readonly<Record<string, string>>) => SdkSandboxBuilder;
  readonly secretEnv: (envVar: string, allowedHost: string, value?: string) => SdkSandboxBuilder;
  readonly labels: (labels: Readonly<Record<string, string>>) => SdkSandboxBuilder;
  readonly context?: (ctx: unknown) => SdkSandboxBuilder;
  readonly connectOrCreate: () => Promise<SdkSandbox>;
  readonly create: () => Promise<SdkSandbox>;
}

export interface SdkContextConstructor {
  new (options?: Record<string, unknown>): unknown;
}

export interface SdkModule {
  readonly LocalContext?: SdkContextConstructor;
  readonly RemoteContext?: SdkContextConstructor;
  readonly Sandbox: {
    readonly builder: (name: string) => SdkSandboxBuilder;
    readonly get?: (name: string, context?: unknown) => Promise<SdkSandbox | null>;
    readonly connect?: (name: string, context?: unknown) => Promise<SdkSandbox>;
    readonly list?: (context?: unknown) => Promise<ReadonlyArray<SdkStatusResult>>;
  };
}

export interface SdkMicrosandboxDriverOptions {
  readonly loadModule?: () => Promise<unknown>;
  readonly context?: MicrosandboxContextConfig;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

const nowIso = Effect.map(Clock.currentTimeMillis, (ms) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)),
);

const defaultLoadModule = (): Promise<unknown> => {
  const moduleName = "microsandbox";
  return import(/* @vite-ignore */ moduleName);
};

const isSdkModule = (value: unknown): value is SdkModule => {
  if (typeof value !== "object" || value === null) return false;
  if (!("Sandbox" in value)) return false;
  const sandbox = value.Sandbox;
  return (
    typeof sandbox === "object" &&
    sandbox !== null &&
    "builder" in sandbox &&
    typeof sandbox.builder === "function"
  );
};

const normalizeStatus = (raw: string | undefined): MicrosandboxStatus => {
  switch (raw?.toLowerCase()) {
    case "created":
      return "created";
    case "starting":
      return "starting";
    case "running":
      return "running";
    case "draining":
      return "draining";
    case "paused":
    case "suspended":
      return "paused";
    case "crashed":
    case "failed":
      return "crashed";
    case "stopped":
    case "exited":
    default:
      return "stopped";
  }
};

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const mapSdkError = (
  action: string,
  name: string,
  cause: unknown,
  command?: string,
): MicrosandboxError => {
  const message = errorMessage(cause);
  if (/not found|no such sandbox/i.test(message)) {
    return new NotFoundError({ id: name, resource: "sandbox" });
  }
  if (/already exists/i.test(message)) {
    return new AlreadyExistsError({ identifier: name, resource: "sandbox" });
  }
  if (/invalid state|cannot (start|stop|pause|resume)/i.test(message)) {
    return new InvalidStateError({ id: name, status: "unknown", action, reason: message });
  }
  if (command !== undefined) {
    return new ExecFailedError({ id: name, command, reason: message, cause });
  }
  return new ExecFailedError({ id: name, command: action, reason: message, cause });
};

const createContextInstance = (
  mod: SdkModule,
  config: MicrosandboxContextConfig | undefined,
): unknown => {
  if (config === undefined) return undefined;
  const useRemote =
    config.kind === "remote" || (config.kind === "auto" && config.apiUrl !== undefined);
  if (useRemote && mod.RemoteContext !== undefined) {
    const opts: Record<string, unknown> = {};
    if (config.apiUrl !== undefined) opts.apiUrl = config.apiUrl;
    if (config.apiKey !== undefined) opts.apiKey = config.apiKey;
    if (config.profile !== undefined) opts.profile = config.profile;
    if (config.computeType !== undefined) opts.computeType = config.computeType;
    return new mod.RemoteContext(opts);
  }
  if (mod.LocalContext !== undefined) {
    const opts: Record<string, unknown> = {};
    if (config.home !== undefined) opts.home = config.home;
    if (config.configPath !== undefined) opts.configPath = config.configPath;
    if (config.profile !== undefined) opts.profile = config.profile;
    return new mod.LocalContext(opts);
  }
  return undefined;
};

const toDriverStatus = (
  fallbackName: string,
  raw: SdkStatusResult | string | undefined,
): DriverSandboxStatus => {
  if (typeof raw === "string") {
    return { name: fallbackName, status: normalizeStatus(raw) };
  }
  if (raw === undefined) {
    return { name: fallbackName, status: "stopped" };
  }
  return {
    name: raw.name ?? fallbackName,
    status: normalizeStatus(raw.status ?? raw.state),
    ...(raw.publishedPorts !== undefined ? { publishedPorts: raw.publishedPorts } : {}),
    ...(raw.pid !== undefined ? { pid: raw.pid } : {}),
    ...(raw.uptimeSeconds !== undefined ? { uptimeSeconds: raw.uptimeSeconds } : {}),
    ...(raw.image !== undefined ? { image: raw.image } : {}),
    ...(raw.cpus !== undefined ? { cpus: raw.cpus } : {}),
    ...(raw.memoryMiB !== undefined ? { memoryMiB: raw.memoryMiB } : {}),
    ...(raw.lastError !== undefined ? { lastError: raw.lastError } : {}),
  };
};

const resolveExecStream = async (
  stream: string | (() => string | Promise<string>) | undefined,
): Promise<string> => {
  if (stream === undefined) return "";
  if (typeof stream === "function") return await stream();
  return stream;
};

const isSdkSandbox = (value: unknown): value is SdkSandbox =>
  typeof value === "object" &&
  value !== null &&
  "start" in value &&
  typeof value.start === "function" &&
  "exec" in value &&
  typeof value.exec === "function";

/** Creates a driver backed by the optional `microsandbox` Node SDK. */
export const makeSdkMicrosandboxDriver = (
  options: SdkMicrosandboxDriverOptions = {},
): MicrosandboxDriverShape => {
  const loadModule = options.loadModule ?? defaultLoadModule;
  const handles = new Map<string, SdkSandbox>();
  let loadedModule: SdkModule | null | undefined = undefined;

  const ensureModule = (): Effect.Effect<SdkModule, DriverUnavailableError> =>
    Effect.tryPromise({
      try: async () => {
        if (loadedModule !== undefined) {
          if (loadedModule === null) {
            throw new Error('Optional package "microsandbox" is unavailable.');
          }
          return loadedModule;
        }
        const candidate = await loadModule();
        if (!isSdkModule(candidate)) {
          loadedModule = null;
          throw new Error('Loaded "microsandbox" module does not expose Sandbox.builder.');
        }
        loadedModule = candidate;
        return candidate;
      },
      catch: (cause) =>
        new DriverUnavailableError({
          driver: "sdk",
          reason: errorMessage(cause),
          cause,
        }),
    });

  const isAvailable: Effect.Effect<boolean> = ensureModule().pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

  const resolveSandbox = Effect.fn("SdkMicrosandboxDriver.resolveSandbox")(function* (
    name: string,
  ): Effect.fn.Return<SdkSandbox, MicrosandboxError> {
    const cached = handles.get(name);
    if (cached !== undefined) return cached;
    const mod = yield* ensureModule();
    const ctx = createContextInstance(mod, options.context);
    const sandbox = yield* Effect.tryPromise({
      try: async () => {
        if (mod.Sandbox.connect !== undefined) {
          return await mod.Sandbox.connect(name, ctx);
        }
        if (mod.Sandbox.get !== undefined) {
          const found = await mod.Sandbox.get(name, ctx);
          if (found === null) {
            throw new Error(`Sandbox "${name}" not found`);
          }
          return found;
        }
        const builder = mod.Sandbox.builder(name);
        const withCtx =
          ctx !== undefined && builder.context !== undefined ? builder.context(ctx) : builder;
        return await withCtx.connectOrCreate();
      },
      catch: (cause) => mapSdkError("connect", name, cause),
    });
    handles.set(name, sandbox);
    return sandbox;
  });

  const readStatus = (
    name: string,
    sandbox: SdkSandbox,
  ): Effect.Effect<DriverSandboxStatus, MicrosandboxError> =>
    Effect.tryPromise({
      try: async () => toDriverStatus(name, await sandbox.status()),
      catch: (cause) => mapSdkError("status", name, cause),
    });

  const create = Effect.fn("SdkMicrosandboxDriver.create")(function* (
    spec: MicrosandboxSpec,
    createOptions?: DriverCreateOptions,
  ): Effect.fn.Return<DriverSandboxHandle, MicrosandboxError> {
    const mod = yield* ensureModule();
    const ctx = createContextInstance(mod, spec.context ?? options.context);
    const publishedPorts = createOptions?.publishedPorts ?? spec.network.publishPorts;
    const mergedEnvs = {
      ...spec.envs,
      ...createOptions?.extraEnv,
    };

    const sandbox = yield* Effect.tryPromise({
      try: async () => {
        let builder = mod.Sandbox.builder(spec.name)
          .image(spec.image)
          .cpus(spec.cpus)
          .memory(spec.memoryMiB)
          .detached(true)
          .ephemeral(!spec.persistent)
          .workdir(spec.workdir)
          .security(spec.securityProfile);

        if (spec.rootDiskMiB !== undefined) {
          builder = builder.rootDisk(spec.rootDiskMiB);
        }
        if (ctx !== undefined && builder.context !== undefined) {
          builder = builder.context(ctx);
        }
        if (spec.network.mode === "disabled") {
          builder = builder.disableNetwork();
        }
        for (const port of publishedPorts) {
          const hostPort = port.hostPort ?? port.guestPort;
          builder =
            port.protocol !== undefined
              ? builder.portBind(hostPort, port.guestPort, port.protocol)
              : builder.portBind(hostPort, port.guestPort);
        }
        for (const volume of spec.volumes) {
          const volOptions =
            volume.readOnly !== undefined || volume.createIfMissing !== undefined
              ? {
                  ...(volume.readOnly !== undefined ? { readOnly: volume.readOnly } : {}),
                  ...(volume.createIfMissing !== undefined
                    ? { createIfMissing: volume.createIfMissing }
                    : {}),
                }
              : undefined;
          builder =
            volOptions !== undefined
              ? builder.volume(volume.name, volume.guestPath, volOptions)
              : builder.volume(volume.name, volume.guestPath);
        }
        if (Object.keys(mergedEnvs).length > 0) {
          builder = builder.envs(mergedEnvs);
        }
        for (const secret of spec.secretEnvs) {
          const resolvedValue =
            secret.value ??
            (secret.sourceEnvVar !== undefined
              ? options.hostEnv?.[secret.sourceEnvVar]
              : undefined);
          builder = builder.secretEnv(secret.envVar, secret.allowedHost, resolvedValue);
        }
        if (Object.keys(spec.labels).length > 0) {
          builder = builder.labels(spec.labels);
        }

        return await builder.create();
      },
      catch: (cause) => mapSdkError("create", spec.name, cause),
    });

    handles.set(spec.name, sandbox);
    const status = yield* readStatus(spec.name, sandbox).pipe(
      Effect.orElseSucceed((): DriverSandboxStatus => ({ name: spec.name, status: "created" })),
    );
    return {
      ...status,
      driverKind: "sdk",
      publishedPorts: status.publishedPorts ?? publishedPorts,
    };
  });

  const start = Effect.fn("SdkMicrosandboxDriver.start")(function* (
    name: string,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    yield* Effect.tryPromise({
      try: () => sandbox.start(),
      catch: (cause) => mapSdkError("start", name, cause),
    });
    return yield* readStatus(name, sandbox).pipe(
      Effect.orElseSucceed((): DriverSandboxStatus => ({ name, status: "running" })),
    );
  });

  const stop = Effect.fn("SdkMicrosandboxDriver.stop")(function* (
    name: string,
    stopOptions?: DriverStopOptions,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    yield* Effect.tryPromise({
      try: () => sandbox.stop(stopOptions),
      catch: (cause) => mapSdkError("stop", name, cause),
    });
    return yield* readStatus(name, sandbox).pipe(
      Effect.orElseSucceed((): DriverSandboxStatus => ({ name, status: "stopped" })),
    );
  });

  const pause = Effect.fn("SdkMicrosandboxDriver.pause")(function* (
    name: string,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    yield* Effect.tryPromise({
      try: () => sandbox.pause(),
      catch: (cause) => mapSdkError("pause", name, cause),
    });
    return yield* readStatus(name, sandbox).pipe(
      Effect.orElseSucceed((): DriverSandboxStatus => ({ name, status: "paused" })),
    );
  });

  const resume = Effect.fn("SdkMicrosandboxDriver.resume")(function* (
    name: string,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    yield* Effect.tryPromise({
      try: () => sandbox.resume(),
      catch: (cause) => mapSdkError("resume", name, cause),
    });
    return yield* readStatus(name, sandbox).pipe(
      Effect.orElseSucceed((): DriverSandboxStatus => ({ name, status: "running" })),
    );
  });

  const destroy = Effect.fn("SdkMicrosandboxDriver.destroy")(function* (
    name: string,
    destroyOptions?: DriverDestroyOptions,
  ): Effect.fn.Return<void, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    yield* Effect.tryPromise({
      try: () => sandbox.destroy(destroyOptions),
      catch: (cause) => mapSdkError("destroy", name, cause),
    });
    handles.delete(name);
  });

  const exec = Effect.fn("SdkMicrosandboxDriver.exec")(function* (
    name: string,
    input: DriverExecInput,
  ): Effect.fn.Return<MicrosandboxExecResult, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    const startedAt = performance.now();
    return yield* Effect.tryPromise({
      try: async () => {
        const execOptions =
          input.cwd !== undefined || input.env !== undefined || input.timeoutMs !== undefined
            ? {
                ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
                ...(input.env !== undefined ? { env: input.env } : {}),
                ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
              }
            : undefined;
        const result = await sandbox.exec(input.command, input.args, execOptions);
        const stdout = await resolveExecStream(result.stdout);
        const stderr = await resolveExecStream(result.stderr);
        const exitCode = result.exitCode ?? result.exit_code ?? result.code ?? 0;
        const durationMs =
          result.durationMs !== undefined
            ? Math.max(0, Math.round(result.durationMs))
            : Math.max(0, Math.round(performance.now() - startedAt));
        return { exitCode, stdout, stderr, durationMs };
      },
      catch: (cause) => mapSdkError("exec", name, cause, input.command),
    });
  });

  const status = Effect.fn("SdkMicrosandboxDriver.status")(function* (
    name: string,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    return yield* readStatus(name, sandbox);
  });

  const logs = Effect.fn("SdkMicrosandboxDriver.logs")(function* (
    name: string,
    logsOptions?: DriverLogsOptions,
  ): Effect.fn.Return<ReadonlyArray<string>, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    if (sandbox.logs === undefined) return [];
    return yield* Effect.tryPromise({
      try: async () => {
        const raw = await sandbox.logs!(logsOptions);
        if (typeof raw === "string") {
          const lines = raw.length === 0 ? [] : raw.replace(/\r?\n$/u, "").split(/\r?\n/u);
          return logsOptions?.tail !== undefined ? lines.slice(-logsOptions.tail) : lines;
        }
        return logsOptions?.tail !== undefined ? raw.slice(-logsOptions.tail) : raw;
      },
      catch: (cause) => mapSdkError("logs", name, cause),
    });
  });

  const metrics = Effect.fn("SdkMicrosandboxDriver.metrics")(function* (
    name: string,
    sandboxId: MicrosandboxId,
  ): Effect.fn.Return<MicrosandboxMetrics, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    const fallbackObservedAt = yield* nowIso;
    return yield* Effect.tryPromise({
      try: async () => {
        const raw = await sandbox.metrics();
        return {
          sandboxId,
          cpuUsagePercent: raw.cpuUsagePercent ?? null,
          memoryUsedBytes: raw.memoryUsedBytes ?? null,
          memoryLimitBytes: raw.memoryLimitBytes ?? null,
          diskUsedBytes: raw.diskUsedBytes ?? null,
          uptimeSeconds: raw.uptimeSeconds ?? null,
          observedAt: raw.observedAt ?? fallbackObservedAt,
        };
      },
      catch: (cause) => mapSdkError("metrics", name, cause),
    });
  });

  const checkpoint = Effect.fn("SdkMicrosandboxDriver.checkpoint")(function* (
    name: string,
    snapshotName: string,
  ): Effect.fn.Return<void, MicrosandboxError> {
    const sandbox = yield* resolveSandbox(name);
    yield* Effect.tryPromise({
      try: () => sandbox.checkpoint(snapshotName),
      catch: (cause) => mapSdkError("checkpoint", name, cause),
    });
  });

  const fork = Effect.fn("SdkMicrosandboxDriver.fork")(function* (
    sourceName: string,
    targetName: string,
    forkOptions?: DriverForkOptions,
  ): Effect.fn.Return<DriverSandboxHandle, MicrosandboxError> {
    const source = yield* resolveSandbox(sourceName);
    const forked = yield* Effect.tryPromise({
      try: () => source.fork(targetName, forkOptions),
      catch: (cause) => mapSdkError("fork", sourceName, cause),
    });
    if (isSdkSandbox(forked)) {
      handles.set(targetName, forked);
      const forkedStatus = yield* readStatus(targetName, forked).pipe(
        Effect.orElseSucceed((): DriverSandboxStatus => ({
          name: targetName,
          status: forkOptions?.autoStart ? "running" : "created",
        })),
      );
      return {
        ...forkedStatus,
        driverKind: "sdk",
        publishedPorts: forkedStatus.publishedPorts ?? [],
      };
    }
    const forkedStatus = toDriverStatus(targetName, forked ?? undefined);
    return {
      ...forkedStatus,
      status:
        forked !== undefined ? forkedStatus.status : forkOptions?.autoStart ? "running" : "created",
      driverKind: "sdk",
      publishedPorts: forkedStatus.publishedPorts ?? [],
    };
  });

  const list = Effect.fn("SdkMicrosandboxDriver.list")(function* (): Effect.fn.Return<
    ReadonlyArray<DriverSandboxStatus>,
    MicrosandboxError
  > {
    const mod = yield* ensureModule();
    const ctx = createContextInstance(mod, options.context);
    if (mod.Sandbox.list !== undefined) {
      return yield* Effect.tryPromise({
        try: async () => {
          const entries = await mod.Sandbox.list!(ctx);
          return entries.map((entry) => toDriverStatus(entry.name ?? "", entry));
        },
        catch: (cause) => mapSdkError("list", "*", cause),
      });
    }
    return yield* Effect.forEach([...handles.entries()], ([name, sandbox]) =>
      readStatus(name, sandbox),
    );
  });

  return {
    driverKind: "sdk",
    isAvailable,
    create,
    start,
    stop,
    pause,
    resume,
    destroy,
    exec,
    status,
    logs,
    metrics,
    checkpoint,
    fork,
    list,
  };
};
