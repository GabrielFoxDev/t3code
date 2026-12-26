// oxlint-disable-next-line effecttsgo/node-builtin-import -- spawns msb CLI subprocess
import * as NodeChildProcess from "node:child_process";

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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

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

export interface CliMicrosandboxDriverOptions {
  readonly executable?: string;
  readonly defaultTimeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface RawCommandOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 500;

const nowIso = Effect.map(Clock.currentTimeMillis, (ms) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)),
);

const isErrnoCode = (cause: unknown, codes: ReadonlyArray<string>): boolean =>
  Predicate.isObject(cause) &&
  Predicate.hasProperty(cause, "code") &&
  typeof cause.code === "string" &&
  codes.includes(cause.code);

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

const formatPort = (port: MicrosandboxPublishedPort): string => {
  const protocol = port.protocol ?? "tcp";
  if (port.hostPort !== undefined) {
    const bind = port.hostBind ?? "127.0.0.1";
    return `${bind}:${port.hostPort}:${port.guestPort}/${protocol}`;
  }
  return `${port.guestPort}/${protocol}`;
};

const formatVolume = (volume: MicrosandboxVolumeMount): string =>
  `${volume.name}:${volume.guestPath}${volume.readOnly ? ":ro" : ""}`;

const mapCliFailure = (
  action: string,
  name: string,
  stderr: string,
  exitCode: number,
): MicrosandboxError => {
  const reason = stderr.trim() || `msb ${action} exited with code ${exitCode}.`;
  if (/not found|no such sandbox/i.test(reason)) {
    return new NotFoundError({ id: name, resource: "sandbox" });
  }
  if (/already exists/i.test(reason)) {
    return new AlreadyExistsError({ identifier: name, resource: "sandbox" });
  }
  if (/invalid state|cannot (start|stop|pause|resume)/i.test(reason)) {
    return new InvalidStateError({ id: name, status: "unknown", action, reason });
  }
  return new ExecFailedError({ id: name, command: `msb ${action}`, reason, exitCode });
};

const asNumberOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const asNonNegIntOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

const parseJson = (text: string): unknown => {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  return JSON.parse(trimmed) as unknown;
};

const parseStatusEntry = (entry: unknown): DriverSandboxStatus | null => {
  if (typeof entry !== "object" || entry === null) return null;
  const record = entry as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : undefined;
  if (name === undefined || name.length === 0) return null;
  const rawStatus =
    typeof record.status === "string"
      ? record.status
      : typeof record.state === "string"
        ? record.state
        : undefined;
  return {
    name,
    status: normalizeStatus(rawStatus),
    ...(Array.isArray(record.publishedPorts)
      ? { publishedPorts: record.publishedPorts as ReadonlyArray<MicrosandboxPublishedPort> }
      : {}),
    ...(record.pid !== undefined ? { pid: asNumberOrNull(record.pid) } : {}),
    ...(record.uptimeSeconds !== undefined
      ? { uptimeSeconds: asNumberOrNull(record.uptimeSeconds) }
      : {}),
    ...(typeof record.image === "string" ? { image: record.image } : {}),
    ...(typeof record.cpus === "number" ? { cpus: record.cpus } : {}),
    ...(typeof record.memoryMiB === "number" ? { memoryMiB: record.memoryMiB } : {}),
    ...(record.lastError === null || typeof record.lastError === "string"
      ? { lastError: record.lastError }
      : {}),
  };
};

/** Creates a microsandbox driver backed by the `msb` CLI executable. */
export const makeCliMicrosandboxDriver = (
  options: CliMicrosandboxDriverOptions = {},
): MicrosandboxDriverShape => {
  const executable = options.executable ?? "msb";
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  const runMsb = Effect.fn("CliMicrosandboxDriver.runMsb")(function* (
    args: ReadonlyArray<string>,
    timeoutMs: number = defaultTimeoutMs,
  ): Effect.fn.Return<RawCommandOutput, MicrosandboxError> {
    let activeChild: NodeChildProcess.ChildProcess | undefined;

    const spawnAttempt = Effect.callback<RawCommandOutput, MicrosandboxError>((resume) => {
      const startedAt = performance.now();
      let settled = false;
      let stdout = "";
      let stderr = "";

      const finish = (effect: Effect.Effect<RawCommandOutput, MicrosandboxError>) => {
        if (settled) return;
        settled = true;
        resume(effect);
      };

      let child: NodeChildProcess.ChildProcess;
      try {
        child = NodeChildProcess.spawn(executable, [...args], {
          stdio: ["ignore", "pipe", "pipe"],
          ...(options.env !== undefined ? { env: { ...options.env } } : {}),
        });
        activeChild = child;
      } catch (cause) {
        finish(
          Effect.fail(
            new DriverUnavailableError({
              driver: "cli",
              reason: `Failed to spawn "${executable}".`,
              cause,
            }),
          ),
        );
        return;
      }

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });

      child.once("error", (cause) => {
        if (isErrnoCode(cause, ["ENOENT", "EACCES", "ENOTDIR"])) {
          finish(
            Effect.fail(
              new DriverUnavailableError({
                driver: "cli",
                reason: `Executable "${executable}" is not available.`,
                cause,
              }),
            ),
          );
          return;
        }
        finish(
          Effect.fail(
            new ExecFailedError({
              id: executable,
              command: `${executable} ${args.join(" ")}`,
              reason: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
          ),
        );
      });

      child.once("close", (code) => {
        const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
        finish(
          Effect.succeed({
            exitCode: code ?? 1,
            stdout,
            stderr,
            durationMs,
          }),
        );
      });

      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill("SIGTERM");
          } catch {}
        }
      });
    });

    const outcome = yield* spawnAttempt.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
    if (Option.isSome(outcome)) {
      return outcome.value;
    }

    yield* Effect.sync(() => {
      try {
        activeChild?.kill("SIGTERM");
      } catch {}
    });
    yield* Effect.sleep(Duration.millis(KILL_GRACE_MS));
    yield* Effect.sync(() => {
      try {
        if (activeChild !== undefined && activeChild.exitCode === null) {
          activeChild.kill("SIGKILL");
        }
      } catch {}
    });
    return yield* new ExecFailedError({
      id: executable,
      command: `${executable} ${args.join(" ")}`,
      reason: `Command timed out after ${timeoutMs}ms.`,
    });
  });

  const runChecked = (
    action: string,
    name: string,
    args: ReadonlyArray<string>,
    timeoutMs?: number,
  ): Effect.Effect<RawCommandOutput, MicrosandboxError> =>
    runMsb(args, timeoutMs).pipe(
      Effect.filterOrFail(
        (result) => result.exitCode === 0,
        (result) => mapCliFailure(action, name, result.stderr, result.exitCode),
      ),
    );

  const isAvailable: Effect.Effect<boolean> = runMsb(["--version"], 5_000).pipe(
    Effect.map((res) => res.exitCode === 0),
    Effect.orElseSucceed(() => false),
  );

  const create = (
    spec: MicrosandboxSpec,
    createOptions?: DriverCreateOptions,
  ): Effect.Effect<DriverSandboxHandle, MicrosandboxError> => {
    const publishedPorts = createOptions?.publishedPorts ?? spec.network.publishPorts;
    const mergedEnvs = {
      ...spec.envs,
      ...createOptions?.extraEnv,
    };
    const args: Array<string> = [
      "create",
      "--name",
      spec.name,
      "--image",
      spec.image,
      "--cpus",
      String(spec.cpus),
      "--memory",
      String(spec.memoryMiB),
      ...(spec.rootDiskMiB !== undefined ? ["--root-disk", String(spec.rootDiskMiB)] : []),
      "--workdir",
      spec.workdir,
      "--security",
      spec.securityProfile,
      ...(spec.persistent ? [] : ["--ephemeral"]),
      "--detach",
      ...(spec.network.mode === "disabled" ? ["--disable-network"] : []),
      ...publishedPorts.flatMap((port) => ["-p", formatPort(port)]),
      ...spec.volumes.flatMap((volume) => ["-v", formatVolume(volume)]),
      ...Object.entries(mergedEnvs).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      ...spec.secretEnvs.flatMap((secret) => [
        "--secret-env",
        `${secret.envVar}:${secret.allowedHost}`,
      ]),
      ...Object.entries(spec.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    ];

    return runChecked("create", spec.name, args).pipe(
      Effect.map((): DriverSandboxHandle => ({
        name: spec.name,
        driverKind: "cli",
        status: "created",
        publishedPorts,
        image: spec.image,
        cpus: spec.cpus,
        memoryMiB: spec.memoryMiB,
      })),
    );
  };

  const start = (name: string): Effect.Effect<DriverSandboxStatus, MicrosandboxError> =>
    runChecked("start", name, ["start", name]).pipe(
      Effect.as<DriverSandboxStatus>({ name, status: "running" }),
    );

  const stop = (
    name: string,
    stopOptions?: DriverStopOptions,
  ): Effect.Effect<DriverSandboxStatus, MicrosandboxError> => {
    const args: Array<string> = [
      "stop",
      ...(stopOptions?.force ? ["--force"] : []),
      ...(stopOptions?.timeoutMs !== undefined
        ? ["--timeout", String(Math.max(1, Math.ceil(stopOptions.timeoutMs / 1000)))]
        : []),
      name,
    ];
    return runChecked("stop", name, args, stopOptions?.timeoutMs).pipe(
      Effect.as<DriverSandboxStatus>({ name, status: "stopped" }),
    );
  };

  const pause = (name: string): Effect.Effect<DriverSandboxStatus, MicrosandboxError> =>
    runChecked("pause", name, ["pause", name]).pipe(
      Effect.as<DriverSandboxStatus>({ name, status: "paused" }),
    );

  const resume = (name: string): Effect.Effect<DriverSandboxStatus, MicrosandboxError> =>
    runChecked("resume", name, ["resume", name]).pipe(
      Effect.as<DriverSandboxStatus>({ name, status: "running" }),
    );

  const destroy = (
    name: string,
    destroyOptions?: DriverDestroyOptions,
  ): Effect.Effect<void, MicrosandboxError> => {
    const args = ["rm", ...(destroyOptions?.removeVolumes ? ["--volumes"] : []), name];
    return runChecked("rm", name, args).pipe(Effect.asVoid);
  };

  const exec = (
    name: string,
    input: DriverExecInput,
  ): Effect.Effect<MicrosandboxExecResult, MicrosandboxError> => {
    const args: Array<string> = [
      "exec",
      ...(input.cwd !== undefined ? ["--workdir", input.cwd] : []),
      ...Object.entries(input.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      name,
      "--",
      input.command,
      ...(input.args ?? []),
    ];
    return runMsb(args, input.timeoutMs).pipe(
      Effect.map((result): MicrosandboxExecResult => ({
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
      })),
    );
  };

  const list = (): Effect.Effect<ReadonlyArray<DriverSandboxStatus>, MicrosandboxError> =>
    runChecked("ps", "*", ["ps", "--json"]).pipe(
      Effect.flatMap((result) =>
        Effect.try({
          try: () => {
            const parsed = parseJson(result.stdout);
            const items = Array.isArray(parsed)
              ? parsed
              : typeof parsed === "object" &&
                  parsed !== null &&
                  "sandboxes" in parsed &&
                  Array.isArray(parsed.sandboxes)
                ? parsed.sandboxes
                : [];
            return items
              .map(parseStatusEntry)
              .filter((entry): entry is DriverSandboxStatus => entry !== null);
          },
          catch: (cause) =>
            new ExecFailedError({
              id: "*",
              command: "msb ps --json",
              reason: `Failed to parse ps JSON output: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        }),
      ),
    );

  const status = (name: string): Effect.Effect<DriverSandboxStatus, MicrosandboxError> =>
    list().pipe(
      Effect.flatMap((entries) => {
        const match = entries.find((entry) => entry.name === name);
        return match !== undefined
          ? Effect.succeed(match)
          : Effect.fail(new NotFoundError({ id: name, resource: "sandbox" }));
      }),
    );

  const logs = (
    name: string,
    logsOptions?: DriverLogsOptions,
  ): Effect.Effect<ReadonlyArray<string>, MicrosandboxError> => {
    const args = [
      "logs",
      ...(logsOptions?.tail !== undefined ? ["--tail", String(logsOptions.tail)] : []),
      name,
    ];
    return runChecked("logs", name, args).pipe(
      Effect.map((result) => {
        if (result.stdout.length === 0) return [];
        const lines = result.stdout.replace(/\r?\n$/u, "").split(/\r?\n/u);
        return logsOptions?.tail !== undefined ? lines.slice(-logsOptions.tail) : lines;
      }),
    );
  };

  const metrics = Effect.fn("CliMicrosandboxDriver.metrics")(function* (
    name: string,
    sandboxId: MicrosandboxId,
  ): Effect.fn.Return<MicrosandboxMetrics, MicrosandboxError> {
    const result = yield* runChecked("metrics", name, ["metrics", "--json", name]);
    const fallbackObservedAt = yield* nowIso;
    return yield* Effect.try({
      try: () => {
        const parsed = parseJson(result.stdout);
        const record =
          typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
        return {
          sandboxId,
          cpuUsagePercent: asNumberOrNull(record.cpuUsagePercent ?? record.cpu_usage_percent),
          memoryUsedBytes: asNonNegIntOrNull(record.memoryUsedBytes ?? record.memory_used_bytes),
          memoryLimitBytes: asNonNegIntOrNull(record.memoryLimitBytes ?? record.memory_limit_bytes),
          diskUsedBytes: asNonNegIntOrNull(record.diskUsedBytes ?? record.disk_used_bytes),
          uptimeSeconds: asNumberOrNull(record.uptimeSeconds ?? record.uptime_seconds),
          observedAt:
            typeof record.observedAt === "string" ? record.observedAt : fallbackObservedAt,
        };
      },
      catch: (cause) =>
        new ExecFailedError({
          id: name,
          command: "msb metrics --json",
          reason: `Failed to parse metrics JSON output: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });
  });

  const checkpoint = (name: string, snapshotName: string): Effect.Effect<void, MicrosandboxError> =>
    runChecked("snapshot", name, ["snapshot", "create", name, snapshotName]).pipe(Effect.asVoid);

  const fork = (
    sourceName: string,
    targetName: string,
    forkOptions?: DriverForkOptions,
  ): Effect.Effect<DriverSandboxHandle, MicrosandboxError> => {
    const args = [
      "fork",
      sourceName,
      targetName,
      ...(forkOptions?.snapshotName !== undefined ? ["--snapshot", forkOptions.snapshotName] : []),
      ...(forkOptions?.autoStart ? ["--start"] : []),
    ];
    return runChecked("fork", sourceName, args).pipe(
      Effect.map((): DriverSandboxHandle => ({
        name: targetName,
        driverKind: "cli",
        status: forkOptions?.autoStart ? "running" : "created",
        publishedPorts: [],
      })),
    );
  };

  return {
    driverKind: "cli",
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
