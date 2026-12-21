// oxlint-disable effecttsgo/node-builtin-import -- SessionHubStore wraps synchronous node:sqlite, node:crypto hashing, and directory creation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  type HubEnvironmentRecord,
  type HubEnvironmentStatus,
  type HubExportBundle,
  type HubHeartbeatInput,
  type HubListThreadsInput,
  type HubListThreadsResult,
  type HubMessageSyncRecord,
  type HubMintTokenInput,
  type HubMintTokenResult,
  type HubProjectSyncRecord,
  type HubProviderSessionSyncRecord,
  type HubRegisterEnvironmentInput,
  type HubRunSyncRecord,
  type HubSearchHit,
  type HubSearchQuery,
  type HubSearchResult,
  type HubStreamEvent,
  type HubSyncBatchRequest,
  type HubSyncBatchResult,
  type HubThreadDetail,
  type HubThreadEventSyncRecord,
  type HubThreadSummary,
  type HubThreadSyncRecord,
  type HubTokenRecord,
  HubTokenScope,
  type HubTurnItemSyncRecord,
  type T3ServerRole,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BadRequest, Conflict, NotFound, StoreError, isSessionHubError } from "./errors.ts";

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;
const TOKEN_PREFIX = "t3hub_";

const ScopesArraySchema = Schema.Array(HubTokenScope);
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeScopesJson = Schema.decodeUnknownOption(Schema.fromJsonString(ScopesArraySchema));
const decodeRecordJson = Schema.decodeUnknownOption(Schema.fromJsonString(JsonRecordSchema));

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hub_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_tokens (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  role TEXT NOT NULL,
  bound_environment_id TEXT,
  scopes_json TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_environments (
  environment_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  role TEXT NOT NULL,
  sandbox_id TEXT,
  sandbox_name TEXT,
  hostname TEXT,
  endpoint_url TEXT,
  status TEXT NOT NULL,
  last_synced_sequence INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS hub_projects (
  environment_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  workspace_root TEXT NOT NULL,
  repository_key TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (environment_id, project_id),
  FOREIGN KEY (environment_id) REFERENCES hub_environments(environment_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hub_threads (
  environment_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  project_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  model TEXT,
  provider_instance_id TEXT,
  branch TEXT,
  parent_thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (environment_id, thread_id),
  FOREIGN KEY (environment_id) REFERENCES hub_environments(environment_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hub_provider_sessions (
  environment_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  provider_instance_id TEXT NOT NULL,
  driver TEXT NOT NULL,
  native_session_id TEXT,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (environment_id, session_id)
);

CREATE TABLE IF NOT EXISTS hub_runs (
  environment_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  error_summary TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (environment_id, run_id)
);

CREATE TABLE IF NOT EXISTS hub_messages (
  environment_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (environment_id, message_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS hub_messages_fts USING fts5(
  environment_id UNINDEXED,
  thread_id UNINDEXED,
  message_id UNINDEXED,
  title,
  text
);

CREATE TABLE IF NOT EXISTS hub_turn_items (
  environment_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (environment_id, item_id)
);

CREATE TABLE IF NOT EXISTS hub_thread_events (
  environment_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  thread_id TEXT,
  event_type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (environment_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_hub_threads_updated ON hub_threads(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_hub_threads_env_project ON hub_threads(environment_id, project_id);
CREATE INDEX IF NOT EXISTS idx_hub_messages_thread ON hub_messages(environment_id, thread_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_hub_provider_sessions_thread ON hub_provider_sessions(environment_id, thread_id);
CREATE INDEX IF NOT EXISTS idx_hub_runs_thread ON hub_runs(environment_id, thread_id);
CREATE INDEX IF NOT EXISTS idx_hub_turn_items_thread ON hub_turn_items(environment_id, thread_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_hub_thread_events_thread ON hub_thread_events(environment_id, thread_id, sequence);
`;

interface RawTokenRow {
  readonly id: string;
  readonly label: string;
  readonly role: string;
  readonly bound_environment_id: string | null;
  readonly scopes_json: string;
  readonly token_hash: string;
  readonly revoked_at: string | null;
  readonly created_at: string;
}

interface RawEnvironmentRow {
  readonly environment_id: string;
  readonly label: string;
  readonly role: string;
  readonly sandbox_id: string | null;
  readonly sandbox_name: string | null;
  readonly hostname: string | null;
  readonly endpoint_url: string | null;
  readonly status: string;
  readonly last_synced_sequence: number;
  readonly last_seen_at: string;
  readonly registered_at: string;
  readonly metadata_json: string;
}

interface RawProjectRow {
  readonly project_id: string;
  readonly title: string;
  readonly workspace_root: string;
  readonly repository_key: string | null;
  readonly updated_at: string;
}

interface RawThreadRow {
  readonly thread_id: string;
  readonly project_id: string | null;
  readonly title: string;
  readonly status: string;
  readonly model: string | null;
  readonly provider_instance_id: string | null;
  readonly branch: string | null;
  readonly parent_thread_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
  readonly payload_json: string;
}

interface RawThreadSummaryRow {
  readonly environment_id: string;
  readonly environment_label: string;
  readonly environment_status: string;
  readonly sandbox_id: string | null;
  readonly sandbox_name: string | null;
  readonly thread_id: string;
  readonly project_id: string | null;
  readonly title: string;
  readonly status: string;
  readonly model: string | null;
  readonly provider_instance_id: string | null;
  readonly branch: string | null;
  readonly parent_thread_id: string | null;
  readonly message_count: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

interface RawProviderSessionRow {
  readonly session_id: string;
  readonly thread_id: string;
  readonly provider_instance_id: string;
  readonly driver: string;
  readonly native_session_id: string | null;
  readonly status: string;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface RawRunRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly status: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly error_summary: string | null;
  readonly payload_json: string;
}

interface RawMessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly role: string;
  readonly text: string;
  readonly ordinal: number;
  readonly created_at: string;
  readonly payload_json: string;
}

interface RawTurnItemRow {
  readonly item_id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly kind: string;
  readonly status: string;
  readonly summary: string;
  readonly ordinal: number;
  readonly updated_at: string;
  readonly payload_json: string;
}

interface RawThreadEventRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly thread_id: string | null;
  readonly event_type: string;
  readonly occurred_at: string;
  readonly payload_json: string;
}

interface RawSearchHitRow {
  readonly environment_id: string;
  readonly environment_label: string;
  readonly environment_status: string;
  readonly thread_id: string;
  readonly thread_title: string;
  readonly message_id: string | null;
  readonly snippet: string;
  readonly rank: number;
  readonly updated_at: string;
}

function hashToken(rawToken: string): Buffer {
  return NodeCrypto.createHash("sha256").update(rawToken, "utf8").digest();
}

function hashTokenHex(rawToken: string): string {
  return hashToken(rawToken).toString("hex");
}

function hashMatches(storedHex: string, candidateDigest: Buffer): boolean {
  const storedDigest = Buffer.from(storedHex, "hex");
  if (storedDigest.length !== candidateDigest.length) {
    return false;
  }
  return NodeCrypto.timingSafeEqual(storedDigest, candidateDigest);
}

function parseRecordJson(raw: string): Record<string, unknown> {
  const decoded = decodeRecordJson(raw);
  return Option.isSome(decoded) ? { ...decoded.value } : {};
}

function parseScopesJson(raw: string): ReadonlyArray<HubTokenScope> {
  const decoded = decodeScopesJson(raw);
  return Option.isSome(decoded) ? decoded.value : [];
}

function toTokenRecord(row: RawTokenRow): HubTokenRecord {
  return {
    id: row.id,
    label: row.label,
    role: row.role as T3ServerRole,
    boundEnvironmentId: row.bound_environment_id,
    scopes: parseScopesJson(row.scopes_json),
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function toEnvironmentRecord(row: RawEnvironmentRow): HubEnvironmentRecord {
  return {
    environmentId: row.environment_id,
    label: row.label,
    role: row.role as T3ServerRole,
    sandboxId: row.sandbox_id,
    sandboxName: row.sandbox_name,
    hostname: row.hostname,
    endpointUrl: row.endpoint_url,
    status: row.status as HubEnvironmentStatus,
    lastSyncedSequence: Number(row.last_synced_sequence),
    lastSeenAt: row.last_seen_at,
    registeredAt: row.registered_at,
    metadata: parseRecordJson(row.metadata_json),
  };
}

function toProjectRecord(row: RawProjectRow): HubProjectSyncRecord {
  return {
    projectId: row.project_id,
    title: row.title,
    workspaceRoot: row.workspace_root,
    repositoryKey: row.repository_key,
    updatedAt: row.updated_at,
  };
}

function toThreadSyncRecord(row: RawThreadRow): HubThreadSyncRecord {
  return {
    threadId: row.thread_id,
    projectId: row.project_id,
    title: row.title,
    status: row.status,
    model: row.model,
    providerInstanceId: row.provider_instance_id,
    branch: row.branch,
    parentThreadId: row.parent_thread_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    payload: parseRecordJson(row.payload_json),
  };
}

function toThreadSummary(row: RawThreadSummaryRow): HubThreadSummary {
  return {
    environmentId: row.environment_id,
    environmentLabel: row.environment_label,
    environmentStatus: row.environment_status as HubEnvironmentStatus,
    sandboxId: row.sandbox_id,
    sandboxName: row.sandbox_name,
    threadId: row.thread_id,
    projectId: row.project_id,
    title: row.title,
    status: row.status,
    model: row.model,
    providerInstanceId: row.provider_instance_id,
    branch: row.branch,
    parentThreadId: row.parent_thread_id,
    messageCount: Number(row.message_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function toProviderSessionRecord(row: RawProviderSessionRow): HubProviderSessionSyncRecord {
  return {
    sessionId: row.session_id,
    threadId: row.thread_id,
    providerInstanceId: row.provider_instance_id,
    driver: row.driver,
    nativeSessionId: row.native_session_id,
    status: row.status,
    updatedAt: row.updated_at,
    payload: parseRecordJson(row.payload_json),
  };
}

function toRunRecord(row: RawRunRow): HubRunSyncRecord {
  return {
    runId: row.run_id,
    threadId: row.thread_id,
    status: row.status,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    errorSummary: row.error_summary,
    payload: parseRecordJson(row.payload_json),
  };
}

function toMessageRecord(row: RawMessageRow): HubMessageSyncRecord {
  return {
    messageId: row.message_id,
    threadId: row.thread_id,
    role: row.role,
    text: row.text,
    ordinal: Number(row.ordinal),
    createdAt: row.created_at,
    payload: parseRecordJson(row.payload_json),
  };
}

function toTurnItemRecord(row: RawTurnItemRow): HubTurnItemSyncRecord {
  return {
    itemId: row.item_id,
    threadId: row.thread_id,
    runId: row.run_id,
    kind: row.kind,
    status: row.status,
    summary: row.summary,
    ordinal: Number(row.ordinal),
    updatedAt: row.updated_at,
    payload: parseRecordJson(row.payload_json),
  };
}

function toThreadEventRecord(row: RawThreadEventRow): HubThreadEventSyncRecord {
  return {
    sequence: Number(row.sequence),
    eventId: row.event_id,
    threadId: row.thread_id,
    eventType: row.event_type,
    occurredAt: row.occurred_at,
    payload: parseRecordJson(row.payload_json),
  };
}

function toSearchHit(row: RawSearchHitRow): HubSearchHit {
  return {
    environmentId: row.environment_id,
    environmentLabel: row.environment_label,
    environmentStatus: row.environment_status as HubEnvironmentStatus,
    threadId: row.thread_id,
    threadTitle: row.thread_title,
    messageId: row.message_id,
    snippet: row.snippet,
    rank: Number(row.rank),
    updatedAt: row.updated_at,
  };
}

/** Wraps each alphanumeric token in double quotes so arbitrary user text cannot break FTS5 syntax. */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  const parts = rawQuery
    .trim()
    .split(/\s+/u)
    .map((part) => part.replaceAll('"', '""'))
    .filter((part) => /[\p{L}\p{N}_]/u.test(part));
  if (parts.length === 0) {
    return null;
  }
  return parts.map((part) => `"${part}"`).join(" ");
}

function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function makeSnippet(text: string, query: string): string {
  const lowerText = text.toLowerCase();
  const lowerQuery = query.trim().toLowerCase();
  const idx = lowerQuery.length > 0 ? lowerText.indexOf(lowerQuery) : -1;
  if (idx === -1) {
    return text.length <= 160 ? text : `${text.slice(0, 157)}...`;
  }
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, idx + lowerQuery.length + 100);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < text.length ? "..." : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

export interface SessionHubStoreOptions {
  readonly now?: () => string;
}

export interface SessionHubStats {
  readonly environments: number;
  readonly online: number;
  readonly threads: number;
  readonly messages: number;
}

export type SessionHubStreamListener = (event: HubStreamEvent) => void;

/** Persistent SQLite store (WAL + FTS5) backing the central session hub. */
export class SessionHubStore {
  private readonly db: NodeSqlite.DatabaseSync;
  private readonly now: () => string;
  private readonly listeners = new Set<SessionHubStreamListener>();

  constructor(dbPath: string, options: SessionHubStoreOptions = {}) {
    // oxlint-disable-next-line effecttsgo/global-date -- Synchronous SQLite store uses wall clock unless injected.
    this.now = options.now ?? (() => new Date().toISOString());
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
    }
    try {
      this.db = new NodeSqlite.DatabaseSync(dbPath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec(SCHEMA_SQL);
    } catch (cause) {
      throw new StoreError({
        message: `Failed to initialize session hub database at ${dbPath}.`,
        cause,
      });
    }
  }

  subscribe(listener: SessionHubStreamListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: HubStreamEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must not break store commits or other listeners.
      }
    }
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (cause) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may have already rolled back on fatal error.
      }
      if (isSessionHubError(cause)) {
        throw cause;
      }
      throw new StoreError({
        message: cause instanceof Error ? cause.message : "SQLite transaction failed.",
        cause,
      });
    }
  }

  mintToken(input: HubMintTokenInput): HubMintTokenResult {
    const token = `${TOKEN_PREFIX}${NodeCrypto.randomBytes(32).toString("base64url")}`;
    const record = this.insertToken(token, input);
    return { token, record };
  }

  registerRawToken(input: HubMintTokenInput & { readonly token: string }): HubTokenRecord {
    const trimmed = input.token.trim();
    if (trimmed.length === 0) {
      throw new BadRequest({ message: "Token value must not be empty." });
    }
    const existing = this.db
      .prepare(
        `SELECT id, label, role, bound_environment_id, scopes_json, token_hash, revoked_at, created_at
         FROM hub_tokens WHERE token_hash = ?`,
      )
      .get(hashTokenHex(trimmed)) as RawTokenRow | undefined;
    if (existing !== undefined) {
      return toTokenRecord(existing);
    }
    return this.insertToken(trimmed, input);
  }

  private insertToken(rawToken: string, input: HubMintTokenInput): HubTokenRecord {
    const id = `tok_${NodeCrypto.randomBytes(16).toString("hex")}`;
    const role: T3ServerRole = input.role ?? "sandbox";
    const boundEnvironmentId = input.boundEnvironmentId ?? null;
    const scopes = [...new Set(input.scopes)];
    const createdAt = this.now();
    const tokenHash = hashTokenHex(rawToken);
    try {
      this.db
        .prepare(
          `INSERT INTO hub_tokens
           (id, label, role, bound_environment_id, scopes_json, token_hash, revoked_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          id,
          input.label,
          role,
          boundEnvironmentId,
          JSON.stringify(scopes),
          tokenHash,
          createdAt,
        );
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes("UNIQUE")) {
        throw new Conflict({ message: "Token already exists." });
      }
      throw new StoreError({ message: "Failed to persist hub token.", cause });
    }
    return {
      id,
      label: input.label,
      role,
      boundEnvironmentId,
      scopes,
      revokedAt: null,
      createdAt,
    };
  }

  verifyToken(rawToken: string): HubTokenRecord | null {
    if (rawToken.length === 0) {
      return null;
    }
    const candidateDigest = hashToken(rawToken);
    const candidateHex = candidateDigest.toString("hex");
    const row = this.db
      .prepare(
        `SELECT id, label, role, bound_environment_id, scopes_json, token_hash, revoked_at, created_at
         FROM hub_tokens WHERE token_hash = ?`,
      )
      .get(candidateHex) as RawTokenRow | undefined;
    if (row === undefined || row.revoked_at !== null) {
      return null;
    }
    if (!hashMatches(row.token_hash, candidateDigest)) {
      return null;
    }
    return toTokenRecord(row);
  }

  revokeToken(tokenId: string): HubTokenRecord {
    const now = this.now();
    const existing = this.db
      .prepare(
        `SELECT id, label, role, bound_environment_id, scopes_json, token_hash, revoked_at, created_at
         FROM hub_tokens WHERE id = ?`,
      )
      .get(tokenId) as RawTokenRow | undefined;
    if (existing === undefined) {
      throw new NotFound({ message: `Token "${tokenId}" was not found.`, resource: "token" });
    }
    const revokedAt = existing.revoked_at ?? now;
    this.db.prepare(`UPDATE hub_tokens SET revoked_at = ? WHERE id = ?`).run(revokedAt, tokenId);
    return toTokenRecord({ ...existing, revoked_at: revokedAt });
  }

  listTokens(): ReadonlyArray<HubTokenRecord> {
    const rows = this.db
      .prepare(
        `SELECT id, label, role, bound_environment_id, scopes_json, token_hash, revoked_at, created_at
         FROM hub_tokens ORDER BY created_at DESC, id ASC`,
      )
      .all() as unknown as ReadonlyArray<RawTokenRow>;
    return rows.map(toTokenRecord);
  }

  registerEnvironment(input: HubRegisterEnvironmentInput): HubEnvironmentRecord {
    const now = this.now();
    const record = this.runInTransaction(() => {
      const existing = this.getEnvironmentRow(input.environmentId);
      const sandboxId =
        input.sandboxId !== undefined ? input.sandboxId : (existing?.sandbox_id ?? null);
      const sandboxName =
        input.sandboxName !== undefined ? input.sandboxName : (existing?.sandbox_name ?? null);
      const hostname = input.hostname !== undefined ? input.hostname : (existing?.hostname ?? null);
      const endpointUrl =
        input.endpointUrl !== undefined ? input.endpointUrl : (existing?.endpoint_url ?? null);
      const metadataJson =
        input.metadata !== undefined
          ? JSON.stringify(input.metadata)
          : (existing?.metadata_json ?? "{}");

      this.db
        .prepare(
          `INSERT INTO hub_environments (
            environment_id, label, role, sandbox_id, sandbox_name, hostname, endpoint_url,
            status, last_synced_sequence, last_seen_at, registered_at, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'online', 0, ?, ?, ?)
          ON CONFLICT(environment_id) DO UPDATE SET
            label = excluded.label,
            role = excluded.role,
            sandbox_id = excluded.sandbox_id,
            sandbox_name = excluded.sandbox_name,
            hostname = excluded.hostname,
            endpoint_url = excluded.endpoint_url,
            status = 'online',
            last_seen_at = excluded.last_seen_at,
            metadata_json = excluded.metadata_json`,
        )
        .run(
          input.environmentId,
          input.label,
          input.role,
          sandboxId,
          sandboxName,
          hostname,
          endpointUrl,
          now,
          now,
          metadataJson,
        );

      const saved = this.getEnvironmentRow(input.environmentId);
      if (saved === undefined) {
        throw new StoreError({ message: `Failed to reload environment "${input.environmentId}".` });
      }
      return toEnvironmentRecord(saved);
    });

    this.emit({
      _tag: "EnvironmentUpdated",
      environment: record,
      emittedAt: now,
    });
    return record;
  }

  heartbeat(environmentId: string, input: HubHeartbeatInput = {}): HubEnvironmentRecord {
    const now = this.now();
    const record = this.runInTransaction(() => {
      const existing = this.getEnvironmentRow(environmentId);
      if (existing === undefined) {
        throw new NotFound({
          message: `Environment "${environmentId}" is not registered.`,
          resource: "environment",
        });
      }
      const status = input.status ?? "online";
      const metadataJson =
        input.metadata !== undefined ? JSON.stringify(input.metadata) : existing.metadata_json;
      this.db
        .prepare(
          `UPDATE hub_environments
           SET status = ?, last_seen_at = ?, metadata_json = ?
           WHERE environment_id = ?`,
        )
        .run(status, now, metadataJson, environmentId);
      const saved = this.getEnvironmentRow(environmentId);
      if (saved === undefined) {
        throw new StoreError({ message: `Failed to reload environment "${environmentId}".` });
      }
      return toEnvironmentRecord(saved);
    });

    this.emit({
      _tag: "EnvironmentUpdated",
      environment: record,
      emittedAt: now,
    });
    return record;
  }

  ingestSyncBatch(environmentId: string, batch: HubSyncBatchRequest): HubSyncBatchResult {
    if (batch.baseSequence > batch.throughSequence) {
      throw new BadRequest({
        message: "Sync batch baseSequence must be less than or equal to throughSequence.",
      });
    }
    const now = this.now();
    const threadIds = new Set<string>();

    const outcome = this.runInTransaction(() => {
      const existingEnv = this.getEnvironmentRow(environmentId);
      if (existingEnv === undefined) {
        throw new NotFound({
          message: `Environment "${environmentId}" is not registered.`,
          resource: "environment",
        });
      }

      let acceptedCount = 0;

      const upsertProject = this.db.prepare(
        `INSERT INTO hub_projects
         (environment_id, project_id, title, workspace_root, repository_key, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, project_id) DO UPDATE SET
           title = excluded.title,
           workspace_root = excluded.workspace_root,
           repository_key = excluded.repository_key,
           updated_at = excluded.updated_at`,
      );
      for (const project of batch.projects ?? []) {
        upsertProject.run(
          environmentId,
          project.projectId,
          project.title,
          project.workspaceRoot,
          project.repositoryKey,
          project.updatedAt,
        );
        acceptedCount += 1;
      }

      const upsertThread = this.db.prepare(
        `INSERT INTO hub_threads (
           environment_id, thread_id, project_id, title, status, model, provider_instance_id,
           branch, parent_thread_id, created_at, updated_at, deleted_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, thread_id) DO UPDATE SET
           project_id = excluded.project_id,
           title = excluded.title,
           status = excluded.status,
           model = excluded.model,
           provider_instance_id = excluded.provider_instance_id,
           branch = excluded.branch,
           parent_thread_id = excluded.parent_thread_id,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at,
           payload_json = excluded.payload_json`,
      );
      const updatedTitleThreadIds = new Set<string>();
      for (const thread of batch.threads ?? []) {
        upsertThread.run(
          environmentId,
          thread.threadId,
          thread.projectId,
          thread.title,
          thread.status,
          thread.model,
          thread.providerInstanceId,
          thread.branch,
          thread.parentThreadId,
          thread.createdAt,
          thread.updatedAt,
          thread.deletedAt,
          JSON.stringify(thread.payload),
        );
        updatedTitleThreadIds.add(thread.threadId);
        threadIds.add(thread.threadId);
        acceptedCount += 1;
      }

      const deleteFtsMessage = this.db.prepare(
        `DELETE FROM hub_messages_fts WHERE environment_id = ? AND message_id = ?`,
      );
      const deleteFtsThread = this.db.prepare(
        `DELETE FROM hub_messages_fts WHERE environment_id = ? AND thread_id = ?`,
      );
      const insertFtsMessage = this.db.prepare(
        `INSERT INTO hub_messages_fts (environment_id, thread_id, message_id, title, text)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const selectThreadTitle = this.db.prepare(
        `SELECT title FROM hub_threads WHERE environment_id = ? AND thread_id = ?`,
      );
      const selectThreadMessages = this.db.prepare(
        `SELECT message_id, text FROM hub_messages WHERE environment_id = ? AND thread_id = ?`,
      );

      for (const threadId of updatedTitleThreadIds) {
        const titleRow = selectThreadTitle.get(environmentId, threadId) as
          | { readonly title: string }
          | undefined;
        const threadTitle = titleRow?.title ?? "";
        const existingMessages = selectThreadMessages.all(
          environmentId,
          threadId,
        ) as unknown as ReadonlyArray<{ readonly message_id: string; readonly text: string }>;
        if (existingMessages.length > 0) {
          deleteFtsThread.run(environmentId, threadId);
          for (const msg of existingMessages) {
            insertFtsMessage.run(environmentId, threadId, msg.message_id, threadTitle, msg.text);
          }
        }
      }

      const upsertSession = this.db.prepare(
        `INSERT INTO hub_provider_sessions (
           environment_id, session_id, thread_id, provider_instance_id, driver,
           native_session_id, status, updated_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, session_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           provider_instance_id = excluded.provider_instance_id,
           driver = excluded.driver,
           native_session_id = excluded.native_session_id,
           status = excluded.status,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      );
      for (const session of batch.providerSessions ?? []) {
        upsertSession.run(
          environmentId,
          session.sessionId,
          session.threadId,
          session.providerInstanceId,
          session.driver,
          session.nativeSessionId,
          session.status,
          session.updatedAt,
          JSON.stringify(session.payload),
        );
        threadIds.add(session.threadId);
        acceptedCount += 1;
      }

      const upsertRun = this.db.prepare(
        `INSERT INTO hub_runs (
           environment_id, run_id, thread_id, status, started_at, completed_at,
           error_summary, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, run_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           status = excluded.status,
           started_at = excluded.started_at,
           completed_at = excluded.completed_at,
           error_summary = excluded.error_summary,
           payload_json = excluded.payload_json`,
      );
      for (const run of batch.runs ?? []) {
        upsertRun.run(
          environmentId,
          run.runId,
          run.threadId,
          run.status,
          run.startedAt,
          run.completedAt,
          run.errorSummary,
          JSON.stringify(run.payload),
        );
        threadIds.add(run.threadId);
        acceptedCount += 1;
      }

      const upsertMessage = this.db.prepare(
        `INSERT INTO hub_messages (
           environment_id, message_id, thread_id, role, text, ordinal, created_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, message_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           role = excluded.role,
           text = excluded.text,
           ordinal = excluded.ordinal,
           created_at = excluded.created_at,
           payload_json = excluded.payload_json`,
      );
      for (const message of batch.messages ?? []) {
        upsertMessage.run(
          environmentId,
          message.messageId,
          message.threadId,
          message.role,
          message.text,
          message.ordinal,
          message.createdAt,
          JSON.stringify(message.payload),
        );
        const titleRow = selectThreadTitle.get(environmentId, message.threadId) as
          | { readonly title: string }
          | undefined;
        deleteFtsMessage.run(environmentId, message.messageId);
        insertFtsMessage.run(
          environmentId,
          message.threadId,
          message.messageId,
          titleRow?.title ?? "",
          message.text,
        );
        threadIds.add(message.threadId);
        acceptedCount += 1;
      }

      const upsertTurnItem = this.db.prepare(
        `INSERT INTO hub_turn_items (
           environment_id, item_id, thread_id, run_id, kind, status, summary,
           ordinal, updated_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(environment_id, item_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           run_id = excluded.run_id,
           kind = excluded.kind,
           status = excluded.status,
           summary = excluded.summary,
           ordinal = excluded.ordinal,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      );
      for (const item of batch.turnItems ?? []) {
        upsertTurnItem.run(
          environmentId,
          item.itemId,
          item.threadId,
          item.runId,
          item.kind,
          item.status,
          item.summary,
          item.ordinal,
          item.updatedAt,
          JSON.stringify(item.payload),
        );
        threadIds.add(item.threadId);
        acceptedCount += 1;
      }

      const insertEvent = this.db.prepare(
        `INSERT OR IGNORE INTO hub_thread_events (
           environment_id, sequence, event_id, thread_id, event_type, occurred_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const event of batch.events ?? []) {
        const result = insertEvent.run(
          environmentId,
          event.sequence,
          event.eventId,
          event.threadId,
          event.eventType,
          event.occurredAt,
          JSON.stringify(event.payload),
        );
        acceptedCount += Number(result.changes);
        if (event.threadId !== null) {
          threadIds.add(event.threadId);
        }
      }

      this.db
        .prepare(
          `UPDATE hub_environments
           SET last_synced_sequence = MAX(last_synced_sequence, ?),
               last_seen_at = ?
           WHERE environment_id = ?`,
        )
        .run(batch.throughSequence, now, environmentId);

      const updated = this.getEnvironmentRow(environmentId);
      const lastSyncedSequence =
        updated !== undefined
          ? Number(updated.last_synced_sequence)
          : Math.max(Number(existingEnv.last_synced_sequence), batch.throughSequence);

      return {
        environmentId,
        acceptedCount,
        lastSyncedSequence,
      };
    });

    this.emit({
      _tag: "SyncBatchIngested",
      environmentId: outcome.environmentId,
      lastSyncedSequence: outcome.lastSyncedSequence,
      acceptedCount: outcome.acceptedCount,
      threadIds: [...threadIds].sort(),
      emittedAt: now,
    });
    return outcome;
  }

  private getEnvironmentRow(environmentId: string): RawEnvironmentRow | undefined {
    return this.db
      .prepare(
        `SELECT environment_id, label, role, sandbox_id, sandbox_name, hostname, endpoint_url,
                status, last_synced_sequence, last_seen_at, registered_at, metadata_json
         FROM hub_environments WHERE environment_id = ?`,
      )
      .get(environmentId) as RawEnvironmentRow | undefined;
  }

  listEnvironments(): ReadonlyArray<HubEnvironmentRecord> {
    const rows = this.db
      .prepare(
        `SELECT environment_id, label, role, sandbox_id, sandbox_name, hostname, endpoint_url,
                status, last_synced_sequence, last_seen_at, registered_at, metadata_json
         FROM hub_environments
         ORDER BY last_seen_at DESC, environment_id ASC`,
      )
      .all() as unknown as ReadonlyArray<RawEnvironmentRow>;
    return rows.map(toEnvironmentRecord);
  }

  getEnvironment(environmentId: string): HubEnvironmentRecord | null {
    const row = this.getEnvironmentRow(environmentId);
    return row === undefined ? null : toEnvironmentRecord(row);
  }

  listThreads(input: HubListThreadsInput = {}): HubListThreadsResult {
    const clauses: Array<string> = [];
    const params: Array<string | number> = [];

    if (!input.includeDeleted) {
      clauses.push("t.deleted_at IS NULL");
    }
    if (input.environmentId !== undefined) {
      clauses.push("t.environment_id = ?");
      params.push(input.environmentId);
    }
    if (input.projectId !== undefined) {
      clauses.push("t.project_id = ?");
      params.push(input.projectId);
    }
    if (input.status !== undefined) {
      clauses.push("t.status = ?");
      params.push(input.status);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(input.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const offset = input.offset ?? 0;

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM hub_threads AS t ${whereSql}`)
      .get(...params) as { readonly count: number };

    const rows = this.db
      .prepare(
        `SELECT
           t.environment_id,
           e.label AS environment_label,
           e.status AS environment_status,
           e.sandbox_id,
           e.sandbox_name,
           t.thread_id,
           t.project_id,
           t.title,
           t.status,
           t.model,
           t.provider_instance_id,
           t.branch,
           t.parent_thread_id,
           (SELECT COUNT(*) FROM hub_messages AS m
            WHERE m.environment_id = t.environment_id AND m.thread_id = t.thread_id) AS message_count,
           t.created_at,
           t.updated_at,
           t.deleted_at
         FROM hub_threads AS t
         JOIN hub_environments AS e ON e.environment_id = t.environment_id
         ${whereSql}
         ORDER BY t.updated_at DESC, t.thread_id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as ReadonlyArray<RawThreadSummaryRow>;

    return {
      threads: rows.map(toThreadSummary),
      total: Number(totalRow.count),
    };
  }

  getThreadDetail(environmentId: string, threadId: string): HubThreadDetail | null {
    const envRow = this.getEnvironmentRow(environmentId);
    if (envRow === undefined) {
      return null;
    }
    const threadRow = this.db
      .prepare(
        `SELECT
           t.environment_id,
           e.label AS environment_label,
           e.status AS environment_status,
           e.sandbox_id,
           e.sandbox_name,
           t.thread_id,
           t.project_id,
           t.title,
           t.status,
           t.model,
           t.provider_instance_id,
           t.branch,
           t.parent_thread_id,
           (SELECT COUNT(*) FROM hub_messages AS m
            WHERE m.environment_id = t.environment_id AND m.thread_id = t.thread_id) AS message_count,
           t.created_at,
           t.updated_at,
           t.deleted_at
         FROM hub_threads AS t
         JOIN hub_environments AS e ON e.environment_id = t.environment_id
         WHERE t.environment_id = ? AND t.thread_id = ?`,
      )
      .get(environmentId, threadId) as RawThreadSummaryRow | undefined;
    if (threadRow === undefined) {
      return null;
    }

    const providerSessions = this.db
      .prepare(
        `SELECT session_id, thread_id, provider_instance_id, driver, native_session_id,
                status, updated_at, payload_json
         FROM hub_provider_sessions
         WHERE environment_id = ? AND thread_id = ?
         ORDER BY updated_at DESC, session_id ASC`,
      )
      .all(environmentId, threadId) as unknown as ReadonlyArray<RawProviderSessionRow>;

    const runs = this.db
      .prepare(
        `SELECT run_id, thread_id, status, started_at, completed_at, error_summary, payload_json
         FROM hub_runs
         WHERE environment_id = ? AND thread_id = ?
         ORDER BY COALESCE(started_at, '') ASC, run_id ASC`,
      )
      .all(environmentId, threadId) as unknown as ReadonlyArray<RawRunRow>;

    const messages = this.db
      .prepare(
        `SELECT message_id, thread_id, role, text, ordinal, created_at, payload_json
         FROM hub_messages
         WHERE environment_id = ? AND thread_id = ?
         ORDER BY ordinal ASC, created_at ASC, message_id ASC`,
      )
      .all(environmentId, threadId) as unknown as ReadonlyArray<RawMessageRow>;

    const turnItems = this.db
      .prepare(
        `SELECT item_id, thread_id, run_id, kind, status, summary, ordinal, updated_at, payload_json
         FROM hub_turn_items
         WHERE environment_id = ? AND thread_id = ?
         ORDER BY ordinal ASC, updated_at ASC, item_id ASC`,
      )
      .all(environmentId, threadId) as unknown as ReadonlyArray<RawTurnItemRow>;

    const events = this.db
      .prepare(
        `SELECT sequence, event_id, thread_id, event_type, occurred_at, payload_json
         FROM hub_thread_events
         WHERE environment_id = ? AND thread_id = ?
         ORDER BY sequence ASC`,
      )
      .all(environmentId, threadId) as unknown as ReadonlyArray<RawThreadEventRow>;

    return {
      environment: toEnvironmentRecord(envRow),
      thread: toThreadSummary(threadRow),
      providerSessions: providerSessions.map(toProviderSessionRecord),
      runs: runs.map(toRunRecord),
      messages: messages.map(toMessageRecord),
      turnItems: turnItems.map(toTurnItemRecord),
      events: events.map(toThreadEventRecord),
    };
  }

  searchThreadsAndMessages(input: HubSearchQuery): HubSearchResult {
    const limit = Math.min(input.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
    const hits: Array<HubSearchHit> = [];
    const seenThreads = new Set<string>();
    const seenMessages = new Set<string>();
    const ftsQuery = buildSafeFtsQuery(input.query);

    if (ftsQuery !== null) {
      const envFilterSql = input.environmentId !== undefined ? "AND f.environment_id = ?" : "";
      const params: Array<string | number> = [ftsQuery];
      if (input.environmentId !== undefined) {
        params.push(input.environmentId);
      }
      params.push(limit);

      try {
        const rows = this.db
          .prepare(
            `SELECT
               f.environment_id,
               e.label AS environment_label,
               e.status AS environment_status,
               f.thread_id,
               COALESCE(t.title, f.title) AS thread_title,
               f.message_id,
               snippet(hub_messages_fts, 4, '[', ']', '...', 24) AS snippet,
               bm25(hub_messages_fts) AS rank,
               COALESCE(t.updated_at, m.created_at, e.last_seen_at) AS updated_at
             FROM hub_messages_fts AS f
             JOIN hub_environments AS e ON e.environment_id = f.environment_id
             LEFT JOIN hub_threads AS t
               ON t.environment_id = f.environment_id AND t.thread_id = f.thread_id
             LEFT JOIN hub_messages AS m
               ON m.environment_id = f.environment_id AND m.message_id = f.message_id
             WHERE hub_messages_fts MATCH ?
               AND t.deleted_at IS NULL
               ${envFilterSql}
             ORDER BY bm25(hub_messages_fts) ASC, updated_at DESC
             LIMIT ?`,
          )
          .all(...params) as unknown as ReadonlyArray<RawSearchHitRow>;

        for (const row of rows) {
          const hit = toSearchHit(row);
          hits.push(hit);
          seenThreads.add(`${hit.environmentId}\0${hit.threadId}`);
          if (hit.messageId !== null) {
            seenMessages.add(`${hit.environmentId}\0${hit.messageId}`);
          }
        }
      } catch {
        // Fall back to LIKE search below if FTS rejects an unusual query string.
      }
    }

    const likePattern = `%${escapeLikePattern(input.query.trim())}%`;
    const envClause = input.environmentId !== undefined ? "AND t.environment_id = ?" : "";

    if (hits.length < limit) {
      const titleParams: Array<string | number> = [likePattern];
      if (input.environmentId !== undefined) {
        titleParams.push(input.environmentId);
      }
      titleParams.push(limit);

      const titleRows = this.db
        .prepare(
          `SELECT
             t.environment_id,
             e.label AS environment_label,
             e.status AS environment_status,
             t.thread_id,
             t.title AS thread_title,
             NULL AS message_id,
             t.title AS snippet,
             0 AS rank,
             t.updated_at
           FROM hub_threads AS t
           JOIN hub_environments AS e ON e.environment_id = t.environment_id
           WHERE t.deleted_at IS NULL
             AND t.title LIKE ? ESCAPE '\\'
             ${envClause}
           ORDER BY t.updated_at DESC
           LIMIT ?`,
        )
        .all(...titleParams) as unknown as ReadonlyArray<RawSearchHitRow>;

      for (const row of titleRows) {
        if (hits.length >= limit) {
          break;
        }
        const threadKey = `${row.environment_id}\0${row.thread_id}`;
        if (!seenThreads.has(threadKey)) {
          seenThreads.add(threadKey);
          hits.push(toSearchHit(row));
        }
      }
    }

    if (hits.length < limit && (ftsQuery === null || hits.length === 0)) {
      const msgEnvClause = input.environmentId !== undefined ? "AND m.environment_id = ?" : "";
      const msgParams: Array<string | number> = [likePattern];
      if (input.environmentId !== undefined) {
        msgParams.push(input.environmentId);
      }
      msgParams.push(limit);

      const msgRows = this.db
        .prepare(
          `SELECT
             m.environment_id,
             e.label AS environment_label,
             e.status AS environment_status,
             m.thread_id,
             COALESCE(t.title, '') AS thread_title,
             m.message_id,
             m.text AS snippet,
             0 AS rank,
             COALESCE(t.updated_at, m.created_at) AS updated_at
           FROM hub_messages AS m
           JOIN hub_environments AS e ON e.environment_id = m.environment_id
           LEFT JOIN hub_threads AS t
             ON t.environment_id = m.environment_id AND t.thread_id = m.thread_id
           WHERE t.deleted_at IS NULL
             AND m.text LIKE ? ESCAPE '\\'
             ${msgEnvClause}
           ORDER BY m.created_at DESC
           LIMIT ?`,
        )
        .all(...msgParams) as unknown as ReadonlyArray<RawSearchHitRow>;

      for (const row of msgRows) {
        if (hits.length >= limit) {
          break;
        }
        const messageKey = `${row.environment_id}\0${row.message_id ?? ""}`;
        if (!seenMessages.has(messageKey)) {
          seenMessages.add(messageKey);
          hits.push({
            ...toSearchHit(row),
            snippet: makeSnippet(row.snippet, input.query),
          });
        }
      }
    }

    return { hits };
  }

  exportEnvironmentBundle(environmentId: string): HubExportBundle {
    const envRow = this.getEnvironmentRow(environmentId);
    if (envRow === undefined) {
      throw new NotFound({
        message: `Environment "${environmentId}" was not found.`,
        resource: "environment",
      });
    }

    const projects = this.db
      .prepare(
        `SELECT project_id, title, workspace_root, repository_key, updated_at
         FROM hub_projects WHERE environment_id = ? ORDER BY project_id ASC`,
      )
      .all(environmentId) as unknown as ReadonlyArray<RawProjectRow>;

    const threads = this.db
      .prepare(
        `SELECT thread_id, project_id, title, status, model, provider_instance_id,
                branch, parent_thread_id, created_at, updated_at, deleted_at, payload_json
         FROM hub_threads WHERE environment_id = ? ORDER BY updated_at DESC, thread_id ASC`,
      )
      .all(environmentId) as unknown as ReadonlyArray<RawThreadRow>;

    const providerSessions = this.db
      .prepare(
        `SELECT session_id, thread_id, provider_instance_id, driver, native_session_id,
                status, updated_at, payload_json
         FROM hub_provider_sessions WHERE environment_id = ? ORDER BY updated_at DESC, session_id ASC`,
      )
      .all(environmentId) as unknown as ReadonlyArray<RawProviderSessionRow>;

    const runs = this.db
      .prepare(
        `SELECT run_id, thread_id, status, started_at, completed_at, error_summary, payload_json
         FROM hub_runs WHERE environment_id = ? ORDER BY COALESCE(started_at, '') ASC, run_id ASC`,
      )
      .all(environmentId) as unknown as ReadonlyArray<RawRunRow>;

    const messages = this.db
      .prepare(
        `SELECT message_id, thread_id, role, text, ordinal, created_at, payload_json
         FROM hub_messages WHERE environment_id = ? ORDER BY thread_id ASC, ordinal ASC, message_id ASC`,
      )
      .all(environmentId) as unknown as ReadonlyArray<RawMessageRow>;

    const turnItems = this.db
      .prepare(
        `SELECT item_id, thread_id, run_id, kind, status, summary, ordinal, updated_at, payload_json
         FROM hub_turn_items WHERE environment_id = ? ORDER BY thread_id ASC, ordinal ASC, item_id ASC`,
      )
      .all(environmentId) as unknown as ReadonlyArray<RawTurnItemRow>;

    const events = this.db
      .prepare(
        `SELECT sequence, event_id, thread_id, event_type, occurred_at, payload_json
         FROM hub_thread_events WHERE environment_id = ? ORDER BY sequence ASC`,
      )
      .all(environmentId) as unknown as ReadonlyArray<RawThreadEventRow>;

    return {
      exportedAt: this.now(),
      environment: toEnvironmentRecord(envRow),
      projects: projects.map(toProjectRecord),
      threads: threads.map(toThreadSyncRecord),
      providerSessions: providerSessions.map(toProviderSessionRecord),
      runs: runs.map(toRunRecord),
      messages: messages.map(toMessageRecord),
      turnItems: turnItems.map(toTurnItemRecord),
      events: events.map(toThreadEventRecord),
    };
  }

  getStats(): SessionHubStats {
    const envRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'online' THEN 1 ELSE 0 END), 0) AS online
         FROM hub_environments`,
      )
      .get() as { readonly total: number; readonly online: number };
    const threadRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM hub_threads WHERE deleted_at IS NULL`)
      .get() as { readonly total: number };
    const messageRow = this.db.prepare(`SELECT COUNT(*) AS total FROM hub_messages`).get() as {
      readonly total: number;
    };
    return {
      environments: Number(envRow.total),
      online: Number(envRow.online),
      threads: Number(threadRow.total),
      messages: Number(messageRow.total),
    };
  }

  close(): void {
    this.listeners.clear();
    this.db.close();
  }
}

export class SessionHubStoreService extends Context.Service<
  SessionHubStoreService,
  SessionHubStore
>()("@t3tools/session-hub/store/SessionHubStoreService") {}
