// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- HTTP integration tests manage real temp dirs and call the local test server via fetch.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import type { HubStreamEvent, HubSyncBatchRequest } from "@t3tools/contracts";

import {
  BadRequest,
  Forbidden,
  HubSyncClient,
  Unauthorized,
  startStandaloneSessionHub,
  type StandaloneSessionHub,
} from "./index.ts";

const tempDirs: Array<string> = [];
const activeHubs: Array<StandaloneSessionHub> = [];

function createTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-session-hub-http-"));
  tempDirs.push(dir);
  return dir;
}

async function startTestHub(dataDir: string, bootstrapAdminToken?: string) {
  const hub = await startStandaloneSessionHub({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    keepaliveIntervalMs: 60_000,
    ...(bootstrapAdminToken !== undefined ? { bootstrapAdminToken } : {}),
  });
  activeHubs.push(hub);
  return hub;
}

function makeBatch(envSuffix: string, text: string, sequence: number): HubSyncBatchRequest {
  return {
    baseSequence: 0,
    throughSequence: sequence,
    projects: [
      {
        projectId: `proj-${envSuffix}`,
        title: `Project ${envSuffix}`,
        workspaceRoot: `/workspace/${envSuffix}`,
        repositoryKey: `t3tools/${envSuffix}`,
        updatedAt: "2026-12-21T12:00:00.000Z",
      },
    ],
    threads: [
      {
        threadId: `thread-${envSuffix}`,
        projectId: `proj-${envSuffix}`,
        title: `Thread for sandbox ${envSuffix}`,
        status: "running",
        model: "claude-sonnet-4",
        providerInstanceId: `prov-${envSuffix}`,
        branch: `feat/${envSuffix}`,
        parentThreadId: null,
        createdAt: "2026-12-21T12:00:00.000Z",
        updatedAt: "2026-12-21T12:05:00.000Z",
        deletedAt: null,
        payload: { env: envSuffix },
      },
    ],
    providerSessions: [
      {
        sessionId: `sess-${envSuffix}`,
        threadId: `thread-${envSuffix}`,
        providerInstanceId: `prov-${envSuffix}`,
        driver: "claude-code",
        nativeSessionId: `native-${envSuffix}`,
        status: "active",
        updatedAt: "2026-12-21T12:04:00.000Z",
        payload: {},
      },
    ],
    runs: [
      {
        runId: `run-${envSuffix}`,
        threadId: `thread-${envSuffix}`,
        status: "completed",
        startedAt: "2026-12-21T12:01:00.000Z",
        completedAt: "2026-12-21T12:04:00.000Z",
        errorSummary: null,
        payload: {},
      },
    ],
    messages: [
      {
        messageId: `msg-${envSuffix}-1`,
        threadId: `thread-${envSuffix}`,
        role: "assistant",
        text,
        ordinal: 0,
        createdAt: "2026-12-21T12:02:00.000Z",
        payload: {},
      },
    ],
    turnItems: [
      {
        itemId: `item-${envSuffix}-1`,
        threadId: `thread-${envSuffix}`,
        runId: `run-${envSuffix}`,
        kind: "tool",
        status: "completed",
        summary: `Executed build in ${envSuffix}`,
        ordinal: 0,
        updatedAt: "2026-12-21T12:03:00.000Z",
        payload: {},
      },
    ],
    events: [
      {
        sequence,
        eventId: `evt-${envSuffix}-${sequence}`,
        threadId: `thread-${envSuffix}`,
        eventType: "message.appended",
        occurredAt: "2026-12-21T12:02:00.000Z",
        payload: {},
      },
    ],
  };
}

class SseTestReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }

  async waitForComment(expected: string): Promise<void> {
    while (!this.buffer.includes(expected)) {
      const chunk = await this.reader.read();
      if (chunk.done) {
        throw new Error(`SSE stream closed before receiving ${expected}`);
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  async nextEvent(): Promise<HubStreamEvent> {
    while (true) {
      const delimiterIndex = this.buffer.indexOf("\n\n");
      if (delimiterIndex !== -1) {
        const frame = this.buffer.slice(0, delimiterIndex);
        this.buffer = this.buffer.slice(delimiterIndex + 2);
        const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
        if (dataLine !== undefined) {
          return JSON.parse(dataLine.slice("data: ".length)) as HubStreamEvent;
        }
        continue;
      }
      const chunk = await this.reader.read();
      if (chunk.done) {
        throw new Error("SSE stream closed before emitting expected event.");
      }
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  async close(): Promise<void> {
    await this.reader.cancel();
  }
}

afterEach(async () => {
  while (activeHubs.length > 0) {
    const hub = activeHubs.pop();
    if (hub !== undefined) {
      await hub.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Session Hub HTTP server and HubSyncClient", () => {
  it("enforces bearer auth, scopes, revocation, and strict environment tenant isolation", async () => {
    const dataDir = createTempDir();
    const hub = await startTestHub(dataDir);
    expect(hub.adminToken).not.toBeNull();
    const adminToken = hub.adminToken!;

    // Health is unauthenticated; unknown non-hub routes return 404.
    const healthRes = await fetch(`${hub.url}/api/hub/v1/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, environments: 0, threads: 0 });
    expect((await fetch(`${hub.url}/other/route`)).status).toBe(404);

    // Missing and invalid bearer tokens return 401.
    expect((await fetch(`${hub.url}/api/hub/v1/environments`)).status).toBe(401);
    expect(
      (
        await fetch(`${hub.url}/api/hub/v1/environments`, {
          headers: { authorization: "Bearer t3hub_invalid" },
        })
      ).status,
    ).toBe(401);

    const adminClient = new HubSyncClient({
      hubUrl: hub.url,
      token: adminToken,
      environmentId: "admin-cli",
      label: "Admin CLI",
      role: "standalone",
    });

    const tokenA = await adminClient.mintToken({
      label: "sandbox-a",
      role: "sandbox",
      boundEnvironmentId: "env-a",
      scopes: ["sync:write"],
    });
    const tokenRevoked = await adminClient.mintToken({
      label: "temporary",
      role: "sandbox",
      boundEnvironmentId: null,
      scopes: ["hub:read"],
    });
    await adminClient.revokeToken(tokenRevoked.record.id);

    // Revoked token returns 401.
    expect(
      (
        await fetch(`${hub.url}/api/hub/v1/environments`, {
          headers: { authorization: `Bearer ${tokenRevoked.token}` },
        })
      ).status,
    ).toBe(401);

    // sync:write token cannot call read or admin endpoints -> 403.
    expect(
      (
        await fetch(`${hub.url}/api/hub/v1/environments`, {
          headers: { authorization: `Bearer ${tokenA.token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${hub.url}/api/hub/v1/tokens`, {
          headers: { authorization: `Bearer ${tokenA.token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${hub.url}/api/hub/v1/tokens`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokenA.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ label: "nope", scopes: ["hub:read"] }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${hub.url}/api/hub/v1/tokens/${tokenRevoked.record.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${tokenA.token}` },
        })
      ).status,
    ).toBe(403);

    // Tenant isolation: token bound to env-a cannot register, heartbeat, or sync for env-b.
    const spoofClient = new HubSyncClient({
      hubUrl: hub.url,
      token: tokenA.token,
      environmentId: "env-b",
      label: "Spoofed B",
      role: "sandbox",
    });
    await expect(spoofClient.register()).rejects.toBeInstanceOf(Forbidden);
    await expect(spoofClient.heartbeat("online")).rejects.toBeInstanceOf(Forbidden);
    await expect(spoofClient.syncBatch(makeBatch("b", "spoof", 1))).rejects.toBeInstanceOf(
      Forbidden,
    );

    // Invalid payload returns 400.
    const badRes = await fetch(`${hub.url}/api/hub/v1/environments/register`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "missing id" }),
    });
    expect(badRes.status).toBe(400);

    // Verify client maps 401 and 400 to typed SessionHubError classes.
    const badTokenClient = new HubSyncClient({
      hubUrl: hub.url,
      token: "t3hub_nope",
      environmentId: "env-a",
      label: "Bad",
      role: "sandbox",
    });
    await expect(badTokenClient.listEnvironments()).rejects.toBeInstanceOf(Unauthorized);
    await expect(adminClient.search({ query: "   " })).rejects.toBeInstanceOf(BadRequest);
  });

  it("syncs multiple sandboxes, streams live SSE events, preserves offline data, and survives restart", async () => {
    const dataDir = createTempDir();
    const hub = await startTestHub(dataDir);
    const adminToken = hub.adminToken!;

    const adminClient = new HubSyncClient({
      hubUrl: hub.url,
      token: adminToken,
      environmentId: "admin",
      label: "Admin",
      role: "standalone",
    });

    const tokenA = await adminClient.mintToken({
      label: "sandbox-a",
      role: "sandbox",
      boundEnvironmentId: "env-a",
      scopes: ["sync:write"],
    });
    const tokenB = await adminClient.mintToken({
      label: "sandbox-b",
      role: "sandbox",
      boundEnvironmentId: "env-b",
      scopes: ["sync:write"],
    });

    const sseController = new AbortController();
    const sseRes = await fetch(`${hub.url}/api/hub/v1/stream`, {
      headers: { authorization: `Bearer ${adminToken}` },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseReader = new SseTestReader(sseRes.body!);
    await sseReader.waitForComment(": connected\n\n");

    const clientA = new HubSyncClient({
      hubUrl: hub.url,
      token: tokenA.token,
      environmentId: "env-a",
      label: "Sandbox A",
      role: "sandbox",
      sandboxId: "sb-a",
      sandboxName: "alpha",
      heartbeatIntervalMs: 60_000,
    });
    const clientB = new HubSyncClient({
      hubUrl: hub.url,
      token: tokenB.token,
      environmentId: "env-b",
      label: "Sandbox B",
      role: "sandbox",
      sandboxId: "sb-b",
      sandboxName: "beta",
      heartbeatIntervalMs: 60_000,
    });

    await clientA.start();
    const regEventA = await sseReader.nextEvent();
    expect(regEventA._tag).toBe("EnvironmentUpdated");
    if (regEventA._tag === "EnvironmentUpdated") {
      expect(regEventA.environment.environmentId).toBe("env-a");
      expect(regEventA.environment.status).toBe("online");
    }

    clientA.enqueueSync(makeBatch("a", "Resolved federation token rotation outage in alpha.", 12));
    const flushA = await clientA.flush();
    expect(flushA[0]?.lastSyncedSequence).toBe(12);
    expect(clientA.getLastSyncedSequence()).toBe(12);

    const syncEventA = await sseReader.nextEvent();
    expect(syncEventA._tag).toBe("SyncBatchIngested");
    if (syncEventA._tag === "SyncBatchIngested") {
      expect(syncEventA.environmentId).toBe("env-a");
      expect(syncEventA.lastSyncedSequence).toBe(12);
      expect(syncEventA.threadIds).toEqual(["thread-a"]);
    }

    await clientB.start();
    await sseReader.nextEvent();
    await clientB.syncBatch(makeBatch("b", "Patched federation retry backoff in beta.", 7));
    await sseReader.nextEvent();

    // Stop sandbox A cleanly -> marks env-a offline while preserving all synced data.
    await clientA.stop();
    const offlineEventA = await sseReader.nextEvent();
    expect(offlineEventA._tag).toBe("EnvironmentUpdated");
    if (offlineEventA._tag === "EnvironmentUpdated") {
      expect(offlineEventA.environment.status).toBe("offline");
    }

    sseController.abort();
    await sseReader.close().catch(() => {
      // Abort closes the underlying readable stream.
    });
    await clientB.stop();

    const envs = await adminClient.listEnvironments();
    expect(envs).toHaveLength(2);
    expect(envs.find((env) => env.environmentId === "env-a")?.status).toBe("offline");

    const threads = await adminClient.listThreads();
    expect(threads.total).toBe(2);
    expect(threads.threads.map((thread) => thread.environmentId).sort()).toEqual([
      "env-a",
      "env-b",
    ]);

    const detailA = await adminClient.getThread("env-a", "thread-a");
    expect(detailA.environment.status).toBe("offline");
    expect(detailA.providerSessions[0]?.nativeSessionId).toBe("native-a");
    expect(detailA.runs[0]?.runId).toBe("run-a");
    expect(detailA.messages[0]?.text).toContain("alpha");
    expect(detailA.turnItems[0]?.itemId).toBe("item-a-1");
    expect(detailA.events[0]?.sequence).toBe(12);

    const exportA = await adminClient.exportEnvironment("env-a");
    expect(exportA.threads).toHaveLength(1);
    expect(exportA.messages).toHaveLength(1);
    expect(exportA.providerSessions).toHaveLength(1);

    const searchHits = await adminClient.search("federation");
    expect(searchHits.hits.map((hit) => hit.environmentId).sort()).toEqual(["env-a", "env-b"]);

    // Restart hub against the same dataDir on disk and verify full persistence.
    await hub.close();
    activeHubs.pop();

    const restartedHub = await startTestHub(dataDir);
    expect(restartedHub.adminToken).toBeNull();

    const adminAfterRestart = new HubSyncClient({
      hubUrl: restartedHub.url,
      token: adminToken,
      environmentId: "admin",
      label: "Admin",
      role: "standalone",
    });
    expect(await adminAfterRestart.health()).toEqual({ ok: true, environments: 2, threads: 2 });
    expect((await adminAfterRestart.listThreads()).total).toBe(2);
    expect((await adminAfterRestart.getThread("env-a", "thread-a")).messages[0]?.text).toContain(
      "rotation outage",
    );
    expect((await adminAfterRestart.search("rotation outage")).hits).toHaveLength(1);
    expect((await adminAfterRestart.listTokens()).length).toBeGreaterThanOrEqual(3);

    const clientAAfterRestart = new HubSyncClient({
      hubUrl: restartedHub.url,
      token: tokenA.token,
      environmentId: "env-a",
      label: "Sandbox A",
      role: "sandbox",
    });
    const reReg = await clientAAfterRestart.register();
    expect(reReg.lastSyncedSequence).toBe(12);
    expect(reReg.status).toBe("online");
  });

  it("retries transient 5xx failures with bounded backoff when flushing queued sync batches", async () => {
    const dataDir = createTempDir();
    const hub = await startTestHub(dataDir, "t3hub_bootstrap_test_token");
    expect(hub.adminToken).toBe("t3hub_bootstrap_test_token");

    let attempts = 0;
    const flakyFetch: typeof globalThis.fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/sync")) {
        attempts += 1;
        if (attempts === 1) {
          return new Response(
            JSON.stringify({ error: { code: "unavailable", message: "try again" } }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
      }
      return fetch(input, init);
    };

    const client = new HubSyncClient({
      hubUrl: hub.url,
      token: "t3hub_bootstrap_test_token",
      environmentId: "env-retry",
      label: "Retry Env",
      role: "sandbox",
      baseBackoffMs: 1,
      maxRetries: 2,
      fetchImpl: flakyFetch,
    });

    await client.register();
    client.enqueueSync(makeBatch("retry", "Recovered after transient failure", 4));
    const results = await client.flush();
    expect(attempts).toBe(2);
    expect(results[0]?.lastSyncedSequence).toBe(4);
    expect(client.getLastSyncedSequence()).toBe(4);
  });
});
