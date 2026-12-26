// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test fixture setup creates temporary directories via node:fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test fixture paths use node:path.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_HARNESS_SANDBOX_POLICY, type HarnessSandboxPolicy } from "@t3tools/contracts";

import { buildBwrapCommand } from "./bwrap.ts";

function makePolicy(overrides: Partial<HarnessSandboxPolicy> = {}): HarnessSandboxPolicy {
  return {
    ...DEFAULT_HARNESS_SANDBOX_POLICY,
    ...overrides,
  };
}

describe("bwrap", () => {
  it("builds standard sandbox argv with privateHome, attachments ro-bind, masks, denies, and network none", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bwrap-test-"));
    try {
      const workspace = NodePath.join(root, "repo");
      const maskDir = NodePath.join(workspace, "masked-dir");
      const maskFile = NodePath.join(workspace, ".env");
      const denyFile = NodePath.join(workspace, "secret.key");
      const denyDir = NodePath.join(workspace, "secrets");
      NodeFS.mkdirSync(maskDir, { recursive: true });
      NodeFS.mkdirSync(denyDir, { recursive: true });
      NodeFS.writeFileSync(maskFile, "SECRET=1");
      NodeFS.writeFileSync(denyFile, "PRIVATE");

      const wrapped = buildBwrapCommand({
        executable: "/usr/bin/bwrap",
        policy: makePolicy({
          enabled: true,
          network: "none",
          privateHome: true,
          roMaps: [{ source: "/opt/ro", target: "/mnt/ro" }],
          rwMaps: [{ source: "/opt/rw" }],
          maskPaths: ["./.env", maskDir],
          denyPaths: ["./secret.key", denyDir],
          hideDotdirs: [".ssh"],
          envPass: ["ANTHROPIC_API_KEY"],
        }),
        command: "claude",
        args: ["--help"],
        cwd: workspace,
        attachmentsDir: "/tmp/att",
        extraWritableRoots: ["/tmp/extra"],
        env: { HOME: "/home/dev", ANTHROPIC_API_KEY: "sk-ant-do-not-put-in-argv" },
      });

      assert.strictEqual(wrapped.command, "/usr/bin/bwrap");
      const joined = wrapped.args.join(" ");
      assert.include(joined, "--ro-bind /usr /usr");
      assert.include(joined, "--ro-bind-try /bin /bin");
      assert.include(joined, "--ro-bind-try /lib /lib");
      assert.include(joined, "--ro-bind-try /lib64 /lib64");
      assert.include(joined, "--ro-bind-try /etc /etc");
      assert.include(joined, "--proc /proc");
      assert.include(joined, "--dev /dev");
      assert.include(joined, "--tmpfs /tmp");
      assert.include(joined, "--unshare-pid");
      assert.include(joined, "--die-with-parent");
      assert.include(joined, "--new-session");
      assert.include(joined, "--unshare-net");
      assert.include(joined, "--tmpfs /home/dev");
      assert.include(joined, `--bind ${workspace} ${workspace}`);
      assert.include(joined, "--ro-bind /tmp/att /tmp/att");
      assert.include(joined, "--ro-bind /opt/ro /mnt/ro");
      assert.include(joined, "--bind /opt/rw /opt/rw");
      assert.include(joined, "--bind /tmp/extra /tmp/extra");
      assert.include(joined, "--tmpfs /home/dev/.ssh");
      assert.include(joined, `--ro-bind /dev/null ${maskFile}`);
      assert.include(joined, `--tmpfs ${maskDir}`);
      assert.include(joined, `--ro-bind /dev/null ${denyFile}`);
      assert.include(joined, `--tmpfs ${denyDir}`);
      assert.include(joined, `--chdir ${workspace} -- claude --help`);
      assert.notInclude(joined, "sk-ant-do-not-put-in-argv");

      // Masks must appear after the workspace bind so they shadow workspace contents.
      assert.isAbove(
        joined.indexOf(`--ro-bind /dev/null ${maskFile}`),
        joined.indexOf(`--bind ${workspace}`),
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("mounts workspace read-only and omits rwMaps and extraWritableRoots in lockdown mode", () => {
    const wrapped = buildBwrapCommand({
      executable: "bwrap",
      policy: makePolicy({
        enabled: true,
        lockdown: true,
        network: "filtered",
        privateHome: false,
        rwMaps: [{ source: "/opt/rw" }],
      }),
      command: "codex",
      args: [],
      cwd: "/repo",
      extraWritableRoots: ["/tmp/extra"],
      env: { HOME: "/home/dev" },
    });

    const joined = wrapped.args.join(" ");
    assert.include(joined, "--ro-bind /repo /repo");
    assert.notInclude(joined, "--bind /repo /repo");
    assert.notInclude(joined, "--bind /opt/rw");
    assert.notInclude(joined, "--bind /tmp/extra");
    assert.notInclude(joined, "--tmpfs /home/dev");
    assert.notInclude(joined, "--unshare-net");
  });
});
