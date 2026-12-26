# Microsandbox, Centralized Session Hub, and OS-Level Harness Sandboxing

This document describes the three integrated subsystems enabling orchestrated persistent microVMs, centralized session/thread history across connected sandboxes, and mandatory per-project OS-level isolation for coding agent harnesses launched by T3 Code.

## Architecture Overview

```mermaid
flowchart LR
  subgraph Client["Web / Desktop / Mobile / CLI"]
    UI["Settings & Hub Explorer"]
  end

  subgraph Orch["Orchestrator T3 Server (--role orchestrator)"]
    MSB["MicrosandboxServerService"]
    HUB["CentralHubServerService (/api/hub/v1/* + hub.sqlite FTS5)"]
    BRIDGE["HubEventBridge"]
    PEERS["PeerLinks / RemoteDelegation"]
  end

  subgraph VM["Persistent Microsandbox (superradcompany/microsandbox)"]
    SBX["Sandbox T3 Server (--role sandbox)"]
    VOL["Persistent Volumes (/workspace, /var/lib/t3code)"]
    JAIL["AgentScope + HarnessSandbox (ai-jail / bwrap / sandbox-exec)"]
    AGENT["Agent Harness (claude, codex, acp, opencode, pi, muse, antigravity)"]
  end

  UI -- "WS RPC / HTTP" --> Orch
  MSB -- "create / start / pause / resume / checkpoint / fork" --> VM
  SBX -- "HubSyncClient (scoped sync:write token)" --> HUB
  BRIDGE -- "local events & projections" --> HUB
  PEERS -- "delegate_task / MCP" --> SBX
  SBX --> JAIL --> AGENT
  SBX --- VOL
```

## 1. Per-Project OS-Level Harness Sandboxing (`@t3tools/harness-sandbox`)

Every coding agent harness launched by T3 (`claude` native and script entries, `codex`, `acp` including `antigravity` and Linux cgroup-leased launches, `opencode`, `pi`, and `muse`) runs through `AgentScope.wrap`, backed by `HarnessSandboxService`.

### Backends

- **`ai-jail` (preferred)**: Implements the `akitaonrails/ai-jail` v1 wrapper integration contract:
  - Declares `--harness <name>` and `--no-save-config`.
  - Writes a guarded schema-v1 JSON `--request-file` outside the canonical project checkout (`0o700` dir, `O_EXCL | O_NOFOLLOW`, `0o600` file, `fsync`, atomic rename, refuses symlinks/hardlinks).
  - Never includes secret or environment variable values in request manifests or argv.
  - Runs read-only `status --json` preflight and maps exit codes (`0` ready, `3` unapproved request, `4` host drift, `5` backend unavailable, `130` cancelled).
- **`bwrap` (Linux fallback)**: `bubblewrap` with read-only system dirs, `/proc`, `/dev`, `/tmp`, private tmpfs `$HOME`, `--unshare-pid`, `--die-with-parent`, `--new-session`, `--unshare-net` when `network === "none"`, workspace `--bind` (or `--ro-bind` in lockdown), read-only `attachmentsDir`, and `maskPaths`/`denyPaths`/`hideDotdirs`.
- **`sandbox-exec` (macOS fallback)**: Generates a guarded `0o600` Seatbelt SBPL profile outside the checkout.

### Layering & Fail-Closed Enforcement

- On Linux with systemd, `systemd-run --user --scope` stays on the **outside** (preserving cgroup memory accounting and OOM/SIGKILL tree reaping) while `ai-jail`/`bwrap` wraps the **inner** harness command.
- On macOS, OS sandboxing wraps the command while preserving the native process tracker.
- Under `enforcement: "enforce"` (the default when enabled), missing backends or blocked preflights fail the session open with a typed `HarnessSandboxError` before spawning, and `AgentScope.wrap` aborts via `Effect.die` as defense-in-depth.
- `codexAppServerReuseKey` incorporates `harnessSandboxPolicyDigest(policy, projectRoot)` so projects with distinct sandbox configurations never share a Codex app-server process.

### Security Boundary: Trusted Settings vs. `t3.json`

- **Trusted policy**: Configured in `ServerSettings.harnessSandbox` and per-project in `ServerSettings.projectSettingsOverrides[projectId].harnessSandbox`.
- **Checked-in `t3.json` (`harnessSandbox`)**: Strictly **narrowing-only**. Repositories may enable sandboxing (`enabled: true`), tighten to `lockdown: true`, narrow `network` (`"none"` or `"filtered"`), intersect `allowHosts`, and add `maskPaths`, `denyPaths`, `hideDotdirs`, or read-only `roMaps`.
- A repository `t3.json` can **never** disable an enabled sandbox, weaken `enforcement`, set `network: "unrestricted"`, set `privateHome: false`, re-enable `agentState`/`toolchains`, add `allowPrivateHosts`/`rwMaps`/`forwardPorts`/`publishPorts`, set `inheritEnv: true`, add `envPass`, or inject `extraArgs`. Stripped keys emit warnings.

## 2. Microsandbox Integration (`@t3tools/microsandbox`)

Manages persistent microVMs (`detached: true`, `ephemeral: false`, persistent named volumes for `/workspace` and `/var/lib/t3code`) via `superradcompany/microsandbox`.

- **Drivers**:
  - `sdk`: Dynamically loads the official `microsandbox` Node/TS SDK (`LocalContext` and `RemoteContext`, builder API, volumes, port publishing, `secretEnv`, `checkpoint`, `fork`).
  - `cli`: Invokes `msb` CLI subprocesses with timeout and SIGTERM/SIGKILL escalation.
  - `memory`: Full-fidelity in-memory driver with persistent named volume maps, copy-on-write snapshot/fork semantics, and lifecycle hooks for deterministic tests without `/dev/kvm`.
  - `"auto"` tries `sdk`, then `cli`, and fails with `DriverUnavailableError` rather than silently falling back to `memory`.
- **State**: Dedicated WAL SQLite database at `<stateDir>/microsandbox.sqlite` (separate from `statev2.sqlite` so upstream migrations stay untouched).
- **Orchestrator Coordination (`MicrosandboxServerService`)**:
  - Allocates loopback published ports for guest T3 servers.
  - Mints a scoped `sync:write` Hub token bound to the sandbox's `environmentId` on creation and revokes it on destroy.
  - Injects T3 sandbox bootstrap environment/commands (`--role sandbox --hub-url ... --hub-token ...`).
  - Reports `online`, `paused`, and `stopped` heartbeats to the Central Hub across lifecycle transitions.
  - Exposes lifecycle, exec, checkpoint, and fork via HTTP (`/api/microsandbox/*`), WS RPC (`microsandbox.*`), MCP (`microsandbox_*` toolkit), and CLI (`t3 sandbox ...`).

## 3. Centralized Session & Thread Hub (`@t3tools/session-hub`)

Durably collects, indexes, searches, and streams session/thread state across all connected and offline sandboxes.

- **Deployment modes**:
  - **Standalone**: `t3 hub start --host 0.0.0.0 --port 3780 --data-dir <dir>`
  - **Embedded**: Enabled on `--role orchestrator`, `--enable-embedded-hub`, or `centralHub.mode: "embedded"`, served under `/api/hub/v1/*` with native SSE streaming.
- **Storage**: Dedicated WAL SQLite database at `<dataDir>/hub.sqlite` with tables for tokens, environments, projects, threads, provider sessions, runs, messages, turn items, thread events, and an FTS5 virtual index (`hub_messages_fts`).
- **Authentication & Tenant Isolation**:
  - Bearer tokens (`t3hub_...`) are stored strictly as SHA-256 hex digests and checked with `timingSafeEqual`.
  - Scopes: `sync:write`, `hub:read`, `hub:admin`.
  - Tokens with `boundEnvironmentId` are strictly forbidden (`403`) from registering, heartbeating, or syncing data for any other `environmentId`.
- **Live Sync & Offline Retention**:
  - `HubEventBridge` and `HubSyncClient` stream incremental batches with monotonic `lastSyncedSequence` tracking and exponential backoff retry.
  - `/api/hub/v1/stream` publishes live `EnvironmentUpdated` and `SyncBatchIngested` SSE events.
  - Pausing or stopping a microsandbox retains all synced threads, conversation history, provider session metadata, export bundles, and FTS5 search results on the Hub.

## Quick CLI Reference

```sh
# Start an orchestrator with embedded Central Session Hub
t3 serve --role orchestrator --enable-embedded-hub --port 3773

# Or start a standalone Central Session Hub
t3 hub start --host 127.0.0.1 --port 3780 --data-dir ~/.t3/hub

# Mint a sandbox-scoped sync token
t3 hub token mint --label worker-a --scope sync:write --env-id env-worker-a

# Manage persistent microsandboxes
t3 sandbox create --name worker-a --image microsandbox/node:22 --cpus 2 --memory 2048 --persistent
t3 sandbox list
t3 sandbox exec worker-a -- ls -la /workspace
t3 sandbox checkpoint worker-a snap-1
t3 sandbox fork worker-a worker-a-exp
t3 sandbox pause worker-a
t3 sandbox resume worker-a
t3 sandbox stop worker-a

# Query hub across online and offline sandboxes
t3 hub sandboxes --hub-url http://127.0.0.1:3773 --token <token>
t3 hub threads --hub-url http://127.0.0.1:3773 --token <token>
t3 hub search "quantum-widget" --hub-url http://127.0.0.1:3773 --token <token>
```

## Web UI

In **Settings → Connections**, the **OS Harness Sandbox** panel configures environment defaults and per-project overrides (including a live **Run Preflight Check** button), and the **Microsandboxes & Central Hub** panel manages persistent microVMs, Hub connection settings, connected/offline sandboxes, and cross-sandbox FTS5 thread search with a full thread preview drawer.
