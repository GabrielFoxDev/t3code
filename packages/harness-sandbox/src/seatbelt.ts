import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path resolution for SBPL rules uses node:path.
import * as NodePath from "node:path";

import type { HarnessSandboxPolicy } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

import type { ManifestWriteFailed } from "./errors.ts";
import { writeGuardedPrivateFile } from "./guardedFile.ts";

export interface BuildSeatbeltProfileInput {
  readonly policy: HarnessSandboxPolicy;
  readonly cwd?: string | null | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly extraWritableRoots?: ReadonlyArray<string> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface BuildSeatbeltCommandInput {
  readonly executable: string;
  readonly profilePath: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export interface SeatbeltCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

function escapeSbplString(value: string): string {
  return value
    .replaceAll(/[\0\r\n]/g, "")
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"');
}

function sbplSubpath(targetPath: string): string {
  return `(subpath "${escapeSbplString(targetPath)}")`;
}

function resolveAgainst(entry: string, baseDir: string | null): string {
  if (NodePath.isAbsolute(entry) || baseDir === null) {
    return entry;
  }
  return NodePath.resolve(baseDir, entry);
}

/** Generates a macOS Seatbelt SBPL v1 profile enforcing filesystem, lockdown, and network rules. */
export function buildSeatbeltProfile(input: BuildSeatbeltProfileInput): string {
  const { policy } = input;
  const cwd =
    input.cwd !== undefined && input.cwd !== null && input.cwd.trim().length > 0
      ? NodePath.resolve(input.cwd)
      : null;
  const homeDir = (input.env?.HOME ?? NodeOS.homedir()).trim();

  const lines: Array<string> = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow signal (target self))",
    "(allow sysctl-read)",
    "(allow mach-lookup)",
    "(allow file-read-metadata)",
    "(allow file-read*",
    `  ${sbplSubpath("/System")}`,
    `  ${sbplSubpath("/usr")}`,
    `  ${sbplSubpath("/bin")}`,
    `  ${sbplSubpath("/sbin")}`,
    `  ${sbplSubpath("/Library")}`,
    `  ${sbplSubpath("/private/var/select")}`,
    `  ${sbplSubpath("/dev")}`,
    '  (literal "/etc")',
    `  ${sbplSubpath("/private/etc")})`,
    "(allow file-write*",
    `  ${sbplSubpath("/tmp")}`,
    `  ${sbplSubpath("/private/tmp")}`,
    '  (literal "/dev/null")',
    '  (literal "/dev/zero")',
    '  (literal "/dev/tty"))',
  ];

  if (policy.network === "none") {
    lines.push("(deny network*)");
  } else if (policy.network === "filtered") {
    lines.push("(deny network*)");
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
    for (const port of policy.forwardPorts) {
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
        lines.push(`(allow network-outbound (remote tcp "localhost:${String(port)}"))`);
      }
    }
  } else {
    lines.push("(allow network*)");
  }

  if (policy.privateHome && homeDir.length > 0 && NodePath.isAbsolute(homeDir)) {
    lines.push(`(deny file-read* file-write* ${sbplSubpath(homeDir)})`);
  }

  if (cwd !== null) {
    lines.push(`(allow file-read* ${sbplSubpath(cwd)})`);
    if (!policy.lockdown) {
      lines.push(`(allow file-write* ${sbplSubpath(cwd)})`);
    }
  }

  if (input.attachmentsDir !== undefined && input.attachmentsDir !== null) {
    const trimmedAttachments = input.attachmentsDir.trim();
    if (trimmedAttachments.length > 0) {
      const resolvedAttachments = NodePath.resolve(trimmedAttachments);
      lines.push(`(allow file-read* ${sbplSubpath(resolvedAttachments)})`);
      lines.push(`(deny file-write* ${sbplSubpath(resolvedAttachments)})`);
    }
  }

  for (const mount of policy.roMaps) {
    lines.push(`(allow file-read* ${sbplSubpath(mount.source)})`);
    lines.push(`(deny file-write* ${sbplSubpath(mount.source)})`);
  }

  if (!policy.lockdown) {
    for (const mount of policy.rwMaps) {
      lines.push(`(allow file-read* file-write* ${sbplSubpath(mount.source)})`);
    }
    for (const root of input.extraWritableRoots ?? []) {
      const trimmedRoot = root.trim();
      if (trimmedRoot.length > 0) {
        lines.push(`(allow file-read* file-write* ${sbplSubpath(NodePath.resolve(trimmedRoot))})`);
      }
    }
  }

  // Later deny rules take precedence in SBPL, so dotdir, mask, and deny rules come last.

  for (const dotdir of policy.hideDotdirs) {
    const target = NodePath.isAbsolute(dotdir)
      ? dotdir
      : homeDir.length > 0
        ? NodePath.resolve(homeDir, dotdir)
        : dotdir;
    lines.push(`(deny file-read* file-write* ${sbplSubpath(target)})`);
  }

  for (const maskPath of policy.maskPaths) {
    const resolvedMask = resolveAgainst(maskPath, cwd);
    lines.push(`(deny file-read* file-write* ${sbplSubpath(resolvedMask)})`);
  }

  for (const denyPath of policy.denyPaths) {
    const resolvedDeny = resolveAgainst(denyPath, cwd);
    lines.push(`(deny file-read* file-write* ${sbplSubpath(resolvedDeny)})`);
  }

  return `${lines.join("\n")}\n`;
}

/** Atomically writes a 0o600 Seatbelt profile inside a 0o700 dir outside projectRoot. */
export function writeSeatbeltProfile(
  stateDir: string,
  key: string,
  profile: string,
  projectRoot?: string | null,
): Effect.Effect<string, ManifestWriteFailed> {
  return writeGuardedPrivateFile({
    stateDir,
    key,
    extension: ".sb",
    content: profile,
    projectRoot,
  });
}

/** Builds the `sandbox-exec` invocation referencing a generated Seatbelt profile file. */
export function buildSeatbeltCommand(input: BuildSeatbeltCommandInput): SeatbeltCommand {
  return {
    command: input.executable,
    args: ["-f", input.profilePath, "--", input.command, ...input.args],
  };
}
