import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  MicrosandboxId,
  MicrosandboxSpec,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import type { MicrosandboxError } from "@t3tools/microsandbox";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as MicrosandboxServerService from "./MicrosandboxServerService.ts";

const StopBodySchema = Schema.Struct({
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  force: Schema.optionalKey(Schema.Boolean),
});

const DestroyBodySchema = Schema.Struct({
  removeVolumes: Schema.optionalKey(Schema.Boolean),
});

const ExecBodySchema = Schema.Struct({
  command: Schema.NonEmptyString,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  cwd: Schema.optionalKey(Schema.NonEmptyString),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});

const CheckpointBodySchema = Schema.Struct({
  name: Schema.NonEmptyString,
  labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

const ForkBodySchema = Schema.Struct({
  name: Schema.NonEmptyString,
  snapshotName: Schema.optionalKey(Schema.NonEmptyString),
  autoStart: Schema.optionalKey(Schema.Boolean),
});

const decodeSpec = Schema.decodeUnknownEffect(MicrosandboxSpec);
const decodeStopBody = Schema.decodeUnknownEffect(StopBodySchema);
const decodeDestroyBody = Schema.decodeUnknownEffect(DestroyBodySchema);
const decodeExecBody = Schema.decodeUnknownEffect(ExecBodySchema);
const decodeCheckpointBody = Schema.decodeUnknownEffect(CheckpointBodySchema);
const decodeForkBody = Schema.decodeUnknownEffect(ForkBodySchema);

const errorStatus = (error: MicrosandboxError): number => {
  switch (error._tag) {
    case "NotFound":
      return 404;
    case "AlreadyExists":
      return 409;
    case "InvalidState":
      return 400;
    case "DriverUnavailable":
      return 503;
    default:
      return 500;
  }
};

const jsonError = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });

const toMicrosandboxResponse = (error: MicrosandboxError) =>
  jsonError(errorStatus(error), error._tag, error.message);

const authenticateWithScope = Effect.fnUntraced(function* (requiredScope: AuthEnvironmentScope) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
        EnvironmentAuth.serverAuthCredentialFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(requiredScope)) {
    return yield* failEnvironmentScopeRequired(requiredScope);
  }
  return session;
});

const readJsonObject = Effect.fn("microsandbox.http.readJsonObject")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
});

const readSandboxIdParam = Effect.fn("microsandbox.http.readSandboxIdParam")(function* () {
  const params = yield* HttpRouter.params;
  const raw = params.id;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  return yield* Effect.try({
    try: () => MicrosandboxId.make(decodeURIComponent(raw)),
    catch: () => ({ _tag: "InvalidSandboxId" as const }),
  }).pipe(Effect.orElseSucceed(() => null));
});

const handleWithAuth = <A>(
  scope: AuthEnvironmentScope,
  effect: Effect.Effect<A, MicrosandboxError>,
  status = 200,
) =>
  authenticateWithScope(scope).pipe(
    Effect.andThen(
      effect.pipe(
        Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { status })),
        Effect.catch((error) => Effect.succeed(toMicrosandboxResponse(error))),
      ),
    ),
  );

type MicrosandboxServiceShape = MicrosandboxServerService.MicrosandboxServerServiceShape;

const makeListSandboxes = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "GET",
    "/api/microsandbox",
    handleWithAuth(
      AuthOrchestrationReadScope,
      service.list().pipe(Effect.map((sandboxes) => ({ sandboxes }))),
    ),
  );

const makeGetSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "GET",
    "/api/microsandbox/:id",
    Effect.gen(function* () {
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      return yield* handleWithAuth(AuthOrchestrationReadScope, service.get(id));
    }),
  );

const makeCreateSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox",
    Effect.gen(function* () {
      yield* authenticateWithScope(AuthOrchestrationOperateScope);
      const raw = yield* readJsonObject();
      const spec = yield* decodeSpec(raw).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, message: String(error) })),
      );
      if (!spec.ok) {
        return jsonError(400, "bad_request", spec.message);
      }
      return yield* service.create(spec.value).pipe(
        Effect.map((record) => HttpServerResponse.jsonUnsafe(record, { status: 201 })),
        Effect.catch((error) => Effect.succeed(toMicrosandboxResponse(error))),
      );
    }),
  );

const makeStartSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox/:id/start",
    Effect.gen(function* () {
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      return yield* handleWithAuth(AuthOrchestrationOperateScope, service.start(id));
    }),
  );

const makeStopSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox/:id/stop",
    Effect.gen(function* () {
      yield* authenticateWithScope(AuthOrchestrationOperateScope);
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      const raw = yield* readJsonObject();
      const body = yield* decodeStopBody(raw).pipe(
        Effect.orElseSucceed(() => ({}) as typeof StopBodySchema.Type),
      );
      return yield* service
        .stop(id, {
          ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
          ...(body.force !== undefined ? { force: body.force } : {}),
        })
        .pipe(
          Effect.map((record) => HttpServerResponse.jsonUnsafe(record)),
          Effect.catch((error) => Effect.succeed(toMicrosandboxResponse(error))),
        );
    }),
  );

const makePauseSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox/:id/pause",
    Effect.gen(function* () {
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      return yield* handleWithAuth(AuthOrchestrationOperateScope, service.pause(id));
    }),
  );

const makeResumeSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox/:id/resume",
    Effect.gen(function* () {
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      return yield* handleWithAuth(AuthOrchestrationOperateScope, service.resume(id));
    }),
  );

const makeRestartSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox/:id/restart",
    Effect.gen(function* () {
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      return yield* handleWithAuth(AuthOrchestrationOperateScope, service.restart(id));
    }),
  );

const makeDestroySandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "DELETE",
    "/api/microsandbox/:id",
    Effect.gen(function* () {
      yield* authenticateWithScope(AuthOrchestrationOperateScope);
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      const raw = yield* readJsonObject();
      const body = yield* decodeDestroyBody(raw).pipe(
        Effect.orElseSucceed(() => ({}) as typeof DestroyBodySchema.Type),
      );
      return yield* service
        .destroy(id, body.removeVolumes !== undefined ? { removeVolumes: body.removeVolumes } : {})
        .pipe(
          Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true })),
          Effect.catch((error) => Effect.succeed(toMicrosandboxResponse(error))),
        );
    }),
  );

const makeExecSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox/:id/exec",
    Effect.gen(function* () {
      yield* authenticateWithScope(AuthTerminalOperateScope);
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      const raw = yield* readJsonObject();
      const body = yield* decodeExecBody(raw).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, message: String(error) })),
      );
      if (!body.ok) {
        return jsonError(400, "bad_request", body.message);
      }
      return yield* service
        .exec({
          id,
          command: body.value.command,
          ...(body.value.args !== undefined ? { args: body.value.args } : {}),
          ...(body.value.cwd !== undefined ? { cwd: body.value.cwd } : {}),
          ...(body.value.env !== undefined ? { env: body.value.env } : {}),
          ...(body.value.timeoutMs !== undefined ? { timeoutMs: body.value.timeoutMs } : {}),
        })
        .pipe(
          Effect.map((result) => HttpServerResponse.jsonUnsafe(result)),
          Effect.catch((error) => Effect.succeed(toMicrosandboxResponse(error))),
        );
    }),
  );

const makeCheckpointSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox/:id/checkpoint",
    Effect.gen(function* () {
      yield* authenticateWithScope(AuthOrchestrationOperateScope);
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      const raw = yield* readJsonObject();
      const body = yield* decodeCheckpointBody(raw).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, message: String(error) })),
      );
      if (!body.ok) {
        return jsonError(400, "bad_request", body.message);
      }
      return yield* service
        .checkpoint({
          id,
          name: body.value.name,
          ...(body.value.labels !== undefined ? { labels: body.value.labels } : {}),
        })
        .pipe(
          Effect.map((snapshot) => HttpServerResponse.jsonUnsafe(snapshot, { status: 201 })),
          Effect.catch((error) => Effect.succeed(toMicrosandboxResponse(error))),
        );
    }),
  );

const makeForkSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "POST",
    "/api/microsandbox/:id/fork",
    Effect.gen(function* () {
      yield* authenticateWithScope(AuthOrchestrationOperateScope);
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      const raw = yield* readJsonObject();
      const body = yield* decodeForkBody(raw).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch((error) => Effect.succeed({ ok: false as const, message: String(error) })),
      );
      if (!body.ok) {
        return jsonError(400, "bad_request", body.message);
      }
      return yield* service
        .fork({
          id,
          name: body.value.name,
          ...(body.value.snapshotName !== undefined
            ? { snapshotName: body.value.snapshotName }
            : {}),
          ...(body.value.autoStart !== undefined ? { autoStart: body.value.autoStart } : {}),
        })
        .pipe(
          Effect.map((record) => HttpServerResponse.jsonUnsafe(record, { status: 201 })),
          Effect.catch((error) => Effect.succeed(toMicrosandboxResponse(error))),
        );
    }),
  );

const makeListSnapshots = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "GET",
    "/api/microsandbox/:id/snapshots",
    Effect.gen(function* () {
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      return yield* handleWithAuth(
        AuthOrchestrationReadScope,
        service.listSnapshots(id).pipe(Effect.map((snapshots) => ({ snapshots }))),
      );
    }),
  );

const makeLogsSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "GET",
    "/api/microsandbox/:id/logs",
    Effect.gen(function* () {
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      return yield* handleWithAuth(
        AuthOrchestrationReadScope,
        service.logs(id).pipe(Effect.map((lines) => ({ lines }))),
      );
    }),
  );

const makeMetricsSandbox = (service: MicrosandboxServiceShape) =>
  HttpRouter.add(
    "GET",
    "/api/microsandbox/:id/metrics",
    Effect.gen(function* () {
      const id = yield* readSandboxIdParam();
      if (id === null) {
        return jsonError(400, "bad_request", "Missing or invalid sandbox id parameter.");
      }
      return yield* handleWithAuth(AuthOrchestrationReadScope, service.metrics(id));
    }),
  );

/** Effect `HttpRouter` layer serving `/api/microsandbox/*` authenticated via `EnvironmentAuth`. */
export const layer = Layer.unwrap(
  Effect.map(MicrosandboxServerService.MicrosandboxServerService, (service) =>
    Layer.mergeAll(
      makeListSandboxes(service),
      makeGetSandbox(service),
      makeCreateSandbox(service),
      makeStartSandbox(service),
      makeStopSandbox(service),
      makePauseSandbox(service),
      makeResumeSandbox(service),
      makeRestartSandbox(service),
      makeDestroySandbox(service),
      makeExecSandbox(service),
      makeCheckpointSandbox(service),
      makeForkSandbox(service),
      makeListSnapshots(service),
      makeLogsSandbox(service),
      makeMetricsSandbox(service),
    ),
  ),
);
