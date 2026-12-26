// oxlint-disable effecttsgo/node-builtin-import -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { DEFAULT_HARNESS_SANDBOX_POLICY, ProviderInstanceId } from "@t3tools/contracts";
import * as HarnessSandbox from "@t3tools/harness-sandbox";
import { AgentScope, AgentScopeLaunchContext } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import {
  codexAppServerReuseKey,
  makeCodexAppServerSpawnCommand,
} from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { make, ownedAgentSlice } from "./agentScope.ts";

const GiB = 1024 ** 3;

interface FakeUnit {
  activeState: string;
  result: string;
  oomPolicy?: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly memory: { total: number; swapKb: number };
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    leftovers = false,
    liveOwner = false,
  }: {
    readonly oomPolicy?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
    const memory = { total: 16 * GiB, swapKb: 2 * 1024 ** 2 };
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => memory.total),
      Effect.provideService(HostProcess.Environment, {
        PATH: bin,
        XDG_RUNTIME_DIR: "/run/user/1",
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (path, encoding) =>
          path === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : fileSystem.readFileString(path.replace("/sys/fs/cgroup", cgroupRoot), encoding),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    return yield* body({ scope, units, calls, failingVerbs, stateDir, cgroupRoot, memory }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  {
    populated,
    oomKills,
    oomPolicy = "stop",
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomPolicy?: string;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", oomPolicy, controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map(({ command }) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=stop");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=stop");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("follows a live memory or swap change at the next launch", () =>
    withFakeSystemd(({ scope, calls, failingVerbs, memory }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16 * GiB}`, `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);
      }),
    ),
  );

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(terminal.args).toContain("--no-ask-password");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );
});

describe("AgentScope harness sandboxing", () => {
  const enabledEnforcePolicy = {
    ...DEFAULT_HARNESS_SANDBOX_POLICY,
    enabled: true,
    backend: "bwrap" as const,
    enforcement: "enforce" as const,
  };

  const enabledFallbackPolicy = {
    ...DEFAULT_HARNESS_SANDBOX_POLICY,
    enabled: true,
    backend: "bwrap" as const,
    enforcement: "warn-and-fallback" as const,
  };

  const bwrapBackendLayer = (platform: NodeJS.Platform = "linux") =>
    HarnessSandbox.layerTest({
      platform,
      backends: [
        { id: "ai-jail", available: false, path: null, version: null },
        { id: "bwrap", available: true, path: "/usr/bin/bwrap", version: "0.9.0" },
        { id: "sandbox-exec", available: false, path: null, version: null },
      ],
    });

  const unavailableBackendLayer = (platform: NodeJS.Platform = "linux") =>
    HarnessSandbox.layerTest({
      platform,
      backends: [
        { id: "ai-jail", available: false, path: null, version: null },
        { id: "bwrap", available: false, path: null, version: null },
        { id: "sandbox-exec", available: false, path: null, version: null },
      ],
    });

  const makeNonSystemdLinuxScope = (
    sandboxLayer: Layer.Layer<HarnessSandbox.HarnessSandboxService>,
  ) =>
    Effect.gen(function* () {
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-nosysd-"));
      const agentPath = NodePath.join(bin, "agent");
      NodeFS.writeFileSync(agentPath, "", { mode: 0o755 });
      const scope = yield* make.pipe(
        Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: () =>
              Effect.succeed({
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              }),
          }),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.TotalMemoryBytes, () => 16 * GiB),
        Effect.provideService(HostProcess.Environment, { PATH: bin }),
        Effect.provide(sandboxLayer),
      );
      return {
        scope,
        agentPath,
        cleanup: Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true })),
      };
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-nosysd-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

  it.effect("keeps systemd-run outer and bwrap inner on Linux", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const launch = yield* scope
          .wrap({
            command: "agent",
            args: ["--model", "test"],
            name: "claude",
            threadId: "t1",
          })
          .pipe(
            Effect.provideService(AgentScopeLaunchContext, {
              cwd: "/repo/work",
              projectRoot: "/repo/work",
              harnessSandboxPolicy: enabledEnforcePolicy,
            }),
            Effect.provide(bwrapBackendLayer("linux")),
          );

        const systemdRunIndex = launch.args.findIndex((arg) => arg.endsWith("/systemd-run"));
        const separatorIndex = launch.args.indexOf("--", systemdRunIndex);
        const bwrapIndex = launch.args.indexOf("/usr/bin/bwrap");
        expect(systemdRunIndex).toBeGreaterThan(-1);
        expect(separatorIndex).toBeGreaterThan(systemdRunIndex);
        expect(bwrapIndex).toBe(separatorIndex + 1);
        expect(launch.args.slice(-2)).toEqual(["--model", "test"]);
        expect(launch.unit).toBeDefined();
      }),
    ),
  );

  it.effect("wraps directly with bwrap on non-systemd Linux", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, agentPath, cleanup } = yield* makeNonSystemdLinuxScope(
          bwrapBackendLayer("linux"),
        );
        yield* Effect.addFinalizer(() => cleanup);
        const launch = yield* scope
          .wrap({
            command: "agent",
            args: ["--hello"],
            name: "pi",
            threadId: "t2",
          })
          .pipe(
            Effect.provideService(AgentScopeLaunchContext, {
              cwd: "/repo/work",
              projectRoot: "/repo/work",
              harnessSandboxPolicy: enabledEnforcePolicy,
            }),
          );

        expect(launch.unit).toBeUndefined();
        expect(launch.args).toContain("/usr/bin/bwrap");
        expect(launch.args).toContain(agentPath);
        expect(launch.args.at(-1)).toBe("--hello");
      }),
    ),
  );

  it.effect("wraps with sandbox backend on darwin while keeping process tracker intact", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const darwinLayer = Layer.mergeAll(
          NodeServices.layer,
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-darwin-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
          ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
          HarnessSandbox.layerTest({
            platform: "darwin",
            backends: [
              { id: "ai-jail", available: false, path: null, version: null },
              { id: "bwrap", available: false, path: null, version: null },
              {
                id: "sandbox-exec",
                available: true,
                path: "/usr/bin/sandbox-exec",
                version: null,
              },
            ],
          }),
        );
        const scope = yield* make.pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin:/bin" }),
          Effect.provide(darwinLayer),
        );

        expect(scope.processes).toBeDefined();
        const unregister = scope.processes!.register(12345, "claude", "t-mac");
        expect(scope.processes!.roots.has(12345)).toBe(true);
        unregister();
        expect(scope.processes!.roots.has(12345)).toBe(false);

        const launch = yield* scope
          .wrap({
            command: "/usr/local/bin/claude",
            args: ["--version"],
            name: "claude",
            threadId: "t-mac",
          })
          .pipe(
            Effect.provideService(AgentScopeLaunchContext, {
              cwd: "/repo/mac",
              projectRoot: "/repo/mac",
              harnessSandboxPolicy: {
                ...DEFAULT_HARNESS_SANDBOX_POLICY,
                enabled: true,
                backend: "sandbox-exec",
                enforcement: "enforce",
              },
            }),
          );

        expect(launch.command).toBe("/usr/bin/sandbox-exec");
        expect(launch.args).toContain("-f");
        expect(launch.args.slice(-2)).toEqual(["/usr/local/bin/claude", "--version"]);
      }),
    ),
  );

  it.effect("dies with HarnessSandboxError when backend is unavailable under enforce", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const exit = yield* scope
          .wrap({
            command: "agent",
            args: [],
            name: "claude",
            threadId: "t-enforce",
          })
          .pipe(
            Effect.provideService(AgentScopeLaunchContext, {
              cwd: "/repo/work",
              projectRoot: "/repo/work",
              harnessSandboxPolicy: enabledEnforcePolicy,
            }),
            Effect.provide(unavailableBackendLayer("linux")),
            Effect.exit,
          );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const defects = exit.cause.reasons
            .filter(Cause.isDieReason)
            .map((reason) => reason.defect);
          expect(defects).toHaveLength(1);
          expect((defects[0] as { readonly _tag?: string })._tag).toBe("BackendUnavailable");
        }
      }),
    ),
  );

  it.effect("dies with PreflightBlocked when ai-jail preflight fails under enforce", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const exit = yield* scope
          .wrap({
            command: "agent",
            args: [],
            name: "codex",
            threadId: "t-blocked",
          })
          .pipe(
            Effect.provideService(AgentScopeLaunchContext, {
              cwd: "/repo/work",
              projectRoot: "/repo/work",
              harnessSandboxPolicy: {
                ...DEFAULT_HARNESS_SANDBOX_POLICY,
                enabled: true,
                backend: "ai-jail",
                enforcement: "enforce",
              },
            }),
            Effect.provide(
              HarnessSandbox.layerTest({
                platform: "linux",
                backends: [
                  { id: "ai-jail", available: true, path: "/usr/bin/ai-jail", version: "1.0.0" },
                  { id: "bwrap", available: false, path: null, version: null },
                  { id: "sandbox-exec", available: false, path: null, version: null },
                ],
                preflightAiJail: () =>
                  Effect.succeed({
                    ready: false,
                    exitCode: 10,
                    exitKind: "error",
                    status: null,
                    blockers: [{ code: "missing_userns", message: "User namespaces disabled." }],
                    warnings: [],
                  }),
              }),
            ),
            Effect.exit,
          );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const defects = exit.cause.reasons
            .filter(Cause.isDieReason)
            .map((reason) => reason.defect);
          expect(defects).toHaveLength(1);
          expect((defects[0] as { readonly _tag?: string })._tag).toBe("PreflightBlocked");
        }
      }),
    ),
  );

  it.effect("falls back to unwrapped command under warn-and-fallback enforcement", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { scope, agentPath, cleanup } = yield* makeNonSystemdLinuxScope(
          unavailableBackendLayer("linux"),
        );
        yield* Effect.addFinalizer(() => cleanup);
        const launch = yield* scope
          .wrap({
            command: "agent",
            args: ["--ok"],
            name: "pi",
            threadId: "t-fallback",
          })
          .pipe(
            Effect.provideService(AgentScopeLaunchContext, {
              cwd: "/repo/work",
              projectRoot: "/repo/work",
              harnessSandboxPolicy: enabledFallbackPolicy,
            }),
          );

        expect(launch.args).not.toContain("/usr/bin/bwrap");
        expect(launch.args).toContain(agentPath);
        expect(launch.args.at(-1)).toBe("--ok");
      }),
    ),
  );

  it("isolates Codex app-server reuse keys across differing sandbox policies and projects", () => {
    const instanceId = ProviderInstanceId.make("codex-default");
    const unsandboxedA = codexAppServerReuseKey({
      instanceId,
      harnessSandboxPolicy: DEFAULT_HARNESS_SANDBOX_POLICY,
      projectRoot: "/repo/a",
    });
    const unsandboxedB = codexAppServerReuseKey({
      instanceId,
      harnessSandboxPolicy: DEFAULT_HARNESS_SANDBOX_POLICY,
      projectRoot: "/repo/b",
    });
    const sandboxedA = codexAppServerReuseKey({
      instanceId,
      harnessSandboxPolicy: enabledEnforcePolicy,
      projectRoot: "/repo/a",
    });
    const sandboxedB = codexAppServerReuseKey({
      instanceId,
      harnessSandboxPolicy: enabledEnforcePolicy,
      projectRoot: "/repo/b",
    });
    const sandboxedARestrictedNet = codexAppServerReuseKey({
      instanceId,
      harnessSandboxPolicy: { ...enabledEnforcePolicy, network: "none" },
      projectRoot: "/repo/a",
    });

    expect(unsandboxedA).toBe(unsandboxedB);
    expect(sandboxedA).not.toBe(unsandboxedA);
    expect(sandboxedA).not.toBe(sandboxedB);
    expect(sandboxedA).not.toBe(sandboxedARestrictedNet);
  });
});
