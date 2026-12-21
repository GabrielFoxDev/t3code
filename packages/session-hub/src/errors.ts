import { HubRpcError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {
  message: Schema.String,
}) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {
  message: Schema.String,
}) {}

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  message: Schema.String,
  resource: Schema.optionalKey(Schema.String),
}) {}

export class BadRequest extends Schema.TaggedError<BadRequest>()("BadRequest", {
  message: Schema.String,
}) {}

export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class NetworkError extends Schema.TaggedError<NetworkError>()("NetworkError", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", {
  message: Schema.String,
}) {}

export type SessionHubError =
  | Unauthorized
  | Forbidden
  | NotFound
  | BadRequest
  | StoreError
  | NetworkError
  | Conflict;

const isUnauthorized = Schema.is(Unauthorized);
const isForbidden = Schema.is(Forbidden);
const isNotFound = Schema.is(NotFound);
const isBadRequest = Schema.is(BadRequest);
const isStoreError = Schema.is(StoreError);
const isNetworkError = Schema.is(NetworkError);
const isConflict = Schema.is(Conflict);
const isHubRpcError = Schema.is(HubRpcError);

export function isSessionHubError(value: unknown): value is SessionHubError {
  return (
    isUnauthorized(value) ||
    isForbidden(value) ||
    isNotFound(value) ||
    isBadRequest(value) ||
    isStoreError(value) ||
    isNetworkError(value) ||
    isConflict(value)
  );
}

export function sessionHubErrorStatus(err: SessionHubError): number {
  switch (err._tag) {
    case "Unauthorized":
      return 401;
    case "Forbidden":
      return 403;
    case "NotFound":
      return 404;
    case "BadRequest":
      return 400;
    case "Conflict":
      return 409;
    case "NetworkError":
      return 502;
    case "StoreError":
      return 500;
  }
}

export function sessionHubErrorCode(err: SessionHubError): string {
  switch (err._tag) {
    case "Unauthorized":
      return "unauthorized";
    case "Forbidden":
      return "forbidden";
    case "NotFound":
      return "not_found";
    case "BadRequest":
      return "bad_request";
    case "Conflict":
      return "conflict";
    case "NetworkError":
      return "network_error";
    case "StoreError":
      return "store_error";
  }
}

/** Converts a SessionHubError (or unknown failure) into a wire-safe `HubRpcError`. */
export function toRpcError(err: unknown): HubRpcError {
  if (isHubRpcError(err)) {
    return err;
  }
  if (isSessionHubError(err)) {
    return new HubRpcError({
      code: sessionHubErrorCode(err),
      message: err.message,
    });
  }
  if (err instanceof Error) {
    return new HubRpcError({
      code: "internal_error",
      message: err.message || "Unexpected session hub error.",
    });
  }
  return new HubRpcError({
    code: "internal_error",
    message:
      typeof err === "string" && err.trim().length > 0 ? err : "Unexpected session hub error.",
  });
}
