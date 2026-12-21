import {
  DEFAULT_HARNESS_SANDBOX_POLICY,
  type HarnessSandboxBackend,
  type HarnessSandboxEnforcement,
  type HarnessSandboxNetworkMode,
  type HarnessSandboxPolicy,
  type HarnessSandboxPreflightResult,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { mSource, msg, type Msg } from "gt-react";

export const MIN_SANDBOX_PORT = 1024;
export const MAX_SANDBOX_PORT = 65535;

export const HARNESS_SANDBOX_BACKENDS: ReadonlyArray<HarnessSandboxBackend> = [
  "auto",
  "ai-jail",
  "bwrap",
  "sandbox-exec",
];

export const HARNESS_SANDBOX_ENFORCEMENTS: ReadonlyArray<HarnessSandboxEnforcement> = [
  "enforce",
  "warn-and-fallback",
];

export const HARNESS_SANDBOX_NETWORK_MODES: ReadonlyArray<HarnessSandboxNetworkMode> = [
  "none",
  "filtered",
  "unrestricted",
];

export interface HarnessSandboxDraft {
  readonly enabled: boolean;
  readonly backend: HarnessSandboxBackend;
  readonly enforcement: HarnessSandboxEnforcement;
  readonly lockdown: boolean;
  readonly privateHome: boolean;
  readonly agentState: boolean;
  readonly toolchains: boolean;
  readonly network: HarnessSandboxNetworkMode;
  readonly allowHostsText: string;
  readonly allowPrivateHostsText: string;
  readonly maskPathsText: string;
  readonly denyPathsText: string;
  readonly hideDotdirsText: string;
  readonly forwardPortsText: string;
  readonly publishPortsText: string;
}

export type HarnessSandboxFieldKey =
  | "allowHosts"
  | "allowPrivateHosts"
  | "maskPaths"
  | "denyPaths"
  | "hideDotdirs"
  | "forwardPorts"
  | "publishPorts";

export interface HarnessSandboxValidationIssue {
  readonly field: HarnessSandboxFieldKey;
  readonly message: string;
}

export interface HarnessSandboxPortParseResult {
  readonly ports: ReadonlyArray<number>;
  readonly invalidTokens: ReadonlyArray<string>;
}

export interface HarnessSandboxValidationResult {
  readonly valid: boolean;
  readonly issues: ReadonlyArray<HarnessSandboxValidationIssue>;
  readonly fieldErrors: Partial<Record<HarnessSandboxFieldKey, string>>;
  readonly normalizedPolicy: HarnessSandboxPolicy;
}

export interface HarnessSandboxPreflightSummary {
  readonly label: string;
  readonly variant: "success" | "warning" | "error" | "secondary";
  readonly detail: string;
  readonly selectedBackendLabel: string;
  readonly availableBackendIds: ReadonlyArray<string>;
  readonly shortDigest: string;
}

export function parseStringList(input: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of input.split(/[,\r\n]+/u)) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function formatStringList(values: ReadonlyArray<string>): string {
  return values.join("\n");
}

export function parsePortList(input: string): HarnessSandboxPortParseResult {
  const seen = new Set<number>();
  const ports: number[] = [];
  const invalidTokens: string[] = [];

  for (const raw of input.split(/[,\r\n]+/u)) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (!/^\d+$/u.test(trimmed)) {
      invalidTokens.push(trimmed);
      continue;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < MIN_SANDBOX_PORT || parsed > MAX_SANDBOX_PORT) {
      invalidTokens.push(trimmed);
      continue;
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      ports.push(parsed);
    }
  }

  return { ports, invalidTokens };
}

export function formatPortList(ports: ReadonlyArray<number>): string {
  return ports.join(", ");
}

export function draftFromHarnessSandboxPolicy(
  policy: HarnessSandboxPolicy = DEFAULT_HARNESS_SANDBOX_POLICY,
): HarnessSandboxDraft {
  return {
    enabled: policy.enabled,
    backend: policy.backend,
    enforcement: policy.enforcement,
    lockdown: policy.lockdown,
    privateHome: policy.privateHome,
    agentState: policy.agentState,
    toolchains: policy.toolchains,
    network: policy.network,
    allowHostsText: formatStringList(policy.allowHosts),
    allowPrivateHostsText: formatStringList(policy.allowPrivateHosts),
    maskPathsText: formatStringList(policy.maskPaths),
    denyPathsText: formatStringList(policy.denyPaths),
    hideDotdirsText: formatStringList(policy.hideDotdirs),
    forwardPortsText: formatPortList(policy.forwardPorts),
    publishPortsText: formatPortList(policy.publishPorts),
  };
}

export function validateHarnessSandboxDraft(
  draft: HarnessSandboxDraft,
  basePolicy: HarnessSandboxPolicy = DEFAULT_HARNESS_SANDBOX_POLICY,
): HarnessSandboxValidationResult {
  const issues: HarnessSandboxValidationIssue[] = [];
  const fieldErrors: Partial<Record<HarnessSandboxFieldKey, string>> = {};
  const addIssue = (field: HarnessSandboxFieldKey, message: string) => {
    issues.push({ field, message });
    if (fieldErrors[field] === undefined) {
      fieldErrors[field] = message;
    }
  };

  const allowHosts = parseStringList(draft.allowHostsText);
  const allowPrivateHosts = parseStringList(draft.allowPrivateHostsText);
  const maskPaths = parseStringList(draft.maskPathsText);
  const denyPaths = parseStringList(draft.denyPathsText);
  const hideDotdirs = parseStringList(draft.hideDotdirsText);

  const forwardParsed = parsePortList(draft.forwardPortsText);
  const publishParsed = parsePortList(draft.publishPortsText);

  if (forwardParsed.invalidTokens.length > 0) {
    addIssue(
      "forwardPorts",
      `Invalid forward ports (${forwardParsed.invalidTokens.join(", ")}). Use integers from ${MIN_SANDBOX_PORT} to ${MAX_SANDBOX_PORT}.`,
    );
  }
  if (publishParsed.invalidTokens.length > 0) {
    addIssue(
      "publishPorts",
      `Invalid publish ports (${publishParsed.invalidTokens.join(", ")}). Use integers from ${MIN_SANDBOX_PORT} to ${MAX_SANDBOX_PORT}.`,
    );
  }

  const forwardSet = new Set(forwardParsed.ports);
  const overlappingPorts = publishParsed.ports.filter((port) => forwardSet.has(port));
  if (overlappingPorts.length > 0) {
    const message = `Ports cannot appear in both forward and publish lists: ${overlappingPorts.join(", ")}.`;
    addIssue("forwardPorts", message);
    addIssue("publishPorts", message);
  }

  if (draft.network === "unrestricted" && forwardParsed.ports.length > 0) {
    addIssue(
      "forwardPorts",
      'Forward ports cannot be combined with network mode "unrestricted". Choose "filtered" or "none", or clear forward ports.',
    );
  }

  const normalizedPolicy: HarnessSandboxPolicy = {
    ...basePolicy,
    enabled: draft.enabled,
    backend: draft.backend,
    enforcement: draft.enforcement,
    lockdown: draft.lockdown,
    privateHome: draft.privateHome,
    agentState: draft.agentState,
    toolchains: draft.toolchains,
    network: draft.network,
    allowHosts,
    allowPrivateHosts,
    maskPaths,
    denyPaths,
    hideDotdirs,
    forwardPorts: forwardParsed.ports,
    publishPorts: publishParsed.ports,
  };

  return {
    valid: issues.length === 0,
    issues,
    fieldErrors,
    normalizedPolicy,
  };
}

export function validateHarnessSandboxPolicy(
  policy: HarnessSandboxPolicy,
): HarnessSandboxValidationResult {
  return validateHarnessSandboxDraft(draftFromHarnessSandboxPolicy(policy), policy);
}

export function buildHarnessSandboxSettingsPatch(input: {
  readonly projectId?: ProjectId | null | undefined;
  readonly existingProjectOverrides?: ProjectSettingsOverrides | undefined;
  readonly next: HarnessSandboxPolicy | null;
}): ServerSettingsPatch {
  const { projectId, existingProjectOverrides, next } = input;
  if (!projectId) {
    return {
      harnessSandbox: next ?? DEFAULT_HARNESS_SANDBOX_POLICY,
    };
  }

  if (next === null) {
    const { harnessSandbox: _removed, ...rest } = existingProjectOverrides ?? {};
    return {
      projectSettingsOverrides: {
        [projectId]: Object.keys(rest).length === 0 ? null : rest,
      },
    };
  }

  return {
    projectSettingsOverrides: {
      [projectId]: {
        ...existingProjectOverrides,
        harnessSandbox: next,
      },
    },
  };
}

export function formatHarnessSandboxPreflightSummary(
  result: HarnessSandboxPreflightResult,
  resolve: (message: string | Msg) => string = mSource,
): HarnessSandboxPreflightSummary {
  const availableBackendIds = result.availableBackends
    .filter((backend) => backend.available)
    .map((backend) => backend.id);
  const selectedBackendLabel = result.selectedBackend ?? "none";
  const digestTrimmed = result.policyDigest.trim();
  const shortDigest =
    digestTrimmed.length === 0
      ? "none"
      : digestTrimmed.length > 12
        ? digestTrimmed.slice(0, 12)
        : digestTrimmed;

  if (!result.enabled) {
    return {
      label: resolve(msg("Disabled")),
      variant: "secondary",
      detail: resolve(msg("OS-level harness sandboxing is currently disabled for this scope.")),
      selectedBackendLabel,
      availableBackendIds,
      shortDigest,
    };
  }

  if (result.ready && result.warnings.length > 0) {
    return {
      label: resolve(msg("Ready with warnings")),
      variant: "warning",
      detail: resolve(
        result.warnings.length === 1
          ? msg`Selected ${{ backend: selectedBackendLabel }} with 1 warning.`
          : msg`Selected ${{ backend: selectedBackendLabel }} with ${{ count: result.warnings.length }} warnings.`,
      ),
      selectedBackendLabel,
      availableBackendIds,
      shortDigest,
    };
  }

  if (result.ready) {
    return {
      label: resolve(msg("Ready")),
      variant: "success",
      detail: resolve(
        msg`Selected ${{ backend: selectedBackendLabel }} (${{ enforcement: result.enforcement }}).`,
      ),
      selectedBackendLabel,
      availableBackendIds,
      shortDigest,
    };
  }

  if (result.enforcement === "warn-and-fallback") {
    return {
      label: resolve(msg("Fallback")),
      variant: "warning",
      detail: resolve(
        result.blockers.length === 1
          ? msg("1 blocker found; execution will warn and fall back unsandboxed.")
          : msg`${{ count: result.blockers.length }} blockers found; execution will warn and fall back unsandboxed.`,
      ),
      selectedBackendLabel,
      availableBackendIds,
      shortDigest,
    };
  }

  return {
    label: resolve(msg("Blocked")),
    variant: "error",
    detail: resolve(
      result.blockers.length === 1
        ? msg("1 blocker must be resolved before fail-closed launches can proceed.")
        : msg`${{ count: result.blockers.length }} blockers must be resolved before fail-closed launches can proceed.`,
    ),
    selectedBackendLabel,
    availableBackendIds,
    shortDigest,
  };
}
