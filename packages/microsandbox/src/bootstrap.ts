import * as NodeNet from "node:net";

import type {
  MicrosandboxId,
  MicrosandboxPublishedPort,
  MicrosandboxSecretEnv,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import { BootstrapFailedError } from "./errors.ts";

export interface T3SandboxEnvInput {
  readonly sandboxId: MicrosandboxId;
  readonly sandboxName: string;
  readonly hubUrl?: string;
  readonly hubToken?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly secretEnvs?: ReadonlyArray<MicrosandboxSecretEnv>;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

export interface T3SandboxBootstrapInput extends T3SandboxEnvInput {
  readonly guestPort: number;
  readonly guestStateDir: string;
  readonly extraArgs?: ReadonlyArray<string>;
  readonly executable?: string;
}

export interface T3SandboxBootstrapCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly secretEnvs: ReadonlyArray<MicrosandboxSecretEnv>;
}

/** Resolves secret env entries using inline values or host-side environment variables. */
export const resolveSecretEnvs = (
  secretEnvs: ReadonlyArray<MicrosandboxSecretEnv>,
  hostEnv: Readonly<Record<string, string | undefined>> = {},
): ReadonlyArray<MicrosandboxSecretEnv> =>
  secretEnvs.map((entry) => {
    if (entry.value !== undefined) {
      return entry;
    }
    const resolved =
      entry.sourceEnvVar !== undefined ? hostEnv[entry.sourceEnvVar] : hostEnv[entry.envVar];
    if (resolved === undefined) {
      return entry;
    }
    return {
      ...entry,
      value: resolved,
    };
  });

/** Builds the environment map injected into a T3 sandbox microVM. */
export const buildT3SandboxEnv = (input: T3SandboxEnvInput): Record<string, string> => {
  const resolvedSecrets =
    input.secretEnvs !== undefined ? resolveSecretEnvs(input.secretEnvs, input.hostEnv) : [];
  const secretHubToken = resolvedSecrets.find(
    (entry) => entry.envVar === "T3CODE_HUB_TOKEN",
  )?.value;
  const hubToken =
    input.hubToken !== undefined && input.hubToken.length > 0 ? input.hubToken : secretHubToken;

  const env: Record<string, string> = {
    ...input.env,
    T3CODE_ROLE: "sandbox",
    T3CODE_SANDBOX_ID: input.sandboxId,
    T3CODE_SANDBOX_NAME: input.sandboxName,
  };

  if (input.hubUrl !== undefined && input.hubUrl.trim().length > 0) {
    env.T3CODE_HUB_URL = input.hubUrl.trim();
  }
  if (hubToken !== undefined && hubToken.length > 0) {
    env.T3CODE_HUB_TOKEN = hubToken;
  }

  return env;
};

/** Builds the T3 sandbox server startup command, args, and environment. */
export const buildT3SandboxBootstrapCommand = (
  input: T3SandboxBootstrapInput,
): T3SandboxBootstrapCommand => {
  const secretEnvs =
    input.secretEnvs !== undefined ? resolveSecretEnvs(input.secretEnvs, input.hostEnv) : [];
  const env = buildT3SandboxEnv(input);
  const hubUrl = env.T3CODE_HUB_URL;
  const hubToken = env.T3CODE_HUB_TOKEN;

  const args: Array<string> = [
    "--role",
    "sandbox",
    "--host",
    "0.0.0.0",
    "--port",
    String(input.guestPort),
    "--base-dir",
    input.guestStateDir,
  ];
  if (hubUrl !== undefined) {
    args.push("--hub-url", hubUrl);
  }
  if (hubToken !== undefined) {
    args.push("--hub-token", hubToken);
  }
  args.push("--sandbox-id", input.sandboxId, "--sandbox-name", input.sandboxName, "--no-browser");
  if (input.extraArgs !== undefined && input.extraArgs.length > 0) {
    args.push(...input.extraArgs);
  }

  return {
    command: input.executable ?? "t3",
    args,
    env,
    secretEnvs,
  };
};

const isErrnoCode = (cause: unknown, expected: string): boolean =>
  Predicate.isObject(cause) && Predicate.hasProperty(cause, "code") && cause.code === expected;

const probePort = (port: number): Effect.Effect<number, BootstrapFailedError> =>
  Effect.callback<number, BootstrapFailedError>((resume) => {
    const server = NodeNet.createServer();
    let settled = false;

    const settle = (effect: Effect.Effect<number, BootstrapFailedError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };

    server.unref();

    server.once("error", (cause) => {
      settle(
        Effect.fail(
          new BootstrapFailedError({
            id: "loopback-port",
            reason: `Failed to bind 127.0.0.1:${port}.`,
            cause,
          }),
        ),
      );
    });

    server.once("listening", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => {
          settle(
            Effect.fail(
              new BootstrapFailedError({
                id: "loopback-port",
                reason: "Loopback probe server returned no TCP port.",
              }),
            ),
          );
        });
        return;
      }
      const boundPort = address.port;
      server.close((closeErr) => {
        if (closeErr) {
          settle(
            Effect.fail(
              new BootstrapFailedError({
                id: "loopback-port",
                reason: `Failed to close loopback probe server on port ${boundPort}.`,
                cause: closeErr,
              }),
            ),
          );
          return;
        }
        settle(Effect.succeed(boundPort));
      });
    });

    server.listen({ host: "127.0.0.1", port });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        try {
          server.close();
        } catch {}
      }
    });
  });

/** Verifies a preferred loopback port or allocates a free ephemeral port on 127.0.0.1. */
export const allocateLoopbackPort = (
  preferred?: number,
): Effect.Effect<number, BootstrapFailedError> => {
  if (
    preferred !== undefined &&
    Number.isInteger(preferred) &&
    preferred >= 1 &&
    preferred <= 65535
  ) {
    return probePort(preferred).pipe(
      Effect.catchIf(
        (error) => isErrnoCode(error.cause, "EADDRINUSE"),
        () => probePort(0),
      ),
    );
  }
  return probePort(0);
};

/** Resolves the host loopback endpoint URL for a published guest port. */
export const resolveHostEndpoint = (
  publishedPorts: ReadonlyArray<MicrosandboxPublishedPort>,
  guestPort: number,
): string | null => {
  const match = publishedPorts.find(
    (entry) => entry.guestPort === guestPort && entry.hostPort !== undefined,
  );
  return match?.hostPort !== undefined ? `http://127.0.0.1:${match.hostPort}` : null;
};
