import { MicrosandboxId, MicrosandboxSpec } from "@t3tools/contracts";
import { MicrosandboxService, layerFromConfig } from "@t3tools/microsandbox";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import { resolveBaseDir } from "../os-jank.ts";
import { baseDirFlag } from "./serverFlags.ts";

const PositiveIntSchema = Schema.Int.check(Schema.isGreaterThan(0));
const DriverLiterals = ["auto", "sdk", "cli", "memory"] as const;
const decodeMicrosandboxSpec = Schema.decodeUnknownEffect(MicrosandboxSpec);
const encodePrettyJson = Schema.encodeUnknownEffect(fromJsonStringPretty(Schema.Unknown));

class SandboxCliError extends Schema.TaggedError<SandboxCliError>()("SandboxCliError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const printJson = (value: unknown) =>
  encodePrettyJson(value).pipe(
    Effect.mapError(
      (cause) =>
        new SandboxCliError({
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    ),
    Effect.flatMap((json) => Console.log(json)),
  );

const driverFlag = Flag.Literals("driver", DriverLiterals).pipe(
  Flag.withDescription("Microsandbox driver backend (auto, sdk, cli, or memory)."),
  Flag.withDefault("auto" as const),
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output."),
  Flag.withDefault(false),
);

const idArg = Argument.String("id").pipe(Argument.withDescription("Microsandbox ID."));

const withSandboxService = Effect.fn("cli.sandbox.withSandboxService")(function* <A, E>(
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly driver: (typeof DriverLiterals)[number];
  },
  effect: (service: MicrosandboxService["Service"]) => Effect.Effect<A, E>,
) {
  const path = yield* Path.Path;
  const baseDir = yield* resolveBaseDir(Option.getOrUndefined(flags.baseDir));
  const dbPath = path.join(baseDir, "userdata", "microsandbox.sqlite");
  return yield* Effect.gen(function* () {
    const service = yield* MicrosandboxService;
    return yield* effect(service);
  }).pipe(
    Effect.provide(
      layerFromConfig({
        dbPath,
        driver: flags.driver,
      }),
    ),
  );
});

const sandboxCreateCommand = Command.make("create", {
  name: Flag.String("name").pipe(Flag.withDescription("Unique name for the microsandbox.")),
  image: Flag.String("image").pipe(
    Flag.withDescription("Container/VM image reference."),
    Flag.withDefault("microsandbox/node:22"),
  ),
  cpus: Flag.Int("cpus").pipe(
    Flag.withSchema(PositiveIntSchema),
    Flag.withDescription("vCPU count."),
    Flag.withDefault(2),
  ),
  memory: Flag.Int("memory").pipe(
    Flag.withSchema(PositiveIntSchema),
    Flag.withDescription("Memory limit in MiB."),
    Flag.withDefault(2048),
  ),
  persistent: Flag.Boolean("persistent").pipe(
    Flag.withDescription("Persist workspace and state volumes across stops."),
    Flag.optional,
  ),
  ephemeral: Flag.Boolean("ephemeral").pipe(
    Flag.withDescription("Create an ephemeral sandbox without persistent volumes."),
    Flag.optional,
  ),
  hubUrl: Flag.String("hub-url").pipe(
    Flag.withDescription("Central session hub URL to inject into bootstrap env."),
    Flag.optional,
  ),
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Create a persistent or ephemeral microsandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const persistent =
          Option.getOrUndefined(flags.ephemeral) === true
            ? false
            : (Option.getOrUndefined(flags.persistent) ?? true);
        const hubUrl = Option.getOrUndefined(flags.hubUrl);
        const spec = yield* decodeMicrosandboxSpec({
          name: flags.name,
          image: flags.image,
          cpus: flags.cpus,
          memoryMiB: flags.memory,
          persistent,
          ...(hubUrl !== undefined ? { t3Bootstrap: { hubUrl } } : {}),
        });
        const record = yield* service.create(spec);
        if (flags.json) {
          yield* printJson(record);
          return;
        }
        yield* Console.log(`${record.id}\t${record.name}\t${record.status}\t${record.driverKind}`);
      }),
    ),
  ),
);

const sandboxListCommand = Command.make("list", {
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List microsandboxes recorded in microsandbox.sqlite."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const records = yield* service.list();
        if (flags.json) {
          yield* printJson({ sandboxes: records });
          return;
        }
        if (records.length === 0) {
          yield* Console.log("No microsandboxes found.");
          return;
        }
        for (const record of records) {
          yield* Console.log(
            `${record.id}\t${record.name}\t${record.status}\t${record.persistent ? "persistent" : "ephemeral"}\t${record.driverKind}`,
          );
        }
      }),
    ),
  ),
);

const sandboxStartCommand = Command.make("start", {
  id: idArg,
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Start a microsandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const record = yield* service.start(MicrosandboxId.make(flags.id));
        if (flags.json) {
          yield* printJson(record);
          return;
        }
        yield* Console.log(`${record.id}\t${record.status}`);
      }),
    ),
  ),
);

const sandboxStopCommand = Command.make("stop", {
  id: idArg,
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Stop a running microsandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const record = yield* service.stop(MicrosandboxId.make(flags.id));
        if (flags.json) {
          yield* printJson(record);
          return;
        }
        yield* Console.log(`${record.id}\t${record.status}`);
      }),
    ),
  ),
);

const sandboxPauseCommand = Command.make("pause", {
  id: idArg,
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Pause a running microsandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const record = yield* service.pause(MicrosandboxId.make(flags.id));
        if (flags.json) {
          yield* printJson(record);
          return;
        }
        yield* Console.log(`${record.id}\t${record.status}`);
      }),
    ),
  ),
);

const sandboxResumeCommand = Command.make("resume", {
  id: idArg,
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Resume a paused microsandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const record = yield* service.resume(MicrosandboxId.make(flags.id));
        if (flags.json) {
          yield* printJson(record);
          return;
        }
        yield* Console.log(`${record.id}\t${record.status}`);
      }),
    ),
  ),
);

const sandboxExecCommand = Command.make("exec", {
  id: idArg,
  command: Argument.String("command").pipe(
    Argument.withDescription("Command and arguments to run inside the sandbox."),
    Argument.variadic({ min: 1 }),
  ),
  cwd: Flag.String("cwd").pipe(
    Flag.withDescription("Working directory inside the sandbox."),
    Flag.optional,
  ),
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Execute a command inside a running microsandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const [executable, ...args] = flags.command;
        if (executable === undefined) {
          return yield* new SandboxCliError({ message: "Command is required." });
        }
        const cwd = Option.getOrUndefined(flags.cwd);
        const result = yield* service.exec({
          id: MicrosandboxId.make(flags.id),
          command: executable,
          ...(args.length > 0 ? { args } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
        });
        if (flags.json) {
          yield* printJson(result);
          return;
        }
        if (result.stdout.length > 0) {
          yield* Console.log(result.stdout);
        }
        if (result.stderr.length > 0) {
          yield* Console.error(result.stderr);
        }
      }),
    ),
  ),
);

const sandboxCheckpointCommand = Command.make("checkpoint", {
  id: idArg,
  name: Argument.String("name").pipe(Argument.withDescription("Snapshot name.")),
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Create a named checkpoint snapshot of a microsandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const snapshot = yield* service.checkpoint({
          id: MicrosandboxId.make(flags.id),
          name: flags.name,
        });
        if (flags.json) {
          yield* printJson(snapshot);
          return;
        }
        yield* Console.log(`${snapshot.id}\t${snapshot.name}\t${snapshot.sandboxId}`);
      }),
    ),
  ),
);

const sandboxForkCommand = Command.make("fork", {
  id: idArg,
  name: Argument.String("name").pipe(Argument.withDescription("Name for the forked sandbox.")),
  snapshot: Flag.String("snapshot").pipe(
    Flag.withDescription("Optional snapshot name to fork from."),
    Flag.optional,
  ),
  autoStart: Flag.Boolean("auto-start").pipe(
    Flag.withDescription("Automatically start the forked sandbox."),
    Flag.withDefault(false),
  ),
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Fork a microsandbox into a new independent sandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        const snapshotName = Option.getOrUndefined(flags.snapshot);
        const record = yield* service.fork({
          id: MicrosandboxId.make(flags.id),
          name: flags.name,
          ...(snapshotName !== undefined ? { snapshotName } : {}),
          autoStart: flags.autoStart,
        });
        if (flags.json) {
          yield* printJson(record);
          return;
        }
        yield* Console.log(`${record.id}\t${record.name}\t${record.status}`);
      }),
    ),
  ),
);

const sandboxDestroyCommand = Command.make("destroy", {
  id: idArg,
  removeVolumes: Flag.Boolean("remove-volumes").pipe(
    Flag.withDescription("Delete attached persistent volumes."),
    Flag.withDefault(false),
  ),
  driver: driverFlag,
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Destroy a microsandbox."),
  Command.withHandler((flags) =>
    withSandboxService(flags, (service) =>
      Effect.gen(function* () {
        yield* service.destroy(MicrosandboxId.make(flags.id), {
          removeVolumes: flags.removeVolumes,
        });
        if (flags.json) {
          yield* printJson({ ok: true, id: flags.id });
          return;
        }
        yield* Console.log(`Destroyed ${flags.id}`);
      }),
    ),
  ),
);

/** CLI command group for managing microsandboxes (`t3 sandbox`). */
export const sandboxCommand = Command.make("sandbox").pipe(
  Command.withDescription("Manage persistent and ephemeral microsandboxes."),
  Command.withSubcommands([
    sandboxCreateCommand,
    sandboxListCommand,
    sandboxStartCommand,
    sandboxStopCommand,
    sandboxPauseCommand,
    sandboxResumeCommand,
    sandboxExecCommand,
    sandboxCheckpointCommand,
    sandboxForkCommand,
    sandboxDestroyCommand,
  ]),
);
