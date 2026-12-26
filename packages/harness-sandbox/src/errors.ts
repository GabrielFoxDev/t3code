import { HarnessSandboxBlocker, HarnessSandboxRpcError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export class BackendUnavailable extends Schema.TaggedError<BackendUnavailable>()(
  "BackendUnavailable",
  {
    backend: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class PreflightBlocked extends Schema.TaggedError<PreflightBlocked>()("PreflightBlocked", {
  backend: Schema.String,
  blockers: Schema.Array(HarnessSandboxBlocker),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export class InvalidPolicy extends Schema.TaggedError<InvalidPolicy>()("InvalidPolicy", {
  detail: Schema.String,
  field: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.detail;
  }
}

export class ManifestWriteFailed extends Schema.TaggedError<ManifestWriteFailed>()(
  "ManifestWriteFailed",
  {
    path: Schema.String,
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ConfigDrift extends Schema.TaggedError<ConfigDrift>()("ConfigDrift", {
  backend: Schema.String,
  detail: Schema.String,
  exitCode: Schema.optionalKey(Schema.Number),
}) {
  override get message(): string {
    return this.detail;
  }
}

export type HarnessSandboxError =
  | BackendUnavailable
  | PreflightBlocked
  | InvalidPolicy
  | ManifestWriteFailed
  | ConfigDrift;

const ERROR_CODE_BY_TAG: Readonly<Record<HarnessSandboxError["_tag"], string>> = {
  BackendUnavailable: "backend_unavailable",
  PreflightBlocked: "preflight_blocked",
  InvalidPolicy: "invalid_policy",
  ManifestWriteFailed: "manifest_write_failed",
  ConfigDrift: "config_drift",
};

/** Maps a typed harness sandbox error onto its RPC wire representation. */
export function toRpcError(err: HarnessSandboxError): HarnessSandboxRpcError {
  return new HarnessSandboxRpcError({
    code: ERROR_CODE_BY_TAG[err._tag],
    message: err.message,
  });
}
