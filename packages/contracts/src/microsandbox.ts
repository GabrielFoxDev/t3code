import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PortSchema,
  PositiveInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const MicrosandboxId = TrimmedNonEmptyString.pipe(Schema.brand("MicrosandboxId"));
export type MicrosandboxId = typeof MicrosandboxId.Type;

export const MicrosandboxStatus = Schema.Literals([
  "created",
  "starting",
  "running",
  "draining",
  "paused",
  "stopped",
  "crashed",
]);
export type MicrosandboxStatus = typeof MicrosandboxStatus.Type;

export const MicrosandboxContextKind = Schema.Literals(["auto", "local", "remote"]);
export type MicrosandboxContextKind = typeof MicrosandboxContextKind.Type;

export const MicrosandboxComputeType = Schema.Literals(["shared", "performance"]);
export type MicrosandboxComputeType = typeof MicrosandboxComputeType.Type;

export const MicrosandboxContextConfig = Schema.Struct({
  kind: MicrosandboxContextKind.pipe(Schema.withDecodingDefault(Effect.succeed("auto" as const))),
  apiUrl: Schema.optionalKey(TrimmedNonEmptyString),
  apiKey: Schema.optionalKey(SettingsSecretValue),
  home: Schema.optionalKey(TrimmedNonEmptyString),
  configPath: Schema.optionalKey(TrimmedNonEmptyString),
  profile: Schema.optionalKey(TrimmedNonEmptyString),
  computeType: Schema.optionalKey(MicrosandboxComputeType),
});
export type MicrosandboxContextConfig = typeof MicrosandboxContextConfig.Type;

export const MicrosandboxVolumeMount = Schema.Struct({
  name: TrimmedNonEmptyString,
  guestPath: TrimmedNonEmptyString,
  readOnly: Schema.optionalKey(Schema.Boolean),
  createIfMissing: Schema.optionalKey(Schema.Boolean),
});
export type MicrosandboxVolumeMount = typeof MicrosandboxVolumeMount.Type;

export const MicrosandboxPublishedPort = Schema.Struct({
  hostPort: Schema.optionalKey(PortSchema),
  guestPort: PortSchema,
  protocol: Schema.optionalKey(Schema.Literals(["tcp", "udp"])),
  hostBind: Schema.optionalKey(TrimmedNonEmptyString),
});
export type MicrosandboxPublishedPort = typeof MicrosandboxPublishedPort.Type;

export const MicrosandboxNetworkPolicy = Schema.Struct({
  mode: Schema.Literals(["disabled", "filtered", "unrestricted"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("filtered" as const)),
  ),
  allowHosts: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  blockPrivateRanges: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  publishPorts: Schema.Array(MicrosandboxPublishedPort).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type MicrosandboxNetworkPolicy = typeof MicrosandboxNetworkPolicy.Type;

export const MicrosandboxSecretEnv = Schema.Struct({
  envVar: TrimmedNonEmptyString,
  allowedHost: TrimmedNonEmptyString,
  sourceEnvVar: Schema.optionalKey(TrimmedNonEmptyString),
  value: Schema.optionalKey(Schema.String),
});
export type MicrosandboxSecretEnv = typeof MicrosandboxSecretEnv.Type;

export const MicrosandboxBootstrapConfig = Schema.Struct({
  installT3: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  autoStartT3: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  guestPort: PortSchema.pipe(Schema.withDecodingDefault(Effect.succeed(3773))),
  guestStateDir: TrimmedNonEmptyString.pipe(
    Schema.withDecodingDefault(Effect.succeed("/var/lib/t3code")),
  ),
  autoPairPeerLink: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  syncToHub: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  hubUrl: Schema.optionalKey(TrimmedString),
  t3Args: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type MicrosandboxBootstrapConfig = typeof MicrosandboxBootstrapConfig.Type;

export const DEFAULT_MICROSANDBOX_BOOTSTRAP_CONFIG: MicrosandboxBootstrapConfig = Schema.decodeSync(
  MicrosandboxBootstrapConfig,
)({});

export const MicrosandboxSpec = Schema.Struct({
  name: TrimmedNonEmptyString,
  image: TrimmedNonEmptyString.pipe(
    Schema.withDecodingDefault(Effect.succeed("microsandbox/node:22")),
  ),
  cpus: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(2))),
  memoryMiB: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(2048))),
  rootDiskMiB: Schema.optionalKey(PositiveInt),
  persistent: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  workdir: TrimmedNonEmptyString.pipe(Schema.withDecodingDefault(Effect.succeed("/workspace"))),
  securityProfile: Schema.Literals(["default", "restricted"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("default" as const)),
  ),
  volumes: Schema.Array(MicrosandboxVolumeMount).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  network: MicrosandboxNetworkPolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed(Schema.decodeSync(MicrosandboxNetworkPolicy)({}))),
  ),
  envs: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  secretEnvs: Schema.Array(MicrosandboxSecretEnv).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  labels: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  t3Bootstrap: MicrosandboxBootstrapConfig.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_MICROSANDBOX_BOOTSTRAP_CONFIG)),
  ),
  context: Schema.optionalKey(MicrosandboxContextConfig),
});
export type MicrosandboxSpec = typeof MicrosandboxSpec.Type;

export const MicrosandboxRecord = Schema.Struct({
  id: MicrosandboxId,
  name: TrimmedNonEmptyString,
  environmentId: Schema.NullOr(TrimmedNonEmptyString),
  driverKind: Schema.Literals(["sdk", "cli", "memory"]),
  status: MicrosandboxStatus,
  image: TrimmedNonEmptyString,
  cpus: PositiveInt,
  memoryMiB: PositiveInt,
  rootDiskMiB: Schema.NullOr(PositiveInt),
  persistent: Schema.Boolean,
  workdir: TrimmedNonEmptyString,
  securityProfile: Schema.Literals(["default", "restricted"]),
  volumes: Schema.Array(MicrosandboxVolumeMount),
  publishedPorts: Schema.Array(MicrosandboxPublishedPort),
  hostEndpoint: Schema.NullOr(Schema.String),
  hubTokenId: Schema.NullOr(Schema.String),
  peerLinked: Schema.Boolean,
  parentSandboxId: Schema.NullOr(MicrosandboxId),
  labels: Schema.Record(Schema.String, Schema.String),
  lastError: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type MicrosandboxRecord = typeof MicrosandboxRecord.Type;

export const MicrosandboxSnapshotRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  sandboxId: MicrosandboxId,
  name: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  labels: Schema.Record(Schema.String, Schema.String),
});
export type MicrosandboxSnapshotRecord = typeof MicrosandboxSnapshotRecord.Type;

export const MicrosandboxMetrics = Schema.Struct({
  sandboxId: MicrosandboxId,
  cpuUsagePercent: Schema.NullOr(Schema.Number),
  memoryUsedBytes: Schema.NullOr(NonNegativeInt),
  memoryLimitBytes: Schema.NullOr(NonNegativeInt),
  diskUsedBytes: Schema.NullOr(NonNegativeInt),
  uptimeSeconds: Schema.NullOr(Schema.Number),
  observedAt: IsoDateTime,
});
export type MicrosandboxMetrics = typeof MicrosandboxMetrics.Type;

export const MicrosandboxExecInput = Schema.Struct({
  id: MicrosandboxId,
  command: TrimmedNonEmptyString,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  cwd: Schema.optionalKey(TrimmedNonEmptyString),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  timeoutMs: Schema.optionalKey(PositiveInt),
});
export type MicrosandboxExecInput = typeof MicrosandboxExecInput.Type;

export const MicrosandboxExecResult = Schema.Struct({
  exitCode: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
  durationMs: NonNegativeInt,
});
export type MicrosandboxExecResult = typeof MicrosandboxExecResult.Type;

export const MicrosandboxIdInput = Schema.Struct({
  id: MicrosandboxId,
});
export type MicrosandboxIdInput = typeof MicrosandboxIdInput.Type;

export const MicrosandboxStopInput = Schema.Struct({
  id: MicrosandboxId,
  timeoutMs: Schema.optionalKey(PositiveInt),
  force: Schema.optionalKey(Schema.Boolean),
});
export type MicrosandboxStopInput = typeof MicrosandboxStopInput.Type;

export const MicrosandboxDestroyInput = Schema.Struct({
  id: MicrosandboxId,
  removeVolumes: Schema.optionalKey(Schema.Boolean),
});
export type MicrosandboxDestroyInput = typeof MicrosandboxDestroyInput.Type;

export const MicrosandboxCheckpointInput = Schema.Struct({
  id: MicrosandboxId,
  name: TrimmedNonEmptyString,
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type MicrosandboxCheckpointInput = typeof MicrosandboxCheckpointInput.Type;

export const MicrosandboxForkInput = Schema.Struct({
  id: MicrosandboxId,
  name: TrimmedNonEmptyString,
  snapshotName: Schema.optionalKey(TrimmedNonEmptyString),
  autoStart: Schema.optionalKey(Schema.Boolean),
});
export type MicrosandboxForkInput = typeof MicrosandboxForkInput.Type;

export const MicrosandboxSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  driver: Schema.Literals(["auto", "sdk", "cli", "memory"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("auto" as const)),
  ),
  defaultImage: TrimmedNonEmptyString.pipe(
    Schema.withDecodingDefault(Effect.succeed("microsandbox/node:22")),
  ),
  defaultCpus: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(2))),
  defaultMemoryMiB: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(2048))),
  defaultPersistent: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  autoPairPeerLinks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  context: MicrosandboxContextConfig.pipe(
    Schema.withDecodingDefault(Effect.succeed(Schema.decodeSync(MicrosandboxContextConfig)({}))),
  ),
});
export type MicrosandboxSettings = typeof MicrosandboxSettings.Type;

export const DEFAULT_MICROSANDBOX_SETTINGS: MicrosandboxSettings = Schema.decodeSync(
  MicrosandboxSettings,
)({});

export class MicrosandboxRpcError extends Schema.TaggedError<MicrosandboxRpcError>()(
  "MicrosandboxRpcError",
  {
    code: TrimmedNonEmptyString,
    message: Schema.String,
  },
) {}
