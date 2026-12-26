import * as NodeOS from "node:os";

import {
  DEFAULT_CENTRAL_HUB_CONFIG,
  settingsSecretLiteral,
  type HubEnvironmentRecord,
  type HubMessageSyncRecord,
  type HubProjectSyncRecord,
  type HubProviderSessionSyncRecord,
  type HubRunSyncRecord,
  type HubSyncBatchRequest,
  type HubSyncBatchResult,
  type HubThreadEventSyncRecord,
  type HubThreadSyncRecord,
  type HubTurnItemSyncRecord,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
  type T3ServerRole,
  type ThreadId,
} from "@t3tools/contracts";
import { HubSyncClient, type SessionHubError } from "@t3tools/session-hub";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CentralHubServerService from "./CentralHubServerService.ts";

const MAX_SUMMARY_CHARS = 500;
const SYNC_STREAM_CHUNK_SIZE = 50;

const THREAD_SNAPSHOT_EVENT_TYPES = new Set<string>([
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.pinned",
  "thread.auto-settle-set",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.active-reordered",
  "thread.tags-updated",
  "thread.tool-overrides-updated",
  "thread.visited",
  "thread.marked-unread",
  "thread.metadata-updated",
  "thread.pull-request-synced",
  "thread.issue-synced",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "thread.guest-share-updated",
]);

export interface HubEventSyncSnapshot {
  readonly projects?: ReadonlyArray<HubProjectSyncRecord>;
  readonly threads?: ReadonlyArray<HubThreadSyncRecord>;
  readonly providerSessions?: ReadonlyArray<HubProviderSessionSyncRecord>;
  readonly runs?: ReadonlyArray<HubRunSyncRecord>;
  readonly messages?: ReadonlyArray<HubMessageSyncRecord>;
  readonly turnItems?: ReadonlyArray<HubTurnItemSyncRecord>;
}

export interface HubEventBridgeShape {
  readonly isActive: boolean;
  readonly environmentId: string;
  readonly getLastSyncedSequence: Effect.Effect<number>;
  readonly syncOnce: (options?: {
    readonly includeSnapshot?: boolean;
  }) => Effect.Effect<HubSyncBatchResult | null, SessionHubError>;
}

/** Streams committed orchestration-v2 events and snapshots to the embedded or remote session hub. */
export class HubEventBridge extends Context.Service<HubEventBridge, HubEventBridgeShape>()(
  "t3/hub/HubEventBridge",
) {}

const toPlainRecord = (value: unknown): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(JSON.stringify(value));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
};

const truncateSummary = (value: string): string =>
  value.length <= MAX_SUMMARY_CHARS ? value : `${value.slice(0, MAX_SUMMARY_CHARS - 3)}...`;

const summarizeTurnItem = (item: OrchestrationV2TurnItem): string => {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return truncateSummary(item.text);
    case "command_execution":
      return truncateSummary(item.title ?? item.input);
    case "error":
      return truncateSummary(item.failure.message);
    case "proposed_plan":
      return truncateSummary(item.title ?? item.type);
    default:
      return truncateSummary(item.title ?? item.type);
  }
};

const deriveThreadStatus = (thread: OrchestrationV2AppThread, latestRunStatus?: string): string => {
  if (thread.deletedAt !== null) return "deleted";
  if (thread.archivedAt !== null) return "archived";
  return latestRunStatus ?? "idle";
};

const mapThread = (
  thread: OrchestrationV2AppThread,
  statusOverride?: string,
): HubThreadSyncRecord => ({
  threadId: thread.id,
  projectId: thread.projectId,
  title: thread.title,
  status: statusOverride ?? deriveThreadStatus(thread),
  model: thread.modelSelection.model,
  providerInstanceId: thread.providerInstanceId,
  branch: thread.branch,
  parentThreadId: thread.lineage.parentThreadId,
  createdAt: DateTime.formatIso(thread.createdAt),
  updatedAt: DateTime.formatIso(thread.updatedAt),
  deletedAt: thread.deletedAt !== null ? DateTime.formatIso(thread.deletedAt) : null,
  payload: toPlainRecord(thread),
});

const mapRun = (run: OrchestrationV2Run): HubRunSyncRecord => ({
  runId: run.id,
  threadId: run.threadId,
  status: run.status,
  startedAt: run.startedAt !== null ? DateTime.formatIso(run.startedAt) : null,
  completedAt: run.completedAt !== null ? DateTime.formatIso(run.completedAt) : null,
  errorSummary: null,
  payload: toPlainRecord(run),
});

const mapMessage = (
  message: OrchestrationV2ConversationMessage,
  ordinal: number,
): HubMessageSyncRecord => ({
  messageId: message.id,
  threadId: message.threadId,
  role: message.role,
  text: message.text,
  ordinal,
  createdAt: DateTime.formatIso(message.createdAt),
  payload: toPlainRecord(message),
});

const mapTurnItem = (item: OrchestrationV2TurnItem): HubTurnItemSyncRecord => ({
  itemId: item.id,
  threadId: item.threadId,
  runId: item.runId,
  kind: item.type,
  status: item.status,
  summary: summarizeTurnItem(item),
  ordinal: item.ordinal,
  updatedAt: DateTime.formatIso(item.updatedAt),
  payload: toPlainRecord(item),
});

const mapProviderSession = (
  threadId: ThreadId,
  session: OrchestrationV2ProviderSession,
): HubProviderSessionSyncRecord => ({
  sessionId: session.id,
  threadId,
  providerInstanceId: session.providerInstanceId,
  driver: session.driver,
  nativeSessionId: null,
  status: session.status,
  updatedAt: DateTime.formatIso(session.updatedAt),
  payload: toPlainRecord(session),
});

/** Purely folds committed orchestration-v2 events and optional snapshot rows into a hub sync batch. */
export const buildSyncBatchFromEvents = (
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
  baseSequence: number,
  snapshot?: HubEventSyncSnapshot,
): HubSyncBatchRequest => {
  const projects = [...(snapshot?.projects ?? [])];
  const threadsById = new Map<string, HubThreadSyncRecord>();
  const sessionsById = new Map<string, HubProviderSessionSyncRecord>();
  const runsById = new Map<string, HubRunSyncRecord>();
  const messagesById = new Map<string, HubMessageSyncRecord>();
  const turnItemsById = new Map<string, HubTurnItemSyncRecord>();
  const nextMessageOrdinalByThread = new Map<string, number>();
  const syncEvents: Array<HubThreadEventSyncRecord> = [];

  for (const thread of snapshot?.threads ?? []) {
    threadsById.set(thread.threadId, thread);
  }
  for (const session of snapshot?.providerSessions ?? []) {
    sessionsById.set(session.sessionId, session);
  }
  for (const run of snapshot?.runs ?? []) {
    runsById.set(run.runId, run);
  }
  for (const message of snapshot?.messages ?? []) {
    messagesById.set(message.messageId, message);
    const current = nextMessageOrdinalByThread.get(message.threadId) ?? 0;
    nextMessageOrdinalByThread.set(message.threadId, Math.max(current, message.ordinal + 1));
  }
  for (const item of snapshot?.turnItems ?? []) {
    turnItemsById.set(item.itemId, item);
  }

  let throughSequence = baseSequence;
  const latestRunStatusByThread = new Map<string, string>();

  for (const stored of events) {
    throughSequence = Math.max(throughSequence, stored.sequence);
    const event = stored.event;
    const occurredAtIso = DateTime.formatIso(event.occurredAt);
    syncEvents.push({
      sequence: stored.sequence,
      eventId: event.id,
      threadId: event.threadId,
      eventType: event.type,
      occurredAt: occurredAtIso,
      payload: toPlainRecord(event.payload),
    });

    if (THREAD_SNAPSHOT_EVENT_TYPES.has(event.type)) {
      const payload = event.payload as OrchestrationV2AppThread;
      const mapped = mapThread(payload, latestRunStatusByThread.get(payload.id));
      threadsById.set(
        mapped.threadId,
        event.type === "thread.deleted" && mapped.deletedAt === null
          ? { ...mapped, status: "deleted", deletedAt: occurredAtIso }
          : mapped,
      );
      continue;
    }

    switch (event.type) {
      case "run.created":
      case "run.updated": {
        const mapped = mapRun(event.payload);
        runsById.set(mapped.runId, mapped);
        latestRunStatusByThread.set(mapped.threadId, mapped.status);
        const existingThread = threadsById.get(mapped.threadId);
        if (existingThread !== undefined && existingThread.deletedAt === null) {
          threadsById.set(mapped.threadId, { ...existingThread, status: mapped.status });
        }
        break;
      }
      case "message.updated": {
        const existing = messagesById.get(event.payload.id);
        let ordinal = existing?.ordinal;
        if (ordinal === undefined) {
          ordinal = nextMessageOrdinalByThread.get(event.payload.threadId) ?? 0;
          nextMessageOrdinalByThread.set(event.payload.threadId, ordinal + 1);
        }
        messagesById.set(event.payload.id, mapMessage(event.payload, ordinal));
        break;
      }
      case "turn-item.updated": {
        const mapped = mapTurnItem(event.payload);
        turnItemsById.set(mapped.itemId, mapped);
        break;
      }
      case "provider-session.attached":
      case "provider-session.updated": {
        const mapped = mapProviderSession(event.threadId, event.payload);
        sessionsById.set(mapped.sessionId, mapped);
        break;
      }
      default:
        break;
    }
  }

  return {
    baseSequence,
    throughSequence,
    ...(projects.length > 0 ? { projects } : {}),
    ...(threadsById.size > 0 ? { threads: [...threadsById.values()] } : {}),
    ...(sessionsById.size > 0 ? { providerSessions: [...sessionsById.values()] } : {}),
    ...(runsById.size > 0 ? { runs: [...runsById.values()] } : {}),
    ...(messagesById.size > 0 ? { messages: [...messagesById.values()] } : {}),
    ...(turnItemsById.size > 0 ? { turnItems: [...turnItemsById.values()] } : {}),
    ...(syncEvents.length > 0 ? { events: syncEvents } : {}),
  };
};

export interface HubSyncTarget {
  readonly register: () => Effect.Effect<HubEnvironmentRecord, SessionHubError>;
  readonly heartbeat: (
    status: "online" | "offline",
  ) => Effect.Effect<HubEnvironmentRecord | null, SessionHubError>;
  readonly syncBatch: (
    batch: HubSyncBatchRequest,
  ) => Effect.Effect<HubSyncBatchResult, SessionHubError>;
}

export interface RunHubSyncOnceOptions {
  readonly environmentId: string;
  readonly target: HubSyncTarget;
  readonly eventSink: EventSink.EventSinkV2Shape;
  readonly projectionStore: ProjectionStore.ProjectionStoreV2Shape;
  readonly projectStore?: ProjectStore.ProjectStoreV2["Service"] | undefined;
  readonly baseSequence: number;
  readonly includeSnapshot?: boolean;
}

const collectProjectionSnapshot = Effect.fn("hub.collectProjectionSnapshot")(function* (
  projectionStore: ProjectionStore.ProjectionStoreV2Shape,
  projectStore: ProjectStore.ProjectStoreV2["Service"] | undefined,
  threadIds?: ReadonlyArray<ThreadId>,
): Effect.fn.Return<HubEventSyncSnapshot> {
  const projects: Array<HubProjectSyncRecord> = [];
  if (projectStore !== undefined) {
    const rows = yield* projectStore
      .list({ includeDeleted: false })
      .pipe(Effect.orElseSucceed(() => []));
    for (const row of rows) {
      projects.push({
        projectId: row.projectId,
        title: row.title,
        workspaceRoot: row.workspaceRoot,
        repositoryKey: null,
        updatedAt: row.updatedAt,
      });
    }
  }

  const targetIds =
    threadIds !== undefined
      ? [...new Set(threadIds)]
      : (yield* projectionStore.listActiveThreads().pipe(Effect.orElseSucceed(() => []))).map(
          (entry) => entry.id,
        );

  const threads: Array<HubThreadSyncRecord> = [];
  const providerSessions: Array<HubProviderSessionSyncRecord> = [];
  const runs: Array<HubRunSyncRecord> = [];
  const messages: Array<HubMessageSyncRecord> = [];
  const turnItems: Array<HubTurnItemSyncRecord> = [];

  for (const threadId of targetIds) {
    const records = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "messages", "turnItems", "providerSessions"])
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) continue;

    const latestRun =
      records.runs.length > 0
        ? [...records.runs].sort((a, b) => a.ordinal - b.ordinal)[records.runs.length - 1]
        : undefined;
    threads.push(mapThread(records.thread, latestRun?.status));
    for (const session of records.providerSessions) {
      providerSessions.push(mapProviderSession(threadId, session));
    }
    for (const run of records.runs) {
      runs.push(mapRun(run));
    }
    const sortedMessages = [...records.messages].sort((a, b) => {
      const timeDiff = DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt);
      return timeDiff !== 0 ? timeDiff : a.id.localeCompare(b.id);
    });
    for (let index = 0; index < sortedMessages.length; index += 1) {
      const message = sortedMessages[index];
      if (message !== undefined) {
        messages.push(mapMessage(message, index));
      }
    }
    for (const item of records.turnItems) {
      turnItems.push(mapTurnItem(item));
    }
  }

  return {
    ...(projects.length > 0 ? { projects } : {}),
    ...(threads.length > 0 ? { threads } : {}),
    ...(providerSessions.length > 0 ? { providerSessions } : {}),
    ...(runs.length > 0 ? { runs } : {}),
    ...(messages.length > 0 ? { messages } : {}),
    ...(turnItems.length > 0 ? { turnItems } : {}),
  };
});

/** Runs a single deterministic sync pass from EventSink + ProjectionStore into a hub target. */
export const runHubSyncOnce = Effect.fn("hub.runHubSyncOnce")(function* (
  options: RunHubSyncOnceOptions,
): Effect.fn.Return<HubSyncBatchResult | null, SessionHubError> {
  const latestSequence = yield* options.eventSink
    .latestSequence()
    .pipe(Effect.orElseSucceed(() => options.baseSequence));

  const events: ReadonlyArray<OrchestrationV2StoredEvent> =
    latestSequence > options.baseSequence
      ? yield* options.eventSink
          .stream({
            afterSequence: options.baseSequence,
            throughSequence: latestSequence,
          })
          .pipe(
            Stream.runCollect,
            Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2StoredEvent>),
          )
      : [];

  const shouldIncludeSnapshot = options.includeSnapshot === true || options.baseSequence === 0;
  if (!shouldIncludeSnapshot && events.length === 0) {
    return null;
  }

  const touchedThreadIds = shouldIncludeSnapshot
    ? undefined
    : events.map((stored) => stored.event.threadId);
  const snapshot = yield* collectProjectionSnapshot(
    options.projectionStore,
    options.projectStore,
    touchedThreadIds,
  );
  const batch = buildSyncBatchFromEvents(events, options.baseSequence, snapshot);
  const hasPayload =
    (batch.projects?.length ?? 0) > 0 ||
    (batch.threads?.length ?? 0) > 0 ||
    (batch.providerSessions?.length ?? 0) > 0 ||
    (batch.runs?.length ?? 0) > 0 ||
    (batch.messages?.length ?? 0) > 0 ||
    (batch.turnItems?.length ?? 0) > 0 ||
    (batch.events?.length ?? 0) > 0;
  if (!hasPayload && batch.throughSequence <= batch.baseSequence) {
    return null;
  }

  return yield* options.target.syncBatch(batch);
});

const makeEmbeddedTarget = (
  hub: CentralHubServerService.CentralHubServerServiceShape,
  input: {
    readonly environmentId: string;
    readonly label: string;
    readonly role: T3ServerRole;
    readonly sandboxId: string | null;
    readonly sandboxName: string | null;
  },
): HubSyncTarget => {
  const store = hub.store!;
  return {
    register: () =>
      Effect.sync(() =>
        store.registerEnvironment({
          environmentId: input.environmentId,
          label: input.label,
          role: input.role,
          sandboxId: input.sandboxId,
          sandboxName: input.sandboxName,
          hostname: NodeOS.hostname(),
        }),
      ),
    heartbeat: (status) => hub.reportEnvironmentStatus(input.environmentId, status),
    syncBatch: (batch) => Effect.sync(() => store.ingestSyncBatch(input.environmentId, batch)),
  };
};

const makeRemoteTarget = (client: HubSyncClient): HubSyncTarget => ({
  register: () =>
    Effect.tryPromise({
      try: () => client.register(),
      catch: (cause) => cause as SessionHubError,
    }),
  heartbeat: (status) =>
    Effect.tryPromise({
      try: () => client.heartbeat(status),
      catch: (cause) => cause as SessionHubError,
    }).pipe(Effect.orElseSucceed(() => null)),
  syncBatch: (batch) =>
    Effect.tryPromise({
      try: () => client.syncBatch(batch),
      catch: (cause) => cause as SessionHubError,
    }),
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const hub = yield* CentralHubServerService.CentralHubServerService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const eventSink = yield* EventSink.EventSinkV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const projectStore = Option.getOrUndefined(projectStoreOpt);
  const settingsServiceOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const settings = Option.isSome(settingsServiceOpt)
    ? yield* settingsServiceOpt.value.getSettings.pipe(
        Effect.map((value) => value.centralHub),
        Effect.orElseSucceed(() => DEFAULT_CENTRAL_HUB_CONFIG),
      )
    : DEFAULT_CENTRAL_HUB_CONFIG;
  const fetchOverride = yield* CentralHubServerService.CentralHubFetchOverride;

  const descriptor = yield* serverEnvironment.getDescriptor;
  const environmentId = config.sandboxId ?? descriptor.environmentId;
  const label = config.sandboxName ?? descriptor.label;
  const role: T3ServerRole = config.role ?? "standalone";

  const hasRemoteUrl =
    (config.hubUrl !== undefined && config.hubUrl.trim().length > 0) ||
    settings.hubUrl.trim().length > 0;
  const remoteToken = config.hubToken?.trim() || settingsSecretLiteral(settings.hubToken).trim();
  const shouldSync =
    hub.isEmbedded || settings.syncEnabled || (hasRemoteUrl && remoteToken.length > 0);

  let target: HubSyncTarget | null = null;
  let lastSyncedSequence = 0;

  if (shouldSync && hub.isEmbedded && hub.store !== null) {
    target = makeEmbeddedTarget(hub, {
      environmentId,
      label,
      role,
      sandboxId: config.sandboxId ?? null,
      sandboxName: config.sandboxName ?? null,
    });
  } else if (shouldSync && hasRemoteUrl) {
    const hubUrl = (config.hubUrl?.trim() || settings.hubUrl.trim()).replace(/\/+$/u, "");
    const client = new HubSyncClient({
      hubUrl,
      token: remoteToken,
      environmentId,
      label,
      role,
      sandboxId: config.sandboxId ?? null,
      sandboxName: config.sandboxName ?? null,
      hostname: NodeOS.hostname(),
      ...(fetchOverride !== undefined ? { fetchImpl: fetchOverride } : {}),
    });
    target = makeRemoteTarget(client);
  }

  const syncOnce = (options?: {
    readonly includeSnapshot?: boolean;
  }): Effect.Effect<HubSyncBatchResult | null, SessionHubError> => {
    if (target === null) {
      return Effect.succeed(null);
    }
    return runHubSyncOnce({
      environmentId,
      target,
      eventSink,
      projectionStore,
      projectStore,
      baseSequence: lastSyncedSequence,
      ...(options?.includeSnapshot !== undefined
        ? { includeSnapshot: options.includeSnapshot }
        : {}),
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (result !== null) {
            lastSyncedSequence = Math.max(lastSyncedSequence, result.lastSyncedSequence);
          }
        }),
      ),
    );
  };

  if (target !== null) {
    const activeTarget = target;
    const registered = yield* activeTarget.register().pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Failed to register environment with central hub.", { error }),
      ),
      Effect.orElseSucceed(() => null),
    );
    if (registered !== null) {
      lastSyncedSequence = registered.lastSyncedSequence;
    }

    yield* syncOnce({ includeSnapshot: true }).pipe(
      Effect.catch((error) => Effect.logWarning("Initial central hub sync failed.", { error })),
      Effect.forkScoped,
    );

    yield* eventSink.stream({ afterSequence: lastSyncedSequence }).pipe(
      Stream.groupedWithin(SYNC_STREAM_CHUNK_SIZE, Duration.millis(250)),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const events = [...chunk];
          if (events.length === 0) return;
          const batch = buildSyncBatchFromEvents(events, lastSyncedSequence);
          const result = yield* activeTarget.syncBatch(batch);
          lastSyncedSequence = Math.max(lastSyncedSequence, result.lastSyncedSequence);
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to sync orchestration event batch to central hub.", {
              error,
            }),
          ),
        ),
      ),
      Effect.catch((error) => Effect.logWarning("Central hub event stream stopped.", { error })),
      Effect.forkScoped,
    );

    const heartbeatSec = Math.max(5, settings.heartbeatIntervalSec);
    yield* activeTarget
      .heartbeat("online")
      .pipe(
        Effect.ignore,
        Effect.repeat(Schedule.spaced(Duration.seconds(heartbeatSec))),
        Effect.forkScoped,
      );

    yield* Effect.addFinalizer(() => activeTarget.heartbeat("offline").pipe(Effect.ignore));
  }

  return HubEventBridge.of({
    isActive: target !== null,
    environmentId,
    getLastSyncedSequence: Effect.sync(() => lastSyncedSequence),
    syncOnce,
  });
});

/** Layer starting the background orchestration-v2 to central hub sync bridge. */
export const layer: Layer.Layer<
  HubEventBridge,
  never,
  | ServerConfig.ServerConfig
  | CentralHubServerService.CentralHubServerService
  | ServerEnvironment.ServerEnvironment
  | EventSink.EventSinkV2
  | ProjectionStore.ProjectionStoreV2
> = Layer.effect(HubEventBridge, make);
