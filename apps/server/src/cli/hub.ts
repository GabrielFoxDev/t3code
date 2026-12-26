import {
  HubTokenScope,
  T3ServerRole,
  type HubTokenScope as HubTokenScopeType,
} from "@t3tools/contracts";
import { HubSyncClient, startStandaloneSessionHub } from "@t3tools/session-hub";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { DEFAULT_PORT } from "../config.ts";
import { expandHomePath, resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./serverFlags.ts";

const PortSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }));
const PositiveIntSchema = Schema.Int.check(Schema.isGreaterThan(0));
const encodePrettyJson = Schema.encodeUnknownEffect(fromJsonStringPretty(Schema.Unknown));

class HubCliError extends Schema.TaggedError<HubCliError>()("HubCliError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const toHubCliError = (cause: unknown) =>
  new HubCliError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

const tryHubPromise = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: toHubCliError,
  });

const printJson = (value: unknown) =>
  encodePrettyJson(value).pipe(
    Effect.mapError(toHubCliError),
    Effect.flatMap((json) => Console.log(json)),
  );

const EnvHubCliConfig = Config.all({
  hubUrl: Config.String("T3CODE_HUB_URL").pipe(Config.option, Config.map(Option.getOrUndefined)),
  hubToken: Config.Redacted("T3CODE_HUB_TOKEN").pipe(
    Config.map((value) => Redacted.value(value)),
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  adminToken: Config.Redacted("T3CODE_HUB_ADMIN_TOKEN").pipe(
    Config.map((value) => Redacted.value(value)),
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
});

const hubUrlFlag = Flag.String("hub-url").pipe(
  Flag.withDescription("Central session hub base URL (defaults to T3CODE_HUB_URL or loopback)."),
  Flag.optional,
);

const tokenFlag = Flag.String("token").pipe(
  Flag.withDescription(
    "Bearer token for authenticating with the hub (defaults to T3CODE_HUB_TOKEN).",
  ),
  Flag.optional,
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output."),
  Flag.withDefault(false),
);

const envIdFlag = Flag.String("env-id").pipe(
  Flag.withDescription("Filter or bind to a specific environment ID."),
  Flag.optional,
);

const resolveHubClient = Effect.fn("cli.hub.resolveClient")(function* (flags: {
  readonly hubUrl: Option.Option<string>;
  readonly token: Option.Option<string>;
}) {
  const env = yield* EnvHubCliConfig;
  const hubUrl = (
    Option.getOrUndefined(flags.hubUrl) ??
    env.hubUrl ??
    `http://127.0.0.1:${DEFAULT_PORT}`
  ).trim();
  const token = (Option.getOrUndefined(flags.token) ?? env.hubToken ?? "").trim();
  return new HubSyncClient({
    hubUrl,
    token,
    environmentId: "cli",
    label: "t3-cli",
    role: "standalone",
  });
});

const hubStartCommand = Command.make("start", {
  host: Flag.String("host").pipe(
    Flag.withDescription("Host/interface to bind for the standalone hub."),
    Flag.withDefault("127.0.0.1"),
  ),
  port: Flag.Int("port").pipe(
    Flag.withSchema(PortSchema),
    Flag.withDescription("TCP port for the standalone hub."),
    Flag.withDefault(3780),
  ),
  dataDir: Flag.String("data-dir").pipe(
    Flag.withDescription("Directory storing hub.sqlite (defaults to <baseDir>/userdata)."),
    Flag.optional,
  ),
  baseDir: baseDirFlag,
  bootstrapAdminToken: Flag.String("bootstrap-admin-token").pipe(
    Flag.withDescription("Explicit admin bearer token to register on startup."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Run a standalone central session hub HTTP server until SIGINT/SIGTERM."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const env = yield* EnvHubCliConfig;
      const baseDir = yield* resolveBaseDir(Option.getOrUndefined(flags.baseDir));
      const dataDir = Option.isSome(flags.dataDir)
        ? path.resolve(yield* expandHomePath(flags.dataDir.value))
        : path.join(baseDir, "userdata");
      const bootstrapToken = Option.getOrUndefined(flags.bootstrapAdminToken) ?? env.adminToken;

      const hub = yield* tryHubPromise(() =>
        startStandaloneSessionHub({
          host: flags.host,
          port: flags.port,
          dataDir,
          ...(bootstrapToken !== undefined && bootstrapToken.trim().length > 0
            ? { bootstrapAdminToken: bootstrapToken.trim() }
            : {}),
        }),
      );

      yield* Console.log(`Central session hub listening at ${hub.url}`);
      yield* Console.log(`Database: ${path.join(dataDir, "hub.sqlite")}`);
      if (hub.adminToken !== null) {
        yield* Console.log(`Admin token: ${hub.adminToken}`);
      }

      yield* Effect.callback<void>((resume) => {
        const onSignal = () => {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
          resume(Effect.void);
        };
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
        return Effect.sync(() => {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
        });
      }).pipe(Effect.ensuring(Effect.promise(() => hub.close())));
    }),
  ),
);

const hubStatusCommand = Command.make("status", {
  hubUrl: hubUrlFlag,
  token: tokenFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show central session hub health and environment summary."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const client = yield* resolveHubClient(flags);
      const health = yield* tryHubPromise(() => client.health());
      if (flags.json) {
        yield* printJson(health);
        return;
      }
      yield* Console.log(
        `ok=${health.ok} environments=${health.environments} threads=${health.threads}`,
      );
    }),
  ),
);

const hubTokenMintCommand = Command.make("mint", {
  label: Flag.String("label").pipe(Flag.withDescription("Human-readable token label.")),
  scope: Flag.Literals("scope", HubTokenScope.literals).pipe(
    Flag.withDescription("Token scope (repeatable: sync:write, hub:read, hub:admin)."),
    Flag.atLeast(0),
  ),
  envId: envIdFlag,
  role: Flag.Literals("role", T3ServerRole.literals).pipe(
    Flag.withDescription("Role associated with this token."),
    Flag.optional,
  ),
  hubUrl: hubUrlFlag,
  token: tokenFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Mint a new central session hub bearer token."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const client = yield* resolveHubClient(flags);
      const scopes: ReadonlyArray<HubTokenScopeType> =
        flags.scope.length > 0 ? flags.scope : ["sync:write"];
      const envId = Option.getOrUndefined(flags.envId);
      const role = Option.getOrUndefined(flags.role);
      const result = yield* tryHubPromise(() =>
        client.mintToken({
          label: flags.label,
          scopes,
          ...(envId !== undefined ? { boundEnvironmentId: envId } : {}),
          ...(role !== undefined ? { role } : {}),
        }),
      );
      if (flags.json) {
        yield* printJson(result);
        return;
      }
      yield* Console.log(`id=${result.record.id} token=${result.token}`);
    }),
  ),
);

const hubTokenListCommand = Command.make("list", {
  hubUrl: hubUrlFlag,
  token: tokenFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List central session hub tokens (hashes are never returned)."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const client = yield* resolveHubClient(flags);
      const tokens = yield* tryHubPromise(() => client.listTokens());
      if (flags.json) {
        yield* printJson({ tokens });
        return;
      }
      if (tokens.length === 0) {
        yield* Console.log("No tokens found.");
        return;
      }
      for (const entry of tokens) {
        const status = entry.revokedAt === null ? "active" : `revoked:${entry.revokedAt}`;
        const bound = entry.boundEnvironmentId ?? "*";
        yield* Console.log(
          `${entry.id}\t${entry.label}\t${entry.role}\t${bound}\t${entry.scopes.join(",")}\t${status}`,
        );
      }
    }),
  ),
);

const hubTokenRevokeCommand = Command.make("revoke", {
  tokenId: Argument.String("tokenId").pipe(Argument.withDescription("ID of the token to revoke.")),
  hubUrl: hubUrlFlag,
  token: tokenFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Revoke a central session hub bearer token."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const client = yield* resolveHubClient(flags);
      const record = yield* tryHubPromise(() => client.revokeToken(flags.tokenId));
      if (flags.json) {
        yield* printJson(record);
        return;
      }
      yield* Console.log(`Revoked token ${record.id} (${record.label})`);
    }),
  ),
);

const hubTokenCommand = Command.make("token").pipe(
  Command.withDescription("Manage central session hub bearer tokens."),
  Command.withSubcommands([hubTokenMintCommand, hubTokenListCommand, hubTokenRevokeCommand]),
);

const hubSandboxesCommand = Command.make("sandboxes", {
  hubUrl: hubUrlFlag,
  token: tokenFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List environments and sandboxes registered in the central hub."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const client = yield* resolveHubClient(flags);
      const environments = yield* tryHubPromise(() => client.listEnvironments());
      if (flags.json) {
        yield* printJson({ environments });
        return;
      }
      if (environments.length === 0) {
        yield* Console.log("No environments registered.");
        return;
      }
      for (const env of environments) {
        yield* Console.log(
          `${env.environmentId}\t${env.label}\t${env.role}\t${env.status}\tseq=${env.lastSyncedSequence}`,
        );
      }
    }),
  ),
);

const hubThreadsCommand = Command.make("threads", {
  hubUrl: hubUrlFlag,
  token: tokenFlag,
  envId: envIdFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List threads indexed by the central session hub."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const client = yield* resolveHubClient(flags);
      const environmentId = Option.getOrUndefined(flags.envId);
      const result = yield* tryHubPromise(() =>
        client.listThreads(environmentId !== undefined ? { environmentId } : {}),
      );
      if (flags.json) {
        yield* printJson(result);
        return;
      }
      if (result.threads.length === 0) {
        yield* Console.log("No threads found.");
        return;
      }
      for (const thread of result.threads) {
        yield* Console.log(
          `${thread.environmentId}\t${thread.threadId}\t${thread.status}\t${thread.title}`,
        );
      }
    }),
  ),
);

const hubSearchCommand = Command.make("search", {
  query: Argument.String("query").pipe(Argument.withDescription("Search query text.")),
  hubUrl: hubUrlFlag,
  token: tokenFlag,
  envId: envIdFlag,
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(PositiveIntSchema),
    Flag.withDescription("Maximum number of hits to return."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Full-text search across threads and messages in the central hub."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const client = yield* resolveHubClient(flags);
      const environmentId = Option.getOrUndefined(flags.envId);
      const limit = Option.getOrUndefined(flags.limit);
      const result = yield* tryHubPromise(() =>
        client.search({
          query: flags.query,
          ...(environmentId !== undefined ? { environmentId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
      if (flags.json) {
        yield* printJson(result);
        return;
      }
      if (result.hits.length === 0) {
        yield* Console.log("No matches found.");
        return;
      }
      for (const hit of result.hits) {
        yield* Console.log(
          `${hit.environmentId}\t${hit.threadId}\t${hit.threadTitle}\t${hit.snippet}`,
        );
      }
    }),
  ),
);

/** CLI command group for operating and querying the central session hub (`t3 hub`). */
export const hubCommand = Command.make("hub").pipe(
  Command.withDescription("Run and query the central session hub."),
  Command.withSubcommands([
    hubStartCommand,
    hubStatusCommand,
    hubTokenCommand,
    hubSandboxesCommand,
    hubThreadsCommand,
    hubSearchCommand,
  ]),
);
