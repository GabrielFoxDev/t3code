// oxlint-disable-next-line effecttsgo/node-builtin-import -- writes executable fake msb script in temp dir
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- joins temp script and log paths
import * as NodePath from "node:path";

import { MicrosandboxId, MicrosandboxSpec } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { makeCliMicrosandboxDriver } from "./cliDriver.ts";

const decodeSpec = Schema.decodeUnknownSync(MicrosandboxSpec);

const FAKE_MSB_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const logFile = process.env.MSB_LOG_FILE;
const args = process.argv.slice(2);
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify(args) + "\\n");
}
const cmd = args[0];
if (cmd === "--version") {
  process.stdout.write("msb 0.8.7\\n");
  process.exit(0);
}
if (cmd === "ps") {
  process.stdout.write(JSON.stringify([{ name: "cli-box", status: "running", pid: 4242 }]));
  process.exit(0);
}
if (cmd === "logs") {
  process.stdout.write("line-1\\nline-2\\nline-3\\n");
  process.exit(0);
}
if (cmd === "metrics") {
  process.stdout.write(JSON.stringify({
    cpuUsagePercent: 12.5,
    memoryUsedBytes: 1024,
    memoryLimitBytes: 4096,
    diskUsedBytes: 2048,
    uptimeSeconds: 99,
    observedAt: "2026-01-01T00:00:00.000Z"
  }));
  process.exit(0);
}
if (cmd === "exec") {
  process.stdout.write("exec-ok\\n");
  process.exit(0);
}
if (cmd === "start" && args[1] === "missing-box") {
  process.stderr.write("sandbox missing-box not found\\n");
  process.exit(1);
}
if (cmd === "create" && args.includes("dup-box")) {
  process.stderr.write("sandbox dup-box already exists\\n");
  process.exit(1);
}
if (cmd === "pause" && args[1] === "stopped-box") {
  process.stderr.write("cannot pause sandbox in invalid state\\n");
  process.exit(1);
}
process.exit(0);
`;

const withFakeMsb = <A, E>(
  fn: (ctx: {
    readonly executable: string;
    readonly readCalls: () => ReadonlyArray<ReadonlyArray<string>>;
  }) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-msb-cli-"));
      const executable = NodePath.join(dir, "msb");
      const logFile = NodePath.join(dir, "calls.jsonl");
      NodeFS.writeFileSync(executable, FAKE_MSB_SCRIPT, { mode: 0o755 });
      NodeFS.writeFileSync(logFile, "");
      return { dir, executable, logFile };
    }),
    ({ executable, logFile }) =>
      fn({
        executable,
        readCalls: () =>
          NodeFS.readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as ReadonlyArray<string>),
      }),
    ({ dir }) =>
      Effect.sync(() => {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }),
  );

describe("makeCliMicrosandboxDriver", () => {
  it.effect("reports unavailable when executable does not exist", () =>
    Effect.gen(function* () {
      const driver = makeCliMicrosandboxDriver({
        executable: "/nonexistent/path/to/msb-missing",
      });
      assert.isFalse(yield* driver.isAvailable);
    }),
  );

  it.effect("passes expected argv to msb across all operations and maps errors", () =>
    withFakeMsb(({ executable, readCalls }) =>
      Effect.gen(function* () {
        const logFile = NodePath.join(NodePath.dirname(executable), "calls.jsonl");
        const driver = makeCliMicrosandboxDriver({
          executable,
          env: { ...process.env, MSB_LOG_FILE: logFile },
        });

        assert.isTrue(yield* driver.isAvailable);

        const spec = decodeSpec({
          name: "cli-box",
          image: "microsandbox/node:22",
          cpus: 4,
          memoryMiB: 4096,
          rootDiskMiB: 20480,
          persistent: true,
          workdir: "/workspace",
          securityProfile: "restricted",
          volumes: [{ name: "vol-ws", guestPath: "/workspace" }],
          network: {
            mode: "disabled",
            publishPorts: [{ hostPort: 45000, guestPort: 3773, protocol: "tcp" }],
          },
          envs: { FOO: "bar" },
          labels: { team: "t3" },
        });

        yield* driver.create(spec);
        yield* driver.start("cli-box");
        yield* driver.pause("cli-box");
        yield* driver.resume("cli-box");
        yield* driver.stop("cli-box", { force: true, timeoutMs: 5000 });
        const execRes = yield* driver.exec("cli-box", {
          command: "echo",
          args: ["hi"],
          cwd: "/workspace",
          env: { X: "1" },
        });
        assert.strictEqual(execRes.exitCode, 0);
        assert.strictEqual(execRes.stdout, "exec-ok\n");

        const status = yield* driver.status("cli-box");
        assert.strictEqual(status.status, "running");
        assert.strictEqual(status.pid, 4242);

        const logs = yield* driver.logs("cli-box", { tail: 2 });
        assert.deepStrictEqual(logs, ["line-2", "line-3"]);

        const metrics = yield* driver.metrics("cli-box", MicrosandboxId.make("msb-cli-1"));
        assert.strictEqual(metrics.cpuUsagePercent, 12.5);
        assert.strictEqual(metrics.memoryLimitBytes, 4096);

        yield* driver.checkpoint("cli-box", "snap-1");
        yield* driver.fork("cli-box", "cli-fork", { snapshotName: "snap-1", autoStart: true });
        yield* driver.destroy("cli-box", { removeVolumes: true });

        const calls = readCalls();
        assert.deepStrictEqual(calls[0], ["--version"]);
        assert.deepStrictEqual(calls[1], [
          "create",
          "--name",
          "cli-box",
          "--image",
          "microsandbox/node:22",
          "--cpus",
          "4",
          "--memory",
          "4096",
          "--root-disk",
          "20480",
          "--workdir",
          "/workspace",
          "--security",
          "restricted",
          "--detach",
          "--disable-network",
          "-p",
          "127.0.0.1:45000:3773/tcp",
          "-v",
          "vol-ws:/workspace",
          "-e",
          "FOO=bar",
          "--label",
          "team=t3",
        ]);
        assert.deepStrictEqual(calls[2], ["start", "cli-box"]);
        assert.deepStrictEqual(calls[3], ["pause", "cli-box"]);
        assert.deepStrictEqual(calls[4], ["resume", "cli-box"]);
        assert.deepStrictEqual(calls[5], ["stop", "--force", "--timeout", "5", "cli-box"]);
        assert.deepStrictEqual(calls[6], [
          "exec",
          "--workdir",
          "/workspace",
          "-e",
          "X=1",
          "cli-box",
          "--",
          "echo",
          "hi",
        ]);
        assert.deepStrictEqual(calls[7], ["ps", "--json"]);
        assert.deepStrictEqual(calls[8], ["logs", "--tail", "2", "cli-box"]);
        assert.deepStrictEqual(calls[9], ["metrics", "--json", "cli-box"]);
        assert.deepStrictEqual(calls[10], ["snapshot", "create", "cli-box", "snap-1"]);
        assert.deepStrictEqual(calls[11], [
          "fork",
          "cli-box",
          "cli-fork",
          "--snapshot",
          "snap-1",
          "--start",
        ]);
        assert.deepStrictEqual(calls[12], ["rm", "--volumes", "cli-box"]);

        const notFound = yield* Effect.exit(driver.start("missing-box"));
        assert.isTrue(Exit.isFailure(notFound));
        const dup = yield* Effect.exit(driver.create(decodeSpec({ name: "dup-box" })));
        assert.isTrue(Exit.isFailure(dup));
        const invalid = yield* Effect.exit(driver.pause("stopped-box"));
        assert.isTrue(Exit.isFailure(invalid));
      }),
    ),
  );
});
