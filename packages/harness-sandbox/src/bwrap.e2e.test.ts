// oxlint-disable-next-line effecttsgo/node-builtin-import -- E2E fixture setup uses node:fs / child_process against real bwrap.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- E2E fixture setup uses node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- E2E fixture paths use node:path.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_HARNESS_SANDBOX_POLICY, type HarnessSandboxPolicy } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { HarnessSandboxService, layer } from "./HarnessSandboxService.ts";

const hasBwrap =
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Module-scope skip guard for a real-bwrap test.
  process.platform === "linux" &&
  NodeChildProcess.spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;

function makePolicy(overrides: Partial<HarnessSandboxPolicy> = {}): HarnessSandboxPolicy {
  return { ...DEFAULT_HARNESS_SANDBOX_POLICY, enabled: true, backend: "bwrap", ...overrides };
}

function run(command: string, args: ReadonlyArray<string>, cwd: string) {
  return NodeChildProcess.spawnSync(command, [...args], { cwd, encoding: "utf8" });
}

describe.skipIf(!hasBwrap)("bwrap end-to-end (real bubblewrap)", () => {
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sbx-state-"));
  const project = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sbx-proj-"));
  const secretDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.homedir(), ".t3-sbx-secret-"));
  NodeFS.writeFileSync(NodePath.join(secretDir, "token"), "top-secret");
  const testLayer = layer({ stateDir }).pipe(Layer.provide(NodeServices.layer));

  const wrapAndRun = (policy: HarnessSandboxPolicy, script: string) =>
    Effect.gen(function* () {
      const service = yield* HarnessSandboxService;
      const wrapped = yield* service.wrapLaunch({
        harnessName: "e2e",
        policy,
        command: "/bin/sh",
        args: ["-c", script],
        projectRoot: project,
        cwd: project,
      });
      assert.strictEqual(wrapped.backend, "bwrap");
      return run(wrapped.command, wrapped.args, project);
    }).pipe(Effect.provide(testLayer));

  it.effect("runs a harness command and allows writes inside the project", () =>
    Effect.gen(function* () {
      const result = yield* wrapAndRun(makePolicy(), "echo hello > out.txt && cat out.txt");
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout.trim(), "hello");
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(project, "out.txt"), "utf8").trim(),
        "hello",
      );
    }),
  );

  it.effect("hides the real home directory and cannot read host secrets", () =>
    Effect.gen(function* () {
      const result = yield* wrapAndRun(makePolicy(), `cat ${NodePath.join(secretDir, "token")}`);
      assert.notStrictEqual(result.status, 0);
      assert.notInclude(result.stdout, "top-secret");
    }),
  );

  it.effect("blocks writes outside the project (read-only system)", () =>
    Effect.gen(function* () {
      const result = yield* wrapAndRun(makePolicy(), "touch /usr/should-not-exist");
      assert.notStrictEqual(result.status, 0);
    }),
  );

  it.effect("lockdown makes the project read-only", () =>
    Effect.gen(function* () {
      const result = yield* wrapAndRun(makePolicy({ lockdown: true }), "touch locked.txt");
      assert.notStrictEqual(result.status, 0);
      assert.isFalse(NodeFS.existsSync(NodePath.join(project, "locked.txt")));
    }),
  );

  it.effect("network none removes network interfaces", () =>
    Effect.gen(function* () {
      const result = yield* wrapAndRun(
        makePolicy({ network: "none" }),
        "cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d ' ' | grep -Ev '^(lo|sit0)$' | wc -l",
      );
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout.trim(), "0");
      const connect = yield* wrapAndRun(
        makePolicy({ network: "none" }),
        "python3 -c \"import socket;socket.create_connection(('1.1.1.1',53),timeout=3)\"",
      );
      assert.notStrictEqual(connect.status, 0);
    }),
  );
});
