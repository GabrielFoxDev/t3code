// oxlint-disable effecttsgo/node-builtin-import -- Store tests manage real temporary SQLite files and SHA-256 verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import type { HubStreamEvent, HubSyncBatchRequest } from "@t3tools/contracts";

import {
  BadRequest,
  Forbidden,
  NotFound,
  SessionHubStore,
  StoreError,
  Unauthorized,
  buildSafeFtsQuery,
  toRpcError,
} from "./index.ts";

const tempDirs: Array<string> = [];

function createTempDbPath(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-session-hub-store-"));
  tempDirs.push(dir);
  return NodePath.join(dir, "hub.sqlite");
}

function makeFixedClock(startIso = "2026-12-21T12:00:00.000Z") {
  let step = 0;
  const baseMs = Date.parse(startIso);
  return () => {
    // oxlint-disable-next-line effecttsgo/global-date -- Deterministic clock helper formats fixed ISO timestamps.
    const value = new Date(baseMs + step * 1000).toISOString();
    step += 1;
    return value;
  };
}

function sampleBatchA(): HubSyncBatchRequest {
  return {
    baseSequence: 0,
    throughSequence: 10,
    projects: [
      {
        projectId: "proj-1",
        title: "T3 Code",
        workspaceRoot: "/workspace/t3code",
        repositoryKey: "t3tools/t3code",
        updatedAt: "2026-12-21T12:00:00.000Z",
      },
    ],
    threads: [
      {
        threadId: "thread-1",
        projectId: "proj-1",
        title: "Fix SQLite checkpoint deadlock",
        status: "running",
        model: "claude-sonnet-4",
        providerInstanceId: "prov-1",
        branch: "fix/wal-checkpoint",
        parentThreadId: null,
        createdAt: "2026-12-21T12:00:00.000Z",
        updatedAt: "2026-12-21T12:05:00.000Z",
        deletedAt: null,
        payload: { kind: "coding" },
      },
    ],
    providerSessions: [
      {
        sessionId: "sess-1",
        threadId: "thread-1",
        providerInstanceId: "prov-1",
        driver: "claude-code",
        nativeSessionId: "native-123",
        status: "active",
        updatedAt: "2026-12-21T12:04:00.000Z",
        payload: { version: 2 },
      },
    ],
    runs: [
      {
        runId: "run-1",
        threadId: "thread-1",
        status: "completed",
        startedAt: "2026-12-21T12:01:00.000Z",
        completedAt: "2026-12-21T12:04:00.000Z",
        errorSummary: null,
        payload: {},
      },
    ],
    messages: [
      {
        messageId: "msg-1",
        threadId: "thread-1",
        role: "user",
        text: "Investigate error: ENOENT (line 42)* with 100%_coverage on C++ bindings",
        ordinal: 0,
        createdAt: "2026-12-21T12:01:00.000Z",
        payload: {},
      },
      {
        messageId: "msg-2",
        threadId: "thread-1",
        role: "assistant",
        text: "Found a WAL checkpoint starvation issue caused by an open read cursor.",
        ordinal: 1,
        createdAt: "2026-12-21T12:02:00.000Z",
        payload: {},
      },
    ],
    turnItems: [
      {
        itemId: "item-1",
        threadId: "thread-1",
        runId: "run-1",
        kind: "command",
        status: "completed",
        summary: "Ran sqlite integrity check",
        ordinal: 0,
        updatedAt: "2026-12-21T12:03:00.000Z",
        payload: {},
      },
    ],
    events: [
      {
        sequence: 1,
        eventId: "evt-1",
        threadId: "thread-1",
        eventType: "thread.created",
        occurredAt: "2026-12-21T12:00:00.000Z",
        payload: {},
      },
      {
        sequence: 2,
        eventId: "evt-2",
        threadId: "thread-1",
        eventType: "message.appended",
        occurredAt: "2026-12-21T12:01:00.000Z",
        payload: {},
      },
    ],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SessionHubStore", () => {
  it("persists environments, synced records, tokens, and FTS5 state across close and reopen", () => {
    const dbPath = createTempDbPath();
    const store1 = new SessionHubStore(dbPath, { now: makeFixedClock() });
    const minted = store1.mintToken({
      label: "sandbox-a-token",
      role: "sandbox",
      boundEnvironmentId: "env-a",
      scopes: ["sync:write"],
    });
    expect(minted.token.startsWith("t3hub_")).toBe(true);

    store1.registerEnvironment({
      environmentId: "env-a",
      label: "Sandbox A",
      role: "sandbox",
      sandboxId: "sb-a",
      sandboxName: "alpha",
      hostname: "sb-a.local",
      endpointUrl: "https://sb-a.local",
      metadata: { region: "us-east" },
    });
    const result = store1.ingestSyncBatch("env-a", sampleBatchA());
    expect(result).toEqual({
      environmentId: "env-a",
      acceptedCount: 9,
      lastSyncedSequence: 10,
    });
    store1.heartbeat("env-a", { status: "offline" });
    store1.close();

    const store2 = new SessionHubStore(dbPath, { now: makeFixedClock() });
    try {
      const verified = store2.verifyToken(minted.token);
      expect(verified?.id).toBe(minted.record.id);
      expect(verified?.boundEnvironmentId).toBe("env-a");

      const env = store2.getEnvironment("env-a");
      expect(env?.status).toBe("offline");
      expect(env?.lastSyncedSequence).toBe(10);
      expect(env?.metadata).toEqual({ region: "us-east" });

      const detail = store2.getThreadDetail("env-a", "thread-1");
      expect(detail?.thread.messageCount).toBe(2);
      expect(detail?.providerSessions).toHaveLength(1);
      expect(detail?.runs).toHaveLength(1);
      expect(detail?.messages).toHaveLength(2);
      expect(detail?.turnItems).toHaveLength(1);
      expect(detail?.events).toHaveLength(2);

      const hits = store2.searchThreadsAndMessages({ query: "starvation" });
      expect(hits.hits).toHaveLength(1);
      expect(hits.hits[0]?.environmentId).toBe("env-a");
      expect(hits.hits[0]?.environmentStatus).toBe("offline");
      expect(hits.hits[0]?.messageId).toBe("msg-2");

      const bundle = store2.exportEnvironmentBundle("env-a");
      expect(bundle.projects).toHaveLength(1);
      expect(bundle.threads).toHaveLength(1);
      expect(bundle.messages).toHaveLength(2);
      expect(bundle.events).toHaveLength(2);
    } finally {
      store2.close();
    }
  });

  it("hashes tokens with SHA-256 only and supports revocation", () => {
    const store = new SessionHubStore(":memory:", { now: makeFixedClock() });
    try {
      const minted = store.mintToken({
        label: "admin",
        role: "standalone",
        boundEnvironmentId: null,
        scopes: ["hub:admin", "hub:read"],
      });
      const expectedHash = NodeCrypto.createHash("sha256")
        .update(minted.token, "utf8")
        .digest("hex");

      const listed = store.listTokens();
      expect(listed).toHaveLength(1);
      expect("token_hash" in (listed[0] as unknown as Record<string, unknown>)).toBe(false);
      expect(JSON.stringify(listed)).not.toContain(minted.token);
      expect(JSON.stringify(listed)).not.toContain(expectedHash);

      expect(store.verifyToken("")).toBeNull();
      expect(store.verifyToken("t3hub_wrong")).toBeNull();
      expect(store.verifyToken(minted.token)?.id).toBe(minted.record.id);

      const revoked = store.revokeToken(minted.record.id);
      expect(revoked.revokedAt).not.toBeNull();
      expect(store.verifyToken(minted.token)).toBeNull();

      expect(() => store.revokeToken("tok_missing")).toThrow(NotFound);
    } finally {
      store.close();
    }
  });

  it("handles idempotent duplicate event sequences and monotonic lastSyncedSequence", () => {
    const store = new SessionHubStore(":memory:", { now: makeFixedClock() });
    try {
      expect(() => store.ingestSyncBatch("missing-env", sampleBatchA())).toThrow(NotFound);

      store.registerEnvironment({
        environmentId: "env-a",
        label: "Sandbox A",
        role: "sandbox",
      });

      const first = store.ingestSyncBatch("env-a", sampleBatchA());
      expect(first.acceptedCount).toBe(9);
      expect(first.lastSyncedSequence).toBe(10);

      // Replay identical batch: the 2 events are ignored by PRIMARY KEY (environment_id, sequence).
      const replay = store.ingestSyncBatch("env-a", sampleBatchA());
      expect(replay.acceptedCount).toBe(7);
      expect(replay.lastSyncedSequence).toBe(10);

      // Out-of-order earlier batch must not regress lastSyncedSequence.
      const earlier = store.ingestSyncBatch("env-a", {
        baseSequence: 0,
        throughSequence: 5,
        events: [
          {
            sequence: 1,
            eventId: "evt-1-dup",
            threadId: "thread-1",
            eventType: "thread.created",
            occurredAt: "2026-12-21T12:00:00.000Z",
            payload: {},
          },
        ],
      });
      expect(earlier.acceptedCount).toBe(0);
      expect(earlier.lastSyncedSequence).toBe(10);

      const newer = store.ingestSyncBatch("env-a", {
        baseSequence: 10,
        throughSequence: 15,
        events: [
          {
            sequence: 15,
            eventId: "evt-15",
            threadId: "thread-1",
            eventType: "run.finished",
            occurredAt: "2026-12-21T12:10:00.000Z",
            payload: {},
          },
        ],
      });
      expect(newer.acceptedCount).toBe(1);
      expect(newer.lastSyncedSequence).toBe(15);

      const detail = store.getThreadDetail("env-a", "thread-1");
      expect(detail?.events.map((event) => event.sequence)).toEqual([1, 2, 15]);

      expect(() =>
        store.ingestSyncBatch("env-a", { baseSequence: 20, throughSequence: 10 }),
      ).toThrow(BadRequest);
    } finally {
      store.close();
    }
  });

  it("supports FTS5 search across environments and safely handles punctuation queries", () => {
    const store = new SessionHubStore(":memory:", { now: makeFixedClock() });
    try {
      store.registerEnvironment({ environmentId: "env-a", label: "Sandbox A", role: "sandbox" });
      store.registerEnvironment({ environmentId: "env-b", label: "Sandbox B", role: "sandbox" });

      store.ingestSyncBatch("env-a", sampleBatchA());
      store.heartbeat("env-a", { status: "offline" });

      store.ingestSyncBatch("env-b", {
        baseSequence: 0,
        throughSequence: 4,
        threads: [
          {
            threadId: "thread-b1",
            projectId: null,
            title: "Retry queue backoff tuning",
            status: "idle",
            model: null,
            providerInstanceId: null,
            branch: null,
            parentThreadId: null,
            createdAt: "2026-12-21T12:00:00.000Z",
            updatedAt: "2026-12-21T12:06:00.000Z",
            deletedAt: null,
            payload: {},
          },
          {
            threadId: "thread-b-deleted",
            projectId: null,
            title: "Deleted checkpoint thread",
            status: "archived",
            model: null,
            providerInstanceId: null,
            branch: null,
            parentThreadId: null,
            createdAt: "2026-12-21T12:00:00.000Z",
            updatedAt: "2026-12-21T12:07:00.000Z",
            deletedAt: "2026-12-21T12:08:00.000Z",
            payload: {},
          },
        ],
        messages: [
          {
            messageId: "msg-b1",
            threadId: "thread-b1",
            role: "assistant",
            text: "Checkpoint backoff doubled on 503 responses. Symbols: -> =>",
            ordinal: 0,
            createdAt: "2026-12-21T12:06:00.000Z",
            payload: {},
          },
        ],
      });

      // Multi-environment FTS5 match across offline env-a and online env-b.
      const multi = store.searchThreadsAndMessages({ query: "checkpoint" });
      const envIds = new Set(multi.hits.map((hit) => hit.environmentId));
      expect(envIds.has("env-a")).toBe(true);
      expect(envIds.has("env-b")).toBe(true);
      expect(multi.hits.some((hit) => hit.threadId === "thread-b-deleted")).toBe(false);

      // Environment filter narrows results.
      const onlyB = store.searchThreadsAndMessages({
        query: "checkpoint",
        environmentId: "env-b",
      });
      expect(onlyB.hits).toHaveLength(1);
      expect(onlyB.hits[0]?.environmentId).toBe("env-b");

      // Rename thread title without re-sending messages: FTS5 title column updates cleanly.
      store.ingestSyncBatch("env-b", {
        baseSequence: 4,
        throughSequence: 5,
        threads: [
          {
            threadId: "thread-b1",
            projectId: null,
            title: "Quantum telemetry refactor",
            status: "idle",
            model: null,
            providerInstanceId: null,
            branch: null,
            parentThreadId: null,
            createdAt: "2026-12-21T12:00:00.000Z",
            updatedAt: "2026-12-21T12:09:00.000Z",
            deletedAt: null,
            payload: {},
          },
        ],
      });
      const renamedHits = store.searchThreadsAndMessages({ query: "Quantum" });
      expect(renamedHits.hits[0]?.threadId).toBe("thread-b1");

      // Arbitrary punctuation, unbalanced quotes, and FTS operators must not throw.
      expect(buildSafeFtsQuery("??? ---")).toBeNull();
      const queries = [
        '"unbalanced quote',
        "error: ENOENT (line 42)*",
        "NOT OR AND NEAR",
        "C++ bindings",
        "100%_coverage",
        "-> =>",
        "???",
      ];
      for (const query of queries) {
        expect(() => store.searchThreadsAndMessages({ query })).not.toThrow();
      }
      expect(
        store.searchThreadsAndMessages({ query: "error: ENOENT (line 42)*" }).hits[0]?.messageId,
      ).toBe("msg-1");
      expect(store.searchThreadsAndMessages({ query: "-> =>" }).hits[0]?.messageId).toBe("msg-b1");
      expect(store.searchThreadsAndMessages({ query: "100%_coverage" }).hits[0]?.messageId).toBe(
        "msg-1",
      );

      // Deleted thread visibility toggle.
      expect(store.listThreads().total).toBe(2);
      expect(store.listThreads({ includeDeleted: true }).total).toBe(3);
    } finally {
      store.close();
    }
  });

  it("emits stream events and isolates failing listeners", () => {
    const store = new SessionHubStore(":memory:", { now: makeFixedClock() });
    const received: Array<HubStreamEvent> = [];
    const unsubGood = store.subscribe((event) => received.push(event));
    store.subscribe(() => {
      throw new Error("boom");
    });

    try {
      store.registerEnvironment({ environmentId: "env-x", label: "Env X", role: "sandbox" });
      store.ingestSyncBatch("env-x", { baseSequence: 0, throughSequence: 1 });
      unsubGood();
      store.heartbeat("env-x", { status: "paused" });

      expect(received.map((event) => event._tag)).toEqual([
        "EnvironmentUpdated",
        "SyncBatchIngested",
      ]);
    } finally {
      store.close();
    }
  });

  it("converts SessionHubError instances to HubRpcError", () => {
    expect(toRpcError(new Unauthorized({ message: "bad" }))).toMatchObject({
      _tag: "HubRpcError",
      code: "unauthorized",
      message: "bad",
    });
    expect(toRpcError(new Forbidden({ message: "no" }))).toMatchObject({
      code: "forbidden",
      message: "no",
    });
    expect(toRpcError(new StoreError({ message: "disk" }))).toMatchObject({
      code: "store_error",
      message: "disk",
    });
    expect(toRpcError("oops")).toMatchObject({
      code: "internal_error",
      message: "oops",
    });
  });
});
