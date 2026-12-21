// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test fixture verification inspects file modes via node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test fixture paths use node:path.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_HARNESS_SANDBOX_POLICY, type HarnessSandboxPolicy } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { buildSeatbeltCommand, buildSeatbeltProfile, writeSeatbeltProfile } from "./seatbelt.ts";

function makePolicy(overrides: Partial<HarnessSandboxPolicy> = {}): HarnessSandboxPolicy {
  return {
    ...DEFAULT_HARNESS_SANDBOX_POLICY,
    ...overrides,
  };
}

describe("seatbelt", () => {
  it("generates SBPL v1 profile with privateHome before workspace allow and masks/denies last", () => {
    const profile = buildSeatbeltProfile({
      policy: makePolicy({
        enabled: true,
        lockdown: false,
        privateHome: true,
        network: "none",
        roMaps: [{ source: "/opt/ro" }],
        rwMaps: [{ source: "/opt/rw" }],
        maskPaths: ["./.env", '/repo/weird"path)\n(allow default)'],
        denyPaths: ["/repo/secrets"],
        hideDotdirs: [".ssh"],
      }),
      cwd: "/Users/dev/repo",
      attachmentsDir: "/Users/dev/attachments",
      extraWritableRoots: ["/tmp/extra"],
      env: { HOME: "/Users/dev" },
    });

    assert.include(profile, "(version 1)");
    assert.include(profile, "(deny default)");
    assert.include(profile, "(allow process-exec)");
    assert.include(profile, "(allow process-fork)");
    assert.include(profile, "(deny network*)");
    assert.include(profile, '(allow file-read* (subpath "/Users/dev/repo"))');
    assert.include(profile, '(allow file-write* (subpath "/Users/dev/repo"))');
    assert.include(profile, '(allow file-read* (subpath "/Users/dev/attachments"))');
    assert.include(profile, '(deny file-write* (subpath "/Users/dev/attachments"))');
    assert.include(profile, '(allow file-read* file-write* (subpath "/opt/rw"))');
    assert.include(profile, '(allow file-read* file-write* (subpath "/tmp/extra"))');
    assert.include(profile, '(deny file-read* file-write* (subpath "/Users/dev/.ssh"))');
    assert.include(profile, '(deny file-read* file-write* (subpath "/Users/dev/repo/.env"))');
    assert.include(profile, '(deny file-read* file-write* (subpath "/repo/secrets"))');
    // Injection characters are escaped/stripped inside quoted SBPL strings.
    assert.notInclude(profile, "\n(allow default)");

    const homeDenyIdx = profile.indexOf('(deny file-read* file-write* (subpath "/Users/dev"))');
    const cwdAllowIdx = profile.indexOf('(allow file-read* (subpath "/Users/dev/repo"))');
    const maskDenyIdx = profile.indexOf(
      '(deny file-read* file-write* (subpath "/Users/dev/repo/.env"))',
    );
    assert.isBelow(homeDenyIdx, cwdAllowIdx);
    assert.isAbove(maskDenyIdx, cwdAllowIdx);
  });

  it("omits workspace write and rwMaps in lockdown mode and restricts filtered network to localhost", () => {
    const profile = buildSeatbeltProfile({
      policy: makePolicy({
        enabled: true,
        lockdown: true,
        network: "filtered",
        forwardPorts: [7070],
        rwMaps: [{ source: "/opt/rw" }],
      }),
      cwd: "/repo",
      extraWritableRoots: ["/tmp/extra"],
      env: { HOME: "/Users/dev" },
    });

    assert.include(profile, '(allow file-read* (subpath "/repo"))');
    assert.notInclude(profile, '(allow file-write* (subpath "/repo"))');
    assert.notInclude(profile, "/opt/rw");
    assert.notInclude(profile, "/tmp/extra");
    assert.include(profile, "(deny network*)");
    assert.include(profile, '(allow network-outbound (remote ip "localhost:*"))');
    assert.include(profile, '(allow network-outbound (remote tcp "localhost:7070"))');
  });

  it.effect("writes guarded 0600 profile outside checkout and builds sandbox-exec command", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-seatbelt-test-"));
      try {
        const profile = buildSeatbeltProfile({
          policy: makePolicy({ enabled: true, network: "unrestricted" }),
          cwd: NodePath.join(root, "repo"),
          env: { HOME: root },
        });
        assert.include(profile, "(allow network*)");
        const profilePath = yield* writeSeatbeltProfile(
          NodePath.join(root, "state"),
          "claude-sbx",
          profile,
          NodePath.join(root, "repo"),
        );
        assert.strictEqual(NodeFS.statSync(profilePath).mode & 0o777, 0o600);

        const wrapped = buildSeatbeltCommand({
          executable: "/usr/bin/sandbox-exec",
          profilePath,
          command: "claude",
          args: ["--version"],
        });
        assert.deepStrictEqual(wrapped, {
          command: "/usr/bin/sandbox-exec",
          args: ["-f", profilePath, "--", "claude", "--version"],
        });
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
