import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PortSchema,
  ProjectId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";

export const HarnessSandboxBackend = Schema.Literals(["auto", "ai-jail", "bwrap", "sandbox-exec"]);
export type HarnessSandboxBackend = typeof HarnessSandboxBackend.Type;

export const HarnessSandboxEnforcement = Schema.Literals(["enforce", "warn-and-fallback"]);
export type HarnessSandboxEnforcement = typeof HarnessSandboxEnforcement.Type;

export const HarnessSandboxNetworkMode = Schema.Literals(["none", "filtered", "unrestricted"]);
export type HarnessSandboxNetworkMode = typeof HarnessSandboxNetworkMode.Type;

export const HarnessSandboxMount = Schema.Struct({
  source: TrimmedNonEmptyString,
  target: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HarnessSandboxMount = typeof HarnessSandboxMount.Type;

export const HarnessSandboxResourceLimits = Schema.Struct({
  nofile: Schema.optionalKey(NonNegativeInt),
  data: Schema.optionalKey(TrimmedNonEmptyString),
  cpus: Schema.optionalKey(TrimmedNonEmptyString),
});
export type HarnessSandboxResourceLimits = typeof HarnessSandboxResourceLimits.Type;

/**
 * Trusted OS-level harness sandbox policy from ServerSettings or project overrides.
 * Host-expanding grants may only appear here, never in checked-in t3.json files.
 */
export const HarnessSandboxPolicy = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  backend: HarnessSandboxBackend.pipe(Schema.withDecodingDefault(Effect.succeed("auto" as const))),
  enforcement: HarnessSandboxEnforcement.pipe(
    Schema.withDecodingDefault(Effect.succeed("enforce" as const)),
  ),
  lockdown: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  privateHome: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  agentState: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  toolchains: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  network: HarnessSandboxNetworkMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("filtered" as const)),
  ),
  allowHosts: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  allowPrivateHosts: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  roMaps: Schema.Array(HarnessSandboxMount).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  rwMaps: Schema.Array(HarnessSandboxMount).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  maskPaths: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  denyPaths: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  hideDotdirs: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  forwardPorts: Schema.Array(PortSchema).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  publishPorts: Schema.Array(PortSchema).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  inheritEnv: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  envPass: Schema.Array(TrimmedNonEmptyString).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  extraArgs: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  rlimits: Schema.optionalKey(HarnessSandboxResourceLimits),
});
export type HarnessSandboxPolicy = typeof HarnessSandboxPolicy.Type;

export const DEFAULT_HARNESS_SANDBOX_POLICY: HarnessSandboxPolicy = Schema.decodeSync(
  HarnessSandboxPolicy,
)({});

/**
 * Narrowing-only OS harness sandbox constraints permitted in checked-in t3.json.
 * A repository cannot widen host access, disable an enabled sandbox, weaken
 * enforcement, add writable/private-host/port grants, or inject raw argv.
 */
export const T3ProjectFileHarnessSandbox = Schema.Struct({
  enabled: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "Request that T3 Code launches all coding agent harnesses in an OS-level sandbox for this project. Repositories may enable sandboxing but cannot disable it.",
    }),
  ),
  lockdown: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "Request maximum OS sandbox lockdown (read-only workspace, disabled toolchains and agent state). Repositories may tighten to lockdown but cannot relax it.",
    }),
  ),
  network: Schema.optionalKey(
    Schema.Literals(["none", "filtered"]).annotate({
      description:
        'Restrict sandbox network egress to offline ("none") or host-allowlisted CONNECT proxy ("filtered"). Repositories cannot request unrestricted network access.',
    }),
  ),
  allowHosts: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description:
        "Optional host allowlist hint. Effective allowlists from t3.json may only intersect/narrow an existing host allowlist, never expand trusted grants.",
    }),
  ),
  roMaps: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description: "Additional read-only path restrictions/hints requested by the project.",
    }),
  ),
  maskPaths: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description:
        'Project-relative or absolute paths to mask with /dev/null or empty tmpfs inside the sandbox (e.g. "./.env").',
    }),
  ),
  denyPaths: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description: "Paths completely hidden/denied inside the sandbox.",
    }),
  ),
  hideDotdirs: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description: 'Dot-directory names (e.g. ".ssh", ".aws") that must never be mounted.',
    }),
  ),
}).annotate({
  description:
    "Narrowing-only OS harness sandbox constraints for checked-in t3.json. Host-expanding grants live strictly in trusted server/project settings.",
});
export type T3ProjectFileHarnessSandbox = typeof T3ProjectFileHarnessSandbox.Type;

export const HarnessSandboxBlocker = Schema.Struct({
  code: TrimmedNonEmptyString,
  message: Schema.String,
});
export type HarnessSandboxBlocker = typeof HarnessSandboxBlocker.Type;

export const HarnessSandboxPreflightInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  harnessName: Schema.optionalKey(TrimmedNonEmptyString),
  cwd: Schema.optionalKey(TrimmedString),
});
export type HarnessSandboxPreflightInput = typeof HarnessSandboxPreflightInput.Type;

export const HarnessSandboxBackendInfo = Schema.Struct({
  id: Schema.Literals(["ai-jail", "bwrap", "sandbox-exec"]),
  available: Schema.Boolean,
  path: Schema.NullOr(Schema.String),
  version: Schema.NullOr(Schema.String),
});
export type HarnessSandboxBackendInfo = typeof HarnessSandboxBackendInfo.Type;

export const HarnessSandboxPreflightResult = Schema.Struct({
  enabled: Schema.Boolean,
  enforcement: HarnessSandboxEnforcement,
  selectedBackend: Schema.NullOr(Schema.Literals(["ai-jail", "bwrap", "sandbox-exec"])),
  availableBackends: Schema.Array(HarnessSandboxBackendInfo),
  ready: Schema.Boolean,
  blockers: Schema.Array(HarnessSandboxBlocker),
  warnings: Schema.Array(Schema.String),
  manifestPath: Schema.NullOr(Schema.String),
  policyDigest: Schema.String,
});
export type HarnessSandboxPreflightResult = typeof HarnessSandboxPreflightResult.Type;

export class HarnessSandboxRpcError extends Schema.TaggedError<HarnessSandboxRpcError>()(
  "HarnessSandboxRpcError",
  {
    code: TrimmedNonEmptyString,
    message: Schema.String,
  },
) {}
