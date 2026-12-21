// oxlint-disable-next-line effecttsgo/node-builtin-import -- Relative path normalization uses node:path.
import * as NodePath from "node:path";

import type {
  HarnessSandboxBlocker,
  HarnessSandboxMount,
  HarnessSandboxPolicy,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { ManifestWriteFailed } from "./errors.ts";
import { writeGuardedPrivateFile } from "./guardedFile.ts";

const AI_JAIL_PREFLIGHT_TIMEOUT = Duration.seconds(10);
const AI_JAIL_KILL_GRACE = Duration.millis(500);
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const LOCKDOWN_FORBIDDEN_FLAGS = new Set(["--rw-map", "--toolchains", "--agent-state"]);

const SAFE_PREFLIGHT_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
] as const;

const HARNESS_ALIASES: Readonly<Record<string, string>> = {
  claude: "claude",
  "claude-code": "claude",
  claudeagent: "claude",
  "claude-agent": "claude",
  codex: "codex",
  "codex-cli": "codex",
  opencode: "opencode",
  "open-code": "opencode",
  cursor: "cursor",
  "cursor-agent": "cursor",
  pi: "pi",
  muse: "muse",
  kiro: "kiro",
  "kiro-cli": "kiro",
  fx: "fx",
  antigravity: "antigravity",
  acp: "acp",
};

export interface AiJailRequestEntry {
  readonly kind: "host" | "env" | "agent_state" | "map" | "private_host";
  readonly value: string;
  readonly mode?: "ro" | "rw" | undefined;
  readonly target?: string | undefined;
}

export interface AiJailRequestManifest {
  readonly version: 1;
  readonly requester: "t3code";
  readonly requests: ReadonlyArray<AiJailRequestEntry>;
}

export interface BuildAiJailRequestManifestInput {
  readonly harness: string;
  readonly policy: HarnessSandboxPolicy;
  readonly cwd?: string | null | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly mcpPort?: number | null | undefined;
  readonly extraWritableRoots?: ReadonlyArray<string> | undefined;
}

export interface BuildAiJailCommandInput {
  readonly executable: string;
  readonly harness: string;
  readonly manifestPath?: string | null | undefined;
  readonly policy: HarnessSandboxPolicy;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | null | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly mcpPort?: number | null | undefined;
  readonly extraWritableRoots?: ReadonlyArray<string> | undefined;
}

export interface AiJailCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export type AiJailExitKind =
  | "ok"
  | "unapproved_request"
  | "host_drift"
  | "backend_unavailable"
  | "cancelled"
  | "error";

export interface AiJailStatus {
  readonly ready: boolean;
  readonly version: string | null;
  readonly backend: string | null;
  readonly drift: boolean;
  readonly blockers: ReadonlyArray<HarnessSandboxBlocker>;
  readonly warnings: ReadonlyArray<string>;
  readonly unapprovedRequests: ReadonlyArray<string>;
}

export interface AiJailPreflightInput {
  readonly executable: string;
  readonly harness: string;
  readonly manifestPath: string;
  readonly command: string;
  readonly cwd?: string | null | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface AiJailPreflightResult {
  readonly ready: boolean;
  readonly exitCode: number;
  readonly exitKind: AiJailExitKind;
  readonly status: AiJailStatus | null;
  readonly blockers: ReadonlyArray<HarnessSandboxBlocker>;
  readonly warnings: ReadonlyArray<string>;
}

function sanitizeEnvName(raw: string): string | null {
  const equalsIndex = raw.indexOf("=");
  const candidate = (equalsIndex === -1 ? raw : raw.slice(0, equalsIndex)).trim();
  return SAFE_ENV_NAME_RE.test(candidate) ? candidate : null;
}

function formatMapSpec(mount: HarnessSandboxMount): string {
  return mount.target !== undefined ? `${mount.source}:${mount.target}` : mount.source;
}

function isForwardablePort(port: number | null | undefined): port is number {
  return (
    port !== undefined && port !== null && Number.isInteger(port) && port >= 1024 && port <= 65535
  );
}

/** Normalizes a T3 harness name into the canonical ai-jail harness identifier. */
export function mapHarnessNameToAiJail(name: string): string {
  const trimmed = name
    .trim()
    .toLowerCase()
    .replaceAll(/[_\s]+/g, "-");
  const aliased = HARNESS_ALIASES[trimmed];
  if (aliased !== undefined) {
    return aliased;
  }
  const normalized = trimmed.replaceAll(/[^a-z0-9-]+/g, "-").replaceAll(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : "generic";
}

/** Builds an ai-jail v1 request manifest containing names and paths only, never env values. */
export function buildAiJailRequestManifest(
  input: BuildAiJailRequestManifestInput,
): AiJailRequestManifest {
  const { policy } = input;
  const requests: Array<AiJailRequestEntry> = [];
  const seen = new Set<string>();

  const push = (entry: AiJailRequestEntry): void => {
    const key = `${entry.kind}\0${entry.mode ?? ""}\0${entry.value}\0${entry.target ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      requests.push(entry);
    }
  };

  if (policy.network === "filtered") {
    for (const host of policy.allowHosts) {
      push({ kind: "host", value: host });
    }
  }

  if (policy.network !== "none") {
    for (const host of policy.allowPrivateHosts) {
      push({ kind: "private_host", value: host });
    }
  }

  for (const rawName of policy.envPass) {
    const name = sanitizeEnvName(rawName);
    if (name !== null) {
      push({ kind: "env", value: name });
    }
  }

  if (policy.agentState && !policy.lockdown) {
    push({ kind: "agent_state", value: mapHarnessNameToAiJail(input.harness) });
  }

  for (const mount of policy.roMaps) {
    push({
      kind: "map",
      value: mount.source,
      mode: "ro",
      ...(mount.target !== undefined ? { target: mount.target } : {}),
    });
  }

  if (input.attachmentsDir !== undefined && input.attachmentsDir !== null) {
    const trimmedAttachments = input.attachmentsDir.trim();
    if (trimmedAttachments.length > 0) {
      push({ kind: "map", value: NodePath.resolve(trimmedAttachments), mode: "ro" });
    }
  }

  if (!policy.lockdown) {
    for (const mount of policy.rwMaps) {
      push({
        kind: "map",
        value: mount.source,
        mode: "rw",
        ...(mount.target !== undefined ? { target: mount.target } : {}),
      });
    }

    for (const root of input.extraWritableRoots ?? []) {
      const trimmedRoot = root.trim();
      if (trimmedRoot.length > 0) {
        push({ kind: "map", value: NodePath.resolve(trimmedRoot), mode: "rw" });
      }
    }
  }

  return {
    version: 1,
    requester: "t3code",
    requests,
  };
}

/** Atomically writes a 0o600 ai-jail manifest inside a 0o700 dir outside projectRoot. */
export function writeGuardedRequestManifest(
  stateDir: string,
  key: string,
  manifest: AiJailRequestManifest,
  projectRoot?: string | null,
): Effect.Effect<string, ManifestWriteFailed> {
  return writeGuardedPrivateFile({
    stateDir,
    key,
    extension: ".json",
    content: `${JSON.stringify(manifest, null, 2)}\n`,
    projectRoot,
  });
}

function shouldSkipLockdownArg(arg: string, nextArg: string | undefined): 0 | 1 | 2 {
  if (arg === "--rw-map") {
    return nextArg !== undefined ? 2 : 1;
  }
  if (arg.startsWith("--rw-map=")) {
    return 1;
  }
  if (LOCKDOWN_FORBIDDEN_FLAGS.has(arg)) {
    return 1;
  }
  return 0;
}

/** Builds the exact ai-jail argv for launching a sandboxed harness command. */
export function buildAiJailCommand(input: BuildAiJailCommandInput): AiJailCommand {
  const { policy } = input;
  const argv: Array<string> = [
    "--harness",
    mapHarnessNameToAiJail(input.harness),
    "--no-save-config",
  ];

  if (input.manifestPath !== undefined && input.manifestPath !== null) {
    argv.push("--request-file", input.manifestPath);
  }

  if (policy.lockdown) {
    argv.push("--lockdown");
  }
  if (!policy.privateHome) {
    argv.push("--no-private-home");
  }
  if (!policy.agentState || policy.lockdown) {
    argv.push("--no-agent-state");
  }
  if (!policy.toolchains || policy.lockdown) {
    argv.push("--no-toolchains");
  }

  if (policy.network === "none") {
    argv.push("--no-network");
  } else if (policy.network === "unrestricted") {
    argv.push("--network");
  } else {
    for (const host of policy.allowHosts) {
      argv.push("--allow-host", host);
    }
  }

  if (policy.network !== "none") {
    for (const host of policy.allowPrivateHosts) {
      argv.push("--allow-private-host", host);
    }
  }

  for (const mount of policy.roMaps) {
    argv.push("--map", formatMapSpec(mount));
  }
  if (input.attachmentsDir !== undefined && input.attachmentsDir !== null) {
    const trimmedAttachments = input.attachmentsDir.trim();
    if (trimmedAttachments.length > 0) {
      argv.push("--map", NodePath.resolve(trimmedAttachments));
    }
  }

  if (!policy.lockdown) {
    for (const mount of policy.rwMaps) {
      argv.push("--rw-map", formatMapSpec(mount));
    }
    for (const root of input.extraWritableRoots ?? []) {
      const trimmedRoot = root.trim();
      if (trimmedRoot.length > 0) {
        argv.push("--rw-map", NodePath.resolve(trimmedRoot));
      }
    }
  }

  for (const maskPath of policy.maskPaths) {
    argv.push("--mask", maskPath);
  }
  for (const denyPath of policy.denyPaths) {
    argv.push("--deny-path", denyPath);
  }
  for (const dotdir of policy.hideDotdirs) {
    argv.push("--hide-dotdir", dotdir);
  }

  if (policy.network !== "unrestricted") {
    const forwarded = new Set<number>();
    for (const port of policy.forwardPorts) {
      if (isForwardablePort(port) && !forwarded.has(port)) {
        forwarded.add(port);
        argv.push("--forward-port", String(port));
      }
    }
    if (isForwardablePort(input.mcpPort) && !forwarded.has(input.mcpPort)) {
      argv.push("--forward-port", String(input.mcpPort));
    }
  }

  for (const port of policy.publishPorts) {
    if (isForwardablePort(port)) {
      argv.push("--publish-port", String(port));
    }
  }

  if (policy.inheritEnv) {
    argv.push("--inherit-env");
  }
  for (const rawName of policy.envPass) {
    const name = sanitizeEnvName(rawName);
    if (name !== null) {
      argv.push("--env", name);
    }
  }

  if (policy.rlimits?.nofile !== undefined) {
    argv.push("--rlimit", `nofile=${String(policy.rlimits.nofile)}`);
  }
  if (policy.rlimits?.data !== undefined) {
    argv.push("--rlimit", `data=${policy.rlimits.data}`);
  }
  if (policy.rlimits?.cpus !== undefined) {
    argv.push("--cpus", policy.rlimits.cpus);
  }

  for (let i = 0; i < policy.extraArgs.length; i += 1) {
    const arg = policy.extraArgs[i]!;
    if (policy.lockdown) {
      const skip = shouldSkipLockdownArg(arg, policy.extraArgs[i + 1]);
      if (skip > 0) {
        i += skip - 1;
        continue;
      }
    }
    argv.push(arg);
  }

  argv.push("--", input.command, ...input.args);
  return { command: input.executable, args: argv };
}

/** Classifies an ai-jail process exit code into a semantic outcome. */
export function classifyAiJailExitCode(code: number): AiJailExitKind {
  switch (code) {
    case 0:
      return "ok";
    case 3:
      return "unapproved_request";
    case 4:
      return "host_drift";
    case 5:
      return "backend_unavailable";
    case 130:
      return "cancelled";
    default:
      return "error";
  }
}

const RawAiJailStatusSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeRawAiJailStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(RawAiJailStatusSchema),
);

function parseBlockerEntries(raw: unknown): ReadonlyArray<HarnessSandboxBlocker> {
  if (!Array.isArray(raw)) {
    return [];
  }
  const blockers: Array<HarnessSandboxBlocker> = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      blockers.push({ code: "preflight_blocked", message: item.trim() });
    } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      const code =
        typeof record.code === "string" && record.code.trim().length > 0
          ? record.code.trim()
          : "preflight_blocked";
      const message =
        typeof record.message === "string"
          ? record.message
          : typeof record.reason === "string"
            ? record.reason
            : code;
      blockers.push({ code, message });
    }
  }
  return blockers;
}

function parseStringEntries(raw: unknown): ReadonlyArray<string> {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: Array<string> = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      result.push(item.trim());
    } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      if (typeof record.value === "string" && record.value.trim().length > 0) {
        const kind = typeof record.kind === "string" ? `${record.kind}:` : "";
        result.push(`${kind}${record.value.trim()}`);
      } else if (typeof record.message === "string" && record.message.trim().length > 0) {
        result.push(record.message.trim());
      }
    }
  }
  return result;
}

/** Parses `ai-jail status --json` output into structured preflight status, or null if invalid. */
export function parseAiJailStatusJson(raw: string): AiJailStatus | null {
  const decoded = decodeRawAiJailStatus(raw.trim());
  if (Option.isNone(decoded)) {
    return null;
  }
  const data = decoded.value;
  const blockers = parseBlockerEntries(data.blockers ?? data.errors);
  const warnings = parseStringEntries(data.warnings);
  const unapprovedRequests = parseStringEntries(
    data.unapprovedRequests ?? data.unapproved_requests ?? data.pendingRequests ?? data.unapproved,
  );
  const drift =
    data.drift === true ||
    data.hostDrift === true ||
    data.host_drift === true ||
    data.configDrift === true ||
    data.config_drift === true;
  const version =
    typeof data.version === "string" && data.version.trim().length > 0 ? data.version.trim() : null;
  const backend =
    typeof data.backend === "string" && data.backend.trim().length > 0 ? data.backend.trim() : null;

  let ready = true;
  if (typeof data.ready === "boolean") {
    ready = data.ready;
  } else if (typeof data.ok === "boolean") {
    ready = data.ok;
  } else if (typeof data.status === "string") {
    const normalizedStatus = data.status.trim().toLowerCase();
    ready = normalizedStatus === "ok" || normalizedStatus === "ready";
  }

  if (blockers.length > 0 || unapprovedRequests.length > 0 || drift) {
    ready = false;
  }

  return {
    ready,
    version,
    backend,
    drift,
    blockers,
    warnings,
    unapprovedRequests,
  };
}

function buildMinimalPreflightEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> {
  const source = env ?? process.env;
  const filtered: Record<string, string> = {};
  for (const key of SAFE_PREFLIGHT_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      filtered[key] = value;
    }
  }
  return filtered;
}

const collectText = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

/** Runs `ai-jail ... status --json -- <command>` and returns structured readiness and blockers. */
export const preflightAiJail = Effect.fn("harnessSandbox.preflightAiJail")(function* (
  input: AiJailPreflightInput,
): Effect.fn.Return<AiJailPreflightResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const args = [
    "--harness",
    mapHarnessNameToAiJail(input.harness),
    "--request-file",
    input.manifestPath,
    "status",
    "--json",
    "--",
    input.command,
  ];
  const proc = ChildProcess.make(input.executable, args, {
    ...(input.cwd !== undefined && input.cwd !== null && input.cwd.trim().length > 0
      ? { cwd: input.cwd }
      : {}),
    env: buildMinimalPreflightEnv(input.env),
    extendEnv: false,
    forceKillAfter: AI_JAIL_KILL_GRACE,
  });

  const outcome = yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(proc);
    const [stdout, exitCode] = yield* Effect.all(
      [
        collectText(child.stdout),
        Stream.runDrain(child.stderr),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map(([out, , code]) => [out, code] as const));
    return { stdout, exitCode };
  }).pipe(
    Effect.scoped,
    Effect.timeout(AI_JAIL_PREFLIGHT_TIMEOUT),
    Effect.catchCause(() =>
      Effect.succeed({
        stdout: "",
        exitCode: 5,
      }),
    ),
  );

  const exitKind = classifyAiJailExitCode(outcome.exitCode);
  const status = parseAiJailStatusJson(outcome.stdout);
  const blockers: Array<HarnessSandboxBlocker> = [...(status?.blockers ?? [])];
  const warnings: ReadonlyArray<string> = status?.warnings ?? [];

  if (status !== null && status.unapprovedRequests.length > 0) {
    blockers.push({
      code: "unapproved_request",
      message: `ai-jail has unapproved requests: ${status.unapprovedRequests.join(", ")}.`,
    });
  }

  if (exitKind !== "ok" && !blockers.some((entry) => entry.code === exitKind)) {
    const messages: Readonly<Record<Exclude<AiJailExitKind, "ok">, string>> = {
      unapproved_request: "ai-jail reported unapproved sandbox requests (exit code 3).",
      host_drift: "ai-jail detected host configuration drift (exit code 4).",
      backend_unavailable: "ai-jail sandbox backend is unavailable (exit code 5).",
      cancelled: "ai-jail preflight was cancelled (exit code 130).",
      error: `ai-jail preflight failed with exit code ${String(outcome.exitCode)}.`,
    };
    blockers.push({
      code: exitKind,
      message: messages[exitKind],
    });
  } else if (exitKind === "ok" && status === null) {
    blockers.push({
      code: "invalid_status_json",
      message: "ai-jail status --json returned unreadable JSON.",
    });
  } else if (
    exitKind === "ok" &&
    status?.drift === true &&
    !blockers.some((b) => b.code === "host_drift")
  ) {
    blockers.push({
      code: "host_drift",
      message: "ai-jail detected host configuration drift.",
    });
  }

  const ready = exitKind === "ok" && status !== null && status.ready && blockers.length === 0;
  return {
    ready,
    exitCode: outcome.exitCode,
    exitKind,
    status,
    blockers,
    warnings,
  };
});
