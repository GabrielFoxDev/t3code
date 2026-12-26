import type {
  HubEnvironmentRecord,
  HubEnvironmentStatus,
  HubExportBundle,
  HubListThreadsInput,
  HubListThreadsResult,
  HubMintTokenInput,
  HubMintTokenResult,
  HubSearchQuery,
  HubSearchResult,
  HubSyncBatchRequest,
  HubSyncBatchResult,
  HubThreadDetail,
  HubTokenRecord,
  T3ServerRole,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  BadRequest,
  Conflict,
  Forbidden,
  NetworkError,
  NotFound,
  type SessionHubError,
  Unauthorized,
} from "./errors.ts";
import { HUB_API_PREFIX } from "./httpApp.ts";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_BACKOFF_MS = 200;

export interface HubHealthResult {
  readonly ok: boolean;
  readonly environments: number;
  readonly threads: number;
}

export interface HubSyncClientOptions {
  readonly hubUrl: string;
  readonly token: string;
  readonly environmentId: string;
  readonly label: string;
  readonly role: T3ServerRole;
  readonly sandboxId?: string | null;
  readonly sandboxName?: string | null;
  readonly hostname?: string | null;
  readonly endpointUrl?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly heartbeatIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly fetchImpl?: typeof globalThis.fetch;
}

interface RawErrorPayload {
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
  };
}

function normalizeHubUrl(url: string): string {
  return url.trim().replace(/\/+$/u, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- HubSyncClient runs outside an Effect fiber.
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function toHttpError(status: number, message: string): SessionHubError {
  switch (status) {
    case 401:
      return new Unauthorized({ message });
    case 403:
      return new Forbidden({ message });
    case 404:
      return new NotFound({ message });
    case 409:
      return new Conflict({ message });
    case 400:
    case 413:
    case 405:
      return new BadRequest({ message });
    default:
      return new NetworkError({ message, status });
  }
}

const isNetworkError = Schema.is(NetworkError);

function isTransientError(error: unknown): boolean {
  return isNetworkError(error) && (error.status === undefined || error.status >= 500);
}

/** HTTP client for syncing environment state to a central hub and querying hub read/admin routes. */
export class HubSyncClient {
  private readonly hubUrl: string;
  private readonly token: string;
  private readonly environmentId: string;
  private readonly label: string;
  private readonly role: T3ServerRole;
  private readonly sandboxId: string | null | undefined;
  private readonly sandboxName: string | null | undefined;
  private readonly hostname: string | null | undefined;
  private readonly endpointUrl: string | null | undefined;
  private readonly metadata: Readonly<Record<string, unknown>> | undefined;
  private readonly heartbeatIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  private lastSyncedSequence = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingQueue: Array<HubSyncBatchRequest> = [];
  private flushPromise: Promise<ReadonlyArray<HubSyncBatchResult>> | null = null;

  constructor(options: HubSyncClientOptions) {
    this.hubUrl = normalizeHubUrl(options.hubUrl);
    this.token = options.token;
    this.environmentId = options.environmentId;
    this.label = options.label;
    this.role = options.role;
    this.sandboxId = options.sandboxId;
    this.sandboxName = options.sandboxName;
    this.hostname = options.hostname;
    this.endpointUrl = options.endpointUrl;
    this.metadata = options.metadata;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  getLastSyncedSequence(): number {
    return this.lastSyncedSequence;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    authenticated = true,
  ): Promise<T> {
    const controller = new AbortController();
    // oxlint-disable-next-line effecttsgo/global-timers -- Plain HTTP client enforces request timeouts with AbortController.
    const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timeout.unref?.();

    const headers: Record<string, string> = {};
    if (authenticated) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.hubUrl}${HUB_API_PREFIX}${path}`, {
        method,
        headers,
        signal: controller.signal,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (cause) {
      clearTimeout(timeout);
      throw new NetworkError({
        message: cause instanceof Error ? cause.message : `Request to ${path} failed.`,
        cause,
      });
    }

    clearTimeout(timeout);
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (response.ok) {
          throw new NetworkError({
            message: `Hub returned invalid JSON for ${method} ${path}.`,
            status: response.status,
          });
        }
      }
    }

    if (!response.ok) {
      const errPayload = parsed as RawErrorPayload | undefined;
      const message =
        errPayload?.error?.message ??
        (text.trim().length > 0 ? text.trim() : `Hub returned HTTP ${response.status}.`);
      throw toHttpError(response.status, message);
    }

    return parsed as T;
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await operation();
      } catch (error) {
        if (!isTransientError(error) || attempt >= this.maxRetries) {
          throw error;
        }
        const delayMs = this.baseBackoffMs * 2 ** attempt;
        attempt += 1;
        await sleep(delayMs);
      }
    }
  }

  async register(): Promise<HubEnvironmentRecord> {
    return this.request<HubEnvironmentRecord>("POST", "/environments/register", {
      environmentId: this.environmentId,
      label: this.label,
      role: this.role,
      ...(this.sandboxId !== undefined ? { sandboxId: this.sandboxId } : {}),
      ...(this.sandboxName !== undefined ? { sandboxName: this.sandboxName } : {}),
      ...(this.hostname !== undefined ? { hostname: this.hostname } : {}),
      ...(this.endpointUrl !== undefined ? { endpointUrl: this.endpointUrl } : {}),
      ...(this.metadata !== undefined ? { metadata: this.metadata } : {}),
    });
  }

  async heartbeat(
    status?: HubEnvironmentStatus,
    metadata?: Readonly<Record<string, unknown>>,
  ): Promise<HubEnvironmentRecord> {
    const encodedEnv = encodeURIComponent(this.environmentId);
    return this.request<HubEnvironmentRecord>("POST", `/environments/${encodedEnv}/heartbeat`, {
      ...(status !== undefined ? { status } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    });
  }

  async syncBatch(batch: HubSyncBatchRequest): Promise<HubSyncBatchResult> {
    const encodedEnv = encodeURIComponent(this.environmentId);
    const result = await this.request<HubSyncBatchResult>(
      "POST",
      `/environments/${encodedEnv}/sync`,
      batch,
    );
    this.lastSyncedSequence = Math.max(this.lastSyncedSequence, result.lastSyncedSequence);
    return result;
  }

  enqueueSync(batch: HubSyncBatchRequest): void {
    this.pendingQueue.push(batch);
  }

  async flush(): Promise<ReadonlyArray<HubSyncBatchResult>> {
    if (this.flushPromise !== null) {
      return this.flushPromise;
    }
    this.flushPromise = this.drainQueue().finally(() => {
      this.flushPromise = null;
    });
    return this.flushPromise;
  }

  private async drainQueue(): Promise<ReadonlyArray<HubSyncBatchResult>> {
    const results: Array<HubSyncBatchResult> = [];
    while (this.pendingQueue.length > 0) {
      const next = this.pendingQueue[0];
      if (next === undefined) {
        break;
      }
      const result = await this.withRetry(() => this.syncBatch(next));
      this.pendingQueue.shift();
      results.push(result);
    }
    return results;
  }

  async start(): Promise<HubEnvironmentRecord> {
    const registered = await this.register();
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
    }
    if (this.heartbeatIntervalMs > 0) {
      // oxlint-disable-next-line effecttsgo/global-timers -- Background heartbeat interval runs outside an Effect fiber.
      this.heartbeatTimer = setInterval(() => {
        void this.heartbeat("online").catch(() => {
          // Transient heartbeat failures are retried on the next interval tick.
        });
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    }
    return registered;
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    await this.heartbeat("offline").catch(() => {
      // Hub may already be unreachable during shutdown.
    });
  }

  async health(): Promise<HubHealthResult> {
    return this.request<HubHealthResult>("GET", "/health", undefined, false);
  }

  async listEnvironments(): Promise<ReadonlyArray<HubEnvironmentRecord>> {
    const result = await this.request<{
      readonly environments: ReadonlyArray<HubEnvironmentRecord>;
    }>("GET", "/environments");
    return result.environments;
  }

  async getEnvironment(environmentId: string): Promise<HubEnvironmentRecord> {
    return this.request<HubEnvironmentRecord>(
      "GET",
      `/environments/${encodeURIComponent(environmentId)}`,
    );
  }

  async listThreads(input: HubListThreadsInput = {}): Promise<HubListThreadsResult> {
    const params = new URLSearchParams();
    if (input.environmentId !== undefined) {
      params.set("environmentId", input.environmentId);
    }
    if (input.projectId !== undefined) {
      params.set("projectId", input.projectId);
    }
    if (input.status !== undefined) {
      params.set("status", input.status);
    }
    if (input.includeDeleted !== undefined) {
      params.set("includeDeleted", String(input.includeDeleted));
    }
    if (input.limit !== undefined) {
      params.set("limit", String(input.limit));
    }
    if (input.offset !== undefined) {
      params.set("offset", String(input.offset));
    }
    const qs = params.toString();
    return this.request<HubListThreadsResult>("GET", qs.length > 0 ? `/threads?${qs}` : "/threads");
  }

  async getThread(environmentId: string, threadId: string): Promise<HubThreadDetail> {
    return this.request<HubThreadDetail>(
      "GET",
      `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
    );
  }

  async search(query: string | HubSearchQuery): Promise<HubSearchResult> {
    const input: HubSearchQuery = typeof query === "string" ? { query } : query;
    const params = new URLSearchParams();
    params.set("q", input.query);
    if (input.environmentId !== undefined) {
      params.set("environmentId", input.environmentId);
    }
    if (input.limit !== undefined) {
      params.set("limit", String(input.limit));
    }
    return this.request<HubSearchResult>("GET", `/search?${params.toString()}`);
  }

  async exportEnvironment(environmentId: string): Promise<HubExportBundle> {
    return this.request<HubExportBundle>(
      "GET",
      `/environments/${encodeURIComponent(environmentId)}/export`,
    );
  }

  async mintToken(input: HubMintTokenInput): Promise<HubMintTokenResult> {
    return this.request<HubMintTokenResult>("POST", "/tokens", input);
  }

  async revokeToken(tokenId: string): Promise<HubTokenRecord> {
    const result = await this.request<{ readonly ok: boolean; readonly record: HubTokenRecord }>(
      "DELETE",
      `/tokens/${encodeURIComponent(tokenId)}`,
    );
    return result.record;
  }

  async listTokens(): Promise<ReadonlyArray<HubTokenRecord>> {
    const result = await this.request<{ readonly tokens: ReadonlyArray<HubTokenRecord> }>(
      "GET",
      "/tokens",
    );
    return result.tokens;
  }
}

export class HubSyncClientService extends Context.Service<HubSyncClientService, HubSyncClient>()(
  "@t3tools/session-hub/client/HubSyncClientService",
) {}

export const createHubSyncClientEffect = (
  options: HubSyncClientOptions,
): Effect.Effect<HubSyncClient> => Effect.sync(() => new HubSyncClient(options));

export const layerHubSyncClient = (
  options: HubSyncClientOptions,
): Layer.Layer<HubSyncClientService> =>
  Layer.effect(HubSyncClientService, createHubSyncClientEffect(options));
