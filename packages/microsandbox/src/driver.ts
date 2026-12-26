import type {
  MicrosandboxExecResult,
  MicrosandboxId,
  MicrosandboxMetrics,
  MicrosandboxPublishedPort,
  MicrosandboxSpec,
  MicrosandboxStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { MicrosandboxError } from "./errors.ts";

export type MicrosandboxDriverKind = "sdk" | "cli" | "memory";

export interface DriverCreateOptions {
  readonly publishedPorts?: ReadonlyArray<MicrosandboxPublishedPort>;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface DriverStopOptions {
  readonly timeoutMs?: number;
  readonly force?: boolean;
}

export interface DriverDestroyOptions {
  readonly removeVolumes?: boolean;
}

export interface DriverExecInput {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface DriverLogsOptions {
  readonly tail?: number;
}

export interface DriverForkOptions {
  readonly snapshotName?: string;
  readonly autoStart?: boolean;
}

export interface DriverSandboxStatus {
  readonly name: string;
  readonly status: MicrosandboxStatus;
  readonly publishedPorts?: ReadonlyArray<MicrosandboxPublishedPort>;
  readonly pid?: number | null;
  readonly uptimeSeconds?: number | null;
  readonly image?: string;
  readonly cpus?: number;
  readonly memoryMiB?: number;
  readonly lastError?: string | null;
}

export interface DriverSandboxHandle extends DriverSandboxStatus {
  readonly driverKind: MicrosandboxDriverKind;
  readonly publishedPorts: ReadonlyArray<MicrosandboxPublishedPort>;
}

export interface MicrosandboxDriverShape {
  readonly driverKind: MicrosandboxDriverKind;
  readonly isAvailable: Effect.Effect<boolean>;
  readonly create: (
    spec: MicrosandboxSpec,
    options?: DriverCreateOptions,
  ) => Effect.Effect<DriverSandboxHandle, MicrosandboxError>;
  readonly start: (name: string) => Effect.Effect<DriverSandboxStatus, MicrosandboxError>;
  readonly stop: (
    name: string,
    options?: DriverStopOptions,
  ) => Effect.Effect<DriverSandboxStatus, MicrosandboxError>;
  readonly pause: (name: string) => Effect.Effect<DriverSandboxStatus, MicrosandboxError>;
  readonly resume: (name: string) => Effect.Effect<DriverSandboxStatus, MicrosandboxError>;
  readonly destroy: (
    name: string,
    options?: DriverDestroyOptions,
  ) => Effect.Effect<void, MicrosandboxError>;
  readonly exec: (
    name: string,
    input: DriverExecInput,
  ) => Effect.Effect<MicrosandboxExecResult, MicrosandboxError>;
  readonly status: (name: string) => Effect.Effect<DriverSandboxStatus, MicrosandboxError>;
  readonly logs: (
    name: string,
    options?: DriverLogsOptions,
  ) => Effect.Effect<ReadonlyArray<string>, MicrosandboxError>;
  readonly metrics: (
    name: string,
    sandboxId: MicrosandboxId,
  ) => Effect.Effect<MicrosandboxMetrics, MicrosandboxError>;
  readonly checkpoint: (
    name: string,
    snapshotName: string,
  ) => Effect.Effect<void, MicrosandboxError>;
  readonly fork: (
    sourceName: string,
    targetName: string,
    options?: DriverForkOptions,
  ) => Effect.Effect<DriverSandboxHandle, MicrosandboxError>;
  readonly list: () => Effect.Effect<ReadonlyArray<DriverSandboxStatus>, MicrosandboxError>;
}

export class MicrosandboxDriver extends Context.Service<
  MicrosandboxDriver,
  MicrosandboxDriverShape
>()("@t3tools/microsandbox/driver/MicrosandboxDriver") {}
