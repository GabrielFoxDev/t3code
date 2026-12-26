// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node HTTP handler mounts cleanly inside both standalone and apps/server HTTP servers.
import type * as NodeHttp from "node:http";

import {
  HubHeartbeatInput,
  HubListThreadsInput,
  HubMintTokenInput,
  HubRegisterEnvironmentInput,
  HubSearchQuery,
  HubSyncBatchRequest,
  type HubTokenRecord,
  type HubTokenScope,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  BadRequest,
  Forbidden,
  NotFound,
  Unauthorized,
  isSessionHubError,
  sessionHubErrorCode,
  sessionHubErrorStatus,
} from "./errors.ts";
import type { SessionHubStore } from "./store.ts";

export const HUB_API_PREFIX = "/api/hub/v1";
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000;

const decodeRegisterEnvironment = Schema.decodeUnknownExit(HubRegisterEnvironmentInput);
const decodeHeartbeat = Schema.decodeUnknownExit(HubHeartbeatInput);
const decodeSyncBatch = Schema.decodeUnknownExit(HubSyncBatchRequest);
const decodeMintToken = Schema.decodeUnknownExit(HubMintTokenInput);
const decodeListThreadsInput = Schema.decodeUnknownExit(HubListThreadsInput);
const decodeSearchQuery = Schema.decodeUnknownExit(HubSearchQuery);

class PayloadTooLargeError extends Schema.TaggedError<PayloadTooLargeError>()(
  "PayloadTooLargeError",
  {
    maxBytes: Schema.Number,
  },
) {
  readonly status = 413;
  readonly code = "payload_too_large";

  override get message(): string {
    return `Request body exceeds the ${this.maxBytes} byte limit.`;
  }
}

class MethodNotAllowedError extends Schema.TaggedError<MethodNotAllowedError>()(
  "MethodNotAllowedError",
  {
    method: Schema.String,
    path: Schema.String,
  },
) {
  readonly status = 405;
  readonly code = "method_not_allowed";

  override get message(): string {
    return `Method ${this.method} is not allowed for ${this.path}.`;
  }
}

const isPayloadTooLargeError = Schema.is(PayloadTooLargeError);
const isMethodNotAllowedError = Schema.is(MethodNotAllowedError);

export interface SessionHubHttpHandlerOptions {
  readonly maxBodyBytes?: number;
  readonly keepaliveIntervalMs?: number;
}

export type SessionHubHttpHandler = (
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
) => Promise<boolean>;

function writeJson(res: NodeHttp.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function writeError(res: NodeHttp.ServerResponse, error: unknown): void {
  if (isPayloadTooLargeError(error) || isMethodNotAllowedError(error)) {
    writeJson(res, error.status, {
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  if (isSessionHubError(error)) {
    writeJson(res, sessionHubErrorStatus(error), {
      error: {
        code: sessionHubErrorCode(error),
        message: error.message,
      },
    });
    return;
  }
  writeJson(res, 500, {
    error: {
      code: "internal_error",
      message: error instanceof Error ? error.message : "Unexpected server error.",
    },
  });
}

function extractBearerToken(req: NodeHttp.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/iu.exec(header.trim());
  return match?.[1] ?? null;
}

function authenticate(
  store: SessionHubStore,
  req: NodeHttp.IncomingMessage,
  requiredScope: HubTokenScope,
): HubTokenRecord {
  const rawToken = extractBearerToken(req);
  if (rawToken === null) {
    throw new Unauthorized({ message: "Missing or malformed Authorization bearer token." });
  }
  const token = store.verifyToken(rawToken);
  if (token === null) {
    throw new Unauthorized({ message: "Invalid or revoked hub token." });
  }
  if (!token.scopes.includes(requiredScope)) {
    throw new Forbidden({ message: `Token lacks required scope "${requiredScope}".` });
  }
  return token;
}

function assertEnvironmentBinding(token: HubTokenRecord, environmentId: string): void {
  if (token.boundEnvironmentId !== null && token.boundEnvironmentId !== environmentId) {
    throw new Forbidden({
      message: `Token is bound to environment "${token.boundEnvironmentId}" and cannot act on "${environmentId}".`,
    });
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new BadRequest({ message: "Malformed percent-encoding in URL path." });
  }
}

function decodeWith<A>(
  decoder: (input: unknown) => Exit.Exit<A, Schema.SchemaError>,
  value: unknown,
  label: string,
): A {
  const exit = decoder(value);
  if (Exit.isFailure(exit)) {
    throw new BadRequest({ message: `Invalid ${label}: ${Cause.pretty(exit.cause)}` });
  }
  return exit.value;
}

function readJsonBody(
  req: NodeHttp.IncomingMessage,
  maxBodyBytes: number,
  allowEmpty = false,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buffer.length;
      if (totalBytes > maxBodyBytes) {
        req.resume();
        fail(new PayloadTooLargeError({ maxBytes: maxBodyBytes }));
        return;
      }
      chunks.push(buffer);
    });

    req.on("error", (err) => {
      fail(new BadRequest({ message: `Failed to read request body: ${err.message}` }));
    });

    req.on("aborted", () => {
      fail(new BadRequest({ message: "Request body was aborted." }));
    });

    req.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        if (allowEmpty) {
          resolve({});
          return;
        }
        reject(new BadRequest({ message: "Request body is required." }));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new BadRequest({ message: "Request body must be valid JSON." }));
      }
    });
  });
}

function parseOptionalInt(raw: string | null, name: string): number | undefined {
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new BadRequest({ message: `Query parameter "${name}" must be an integer.` });
  }
  return value;
}

function parseOptionalBoolean(raw: string | null): boolean | undefined {
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  if (raw === "true" || raw === "1") {
    return true;
  }
  if (raw === "false" || raw === "0") {
    return false;
  }
  throw new BadRequest({ message: `Boolean query parameter received invalid value "${raw}".` });
}

function handleStream(
  store: SessionHubStore,
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  keepaliveIntervalMs: number,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.flushHeaders();
  res.write(": connected\n\n");

  let closed = false;
  const writeSafe = (chunk: string) => {
    if (closed || res.writableEnded || res.destroyed) {
      return;
    }
    res.write(chunk);
  };

  const unsubscribe = store.subscribe((event) => {
    writeSafe(`event: hub\ndata: ${JSON.stringify(event)}\n\n`);
  });

  // oxlint-disable-next-line effecttsgo/global-timers -- SSE keepalive timer belongs to the raw Node response lifecycle.
  const keepalive = setInterval(() => {
    writeSafe(": keepalive\n\n");
  }, keepaliveIntervalMs);
  keepalive.unref?.();

  const cleanup = () => {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(keepalive);
    unsubscribe();
  };

  req.on("close", cleanup);
  res.on("close", cleanup);
}

/** Creates an HTTP handler for `/api/hub/v1/*`, returning `false` for non-hub routes. */
export function createSessionHubHttpHandler(
  store: SessionHubStore,
  options: SessionHubHttpHandlerOptions = {},
): SessionHubHttpHandler {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS;

  return async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://hub.local");
    const pathname = parsedUrl.pathname;
    if (pathname !== HUB_API_PREFIX && !pathname.startsWith(`${HUB_API_PREFIX}/`)) {
      return false;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const subPath = pathname.slice(HUB_API_PREFIX.length);
    const segments = subPath.split("/").filter((part) => part.length > 0);

    try {
      if (segments.length === 1 && segments[0] === "health") {
        if (method !== "GET") {
          throw new MethodNotAllowedError({ method, path: pathname });
        }
        const stats = store.getStats();
        writeJson(res, 200, {
          ok: true,
          environments: stats.environments,
          threads: stats.threads,
        });
        return true;
      }

      if (segments.length === 1 && segments[0] === "stream") {
        if (method !== "GET") {
          throw new MethodNotAllowedError({ method, path: pathname });
        }
        authenticate(store, req, "hub:read");
        handleStream(store, req, res, keepaliveIntervalMs);
        return true;
      }

      if (segments.length === 1 && segments[0] === "search") {
        if (method !== "GET") {
          throw new MethodNotAllowedError({ method, path: pathname });
        }
        authenticate(store, req, "hub:read");
        const queryText = parsedUrl.searchParams.get("q") ?? parsedUrl.searchParams.get("query");
        const environmentId = parsedUrl.searchParams.get("environmentId");
        const limit = parseOptionalInt(parsedUrl.searchParams.get("limit"), "limit");
        const query = decodeWith(
          decodeSearchQuery,
          {
            query: queryText ?? "",
            ...(environmentId !== null && environmentId.length > 0 ? { environmentId } : {}),
            ...(limit !== undefined ? { limit } : {}),
          },
          "search query",
        );
        writeJson(res, 200, store.searchThreadsAndMessages(query));
        return true;
      }

      if (segments[0] === "environments") {
        if (segments.length === 1) {
          if (method !== "GET") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          authenticate(store, req, "hub:read");
          writeJson(res, 200, { environments: store.listEnvironments() });
          return true;
        }

        if (segments.length === 2 && segments[1] === "register") {
          if (method !== "POST") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          const token = authenticate(store, req, "sync:write");
          const rawBody = await readJsonBody(req, maxBodyBytes);
          const input = decodeWith(decodeRegisterEnvironment, rawBody, "register payload");
          assertEnvironmentBinding(token, input.environmentId);
          writeJson(res, 200, store.registerEnvironment(input));
          return true;
        }

        if (segments.length === 2 && segments[1] !== undefined) {
          if (method !== "GET") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          authenticate(store, req, "hub:read");
          const environmentId = decodeSegment(segments[1]);
          const env = store.getEnvironment(environmentId);
          if (env === null) {
            throw new NotFound({
              message: `Environment "${environmentId}" was not found.`,
              resource: "environment",
            });
          }
          writeJson(res, 200, env);
          return true;
        }

        if (segments.length === 3 && segments[1] !== undefined && segments[2] === "heartbeat") {
          if (method !== "POST") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          const token = authenticate(store, req, "sync:write");
          const environmentId = decodeSegment(segments[1]);
          assertEnvironmentBinding(token, environmentId);
          const rawBody = await readJsonBody(req, maxBodyBytes, true);
          const input = decodeWith(decodeHeartbeat, rawBody, "heartbeat payload");
          writeJson(res, 200, store.heartbeat(environmentId, input));
          return true;
        }

        if (segments.length === 3 && segments[1] !== undefined && segments[2] === "sync") {
          if (method !== "POST") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          const token = authenticate(store, req, "sync:write");
          const environmentId = decodeSegment(segments[1]);
          assertEnvironmentBinding(token, environmentId);
          const rawBody = await readJsonBody(req, maxBodyBytes);
          const batch = decodeWith(decodeSyncBatch, rawBody, "sync batch payload");
          writeJson(res, 200, store.ingestSyncBatch(environmentId, batch));
          return true;
        }

        if (segments.length === 3 && segments[1] !== undefined && segments[2] === "export") {
          if (method !== "GET") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          authenticate(store, req, "hub:read");
          const environmentId = decodeSegment(segments[1]);
          writeJson(res, 200, store.exportEnvironmentBundle(environmentId));
          return true;
        }
      }

      if (segments[0] === "threads") {
        if (segments.length === 1) {
          if (method !== "GET") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          authenticate(store, req, "hub:read");
          const environmentId = parsedUrl.searchParams.get("environmentId");
          const projectId = parsedUrl.searchParams.get("projectId");
          const status = parsedUrl.searchParams.get("status");
          const includeDeleted = parseOptionalBoolean(parsedUrl.searchParams.get("includeDeleted"));
          const limit = parseOptionalInt(parsedUrl.searchParams.get("limit"), "limit");
          const offset = parseOptionalInt(parsedUrl.searchParams.get("offset"), "offset");
          const input = decodeWith(
            decodeListThreadsInput,
            {
              ...(environmentId !== null && environmentId.length > 0 ? { environmentId } : {}),
              ...(projectId !== null && projectId.length > 0 ? { projectId } : {}),
              ...(status !== null && status.length > 0 ? { status } : {}),
              ...(includeDeleted !== undefined ? { includeDeleted } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(offset !== undefined ? { offset } : {}),
            },
            "list threads query",
          );
          writeJson(res, 200, store.listThreads(input));
          return true;
        }

        if (segments.length === 3 && segments[1] !== undefined && segments[2] !== undefined) {
          if (method !== "GET") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          authenticate(store, req, "hub:read");
          const environmentId = decodeSegment(segments[1]);
          const threadId = decodeSegment(segments[2]);
          const detail = store.getThreadDetail(environmentId, threadId);
          if (detail === null) {
            throw new NotFound({
              message: `Thread "${threadId}" in environment "${environmentId}" was not found.`,
              resource: "thread",
            });
          }
          writeJson(res, 200, detail);
          return true;
        }
      }

      if (segments[0] === "tokens") {
        if (segments.length === 1) {
          if (method === "GET") {
            authenticate(store, req, "hub:admin");
            writeJson(res, 200, { tokens: store.listTokens() });
            return true;
          }
          if (method === "POST") {
            authenticate(store, req, "hub:admin");
            const rawBody = await readJsonBody(req, maxBodyBytes);
            const input = decodeWith(decodeMintToken, rawBody, "mint token payload");
            writeJson(res, 201, store.mintToken(input));
            return true;
          }
          throw new MethodNotAllowedError({ method, path: pathname });
        }

        if (segments.length === 2 && segments[1] !== undefined) {
          if (method !== "DELETE") {
            throw new MethodNotAllowedError({ method, path: pathname });
          }
          authenticate(store, req, "hub:admin");
          const tokenId = decodeSegment(segments[1]);
          const record = store.revokeToken(tokenId);
          writeJson(res, 200, { ok: true, record });
          return true;
        }
      }

      throw new NotFound({ message: `Hub route not found: ${pathname}`, resource: "route" });
    } catch (error) {
      if (!res.headersSent) {
        writeError(res, error);
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      return true;
    }
  };
}
