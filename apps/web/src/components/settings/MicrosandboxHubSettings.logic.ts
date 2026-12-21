import {
  DEFAULT_CENTRAL_HUB_CONFIG,
  DEFAULT_MICROSANDBOX_SETTINGS,
  isSecretReference,
  type CentralHubConfig,
  type CentralHubMode,
  type HubEnvironmentRecord,
  type HubEnvironmentStatus,
  type HubThreadSummary,
  type MicrosandboxRecord,
  type MicrosandboxSettings,
  type MicrosandboxSpec,
  type MicrosandboxStatus,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { mSource, msg, type Msg } from "gt-react";

import { parseStringList } from "./HarnessSandboxSettings.logic";

export type MicrosandboxNetworkMode = MicrosandboxSpec["network"]["mode"];
export type MicrosandboxDriver = MicrosandboxSettings["driver"];
export type HubEnvironmentFilter = "all" | "online" | "inactive";

export const CENTRAL_HUB_MODES: ReadonlyArray<CentralHubMode> = ["disabled", "embedded", "remote"];
export const MICROSANDBOX_DRIVERS: ReadonlyArray<MicrosandboxDriver> = [
  "auto",
  "sdk",
  "cli",
  "memory",
];
export const MICROSANDBOX_NETWORK_MODES: ReadonlyArray<MicrosandboxNetworkMode> = [
  "disabled",
  "filtered",
  "unrestricted",
];

export interface MicrosandboxCreateFormState {
  readonly name: string;
  readonly image: string;
  readonly cpus: string;
  readonly memoryMiB: string;
  readonly persistent: boolean;
  readonly workdir: string;
  readonly networkMode: MicrosandboxNetworkMode;
  readonly allowHostsText: string;
  readonly autoStartT3: boolean;
  readonly autoPairPeerLink: boolean;
  readonly syncToHub: boolean;
}

export type MicrosandboxCreateFieldKey = "name" | "image" | "cpus" | "memoryMiB" | "workdir";

export interface MicrosandboxSpecValidationResult {
  readonly valid: boolean;
  readonly fieldErrors: Partial<Record<MicrosandboxCreateFieldKey, string>>;
  readonly spec: MicrosandboxSpec | null;
}

export interface MicrosandboxDefaultsDraft {
  readonly enabled: boolean;
  readonly driver: MicrosandboxDriver;
  readonly defaultImage: string;
  readonly defaultCpus: string;
  readonly defaultMemoryMiB: string;
  readonly defaultPersistent: boolean;
  readonly autoPairPeerLinks: boolean;
}

export interface CentralHubDraft {
  readonly mode: CentralHubMode;
  readonly hubUrl: string;
  readonly syncEnabled: boolean;
  readonly heartbeatIntervalSec: string;
}

export interface StatusBadgeDescriptor {
  readonly label: string;
  readonly variant: "success" | "info" | "warning" | "secondary" | "error";
}

export function defaultMicrosandboxCreateForm(
  defaults: MicrosandboxSettings = DEFAULT_MICROSANDBOX_SETTINGS,
): MicrosandboxCreateFormState {
  return {
    name: "",
    image: defaults.defaultImage,
    cpus: String(defaults.defaultCpus),
    memoryMiB: String(defaults.defaultMemoryMiB),
    persistent: defaults.defaultPersistent,
    workdir: "/workspace",
    networkMode: "filtered",
    allowHostsText: "",
    autoStartT3: true,
    autoPairPeerLink: defaults.autoPairPeerLinks,
    syncToHub: true,
  };
}

function parseBoundedPositiveInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export function buildMicrosandboxSpec(
  form: MicrosandboxCreateFormState,
): MicrosandboxSpecValidationResult {
  const fieldErrors: Partial<Record<MicrosandboxCreateFieldKey, string>> = {};
  const name = form.name.trim();
  const image = form.image.trim();
  const workdir = form.workdir.trim();
  const cpus = parseBoundedPositiveInt(form.cpus, 1, 128);
  const memoryMiB = parseBoundedPositiveInt(form.memoryMiB, 128, 1_048_576);

  if (name.length === 0) {
    fieldErrors.name = "Sandbox name is required.";
  }
  if (image.length === 0) {
    fieldErrors.image = "Container or VM image is required.";
  }
  if (cpus === null) {
    fieldErrors.cpus = "CPUs must be a whole number between 1 and 128.";
  }
  if (memoryMiB === null) {
    fieldErrors.memoryMiB = "Memory must be a whole number between 128 and 1048576 MiB.";
  }
  if (workdir.length === 0 || !workdir.startsWith("/")) {
    fieldErrors.workdir = 'Workdir must be an absolute path starting with "/".';
  }

  if (Object.keys(fieldErrors).length > 0 || cpus === null || memoryMiB === null) {
    return { valid: false, fieldErrors, spec: null };
  }

  const allowHosts = parseStringList(form.allowHostsText);

  return {
    valid: true,
    fieldErrors: {},
    spec: {
      name,
      image,
      cpus,
      memoryMiB,
      persistent: form.persistent,
      workdir,
      securityProfile: "default",
      volumes: [],
      network: {
        mode: form.networkMode,
        allowHosts,
        blockPrivateRanges: true,
        publishPorts: [],
      },
      envs: {},
      secretEnvs: [],
      labels: {},
      t3Bootstrap: {
        installT3: true,
        autoStartT3: form.autoStartT3,
        guestPort: 3773,
        guestStateDir: "/var/lib/t3code",
        autoPairPeerLink: form.autoPairPeerLink,
        syncToHub: form.syncToHub,
        t3Args: [],
      },
    },
  };
}

export function formatMicrosandboxStatusBadge(
  status: MicrosandboxStatus,
  resolve: (message: string | Msg) => string = mSource,
): StatusBadgeDescriptor {
  switch (status) {
    case "running":
      return { label: resolve(msg("Running")), variant: "success" };
    case "starting":
      return { label: resolve(msg("Starting")), variant: "info" };
    case "draining":
      return { label: resolve(msg("Draining")), variant: "warning" };
    case "paused":
      return { label: resolve(msg("Paused")), variant: "warning" };
    case "created":
      return { label: resolve(msg("Created")), variant: "info" };
    case "stopped":
      return { label: resolve(msg("Stopped")), variant: "secondary" };
    case "crashed":
      return { label: resolve(msg("Crashed")), variant: "error" };
  }
}

export function formatHubEnvironmentStatusBadge(
  status: HubEnvironmentStatus,
  resolve: (message: string | Msg) => string = mSource,
): StatusBadgeDescriptor {
  switch (status) {
    case "online":
      return { label: resolve(msg("Online")), variant: "success" };
    case "paused":
      return { label: resolve(msg("Paused")), variant: "warning" };
    case "stopped":
      return { label: resolve(msg("Stopped")), variant: "secondary" };
    case "offline":
      return { label: resolve(msg("Offline")), variant: "error" };
  }
}

export function formatMemoryMiB(memoryMiB: number): string {
  if (memoryMiB >= 1024 && memoryMiB % 1024 === 0) {
    return `${memoryMiB / 1024} GiB`;
  }
  if (memoryMiB >= 1024) {
    return `${(memoryMiB / 1024).toFixed(1)} GiB`;
  }
  return `${memoryMiB} MiB`;
}

export function formatMicrosandboxResources(
  record: Pick<MicrosandboxRecord, "cpus" | "memoryMiB" | "persistent">,
): string {
  const persistence = record.persistent ? "Persistent" : "Ephemeral";
  return `${record.cpus} vCPU · ${formatMemoryMiB(record.memoryMiB)} · ${persistence}`;
}

const HUB_STATUS_ORDER: Readonly<Record<HubEnvironmentStatus, number>> = {
  online: 0,
  paused: 1,
  stopped: 2,
  offline: 3,
};

export function filterAndSortHubEnvironments(
  environments: ReadonlyArray<HubEnvironmentRecord>,
  filter: HubEnvironmentFilter = "all",
): ReadonlyArray<HubEnvironmentRecord> {
  return environments
    .filter((environment) => {
      if (filter === "online") return environment.status === "online";
      if (filter === "inactive") return environment.status !== "online";
      return true;
    })
    .toSorted((left, right) => {
      const rankDelta = HUB_STATUS_ORDER[left.status] - HUB_STATUS_ORDER[right.status];
      if (rankDelta !== 0) return rankDelta;
      const seenDelta = right.lastSeenAt.localeCompare(left.lastSeenAt);
      if (seenDelta !== 0) return seenDelta;
      return left.label.localeCompare(right.label);
    });
}

export interface HubThreadFilterOptions {
  readonly environmentId?: string | null;
  readonly status?: string | null;
  readonly query?: string;
  readonly includeDeleted?: boolean;
}

export function filterAndSortHubThreads(
  threads: ReadonlyArray<HubThreadSummary>,
  options: HubThreadFilterOptions = {},
): ReadonlyArray<HubThreadSummary> {
  const normalizedQuery = (options.query ?? "").trim().toLowerCase();
  return threads
    .filter((thread) => {
      if (!options.includeDeleted && thread.deletedAt !== null) return false;
      if (options.environmentId && thread.environmentId !== options.environmentId) return false;
      if (options.status && thread.status !== options.status) return false;
      if (normalizedQuery.length > 0) {
        const haystack = [
          thread.title,
          thread.environmentLabel,
          thread.sandboxName ?? "",
          thread.branch ?? "",
          thread.model ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(normalizedQuery)) return false;
      }
      return true;
    })
    .toSorted((left, right) => {
      const updatedDelta = right.updatedAt.localeCompare(left.updatedAt);
      if (updatedDelta !== 0) return updatedDelta;
      return left.title.localeCompare(right.title);
    });
}

export function draftFromMicrosandboxSettings(
  settings: MicrosandboxSettings = DEFAULT_MICROSANDBOX_SETTINGS,
): MicrosandboxDefaultsDraft {
  return {
    enabled: settings.enabled,
    driver: settings.driver,
    defaultImage: settings.defaultImage,
    defaultCpus: String(settings.defaultCpus),
    defaultMemoryMiB: String(settings.defaultMemoryMiB),
    defaultPersistent: settings.defaultPersistent,
    autoPairPeerLinks: settings.autoPairPeerLinks,
  };
}

export function buildMicrosandboxSettingsPatch(
  draft: MicrosandboxDefaultsDraft,
  existing: MicrosandboxSettings = DEFAULT_MICROSANDBOX_SETTINGS,
  resolve: (message: string | Msg) => string = mSource,
): {
  readonly valid: boolean;
  readonly error: string | null;
  readonly patch: ServerSettingsPatch | null;
} {
  const defaultImage = draft.defaultImage.trim();
  const defaultCpus = parseBoundedPositiveInt(draft.defaultCpus, 1, 128);
  const defaultMemoryMiB = parseBoundedPositiveInt(draft.defaultMemoryMiB, 128, 1_048_576);

  if (defaultImage.length === 0) {
    return { valid: false, error: resolve(msg("Default image is required.")), patch: null };
  }
  if (defaultCpus === null) {
    return {
      valid: false,
      error: resolve(msg("Default CPUs must be between 1 and 128.")),
      patch: null,
    };
  }
  if (defaultMemoryMiB === null) {
    return {
      valid: false,
      error: resolve(msg("Default memory must be between 128 and 1048576 MiB.")),
      patch: null,
    };
  }

  // Never echo raw literal API keys back through UI patches; preserve SecretReference entries only.
  const { apiKey, ...contextWithoutApiKey } = existing.context;
  const safeContext = isSecretReference(apiKey)
    ? { ...contextWithoutApiKey, apiKey }
    : contextWithoutApiKey;

  return {
    valid: true,
    error: null,
    patch: {
      microsandbox: {
        enabled: draft.enabled,
        driver: draft.driver,
        defaultImage,
        defaultCpus,
        defaultMemoryMiB,
        defaultPersistent: draft.defaultPersistent,
        autoPairPeerLinks: draft.autoPairPeerLinks,
        context: safeContext,
      },
    },
  };
}

export type HubTokenDisplayState = "none" | "secret-ref" | "configured";

export function describeHubTokenState(
  config: CentralHubConfig = DEFAULT_CENTRAL_HUB_CONFIG,
): HubTokenDisplayState {
  if (isSecretReference(config.hubToken)) return "secret-ref";
  if (typeof config.hubToken === "string" && config.hubToken.trim().length > 0) {
    return "configured";
  }
  return "none";
}

export function draftFromCentralHubConfig(
  config: CentralHubConfig = DEFAULT_CENTRAL_HUB_CONFIG,
): CentralHubDraft {
  return {
    mode: config.mode,
    hubUrl: config.hubUrl,
    syncEnabled: config.syncEnabled,
    heartbeatIntervalSec: String(config.heartbeatIntervalSec),
  };
}

export function buildCentralHubSettingsPatch(
  draft: CentralHubDraft,
  existing: CentralHubConfig = DEFAULT_CENTRAL_HUB_CONFIG,
  resolve: (message: string | Msg) => string = mSource,
): {
  readonly valid: boolean;
  readonly error: string | null;
  readonly patch: ServerSettingsPatch | null;
} {
  const hubUrl = draft.hubUrl.trim();
  const heartbeatIntervalSec = parseBoundedPositiveInt(draft.heartbeatIntervalSec, 1, 3600);

  if (draft.mode === "remote" && hubUrl.length === 0) {
    return {
      valid: false,
      error: resolve(msg('Hub URL is required when mode is "remote".')),
      patch: null,
    };
  }
  if (hubUrl.length > 0 && !/^https?:\/\//iu.test(hubUrl)) {
    return {
      valid: false,
      error: resolve(msg("Hub URL must start with http:// or https://.")),
      patch: null,
    };
  }
  if (heartbeatIntervalSec === null) {
    return {
      valid: false,
      error: resolve(msg("Heartbeat interval must be between 1 and 3600 seconds.")),
      patch: null,
    };
  }

  // Never serialize raw hubToken literals back from the UI; preserve only SecretReference values.
  const nextConfig: CentralHubConfig = {
    mode: draft.mode,
    hubUrl,
    syncEnabled: draft.syncEnabled,
    heartbeatIntervalSec,
    ...(isSecretReference(existing.hubToken) ? { hubToken: existing.hubToken } : {}),
  };

  return {
    valid: true,
    error: null,
    patch: { centralHub: nextConfig },
  };
}
