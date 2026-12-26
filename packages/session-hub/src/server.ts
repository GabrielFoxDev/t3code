// oxlint-disable effecttsgo/node-builtin-import -- Standalone hub server owns a real node:http server and SQLite file path.
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { createSessionHubHttpHandler, type SessionHubHttpHandlerOptions } from "./httpApp.ts";
import { SessionHubStore, type SessionHubStoreOptions } from "./store.ts";

export interface StartStandaloneSessionHubOptions
  extends SessionHubHttpHandlerOptions, SessionHubStoreOptions {
  readonly host?: string;
  readonly port?: number;
  readonly dataDir: string;
  readonly bootstrapAdminToken?: string;
}

export interface StandaloneSessionHub {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly store: SessionHubStore;
  readonly adminToken: string | null;
  readonly close: () => Promise<void>;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Opens `<dataDir>/hub.sqlite`, ensures an admin token exists, and starts the standalone HTTP server. */
export async function startStandaloneSessionHub(
  options: StartStandaloneSessionHubOptions,
): Promise<StandaloneSessionHub> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const dbPath = NodePath.join(options.dataDir, "hub.sqlite");
  const store = new SessionHubStore(dbPath, options.now !== undefined ? { now: options.now } : {});

  let adminToken: string | null = null;
  try {
    if (
      options.bootstrapAdminToken !== undefined &&
      options.bootstrapAdminToken.trim().length > 0
    ) {
      store.registerRawToken({
        token: options.bootstrapAdminToken,
        label: "bootstrap-admin",
        role: "standalone",
        boundEnvironmentId: null,
        scopes: ["hub:admin", "hub:read", "sync:write"],
      });
      adminToken = options.bootstrapAdminToken;
    } else {
      const hasActiveAdmin = store
        .listTokens()
        .some((token) => token.revokedAt === null && token.scopes.includes("hub:admin"));
      if (!hasActiveAdmin) {
        adminToken = store.mintToken({
          label: "bootstrap-admin",
          role: "standalone",
          boundEnvironmentId: null,
          scopes: ["hub:admin", "hub:read", "sync:write"],
        }).token;
      }
    }
  } catch (error) {
    store.close();
    throw error;
  }

  const handler = createSessionHubHttpHandler(store, {
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
    ...(options.keepaliveIntervalMs !== undefined
      ? { keepaliveIntervalMs: options.keepaliveIntervalMs }
      : {}),
  });

  const server = NodeHttp.createServer((req, res) => {
    void handler(req, res)
      .then((handled) => {
        if (!handled && !res.headersSent) {
          const body = JSON.stringify({
            error: {
              code: "not_found",
              message: "Route not found.",
            },
          });
          res.writeHead(404, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(body),
          });
          res.end(body);
        }
      })
      .catch((error: unknown) => {
        if (!res.headersSent) {
          const body = JSON.stringify({
            error: {
              code: "internal_error",
              message: error instanceof Error ? error.message : "Unexpected server error.",
            },
          });
          res.writeHead(500, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(body),
          });
          res.end(body);
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  } catch (error) {
    store.close();
    throw error;
  }

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  const url = `http://${formatHostForUrl(host)}:${actualPort}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise !== null) {
      return closePromise;
    }
    closePromise = new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.();
      server.close((error) => {
        store.close();
        if (error !== undefined && error !== null) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    return closePromise;
  };

  return {
    url,
    host,
    port: actualPort,
    store,
    adminToken,
    close,
  };
}
