import {
  MicrosandboxCheckpointInput,
  MicrosandboxExecInput,
  MicrosandboxExecResult,
  MicrosandboxForkInput,
  MicrosandboxIdInput,
  MicrosandboxRecord,
  MicrosandboxSnapshotRecord,
  MicrosandboxSpec,
  MicrosandboxStopInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as MicrosandboxServerService from "./MicrosandboxServerService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
};

const toMcpFailure = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "DriverUnavailable"
        ? "provider_unavailable"
        : error._tag === "NotFound" ||
            error._tag === "AlreadyExists" ||
            error._tag === "InvalidState"
          ? "invalid_request"
          : "orchestration_error",
    message: error.message,
  });

const MicrosandboxListTool = Tool.make("microsandbox_list", {
  ...shared,
  description: "List persistent and ephemeral microsandboxes managed by this server.",
  success: Schema.Struct({
    sandboxes: Schema.Array(MicrosandboxRecord),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const MicrosandboxCreateTool = Tool.make("microsandbox_create", {
  ...shared,
  description: "Create a new microsandbox with optional T3 bootstrap and central hub sync token.",
  parameters: MicrosandboxSpec,
  success: MicrosandboxRecord,
}).annotate(Tool.Destructive, true);

const MicrosandboxStartTool = Tool.make("microsandbox_start", {
  ...shared,
  description: "Start a created or stopped microsandbox.",
  parameters: MicrosandboxIdInput,
  success: MicrosandboxRecord,
}).annotate(Tool.Destructive, true);

const MicrosandboxStopTool = Tool.make("microsandbox_stop", {
  ...shared,
  description: "Stop a running microsandbox while keeping its persistent volumes and hub history.",
  parameters: MicrosandboxStopInput,
  success: MicrosandboxRecord,
}).annotate(Tool.Destructive, true);

const MicrosandboxPauseTool = Tool.make("microsandbox_pause", {
  ...shared,
  description: "Pause a running microsandbox and mark its environment paused in the central hub.",
  parameters: MicrosandboxIdInput,
  success: MicrosandboxRecord,
}).annotate(Tool.Destructive, true);

const MicrosandboxResumeTool = Tool.make("microsandbox_resume", {
  ...shared,
  description: "Resume a paused microsandbox and mark its environment online in the central hub.",
  parameters: MicrosandboxIdInput,
  success: MicrosandboxRecord,
}).annotate(Tool.Destructive, true);

const MicrosandboxExecTool = Tool.make("microsandbox_exec", {
  ...shared,
  description: "Execute a command inside a running microsandbox.",
  parameters: MicrosandboxExecInput,
  success: MicrosandboxExecResult,
}).annotate(Tool.Destructive, true);

const MicrosandboxCheckpointTool = Tool.make("microsandbox_checkpoint", {
  ...shared,
  description: "Create a named snapshot checkpoint of a microsandbox.",
  parameters: MicrosandboxCheckpointInput,
  success: MicrosandboxSnapshotRecord,
}).annotate(Tool.Destructive, true);

const MicrosandboxForkTool = Tool.make("microsandbox_fork", {
  ...shared,
  description:
    "Fork a microsandbox (optionally from a named snapshot) into an independent sandbox.",
  parameters: MicrosandboxForkInput,
  success: MicrosandboxRecord,
}).annotate(Tool.Destructive, true);

/** MCP toolkit exposing microsandbox lifecycle, execution, checkpoint, and fork operations. */
export const MicrosandboxToolkit = Toolkit.make(
  MicrosandboxListTool,
  MicrosandboxCreateTool,
  MicrosandboxStartTool,
  MicrosandboxStopTool,
  MicrosandboxPauseTool,
  MicrosandboxResumeTool,
  MicrosandboxExecTool,
  MicrosandboxCheckpointTool,
  MicrosandboxForkTool,
);

/** Layer providing handlers for `MicrosandboxToolkit`. */
export const layer = MicrosandboxToolkit.toLayer(
  Effect.gen(function* () {
    const service = yield* MicrosandboxServerService.MicrosandboxServerService;
    return {
      microsandbox_list: () =>
        service.list().pipe(
          Effect.map((sandboxes) => ({ sandboxes })),
          Effect.mapError(toMcpFailure),
        ),
      microsandbox_create: (spec) => service.create(spec).pipe(Effect.mapError(toMcpFailure)),
      microsandbox_start: ({ id }) => service.start(id).pipe(Effect.mapError(toMcpFailure)),
      microsandbox_stop: ({ id, timeoutMs, force }) =>
        service
          .stop(id, {
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            ...(force !== undefined ? { force } : {}),
          })
          .pipe(Effect.mapError(toMcpFailure)),
      microsandbox_pause: ({ id }) => service.pause(id).pipe(Effect.mapError(toMcpFailure)),
      microsandbox_resume: ({ id }) => service.resume(id).pipe(Effect.mapError(toMcpFailure)),
      microsandbox_exec: (input) => service.exec(input).pipe(Effect.mapError(toMcpFailure)),
      microsandbox_checkpoint: (input) =>
        service.checkpoint(input).pipe(Effect.mapError(toMcpFailure)),
      microsandbox_fork: (input) => service.fork(input).pipe(Effect.mapError(toMcpFailure)),
    };
  }),
);
