// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verifies raw Node HTTP + SSE request delegation against CentralHubServerService.
import * as NodeHttp from "node:http";

import {
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CentralHubServerService from "./CentralHubServerService.ts";
import * as HubEventBridge from "./HubEventBridge.ts";

const t0 = DateTime.makeUnsafe("2026-12-21T19:00:00.000Z");
const t1 = DateTime.makeUnsafe("2026-12-21T19:01:00.000Z");

class HubHttpTestError extends Schema.TaggedError<HubHttpTestError>()("HubHttpTestError", {
  cause: Schema.Defect(),
}) {}

const toTestError = (cause: unknown) => new HubHttpTestError({ cause });

const httpGet = (url: string, headers: Record<string, string> = {}) =>
  Effect.tryPromise({
    try: () =>
      new Promise<{ readonly status: number; readonly contentType: string; readonly body: string }>(
        (resolve, reject) => {
          const req = NodeHttp.get(url, { headers }, (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                contentType: res.headers["content-type"] ?? "",
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          });
          req.on("error", reject);
        },
      ),
    catch: toTestError,
  });

const httpReadFirstChunk = (url: string, headers: Record<string, string>) =>
  Effect.tryPromise({
    try: () =>
      new Promise<{
        readonly status: number;
        readonly contentType: string;
        readonly chunk: string;
      }>((resolve, reject) => {
        const req = NodeHttp.get(url, { headers }, (res) => {
          res.once("data", (chunk: Buffer) => {
            const value = chunk.toString("utf8");
            req.destroy();
            res.destroy();
            resolve({
              status: res.statusCode ?? 0,
              contentType: res.headers["content-type"] ?? "",
              chunk: value,
            });
          });
          res.once("error", reject);
        });
        req.on("error", reject);
      }),
    catch: toTestError,
  });

const makeSampleEvents = (): ReadonlyArray<OrchestrationV2StoredEvent> => {
  const threadId = ThreadId.make("thread-hub-1");
  const projectId = ProjectId.make("proj-hub-1");
  const runId = RunId.make("run-hub-1");
  const messageId = MessageId.make("msg-hub-1");
  const itemId = TurnItemId.make("item-hub-1");
  const sessionId = ProviderSessionId.make("psess-hub-1");
  const providerInstanceId = ProviderInstanceId.make("codex");

  const threadPayload = {
    createdBy: "user" as const,
    creationSource: "web" as const,
    id: threadId,
    projectId,
    title: "Hub sync thread",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
    branch: "main",
    worktreePath: "/workspace",
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdAt: t0,
    updatedAt: t1,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };

  return [
    {
      sequence: 1,
      commandId: null,
      event: {
        id: EventId.make("evt-1"),
        threadId,
        occurredAt: t0,
        type: "thread.created",
        payload: threadPayload,
      },
    },
    {
      sequence: 2,
      commandId: null,
      event: {
        id: EventId.make("evt-2"),
        threadId,
        runId,
        occurredAt: t1,
        type: "run.created",
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: messageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: t0,
          startedAt: t1,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    },
    {
      sequence: 3,
      commandId: null,
      event: {
        id: EventId.make("evt-3"),
        threadId,
        runId,
        occurredAt: t1,
        type: "message.updated",
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: messageId,
          threadId,
          runId,
          nodeId: null,
          role: "user",
          text: "Find me the microsandbox architecture notes",
          attachments: [],
          streaming: false,
          createdAt: t0,
          updatedAt: t1,
        },
      },
    },
    {
      sequence: 4,
      commandId: null,
      event: {
        id: EventId.make("evt-4"),
        threadId,
        runId,
        occurredAt: t1,
        type: "turn-item.updated",
        payload: {
          type: "command_execution",
          id: itemId,
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: "Run tests",
          input: "vp test run",
          startedAt: t0,
          completedAt: t1,
          updatedAt: t1,
        },
      },
    },
    {
      sequence: 5,
      commandId: null,
      event: {
        id: EventId.make("evt-5"),
        threadId,
        occurredAt: t1,
        type: "provider-session.attached",
        payload: {
          id: sessionId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: "gpt-5",
          capabilities: CodexProviderCapabilities,
          extensionStatuses: [],
          createdAt: t0,
          updatedAt: t1,
          lastError: null,
        },
      },
    },
  ];
};

it.layer(NodeServices.layer)("CentralHubServerService + HubEventBridge", (it) => {
  it.effect("handles embedded HTTP and SSE routes and rejects unrelated paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-http-" });
      const baseConfig = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
      );
      const config: ServerConfig.ServerConfig["Service"] = {
        ...baseConfig,
        role: "orchestrator",
        enableEmbeddedHub: true,
      };

      const hub = yield* CentralHubServerService.makeCentralHubServerService.pipe(
        Effect.provide(ServerConfig.layer(config)),
        Effect.provideService(
          CentralHubServerService.CentralHubDbPathOverride,
          path.join(baseDir, "userdata", "hub.sqlite"),
        ),
      );

      let fallbackHits = 0;
      const server = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            new Promise<NodeHttp.Server>((resolve, reject) => {
              const srv = NodeHttp.createServer((req, res) => {
                void hub.handleHttpRequest(req, res).then((handled) => {
                  if (!handled) {
                    fallbackHits += 1;
                    res.writeHead(404);
                    res.end("not-hub");
                  }
                });
              });
              srv.once("error", reject);
              srv.listen(0, "127.0.0.1", () => resolve(srv));
            }),
          catch: toTestError,
        }),
        (srv) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                srv.closeAllConnections?.();
                srv.close(() => resolve());
              }),
          ),
      );

      const address = server.address();
      assert(address !== null && typeof address === "object");
      const baseUrl = `http://127.0.0.1:${address.port}`;

      const nonHubRes = yield* httpGet(`${baseUrl}/not-hub`);
      expect(nonHubRes.status).toBe(404);
      expect(fallbackHits).toBe(1);

      const healthRes = yield* httpGet(`${baseUrl}/api/hub/v1/health`);
      expect(healthRes.status).toBe(200);
      expect(JSON.parse(healthRes.body)).toEqual({
        ok: true,
        environments: 0,
        threads: 0,
      });

      const readToken = yield* hub.mintToken({
        label: "reader",
        scopes: ["hub:read"],
      });

      const sseRes = yield* httpReadFirstChunk(`${baseUrl}/api/hub/v1/stream`, {
        authorization: `Bearer ${readToken.token}`,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.contentType).toContain("text/event-stream");
      expect(sseRes.chunk).toContain(": connected");
    }),
  );

  it.effect(
    "buildSyncBatchFromEvents folds orchestration-v2 events and HubEventBridge syncs live",
    () =>
      Effect.gen(function* () {
        const sampleEvents = makeSampleEvents();
        const batch = HubEventBridge.buildSyncBatchFromEvents(sampleEvents, 0);

        expect(batch.baseSequence).toBe(0);
        expect(batch.throughSequence).toBe(5);
        expect(batch.threads).toHaveLength(1);
        expect(batch.threads?.[0]?.status).toBe("running");
        expect(batch.runs).toHaveLength(1);
        expect(batch.messages).toHaveLength(1);
        expect(batch.messages?.[0]?.text).toContain("microsandbox architecture notes");
        expect(batch.turnItems).toHaveLength(1);
        expect(batch.turnItems?.[0]?.summary).toBe("Run tests");
        expect(batch.providerSessions).toHaveLength(1);
        expect(batch.events).toHaveLength(5);

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hub-bridge-" });
        const baseConfig = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(baseDir, baseDir)),
        );
        const config: ServerConfig.ServerConfig["Service"] = {
          ...baseConfig,
          role: "orchestrator",
          enableEmbeddedHub: true,
        };

        const pubsub = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
        const history: Array<OrchestrationV2StoredEvent> = [...sampleEvents];

        const mockEventSink = {
          latestSequence: () => Effect.succeed(history[history.length - 1]?.sequence ?? 0),
          stream: (input?: {
            readonly afterSequence?: number;
            readonly throughSequence?: number;
          }) => {
            const after = input?.afterSequence ?? 0;
            const filtered = history.filter(
              (ev) =>
                ev.sequence > after &&
                (input?.throughSequence === undefined || ev.sequence <= input.throughSequence),
            );
            if (input?.throughSequence !== undefined) {
              return Stream.fromIterable(filtered);
            }
            return Stream.concat(Stream.fromIterable(filtered), Stream.fromPubSub(pubsub));
          },
        } as unknown as EventSink.EventSinkV2Shape;

        const mockProjectionStore = {
          listActiveThreads: () => Effect.succeed([]),
          getThreadRecords: () => Effect.succeed(null),
        } as unknown as ProjectionStore.ProjectionStoreV2Shape;

        const mockEnv = ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed("env-orchestrator-test" as never),
          getDescriptor: Effect.succeed({
            environmentId: "env-orchestrator-test",
            label: "Orchestrator Test",
          } as never),
        });

        const appLayer = HubEventBridge.layer.pipe(
          Layer.provideMerge(CentralHubServerService.layer),
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(
            Layer.succeed(
              CentralHubServerService.CentralHubDbPathOverride,
              path.join(baseDir, "userdata", "hub.sqlite"),
            ),
          ),
          Layer.provide(Layer.succeed(EventSink.EventSinkV2, mockEventSink)),
          Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, mockProjectionStore)),
          Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, mockEnv)),
        );

        yield* Effect.gen(function* () {
          const bridge = yield* HubEventBridge.HubEventBridge;
          const hub = yield* CentralHubServerService.CentralHubServerService;

          expect(bridge.isActive).toBe(true);
          const result = yield* bridge.syncOnce({ includeSnapshot: false });
          assert(result !== null);
          expect(result.lastSyncedSequence).toBe(5);

          const searchResult = yield* hub.search({ query: "microsandbox" });
          expect(searchResult.hits.length).toBeGreaterThanOrEqual(1);
          expect(searchResult.hits[0]?.threadId).toBe("thread-hub-1");

          const detail = yield* hub.getThread("env-orchestrator-test", "thread-hub-1");
          assert(detail !== null);
          expect(detail.messages).toHaveLength(1);
          expect(detail.runs).toHaveLength(1);
          expect(detail.turnItems).toHaveLength(1);
          expect(detail.providerSessions).toHaveLength(1);
        }).pipe(Effect.provide(appLayer));
      }),
  );
});
