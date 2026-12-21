// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous O_EXCL/O_NOFOLLOW/lstat/fsync/rename sequence prevents symlink and hardlink races.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous O_EXCL/O_NOFOLLOW/lstat/fsync/rename sequence prevents symlink and hardlink races.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Canonical path containment check against projectRoot uses node:path.
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { ManifestWriteFailed } from "./errors.ts";

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

function resolveCanonicalPath(targetPath: string): string {
  const absolute = NodePath.resolve(targetPath);
  const missingSegments: Array<string> = [];
  let probe = absolute;

  while (true) {
    try {
      const real = NodeFS.realpathSync(probe);
      return missingSegments.length === 0 ? real : NodePath.join(real, ...missingSegments);
    } catch (error) {
      if (!isEnoent(error)) {
        return absolute;
      }
      const parent = NodePath.dirname(probe);
      if (parent === probe) {
        return absolute;
      }
      missingSegments.unshift(NodePath.basename(probe));
      probe = parent;
    }
  }
}

function isInsideDirectory(candidatePath: string, rootPath: string): boolean {
  const relative = NodePath.relative(rootPath, candidatePath);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}

function sanitizeKeySegment(key: string): string {
  const slug = key
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^[.-]+|[.-]+$/g, "")
    .slice(0, 48);
  const digest = NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  return slug.length > 0 ? `${slug}-${digest}` : digest;
}

function assertNotSymlinkOrHardlink(filePath: string): void {
  let stats: NodeFS.Stats;
  try {
    stats = NodeFS.lstatSync(filePath);
  } catch (error) {
    if (isEnoent(error)) {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`Refusing symlink at ${filePath}.`);
  }
  if (!stats.isFile()) {
    throw new Error(`Refusing non-regular file at ${filePath}.`);
  }
  if (stats.nlink > 1) {
    throw new Error(`Refusing hardlinked file (nlink=${String(stats.nlink)}) at ${filePath}.`);
  }
}

function assertDirectoryNotSymlink(dirPath: string): void {
  let stats: NodeFS.Stats;
  try {
    stats = NodeFS.lstatSync(dirPath);
  } catch (error) {
    if (isEnoent(error)) {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`Refusing symlink directory at ${dirPath}.`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Refusing non-directory at ${dirPath}.`);
  }
}

/** Writes a 0o600 file atomically into a 0o700 dir outside projectRoot, refusing symlinks and hardlinks. */
export function writeGuardedPrivateFile(input: {
  readonly stateDir: string;
  readonly key: string;
  readonly extension: string;
  readonly content: string;
  readonly projectRoot?: string | null | undefined;
}): Effect.Effect<string, ManifestWriteFailed> {
  return Effect.try({
    try: () => {
      const resolvedStateDir = NodePath.resolve(input.stateDir);
      assertDirectoryNotSymlink(resolvedStateDir);

      const canonicalStateDir = resolveCanonicalPath(resolvedStateDir);
      const fileName = `${sanitizeKeySegment(input.key)}${input.extension}`;
      const targetPath = NodePath.join(canonicalStateDir, fileName);

      if (input.projectRoot !== undefined && input.projectRoot !== null) {
        const trimmedRoot = input.projectRoot.trim();
        if (trimmedRoot.length > 0) {
          const canonicalProjectRoot = resolveCanonicalPath(trimmedRoot);
          if (
            isInsideDirectory(canonicalStateDir, canonicalProjectRoot) ||
            isInsideDirectory(targetPath, canonicalProjectRoot)
          ) {
            throw new Error(
              `Sandbox state path ${targetPath} must be outside project root ${canonicalProjectRoot}.`,
            );
          }
        }
      }

      NodeFS.mkdirSync(canonicalStateDir, { recursive: true, mode: 0o700 });
      assertDirectoryNotSymlink(canonicalStateDir);
      NodeFS.chmodSync(canonicalStateDir, 0o700);
      assertNotSymlinkOrHardlink(targetPath);

      const nonce = NodeCrypto.randomBytes(8).toString("hex");
      const tempPath = NodePath.join(
        canonicalStateDir,
        `.${fileName}.${String(process.pid)}.${nonce}.tmp`,
      );
      const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
      const flags =
        NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | noFollow;

      let fd: number | undefined;
      try {
        fd = NodeFS.openSync(tempPath, flags, 0o600);
        NodeFS.fchmodSync(fd, 0o600);
        NodeFS.writeFileSync(fd, input.content, "utf8");
        NodeFS.fsyncSync(fd);
        NodeFS.closeSync(fd);
        fd = undefined;

        assertNotSymlinkOrHardlink(targetPath);
        NodeFS.renameSync(tempPath, targetPath);
        NodeFS.chmodSync(targetPath, 0o600);
        return targetPath;
      } catch (error) {
        if (fd !== undefined) {
          try {
            NodeFS.closeSync(fd);
          } catch {
            // Preserve the original write failure.
          }
        }
        try {
          NodeFS.rmSync(tempPath, { force: true });
        } catch {
          // Best-effort temp cleanup.
        }
        throw error;
      }
    },
    catch: (cause) =>
      new ManifestWriteFailed({
        path: input.stateDir,
        detail:
          cause instanceof Error
            ? `Failed to write guarded sandbox file: ${cause.message}`
            : "Failed to write guarded sandbox file.",
        cause,
      }),
  });
}
