// oxlint-disable-next-line effecttsgo/node-builtin-import -- Checking executable bits on PATH uses node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- PATH lookup joins candidate binary paths using node:path.
import * as NodePath from "node:path";

import type {
  HarnessSandboxBackend,
  HarnessSandboxBackendInfo,
  HarnessSandboxPolicy,
  HarnessSandboxPreflightResult,
  T3ProjectFileHarnessSandbox,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  buildAiJailCommand,
  buildAiJailRequestManifest,
  mapHarnessNameToAiJail,
  preflightAiJail,
  writeGuardedRequestManifest,
  type AiJailPreflightInput,
  type AiJailPreflightResult,
} from "./aiJail.ts";
import { buildBwrapCommand } from "./bwrap.ts";
import {
  BackendUnavailable,
  ConfigDrift,
  PreflightBlocked,
  type HarnessSandboxError,
} from "./errors.ts";
import { resolveEffectiveHarnessSandboxPolicy } from "./policy.ts";
import { buildSeatbeltCommand, buildSeatbeltProfile, writeSeatbeltProfile } from "./seatbelt.ts";

export type ConcreteHarnessSandboxBackend = Exclude<HarnessSandboxBackend, "auto">;

export interface HarnessSandboxServiceConfig {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export interface HarnessSandboxPreflightParams {
  readonly harnessName?: string | undefined;
  readonly policy: HarnessSandboxPolicy;
  readonly command?: string | undefined;
  readonly projectRoot?: string | null | undefined;
  readonly cwd?: string | null | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly mcpPort?: number | null | undefined;
  readonly extraWritableRoots?: ReadonlyArray<string> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly projectFileConstraint?:
    | T3ProjectFileHarnessSandbox
    | Record<string, unknown>
    | null
    | undefined;
}

export interface HarnessSandboxLaunchInput {
  readonly harnessName: string;
  readonly policy: HarnessSandboxPolicy;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly projectRoot?: string | null | undefined;
  readonly cwd?: string | null | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly mcpPort?: number | null | undefined;
  readonly extraWritableRoots?: ReadonlyArray<string> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly projectFileConstraint?:
    | T3ProjectFileHarnessSandbox
    | Record<string, unknown>
    | null
    | undefined;
}

export interface HarnessSandboxWrappedLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly backend: ConcreteHarnessSandboxBackend | null;
  readonly manifestPath: string | null;
  readonly profilePath: string | null;
  readonly policyDigest: string;
  readonly warnings: ReadonlyArray<string>;
}

export interface HarnessSandboxServiceShape {
  readonly detectBackends: Effect.Effect<ReadonlyArray<HarnessSandboxBackendInfo>>;
  readonly preflight: (
    input: HarnessSandboxPreflightParams,
  ) => Effect.Effect<HarnessSandboxPreflightResult, HarnessSandboxError>;
  readonly wrapLaunch: (
    input: HarnessSandboxLaunchInput,
  ) => Effect.Effect<HarnessSandboxWrappedLaunch, HarnessSandboxError>;
}

export class HarnessSandboxService extends Context.Service<
  HarnessSandboxService,
  HarnessSandboxServiceShape
>()("@t3tools/harness-sandbox/HarnessSandboxService") {}

export interface HarnessSandboxTestOverrides {
  readonly stateDir?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly backends?: ReadonlyArray<HarnessSandboxBackendInfo> | undefined;
  readonly preflightAiJail?:
    | ((input: AiJailPreflightInput) => Effect.Effect<AiJailPreflightResult, never>)
    | undefined;
}

const ALL_BACKENDS: ReadonlyArray<ConcreteHarnessSandboxBackend> = [
  "ai-jail",
  "bwrap",
  "sandbox-exec",
];
const VERSION_PROBE_TIMEOUT = Duration.seconds(2);
const VERSION_KILL_GRACE = Duration.millis(300);

function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (pathValue.trim().length === 0) {
    return null;
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const candidates = pathValue.split(delimiter);
  for (const dir of candidates) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const candidate = NodePath.join(trimmed, name);
    try {
      const stats = NodeFS.statSync(candidate);
      if (!stats.isFile()) {
        continue;
      }
      if (platform !== "win32") {
        NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      }
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

const collectText = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

function probeBackendVersion(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  id: ConcreteHarnessSandboxBackend,
  executablePath: string,
): Effect.Effect<string | null> {
  if (id === "sandbox-exec") {
    return Effect.succeed(null);
  }
  return Effect.gen(function* () {
    const proc = ChildProcess.make(executablePath, ["--version"], {
      forceKillAfter: VERSION_KILL_GRACE,
    });
    const child = yield* spawner.spawn(proc);
    const [stdout, exitCode] = yield* Effect.all(
      [
        collectText(child.stdout),
        Stream.runDrain(child.stderr),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map(([out, , code]) => [out, code] as const));
    if (exitCode !== 0) {
      return null;
    }
    const firstLine = stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return firstLine ?? null;
  }).pipe(
    Effect.scoped,
    Effect.timeout(VERSION_PROBE_TIMEOUT),
    Effect.catchCause(() => Effect.succeed(null)),
  );
}

function preferredBackends(
  requested: HarnessSandboxBackend,
  platform: NodeJS.Platform,
): ReadonlyArray<ConcreteHarnessSandboxBackend> {
  if (requested !== "auto") {
    return [requested];
  }
  if (platform === "linux") {
    return ["ai-jail", "bwrap"];
  }
  if (platform === "darwin") {
    return ["ai-jail", "sandbox-exec"];
  }
  return ["ai-jail"];
}

function selectBackend(
  requested: HarnessSandboxBackend,
  platform: NodeJS.Platform,
  backends: ReadonlyArray<HarnessSandboxBackendInfo>,
): HarnessSandboxBackendInfo | null {
  for (const candidateId of preferredBackends(requested, platform)) {
    const found = backends.find(
      (entry) => entry.id === candidateId && entry.available && entry.path !== null,
    );
    if (found !== undefined) {
      return found;
    }
  }
  return null;
}

function errorForAiJailPreflight(result: AiJailPreflightResult): HarnessSandboxError {
  const detail =
    result.blockers.map((entry) => entry.message).join(" ") ||
    `ai-jail preflight failed (exit code ${String(result.exitCode)}).`;
  if (result.exitKind === "host_drift") {
    return new ConfigDrift({
      backend: "ai-jail",
      detail,
      exitCode: result.exitCode,
    });
  }
  if (result.exitKind === "backend_unavailable") {
    return new BackendUnavailable({
      backend: "ai-jail",
      detail,
    });
  }
  return new PreflightBlocked({
    backend: "ai-jail",
    blockers: result.blockers,
    detail,
  });
}

function makeManifestKey(harnessName: string, policyDigest: string): string {
  return `${mapHarnessNameToAiJail(harnessName)}-${policyDigest}`;
}

function buildServiceShape(options: {
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly detectBackends: Effect.Effect<ReadonlyArray<HarnessSandboxBackendInfo>>;
  readonly runAiJailPreflight: (
    input: AiJailPreflightInput,
  ) => Effect.Effect<AiJailPreflightResult, never>;
}): HarnessSandboxServiceShape {
  const missingBackendError = (requested: HarnessSandboxBackend): BackendUnavailable => {
    const tried = preferredBackends(requested, options.platform).join(", ");
    return new BackendUnavailable({
      backend: requested,
      detail: `No available harness sandbox backend for "${requested}" on ${options.platform} (checked: ${tried}).`,
    });
  };

  const preflight = Effect.fn("HarnessSandboxService.preflight")(function* (
    input: HarnessSandboxPreflightParams,
  ): Effect.fn.Return<HarnessSandboxPreflightResult, HarnessSandboxError> {
    const resolved = yield* resolveEffectiveHarnessSandboxPolicy({
      envDefault: input.policy,
      projectFileConstraint: input.projectFileConstraint,
      projectRoot: input.projectRoot,
      cwd: input.cwd,
      attachmentsDir: input.attachmentsDir,
      mcpPort: input.mcpPort,
      extraWritableRoots: input.extraWritableRoots,
    });
    const availableBackends = yield* options.detectBackends;

    if (!resolved.policy.enabled) {
      return {
        enabled: false,
        enforcement: resolved.policy.enforcement,
        selectedBackend: null,
        availableBackends,
        ready: true,
        blockers: [],
        warnings: resolved.warnings,
        manifestPath: null,
        policyDigest: resolved.policyDigest,
      };
    }

    const selected = selectBackend(resolved.policy.backend, options.platform, availableBackends);
    if (selected === null) {
      const missing = missingBackendError(resolved.policy.backend);
      return {
        enabled: true,
        enforcement: resolved.policy.enforcement,
        selectedBackend: null,
        availableBackends,
        ready: false,
        blockers: [{ code: "backend_unavailable", message: missing.message }],
        warnings: resolved.warnings,
        manifestPath: null,
        policyDigest: resolved.policyDigest,
      };
    }

    if (selected.id === "ai-jail" && selected.path !== null) {
      const harnessName = input.harnessName ?? "generic";
      const manifest = buildAiJailRequestManifest({
        harness: harnessName,
        policy: resolved.policy,
        cwd: input.cwd,
        attachmentsDir: input.attachmentsDir,
        mcpPort: input.mcpPort,
        extraWritableRoots: input.extraWritableRoots,
      });
      const manifestPath = yield* writeGuardedRequestManifest(
        options.stateDir,
        makeManifestKey(harnessName, resolved.policyDigest),
        manifest,
        input.projectRoot,
      );
      const aiJailResult = yield* options.runAiJailPreflight({
        executable: selected.path,
        harness: harnessName,
        manifestPath,
        command: input.command ?? harnessName,
        cwd: input.cwd,
        env: input.env ?? options.env,
      });
      return {
        enabled: true,
        enforcement: resolved.policy.enforcement,
        selectedBackend: "ai-jail",
        availableBackends,
        ready: aiJailResult.ready,
        blockers: aiJailResult.blockers,
        warnings: [...resolved.warnings, ...aiJailResult.warnings],
        manifestPath,
        policyDigest: resolved.policyDigest,
      };
    }

    return {
      enabled: true,
      enforcement: resolved.policy.enforcement,
      selectedBackend: selected.id,
      availableBackends,
      ready: true,
      blockers: [],
      warnings: resolved.warnings,
      manifestPath: null,
      policyDigest: resolved.policyDigest,
    };
  });

  const wrapLaunch = Effect.fn("HarnessSandboxService.wrapLaunch")(function* (
    input: HarnessSandboxLaunchInput,
  ): Effect.fn.Return<HarnessSandboxWrappedLaunch, HarnessSandboxError> {
    const resolved = yield* resolveEffectiveHarnessSandboxPolicy({
      envDefault: input.policy,
      projectFileConstraint: input.projectFileConstraint,
      projectRoot: input.projectRoot,
      cwd: input.cwd,
      attachmentsDir: input.attachmentsDir,
      mcpPort: input.mcpPort,
      extraWritableRoots: input.extraWritableRoots,
    });

    const passthrough = (warnings: ReadonlyArray<string>): HarnessSandboxWrappedLaunch => ({
      command: input.command,
      args: input.args,
      backend: null,
      manifestPath: null,
      profilePath: null,
      policyDigest: resolved.policyDigest,
      warnings,
    });

    if (!resolved.policy.enabled) {
      return passthrough(resolved.warnings);
    }

    const handleFailure = (
      error: HarnessSandboxError,
      extraWarnings: ReadonlyArray<string> = [],
    ): Effect.Effect<HarnessSandboxWrappedLaunch, HarnessSandboxError> => {
      if (resolved.policy.enforcement === "enforce") {
        return Effect.fail(error);
      }
      return Effect.succeed(passthrough([...resolved.warnings, ...extraWarnings, error.message]));
    };

    const availableBackends = yield* options.detectBackends;
    const selected = selectBackend(resolved.policy.backend, options.platform, availableBackends);
    if (selected === null || selected.path === null) {
      return yield* handleFailure(missingBackendError(resolved.policy.backend));
    }

    const effectiveEnv = input.env ?? options.env;

    if (selected.id === "ai-jail") {
      const manifest = buildAiJailRequestManifest({
        harness: input.harnessName,
        policy: resolved.policy,
        cwd: input.cwd,
        attachmentsDir: input.attachmentsDir,
        mcpPort: input.mcpPort,
        extraWritableRoots: input.extraWritableRoots,
      });
      const manifestResult = yield* writeGuardedRequestManifest(
        options.stateDir,
        makeManifestKey(input.harnessName, resolved.policyDigest),
        manifest,
        input.projectRoot,
      ).pipe(Effect.result);
      if (manifestResult._tag === "Failure") {
        return yield* handleFailure(manifestResult.failure);
      }
      const manifestPath = manifestResult.success;

      const aiJailResult = yield* options.runAiJailPreflight({
        executable: selected.path,
        harness: input.harnessName,
        manifestPath,
        command: input.command,
        cwd: input.cwd,
        env: effectiveEnv,
      });
      if (!aiJailResult.ready) {
        return yield* handleFailure(errorForAiJailPreflight(aiJailResult), aiJailResult.warnings);
      }

      const wrapped = buildAiJailCommand({
        executable: selected.path,
        harness: input.harnessName,
        manifestPath,
        policy: resolved.policy,
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        attachmentsDir: input.attachmentsDir,
        mcpPort: input.mcpPort,
        extraWritableRoots: input.extraWritableRoots,
      });
      return {
        command: wrapped.command,
        args: wrapped.args,
        backend: "ai-jail",
        manifestPath,
        profilePath: null,
        policyDigest: resolved.policyDigest,
        warnings: [...resolved.warnings, ...aiJailResult.warnings],
      };
    }

    if (selected.id === "bwrap") {
      const wrapped = buildBwrapCommand({
        executable: selected.path,
        policy: resolved.policy,
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        attachmentsDir: input.attachmentsDir,
        extraWritableRoots: input.extraWritableRoots,
        env: effectiveEnv,
      });
      return {
        command: wrapped.command,
        args: wrapped.args,
        backend: "bwrap",
        manifestPath: null,
        profilePath: null,
        policyDigest: resolved.policyDigest,
        warnings: resolved.warnings,
      };
    }

    const profile = buildSeatbeltProfile({
      policy: resolved.policy,
      cwd: input.cwd,
      attachmentsDir: input.attachmentsDir,
      extraWritableRoots: input.extraWritableRoots,
      env: effectiveEnv,
    });
    const profileResult = yield* writeSeatbeltProfile(
      options.stateDir,
      makeManifestKey(input.harnessName, resolved.policyDigest),
      profile,
      input.projectRoot,
    ).pipe(Effect.result);
    if (profileResult._tag === "Failure") {
      return yield* handleFailure(profileResult.failure);
    }
    const profilePath = profileResult.success;
    const wrapped = buildSeatbeltCommand({
      executable: selected.path,
      profilePath,
      command: input.command,
      args: input.args,
    });
    return {
      command: wrapped.command,
      args: wrapped.args,
      backend: "sandbox-exec",
      manifestPath: null,
      profilePath,
      policyDigest: resolved.policyDigest,
      warnings: resolved.warnings,
    };
  });

  return {
    detectBackends: options.detectBackends,
    preflight,
    wrapLaunch,
  };
}

/** Live Layer for HarnessSandboxService using ChildProcessSpawner to probe backends and run ai-jail preflight. */
export function layer(
  config: HarnessSandboxServiceConfig,
): Layer.Layer<HarnessSandboxService, never, ChildProcessSpawner.ChildProcessSpawner> {
  return Layer.effect(
    HarnessSandboxService,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const env = config.env ?? (yield* HostProcess.Environment);
      const platform = config.platform ?? (yield* HostProcess.Platform);

      const detectBackends = Effect.forEach(ALL_BACKENDS, (id) => {
        const executablePath = findExecutableOnPath(id, env, platform);
        if (executablePath === null) {
          return Effect.succeed<HarnessSandboxBackendInfo>({
            id,
            available: false,
            path: null,
            version: null,
          });
        }
        return probeBackendVersion(spawner, id, executablePath).pipe(
          Effect.map((version): HarnessSandboxBackendInfo => ({
            id,
            available: true,
            path: executablePath,
            version,
          })),
        );
      });

      const runAiJailPreflight = (
        input: AiJailPreflightInput,
      ): Effect.Effect<AiJailPreflightResult, never> =>
        preflightAiJail(input).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

      return buildServiceShape({
        stateDir: config.stateDir,
        env,
        platform,
        detectBackends,
        runAiJailPreflight,
      });
    }),
  );
}

/** Test Layer for HarnessSandboxService allowing injected fake backends, platform, and preflight behavior. */
export function layerTest(
  overrides: HarnessSandboxTestOverrides = {},
): Layer.Layer<HarnessSandboxService> {
  return Layer.effect(
    HarnessSandboxService,
    Effect.gen(function* () {
      const env = overrides.env ?? (yield* HostProcess.Environment);
      const platform = overrides.platform ?? (yield* HostProcess.Platform);
      const stateDir =
        overrides.stateDir ?? NodePath.join(NodeOS.tmpdir(), "t3code-harness-sandbox-test");
      const backends: ReadonlyArray<HarnessSandboxBackendInfo> =
        overrides.backends ??
        ALL_BACKENDS.map((id) => ({
          id,
          available: false,
          path: null,
          version: null,
        }));
      const runAiJailPreflight =
        overrides.preflightAiJail ??
        ((): Effect.Effect<AiJailPreflightResult, never> =>
          Effect.succeed({
            ready: true,
            exitCode: 0,
            exitKind: "ok",
            status: {
              ready: true,
              version: "1.0.0",
              backend: "ai-jail",
              drift: false,
              blockers: [],
              warnings: [],
              unapprovedRequests: [],
            },
            blockers: [],
            warnings: [],
          }));

      return buildServiceShape({
        stateDir,
        env,
        platform,
        detectBackends: Effect.succeed(backends),
        runAiJailPreflight,
      });
    }),
  );
}
