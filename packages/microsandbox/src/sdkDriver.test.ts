import { MicrosandboxId, MicrosandboxSpec } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  makeSdkMicrosandboxDriver,
  type SdkModule,
  type SdkSandbox,
  type SdkSandboxBuilder,
} from "./sdkDriver.ts";

const decodeSpec = Schema.decodeUnknownSync(MicrosandboxSpec);

describe("makeSdkMicrosandboxDriver", () => {
  it.effect("reports unavailable gracefully when microsandbox module cannot be loaded", () =>
    Effect.gen(function* () {
      const driver = makeSdkMicrosandboxDriver({
        loadModule: () => Promise.reject(new Error("Cannot find module 'microsandbox'")),
      });

      assert.isFalse(yield* driver.isAvailable);
      const createExit = yield* Effect.exit(driver.create(decodeSpec({ name: "nope" })));
      assert.isTrue(Exit.isFailure(createExit));
    }),
  );

  it.effect("translates spec through the Sandbox.builder chain and invokes lifecycle methods", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      let currentStatus = "created";

      const fakeSandbox: SdkSandbox = {
        name: "sdk-box",
        start: async () => {
          calls.push("sandbox.start");
          currentStatus = "running";
        },
        stop: async (opts) => {
          calls.push(`sandbox.stop:${String(opts?.force ?? false)}`);
          currentStatus = "stopped";
        },
        pause: async () => {
          calls.push("sandbox.pause");
          currentStatus = "paused";
        },
        resume: async () => {
          calls.push("sandbox.resume");
          currentStatus = "running";
        },
        destroy: async (opts) => {
          calls.push(`sandbox.destroy:${String(opts?.removeVolumes ?? false)}`);
        },
        exec: async (cmd, args, opts) => {
          calls.push(`sandbox.exec:${cmd}:${(args ?? []).join(",")}:${opts?.cwd ?? ""}`);
          return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 4 };
        },
        status: async () => ({ name: "sdk-box", status: currentStatus }),
        metrics: async () => ({
          cpuUsagePercent: 5,
          memoryUsedBytes: 512,
          memoryLimitBytes: 2048,
          diskUsedBytes: 1024,
          uptimeSeconds: 12,
          observedAt: "2026-01-01T00:00:00.000Z",
        }),
        checkpoint: async (snap) => {
          calls.push(`sandbox.checkpoint:${snap}`);
        },
        fork: async (target, opts) => {
          calls.push(
            `sandbox.fork:${target}:${opts?.snapshotName ?? ""}:${String(opts?.autoStart ?? false)}`,
          );
          return { name: target, status: opts?.autoStart ? "running" : "created" };
        },
      };

      const makeBuilder = (name: string): SdkSandboxBuilder => {
        calls.push(`builder:${name}`);
        const builder: SdkSandboxBuilder = {
          image: (v) => {
            calls.push(`image:${v}`);
            return builder;
          },
          cpus: (v) => {
            calls.push(`cpus:${v}`);
            return builder;
          },
          memory: (v) => {
            calls.push(`memory:${v}`);
            return builder;
          },
          rootDisk: (v) => {
            calls.push(`rootDisk:${v}`);
            return builder;
          },
          detached: (v) => {
            calls.push(`detached:${String(v)}`);
            return builder;
          },
          ephemeral: (v) => {
            calls.push(`ephemeral:${String(v)}`);
            return builder;
          },
          workdir: (v) => {
            calls.push(`workdir:${v}`);
            return builder;
          },
          security: (v) => {
            calls.push(`security:${v}`);
            return builder;
          },
          portBind: (hostPort, guestPort, proto) => {
            calls.push(`portBind:${hostPort}:${guestPort}:${proto ?? ""}`);
            return builder;
          },
          volume: (volName, guestPath) => {
            calls.push(`volume:${volName}:${guestPath}`);
            return builder;
          },
          disableNetwork: () => {
            calls.push("disableNetwork");
            return builder;
          },
          envs: (envs) => {
            calls.push(`envs:${JSON.stringify(envs)}`);
            return builder;
          },
          secretEnv: (envVar, host, val) => {
            calls.push(`secretEnv:${envVar}:${host}:${val ?? ""}`);
            return builder;
          },
          labels: (labels) => {
            calls.push(`labels:${JSON.stringify(labels)}`);
            return builder;
          },
          context: () => {
            calls.push("context");
            return builder;
          },
          connectOrCreate: async () => fakeSandbox,
          create: async () => {
            calls.push("create");
            return fakeSandbox;
          },
        };
        return builder;
      };

      const fakeModule: SdkModule = {
        LocalContext: class {
          readonly kind = "local";
          constructor() {
            calls.push("LocalContext");
          }
        },
        RemoteContext: class {
          readonly kind = "remote";
          constructor() {
            calls.push("RemoteContext");
          }
        },
        Sandbox: {
          builder: makeBuilder,
          list: async () => [{ name: "sdk-box", status: currentStatus }],
        },
      };

      const driver = makeSdkMicrosandboxDriver({
        loadModule: () => Promise.resolve(fakeModule),
        hostEnv: { HOST_API_KEY: "secret-from-host" },
      });

      assert.isTrue(yield* driver.isAvailable);

      const handle = yield* driver.create(
        decodeSpec({
          name: "sdk-box",
          image: "microsandbox/node:22",
          cpus: 2,
          memoryMiB: 2048,
          rootDiskMiB: 8192,
          persistent: true,
          workdir: "/workspace",
          securityProfile: "restricted",
          volumes: [{ name: "ws", guestPath: "/workspace" }],
          network: {
            mode: "disabled",
            publishPorts: [{ hostPort: 44000, guestPort: 3773, protocol: "tcp" }],
          },
          envs: { NODE_ENV: "test" },
          secretEnvs: [
            { envVar: "API_KEY", allowedHost: "api.example.com", sourceEnvVar: "HOST_API_KEY" },
          ],
          labels: { app: "t3" },
          context: { kind: "remote", apiUrl: "https://msb.example.com" },
        }),
        { extraEnv: { T3CODE_ROLE: "sandbox" } },
      );

      assert.strictEqual(handle.driverKind, "sdk");
      assert.strictEqual(handle.status, "created");

      assert.strictEqual((yield* driver.start("sdk-box")).status, "running");
      const execRes = yield* driver.exec("sdk-box", {
        command: "ls",
        args: ["-la"],
        cwd: "/workspace",
      });
      assert.strictEqual(execRes.stdout, "ok\n");
      assert.strictEqual((yield* driver.pause("sdk-box")).status, "paused");
      assert.strictEqual((yield* driver.resume("sdk-box")).status, "running");
      assert.strictEqual((yield* driver.stop("sdk-box", { force: true })).status, "stopped");
      yield* driver.checkpoint("sdk-box", "snap-a");
      const forked = yield* driver.fork("sdk-box", "sdk-fork", {
        snapshotName: "snap-a",
        autoStart: true,
      });
      assert.strictEqual(forked.status, "running");
      const metrics = yield* driver.metrics("sdk-box", MicrosandboxId.make("msb-sdk-1"));
      assert.strictEqual(metrics.cpuUsagePercent, 5);
      yield* driver.destroy("sdk-box", { removeVolumes: true });

      assert.isTrue(calls.includes("RemoteContext"));
      assert.isTrue(calls.includes("detached:true"));
      assert.isTrue(calls.includes("ephemeral:false"));
      assert.isTrue(calls.includes("rootDisk:8192"));
      assert.isTrue(calls.includes("security:restricted"));
      assert.isTrue(calls.includes("disableNetwork"));
      assert.isTrue(calls.includes("portBind:44000:3773:tcp"));
      assert.isTrue(calls.includes("volume:ws:/workspace"));
      assert.isTrue(calls.includes("secretEnv:API_KEY:api.example.com:secret-from-host"));
      assert.isTrue(calls.includes("create"));
      assert.isTrue(calls.includes("sandbox.start"));
      assert.isTrue(calls.includes("sandbox.exec:ls:-la:/workspace"));
      assert.isTrue(calls.includes("sandbox.checkpoint:snap-a"));
      assert.isTrue(calls.includes("sandbox.fork:sdk-fork:snap-a:true"));
      assert.isTrue(calls.includes("sandbox.destroy:true"));
    }),
  );
});
