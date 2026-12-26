// oxlint-disable effecttsgo/node-builtin-import -- spawns fixture scripts, inspects temp file permissions, and tests raw HTTP/SSE endpoints.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_HARNESS_SANDBOX_POLICY,
  DEFAULT_MICROSANDBOX_BOOTSTRAP_CONFIG,
  MicrosandboxNetworkPolicy,
  MicrosandboxSpec,
  ProjectId,
  ProviderInstanceId,
  type HarnessSandboxPolicy,
  type HubStreamEvent,
} from "@t3tools/contracts";
import * as HarnessSandbox from "@t3tools/harness-sandbox";
import * as Microsandbox from "@t3tools/microsandbox";
import * as SessionHub from "@t3tools/session-hub";
import { AgentScope, AgentScopeLaunchContext } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { afterEach, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as MicrosandboxServerService from "../microsandbox/MicrosandboxServerService.ts";
import { codexAppServerReuseKey } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as AgentScopeLive from "../process/agentScope.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CentralHubServerService from "./CentralHubServerService.ts";

const HOST_PATH = process.env.PATH ?? "";
const decodeMicrosandboxSpec = Schema.decodeUnknownEffect(MicrosandboxSpec);
const decodeNetworkPolicy = Schema.decodeUnknownEffect(MicrosandboxNetworkPolicy);

class IntegrationTestError extends Schema.TaggedError<IntegrationTestError>()(
  "IntegrationTestError",
  { cause: Schema.Defect() },
) {}

const tryAsync = <A>(fn: () => Promise<A>): Effect.Effect<A, IntegrationTestError> =>
  Effect.tryPromise({
    try: fn,
    catch: (cause) => new IntegrationTestError({ cause }),
  });

const httpRequest = (
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Effect.Effect<{ readonly status: number; readonly body: string }, IntegrationTestError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
        const parsed = new URL(url);
        const req = NodeHttp.request(
          parsed,
          {
            method: options.method ?? "GET",
            headers: options.headers,
          },
          (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", reject);
        if (options.body !== undefined) {
          req.write(options.body);
        }
        req.end();
      }),
    catch: (cause) => new IntegrationTestError({ cause }),
  });

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeAiJail(dir: string, exitCode = 0): string {
  const scriptPath = NodePath.join(dir, "ai-jail");
  const statusJson =
    exitCode === 0
      ? JSON.stringify({
          version: "1.0.0",
          schema_version: 1,
          project: { canonical_path: dir, policy_path: dir, profile_present: true },
          harnesses: ["claude"],
          grants: { restricted: [], allowed: [], open: [] },
          requests: { approved: [], pending: [] },
          blockers: [],
        })
      : JSON.stringify({
          version: "1.0.0",
          schema_version: 1,
          project: { canonical_path: dir, policy_path: dir, profile_present: true },
          harnesses: ["claude"],
          grants: { restricted: [], allowed: [], open: [] },
          requests: { approved: [], pending: ["host:api.anthropic.com"] },
          blockers: [{ code: "required_grant_not_approved", message: "Pending approval" }],
        });
  NodeFS.writeFileSync(
    scriptPath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "ai-jail 1.16.0"
  exit 0
fi
for arg in "$@"; do
  if [ "$arg" = "status" ]; then
    echo '${statusJson}'
    exit ${exitCode}
  fi
done
exec echo "FAKE_AI_JAIL" "$@"
`,
    { mode: 0o755 },
  );
  return scriptPath;
}

const makeOrchestratorLayer = (orchDir: string, driver: Microsandbox.MicrosandboxDriverShape) =>
  Effect.gen(function* () {
    const baseConfig = yield* ServerConfig.ServerConfig;
    const config: ServerConfig.ServerConfig["Service"] = {
      ...baseConfig,
      role: "orchestrator",
      enableEmbeddedHub: true,
    };
    const path = yield* Path.Path;
    return MicrosandboxServerService.layer.pipe(
      Layer.provideMerge(CentralHubServerService.layer),
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(
        Layer.succeed(MicrosandboxServerService.MicrosandboxServerDriverOverride, driver),
      ),
      Layer.provide(
        Layer.succeed(
          MicrosandboxServerService.MicrosandboxServerDbPathOverride,
          path.join(config.stateDir, "microsandbox.sqlite"),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          CentralHubServerService.CentralHubDbPathOverride,
          path.join(config.stateDir, "hub.sqlite"),
        ),
      ),
    );
  }).pipe(Effect.provide(ServerConfig.layerTest(orchDir, orchDir)));

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it.layer(NodeServices.layer)(
  "Orchestrator, Microsandbox, Central Hub, and OS Harness Sandbox E2E",
  (it) => {
    it.effect(
      "enforces per-project ai-jail sandboxing, strips t3.json widening, guards manifest secrets, fails closed, and isolates Codex reuse keys",
      () =>
        Effect.gen(function* () {
          const root = makeTempDir("t3-e2e-sbx-");
          const binDir = NodePath.join(root, "bin");
          const stateDir = NodePath.join(root, "state");
          const projectARoot = NodePath.join(root, "project-a");
          const projectBRoot = NodePath.join(root, "project-b");
          NodeFS.mkdirSync(binDir, { recursive: true });
          NodeFS.mkdirSync(stateDir, { recursive: true });
          NodeFS.mkdirSync(projectARoot, { recursive: true });
          NodeFS.mkdirSync(projectBRoot, { recursive: true });
          const fakeAiJail = makeFakeAiJail(binDir, 0);

          const secretValue = "sk-ant-super-secret-value-999";
          const env: NodeJS.ProcessEnv = {
            PATH: `${binDir}:${HOST_PATH}`,
            ANTHROPIC_API_KEY: secretValue,
          };

          const policyA = yield* HarnessSandbox.resolveEffectiveHarnessSandboxPolicy({
            envDefault: DEFAULT_HARNESS_SANDBOX_POLICY,
            projectOverride: {
              ...DEFAULT_HARNESS_SANDBOX_POLICY,
              enabled: true,
              backend: "ai-jail",
              enforcement: "enforce",
              network: "filtered",
              allowHosts: ["api.anthropic.com"],
              maskPaths: ["./.env"],
            },
            projectFileConstraint: {
              enabled: true,
              network: "unrestricted",
              rwMaps: ["/etc"],
              allowPrivateHosts: ["10.0.0.1:8000"],
              extraArgs: ["--network"],
            },
            projectRoot: projectARoot,
            cwd: projectARoot,
          });

          expect(policyA.policy.enabled).toBe(true);
          expect(policyA.policy.network).toBe("filtered");
          expect(policyA.policy.rwMaps).toEqual([]);
          expect(policyA.policy.allowPrivateHosts).toEqual([]);
          expect(policyA.policy.extraArgs).toEqual([]);
          expect(policyA.warnings.length).toBeGreaterThanOrEqual(4);

          const policyB = yield* HarnessSandbox.resolveEffectiveHarnessSandboxPolicy({
            envDefault: DEFAULT_HARNESS_SANDBOX_POLICY,
            projectRoot: projectBRoot,
            cwd: projectBRoot,
          });
          expect(policyB.policy.enabled).toBe(false);

          const keyA = codexAppServerReuseKey({
            instanceId: ProviderInstanceId.make("codex"),
            harnessSandboxPolicy: policyA.policy,
            projectRoot: projectARoot,
          });
          const keyB = codexAppServerReuseKey({
            instanceId: ProviderInstanceId.make("codex"),
            harnessSandboxPolicy: policyB.policy,
            projectRoot: projectBRoot,
          });
          expect(keyA).not.toBe(keyB);

          const sandboxLayer = HarnessSandbox.layer({
            stateDir,
            env,
            platform: "linux",
          });
          const scopeLayer = Layer.merge(
            AgentScopeLive.layer.pipe(
              Layer.provideMerge(sandboxLayer),
              Layer.provide(ProcessRunner.layer),
              Layer.provide(ServerConfig.layerTest(projectARoot, root)),
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(Layer.succeed(HostProcess.Environment, env)),
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(AgentScopeLaunchContext, {
              projectId: ProjectId.make("proj-a"),
              projectRoot: projectARoot,
              cwd: projectARoot,
              harnessName: "claude",
              harnessSandboxPolicy: policyA.policy,
            }),
          );

          const wrapped = yield* Effect.gen(function* () {
            const scope = yield* AgentScope;
            return yield* scope.wrap({
              command: "/bin/echo",
              args: ["hello-sandbox"],
              name: "claude",
              cwd: projectARoot,
              projectId: ProjectId.make("proj-a"),
              projectRoot: projectARoot,
              env,
            });
          }).pipe(Effect.provide(scopeLayer));

          const aiJailIdx = wrapped.command === fakeAiJail ? -1 : wrapped.args.indexOf(fakeAiJail);
          expect(wrapped.command === fakeAiJail || aiJailIdx >= 0).toBe(true);
          const aiJailArgs = aiJailIdx >= 0 ? wrapped.args.slice(aiJailIdx + 1) : wrapped.args;
          expect(aiJailArgs).toContain("--harness");
          expect(aiJailArgs).toContain("claude");
          expect(aiJailArgs).toContain("--no-save-config");
          const reqFlagIndex = aiJailArgs.indexOf("--request-file");
          expect(reqFlagIndex).toBeGreaterThanOrEqual(0);
          const manifestPath = aiJailArgs[reqFlagIndex + 1]!;
          expect(manifestPath.startsWith(projectARoot)).toBe(false);
          expect(NodeFS.statSync(manifestPath).mode & 0o777).toBe(0o600);
          const manifestRaw = NodeFS.readFileSync(manifestPath, "utf8");
          expect(manifestRaw).not.toContain(secretValue);
          const manifest = JSON.parse(manifestRaw) as { version: number; requester: string };
          expect(manifest.version).toBe(1);
          expect(manifest.requester).toBe("t3code");

          // Exit code 3 under enforcement="enforce" must fail closed.
          const blockedBinDir = NodePath.join(root, "bin-blocked");
          NodeFS.mkdirSync(blockedBinDir, { recursive: true });
          makeFakeAiJail(blockedBinDir, 3);
          const blockedEnv: NodeJS.ProcessEnv = {
            PATH: `${blockedBinDir}:${HOST_PATH}`,
          };
          const blockedPolicy: HarnessSandboxPolicy = {
            ...policyA.policy,
            enforcement: "enforce",
          };
          const blockedLayer = Layer.merge(
            AgentScopeLive.layer.pipe(
              Layer.provideMerge(
                HarnessSandbox.layer({ stateDir, env: blockedEnv, platform: "linux" }),
              ),
              Layer.provide(ProcessRunner.layer),
              Layer.provide(ServerConfig.layerTest(projectARoot, root)),
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(Layer.succeed(HostProcess.Environment, blockedEnv)),
              Layer.provide(NodeServices.layer),
            ),
            Layer.succeed(AgentScopeLaunchContext, {
              projectId: ProjectId.make("proj-a"),
              projectRoot: projectARoot,
              cwd: projectARoot,
              harnessName: "claude",
              harnessSandboxPolicy: blockedPolicy,
            }),
          );
          const exit = yield* Effect.gen(function* () {
            const scope = yield* AgentScope;
            return yield* scope.wrap({
              command: "/bin/echo",
              args: ["should-fail"],
              name: "claude",
              cwd: projectARoot,
              projectRoot: projectARoot,
              env: blockedEnv,
            });
          }).pipe(Effect.provide(blockedLayer), Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            expect(Cause.pretty(exit.cause)).toContain("PreflightBlocked");
          }
        }),
    );

    it.effect(
      "coordinates persistent microsandboxes, scoped hub tokens, SSE streaming, tenant isolation, offline FTS5 search, fork, and restart durability",
      () =>
        Effect.gen(function* () {
          const hubDir = makeTempDir("t3-e2e-hub-");
          const orchDir = makeTempDir("t3-e2e-orch-");
          const driver = Microsandbox.makeInMemoryMicrosandboxDriver();

          // 1) Standalone HTTP Central Session Hub with disk SQLite + SSE stream
          const hub1 = yield* Effect.acquireRelease(
            tryAsync(() =>
              SessionHub.startStandaloneSessionHub({
                host: "127.0.0.1",
                port: 0,
                dataDir: hubDir,
              }),
            ),
            (hub) => tryAsync(() => hub.close()).pipe(Effect.ignore),
          );
          expect(hub1.adminToken).not.toBeNull();
          const adminToken = hub1.adminToken!;

          const sseEvents: HubStreamEvent[] = [];
          const sseReady = yield* Deferred.make<void>();
          let sseBuffer = "";

          const sseStatus = yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () =>
                new Promise<{ readonly req: NodeHttp.ClientRequest; readonly status: number }>(
                  (resolve, reject) => {
                    const req = NodeHttp.get(
                      `${hub1.url}/api/hub/v1/stream`,
                      { headers: { authorization: `Bearer ${adminToken}` } },
                      (res) => {
                        res.setEncoding("utf8");
                        res.on("data", (chunk: string) => {
                          sseBuffer += chunk;
                          const frames = sseBuffer.split("\n\n");
                          sseBuffer = frames.pop() ?? "";
                          for (const frame of frames) {
                            const dataLine = frame
                              .split("\n")
                              .find((line) => line.startsWith("data: "));
                            if (dataLine !== undefined) {
                              sseEvents.push(JSON.parse(dataLine.slice(6)) as HubStreamEvent);
                            }
                          }
                          if (
                            sseEvents.some((e) => e._tag === "EnvironmentUpdated") &&
                            sseEvents.some((e) => e._tag === "SyncBatchIngested")
                          ) {
                            Deferred.doneUnsafe(sseReady, Exit.void);
                          }
                        });
                        resolve({ req, status: res.statusCode ?? 0 });
                      },
                    );
                    req.on("error", reject);
                  },
                ),
              catch: (cause) => new IntegrationTestError({ cause }),
            }),
            ({ req }) =>
              Effect.sync(() => {
                req.destroy();
              }),
          );
          expect(sseStatus.status).toBe(200);

          // 2) Mint scoped tenant tokens for Sandbox A and Sandbox B
          const tokenA = hub1.store.mintToken({
            label: "sandbox-a",
            role: "sandbox",
            boundEnvironmentId: "env-sbx-a",
            scopes: ["sync:write"],
          });
          const tokenB = hub1.store.mintToken({
            label: "sandbox-b",
            role: "sandbox",
            boundEnvironmentId: "env-sbx-b",
            scopes: ["sync:write"],
          });

          const clientA = new SessionHub.HubSyncClient({
            hubUrl: hub1.url,
            token: tokenA.token,
            environmentId: "env-sbx-a",
            label: "Sandbox A",
            role: "sandbox",
            sandboxId: "sbx-a",
            sandboxName: "worker-a",
          });

          // 3) Tenant isolation: Sandbox A token MUST get 403 when spoofing Sandbox B
          const spoofResp = yield* httpRequest(
            `${hub1.url}/api/hub/v1/environments/env-sbx-b/heartbeat`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${tokenA.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ status: "online" }),
            },
          );
          expect(spoofResp.status).toBe(403);

          // Register & sync Sandbox A full session/thread state
          yield* tryAsync(() => clientA.register());
          const syncRes = yield* tryAsync(() =>
            clientA.syncBatch({
              baseSequence: 0,
              throughSequence: 2,
              projects: [
                {
                  projectId: "proj-1",
                  title: "Alpha Service",
                  workspaceRoot: "/workspace",
                  repositoryKey: "acme/alpha",
                  updatedAt: "2026-12-21T19:00:00.000Z",
                },
              ],
              threads: [
                {
                  threadId: "thr-1",
                  projectId: "proj-1",
                  title: "Debug persistent microVM volume",
                  status: "running",
                  model: "claude-sonnet-4-5",
                  providerInstanceId: "claudeAgent",
                  branch: "feat/persist",
                  parentThreadId: null,
                  createdAt: "2026-12-21T19:00:00.000Z",
                  updatedAt: "2026-12-21T19:01:00.000Z",
                  deletedAt: null,
                  payload: {},
                },
              ],
              providerSessions: [
                {
                  sessionId: "sess-1",
                  threadId: "thr-1",
                  providerInstanceId: "claudeAgent",
                  driver: "claudeAgent",
                  nativeSessionId: "native-claude-1",
                  status: "ready",
                  updatedAt: "2026-12-21T19:01:00.000Z",
                  payload: {},
                },
              ],
              runs: [
                {
                  runId: "run-1",
                  threadId: "thr-1",
                  status: "completed",
                  startedAt: "2026-12-21T19:00:10.000Z",
                  completedAt: "2026-12-21T19:00:55.000Z",
                  errorSummary: null,
                  payload: {},
                },
              ],
              messages: [
                {
                  messageId: "msg-1",
                  threadId: "thr-1",
                  role: "user",
                  text: "Verify hypervisor snapshot durability for quantum-widget",
                  ordinal: 0,
                  createdAt: "2026-12-21T19:00:10.000Z",
                  payload: {},
                },
              ],
              turnItems: [],
              events: [
                {
                  sequence: 1,
                  eventId: "evt-1",
                  threadId: "thr-1",
                  eventType: "thread.created",
                  occurredAt: "2026-12-21T19:00:00.000Z",
                  payload: {},
                },
                {
                  sequence: 2,
                  eventId: "evt-2",
                  threadId: "thr-1",
                  eventType: "message.appended",
                  occurredAt: "2026-12-21T19:00:10.000Z",
                  payload: {},
                },
              ],
            }),
          );
          expect(syncRes.lastSyncedSequence).toBe(2);

          // Wait for both SSE events without a fixed sleep.
          yield* Deferred.await(sseReady);
          expect(sseEvents.some((e) => e._tag === "EnvironmentUpdated")).toBe(true);
          expect(sseEvents.some((e) => e._tag === "SyncBatchIngested")).toBe(true);

          // Confirm token B works for env-sbx-b too (and cannot read admin endpoints)
          const adminDeny = yield* httpRequest(`${hub1.url}/api/hub/v1/tokens`, {
            headers: { authorization: `Bearer ${tokenB.token}` },
          });
          expect(adminDeny.status).toBe(403);

          // Pause Sandbox A & stop client -> Hub still serves thread detail & FTS5 search!
          yield* tryAsync(() => clientA.heartbeat("paused"));
          yield* tryAsync(() => clientA.heartbeat("stopped"));
          const adminClient = new SessionHub.HubSyncClient({
            hubUrl: hub1.url,
            token: adminToken,
            environmentId: "admin",
            label: "Admin",
            role: "orchestrator",
          });
          const detail = yield* tryAsync(() => adminClient.getThread("env-sbx-a", "thr-1"));
          expect(detail.environment.status).toBe("stopped");
          expect(detail.providerSessions[0]?.nativeSessionId).toBe("native-claude-1");
          const hits = yield* tryAsync(() => adminClient.search({ query: "quantum-widget" }));
          expect(hits.hits.length).toBe(1);
          expect(hits.hits[0]?.threadId).toBe("thr-1");
          expect(hits.hits[0]?.environmentStatus).toBe("stopped");

          // 4) Orchestrator MicrosandboxServerService + Embedded Hub lifecycle, fork & volume persistence
          const orchLayer = yield* makeOrchestratorLayer(orchDir, driver);
          yield* Effect.gen(function* () {
            const msb = yield* MicrosandboxServerService.MicrosandboxServerService;
            const hub = yield* CentralHubServerService.CentralHubServerService;
            expect(hub.isEnabled).toBe(true);

            const network = yield* decodeNetworkPolicy({ mode: "filtered" });
            const spec = yield* decodeMicrosandboxSpec({
              name: "persist-worker",
              image: "microsandbox/node:22",
              cpus: 2,
              memoryMiB: 1024,
              persistent: true,
              workdir: "/workspace",
              securityProfile: "default",
              volumes: [{ name: "vol-persist", guestPath: "/workspace", createIfMissing: true }],
              network,
              envs: {},
              secretEnvs: [],
              labels: {},
              t3Bootstrap: {
                ...DEFAULT_MICROSANDBOX_BOOTSTRAP_CONFIG,
                syncToHub: true,
                autoPairPeerLink: false,
              },
            });
            const created = yield* msb.create(spec);
            expect(created.hubTokenId).not.toBeNull();
            expect(created.environmentId).not.toBeNull();

            yield* msb.start(created.id);
            yield* msb.exec({ id: created.id, command: "write", args: ["note.txt", "persisted!"] });
            yield* msb.pause(created.id);
            expect(
              (yield* hub.listEnvironments()).find((e) => e.environmentId === created.environmentId)
                ?.status,
            ).toBe("paused");
            yield* msb.resume(created.id);
            yield* msb.checkpoint({ id: created.id, name: "snap-1" });
            const forked = yield* msb.fork({
              id: created.id,
              name: "persist-worker-fork",
              snapshotName: "snap-1",
              autoStart: true,
            });
            expect(forked.parentSandboxId).toBe(created.id);
            yield* msb.stop(created.id);
            expect(
              (yield* hub.listEnvironments()).find((e) => e.environmentId === created.environmentId)
                ?.status,
            ).toBe("stopped");
            yield* msb.destroy(created.id, { removeVolumes: false });
          }).pipe(Effect.provide(orchLayer));

          // Close hub1 cleanly before reopening hubDir from disk.
          sseStatus.req.destroy();
          yield* tryAsync(() => hub1.close());

          // 5) Restart standalone Hub from disk -> verify durability!
          const hub2 = yield* Effect.acquireRelease(
            tryAsync(() =>
              SessionHub.startStandaloneSessionHub({
                host: "127.0.0.1",
                port: 0,
                dataDir: hubDir,
              }),
            ),
            (hub) => tryAsync(() => hub.close()).pipe(Effect.ignore),
          );
          const restartedSearch = hub2.store.searchThreadsAndMessages({
            query: "quantum-widget",
          });
          expect(restartedSearch.hits.length).toBe(1);
          expect(restartedSearch.hits[0]?.threadTitle).toBe("Debug persistent microVM volume");
          expect(hub2.store.listTokens().length).toBeGreaterThanOrEqual(3);
        }),
    );
  },
);
