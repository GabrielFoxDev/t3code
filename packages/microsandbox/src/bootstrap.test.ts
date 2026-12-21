import * as NodeNet from "node:net";

import { MicrosandboxId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  allocateLoopbackPort,
  buildT3SandboxBootstrapCommand,
  buildT3SandboxEnv,
  resolveHostEndpoint,
} from "./bootstrap.ts";

describe("bootstrap helpers", () => {
  it("builds T3 sandbox command and environment with host-side secret substitution", () => {
    const sandboxId = MicrosandboxId.make("msb-boot-1");
    const cmd = buildT3SandboxBootstrapCommand({
      sandboxId,
      sandboxName: "worker-a",
      guestPort: 3773,
      guestStateDir: "/var/lib/t3code",
      hubUrl: "http://127.0.0.1:3770",
      secretEnvs: [
        {
          envVar: "T3CODE_HUB_TOKEN",
          allowedHost: "127.0.0.1",
          sourceEnvVar: "HOST_HUB_TOKEN",
        },
      ],
      hostEnv: { HOST_HUB_TOKEN: "resolved-secret" },
      extraArgs: ["--log-level", "debug"],
    });

    assert.strictEqual(cmd.command, "t3");
    assert.deepStrictEqual(cmd.args, [
      "--role",
      "sandbox",
      "--host",
      "0.0.0.0",
      "--port",
      "3773",
      "--base-dir",
      "/var/lib/t3code",
      "--hub-url",
      "http://127.0.0.1:3770",
      "--hub-token",
      "resolved-secret",
      "--sandbox-id",
      "msb-boot-1",
      "--sandbox-name",
      "worker-a",
      "--no-browser",
      "--log-level",
      "debug",
    ]);
    assert.strictEqual(cmd.env.T3CODE_ROLE, "sandbox");
    assert.strictEqual(cmd.env.T3CODE_HUB_URL, "http://127.0.0.1:3770");
    assert.strictEqual(cmd.env.T3CODE_HUB_TOKEN, "resolved-secret");
    assert.strictEqual(cmd.env.T3CODE_SANDBOX_ID, "msb-boot-1");
    assert.strictEqual(cmd.env.T3CODE_SANDBOX_NAME, "worker-a");
    assert.strictEqual(cmd.secretEnvs[0]?.value, "resolved-secret");

    const envWithoutToken = buildT3SandboxEnv({
      sandboxId,
      sandboxName: "worker-a",
    });
    assert.strictEqual(envWithoutToken.T3CODE_ROLE, "sandbox");
    assert.isUndefined(envWithoutToken.T3CODE_HUB_TOKEN);
    assert.isUndefined(envWithoutToken.T3CODE_HUB_URL);
  });

  it("resolves host loopback endpoint from published ports", () => {
    assert.strictEqual(
      resolveHostEndpoint(
        [
          { guestPort: 8080, hostPort: 18080 },
          { guestPort: 3773, hostPort: 43773, protocol: "tcp" },
        ],
        3773,
      ),
      "http://127.0.0.1:43773",
    );
    assert.isNull(resolveHostEndpoint([{ guestPort: 3773 }], 3773));
    assert.isNull(resolveHostEndpoint([], 3773));
  });

  it.effect("allocates a free loopback port and falls back when preferred port is busy", () =>
    Effect.gen(function* () {
      const freePort = yield* allocateLoopbackPort();
      assert.isAtLeast(freePort, 1);
      assert.isAtMost(freePort, 65535);

      const fallbackPort = yield* Effect.acquireUseRelease(
        Effect.callback<{ readonly server: NodeNet.Server; readonly port: number }>((resume) => {
          const server = NodeNet.createServer();
          server.listen({ host: "127.0.0.1", port: 0 }, () => {
            const addr = server.address() as NodeNet.AddressInfo;
            resume(Effect.succeed({ server, port: addr.port }));
          });
        }),
        ({ port }) =>
          allocateLoopbackPort(port).pipe(
            Effect.map((allocated) => ({ occupied: port, allocated })),
          ),
        ({ server }) =>
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          }),
      );

      assert.notStrictEqual(fallbackPort.allocated, fallbackPort.occupied);
      assert.isAtLeast(fallbackPort.allocated, 1);
      assert.isAtMost(fallbackPort.allocated, 65535);
    }),
  );
});
