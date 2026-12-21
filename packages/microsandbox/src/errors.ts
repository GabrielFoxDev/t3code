import { MicrosandboxRpcError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export class DriverUnavailableError extends Schema.TaggedError<DriverUnavailableError>()(
  "DriverUnavailable",
  {
    driver: Schema.optional(Schema.String),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.driver !== undefined
      ? `Microsandbox driver "${this.driver}" is unavailable: ${this.reason}`
      : `Microsandbox driver is unavailable: ${this.reason}`;
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("NotFound", {
  id: Schema.String,
  resource: Schema.optional(Schema.Literals(["sandbox", "snapshot"])),
}) {
  override get message(): string {
    return `Microsandbox ${this.resource ?? "sandbox"} "${this.id}" was not found.`;
  }
}

export class AlreadyExistsError extends Schema.TaggedError<AlreadyExistsError>()("AlreadyExists", {
  identifier: Schema.String,
  resource: Schema.optional(Schema.Literals(["sandbox", "snapshot"])),
}) {
  override get message(): string {
    return `Microsandbox ${this.resource ?? "sandbox"} "${this.identifier}" already exists.`;
  }
}

export class InvalidStateError extends Schema.TaggedError<InvalidStateError>()("InvalidState", {
  id: Schema.String,
  status: Schema.String,
  action: Schema.String,
  reason: Schema.optional(Schema.String),
}) {
  override get message(): string {
    const suffix = this.reason !== undefined ? `: ${this.reason}` : ".";
    return `Cannot ${this.action} microsandbox "${this.id}" while status is "${this.status}"${suffix}`;
  }
}

export class ExecFailedError extends Schema.TaggedError<ExecFailedError>()("ExecFailed", {
  id: Schema.String,
  command: Schema.String,
  reason: Schema.String,
  exitCode: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const code = this.exitCode !== undefined ? ` (exit ${this.exitCode})` : "";
    return `Microsandbox command "${this.command}" failed in "${this.id}"${code}: ${this.reason}`;
  }
}

export class BootstrapFailedError extends Schema.TaggedError<BootstrapFailedError>()(
  "BootstrapFailed",
  {
    id: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Microsandbox bootstrap failed for "${this.id}": ${this.reason}`;
  }
}

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  operation: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Microsandbox store operation "${this.operation}" failed: ${this.reason}`;
  }
}

export type MicrosandboxError =
  | DriverUnavailableError
  | NotFoundError
  | AlreadyExistsError
  | InvalidStateError
  | ExecFailedError
  | BootstrapFailedError
  | StoreError;

const RPC_ERROR_CODES: Record<MicrosandboxError["_tag"], string> = {
  DriverUnavailable: "DRIVER_UNAVAILABLE",
  NotFound: "NOT_FOUND",
  AlreadyExists: "ALREADY_EXISTS",
  InvalidState: "INVALID_STATE",
  ExecFailed: "EXEC_FAILED",
  BootstrapFailed: "BOOTSTRAP_FAILED",
  StoreError: "STORE_ERROR",
};

/** Maps a domain microsandbox error into its wire RPC representation. */
export const toRpcError = (err: MicrosandboxError): MicrosandboxRpcError =>
  new MicrosandboxRpcError({
    code: RPC_ERROR_CODES[err._tag],
    message: err.message,
  });
