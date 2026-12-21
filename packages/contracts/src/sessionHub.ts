import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { SettingsSecretValue } from "./settingsSecretValue.ts";

export const T3ServerRole = Schema.Literals(["standalone", "orchestrator", "sandbox"]);
export type T3ServerRole = typeof T3ServerRole.Type;

export const CentralHubMode = Schema.Literals(["disabled", "embedded", "remote"]);
export type CentralHubMode = typeof CentralHubMode.Type;

export const HubTokenScope = Schema.Literals(["sync:write", "hub:read", "hub:admin"]);
export type HubTokenScope = typeof HubTokenScope.Type;

export const HubEnvironmentStatus = Schema.Literals(["online", "paused", "stopped", "offline"]);
export type HubEnvironmentStatus = typeof HubEnvironmentStatus.Type;

export const CentralHubConfig = Schema.Struct({
  mode: CentralHubMode.pipe(Schema.withDecodingDefault(Effect.succeed("disabled" as const))),
  hubUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  hubToken: Schema.optionalKey(SettingsSecretValue),
  syncEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  heartbeatIntervalSec: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(15))),
});
export type CentralHubConfig = typeof CentralHubConfig.Type;

export const DEFAULT_CENTRAL_HUB_CONFIG: CentralHubConfig = Schema.decodeSync(CentralHubConfig)({});

export const HubEnvironmentRecord = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  role: T3ServerRole,
  sandboxId: Schema.NullOr(TrimmedNonEmptyString),
  sandboxName: Schema.NullOr(TrimmedNonEmptyString),
  hostname: Schema.NullOr(Schema.String),
  endpointUrl: Schema.NullOr(Schema.String),
  status: HubEnvironmentStatus,
  lastSyncedSequence: NonNegativeInt,
  lastSeenAt: IsoDateTime,
  registeredAt: IsoDateTime,
  metadata: Schema.Record(Schema.String, Schema.Unknown),
});
export type HubEnvironmentRecord = typeof HubEnvironmentRecord.Type;

export const HubTokenRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  role: T3ServerRole,
  boundEnvironmentId: Schema.NullOr(TrimmedNonEmptyString),
  scopes: Schema.Array(HubTokenScope),
  revokedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
});
export type HubTokenRecord = typeof HubTokenRecord.Type;

export const HubMintTokenInput = Schema.Struct({
  label: TrimmedNonEmptyString,
  role: Schema.optionalKey(T3ServerRole),
  boundEnvironmentId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  scopes: Schema.Array(HubTokenScope),
});
export type HubMintTokenInput = typeof HubMintTokenInput.Type;

export const HubMintTokenResult = Schema.Struct({
  token: Schema.String,
  record: HubTokenRecord,
});
export type HubMintTokenResult = typeof HubMintTokenResult.Type;

export const HubRevokeTokenInput = Schema.Struct({
  tokenId: TrimmedNonEmptyString,
});
export type HubRevokeTokenInput = typeof HubRevokeTokenInput.Type;

export const HubProjectSyncRecord = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  title: Schema.String,
  workspaceRoot: Schema.String,
  repositoryKey: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type HubProjectSyncRecord = typeof HubProjectSyncRecord.Type;

export const HubThreadSyncRecord = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  projectId: Schema.NullOr(TrimmedNonEmptyString),
  title: Schema.String,
  status: Schema.String,
  model: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  parentThreadId: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
  payload: Schema.Record(Schema.String, Schema.Unknown),
});
export type HubThreadSyncRecord = typeof HubThreadSyncRecord.Type;

export const HubProviderSessionSyncRecord = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  providerInstanceId: TrimmedNonEmptyString,
  driver: Schema.String,
  nativeSessionId: Schema.NullOr(Schema.String),
  status: Schema.String,
  updatedAt: IsoDateTime,
  payload: Schema.Record(Schema.String, Schema.Unknown),
});
export type HubProviderSessionSyncRecord = typeof HubProviderSessionSyncRecord.Type;

export const HubRunSyncRecord = Schema.Struct({
  runId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  status: Schema.String,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  errorSummary: Schema.NullOr(Schema.String),
  payload: Schema.Record(Schema.String, Schema.Unknown),
});
export type HubRunSyncRecord = typeof HubRunSyncRecord.Type;

export const HubMessageSyncRecord = Schema.Struct({
  messageId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  role: Schema.String,
  text: Schema.String,
  ordinal: NonNegativeInt,
  createdAt: IsoDateTime,
  payload: Schema.Record(Schema.String, Schema.Unknown),
});
export type HubMessageSyncRecord = typeof HubMessageSyncRecord.Type;

export const HubTurnItemSyncRecord = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  runId: Schema.NullOr(TrimmedNonEmptyString),
  kind: Schema.String,
  status: Schema.String,
  summary: Schema.String,
  ordinal: NonNegativeInt,
  updatedAt: IsoDateTime,
  payload: Schema.Record(Schema.String, Schema.Unknown),
});
export type HubTurnItemSyncRecord = typeof HubTurnItemSyncRecord.Type;

export const HubThreadEventSyncRecord = Schema.Struct({
  sequence: NonNegativeInt,
  eventId: TrimmedNonEmptyString,
  threadId: Schema.NullOr(TrimmedNonEmptyString),
  eventType: TrimmedNonEmptyString,
  occurredAt: IsoDateTime,
  payload: Schema.Record(Schema.String, Schema.Unknown),
});
export type HubThreadEventSyncRecord = typeof HubThreadEventSyncRecord.Type;

export const HubRegisterEnvironmentInput = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  role: T3ServerRole,
  sandboxId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  sandboxName: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  hostname: Schema.optionalKey(Schema.NullOr(Schema.String)),
  endpointUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type HubRegisterEnvironmentInput = typeof HubRegisterEnvironmentInput.Type;

export const HubHeartbeatInput = Schema.Struct({
  status: Schema.optionalKey(HubEnvironmentStatus),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type HubHeartbeatInput = typeof HubHeartbeatInput.Type;

export const HubSyncBatchRequest = Schema.Struct({
  baseSequence: NonNegativeInt,
  throughSequence: NonNegativeInt,
  projects: Schema.optionalKey(Schema.Array(HubProjectSyncRecord)),
  threads: Schema.optionalKey(Schema.Array(HubThreadSyncRecord)),
  providerSessions: Schema.optionalKey(Schema.Array(HubProviderSessionSyncRecord)),
  runs: Schema.optionalKey(Schema.Array(HubRunSyncRecord)),
  messages: Schema.optionalKey(Schema.Array(HubMessageSyncRecord)),
  turnItems: Schema.optionalKey(Schema.Array(HubTurnItemSyncRecord)),
  events: Schema.optionalKey(Schema.Array(HubThreadEventSyncRecord)),
});
export type HubSyncBatchRequest = typeof HubSyncBatchRequest.Type;

export const HubSyncBatchResult = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  acceptedCount: NonNegativeInt,
  lastSyncedSequence: NonNegativeInt,
});
export type HubSyncBatchResult = typeof HubSyncBatchResult.Type;

export const HubThreadSummary = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  environmentLabel: Schema.String,
  environmentStatus: HubEnvironmentStatus,
  sandboxId: Schema.NullOr(TrimmedNonEmptyString),
  sandboxName: Schema.NullOr(TrimmedNonEmptyString),
  threadId: TrimmedNonEmptyString,
  projectId: Schema.NullOr(TrimmedNonEmptyString),
  title: Schema.String,
  status: Schema.String,
  model: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  parentThreadId: Schema.NullOr(TrimmedNonEmptyString),
  messageCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type HubThreadSummary = typeof HubThreadSummary.Type;

export const HubThreadDetail = Schema.Struct({
  environment: HubEnvironmentRecord,
  thread: HubThreadSummary,
  providerSessions: Schema.Array(HubProviderSessionSyncRecord),
  runs: Schema.Array(HubRunSyncRecord),
  messages: Schema.Array(HubMessageSyncRecord),
  turnItems: Schema.Array(HubTurnItemSyncRecord),
  events: Schema.Array(HubThreadEventSyncRecord),
});
export type HubThreadDetail = typeof HubThreadDetail.Type;

export const HubListThreadsInput = Schema.Struct({
  environmentId: Schema.optionalKey(TrimmedNonEmptyString),
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
  status: Schema.optionalKey(TrimmedNonEmptyString),
  includeDeleted: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
  offset: Schema.optionalKey(NonNegativeInt),
});
export type HubListThreadsInput = typeof HubListThreadsInput.Type;

export const HubListThreadsResult = Schema.Struct({
  threads: Schema.Array(HubThreadSummary),
  total: NonNegativeInt,
});
export type HubListThreadsResult = typeof HubListThreadsResult.Type;

export const HubGetThreadInput = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
});
export type HubGetThreadInput = typeof HubGetThreadInput.Type;

export const HubSearchQuery = Schema.Struct({
  query: TrimmedNonEmptyString,
  environmentId: Schema.optionalKey(TrimmedNonEmptyString),
  limit: Schema.optionalKey(PositiveInt),
});
export type HubSearchQuery = typeof HubSearchQuery.Type;

export const HubSearchHit = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  environmentLabel: Schema.String,
  environmentStatus: HubEnvironmentStatus,
  threadId: TrimmedNonEmptyString,
  threadTitle: Schema.String,
  messageId: Schema.NullOr(TrimmedNonEmptyString),
  snippet: Schema.String,
  rank: Schema.Number,
  updatedAt: IsoDateTime,
});
export type HubSearchHit = typeof HubSearchHit.Type;

export const HubSearchResult = Schema.Struct({
  hits: Schema.Array(HubSearchHit),
});
export type HubSearchResult = typeof HubSearchResult.Type;

export const HubStreamEvent = Schema.Union([
  Schema.TaggedStruct("EnvironmentUpdated", {
    environment: HubEnvironmentRecord,
    emittedAt: IsoDateTime,
  }),
  Schema.TaggedStruct("SyncBatchIngested", {
    environmentId: TrimmedNonEmptyString,
    lastSyncedSequence: NonNegativeInt,
    acceptedCount: NonNegativeInt,
    threadIds: Schema.Array(TrimmedNonEmptyString),
    emittedAt: IsoDateTime,
  }),
]);
export type HubStreamEvent = typeof HubStreamEvent.Type;

export const HubExportBundle = Schema.Struct({
  exportedAt: IsoDateTime,
  environment: HubEnvironmentRecord,
  projects: Schema.Array(HubProjectSyncRecord),
  threads: Schema.Array(HubThreadSyncRecord),
  providerSessions: Schema.Array(HubProviderSessionSyncRecord),
  runs: Schema.Array(HubRunSyncRecord),
  messages: Schema.Array(HubMessageSyncRecord),
  turnItems: Schema.Array(HubTurnItemSyncRecord),
  events: Schema.Array(HubThreadEventSyncRecord),
});
export type HubExportBundle = typeof HubExportBundle.Type;

export const HubStatusResult = Schema.Struct({
  enabled: Schema.Boolean,
  mode: CentralHubMode,
  hubUrl: Schema.NullOr(Schema.String),
  role: T3ServerRole,
  environmentCount: NonNegativeInt,
  onlineCount: NonNegativeInt,
  threadCount: NonNegativeInt,
});
export type HubStatusResult = typeof HubStatusResult.Type;

export class HubRpcError extends Schema.TaggedError<HubRpcError>()("HubRpcError", {
  code: TrimmedNonEmptyString,
  message: Schema.String,
}) {}
