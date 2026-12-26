import {
  DEFAULT_CENTRAL_HUB_CONFIG,
  settingsSecretLiteral,
  type CentralHubConfig,
  type CentralHubMode,
  type HubEnvironmentRecord,
  type HubEnvironmentStatus,
  type HubExportBundle,
  type HubListThreadsInput,
  type HubListThreadsResult,
  type HubMintTokenInput,
  type HubMintTokenResult,
  type HubSearchQuery,
  type HubSearchResult,
  type HubStatusResult,
  type HubThreadDetail,
  type HubTokenRecord,
  type T3ServerRole,
} from "@t3tools/contracts";
import {
  BadRequest,
  HubSyncClient,
  SessionHubStore,
  StoreError,
  createSessionHubHttpHandler,
  isSessionHubError,
  type SessionHubError,
  type SessionHubHttpHandler,
} from "@t3tools/session-hub";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";

/** Optional override for hub fetch requests in tests. */
export const CentralHubFetchOverride = Context.Reference<typeof globalThis.fetch | undefined>(
  "t3/hub/CentralHubServerService/FetchOverride",
  { defaultValue: () => undefined },
);

/** Optional override for the embedded hub SQLite path in tests. */
export const CentralHubDbPathOverride = Context.Reference<string | undefined>(
  "t3/hub/CentralHubServerService/DbPathOverride",
  { defaultValue: () => undefined },
);

export interface CentralHubServerServiceShape {
  readonly isEnabled: boolean;
  readonly isEmbedded: boolean;
  readonly mode: CentralHubMode;
  readonly role: T3ServerRole;
  readonly store: SessionHubStore | null;
  readonly handleHttpRequest: SessionHubHttpHandler;
  readonly getEffectiveHubUrl: () => string | null;
  readonly getRemoteClient: () => HubSyncClient | null;
  readonly mintToken: (
    input: HubMintTokenInput,
  ) => Effect.Effect<HubMintTokenResult, SessionHubError>;
  readonly revokeToken: (tokenId: string) => Effect.Effect<HubTokenRecord, SessionHubError>;
  readonly listTokens: () => Effect.Effect<ReadonlyArray<HubTokenRecord>, SessionHubError>;
  readonly mintSandboxSyncToken: (
    environmentId: string,
    sandboxName: string,
  ) => Effect.Effect<HubMintTokenResult, SessionHubError>;
  readonly status: () => Effect.Effect<HubStatusResult, SessionHubError>;
  readonly listEnvironments: () => Effect.Effect<
    ReadonlyArray<HubEnvironmentRecord>,
    SessionHubError
  >;
  readonly listThreads: (
    input?: HubListThreadsInput,
  ) => Effect.Effect<HubListThreadsResult, SessionHubError>;
  readonly getThread: (
    environmentId: string,
    threadId: string,
  ) => Effect.Effect<HubThreadDetail | null, SessionHubError>;
  readonly search: (query: HubSearchQuery) => Effect.Effect<HubSearchResult, SessionHubError>;
  readonly exportEnvironment: (
    environmentId: string,
  ) => Effect.Effect<HubExportBundle, SessionHubError>;
  readonly reportEnvironmentStatus: (
    environmentId: string,
    status: HubEnvironmentStatus,
    metadata?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<HubEnvironmentRecord | null, SessionHubError>;
}

/** Manages the embedded central session hub SQLite store or delegates queries to a remote hub. */
export class CentralHubServerService extends Context.Service<
  CentralHubServerService,
  CentralHubServerServiceShape
>()("t3/hub/CentralHubServerService") {}

const normalizeHubUrl = (raw: string | undefined): string | null => {
  if (raw === undefined) return null;
  const trimmed = raw.trim().replace(/\/+$/u, "");
  return trimmed.length > 0 ? trimmed : null;
};

const toSessionHubError = (cause: unknown): SessionHubError => {
  if (isSessionHubError(cause)) {
    return cause;
  }
  return new StoreError({
    message: cause instanceof Error ? cause.message : "Central session hub operation failed.",
    cause,
  });
};

const callHub = <A>(operation: () => A | Promise<A>): Effect.Effect<A, SessionHubError> =>
  Effect.tryPromise({
    try: async () => await operation(),
    catch: toSessionHubError,
  });

const readHubSettings = Effect.gen(function* () {
  const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (Option.isNone(settingsService)) {
    return DEFAULT_CENTRAL_HUB_CONFIG;
  }
  return yield* settingsService.value.getSettings.pipe(
    Effect.map((settings) => settings.centralHub),
    Effect.orElseSucceed(() => DEFAULT_CENTRAL_HUB_CONFIG),
  );
});

const resolveMode = (
  config: ServerConfig.ServerConfig["Service"],
  settings: CentralHubConfig,
): CentralHubMode => {
  if (
    config.role === "orchestrator" ||
    config.enableEmbeddedHub === true ||
    settings.mode === "embedded"
  ) {
    return "embedded";
  }
  const configuredRemoteUrl = normalizeHubUrl(config.hubUrl) ?? normalizeHubUrl(settings.hubUrl);
  if (settings.mode === "remote" || configuredRemoteUrl !== null) {
    return "remote";
  }
  return "disabled";
};

const resolveToken = (
  config: ServerConfig.ServerConfig["Service"],
  settings: CentralHubConfig,
): string => {
  const configToken = config.hubToken?.trim();
  if (configToken !== undefined && configToken.length > 0) {
    return configToken;
  }
  return settingsSecretLiteral(settings.hubToken).trim();
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const settings = yield* readHubSettings;
  const fetchOverride = yield* CentralHubFetchOverride;
  const dbPathOverride = yield* CentralHubDbPathOverride;

  const role: T3ServerRole = config.role ?? "standalone";
  const mode = resolveMode(config, settings);
  const isEmbedded = mode === "embedded";
  const isEnabled = mode !== "disabled";

  const configuredRemoteUrl = normalizeHubUrl(config.hubUrl) ?? normalizeHubUrl(settings.hubUrl);
  const effectiveHubUrl =
    configuredRemoteUrl ?? (isEmbedded ? `http://127.0.0.1:${config.port}` : null);
  const configuredToken = resolveToken(config, settings);

  let store: SessionHubStore | null = null;
  let httpHandler: SessionHubHttpHandler | null = null;

  if (isEmbedded) {
    const dbPath = dbPathOverride ?? path.join(config.stateDir, "hub.sqlite");
    const opened = yield* Effect.acquireRelease(
      Effect.try({
        try: () => new SessionHubStore(dbPath),
        catch: toSessionHubError,
      }),
      (instance) =>
        Effect.sync(() => {
          instance.close();
        }),
    );
    store = opened;
    httpHandler = createSessionHubHttpHandler(opened);
  }

  const remoteClient =
    !isEmbedded && configuredRemoteUrl !== null
      ? new HubSyncClient({
          hubUrl: configuredRemoteUrl,
          token: configuredToken,
          environmentId: config.sandboxId ?? "hub-admin",
          label: config.sandboxName ?? "T3 Server",
          role,
          ...(fetchOverride !== undefined ? { fetchImpl: fetchOverride } : {}),
        })
      : null;

  const disabledError = () =>
    Effect.fail(
      new BadRequest({
        message: "Central session hub is disabled.",
      }),
    );

  const handleHttpRequest: SessionHubHttpHandler = async (req, res) => {
    if (httpHandler === null) {
      return false;
    }
    return httpHandler(req, res);
  };

  const mintToken = (
    input: HubMintTokenInput,
  ): Effect.Effect<HubMintTokenResult, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => targetStore.mintToken(input));
    }
    if (remoteClient !== null) {
      return callHub(() => remoteClient.mintToken(input));
    }
    return disabledError();
  };

  const revokeToken = (tokenId: string): Effect.Effect<HubTokenRecord, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => targetStore.revokeToken(tokenId));
    }
    if (remoteClient !== null) {
      return callHub(() => remoteClient.revokeToken(tokenId));
    }
    return disabledError();
  };

  const listTokens = (): Effect.Effect<ReadonlyArray<HubTokenRecord>, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => targetStore.listTokens());
    }
    if (remoteClient !== null) {
      return callHub(() => remoteClient.listTokens());
    }
    return disabledError();
  };

  const mintSandboxSyncToken = (
    environmentId: string,
    sandboxName: string,
  ): Effect.Effect<HubMintTokenResult, SessionHubError> =>
    mintToken({
      label: `sandbox:${sandboxName}`,
      role: "sandbox",
      boundEnvironmentId: environmentId,
      scopes: ["sync:write"],
    });

  const status = (): Effect.Effect<HubStatusResult, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => {
        const stats = targetStore.getStats();
        return {
          enabled: true,
          mode,
          hubUrl: effectiveHubUrl,
          role,
          environmentCount: stats.environments,
          onlineCount: stats.online,
          threadCount: stats.threads,
        };
      });
    }
    if (remoteClient !== null) {
      return callHub(async () => {
        const [health, environments] = await Promise.all([
          remoteClient.health(),
          remoteClient.listEnvironments().catch(() => null),
        ]);
        const onlineCount =
          environments !== null ? environments.filter((env) => env.status === "online").length : 0;
        return {
          enabled: true,
          mode,
          hubUrl: effectiveHubUrl,
          role,
          environmentCount: health.environments,
          onlineCount,
          threadCount: health.threads,
        };
      });
    }
    return Effect.succeed({
      enabled: false,
      mode: "disabled",
      hubUrl: null,
      role,
      environmentCount: 0,
      onlineCount: 0,
      threadCount: 0,
    });
  };

  const listEnvironments = (): Effect.Effect<
    ReadonlyArray<HubEnvironmentRecord>,
    SessionHubError
  > => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => targetStore.listEnvironments());
    }
    if (remoteClient !== null) {
      return callHub(() => remoteClient.listEnvironments());
    }
    return disabledError();
  };

  const listThreads = (
    input: HubListThreadsInput = {},
  ): Effect.Effect<HubListThreadsResult, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => targetStore.listThreads(input));
    }
    if (remoteClient !== null) {
      return callHub(() => remoteClient.listThreads(input));
    }
    return disabledError();
  };

  const getThread = (
    environmentId: string,
    threadId: string,
  ): Effect.Effect<HubThreadDetail | null, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => targetStore.getThreadDetail(environmentId, threadId));
    }
    if (remoteClient !== null) {
      return callHub(() => remoteClient.getThread(environmentId, threadId)).pipe(
        Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
      );
    }
    return disabledError();
  };

  const search = (query: HubSearchQuery): Effect.Effect<HubSearchResult, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => targetStore.searchThreadsAndMessages(query));
    }
    if (remoteClient !== null) {
      return callHub(() => remoteClient.search(query));
    }
    return disabledError();
  };

  const exportEnvironment = (
    environmentId: string,
  ): Effect.Effect<HubExportBundle, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => targetStore.exportEnvironmentBundle(environmentId));
    }
    if (remoteClient !== null) {
      return callHub(() => remoteClient.exportEnvironment(environmentId));
    }
    return disabledError();
  };

  const reportEnvironmentStatus = (
    environmentId: string,
    envStatus: HubEnvironmentStatus,
    metadata?: Readonly<Record<string, unknown>>,
  ): Effect.Effect<HubEnvironmentRecord | null, SessionHubError> => {
    if (store !== null) {
      const targetStore = store;
      return callHub(() => {
        if (targetStore.getEnvironment(environmentId) === null) {
          return null;
        }
        return targetStore.heartbeat(environmentId, {
          status: envStatus,
          ...(metadata !== undefined ? { metadata } : {}),
        });
      });
    }
    if (remoteClient !== null) {
      const envClient = new HubSyncClient({
        hubUrl: configuredRemoteUrl!,
        token: configuredToken,
        environmentId,
        label: environmentId,
        role: "sandbox",
        ...(fetchOverride !== undefined ? { fetchImpl: fetchOverride } : {}),
      });
      return callHub(() => envClient.heartbeat(envStatus, metadata)).pipe(
        Effect.catchTags({ NotFound: () => Effect.succeed(null) }),
      );
    }
    return Effect.succeed(null);
  };

  return CentralHubServerService.of({
    isEnabled,
    isEmbedded,
    mode,
    role,
    store,
    handleHttpRequest,
    getEffectiveHubUrl: () => effectiveHubUrl,
    getRemoteClient: () => remoteClient,
    mintToken,
    revokeToken,
    listTokens,
    mintSandboxSyncToken,
    status,
    listEnvironments,
    listThreads,
    getThread,
    search,
    exportEnvironment,
    reportEnvironmentStatus,
  });
});

/** Layer providing CentralHubServerService with scoped SQLite lifecycle cleanup. */
export const layer: Layer.Layer<
  CentralHubServerService,
  SessionHubError,
  ServerConfig.ServerConfig | Path.Path
> = Layer.effect(CentralHubServerService, make);

export const makeCentralHubServerService: Effect.Effect<
  CentralHubServerServiceShape,
  SessionHubError,
  ServerConfig.ServerConfig | Path.Path | Scope.Scope
> = make;
