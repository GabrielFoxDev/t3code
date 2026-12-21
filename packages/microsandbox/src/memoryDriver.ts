import type {
  MicrosandboxExecResult,
  MicrosandboxId,
  MicrosandboxMetrics,
  MicrosandboxPublishedPort,
  MicrosandboxSpec,
  MicrosandboxStatus,
  MicrosandboxVolumeMount,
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
  InvalidStateError,
  NotFoundError,
  type MicrosandboxError,
} from "./errors.ts";

export interface InMemoryDriverHooks {
  readonly onCreate?: (
    handle: DriverSandboxHandle,
    spec: MicrosandboxSpec,
  ) => Effect.Effect<void, MicrosandboxError> | void;
  readonly onStart?: (status: DriverSandboxStatus) => Effect.Effect<void, MicrosandboxError> | void;
  readonly onStop?: (
    status: DriverSandboxStatus,
    options?: DriverStopOptions,
  ) => Effect.Effect<void, MicrosandboxError> | void;
  readonly onPause?: (status: DriverSandboxStatus) => Effect.Effect<void, MicrosandboxError> | void;
  readonly onResume?: (
    status: DriverSandboxStatus,
  ) => Effect.Effect<void, MicrosandboxError> | void;
  readonly onExec?: (
    name: string,
    input: DriverExecInput,
  ) =>
    | Effect.Effect<MicrosandboxExecResult | undefined, MicrosandboxError>
    | MicrosandboxExecResult
    | undefined;
  readonly onFork?: (
    sourceName: string,
    targetHandle: DriverSandboxHandle,
    options?: DriverForkOptions,
  ) => Effect.Effect<void, MicrosandboxError> | void;
  readonly onDestroy?: (
    name: string,
    options?: DriverDestroyOptions,
  ) => Effect.Effect<void, MicrosandboxError> | void;
}

export interface InMemoryMicrosandboxDriverOptions {
  readonly hooks?: InMemoryDriverHooks;
  readonly initialVolumes?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

interface SnapshotState {
  readonly rootFiles: Map<string, string>;
  readonly volumeFiles: Map<string, Map<string, string>>;
}

interface SandboxState {
  readonly name: string;
  status: MicrosandboxStatus;
  readonly image: string;
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly rootDiskMiB: number | undefined;
  readonly persistent: boolean;
  readonly workdir: string;
  readonly securityProfile: "default" | "restricted";
  readonly volumes: Array<MicrosandboxVolumeMount>;
  readonly publishedPorts: Array<MicrosandboxPublishedPort>;
  readonly envs: Record<string, string>;
  readonly labels: Record<string, string>;
  readonly rootFiles: Map<string, string>;
  readonly logs: Array<string>;
  readonly snapshots: Map<string, SnapshotState>;
  startedAtMs: number | null;
  lastError: string | null;
}

const runHook = <A>(
  result: Effect.Effect<A, MicrosandboxError> | A,
): Effect.Effect<A, MicrosandboxError> =>
  Effect.isEffect(result) ? result : Effect.succeed(result);

const normalizePosix = (base: string, target: string): string => {
  const combined = target.startsWith("/") ? target : `${base}/${target}`;
  const parts: Array<string> = [];
  for (const part of combined.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return `/${parts.join("/")}`;
};

const stripQuotes = (value: string): string => {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

const cloneMap = (source: Map<string, string>): Map<string, string> => new Map(source.entries());

const computeDiskBytes = (
  sandbox: SandboxState,
  volumes: Map<string, Map<string, string>>,
): number => {
  let total = 0;
  for (const content of sandbox.rootFiles.values()) {
    total += content.length;
  }
  for (const vol of sandbox.volumes) {
    const store = volumes.get(vol.name);
    if (store === undefined) continue;
    for (const content of store.values()) {
      total += content.length;
    }
  }
  return total;
};

const matchVolume = (
  sandbox: SandboxState,
  absolutePath: string,
): { readonly mount: MicrosandboxVolumeMount; readonly relativeKey: string } | undefined => {
  let best: MicrosandboxVolumeMount | undefined;
  for (const mount of sandbox.volumes) {
    const prefix = mount.guestPath === "/" ? "/" : mount.guestPath.replace(/\/+$/u, "");
    const matches =
      prefix === "/"
        ? absolutePath.startsWith("/")
        : absolutePath === prefix || absolutePath.startsWith(`${prefix}/`);
    if (matches && (best === undefined || prefix.length > best.guestPath.length)) {
      best = mount;
    }
  }
  if (best === undefined) return undefined;
  const prefix = best.guestPath === "/" ? "/" : best.guestPath.replace(/\/+$/u, "");
  const suffix = prefix === "/" ? absolutePath.slice(1) : absolutePath.slice(prefix.length);
  const relativeKey = suffix.startsWith("/") ? suffix : `/${suffix}`;
  return { mount: best, relativeKey };
};

const toStatus = (sandbox: SandboxState, nowMs: number): DriverSandboxStatus => ({
  name: sandbox.name,
  status: sandbox.status,
  publishedPorts: [...sandbox.publishedPorts],
  uptimeSeconds:
    sandbox.status === "running" && sandbox.startedAtMs !== null
      ? Math.max(0, (nowMs - sandbox.startedAtMs) / 1000)
      : null,
  image: sandbox.image,
  cpus: sandbox.cpus,
  memoryMiB: sandbox.memoryMiB,
  lastError: sandbox.lastError,
});

const toHandle = (sandbox: SandboxState, nowMs: number): DriverSandboxHandle => ({
  ...toStatus(sandbox, nowMs),
  driverKind: "memory",
  publishedPorts: [...sandbox.publishedPorts],
});

/** Creates a full-fidelity in-memory microsandbox driver with CoW volumes and hooks. */
export const makeInMemoryMicrosandboxDriver = (
  options: InMemoryMicrosandboxDriverOptions = {},
): MicrosandboxDriverShape => {
  const hooks = options.hooks;
  const sandboxes = new Map<string, SandboxState>();
  const volumes = new Map<string, Map<string, string>>();

  if (options.initialVolumes !== undefined) {
    for (const [volName, files] of Object.entries(options.initialVolumes)) {
      volumes.set(volName, new Map(Object.entries(files)));
    }
  }

  const getOrCreateVolume = (name: string): Map<string, string> => {
    let store = volumes.get(name);
    if (store === undefined) {
      store = new Map<string, string>();
      volumes.set(name, store);
    }
    return store;
  };

  const requireSandbox = (name: string): Effect.Effect<SandboxState, NotFoundError> => {
    const found = sandboxes.get(name);
    return found !== undefined
      ? Effect.succeed(found)
      : Effect.fail(new NotFoundError({ id: name, resource: "sandbox" }));
  };

  const writeFile = (sandbox: SandboxState, cwd: string, target: string, content: string): void => {
    const abs = normalizePosix(cwd, target);
    const hit = matchVolume(sandbox, abs);
    if (hit !== undefined) {
      getOrCreateVolume(hit.mount.name).set(hit.relativeKey, content);
      return;
    }
    sandbox.rootFiles.set(abs, content);
  };

  const readFile = (sandbox: SandboxState, cwd: string, target: string): string | undefined => {
    const abs = normalizePosix(cwd, target);
    const hit = matchVolume(sandbox, abs);
    if (hit !== undefined) {
      return volumes.get(hit.mount.name)?.get(hit.relativeKey);
    }
    return sandbox.rootFiles.get(abs);
  };

  const removeFile = (sandbox: SandboxState, cwd: string, target: string): boolean => {
    const abs = normalizePosix(cwd, target);
    const hit = matchVolume(sandbox, abs);
    if (hit !== undefined) {
      return volumes.get(hit.mount.name)?.delete(hit.relativeKey) ?? false;
    }
    return sandbox.rootFiles.delete(abs);
  };

  const listDir = (sandbox: SandboxState, cwd: string, target: string): ReadonlyArray<string> => {
    const abs = normalizePosix(cwd, target);
    const prefix = abs === "/" ? "/" : `${abs}/`;
    const entries = new Set<string>();
    const collect = (pathKey: string) => {
      if (!pathKey.startsWith(prefix)) return;
      const rest = pathKey.slice(prefix.length);
      if (rest.length === 0) return;
      const segment = rest.split("/")[0];
      if (segment !== undefined && segment.length > 0) entries.add(segment);
    };
    for (const key of sandbox.rootFiles.keys()) {
      collect(key);
    }
    for (const mount of sandbox.volumes) {
      const vol = volumes.get(mount.name);
      if (vol === undefined) continue;
      const base = mount.guestPath === "/" ? "" : mount.guestPath.replace(/\/+$/u, "");
      for (const rel of vol.keys()) {
        collect(`${base}${rel}`);
      }
    }
    return [...entries].sort();
  };

  const runShellSegment = (
    sandbox: SandboxState,
    segment: string,
    cwd: string,
    env: Readonly<Record<string, string>>,
  ): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } => {
    const trimmed = segment.trim();
    if (trimmed.length === 0 || trimmed === "true") {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (trimmed === "false") {
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    if (trimmed === "pwd") {
      return { exitCode: 0, stdout: `${cwd}\n`, stderr: "" };
    }
    if (trimmed === "env") {
      const lines = Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n");
      return { exitCode: 0, stdout: lines.length > 0 ? `${lines}\n` : "", stderr: "" };
    }
    if (trimmed.startsWith("mkdir ")) {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    const redirectMatch = /^echo\s+(.+?)\s*(>>|>)\s*(\S+)$/u.exec(trimmed);
    if (redirectMatch !== null) {
      const text = stripQuotes(redirectMatch[1] ?? "");
      const op = redirectMatch[2];
      const file = redirectMatch[3] ?? "";
      const next = op === ">>" ? `${readFile(sandbox, cwd, file) ?? ""}${text}\n` : `${text}\n`;
      writeFile(sandbox, cwd, file, next);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (trimmed.startsWith("echo ")) {
      return { exitCode: 0, stdout: `${stripQuotes(trimmed.slice(5))}\n`, stderr: "" };
    }
    if (trimmed.startsWith("cat ")) {
      const file = stripQuotes(trimmed.slice(4));
      const content = readFile(sandbox, cwd, file);
      if (content === undefined) {
        return { exitCode: 1, stdout: "", stderr: `cat: ${file}: No such file or directory\n` };
      }
      return { exitCode: 0, stdout: content, stderr: "" };
    }
    if (trimmed.startsWith("rm ")) {
      const parts = trimmed
        .slice(3)
        .trim()
        .split(/\s+/u)
        .filter((p) => !p.startsWith("-"));
      for (const file of parts) {
        removeFile(sandbox, cwd, stripQuotes(file));
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (trimmed === "ls" || trimmed.startsWith("ls ")) {
      const target = trimmed === "ls" ? cwd : stripQuotes(trimmed.slice(3));
      const entries = listDir(sandbox, cwd, target);
      return {
        exitCode: 0,
        stdout: entries.length > 0 ? `${entries.join("\n")}\n` : "",
        stderr: "",
      };
    }
    return { exitCode: 127, stdout: "", stderr: `command not found: ${trimmed}\n` };
  };

  const executeBuiltin = (
    sandbox: SandboxState,
    input: DriverExecInput,
  ): MicrosandboxExecResult => {
    const startedAt = performance.now();
    const cwd = input.cwd ?? sandbox.workdir;
    const env: Record<string, string> = { ...sandbox.envs, ...input.env };
    const args = input.args ?? [];

    let exitCode = 0;
    let stdout = "";
    let stderr = "";

    if (
      (input.command === "sh" || input.command === "bash") &&
      args[0] === "-c" &&
      args[1] !== undefined
    ) {
      const segments = args[1].split(/\s*(?:&&|;)\s*/u);
      for (const segment of segments) {
        const res = runShellSegment(sandbox, segment, cwd, env);
        stdout += res.stdout;
        stderr += res.stderr;
        exitCode = res.exitCode;
        if (exitCode !== 0 && args[1].includes("&&")) break;
      }
    } else if (input.command === "write" && args[0] !== undefined) {
      writeFile(sandbox, cwd, args[0], args.slice(1).join(" "));
    } else if (input.command === "cat" && args[0] !== undefined) {
      const content = readFile(sandbox, cwd, args[0]);
      if (content === undefined) {
        exitCode = 1;
        stderr = `cat: ${args[0]}: No such file or directory\n`;
      } else {
        stdout = content;
      }
    } else if (input.command === "echo") {
      stdout = `${args.join(" ")}\n`;
    } else if (input.command === "pwd") {
      stdout = `${cwd}\n`;
    } else if (input.command === "env") {
      const lines = Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n");
      stdout = lines.length > 0 ? `${lines}\n` : "";
    } else if (input.command === "ls") {
      const entries = listDir(sandbox, cwd, args[0] ?? cwd);
      stdout = entries.length > 0 ? `${entries.join("\n")}\n` : "";
    } else if (input.command === "true") {
      exitCode = 0;
    } else if (input.command === "false") {
      exitCode = 1;
    } else {
      exitCode = 127;
      stderr = `command not found: ${input.command}\n`;
    }

    if (stdout.length > 0) sandbox.logs.push(stdout.trimEnd());
    if (stderr.length > 0) sandbox.logs.push(stderr.trimEnd());

    return {
      exitCode,
      stdout,
      stderr,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  };

  const create = Effect.fn("InMemoryMicrosandboxDriver.create")(function* (
    spec: MicrosandboxSpec,
    createOptions?: DriverCreateOptions,
  ): Effect.fn.Return<DriverSandboxHandle, MicrosandboxError> {
    if (sandboxes.has(spec.name)) {
      return yield* new AlreadyExistsError({ identifier: spec.name, resource: "sandbox" });
    }
    for (const vol of spec.volumes) {
      getOrCreateVolume(vol.name);
    }
    const sandbox: SandboxState = {
      name: spec.name,
      status: "created",
      image: spec.image,
      cpus: spec.cpus,
      memoryMiB: spec.memoryMiB,
      rootDiskMiB: spec.rootDiskMiB,
      persistent: spec.persistent,
      workdir: spec.workdir,
      securityProfile: spec.securityProfile,
      volumes: [...spec.volumes],
      publishedPorts: [...(createOptions?.publishedPorts ?? spec.network.publishPorts)],
      envs: { ...spec.envs, ...createOptions?.extraEnv },
      labels: { ...spec.labels },
      rootFiles: new Map<string, string>(),
      logs: [`sandbox "${spec.name}" created from ${spec.image}`],
      snapshots: new Map<string, SnapshotState>(),
      startedAtMs: null,
      lastError: null,
    };
    sandboxes.set(spec.name, sandbox);
    const nowMs = yield* Clock.currentTimeMillis;
    const handle = toHandle(sandbox, nowMs);
    if (hooks?.onCreate !== undefined) {
      yield* runHook(hooks.onCreate(handle, spec));
    }
    return handle;
  });

  const start = Effect.fn("InMemoryMicrosandboxDriver.start")(function* (
    name: string,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* requireSandbox(name);
    if (
      sandbox.status !== "created" &&
      sandbox.status !== "stopped" &&
      sandbox.status !== "crashed"
    ) {
      return yield* new InvalidStateError({
        id: name,
        status: sandbox.status,
        action: "start",
      });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    sandbox.status = "running";
    sandbox.startedAtMs = nowMs;
    sandbox.logs.push(`sandbox "${name}" started`);
    const next = toStatus(sandbox, nowMs);
    if (hooks?.onStart !== undefined) {
      yield* runHook(hooks.onStart(next));
    }
    return next;
  });

  const stop = Effect.fn("InMemoryMicrosandboxDriver.stop")(function* (
    name: string,
    stopOptions?: DriverStopOptions,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* requireSandbox(name);
    if (sandbox.status !== "stopped") {
      sandbox.status = "stopped";
      sandbox.startedAtMs = null;
      sandbox.logs.push(`sandbox "${name}" stopped`);
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const next = toStatus(sandbox, nowMs);
    if (hooks?.onStop !== undefined) {
      yield* runHook(hooks.onStop(next, stopOptions));
    }
    return next;
  });

  const pause = Effect.fn("InMemoryMicrosandboxDriver.pause")(function* (
    name: string,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* requireSandbox(name);
    if (sandbox.status !== "running") {
      return yield* new InvalidStateError({
        id: name,
        status: sandbox.status,
        action: "pause",
      });
    }
    sandbox.status = "paused";
    sandbox.logs.push(`sandbox "${name}" paused`);
    const nowMs = yield* Clock.currentTimeMillis;
    const next = toStatus(sandbox, nowMs);
    if (hooks?.onPause !== undefined) {
      yield* runHook(hooks.onPause(next));
    }
    return next;
  });

  const resume = Effect.fn("InMemoryMicrosandboxDriver.resume")(function* (
    name: string,
  ): Effect.fn.Return<DriverSandboxStatus, MicrosandboxError> {
    const sandbox = yield* requireSandbox(name);
    if (sandbox.status !== "paused") {
      return yield* new InvalidStateError({
        id: name,
        status: sandbox.status,
        action: "resume",
      });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    sandbox.status = "running";
    sandbox.startedAtMs ??= nowMs;
    sandbox.logs.push(`sandbox "${name}" resumed`);
    const next = toStatus(sandbox, nowMs);
    if (hooks?.onResume !== undefined) {
      yield* runHook(hooks.onResume(next));
    }
    return next;
  });

  const destroy = Effect.fn("InMemoryMicrosandboxDriver.destroy")(function* (
    name: string,
    destroyOptions?: DriverDestroyOptions,
  ): Effect.fn.Return<void, MicrosandboxError> {
    const sandbox = yield* requireSandbox(name);
    sandboxes.delete(name);
    if (destroyOptions?.removeVolumes === true) {
      for (const vol of sandbox.volumes) {
        const stillReferenced = [...sandboxes.values()].some((other) =>
          other.volumes.some((otherVol) => otherVol.name === vol.name),
        );
        if (!stillReferenced) {
          volumes.delete(vol.name);
        }
      }
    }
    if (hooks?.onDestroy !== undefined) {
      yield* runHook(hooks.onDestroy(name, destroyOptions));
    }
  });

  const exec = Effect.fn("InMemoryMicrosandboxDriver.exec")(function* (
    name: string,
    input: DriverExecInput,
  ): Effect.fn.Return<MicrosandboxExecResult, MicrosandboxError> {
    const sandbox = yield* requireSandbox(name);
    if (sandbox.status !== "running") {
      return yield* new InvalidStateError({
        id: name,
        status: sandbox.status,
        action: "exec",
      });
    }
    if (hooks?.onExec !== undefined) {
      const custom = yield* runHook(hooks.onExec(name, input));
      if (custom !== undefined) {
        if (custom.stdout.length > 0) sandbox.logs.push(custom.stdout.trimEnd());
        if (custom.stderr.length > 0) sandbox.logs.push(custom.stderr.trimEnd());
        return custom;
      }
    }
    return executeBuiltin(sandbox, input);
  });

  const status = (name: string): Effect.Effect<DriverSandboxStatus, MicrosandboxError> =>
    Effect.all({
      sandbox: requireSandbox(name),
      nowMs: Clock.currentTimeMillis,
    }).pipe(Effect.map(({ sandbox, nowMs }) => toStatus(sandbox, nowMs)));

  const logs = (
    name: string,
    logsOptions?: DriverLogsOptions,
  ): Effect.Effect<ReadonlyArray<string>, MicrosandboxError> =>
    requireSandbox(name).pipe(
      Effect.map((sandbox) =>
        logsOptions?.tail !== undefined ? sandbox.logs.slice(-logsOptions.tail) : [...sandbox.logs],
      ),
    );

  const metrics = (
    name: string,
    sandboxId: MicrosandboxId,
  ): Effect.Effect<MicrosandboxMetrics, MicrosandboxError> =>
    Effect.all({
      sandbox: requireSandbox(name),
      nowMs: Clock.currentTimeMillis,
    }).pipe(
      Effect.map(({ sandbox, nowMs }) => ({
        sandboxId,
        cpuUsagePercent: sandbox.status === "running" ? 1.5 : 0,
        memoryUsedBytes:
          sandbox.status === "running" ? Math.round(sandbox.memoryMiB * 1024 * 1024 * 0.25) : 0,
        memoryLimitBytes: sandbox.memoryMiB * 1024 * 1024,
        diskUsedBytes: computeDiskBytes(sandbox, volumes),
        uptimeSeconds:
          sandbox.status === "running" && sandbox.startedAtMs !== null
            ? Math.max(0, (nowMs - sandbox.startedAtMs) / 1000)
            : 0,
        observedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      })),
    );

  const checkpoint = Effect.fn("InMemoryMicrosandboxDriver.checkpoint")(function* (
    name: string,
    snapshotName: string,
  ): Effect.fn.Return<void, MicrosandboxError> {
    const sandbox = yield* requireSandbox(name);
    if (sandbox.snapshots.has(snapshotName)) {
      return yield* new AlreadyExistsError({ identifier: snapshotName, resource: "snapshot" });
    }
    const volumeFiles = new Map<string, Map<string, string>>();
    for (const vol of sandbox.volumes) {
      const sourceVol = volumes.get(vol.name);
      volumeFiles.set(vol.name, sourceVol !== undefined ? cloneMap(sourceVol) : new Map());
    }
    sandbox.snapshots.set(snapshotName, {
      rootFiles: cloneMap(sandbox.rootFiles),
      volumeFiles,
    });
    sandbox.logs.push(`checkpoint "${snapshotName}" created`);
  });

  const fork = Effect.fn("InMemoryMicrosandboxDriver.fork")(function* (
    sourceName: string,
    targetName: string,
    forkOptions?: DriverForkOptions,
  ): Effect.fn.Return<DriverSandboxHandle, MicrosandboxError> {
    const source = yield* requireSandbox(sourceName);
    if (sandboxes.has(targetName)) {
      return yield* new AlreadyExistsError({ identifier: targetName, resource: "sandbox" });
    }

    let baseRoot = source.rootFiles;
    let baseVolumes: Map<string, Map<string, string>> | undefined;
    if (forkOptions?.snapshotName !== undefined) {
      const snapshot = source.snapshots.get(forkOptions.snapshotName);
      if (snapshot === undefined) {
        return yield* new NotFoundError({
          id: `${sourceName}:${forkOptions.snapshotName}`,
          resource: "snapshot",
        });
      }
      baseRoot = snapshot.rootFiles;
      baseVolumes = snapshot.volumeFiles;
    }

    const clonedVolumes: Array<MicrosandboxVolumeMount> = source.volumes.map((vol) => {
      const clonedName = `${targetName}-${vol.name}`;
      const origin = baseVolumes?.get(vol.name) ?? volumes.get(vol.name) ?? new Map();
      volumes.set(clonedName, cloneMap(origin));
      return {
        ...vol,
        name: clonedName,
      };
    });

    const autoStart = forkOptions?.autoStart === true;
    const nowMs = yield* Clock.currentTimeMillis;
    const forked: SandboxState = {
      name: targetName,
      status: autoStart ? "running" : "created",
      image: source.image,
      cpus: source.cpus,
      memoryMiB: source.memoryMiB,
      rootDiskMiB: source.rootDiskMiB,
      persistent: source.persistent,
      workdir: source.workdir,
      securityProfile: source.securityProfile,
      volumes: clonedVolumes,
      publishedPorts: [],
      envs: { ...source.envs },
      labels: { ...source.labels },
      rootFiles: cloneMap(baseRoot),
      logs: [`sandbox "${targetName}" forked from "${sourceName}"`],
      snapshots: new Map<string, SnapshotState>(),
      startedAtMs: autoStart ? nowMs : null,
      lastError: null,
    };
    sandboxes.set(targetName, forked);
    const handle = toHandle(forked, nowMs);
    if (hooks?.onFork !== undefined) {
      yield* runHook(hooks.onFork(sourceName, handle, forkOptions));
    }
    return handle;
  });

  const list = (): Effect.Effect<ReadonlyArray<DriverSandboxStatus>, MicrosandboxError> =>
    Clock.currentTimeMillis.pipe(
      Effect.map((nowMs) => [...sandboxes.values()].map((sandbox) => toStatus(sandbox, nowMs))),
    );

  return {
    driverKind: "memory",
    isAvailable: Effect.succeed(true),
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
