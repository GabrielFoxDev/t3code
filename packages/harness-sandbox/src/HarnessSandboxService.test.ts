// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test fixture setup creates temp dirs and fake executables via node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test fixture paths use node:path.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_HARNESS_SANDBOX_POLICY, type HarnessSandboxPolicy } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { HarnessSandboxService, layer, layerTest } from "./HarnessSandboxService.ts";

function makePolicy(overrides: Partial<HarnessSandboxPolicy> = {}): HarnessSandboxPolicy {
  return {
    ...DEFAULT_HARNESS_SANDBOX_POLICY,
    ...overrides,
  };
}

describe("HarnessSandboxService", () => {
  it.effect("passes through commands unchanged when sandboxing is disabled", () =>
    Effect.gen(function* () {
      const service = yield* HarnessSandboxService;
      const wrapped = yield* service.wrapLaunch({
        harnessName: "claude",
        policy: makePolicy({ enabled: false }),
        command: "claude",
        args: ["--print", "hi"],
      });
      assert.strictEqual(wrapped.backend, null);
      assert.strictEqual(wrapped.command, "claude");
      assert.deepStrictEqual(wrapped.args, ["--print", "hi"]);
      assert.strictEqual(wrapped.policyDigest, "disabled");
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("prefers ai-jail over bwrap on linux and sandbox-exec on darwin in auto mode", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-svc-auto-"));
      try {
        const linuxWithAll = Effect.gen(function* () {
          const svc = yield* HarnessSandboxService;
          return yield* svc.wrapLaunch({
            harnessName: "claude",
            policy: makePolicy({ enabled: true, backend: "auto" }),
            command: "claude",
            args: [],
            cwd: NodePath.join(root, "repo"),
          });
        }).pipe(
          Effect.provide(
            layerTest({
              stateDir: NodePath.join(root, "state"),
              platform: "linux",
              backends: [
                { id: "ai-jail", available: true, path: "/bin/ai-jail", version: "1.0.0" },
                { id: "bwrap", available: true, path: "/bin/bwrap", version: "0.9.0" },
                { id: "sandbox-exec", available: false, path: null, version: null },
              ],
            }),
          ),
        );
        assert.strictEqual((yield* linuxWithAll).backend, "ai-jail");

        const linuxFallbackBwrap = Effect.gen(function* () {
          const svc = yield* HarnessSandboxService;
          return yield* svc.wrapLaunch({
            harnessName: "claude",
            policy: makePolicy({ enabled: true, backend: "auto" }),
            command: "claude",
            args: [],
            cwd: NodePath.join(root, "repo"),
          });
        }).pipe(
          Effect.provide(
            layerTest({
              stateDir: NodePath.join(root, "state"),
              platform: "linux",
              backends: [
                { id: "ai-jail", available: false, path: null, version: null },
                { id: "bwrap", available: true, path: "/bin/bwrap", version: "0.9.0" },
                { id: "sandbox-exec", available: false, path: null, version: null },
              ],
            }),
          ),
        );
        assert.strictEqual((yield* linuxFallbackBwrap).backend, "bwrap");

        const darwinFallbackSeatbelt = Effect.gen(function* () {
          const svc = yield* HarnessSandboxService;
          return yield* svc.wrapLaunch({
            harnessName: "claude",
            policy: makePolicy({ enabled: true, backend: "auto" }),
            command: "claude",
            args: [],
            cwd: NodePath.join(root, "repo"),
          });
        }).pipe(
          Effect.provide(
            layerTest({
              stateDir: NodePath.join(root, "state"),
              platform: "darwin",
              backends: [
                { id: "ai-jail", available: false, path: null, version: null },
                { id: "bwrap", available: true, path: "/bin/bwrap", version: "0.9.0" },
                {
                  id: "sandbox-exec",
                  available: true,
                  path: "/usr/bin/sandbox-exec",
                  version: null,
                },
              ],
            }),
          ),
        );
        const darwinWrapped = yield* darwinFallbackSeatbelt;
        assert.strictEqual(darwinWrapped.backend, "sandbox-exec");
        assert.isNotNull(darwinWrapped.profilePath);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "fails closed in enforce mode and falls back with warnings in warn-and-fallback mode",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-svc-enforce-"));
        try {
          const missingEnforce = yield* Effect.exit(
            Effect.gen(function* () {
              const svc = yield* HarnessSandboxService;
              return yield* svc.wrapLaunch({
                harnessName: "claude",
                policy: makePolicy({ enabled: true, backend: "bwrap", enforcement: "enforce" }),
                command: "claude",
                args: ["--print"],
              });
            }).pipe(
              Effect.provide(
                layerTest({
                  stateDir: NodePath.join(root, "state"),
                  platform: "linux",
                  backends: [
                    { id: "ai-jail", available: true, path: "/bin/ai-jail", version: "1.0.0" },
                    { id: "bwrap", available: false, path: null, version: null },
                    { id: "sandbox-exec", available: false, path: null, version: null },
                  ],
                }),
              ),
            ),
          );
          assert.isTrue(Exit.isFailure(missingEnforce));
          if (Exit.isFailure(missingEnforce)) {
            const missingErr = Cause.findErrorOption(missingEnforce.cause);
            assert.strictEqual(
              Option.isSome(missingErr) ? missingErr.value._tag : null,
              "BackendUnavailable",
            );
          }

          const missingWarn = yield* Effect.gen(function* () {
            const svc = yield* HarnessSandboxService;
            return yield* svc.wrapLaunch({
              harnessName: "claude",
              policy: makePolicy({
                enabled: true,
                backend: "bwrap",
                enforcement: "warn-and-fallback",
              }),
              command: "claude",
              args: ["--print"],
            });
          }).pipe(
            Effect.provide(
              layerTest({
                stateDir: NodePath.join(root, "state"),
                platform: "linux",
                backends: [
                  { id: "ai-jail", available: true, path: "/bin/ai-jail", version: "1.0.0" },
                  { id: "bwrap", available: false, path: null, version: null },
                  { id: "sandbox-exec", available: false, path: null, version: null },
                ],
              }),
            ),
          );
          assert.strictEqual(missingWarn.backend, null);
          assert.strictEqual(missingWarn.command, "claude");
          assert.isAtLeast(missingWarn.warnings.length, 1);

          const blockedDriftLayer = layerTest({
            stateDir: NodePath.join(root, "state"),
            platform: "linux",
            backends: [{ id: "ai-jail", available: true, path: "/bin/ai-jail", version: "1.0.0" }],
            preflightAiJail: () =>
              Effect.succeed({
                ready: false,
                exitCode: 4,
                exitKind: "host_drift",
                status: null,
                blockers: [{ code: "host_drift", message: "drift detected" }],
                warnings: [],
              }),
          });

          const driftEnforce = yield* Effect.exit(
            Effect.gen(function* () {
              const svc = yield* HarnessSandboxService;
              return yield* svc.wrapLaunch({
                harnessName: "claude",
                policy: makePolicy({ enabled: true, backend: "ai-jail", enforcement: "enforce" }),
                command: "claude",
                args: [],
              });
            }).pipe(Effect.provide(blockedDriftLayer)),
          );
          assert.isTrue(Exit.isFailure(driftEnforce));
          if (Exit.isFailure(driftEnforce)) {
            const driftErr = Cause.findErrorOption(driftEnforce.cause);
            assert.strictEqual(Option.isSome(driftErr) ? driftErr.value._tag : null, "ConfigDrift");
          }

          const driftWarn = yield* Effect.gen(function* () {
            const svc = yield* HarnessSandboxService;
            return yield* svc.wrapLaunch({
              harnessName: "claude",
              policy: makePolicy({
                enabled: true,
                backend: "ai-jail",
                enforcement: "warn-and-fallback",
              }),
              command: "claude",
              args: [],
            });
          }).pipe(Effect.provide(blockedDriftLayer));
          assert.strictEqual(driftWarn.backend, null);
          assert.isAtLeast(driftWarn.warnings.length, 1);
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
  );

  it.effect("detects real executable on PATH via live layer and reports preflight readiness", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-svc-live-"));
      try {
        const binDir = NodePath.join(root, "bin");
        NodeFS.mkdirSync(binDir, { recursive: true });
        const fakeAiJail = NodePath.join(binDir, "ai-jail");
        NodeFS.writeFileSync(
          fakeAiJail,
          `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  process.stdout.write("ai-jail 1.0.0\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ ready: true, version: "1.0.0", backend: "ai-jail" }));
process.exit(0);
`,
          { mode: 0o755 },
        );

        const liveLayer = layer({
          stateDir: NodePath.join(root, "state"),
          platform: "linux",
          env: { PATH: `${binDir}:${NodePath.dirname(process.execPath)}`, HOME: root },
        }).pipe(Layer.provide(NodeServices.layer));

        const result = yield* Effect.gen(function* () {
          const svc = yield* HarnessSandboxService;
          const backends = yield* svc.detectBackends;
          const preflight = yield* svc.preflight({
            harnessName: "claude",
            policy: makePolicy({ enabled: true, backend: "auto" }),
            command: "claude",
            projectRoot: NodePath.join(root, "repo"),
          });
          return { backends, preflight };
        }).pipe(Effect.provide(liveLayer));

        const aiJailInfo = result.backends.find((b) => b.id === "ai-jail");
        assert.strictEqual(aiJailInfo?.available, true);
        assert.strictEqual(aiJailInfo?.version, "ai-jail 1.0.0");
        assert.strictEqual(result.preflight.ready, true);
        assert.strictEqual(result.preflight.selectedBackend, "ai-jail");
        assert.isNotNull(result.preflight.manifestPath);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
