// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test fixture setup creates temp dirs and executable scripts via node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test fixture paths use node:path.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_HARNESS_SANDBOX_POLICY, type HarnessSandboxPolicy } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  buildAiJailCommand,
  buildAiJailRequestManifest,
  classifyAiJailExitCode,
  mapHarnessNameToAiJail,
  parseAiJailStatusJson,
  preflightAiJail,
  writeGuardedRequestManifest,
} from "./aiJail.ts";

function makePolicy(overrides: Partial<HarnessSandboxPolicy> = {}): HarnessSandboxPolicy {
  return {
    ...DEFAULT_HARNESS_SANDBOX_POLICY,
    ...overrides,
  };
}

function makeTempDir(): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-aijail-test-"));
}

function writeFakeAiJailScript(dir: string, modeFile: string, dumpFile: string): string {
  const scriptPath = NodePath.join(dir, "fake-ai-jail");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = fs.existsSync(${JSON.stringify(modeFile)})
  ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim()
  : "ok";
fs.writeFileSync(
  ${JSON.stringify(dumpFile)},
  JSON.stringify({ argv: args, envKeys: Object.keys(process.env) }),
);
if (mode === "ok") {
  process.stdout.write(JSON.stringify({ ready: true, version: "1.2.3", backend: "ai-jail", warnings: ["minor"] }));
  process.exit(0);
}
if (mode === "unapproved") {
  process.stdout.write(JSON.stringify({ ready: false, unapprovedRequests: ["host:api.openai.com"] }));
  process.exit(3);
}
if (mode === "drift") {
  process.stdout.write(JSON.stringify({ ready: false, drift: true, blockers: [{ code: "host_drift", message: "policy changed" }] }));
  process.exit(4);
}
if (mode === "unavailable") {
  process.stdout.write(JSON.stringify({ ready: false }));
  process.exit(5);
}
if (mode === "cancelled") {
  process.exit(130);
}
process.stdout.write("not json");
process.exit(0);
`;
  NodeFS.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

describe("aiJail", () => {
  it("normalizes T3 harness names to canonical ai-jail identifiers", () => {
    assert.strictEqual(mapHarnessNameToAiJail("claude"), "claude");
    assert.strictEqual(mapHarnessNameToAiJail("Claude_Code"), "claude");
    assert.strictEqual(mapHarnessNameToAiJail("claudeAgent"), "claude");
    assert.strictEqual(mapHarnessNameToAiJail("codex-cli"), "codex");
    assert.strictEqual(mapHarnessNameToAiJail("open code"), "opencode");
    assert.strictEqual(mapHarnessNameToAiJail("cursor-agent"), "cursor");
    assert.strictEqual(mapHarnessNameToAiJail("pi"), "pi");
    assert.strictEqual(mapHarnessNameToAiJail("muse"), "muse");
    assert.strictEqual(mapHarnessNameToAiJail("kiro"), "kiro");
    assert.strictEqual(mapHarnessNameToAiJail("fx"), "fx");
    assert.strictEqual(mapHarnessNameToAiJail("antigravity"), "antigravity");
    assert.strictEqual(mapHarnessNameToAiJail("acp"), "acp");
    assert.strictEqual(mapHarnessNameToAiJail("Custom Harness!"), "custom-harness");
  });

  it("classifies ai-jail exit codes accurately", () => {
    assert.strictEqual(classifyAiJailExitCode(0), "ok");
    assert.strictEqual(classifyAiJailExitCode(3), "unapproved_request");
    assert.strictEqual(classifyAiJailExitCode(4), "host_drift");
    assert.strictEqual(classifyAiJailExitCode(5), "backend_unavailable");
    assert.strictEqual(classifyAiJailExitCode(130), "cancelled");
    assert.strictEqual(classifyAiJailExitCode(42), "error");
  });

  it("builds v1 manifest without leaking secret env values and omits rw/agent_state in lockdown", () => {
    const manifest = buildAiJailRequestManifest({
      harness: "claude-code",
      policy: makePolicy({
        enabled: true,
        lockdown: false,
        agentState: true,
        network: "filtered",
        allowHosts: ["api.anthropic.com"],
        allowPrivateHosts: ["127.0.0.1"],
        roMaps: [{ source: "/ro/data", target: "/data" }],
        rwMaps: [{ source: "/rw/cache" }],
        envPass: ["ANTHROPIC_API_KEY=sk-ant-super-secret", "OPENAI_API_KEY"],
      }),
      attachmentsDir: "/tmp/attachments",
      extraWritableRoots: ["/tmp/extra-rw"],
    });

    assert.strictEqual(manifest.version, 1);
    assert.strictEqual(manifest.requester, "t3code");
    const serialized = JSON.stringify(manifest);
    assert.notInclude(serialized, "sk-ant-super-secret");
    assert.deepStrictEqual(manifest.requests, [
      { kind: "host", value: "api.anthropic.com" },
      { kind: "private_host", value: "127.0.0.1" },
      { kind: "env", value: "ANTHROPIC_API_KEY" },
      { kind: "env", value: "OPENAI_API_KEY" },
      { kind: "agent_state", value: "claude" },
      { kind: "map", value: "/ro/data", mode: "ro", target: "/data" },
      { kind: "map", value: "/tmp/attachments", mode: "ro" },
      { kind: "map", value: "/rw/cache", mode: "rw" },
      { kind: "map", value: "/tmp/extra-rw", mode: "rw" },
    ]);

    const lockdownManifest = buildAiJailRequestManifest({
      harness: "codex",
      policy: makePolicy({
        enabled: true,
        lockdown: true,
        agentState: true,
        rwMaps: [{ source: "/rw/cache" }],
      }),
      extraWritableRoots: ["/tmp/extra-rw"],
    });
    assert.deepStrictEqual(lockdownManifest.requests, []);
  });

  it("constructs exact ai-jail argv and enforces lockdown exclusions", () => {
    const wrapped = buildAiJailCommand({
      executable: "/usr/bin/ai-jail",
      harness: "claude-code",
      manifestPath: "/state/claude.json",
      policy: makePolicy({
        enabled: true,
        lockdown: false,
        privateHome: false,
        agentState: false,
        toolchains: false,
        network: "filtered",
        allowHosts: ["api.anthropic.com"],
        allowPrivateHosts: ["127.0.0.1"],
        roMaps: [{ source: "/ro", target: "/mnt/ro" }],
        rwMaps: [{ source: "/rw", target: "/mnt/rw" }],
        maskPaths: ["/repo/.env"],
        denyPaths: ["/repo/secrets"],
        hideDotdirs: [".ssh"],
        forwardPorts: [4000],
        publishPorts: [5000],
        inheritEnv: true,
        envPass: ["ANTHROPIC_API_KEY=sk-ant-never-leak"],
        rlimits: { nofile: 4096, data: "2G", cpus: "2" },
        extraArgs: ["--debug"],
      }),
      command: "claude",
      args: ["--print", "hi"],
      attachmentsDir: "/att",
      mcpPort: 7777,
      extraWritableRoots: ["/extra"],
    });

    assert.strictEqual(wrapped.command, "/usr/bin/ai-jail");
    assert.deepStrictEqual(wrapped.args, [
      "--harness",
      "claude",
      "--no-save-config",
      "--request-file",
      "/state/claude.json",
      "--no-private-home",
      "--no-agent-state",
      "--no-toolchains",
      "--allow-host",
      "api.anthropic.com",
      "--allow-private-host",
      "127.0.0.1",
      "--map",
      "/ro:/mnt/ro",
      "--map",
      "/att",
      "--rw-map",
      "/rw:/mnt/rw",
      "--rw-map",
      "/extra",
      "--mask",
      "/repo/.env",
      "--deny-path",
      "/repo/secrets",
      "--hide-dotdir",
      ".ssh",
      "--forward-port",
      "4000",
      "--forward-port",
      "7777",
      "--publish-port",
      "5000",
      "--inherit-env",
      "--env",
      "ANTHROPIC_API_KEY",
      "--rlimit",
      "nofile=4096",
      "--rlimit",
      "data=2G",
      "--cpus",
      "2",
      "--debug",
      "--",
      "claude",
      "--print",
      "hi",
    ]);
    assert.notInclude(wrapped.args.join(" "), "sk-ant-never-leak");

    const lockdown = buildAiJailCommand({
      executable: "ai-jail",
      harness: "codex",
      manifestPath: "/state/codex.json",
      policy: makePolicy({
        enabled: true,
        lockdown: true,
        agentState: true,
        toolchains: true,
        network: "unrestricted",
        rwMaps: [{ source: "/rw" }],
        extraArgs: ["--rw-map", "/bad", "--rw-map=/bad2", "--toolchains", "--agent-state", "--ok"],
      }),
      command: "codex",
      args: [],
      mcpPort: 8888,
      extraWritableRoots: ["/extra"],
    });
    assert.include(lockdown.args, "--lockdown");
    assert.include(lockdown.args, "--network");
    assert.include(lockdown.args, "--no-agent-state");
    assert.include(lockdown.args, "--no-toolchains");
    assert.include(lockdown.args, "--ok");
    assert.notInclude(lockdown.args, "--rw-map");
    assert.notInclude(lockdown.args, "--toolchains");
    assert.notInclude(lockdown.args, "--agent-state");
    assert.notInclude(lockdown.args, "--forward-port");

    const lowMcp = buildAiJailCommand({
      executable: "ai-jail",
      harness: "pi",
      policy: makePolicy({ enabled: true, network: "none" }),
      command: "pi",
      args: [],
      mcpPort: 80,
    });
    assert.include(lowMcp.args, "--no-network");
    assert.notInclude(lowMcp.args, "--forward-port");
  });

  it.effect(
    "writes guarded 0600 manifest outside checkout and rejects checkout/symlinks/hardlinks",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir();
        try {
          const projectRoot = NodePath.join(root, "repo");
          const stateDir = NodePath.join(root, "state");
          NodeFS.mkdirSync(projectRoot, { recursive: true });
          const manifest = buildAiJailRequestManifest({
            harness: "claude",
            policy: makePolicy({ enabled: true }),
          });

          const writtenPath = yield* writeGuardedRequestManifest(
            stateDir,
            "claude-key",
            manifest,
            projectRoot,
          );
          const dirMode = NodeFS.statSync(stateDir).mode & 0o777;
          const fileMode = NodeFS.statSync(writtenPath).mode & 0o777;
          assert.strictEqual(dirMode, 0o700);
          assert.strictEqual(fileMode, 0o600);
          assert.deepStrictEqual(JSON.parse(NodeFS.readFileSync(writtenPath, "utf8")), manifest);

          const insideCheckout = yield* Effect.exit(
            writeGuardedRequestManifest(
              NodePath.join(projectRoot, ".sandbox"),
              "claude-key",
              manifest,
              projectRoot,
            ),
          );
          assert.isTrue(Exit.isFailure(insideCheckout));

          const symlinkDir = NodePath.join(root, "state-link");
          NodeFS.symlinkSync(stateDir, symlinkDir);
          const throughSymlinkDir = yield* Effect.exit(
            writeGuardedRequestManifest(symlinkDir, "claude-key", manifest, projectRoot),
          );
          assert.isTrue(Exit.isFailure(throughSymlinkDir));

          const targetLinkDir = NodePath.join(root, "target-link-dir");
          NodeFS.mkdirSync(targetLinkDir, { recursive: true });
          const victim = NodePath.join(root, "victim.json");
          NodeFS.writeFileSync(victim, "{}");
          const symlinkedTarget = NodePath.join(targetLinkDir, NodePath.basename(writtenPath));
          NodeFS.symlinkSync(victim, symlinkedTarget);
          const throughSymlinkFile = yield* Effect.exit(
            writeGuardedRequestManifest(targetLinkDir, "claude-key", manifest, projectRoot),
          );
          assert.isTrue(Exit.isFailure(throughSymlinkFile));

          const hardlinkDir = NodePath.join(root, "hardlink-dir");
          NodeFS.mkdirSync(hardlinkDir, { recursive: true });
          const hardlinkTarget = NodePath.join(hardlinkDir, NodePath.basename(writtenPath));
          NodeFS.linkSync(victim, hardlinkTarget);
          const throughHardlink = yield* Effect.exit(
            writeGuardedRequestManifest(hardlinkDir, "claude-key", manifest, projectRoot),
          );
          assert.isTrue(Exit.isFailure(throughHardlink));
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "runs real fake ai-jail preflight for exit codes 0, 3, 4, 5, 130 and strips secret env",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir();
        try {
          const modeFile = NodePath.join(root, "mode.txt");
          const dumpPath = NodePath.join(root, "env-dump.json");
          const fakeBin = writeFakeAiJailScript(root, modeFile, dumpPath);
          const manifestPath = yield* writeGuardedRequestManifest(
            NodePath.join(root, "state"),
            "preflight",
            buildAiJailRequestManifest({
              harness: "claude",
              policy: makePolicy({
                enabled: true,
                envPass: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
              }),
            }),
            NodePath.join(root, "repo"),
          );
          const hostEnv = yield* HostProcess.Environment;
          const baseEnv: NodeJS.ProcessEnv = {
            PATH: hostEnv.PATH,
            HOME: root,
            ANTHROPIC_API_KEY: "sk-ant-secret-value-12345",
            OPENAI_API_KEY: "sk-openai-secret-value-67890",
          };

          NodeFS.writeFileSync(modeFile, "ok");
          const ok = yield* preflightAiJail({
            executable: fakeBin,
            harness: "claude-code",
            manifestPath,
            command: "claude",
            env: baseEnv,
          });
          assert.strictEqual(ok.ready, true);
          assert.strictEqual(ok.exitCode, 0);
          assert.strictEqual(ok.exitKind, "ok");
          assert.strictEqual(ok.status?.version, "1.2.3");
          assert.deepStrictEqual(ok.warnings, ["minor"]);

          const dump = JSON.parse(NodeFS.readFileSync(dumpPath, "utf8")) as {
            readonly argv: ReadonlyArray<string>;
            readonly envKeys: ReadonlyArray<string>;
          };
          assert.deepStrictEqual(dump.argv, [
            "--harness",
            "claude",
            "--request-file",
            manifestPath,
            "status",
            "--json",
            "--",
            "claude",
          ]);
          assert.notInclude(dump.envKeys, "ANTHROPIC_API_KEY");
          assert.notInclude(dump.envKeys, "OPENAI_API_KEY");

          NodeFS.writeFileSync(modeFile, "unapproved");
          const unapproved = yield* preflightAiJail({
            executable: fakeBin,
            harness: "claude",
            manifestPath,
            command: "claude",
            env: baseEnv,
          });
          assert.strictEqual(unapproved.ready, false);
          assert.strictEqual(unapproved.exitCode, 3);
          assert.strictEqual(unapproved.exitKind, "unapproved_request");
          assert.isTrue(unapproved.blockers.some((b) => b.code === "unapproved_request"));

          NodeFS.writeFileSync(modeFile, "drift");
          const drift = yield* preflightAiJail({
            executable: fakeBin,
            harness: "claude",
            manifestPath,
            command: "claude",
            env: baseEnv,
          });
          assert.strictEqual(drift.ready, false);
          assert.strictEqual(drift.exitCode, 4);
          assert.strictEqual(drift.exitKind, "host_drift");
          assert.strictEqual(drift.status?.drift, true);

          NodeFS.writeFileSync(modeFile, "unavailable");
          const unavailable = yield* preflightAiJail({
            executable: fakeBin,
            harness: "claude",
            manifestPath,
            command: "claude",
            env: baseEnv,
          });
          assert.strictEqual(unavailable.ready, false);
          assert.strictEqual(unavailable.exitCode, 5);
          assert.strictEqual(unavailable.exitKind, "backend_unavailable");

          NodeFS.writeFileSync(modeFile, "cancelled");
          const cancelled = yield* preflightAiJail({
            executable: fakeBin,
            harness: "claude",
            manifestPath,
            command: "claude",
            env: baseEnv,
          });
          assert.strictEqual(cancelled.ready, false);
          assert.strictEqual(cancelled.exitCode, 130);
          assert.strictEqual(cancelled.exitKind, "cancelled");

          NodeFS.writeFileSync(modeFile, "bad-json");
          const badJson = yield* preflightAiJail({
            executable: fakeBin,
            harness: "claude",
            manifestPath,
            command: "claude",
            env: baseEnv,
          });
          assert.strictEqual(badJson.ready, false);
          assert.isTrue(badJson.blockers.some((b) => b.code === "invalid_status_json"));
          assert.isNull(parseAiJailStatusJson("not json"));
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
