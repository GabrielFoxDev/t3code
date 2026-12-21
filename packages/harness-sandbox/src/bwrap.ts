// oxlint-disable-next-line effecttsgo/node-builtin-import -- Distinguishing directory vs file maskPaths/denyPaths uses statSync.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path resolution for mounts and masks uses node:path.
import * as NodePath from "node:path";

import type { HarnessSandboxPolicy } from "@t3tools/contracts";

export interface BuildBwrapCommandInput {
  readonly executable: string;
  readonly policy: HarnessSandboxPolicy;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | null | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly extraWritableRoots?: ReadonlyArray<string> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface BwrapCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

function isExistingDirectory(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveAgainst(entry: string, baseDir: string | null): string {
  if (NodePath.isAbsolute(entry) || baseDir === null) {
    return entry;
  }
  return NodePath.resolve(baseDir, entry);
}

/** Builds Linux bubblewrap argv; env values are never passed in argv to avoid /proc/pid/cmdline leaks. */
export function buildBwrapCommand(input: BuildBwrapCommandInput): BwrapCommand {
  const { policy } = input;
  const cwd =
    input.cwd !== undefined && input.cwd !== null && input.cwd.trim().length > 0
      ? NodePath.resolve(input.cwd)
      : null;
  const homeDir = (input.env?.HOME ?? NodeOS.homedir()).trim();

  const argv: Array<string> = [
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind-try",
    "/bin",
    "/bin",
    "--ro-bind-try",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind-try",
    "/etc",
    "/etc",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--unshare-pid",
    "--die-with-parent",
    "--new-session",
  ];

  if (policy.network === "none") {
    argv.push("--unshare-net");
  }

  if (policy.privateHome && homeDir.length > 0 && NodePath.isAbsolute(homeDir)) {
    argv.push("--tmpfs", homeDir);
  }

  if (cwd !== null) {
    argv.push(policy.lockdown ? "--ro-bind" : "--bind", cwd, cwd);
  }

  if (input.attachmentsDir !== undefined && input.attachmentsDir !== null) {
    const trimmedAttachments = input.attachmentsDir.trim();
    if (trimmedAttachments.length > 0) {
      const resolvedAttachments = NodePath.resolve(trimmedAttachments);
      argv.push("--ro-bind", resolvedAttachments, resolvedAttachments);
    }
  }

  for (const mount of policy.roMaps) {
    const target = mount.target ?? mount.source;
    argv.push("--ro-bind", mount.source, target);
  }

  if (!policy.lockdown) {
    for (const mount of policy.rwMaps) {
      const target = mount.target ?? mount.source;
      argv.push("--bind", mount.source, target);
    }

    for (const root of input.extraWritableRoots ?? []) {
      const trimmedRoot = root.trim();
      if (trimmedRoot.length > 0) {
        const resolvedRoot = NodePath.resolve(trimmedRoot);
        argv.push("--bind", resolvedRoot, resolvedRoot);
      }
    }
  }

  // Apply dotdir hides, masks, and denies after workspace binds so they shadow mounted paths.
  for (const dotdir of policy.hideDotdirs) {
    const target = NodePath.isAbsolute(dotdir)
      ? dotdir
      : homeDir.length > 0
        ? NodePath.resolve(homeDir, dotdir)
        : dotdir;
    argv.push("--tmpfs", target);
  }

  for (const maskPath of policy.maskPaths) {
    const resolvedMask = resolveAgainst(maskPath, cwd);
    if (isExistingDirectory(resolvedMask)) {
      argv.push("--tmpfs", resolvedMask);
    } else {
      argv.push("--ro-bind", "/dev/null", resolvedMask);
    }
  }

  for (const denyPath of policy.denyPaths) {
    const resolvedDeny = resolveAgainst(denyPath, cwd);
    if (isExistingFile(resolvedDeny)) {
      argv.push("--ro-bind", "/dev/null", resolvedDeny);
    } else {
      argv.push("--tmpfs", resolvedDeny);
    }
  }

  if (cwd !== null) {
    argv.push("--chdir", cwd);
  }

  argv.push("--", input.command, ...input.args);
  return { command: input.executable, args: argv };
}
