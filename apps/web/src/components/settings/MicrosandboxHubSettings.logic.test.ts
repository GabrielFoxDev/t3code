import {
  DEFAULT_CENTRAL_HUB_CONFIG,
  DEFAULT_MICROSANDBOX_SETTINGS,
  SecretProviderId,
  type CentralHubConfig,
  type HubEnvironmentRecord,
  type HubThreadSummary,
  type MicrosandboxSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCentralHubSettingsPatch,
  buildMicrosandboxSettingsPatch,
  buildMicrosandboxSpec,
  defaultMicrosandboxCreateForm,
  describeHubTokenState,
  filterAndSortHubEnvironments,
  filterAndSortHubThreads,
  formatHubEnvironmentStatusBadge,
  formatMicrosandboxResources,
  formatMicrosandboxStatusBadge,
} from "./MicrosandboxHubSettings.logic";

describe("buildMicrosandboxSpec", () => {
  it("validates required inputs and builds a complete MicrosandboxSpec", () => {
    const result = buildMicrosandboxSpec({
      ...defaultMicrosandboxCreateForm(),
      name: "  dev-vm  ",
      image: "microsandbox/node:22",
      cpus: "4",
      memoryMiB: "4096",
      persistent: true,
      workdir: "/workspace/app",
      networkMode: "filtered",
      allowHostsText: "registry.npmjs.org, github.com\ngithub.com",
      autoStartT3: true,
      autoPairPeerLink: false,
      syncToHub: true,
    });

    expect(result.valid).toBe(true);
    expect(result.spec).toEqual({
      name: "dev-vm",
      image: "microsandbox/node:22",
      cpus: 4,
      memoryMiB: 4096,
      persistent: true,
      workdir: "/workspace/app",
      securityProfile: "default",
      volumes: [],
      network: {
        mode: "filtered",
        allowHosts: ["registry.npmjs.org", "github.com"],
        blockPrivateRanges: true,
        publishPorts: [],
      },
      envs: {},
      secretEnvs: [],
      labels: {},
      t3Bootstrap: {
        installT3: true,
        autoStartT3: true,
        guestPort: 3773,
        guestStateDir: "/var/lib/t3code",
        autoPairPeerLink: false,
        syncToHub: true,
        t3Args: [],
      },
    });
  });

  it("rejects empty name, invalid resources, and relative workdir", () => {
    const result = buildMicrosandboxSpec({
      ...defaultMicrosandboxCreateForm(),
      name: "   ",
      image: "",
      cpus: "0",
      memoryMiB: "64",
      workdir: "relative/path",
    });

    expect(result.valid).toBe(false);
    expect(result.spec).toBeNull();
    expect(Object.keys(result.fieldErrors).sort()).toEqual([
      "cpus",
      "image",
      "memoryMiB",
      "name",
      "workdir",
    ]);
  });
});

describe("formatting helpers", () => {
  it("formats microsandbox statuses and resources", () => {
    expect(formatMicrosandboxStatusBadge("running")).toEqual({
      label: "Running",
      variant: "success",
    });
    expect(formatMicrosandboxStatusBadge("crashed")).toEqual({
      label: "Crashed",
      variant: "error",
    });
    expect(formatMicrosandboxResources({ cpus: 2, memoryMiB: 2048, persistent: true })).toBe(
      "2 vCPU · 2 GiB · Persistent",
    );
    expect(formatMicrosandboxResources({ cpus: 4, memoryMiB: 512, persistent: false })).toBe(
      "4 vCPU · 512 MiB · Ephemeral",
    );
  });

  it("formats hub environment statuses", () => {
    expect(formatHubEnvironmentStatusBadge("online")).toEqual({
      label: "Online",
      variant: "success",
    });
    expect(formatHubEnvironmentStatusBadge("offline")).toEqual({
      label: "Offline",
      variant: "error",
    });
  });
});

describe("hub filtering and sorting", () => {
  const environments: ReadonlyArray<HubEnvironmentRecord> = [
    {
      environmentId: "env-offline",
      label: "Offline Box",
      role: "sandbox",
      sandboxId: "sb-1",
      sandboxName: "box-1",
      hostname: null,
      endpointUrl: null,
      status: "offline",
      lastSyncedSequence: 4,
      lastSeenAt: "2026-12-21T19:00:00Z",
      registeredAt: "2026-12-20T10:00:00Z",
      metadata: {},
    },
    {
      environmentId: "env-online-old",
      label: "Alpha",
      role: "sandbox",
      sandboxId: "sb-2",
      sandboxName: "alpha",
      hostname: null,
      endpointUrl: "http://127.0.0.1:4001",
      status: "online",
      lastSyncedSequence: 10,
      lastSeenAt: "2026-12-21T18:00:00Z",
      registeredAt: "2026-12-20T10:00:00Z",
      metadata: {},
    },
    {
      environmentId: "env-paused",
      label: "Paused Box",
      role: "sandbox",
      sandboxId: "sb-3",
      sandboxName: "paused",
      hostname: null,
      endpointUrl: null,
      status: "paused",
      lastSyncedSequence: 8,
      lastSeenAt: "2026-12-21T19:10:00Z",
      registeredAt: "2026-12-20T10:00:00Z",
      metadata: {},
    },
    {
      environmentId: "env-online-new",
      label: "Beta",
      role: "orchestrator",
      sandboxId: null,
      sandboxName: null,
      hostname: "host.local",
      endpointUrl: "http://127.0.0.1:3773",
      status: "online",
      lastSyncedSequence: 15,
      lastSeenAt: "2026-12-21T19:30:00Z",
      registeredAt: "2026-12-20T10:00:00Z",
      metadata: {},
    },
  ];

  it("orders environments by status then recency and filters online vs inactive", () => {
    expect(filterAndSortHubEnvironments(environments, "all").map((e) => e.environmentId)).toEqual([
      "env-online-new",
      "env-online-old",
      "env-paused",
      "env-offline",
    ]);
    expect(
      filterAndSortHubEnvironments(environments, "online").map((e) => e.environmentId),
    ).toEqual(["env-online-new", "env-online-old"]);
    expect(
      filterAndSortHubEnvironments(environments, "inactive").map((e) => e.environmentId),
    ).toEqual(["env-paused", "env-offline"]);
  });

  const threads: ReadonlyArray<HubThreadSummary> = [
    {
      environmentId: "env-online-new",
      environmentLabel: "Beta",
      environmentStatus: "online",
      sandboxId: null,
      sandboxName: null,
      threadId: "t-1",
      projectId: "p-1",
      title: "Fix auth redirect",
      status: "completed",
      model: "claude-sonnet-4-5",
      providerInstanceId: "claude",
      branch: "fix/auth",
      parentThreadId: null,
      messageCount: 12,
      createdAt: "2026-12-21T10:00:00Z",
      updatedAt: "2026-12-21T18:00:00Z",
      deletedAt: null,
    },
    {
      environmentId: "env-offline",
      environmentLabel: "Offline Box",
      environmentStatus: "offline",
      sandboxId: "sb-1",
      sandboxName: "box-1",
      threadId: "t-2",
      projectId: "p-2",
      title: "Refactor parser",
      status: "running",
      model: "gpt-5",
      providerInstanceId: "codex",
      branch: "refactor/parser",
      parentThreadId: null,
      messageCount: 5,
      createdAt: "2026-12-21T11:00:00Z",
      updatedAt: "2026-12-21T19:00:00Z",
      deletedAt: null,
    },
    {
      environmentId: "env-offline",
      environmentLabel: "Offline Box",
      environmentStatus: "offline",
      sandboxId: "sb-1",
      sandboxName: "box-1",
      threadId: "t-3",
      projectId: "p-2",
      title: "Deleted thread",
      status: "idle",
      model: null,
      providerInstanceId: null,
      branch: null,
      parentThreadId: null,
      messageCount: 0,
      createdAt: "2026-12-21T12:00:00Z",
      updatedAt: "2026-12-21T19:30:00Z",
      deletedAt: "2026-12-21T19:31:00Z",
    },
  ];

  it("excludes deleted threads by default, filters by env/query, and sorts newest first", () => {
    expect(filterAndSortHubThreads(threads).map((t) => t.threadId)).toEqual(["t-2", "t-1"]);
    expect(
      filterAndSortHubThreads(threads, { includeDeleted: true }).map((t) => t.threadId),
    ).toEqual(["t-3", "t-2", "t-1"]);
    expect(
      filterAndSortHubThreads(threads, { environmentId: "env-online-new" }).map((t) => t.threadId),
    ).toEqual(["t-1"]);
    expect(filterAndSortHubThreads(threads, { query: "fix/auth" }).map((t) => t.threadId)).toEqual([
      "t-1",
    ]);
  });
});

describe("secret-safe settings patches", () => {
  it("strips raw apiKey literals while preserving SecretReference entries for microsandbox", () => {
    const withRawKey: MicrosandboxSettings = {
      ...DEFAULT_MICROSANDBOX_SETTINGS,
      context: { kind: "remote", apiUrl: "https://msb.example", apiKey: "secret-literal" },
    };
    const rawResult = buildMicrosandboxSettingsPatch(
      {
        enabled: true,
        driver: "sdk",
        defaultImage: "microsandbox/node:22",
        defaultCpus: "2",
        defaultMemoryMiB: "2048",
        defaultPersistent: true,
        autoPairPeerLinks: true,
      },
      withRawKey,
    );
    expect(rawResult.valid).toBe(true);
    expect(rawResult.patch?.microsandbox?.context).toEqual({
      kind: "remote",
      apiUrl: "https://msb.example",
    });

    const ref = { provider: SecretProviderId.make("op"), reference: "op://vault/msb/key" };
    const withRef: MicrosandboxSettings = {
      ...DEFAULT_MICROSANDBOX_SETTINGS,
      context: { kind: "remote", apiKey: ref },
    };
    const refResult = buildMicrosandboxSettingsPatch(
      {
        enabled: true,
        driver: "auto",
        defaultImage: "microsandbox/node:22",
        defaultCpus: "2",
        defaultMemoryMiB: "2048",
        defaultPersistent: true,
        autoPairPeerLinks: false,
      },
      withRef,
    );
    expect(refResult.valid).toBe(true);
    expect(refResult.patch?.microsandbox?.context).toEqual({ kind: "remote", apiKey: ref });
  });

  it("describes hubToken without exposing secrets and omits raw literals in centralHub patches", () => {
    const ref = { provider: SecretProviderId.make("op"), reference: "op://vault/hub/token" };
    const withRaw: CentralHubConfig = {
      ...DEFAULT_CENTRAL_HUB_CONFIG,
      hubToken: "super-secret-token",
    };
    const withRef: CentralHubConfig = {
      ...DEFAULT_CENTRAL_HUB_CONFIG,
      hubToken: ref,
    };

    expect(describeHubTokenState(DEFAULT_CENTRAL_HUB_CONFIG)).toBe("none");
    expect(describeHubTokenState(withRaw)).toBe("configured");
    expect(describeHubTokenState(withRef)).toBe("secret-ref");

    const rawPatch = buildCentralHubSettingsPatch(
      {
        mode: "remote",
        hubUrl: "https://hub.example.com",
        syncEnabled: true,
        heartbeatIntervalSec: "15",
      },
      withRaw,
    );
    expect(rawPatch.valid).toBe(true);
    expect(rawPatch.patch?.centralHub).toEqual({
      mode: "remote",
      hubUrl: "https://hub.example.com",
      syncEnabled: true,
      heartbeatIntervalSec: 15,
    });
    expect("hubToken" in (rawPatch.patch?.centralHub ?? {})).toBe(false);

    const refPatch = buildCentralHubSettingsPatch(
      {
        mode: "embedded",
        hubUrl: "",
        syncEnabled: false,
        heartbeatIntervalSec: "30",
      },
      withRef,
    );
    expect(refPatch.valid).toBe(true);
    expect(refPatch.patch?.centralHub?.hubToken).toEqual(ref);
  });

  it("validates remote hubUrl and heartbeatIntervalSec", () => {
    expect(
      buildCentralHubSettingsPatch({
        mode: "remote",
        hubUrl: "",
        syncEnabled: true,
        heartbeatIntervalSec: "15",
      }).valid,
    ).toBe(false);
    expect(
      buildCentralHubSettingsPatch({
        mode: "remote",
        hubUrl: "ftp://hub.example.com",
        syncEnabled: true,
        heartbeatIntervalSec: "15",
      }).valid,
    ).toBe(false);
    expect(
      buildCentralHubSettingsPatch({
        mode: "embedded",
        hubUrl: "",
        syncEnabled: false,
        heartbeatIntervalSec: "0",
      }).valid,
    ).toBe(false);
  });
});
