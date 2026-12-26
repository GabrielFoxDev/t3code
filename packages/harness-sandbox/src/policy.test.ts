import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_HARNESS_SANDBOX_POLICY, type HarnessSandboxPolicy } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  BackendUnavailable,
  ConfigDrift,
  InvalidPolicy,
  ManifestWriteFailed,
  PreflightBlocked,
  toRpcError,
} from "./errors.ts";
import { resolveEffectiveHarnessSandboxPolicy, validateHarnessSandboxPolicy } from "./policy.ts";

function makePolicy(overrides: Partial<HarnessSandboxPolicy> = {}): HarnessSandboxPolicy {
  return {
    ...DEFAULT_HARNESS_SANDBOX_POLICY,
    ...overrides,
  };
}

describe("policy", () => {
  it.effect(
    "allows t3.json to enable, tighten lockdown, narrow network, and append restrictions",
    () =>
      Effect.gen(function* () {
        const resolved = yield* resolveEffectiveHarnessSandboxPolicy({
          envDefault: makePolicy({
            enabled: false,
            lockdown: false,
            agentState: true,
            toolchains: true,
            network: "unrestricted",
            rwMaps: [{ source: "/trusted/rw" }],
            maskPaths: ["/trusted/mask"],
            denyPaths: ["/trusted/deny"],
            hideDotdirs: [".gnupg"],
          }),
          projectRoot: "/repo",
          projectFileConstraint: {
            enabled: true,
            lockdown: true,
            network: "filtered",
            allowHosts: ["api.anthropic.com", "API.OPENAI.COM."],
            roMaps: ["./docs", "/readonly/shared"],
            maskPaths: ["./.env"],
            denyPaths: ["./secrets"],
            hideDotdirs: [".ssh", ".aws"],
          },
        });

        assert.strictEqual(resolved.policy.enabled, true);
        assert.strictEqual(resolved.policy.lockdown, true);
        assert.strictEqual(resolved.policy.agentState, false);
        assert.strictEqual(resolved.policy.toolchains, false);
        assert.deepStrictEqual(resolved.policy.rwMaps, []);
        assert.strictEqual(resolved.policy.network, "filtered");
        assert.deepStrictEqual(resolved.policy.allowHosts, ["api.anthropic.com", "api.openai.com"]);
        assert.deepStrictEqual(resolved.policy.roMaps, [
          { source: "/repo/docs" },
          { source: "/readonly/shared" },
        ]);
        assert.deepStrictEqual(resolved.policy.maskPaths, ["/repo/.env", "/trusted/mask"]);
        assert.deepStrictEqual(resolved.policy.denyPaths, ["/repo/secrets", "/trusted/deny"]);
        assert.deepStrictEqual(resolved.policy.hideDotdirs, [".aws", ".gnupg", ".ssh"]);
        assert.deepStrictEqual(resolved.warnings, []);
        assert.notStrictEqual(resolved.policyDigest, "disabled");
      }),
  );

  it.effect("strips untrusted widening keys and emits warnings", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveEffectiveHarnessSandboxPolicy({
        envDefault: makePolicy({
          enabled: true,
          enforcement: "enforce",
          lockdown: true,
          privateHome: true,
          agentState: false,
          toolchains: false,
          network: "filtered",
          allowHosts: ["example.com"],
          allowPrivateHosts: [],
          rwMaps: [],
          forwardPorts: [],
          publishPorts: [],
          inheritEnv: false,
          envPass: [],
          extraArgs: [],
        }),
        projectRoot: "/repo",
        projectFileConstraint: {
          enabled: false,
          enforcement: "warn-and-fallback",
          backend: "bwrap",
          lockdown: false,
          privateHome: false,
          agentState: true,
          toolchains: true,
          network: "unrestricted",
          allowPrivateHosts: ["127.0.0.1"],
          rwMaps: [{ source: "/etc" }],
          forwardPorts: [8080],
          publishPorts: [9090],
          inheritEnv: true,
          envPass: ["AWS_SECRET_ACCESS_KEY"],
          extraArgs: ["--network"],
          roMaps: ["../outside"],
        },
      });

      assert.strictEqual(resolved.policy.enabled, true);
      assert.strictEqual(resolved.policy.enforcement, "enforce");
      assert.strictEqual(resolved.policy.backend, "auto");
      assert.strictEqual(resolved.policy.lockdown, true);
      assert.strictEqual(resolved.policy.privateHome, true);
      assert.strictEqual(resolved.policy.agentState, false);
      assert.strictEqual(resolved.policy.toolchains, false);
      assert.strictEqual(resolved.policy.network, "filtered");
      assert.deepStrictEqual(resolved.policy.allowHosts, ["example.com"]);
      assert.deepStrictEqual(resolved.policy.allowPrivateHosts, []);
      assert.deepStrictEqual(resolved.policy.rwMaps, []);
      assert.deepStrictEqual(resolved.policy.roMaps, []);
      assert.deepStrictEqual(resolved.policy.forwardPorts, []);
      assert.deepStrictEqual(resolved.policy.publishPorts, []);
      assert.strictEqual(resolved.policy.inheritEnv, false);
      assert.deepStrictEqual(resolved.policy.envPass, []);
      assert.deepStrictEqual(resolved.policy.extraArgs, []);
      assert.isAtLeast(resolved.warnings.length, 10);
    }),
  );

  it.effect("intersects allowHosts against trusted hosts and keeps network none offline", () =>
    Effect.gen(function* () {
      const intersected = yield* resolveEffectiveHarnessSandboxPolicy({
        envDefault: makePolicy({
          enabled: true,
          network: "filtered",
          allowHosts: ["example.com", "api.openai.com"],
        }),
        projectFileConstraint: {
          allowHosts: ["sub.example.com", "openai.com", "evil.com"],
        },
      });

      assert.deepStrictEqual(intersected.policy.allowHosts, ["sub.example.com"]);
      assert.isAtLeast(intersected.warnings.length, 2);

      const offline = yield* resolveEffectiveHarnessSandboxPolicy({
        envDefault: makePolicy({
          enabled: true,
          network: "none",
          allowHosts: [],
        }),
        projectFileConstraint: {
          network: "filtered",
          allowHosts: ["api.anthropic.com"],
        },
      });

      assert.strictEqual(offline.policy.network, "none");
      assert.deepStrictEqual(offline.policy.allowHosts, []);
      assert.isAtLeast(offline.warnings.length, 2);
    }),
  );

  it.effect(
    "intersects allowHosts even when trusted network is unrestricted with existing allowlist",
    () =>
      Effect.gen(function* () {
        const resolved = yield* resolveEffectiveHarnessSandboxPolicy({
          envDefault: makePolicy({
            enabled: true,
            network: "unrestricted",
            allowHosts: ["trusted.example"],
          }),
          projectFileConstraint: {
            network: "filtered",
            allowHosts: ["api.trusted.example", "evil.example"],
          },
        });

        assert.strictEqual(resolved.policy.network, "filtered");
        assert.deepStrictEqual(resolved.policy.allowHosts, ["api.trusted.example"]);
        assert.strictEqual(resolved.warnings.length, 1);
      }),
  );

  it.effect("prefers trusted projectOverride over envDefault before applying t3.json", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveEffectiveHarnessSandboxPolicy({
        envDefault: makePolicy({ enabled: false, network: "unrestricted" }),
        projectOverride: makePolicy({
          enabled: true,
          network: "filtered",
          allowHosts: ["api.anthropic.com"],
        }),
        projectFileConstraint: {
          enabled: false,
          network: "none",
        },
      });

      assert.strictEqual(resolved.policy.enabled, true);
      assert.strictEqual(resolved.policy.network, "none");
      assert.deepStrictEqual(resolved.policy.allowHosts, []);
      assert.strictEqual(resolved.warnings.length, 1);
    }),
  );

  it.effect("rejects invalid ports, forward+unrestricted, and forward/publish conflicts", () =>
    Effect.gen(function* () {
      const lowForward = yield* Effect.exit(
        validateHarnessSandboxPolicy(makePolicy({ forwardPorts: [80] })),
      );
      assert.isTrue(Exit.isFailure(lowForward));

      const lowPublish = yield* Effect.exit(
        validateHarnessSandboxPolicy(makePolicy({ publishPorts: [443] })),
      );
      assert.isTrue(Exit.isFailure(lowPublish));

      const unrestrictedForward = yield* Effect.exit(
        validateHarnessSandboxPolicy(makePolicy({ network: "unrestricted", forwardPorts: [8080] })),
      );
      assert.isTrue(Exit.isFailure(unrestrictedForward));

      const conflict = yield* Effect.exit(
        validateHarnessSandboxPolicy(
          makePolicy({ network: "filtered", forwardPorts: [4000], publishPorts: [4000] }),
        ),
      );
      assert.isTrue(Exit.isFailure(conflict));

      const valid = yield* validateHarnessSandboxPolicy(
        makePolicy({ network: "filtered", forwardPorts: [4000], publishPorts: [4001] }),
      );
      assert.deepStrictEqual(valid.forwardPorts, [4000]);
      assert.deepStrictEqual(valid.publishPorts, [4001]);
    }),
  );

  it("maps every HarnessSandboxError tag via toRpcError", () => {
    const cases = [
      [new BackendUnavailable({ backend: "bwrap", detail: "missing" }), "backend_unavailable"],
      [
        new PreflightBlocked({
          backend: "ai-jail",
          blockers: [{ code: "unapproved_request", message: "pending" }],
          detail: "blocked",
        }),
        "preflight_blocked",
      ],
      [new InvalidPolicy({ detail: "bad port" }), "invalid_policy"],
      [new ManifestWriteFailed({ path: "/tmp", detail: "symlink" }), "manifest_write_failed"],
      [new ConfigDrift({ backend: "ai-jail", detail: "drift", exitCode: 4 }), "config_drift"],
    ] as const;

    for (const [err, expectedCode] of cases) {
      const rpc = toRpcError(err);
      assert.strictEqual(rpc._tag, "HarnessSandboxRpcError");
      assert.strictEqual(rpc.code, expectedCode);
      assert.strictEqual(rpc.message, err.message);
    }
  });
});
